#!/usr/bin/env node
/**
 * Production deployment acceptance test (original prompt §29, steps 1–17), on this machine only.
 *
 *   node scripts/migration/acceptance/deploy-acceptance.mjs [--keep] [--report <file.json>]
 *
 * Builds the production images and starts deploy/compose.prod.yml as a separate, throwaway compose project
 * ("mrta-accept": its own volumes and images, Caddy on 127.0.0.1:8088 over plain HTTP). It never touches the
 * development stack's data or prisma/dev.db. Passwords for the throwaway stack are generated into a temporary env
 * file (mode 600) and never printed. At the end the project and its volumes are removed, unless --keep.
 * Exit code 1 if any step fails.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PROJECT = "mrta-accept";
const PORT = 8088;
const KEEP = process.argv.includes("--keep");
const REPORT = process.argv.includes("--report") ? process.argv[process.argv.indexOf("--report") + 1] : null;

// The stack under test, for lib.mjs (set before importing it).
const work = mkdtempSync(join(tmpdir(), "mrta-accept-"));
const envFile = join(work, "accept.env");
const secret = () => randomBytes(24).toString("base64url");
const generated = { MRTA_DB_SUPERUSER_PASSWORD: secret(), MRTA_DB_OWNER_PASSWORD: secret(), MRTA_DB_APP_PASSWORD: secret() };
writeFileSync(envFile, Object.entries({
  MRTA_PROJECT: PROJECT, MRTA_IMAGE_PREFIX: PROJECT, MRTA_SITE_ADDRESS: ":80", MRTA_PUBLIC_URL: `http://127.0.0.1:${PORT}`,
  MRTA_SECURE_COOKIES: "false", MRTA_BIND_ADDRESS: "127.0.0.1", MRTA_HTTP_PORT: String(PORT), MRTA_HTTPS_PORT: "8448",
  MRTA_BACKEND_MEMORY: "1g", ...generated,
  // The real account-cleanup scheduler, firing every 20 seconds instead of every 15 minutes (step 19 waits for it).
  MRTA_RETENTION_SCHEDULE: "*/20 * * * * *",
}).map(([k, v]) => `${k}=${v}`).join("\n") + "\n", { mode: 0o600 });
process.env.MRTA_COMPOSE_FILE = "deploy/compose.prod.yml";
process.env.MRTA_ENV_FILE = envFile;
process.env.MRTA_BACKEND_URL = `http://127.0.0.1:${PORT}`;
const { BASE, Client, awaitReady, compose, expect, fingerprint, provision, psql, reporter, root, rowsIn, sleep, waitFor, waitForApi } = await import("./lib.mjs");

const dotenv = Object.fromEntries(
  (existsSync(join(root, ".env")) ? readFileSync(join(root, ".env"), "utf8") : "").split("\n").map((l) => l.match(/^\s*([A-Z0-9_]+)\s*=\s*"?(.*?)"?\s*$/)).filter(Boolean).map((m) => [m[1], m[2]]),
);
const LOCAL_ADMIN_PASSWORD = process.env.MRTA_ADMIN_PASSWORD ?? dotenv.MRTA_ADMIN_PASSWORD; // only searched for (step 16), never sent or printed
const SIM_ADMIN_PASSWORD = `Accept-${randomBytes(6).toString("hex")}!A1`;
const PASSWORD = "deployment acceptance password";
const IMAGES = { backend: `${PROJECT}-backend:latest`, frontend: `${PROJECT}-frontend:latest` };
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { cwd: root, encoding: "utf8", maxBuffer: 1 << 28, ...opts });
const must = (r, what) => {
  if (r.status !== 0) throw new Error(`${what} failed: ${(r.stderr || r.stdout || "").trim().split("\n").slice(-6).join(" | ")}`);
  return r.stdout;
};
const dc = (args, opts) => must(compose(args, opts), `docker compose ${args[0]}`);
const deployEnv = { ...process.env, MRTA_ENV_FILE: envFile };
const report = { startedAt: new Date().toISOString(), steps: [], measurements: {} };
const { results, step } = reporter();
const A = { admin: new Client("A/admin", PASSWORD), email: "deploy-a@example.test", label: "Deploy A" };
const B = { admin: new Client("B/admin", PASSWORD), email: "deploy-b@example.test", label: "Deploy B" };

if (!PROJECT.startsWith("mrta-accept")) throw new Error("refusing: not the throwaway project");
const teardown = () => compose(["down", "-v", "--remove-orphans"]);

console.log(`Deployment acceptance test (§29), project ${PROJECT} on ${BASE}\n`);
teardown(); // a previous --keep run of this same throwaway project

await step(1, "Build production Docker images", async () => {
  const t0 = Date.now();
  dc(["build", "backend", "frontend"]);
  report.measurements.buildSeconds = Math.round((Date.now() - t0) / 1000);
  const sizes = Object.fromEntries(Object.entries(IMAGES).map(([k, img]) => [k, Number(must(run("docker", ["image", "inspect", img, "--format", "{{.Size}}"]), "inspect").trim())]));
  report.measurements.imageBytes = sizes;
  return `backend ${(sizes.backend / 1e6).toFixed(0)} MB, frontend ${(sizes.frontend / 1e6).toFixed(0)} MB, ${report.measurements.buildSeconds}s`;
});

await step(2, "Verify ARM64 compatibility", async () => {
  const out = [];
  for (const img of [IMAGES.backend, IMAGES.frontend, "postgres:17-alpine", "caddy:2-alpine"]) {
    if (img.includes("alpine")) must(run("docker", ["pull", "-q", img]), `pull ${img}`);
    const arch = must(run("docker", ["image", "inspect", img, "--format", "{{.Architecture}}/{{.Os}}"]), "inspect").trim();
    const uname = must(run("docker", ["run", "--rm", "--entrypoint", "uname", img, "-m"]), `run ${img}`).trim();
    expect(arch === "arm64/linux" && uname === "aarch64", `${img}: ${arch}, uname ${uname}`);
    out.push(img.split(":")[0].replace(`${PROJECT}-`, ""));
  }
  // The runtimes really run on arm64, not just the image label.
  const jvm = run("docker", ["run", "--rm", "--entrypoint", "java", IMAGES.backend, "-XshowSettings:properties", "-version"]).stderr;
  expect(/os\.arch = aarch64/.test(jvm), "JVM is not aarch64");
  expect(must(run("docker", ["run", "--rm", "--entrypoint", "node", IMAGES.frontend, "-p", "process.arch"]), "node").trim() === "arm64", "Node is not arm64");
  return `linux/arm64 images, aarch64 at runtime: ${out.join(", ")}; JVM and Node report arm64`;
});

await step(3, "Start the full stack in a clean environment", async () => {
  const before = run("docker", ["volume", "ls", "-q", "--filter", `label=com.docker.compose.project=${PROJECT}`]).stdout.trim();
  expect(!before, `leftover volumes: ${before}`);
  const t0 = Date.now();
  dc(["up", "-d", "--no-build"]);
  await waitFor(async () => {
    const ps = compose(["ps", "--format", "json"]).stdout.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    return ps.length === 4 && ps.every((s) => s.State === "running" && (!s.Health || s.Health === "healthy")) ? ps : null;
  }, 300_000, "all four services healthy");
  await waitForApi();
  report.measurements.coldStartSeconds = Math.round((Date.now() - t0) / 1000);
  const home = await fetch(`${BASE}/login`);
  expect(home.status === 200, `/login → ${home.status}`);
  return `postgres, backend, frontend, caddy up with new volumes in ${report.measurements.coldStartSeconds}s; /login 200 through Caddy`;
});

await step(4, "Apply database migrations", async () => {
  const files = readdirSync(join(root, "backend/src/main/resources/db/migration")).filter((f) => /^V\d+__.*\.sql$/.test(f)).length;
  const [ok, failed, top] = psql("SELECT count(*) FILTER (WHERE success), count(*) FILTER (WHERE NOT success), max(version::int) FROM flyway_schema_history WHERE version IS NOT NULL").split("|");
  expect(Number(ok) === files && failed === "0", `flyway: ${ok} applied, ${failed} failed, ${files} files`);
  expect(psql("SELECT rolbypassrls OR rolsuper FROM pg_roles WHERE rolname = 'mrta_app'") === "f", "the application role can bypass RLS");
  // The organization new environments are cloned from: a fresh deterministic seed (never prisma/dev.db).
  const baseline = join(work, "baseline.db");
  must(run("node", ["scripts/migration/build-baseline.mjs", baseline]), "build-baseline");
  must(run("deploy/install-baseline.sh", [baseline], { env: deployEnv }), "install-baseline");
  const templates = psql("SELECT count(*) FROM environment_template");
  expect(Number(templates) >= 1, "no baseline template");
  return `Flyway V1–V${top} (${ok}/${files}) as mrta_owner; mrta_app NOBYPASSRLS; baseline template installed`;
});

await step(5, "Register two test users", async () => {
  const a = await A.admin.platformSignIn(A.email, A.label);
  const b = await B.admin.platformSignIn(B.email, B.label);
  expect(a === "registered" && b === "registered", `expected new accounts on a clean database (${a}, ${b})`);
  return `${A.email}, ${B.email} (through Caddy)`;
});

await step(6, "Provision independent environments", async () => {
  for (const t of [A, B]) await provision(t);
  for (const t of [A, B]) await awaitReady(t, SIM_ADMIN_PASSWORD);
  expect((await A.admin.send("GET", `/api/v1/environments/${B.env}`)).status === 404, "A can see B's environment");
  expect((await B.admin.send("GET", `/api/v1/environments/${A.env}/tickets`)).status === 404, "B can read A's tickets");
  const employees = (await A.admin.ok("GET", "/employees")).employees.length;
  return `A ${A.env.slice(0, 8)} and B ${B.env.slice(0, 8)} READY (${employees} employees each); cross-access 404`;
});

await step(7, "Exercise Service Desk workflows", async () => {
  const me = (await A.admin.ok("GET", "/auth/me")).operator;
  const employees = (await A.admin.ok("GET", "/employees?status=ACTIVE")).employees.filter((e) => e.adEnabled && e.department?.name !== "IT");
  const requester = employees[0].id;
  // A manual request through its whole lifecycle; resolving requires a structured resolution.
  const req = (await A.admin.ok("POST", "/tickets", { type: "REQ", shortDescription: "Deploy test: monitor arm", description: "Needs a monitor arm", category: "Hardware", priority: "P4", impact: "Low", urgency: "Low", requestingEmployeeId: requester })).ticket;
  await A.admin.ok("PATCH", `/tickets/${req.id}`, { assignedTechnicianId: me.id });
  await A.admin.ok("PATCH", `/tickets/${req.id}`, { status: "IN_PROGRESS" });
  await A.admin.ok("POST", `/tickets/${req.id}/comments`, { body: "Checked the desk; arm is fitted.", visibility: "INTERNAL" });
  const bare = await A.admin.sim("PATCH", `/tickets/${req.id}`, { status: "RESOLVED" });
  expect(bare.status >= 400, `resolved without a resolution (${bare.status})`);
  await A.admin.ok("PATCH", `/tickets/${req.id}`, { status: "RESOLVED", resolution: { causeUnknown: true, action: "Fitted the monitor arm", verification: "User confirmed" } });
  await A.admin.ok("PATCH", `/tickets/${req.id}`, { status: "CLOSED", resolutionNotes: "Closed after confirming the arm was fitted and works." });
  // A real fault: the ticket can't be resolved while the fault is there; fixing it lets the sweep resolve it.
  const laptop = (await A.admin.ok("GET", "/devices")).devices.find((d) => d.deviceType === "WINDOWS_LAPTOP" && d.onlineStatus === "ONLINE");
  await A.admin.ok("PATCH", `/devices/${laptop.id}/settings`, { action: "bluetooth", enabled: false });
  const bt = (await A.admin.ok("POST", "/tickets", { type: "INC", shortDescription: "Bluetooth headset won't connect", description: "Bluetooth is off", category: "Hardware", priority: "P3", impact: "Low", urgency: "Medium",
    requestingEmployeeId: requester, affectedDeviceId: laptop.id, resolutionCheck: `bluetooth_on:${laptop.id}` })).ticket;
  const early = await A.admin.sim("PATCH", `/tickets/${bt.id}`, { status: "RESOLVED", resolution: { causeUnknown: true, action: "Turned Bluetooth on", verification: "Headset pairs" } });
  expect(early.status >= 400, `resolved with the fault still present (${early.status})`);
  await A.admin.ok("PATCH", `/devices/${laptop.id}/settings`, { action: "bluetooth", enabled: true });
  const done = await waitFor(async () => {
    const t = (await A.admin.ok("GET", `/tickets/${bt.id}`)).ticket;
    return ["RESOLVED", "CLOSED"].includes(t.status) ? t : null;
  }, 60_000, "the validated fix to resolve the ticket");
  const closed = (await A.admin.ok("GET", `/tickets/${req.id}`)).ticket.status;
  return `${req.number}: assigned → in progress → note → resolve refused without resolution → resolved → ${closed}; ${bt.number}: refused while faulty, ${done.status} once fixed`;
});

const monitoringDns = async () => {
  await A.admin.ok("POST", "/monitoring", { action: "resume" });
  const tree = (await A.admin.ok("GET", "/monitoring")).tree ?? [];
  const dev = tree.flatMap((s) => s.groups.flatMap((g) => g.devices)).find((d) => d.name.endsWith("-DNS01"));
  return dev?.sensors.find((s) => s.type === "DNS");
};
await step(8, "Exercise infrastructure troubleshooting", async () => {
  const res = (await A.admin.ok("GET", "/infrastructure")).resources;
  const dns = res.find((r) => r.name.endsWith("-DNS01"));
  A.dnsSvc = dns.services.find((s) => s.name === "DNS").id;
  A.dnsBefore = await monitoringDns();
  await A.admin.ok("POST", "/infrastructure", { action: "stop", serviceId: A.dnsSvc });
  const broken = (await A.admin.ok("GET", "/infrastructure")).resources.find((r) => r.id === dns.id);
  expect(broken.status !== "Online", "server still Online with DNS stopped");
  A.dnsDown = await waitFor(async () => {
    const s = await monitoringDns();
    return s && s.status !== A.dnsBefore.status ? s : null;
  }, 60_000, "monitoring to see DNS fail");
  await A.admin.ok("POST", "/infrastructure", { action: "start", serviceId: A.dnsSvc });
  const fixed = (await A.admin.ok("GET", "/infrastructure")).resources.find((r) => r.id === dns.id);
  expect(fixed.status === "Online", `after starting DNS: ${fixed.status}`);
  expect((await B.admin.ok("GET", "/infrastructure")).resources.find((r) => r.name.endsWith("-DNS01")).status === "Online", "B affected");
  return `${dns.name}: DNS stopped → ${broken.status}, started → ${fixed.status}; B untouched`;
});

await step(9, "Verify monitoring updates", async () => {
  const back = await waitFor(async () => {
    const s = await monitoringDns();
    return s && s.status === A.dnsBefore.status ? s : null;
  }, 60_000, "monitoring to see DNS recover");
  return `DNS sensor on the DNS01 server: ${A.dnsBefore.status} → ${A.dnsDown.status} → ${back.status}`;
});

await step(10, "Verify real-time events", async () => {
  const t = (await A.admin.ok("POST", "/tickets", { type: "INC", shortDescription: "Deploy test: live updates", description: "Stream check", category: "Software", priority: "P4", impact: "Low", urgency: "Low",
    requestingEmployeeId: (await A.admin.ok("GET", "/employees?status=ACTIVE")).employees[1].id })).ticket;
  // The UI's path: /api/tickets/<id>/stream through Caddy (rewritten to Spring), read as it arrives.
  const ctl = new AbortController();
  const res = await fetch(`${BASE}/api/tickets/${t.id}/stream`, { headers: { ...A.admin.headers("GET"), accept: "text/event-stream" }, signal: ctl.signal });
  expect(res.status === 200 && /event-stream/.test(res.headers.get("content-type") ?? ""), `stream ${res.status} ${res.headers.get("content-type")}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const seen = [];
  const reading = (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buf += decoder.decode(value, { stream: true });
      for (const m of buf.matchAll(/event:\s*(\w+)\ndata:\s*(.*)\n/g)) seen.push({ event: m[1], data: m[2], at: Date.now() });
      buf = buf.slice(buf.lastIndexOf("\n\n") + 1);
    }
  })().catch(() => {});
  await sleep(2500);
  const t0 = Date.now();
  await A.admin.ok("PATCH", `/tickets/${t.id}`, { status: "IN_PROGRESS" });
  const ev = await waitFor(async () => seen.find((e) => e.at >= t0 && e.event === "activity" && /"INVESTIGATION_STARTED"/.test(e.data)), 20_000, "the In Progress event on the open stream");
  ctl.abort();
  await reading;
  return `INVESTIGATION_STARTED (moved to In Progress) pushed ${ev.at - t0} ms after the change, over SSE through Caddy`;
});

await step(11, "Verify snapshot restoration", async () => {
  const before = fingerprint(A.env);
  const snap = await A.admin.send("POST", `/api/v1/environments/${A.env}/snapshots`, { name: "Deploy test", description: "§29 step 11" });
  expect(snap.status === 201, `snapshot ${snap.status}`);
  const emp = (await A.admin.ok("GET", "/employees?status=ACTIVE")).employees.find((e) => e.adEnabled && e.department?.name !== "IT");
  await A.admin.ok("POST", `/employees/${emp.id}/actions`, { action: "disable" });
  await A.admin.ok("POST", "/infrastructure", { action: "stop", serviceId: A.dnsSvc });
  expect(fingerprint(A.env) !== before, "changes not visible");
  const r = await A.admin.send("POST", `/api/v1/environments/${A.env}/snapshots/${snap.body.id}/restore`, {});
  expect(r.status === 200, `restore ${r.status}`);
  expect(fingerprint(A.env) === before, "state after restore differs from the snapshot");
  await A.admin.simSignIn(A.adminUser, SIM_ADMIN_PASSWORD);
  return `${snap.body.rowCount} rows; ${emp.username} disabled and DNS stopped, then restored: fingerprint equal`;
});

await step(12, "Restart containers", async () => {
  A.fp = fingerprint(A.env);
  B.fp = fingerprint(B.env);
  A.tickets = rowsIn(A.env, "ticket", "true");
  dc(["restart"]);
  await waitForApi();
  return "postgres, backend, frontend and caddy restarted; API answering";
});

await step(13, "Verify persistence", async () => {
  expect(fingerprint(A.env) === A.fp && fingerprint(B.env) === B.fp, "data changed across the restart");
  expect(rowsIn(A.env, "ticket", "true") === A.tickets, "ticket count changed");
  for (const t of [A, B]) {
    t.admin = new Client(`${t.label}/after-restart`, PASSWORD);
    expect((await t.admin.platformSignIn(t.email, t.label)) === "signed in", `${t.label}: account lost`);
    await t.admin.activate(t.env);
    await t.admin.simSignIn(t.adminUser, SIM_ADMIN_PASSWORD);
  }
  const snaps = (await A.admin.send("GET", `/api/v1/environments/${A.env}/snapshots`)).body;
  expect((snaps?.snapshots ?? snaps ?? []).length >= 2, "snapshots lost");
  expect((await fetch(`${BASE}/login`)).status === 200, "frontend");
  return "fingerprints, accounts, environments, simulated admin passwords and snapshot files all kept";
});

await step(14, "Test database backup and restoration", async () => {
  const dir = join(work, "backup");
  must(run("deploy/backup.sh", [dir], { env: deployEnv }), "backup.sh");
  const fpA = fingerprint(A.env);
  const fpB = fingerprint(B.env);
  const total = psql("SELECT count(*) FROM ticket");
  // Changes after the backup, then a restore: they must be gone, and everything before them back.
  await A.admin.ok("POST", "/tickets", { type: "REQ", shortDescription: "Deploy test: after the backup", description: "Should disappear", category: "Hardware", priority: "P4", impact: "Low", urgency: "Low",
    requestingEmployeeId: (await A.admin.ok("GET", "/employees?status=ACTIVE")).employees[2].id });
  await B.admin.ok("POST", "/infrastructure", { action: "stop", serviceId: (await B.admin.ok("GET", "/infrastructure")).resources.find((r) => r.name.endsWith("-DNS01")).services.find((s) => s.name === "DNS").id });
  expect(fingerprint(A.env) !== fpA && fingerprint(B.env) !== fpB, "changes not visible");
  const refused = run("deploy/restore.sh", [dir], { env: deployEnv });
  expect(refused.status === 2, "restore ran without --yes");
  must(run("deploy/restore.sh", [dir, "--yes"], { env: deployEnv }), "restore.sh");
  await waitForApi();
  expect(fingerprint(A.env) === fpA && fingerprint(B.env) === fpB && psql("SELECT count(*) FROM ticket") === total, "restored data differs from the backup");
  for (const t of [A, B]) {
    t.admin = new Client(`${t.label}/after-restore`, PASSWORD);
    await t.admin.platformSignIn(t.email, t.label);
    await t.admin.activate(t.env);
    await t.admin.simSignIn(t.adminUser, SIM_ADMIN_PASSWORD);
  }
  const snaps = (await A.admin.send("GET", `/api/v1/environments/${A.env}/snapshots`)).body;
  const list = snaps?.snapshots ?? snaps ?? [];
  const latest = list.find((s) => s.kind !== "SAFETY");
  const rr = await A.admin.send("POST", `/api/v1/environments/${A.env}/snapshots/${latest.id}/restore`, {});
  expect(rr.status === 200, `snapshot restore after a backup restore: ${rr.status} ${JSON.stringify(rr.body)}`);
  await A.admin.simSignIn(A.adminUser, SIM_ADMIN_PASSWORD);
  const size = run("du", ["-sk", dir]).stdout.split("\t")[0];
  report.measurements.backupKiB = Number(size);
  return `pg_dump + snapshot files (${size} KiB, SHA-256 checked); restore refused without --yes; both environments back to the backup; snapshot files usable after it`;
});

await step(15, "Test security boundaries", async () => {
  const anon = new Client("anonymous", "x");
  const checks = [];
  const is = async (what, got, want) => {
    expect(want.includes(got), `${what}: ${got}, wanted ${want}`);
    checks.push(what);
  };
  await is("platform API without sign-in", (await anon.send("GET", "/api/v1/environments")).status, [401]);
  await is("simulator API without sign-in", (await anon.send("GET", "/api/v1/sim/tickets")).status, [401, 403]);
  await is("UI's /api path without sign-in", (await anon.send("GET", "/api/tickets")).status, [401, 403]);
  await is("another trainee's environment", (await B.admin.send("GET", `/api/v1/environments/${A.env}`)).status, [404]);
  await is("another trainee's data by path", (await B.admin.send("GET", `/api/v1/environments/${A.env}/employees`)).status, [404]);
  await is("activating another trainee's environment", (await B.admin.send("POST", `/api/v1/environments/${A.env}/activate`, {})).status, [404]);
  await is("deleting another trainee's environment", (await B.admin.send("DELETE", `/api/v1/environments/${A.env}`, { confirmName: A.envName })).status, [404]);
  // CSRF: a state-changing call without the token is refused even with a valid session.
  const noCsrf = await fetch(`${BASE}/api/v1/sim/tickets`, { method: "POST", headers: { cookie: A.admin.headers("GET").cookie, "content-type": "application/json" }, body: "{}" });
  await is("POST without the CSRF token", noCsrf.status, [403]);
  // A simulated employee (portal) can't use staff routes; the simulated admin has no platform powers.
  const emp = (await A.admin.ok("GET", "/employees?status=ACTIVE")).employees.find((e) => e.adEnabled && !e.adLockedOut && e.department?.name !== "Information Technology" && !["admin", "tech", "system.monitor"].includes(e.username));
  await A.admin.ok("POST", "/admin/portal-accounts", { employeeId: emp.id, password: "Deploy-Start1!" });
  const portal = new Client("A/portal", PASSWORD);
  await portal.platformSignIn(A.email, A.label);
  await portal.activate(A.env);
  await portal.simSignIn(emp.username, "Deploy-Start1!");
  await is("portal employee on a staff route", (await portal.sim("GET", "/employees")).status, [401, 403]);
  const platformMe = (await A.admin.send("GET", "/api/v1/auth/me")).body;
  const simRole = (await A.admin.ok("GET", "/auth/me")).operator?.role;
  const platformRole = platformMe?.role ?? platformMe?.account?.role;
  expect(simRole === "ADMIN" && platformRole === "TRAINEE", `simulated ${simRole}, platform ${platformRole}`);
  checks.push("simulated ADMIN stays a platform TRAINEE");
  // Platform administration: refused to trainees; the first administrator is made with deploy/grant-admin.sh.
  await is("platform administration as a trainee", (await B.admin.send("GET", "/api/v1/admin/accounts")).status, [403]);
  await is("development mail outbox in production", (await anon.send("GET", "/api/v1/dev/outbox")).status, [404]);
  await is("direct development outbox in production", (await anon.send("GET", "/dev/outbox?format=json")).status, [404]);
  await is("local mail links in production", (await anon.send("GET", "/dev/local-mail-link?to=a%40example.test&kind=reset")).status, [404]);
  must(run("deploy/grant-admin.sh", [A.email], { env: deployEnv }), "grant-admin.sh");
  await sleep(11_000); // a session picks up a new role within 10 seconds
  const adminList = await A.admin.send("GET", "/api/v1/admin/accounts");
  await is("platform administration after deploy/grant-admin.sh", adminList.status, [200]);
  expect(JSON.stringify(adminList.body).includes(B.email), "administrator doesn't see the other account");
  await is("an administrator opening another trainee's environment", (await A.admin.send("GET", `/api/v1/environments/${B.env}/snapshots`)).status, [404]);
  // Nothing internal is reachable through the proxy, and only the proxy publishes ports.
  await is("actuator through Caddy", (await fetch(`${BASE}/actuator/health`)).status, [404]);
  await is("OpenAPI docs disabled", (await fetch(`${BASE}/api/v1/openapi`)).status, [401, 404]);
  for (const svc of ["postgres", "backend", "frontend"]) {
    const published = compose(["port", svc, svc === "postgres" ? "5432" : svc === "backend" ? "8080" : "3000"]).stdout.trim();
    expect(!published || published.endsWith(":0"), `${svc} publishes a port: ${published}`);
  }
  checks.push("only Caddy publishes ports");
  const h = (await fetch(`${BASE}/login`)).headers;
  for (const name of ["x-content-type-options", "x-frame-options", "referrer-policy", "strict-transport-security"]) expect(h.get(name), `missing ${name}`);
  expect(!h.get("server") && !h.get("x-powered-by"), "server banner exposed");
  checks.push("security headers, no server banner");
  return `${checks.length} checks: ${checks.join("; ")}`;
});

await step(16, "Verify no development secrets are exposed", async () => {
  const found = [];
  // No env files, databases or private keys in either image.
  for (const img of Object.values(IMAGES)) {
    const files = run("docker", ["run", "--rm", "--entrypoint", "sh", img, "-c",
      "find / -xdev \\( -name '.env' -o -name '.env.*' -o -name '*.db' -o -name '*.sqlite' -o -name '*.pem' -o -name 'id_rsa*' \\) -not -path '/proc/*' -not -path '/usr/share/*' -not -path '/etc/ssl/*' -not -path '/usr/lib/ssl/*' 2>/dev/null"]).stdout.trim();
    if (files) found.push(`${img}: ${files.replace(/\n/g, ", ")}`);
  }
  // The local administrator password appears in no image (searched for over stdin, never in argv or env).
  if (LOCAL_ADMIN_PASSWORD) {
    for (const img of Object.values(IMAGES)) {
      const hits = run("docker", ["run", "--rm", "-i", "--entrypoint", "sh", img, "-c", "IFS= read -r p; grep -rlF -- \"$p\" /app /etc /data 2>/dev/null | head -3"], { input: `${LOCAL_ADMIN_PASSWORD}\n` }).stdout.trim();
      if (hits) found.push(`${img} contains the local admin password: ${hits}`);
    }
    const tracked = run("git", ["grep", "-lF", "-f", "/dev/stdin"], { input: `${LOCAL_ADMIN_PASSWORD}\n` }).stdout.trim();
    if (tracked) found.push(`tracked files contain the local admin password: ${tracked}`);
  }
  // Images carry no credentials in their configuration; the running stack uses the generated passwords, not dev defaults.
  for (const img of Object.values(IMAGES)) {
    const env = must(run("docker", ["image", "inspect", img, "--format", "{{json .Config.Env}}"]), "inspect");
    if (/PASSWORD|SECRET|TOKEN/i.test(env)) found.push(`${img} image env: ${env.match(/"[^"]*(PASSWORD|SECRET|TOKEN)[^"]*"/gi)?.map((v) => v.split("=")[0]).join(", ")}`);
  }
  const containerEnv = must(compose(["exec", "-T", "backend", "env"]), "env");
  for (const dev of ["mrta_app_dev", "mrta_owner_dev", "postgres_dev"]) if (containerEnv.includes(dev)) found.push(`backend uses the dev default ${dev}`);
  const trackedEnv = run("git", ["ls-files"]).stdout.split("\n").filter((f) => /(^|\/)\.env($|\.)/.test(f) && !f.endsWith(".env.example"));
  if (trackedEnv.length) found.push(`tracked env files: ${trackedEnv.join(", ")}`);
  // The API never returns password hashes.
  const accounts = JSON.stringify(await A.admin.ok("GET", "/admin/portal-accounts"));
  if (/\$2[aby]\$|passwordHash/i.test(accounts)) found.push("portal accounts API returns password hashes");
  expect(!found.length, found.join("; "));
  return "no env files, databases or keys in the images; local admin password in no image or tracked file; generated DB passwords in use; no hashes in API output";
});

await step(17, "Verify resource consumption is documented", async () => {
  const stats = must(run("docker", ["stats", "--no-stream", "--format", "{{json .}}"]), "docker stats").trim().split("\n").map((l) => JSON.parse(l)).filter((s) => s.Name.startsWith(`${PROJECT}-`));
  report.measurements.containers = Object.fromEntries(stats.map((s) => [s.Name.replace(`${PROJECT}-`, "").replace(/-\d+$/, ""), { mem: s.MemUsage, cpu: s.CPUPerc }]));
  report.measurements.databaseBytes = Number(psql("SELECT pg_database_size('mrta')"));
  const doc = existsSync(join(root, "docs/DEPLOYMENT.md")) ? readFileSync(join(root, "docs/DEPLOYMENT.md"), "utf8") : "";
  expect(/##\s+\d*\.?\s*Resource/i.test(doc), "docs/DEPLOYMENT.md has no resource section");
  return Object.entries(report.measurements.containers).map(([k, v]) => `${k} ${v.mem.split(" / ")[0]}`).join(", ") + `; database ${(report.measurements.databaseBytes / 1e6).toFixed(0)} MB; documented in docs/DEPLOYMENT.md`;
});

/** A guest demo through the proxy: challenge, proof of work, start. */
async function startGuest(name) {
  const g = new Client(name, "");
  await g.send("GET", "/api/v1/auth/csrf");
  const ch = await g.send("POST", "/api/v1/guest/challenge", {});
  expect(ch.status === 200, `challenge: ${ch.status}`);
  const zeroBits = (buf, bits) => [...Array(bits).keys()].every((i) => !(buf[i >> 3] & (0x80 >> (i & 7))));
  let n = 0;
  while (!zeroBits(createHash("sha256").update(`${ch.body.challenge}:${n.toString(36)}`).digest(), ch.body.difficulty)) n++;
  const started = await g.send("POST", "/api/v1/guest/start", { challenge: ch.body.challenge, solution: n.toString(36) });
  return { g, started };
}

await step(18, "Guest demo, persistent sessions and the inactivity policy through the proxy", async () => {
  const { g, started } = await startGuest("guest");
  expect(started.status === 200, `guest start: ${started.status} ${JSON.stringify(started.body)}`);
  const cookie = started.headers.getSetCookie().find((c) => c.startsWith("MRTA_PLATFORM_SESSION="));
  // This rehearsal is plain HTTP with MRTA_SECURE_COOKIES=false; a real deployment sets Secure (SessionCookieIT proves the flag reaches the cookie).
  const wantSecure = !/^MRTA_SECURE_COOKIES=false$/m.test(readFileSync(envFile, "utf8"));
  expect(cookie && /HttpOnly/i.test(cookie) && /Secure/i.test(cookie) === wantSecure && /SameSite=Lax/i.test(cookie) && /Max-Age=604800/i.test(cookie),
    `session cookie flags: ${cookie?.replace(/=[^;]+/, "=…")}`);
  await g.send("GET", "/api/v1/auth/csrf");
  const me = (await g.send("GET", "/api/v1/auth/me")).body;
  expect(me?.guest === true && me.email === null && me.expiresAt, "not a guest");
  expect((await g.send("GET", "/api/v1/sim/tickets")).status === 200, "the guest can't use its simulator");
  expect((await g.send("POST", "/api/v1/environments", { name: "more" })).status === 403, "a guest created a second environment");
  expect((await g.send("GET", `/api/v1/environments/${A.env}`)).status === 404, "a guest reached another environment");
  dc(["restart", "backend"]);
  await waitForApi();
  expect((await g.send("GET", "/api/v1/auth/me")).status === 200, "the guest session didn't survive a backend restart");
  expect(Number(psql(`SELECT count(*) FROM spring_session WHERE principal_name = '${me.accountId}'`)) >= 1, "session not stored");
  expect((await g.send("POST", "/api/v1/guest/end", {})).status === 204, "ending the demo");
  expect(psql(`SELECT count(*) FROM platform_account WHERE id = '${me.accountId}'`) === "0", "guest account left behind");
  expect(psql(`SELECT count(*) FROM training_environment WHERE id = '${me.activeEnvironmentId}'`) === "0", "guest environment left behind");
  expect(psql(`SELECT count(*) FROM spring_session WHERE principal_name = '${me.accountId}'`) === "0", "guest sessions left behind");
  // New registrations are under the 7-day policy from the start, with their activity recorded.
  const policy = psql(`SELECT count(*) FROM platform_account WHERE email IN ('${A.email}', '${B.email}') AND retention_applies_from IS NOT NULL AND last_activity_at IS NOT NULL`);
  expect(policy === "2", `registered accounts not under the policy (${policy})`);
  return "proof of work, guest signed in (HttpOnly, SameSite=Lax, 7-day persistent cookie; Secure as configured), restricted, isolated; session survived a backend restart; ending the demo removed account, environment and sessions; A and B under the 7-day policy";
});

await step(19, "Guest expiry and inactivity cleanup by the scheduler after a backend restart (incl. an interrupted deletion)", async () => {
  const { g, started } = await startGuest("guest-expiring");
  expect(started.status === 200, `guest start: ${started.status}`);
  await g.send("GET", "/api/v1/auth/csrf");
  const guest = (await g.send("GET", "/api/v1/auth/me")).body;
  const trainee = async (label, email) => {
    const t = { admin: new Client(label, PASSWORD), email, label };
    await t.admin.platformSignIn(email, label);
    await provision(t);
    await waitFor(async () => psql(`SELECT status FROM training_environment WHERE id = '${t.env}'`) === "READY", 180_000, `${label}'s environment`);
    t.id = psql(`SELECT id FROM platform_account WHERE lower(email) = lower('${email}')`);
    return t;
  };
  const C = await trainee("Inactive C", "deploy-c@example.test"); // inactive for 8 days
  const D = await trainee("Interrupted D", "deploy-d@example.test"); // a deletion that had started when the backend stopped
  const aEnvBefore = psql(`SELECT count(*) FROM training_environment WHERE owner_account_id = (SELECT id FROM platform_account WHERE lower(email) = lower('${A.email}'))`);

  dc(["stop", "backend"]);
  psql(`UPDATE platform_account SET expires_at = now() - interval '1 minute' WHERE id = '${guest.accountId}' AND role = 'GUEST'`);
  psql(`UPDATE platform_account SET retention_applies_from = now() - interval '8 days', last_activity_at = now() - interval '8 days' WHERE id IN ('${C.id}', '${D.id}')`);
  psql(`UPDATE platform_account SET deletion_started_at = now() - interval '5 minutes', session_epoch = session_epoch + 1 WHERE id = '${D.id}'`);
  dc(["start", "backend"]);
  await waitForApi();

  // Only the scheduled cleanup deletes these; give it a few 20-second ticks.
  await waitFor(async () =>
    psql(`SELECT count(*) FROM platform_account WHERE id = '${guest.accountId}'`) === "0"
    && psql(`SELECT count(*) FROM platform_account WHERE id IN ('${C.id}', '${D.id}') AND deleted_at IS NOT NULL`) === "2", 150_000, "the scheduled cleanup")
    .catch((e) => {
      const state = [
        psql("SELECT coalesce(string_agg(name || ' until ' || expires_at, '; '), 'none') FROM platform_job_lease"),
        psql(`SELECT string_agg(role || ' deleted=' || (deleted_at IS NOT NULL) || ' started=' || (deletion_started_at IS NOT NULL) || ' exp=' || coalesce(expires_at::text, '-') || ' last=' || coalesce(last_activity_at::text, '-') || ' from=' || coalesce(retention_applies_from::text, '-'), ' | ') FROM platform_account WHERE id IN ('${guest.accountId}', '${C.id}', '${D.id}')`),
        psql(`SELECT coalesce(string_agg(status::text, ','), 'none') FROM training_environment WHERE id IN ('${guest.activeEnvironmentId}', '${C.env}', '${D.env}')`),
        compose(["logs", "--no-color", "--since", "10m", "backend"]).stdout.split("\n").filter((l) => /cleanup|Cleanup|lease|retention|ERROR/.test(l)).slice(-8).join(" // "),
      ];
      throw new Error(`${e.message}: lease ${state[0]}; accounts ${state[1]}; environments ${state[2]}; log ${state[3]}`);
    });
  expect(psql(`SELECT count(*) FROM training_environment WHERE id IN ('${guest.activeEnvironmentId}', '${C.env}', '${D.env}')`) === "0", "an environment was left behind");
  expect(psql(`SELECT count(*) FROM spring_session WHERE principal_name IN ('${guest.accountId}', '${C.id}', '${D.id}')`) === "0", "sessions left behind");
  expect((await C.admin.send("GET", "/api/v1/auth/me")).status === 401, "the deleted account's session still works");
  expect((await new Client("C again", PASSWORD).send("POST", "/api/v1/auth/login", { email: C.email, password: PASSWORD })).status !== 200, "a deleted account can sign in");
  const audits = psql(`SELECT count(*) FROM platform_audit_event WHERE action IN ('ACCOUNT_DELETED_INACTIVE', 'GUEST_EXPIRED') AND target_id IN ('${guest.accountId}', '${C.id}', '${D.id}') AND coalesce(details, '') NOT LIKE '%@%'`);
  expect(audits === "3", `audit events: ${audits}`);
  // Everyone else untouched: A and B live with their environments, and the snapshot-file queue drained.
  expect(psql(`SELECT count(*) FROM platform_account WHERE lower(email) IN (lower('${A.email}'), lower('${B.email}')) AND deleted_at IS NULL`) === "2", "A or B was deleted");
  expect(psql(`SELECT count(*) FROM training_environment WHERE owner_account_id = (SELECT id FROM platform_account WHERE lower(email) = lower('${A.email}'))`) === aEnvBefore, "A's environment changed");
  expect((await A.admin.send("GET", "/api/v1/auth/me")).status === 200, "A was signed out");
  expect(psql("SELECT count(*) FROM snapshot_object_deletion") === "0", "snapshot files still queued");
  return "after a restart the scheduler removed an expired guest, an 8-day-inactive trainee and finished an interrupted deletion (environments, sessions; address-free audit); A and B untouched";
});

report.steps = results;
report.finishedAt = new Date().toISOString();
if (REPORT) writeFileSync(REPORT, JSON.stringify(report, null, 2));
if (!KEEP) teardown();
rmSync(work, { recursive: true, force: true });
const failed = results.filter((r) => !r.ok);
console.log(`\n§29: ${results.length - failed.length}/${results.length} steps passed${KEEP ? ` (stack kept: project ${PROJECT}; its env file was deleted)` : ""}`);
process.exitCode = failed.length ? 1 : 0;
