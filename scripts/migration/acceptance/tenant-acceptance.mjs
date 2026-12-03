#!/usr/bin/env node
/**
 * Multi-tenant acceptance test (original prompt §28, steps 1–18), against the running compose stack.
 *
 *   docker compose up -d   (backend with Automated Support on, the default)
 *   node scripts/migration/acceptance/tenant-acceptance.mjs [--keep]
 * Against another stack: MRTA_BACKEND_URL, MRTA_COMPOSE_FILE, MRTA_ENV_FILE (see lib.mjs).
 *
 * Two trainees talk to Spring as browsers do (each its own cookie jar: platform sign-in, active environment,
 * simulated sign-in). Isolation is also checked from outside the application: a fingerprint of each environment's
 * people, group memberships, servers' services, devices' adapters and tickets, read from Postgres as the owner role
 * (which bypasses row-level security). "Unchanged" means the same fingerprint.
 *
 * Accounts: acceptance-a@example.test / acceptance-b@example.test, registered on the first run (sign-ups are rate
 * limited) and signed in to afterwards. Every run provisions fresh environments for them (deleting their previous
 * ones) and deletes them at the end unless --keep. Step 17 restarts the backend container.
 * Exit code 1 if any step fails. The simulated administrator's password comes from .env and is never printed.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Client, awaitReady, compose, expect, fingerprint, provision, psql, reporter, root, rowsIn, sleep, uuid, waitFor, waitForApi } from "./lib.mjs";

const KEEP = process.argv.includes("--keep");
const dotenv = Object.fromEntries(
  (existsSync(join(root, ".env")) ? readFileSync(join(root, ".env"), "utf8") : "").split("\n").map((l) => l.match(/^\s*([A-Z0-9_]+)\s*=\s*"?(.*?)"?\s*$/)).filter(Boolean).map((m) => [m[1], m[2]]),
);
const SIM_ADMIN_PASSWORD = process.env.MRTA_ADMIN_PASSWORD ?? dotenv.MRTA_ADMIN_PASSWORD;
if (!SIM_ADMIN_PASSWORD) throw new Error("MRTA_ADMIN_PASSWORD is not set (.env)");
const PASSWORD = "acceptance test password";
const { results, step } = reporter();

const A = { admin: new Client("A/admin", PASSWORD), emp: new Client("A/employee", PASSWORD), email: "acceptance-a@example.test", label: "Trainee A" };
const B = { admin: new Client("B/admin", PASSWORD), emp: new Client("B/employee", PASSWORD), email: "acceptance-b@example.test", label: "Trainee B" };
const fp = {};

console.log("Multi-tenant acceptance test (§28)\n");

await step(1, "Register Trainee A", async () => `${await A.admin.platformSignIn(A.email, A.label)} as ${A.email}`);
await step(2, "Register Trainee B", async () => `${await B.admin.platformSignIn(B.email, B.label)} as ${B.email}`);

await step(3, "Provision independent environments", async () => {
  for (const t of [A, B]) await provision(t);
  for (const t of [A, B]) await awaitReady(t, SIM_ADMIN_PASSWORD);
  expect(A.env !== B.env, "same environment");
  // Neither trainee can see or enter the other's environment.
  for (const [me, other] of [[A, B], [B, A]]) {
    expect((await me.admin.send("GET", `/api/v1/environments/${other.env}`)).status === 404, `${me.label} can see ${other.label}'s environment`);
    expect((await me.admin.send("POST", `/api/v1/environments/${other.env}/activate`, {})).status === 404, `${me.label} can activate ${other.label}'s environment`);
    expect((await me.admin.send("GET", `/api/v1/environments/${other.env}/tickets`)).status === 404, `${me.label} can read ${other.label}'s tickets by path`);
  }
  fp.A0 = fingerprint(A.env);
  fp.B0 = fingerprint(B.env);
  return `A ${A.env.slice(0, 8)}, B ${B.env.slice(0, 8)}; each READY from the baseline; cross-access refused (404)`;
});

await step(4, "Create a ticket in Environment A", async () => {
  const emps = (await A.admin.ok("GET", "/employees?status=ACTIVE")).employees;
  A.requester = emps.find((e) => e.adEnabled && e.department?.name !== "IT")?.id;
  const r = await A.admin.ok("POST", "/tickets", { type: "INC", shortDescription: "Acceptance: printer jam on floor 2", description: "Created by the §28 acceptance test", category: "Hardware",
    priority: "P3", impact: "Low", urgency: "Medium", requestingEmployeeId: A.requester });
  A.ticket = r.ticket;
  return `${A.ticket.number} (${A.ticket.id})`;
});

await step(5, "Verify it is invisible to Trainee B", async () => {
  expect((await B.admin.sim("GET", `/tickets/${A.ticket.id}`)).status === 404, "B can open A's ticket by id");
  const list = (await B.admin.ok("GET", "/tickets")).tickets;
  expect(!list.some((t) => t.id === A.ticket.id || t.shortDescription === A.ticket.shortDescription), "A's ticket is in B's queue");
  expect(rowsIn(B.env, "ticket", `short_description = 'Acceptance: printer jam on floor 2'`) === 0, "the ticket row exists in B's environment");
  expect(fingerprint(B.env) === fp.B0, "B's environment changed");
  return `not in B's queue (${list.length} tickets), 404 by id, no row in B; B's fingerprint unchanged`;
});

await step(6, "Disable a simulated server in Environment A", async () => {
  const res = (await A.admin.ok("GET", "/infrastructure")).resources;
  const dns = res.find((r) => r.services?.some((s) => s.name === "DNS"));
  A.dns = { resource: dns.id, name: dns.name, service: dns.services.find((s) => s.name === "DNS").id };
  await A.admin.ok("POST", "/infrastructure", { action: "stop", serviceId: A.dns.service });
  const after = (await A.admin.ok("GET", "/infrastructure")).resources.find((r) => r.id === A.dns.resource);
  expect(after.services.find((s) => s.name === "DNS").status === "Stopped", "DNS still running in A");
  return `DNS stopped on ${A.dns.name} (resource ${after.status})`;
});

await step(7, "Verify Environment B remains healthy", async () => {
  const same = (await B.admin.ok("GET", "/infrastructure")).resources.find((r) => r.name === A.dns.name);
  expect(same.services.find((s) => s.name === "DNS").status === "Running", `DNS on ${same.name} in B is ${same.services.find((s) => s.name === "DNS").status}`);
  expect(fingerprint(B.env) === fp.B0, "B's environment changed");
  fp.A1 = fingerprint(A.env);
  expect(fp.A1 !== fp.A0, "A's fingerprint didn't register its own changes");
  return `${same.name} in B: ${same.status}, DNS Running; B's fingerprint unchanged`;
});

await step(8, "Modify AD permissions in Environment B", async () => {
  const groups = (await B.admin.ok("GET", "/groups")).groups;
  const g = groups.find((x) => x.name === "VPN-Users") ?? groups[0];
  const members = new Set((await B.admin.ok("GET", `/groups/${g.id}`)).group.members.map((m) => m.employeeId));
  const emps = (await B.admin.ok("GET", "/employees?status=ACTIVE")).employees;
  const e = emps.find((x) => !members.has(x.id) && x.adEnabled);
  await B.admin.ok("POST", `/groups/${g.id}/members`, { employeeId: e.id });
  B.grant = { group: g.id, groupName: g.name, employee: e.id, username: e.username };
  expect(rowsIn(B.env, "group_membership", `group_id = '${g.id}' AND employee_id = '${e.id}'`) === 1, "membership not stored in B");
  return `${e.username} added to ${g.name}`;
});

await step(9, "Verify Environment A is unchanged", async () => {
  expect(fingerprint(A.env) === fp.A1, "A's environment changed");
  expect(rowsIn(A.env, "group_membership", `group_id = '${B.grant.group}' AND employee_id = '${B.grant.employee}'`) === 0, "the membership appeared in A");
  const g = (await A.admin.ok("GET", `/groups/${B.grant.group}`)).group;
  expect(!g.members.some((m) => m.employeeId === B.grant.employee), "A's group shows the new member");
  fp.B1 = fingerprint(B.env);
  return `${B.grant.username} is not in ${B.grant.groupName} in A (same ids, separate rows); A's fingerprint unchanged`;
});

// ── 10/11: Automated Support in both, at the same time (an approved shared drive request each) ──
const TEMP = "Accept-Start1!";
const NEW = "Accept-Mine2#";
async function automationFor(t, shareName) {
  const emps = (await t.admin.ok("GET", "/employees")).employees;
  const ok = (e) => e.adEnabled && !e.adLockedOut && e.entraEnabled && !e.entraSignInBlocked && e.employmentStatus === "ACTIVE" && e.department?.name !== "IT"
    && !/Finance|Operations|Human|Procurement|Information/.test(e.department?.name ?? "") && !["akihn", "jbins", "kromaguera", "abergstrom", "dschaden"].includes(e.username)
    && !(e.groupMemberships ?? []).some((m) => /Admin|IT-/.test(m.group?.name ?? "")) && e.id !== B.grant?.employee;
  const emp = emps.find(ok);
  expect(emp, `${t.label}: no ordinary employee`);
  const share = (await t.admin.ok("GET", "/file-shares")).shares.find((s) => s.name === shareName);
  await t.admin.ok("POST", "/admin/portal-accounts", { employeeId: emp.id, password: TEMP });
  await t.emp.platformSignIn(t.email, t.label);
  await t.emp.activate(t.env);
  await t.emp.simSignIn(emp.username, TEMP);
  await t.emp.ok("POST", "/portal/password", { currentPassword: TEMP, newPassword: NEW });
  const req = await t.emp.ok("POST", "/portal/access-requests", { shareId: share.id, level: "READ", justification: `Acceptance: ${shareName} reporting` });
  await t.admin.ok("POST", `/tickets/${req.ticketId}/access-request`, { action: "approve", note: "Acceptance: approved by IT on the owner's behalf" });
  const run = await waitFor(async () => {
    const a = (await t.admin.ok("GET", `/tickets/${req.ticketId}/automation`)).automation;
    return a && !["QUEUED", "RUNNING"].includes(a.status) ? a : null;
  }, 180_000, `${t.label}'s Automated Support run`);
  return { emp, share, ticketId: req.ticketId, run };
}
await step(10, "Run automated technicians in both environments", async () => {
  [A.auto, B.auto] = await Promise.all([automationFor(A, "Finance"), automationFor(B, "Operations")]);
  for (const t of [A, B]) expect(t.auto.run.status === "SUCCEEDED", `${t.label}: run ${t.auto.run.status} (${t.auto.run.failureReason ?? ""})`);
  return `A: ${A.auto.emp.username} → Finance (${A.auto.run.status}); B: ${B.auto.emp.username} → Operations (${B.auto.run.status})`;
});

await step(11, "Verify no cross-environment changes", async () => {
  const fsGroup = (t, share) => psql(`SELECT string_agg(g.name, ',') FROM group_membership m JOIN security_group g ON g.environment_id = m.environment_id AND g.id = m.group_id
    WHERE m.environment_id = '${uuid(t.env)}' AND m.employee_id = '${t.auto.emp.id}' AND g.name LIKE 'FS-${share}%'`);
  expect(fsGroup(A, "Finance"), "A's requester didn't get Finance access in A");
  expect(fsGroup(B, "Operations"), "B's requester didn't get Operations access in B");
  // The same people exist in both (same ids, cloned from one baseline): each grant stays in its own environment.
  const crossA = psql(`SELECT count(*) FROM group_membership m JOIN security_group g ON g.environment_id = m.environment_id AND g.id = m.group_id
    WHERE m.environment_id = '${A.env}' AND m.employee_id = '${B.auto.emp.id}' AND g.name LIKE 'FS-Operations%'`);
  const crossB = psql(`SELECT count(*) FROM group_membership m JOIN security_group g ON g.environment_id = m.environment_id AND g.id = m.group_id
    WHERE m.environment_id = '${B.env}' AND m.employee_id = '${A.auto.emp.id}' AND g.name LIKE 'FS-Finance%'`);
  expect(crossA === "0" && crossB === "0", `cross-environment grant: A has B's ${crossA}, B has A's ${crossB}`);
  // Every Automated Support action of each run is audited in its own environment only.
  for (const [t, other] of [[A, B], [B, A]]) {
    expect(rowsIn(other.env, "automation_run", `ticket_id = '${t.auto.ticketId}'`) === 0 || A.auto.ticketId === B.auto.ticketId, `${t.label}'s run is visible in ${other.label}'s environment`);
    expect(rowsIn(t.env, "automation_run", `ticket_id = '${t.auto.ticketId}'`) === 1, `${t.label}'s run row missing`);
  }
  expect(fingerprint(A.env).split(" ")[0] !== fp.A1.split(" ")[0] && fingerprint(B.env) !== fp.B1, "fingerprints didn't move with the runs");
  return `A: ${fsGroup(A, "Finance")}; B: ${fsGroup(B, "Operations")}; no grant crossed`;
});

await step(12, "Create a snapshot of Environment A", async () => {
  await sleep(2000); // let the runs' last projections settle
  const r = await A.admin.send("POST", `/api/v1/environments/${A.env}/snapshots`, { name: "Acceptance", description: "§28 step 12" });
  expect(r.status === 201, `snapshot ${r.status} ${JSON.stringify(r.body)}`);
  A.snapshot = r.body;
  fp.A2 = fingerprint(A.env);
  fp.B2 = fingerprint(B.env);
  return `${r.body.rowCount} rows, ${(r.body.sizeBytes / 1024).toFixed(0)} KiB`;
});

await step(13, "Modify several systems in Environment A", async () => {
  const emps = (await A.admin.ok("GET", "/employees?status=ACTIVE")).employees.filter((e) => e.adEnabled && e.department?.name !== "IT");
  await A.admin.ok("POST", `/employees/${emps[3].id}/actions`, { action: "disable" });
  const res = (await A.admin.ok("GET", "/infrastructure")).resources;
  const dhcp = res.find((r) => r.services?.some((s) => s.name === "DHCPServer"));
  const svc = dhcp?.services.find((s) => s.name === "DHCPServer");
  if (svc) await A.admin.ok("POST", "/infrastructure", { action: "stop", serviceId: svc.id });
  await A.admin.ok("POST", "/tickets", { type: "REQ", shortDescription: "Acceptance: made after the snapshot", description: "Should disappear on restore", category: "Hardware",
    priority: "P4", impact: "Low", urgency: "Low", requestingEmployeeId: A.requester });
  const devices = (await A.admin.ok("GET", "/devices")).devices.filter((d) => d.deviceType === "WINDOWS_LAPTOP");
  await A.admin.ok("PATCH", `/devices/${devices[5].id}/network`, { ethernetEnabled: false, wifiEnabled: false });
  A.modified = { employee: emps[3].username, service: svc ? dhcp.name : null, device: devices[5].hostname };
  fp.A3 = fingerprint(A.env);
  expect(fp.A3 !== fp.A2, "the changes didn't register");
  return `disabled ${emps[3].username}; stopped DHCP on ${dhcp?.name}; new ticket; ${devices[5].hostname} adapters off`;
});

await step(14, "Restore the snapshot", async () => {
  const r = await A.admin.send("POST", `/api/v1/environments/${A.env}/snapshots/${A.snapshot.id}/restore`, {});
  expect(r.status === 200, `restore ${r.status} ${JSON.stringify(r.body)}`);
  // A restore ends every simulated sign-in in the environment.
  expect((await A.admin.sim("GET", "/tickets")).status === 401, "simulated session survived the restore");
  await A.admin.simSignIn(A.adminUser, SIM_ADMIN_PASSWORD);
  const snaps = (await A.admin.send("GET", `/api/v1/environments/${A.env}/snapshots`)).body;
  const list = snaps?.snapshots ?? snaps ?? [];
  expect(list.some((s) => s.kind === "SAFETY"), "no safety snapshot");
  return `restored; simulated sign-ins ended; safety snapshot kept (${list.length} snapshots)`;
});

await step(15, "Verify the original state returns", async () => {
  expect(fingerprint(A.env) === fp.A2, "A differs from the snapshot");
  const t = (await A.admin.ok("GET", "/tickets")).tickets;
  expect(!t.some((x) => x.shortDescription === "Acceptance: made after the snapshot"), "the post-snapshot ticket survived");
  expect(t.some((x) => x.id === A.ticket.id), "the step-4 ticket is gone");
  return `fingerprint equals the snapshot's; ${A.modified.employee}, ${A.modified.device}, DHCP and the new ticket back as they were`;
});

await step(16, "Verify Environment B is unchanged", async () => {
  expect(fingerprint(B.env) === fp.B2, "B changed during A's snapshot and restore");
  const snaps = (await B.admin.send("GET", `/api/v1/environments/${B.env}/snapshots`)).body;
  expect((snaps?.snapshots ?? snaps ?? []).length === 0, "B has snapshots");
  expect((await B.admin.send("GET", `/api/v1/environments/${A.env}/snapshots`)).status === 404, "B can list A's snapshots");
  return "fingerprint unchanged; no snapshots; A's snapshots refused (404)";
});

await step(17, "Restart the backend", async () => {
  fp.A4 = fingerprint(A.env);
  fp.B4 = fingerprint(B.env);
  const r = compose(["restart", "backend"]);
  expect(r.status === 0, `restart failed: ${r.stderr}`);
  await waitForApi();
  return "container restarted; API answering";
});

await step(18, "Verify both environments retain their data", async () => {
  expect(fingerprint(A.env) === fp.A4, "A changed across the restart");
  expect(fingerprint(B.env) === fp.B4, "B changed across the restart");
  for (const t of [A, B]) {
    const c = new Client(`${t.label}/after-restart`, PASSWORD);
    await c.platformSignIn(t.email, t.label);
    await c.activate(t.env);
    await c.simSignIn(t.adminUser, SIM_ADMIN_PASSWORD);
    t.after = c;
  }
  expect((await A.after.ok("GET", `/tickets/${A.ticket.id}`)).ticket.number === A.ticket.number, "A's ticket");
  expect((await B.after.sim("GET", `/tickets/${A.ticket.id}`)).status === 404, "A's ticket visible to B after restart");
  const g = (await B.after.ok("GET", `/groups/${B.grant.group}`)).group;
  expect(g.members.some((m) => m.employeeId === B.grant.employee), "B's group change lost");
  return `both fingerprints unchanged; ${A.ticket.number} still in A only; ${B.grant.username} still in ${B.grant.groupName} in B`;
});

if (!KEEP) {
  for (const t of [A, B]) {
    if (!t.env) continue;
    const c = t.after ?? t.admin;
    const d = await c.send("DELETE", `/api/v1/environments/${t.env}`, { confirmName: t.envName });
    if (d.status !== 204) console.warn(`couldn't delete ${t.label}'s environment ${t.env}: ${d.status}`);
  }
}

const failed = results.filter((r) => !r.ok);
console.log(`\n§28: ${results.length - failed.length}/${results.length} steps passed${KEEP ? " (environments kept)" : ""}`);
process.exitCode = failed.length ? 1 : 0;
