#!/usr/bin/env node
/**
 * Resolution-validator parity: the same checks, against the same baseline, through the legacy
 * validateResolution (on a private copy) and the Spring ResolutionValidator (on a verbatim import
 * into a throwaway environment, via the validate-checks tool). Results must be identical.
 *
 * Checks come from every ticket's stored resolutionCheck plus generated ones for every condition
 * kind over sampled real rows, missing ids and malformed input.
 *
 *   node scripts/migration/parity/validator-parity.mjs [--verbose]
 *
 * Requires the compose backend (to register the throwaway account) and the backend jar.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deleteHarnessEnvironment } from "./spring-env.mjs";
import { DatabaseSync } from "node:sqlite";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const baseline = join(root, "backend/target/legacy-baseline.db");
const SPRING = (process.env.MRTA_BACKEND_URL ?? "http://127.0.0.1:8080").replace(/\/$/, "");
const verbose = process.argv.includes("--verbose");

// ── checks ────────────────────────────────────────────────────────────────────
const db = new DatabaseSync(baseline, { readOnly: true });
const rows = (sql) => db.prepare(sql).all();
const ids = (table, n = 12) => {
  const all = rows(`SELECT id FROM "${table}" ORDER BY id`).map((r) => r.id);
  const step = Math.max(1, Math.floor(all.length / n));
  return all.filter((_, i) => i % step === 0).slice(0, n);
};
const E = ids("Employee", 16), D = ids("Device", 14), P = ids("Printer", 6), S = ids("FileShare", 8), R = ids("NetworkResource", 10);
const LEVELS = ["NONE", "READ", "MODIFY", "FULL_CONTROL", "BOGUS"];
const checks = new Set(rows(`SELECT DISTINCT resolutionCheck c FROM Ticket WHERE resolutionCheck IS NOT NULL`).map((r) => r.c));
const add = (...c) => c.forEach((x) => checks.add(x));
for (const e of [...E, "nope"]) {
  add(`account_unlocked:${e}`, `password_reset:${e}:0`, `password_reset:${e}:9999999999999`, `password_reset:${e}:abc`, `entra_signin_allowed:${e}`, `asset_assigned:${e}`,
    `account_not_expired:${e}`, `sessions_revoked:${e}:0`, `password_not_expired:${e}`, `mfa_registered:${e}`, `entra_synced:${e}`, `password_policy_enforced:${e}`,
    `mailbox_has_space:${e}`, `mailbox_no_forwarding:${e}`, `mailbox_delegate:${e}:someone`);
}
for (const d of [...D, "nope"]) {
  add(`device_online:${d}`, `device_compliant:${d}`, `dns_correct:${d}`, `domain_joined:${d}`, `updates_installed:${d}`, `entra_device_enabled:${d}`, `system_files_healthy:${d}`,
    `usb_storage_enabled:${d}`, `proxy_disabled:${d}`, `checked_in_since:${d}:0`, `checked_in_since:${d}:9999999999999`, `display_resolution:${d}:1920_x_1080`,
    `issue_cleared:${d}:TEAMS_CACHE`, `component_ok:${d}:BATTERY`, `repair_verified:${d}:BATTERY:0`, `bitlocker_key_rotated:${d}:ZZZZ`, `software_removed:${d}:Slack`,
    `primary_user:${d}:${E[0]}`);
  for (const k of ["cable_connected", "night_light_off", "bluetooth_on", "updates_not_paused", "intune_enrolled", "encryption_enabled", "ip_dhcp", "remote_desktop_enabled"]) add(`${k}:${d}`);
  for (const s of S.slice(0, 3)) add(`share_reachable:${d}:${s}`);
}
for (const r of rows(`SELECT deviceId, serviceName FROM DeviceService ORDER BY id LIMIT 40`)) add(`service_running:${r.deviceId}:${r.serviceName}`, `service_not_disabled:${r.deviceId}:${r.serviceName}`);
add(`service_running:${D[0]}:NoSuchSvc`, `service_not_disabled:${D[0]}:NoSuchSvc`);
for (const r of rows(`SELECT deviceId, username FROM LocalUser ORDER BY id LIMIT 24`)) add(`local_user_enabled:${r.deviceId}:${r.username}`, `local_admin:${r.deviceId}:${r.username}`, `not_local_admin:${r.deviceId}:${r.username}`);
add(`local_user_enabled:${D[0]}:ghost`, `local_admin:${D[0]}:ghost`, `not_local_admin:${D[0]}:ghost`);
for (const r of rows(`SELECT deviceId, name FROM FirewallRule ORDER BY id LIMIT 24`)) add(`firewall_rule_disabled:${r.deviceId}:${r.name}`);
add(`firewall_rule_disabled:${D[0]}:No:Such:Rule`);
for (const r of rows(`SELECT deviceId, bitlockerRecoveryKey k FROM Device d JOIN (SELECT id deviceId FROM Device) x ON x.deviceId = d.id WHERE k IS NOT NULL LIMIT 6`)) add(`bitlocker_key_rotated:${r.deviceId}:${r.k.slice(-6)}`);
for (const p of [...P, "nope"]) add(`printer_online:${p}`, `print_queue_clear:${p}`, `printer_consumables_ok:${p}`);
for (const r of rows(`SELECT deviceId, printerId FROM DevicePrinter ORDER BY id LIMIT 10`)) add(`default_printer:${r.deviceId}:${r.printerId}`, `printer_connected:${r.deviceId}:${r.printerId}`);
add(`default_printer:${D[0]}:${P[0]}`, `printer_connected:${D[0]}:nope`);
for (const app of ids("SoftwareCatalogApp", 10)) for (const d of D.slice(0, 6)) add(`software_installed:${d}:${app}`);
add(`software_installed:nope:nope`);
for (const e of E.slice(0, 8)) for (const s of S) for (const l of LEVELS) add(`share_access:${e}:${s}:${l}`);
for (const r of rows(`SELECT id FROM ShareItem WHERE isFolder = 1 ORDER BY id LIMIT 8`)) for (const e of E.slice(0, 4)) for (const l of LEVELS) add(`folder_access:${e}:${r.id}:${l}`);
for (const s of [...S, "nope"]) add(`share_writable:${s}`);
for (const e of E.slice(0, 8)) for (const s of S) for (const L of ["S", "H:", "P"]) add(`drive_mapped:${e}:${L}:${s}`, `drive_mapped:${e}:${L}:${s}:PERSISTENT`);
for (const r of [...R, "nope"]) add(`dns_record_correct:${r}`, `network_resource_online:${r}`);
for (const r of rows(`SELECT resourceId, name FROM InfraService ORDER BY id LIMIT 20`)) add(`infra_service_running:${r.resourceId}:${r.name}`);
for (const r of rows(`SELECT resourceId, name FROM InfraCertificate ORDER BY id LIMIT 10`)) add(`infra_cert_valid:${r.resourceId}:${r.name}`);
add(`infra_service_running:${R[0]}:nope`, `infra_cert_valid:${R[0]}:nope`);
for (const r of rows(`SELECT id FROM AccessRequest ORDER BY id LIMIT 10`)) add(`access_request_fulfilled:${r.id}`);
add(`access_request_fulfilled:nope`);
for (const r of rows(`SELECT id FROM DeviceDriver ORDER BY id LIMIT 20`)) add(`driver_ok:${r.id}`);
add(`driver_ok:nope`);
const OU = ids("OrganizationalUnit", 6), G = ids("SecurityGroup", 8), L = ids("License", 4), APP = ids("EnterpriseApp", 4), GPO = ids("GroupPolicyObject", 6);
for (const e of E.slice(0, 6)) {
  for (const o of OU) add(`employee_in_ou:${e}:${o}`);
  for (const g of G) add(`group_member:${e}:${g}`, `not_group_member:${e}:${g}`);
  for (const l of L) add(`license_assigned:${e}:${l}`);
  for (const a of APP) add(`app_access:${e}:${a}`);
  add(`entra_role:${e}:Global Administrator`, `entra_role:${e}:Helpdesk Administrator`);
}
for (const g of GPO) for (const o of OU) add(`gpo_linked:${g}:${o}`, `gpo_not_linked:${g}:${o}`);
for (const r of rows(`SELECT employeeId, delegates FROM EmployeeMailbox ORDER BY id LIMIT 6`)) add(`mailbox_has_space:${r.employeeId}`, `mailbox_delegate:${r.employeeId}:${(r.delegates || "x").split(",")[0]}`);
for (const r of rows(`SELECT id, assignedEmployeeId e FROM Asset ORDER BY id LIMIT 8`)) add(`asset_holder:${r.id}:${r.e ?? "nobody"}`, `asset_holder:${r.id}:${E[1]}`);
for (const r of rows(`SELECT id FROM Ticket ORDER BY id LIMIT 6`)) add(`ticket_not_escalated:${r.id}`);
for (const r of rows(`SELECT e.firstName f, e.lastName l, e.departmentId d, (SELECT id FROM License ORDER BY id LIMIT 1) lic FROM Employee e WHERE e.departmentId IS NOT NULL ORDER BY e.id LIMIT 4`)) {
  add(`onboarded:${r.f}:${r.l}:${r.d}:${r.lic}:0`, `onboarded:${r.f}:${r.l}:${r.d}:${r.lic}:9999999999999`);
}
add("no_such_kind:1", `account_unlocked:${E[0]}&&device_online:${D[0]}&&dns_correct:${D[1]}`, "account_unlocked:", "", "garbage");
db.close();
const list = [...checks];

// ── run both sides ────────────────────────────────────────────────────────────
const dir = mkdtempSync(join(tmpdir(), "mrta-validator-parity-"));
let envId;
try {
  const checksFile = join(dir, "checks.json");
  writeFileSync(checksFile, JSON.stringify(list));
  const legacyDb = join(dir, "legacy.db");
  copyFileSync(baseline, legacyDb);
  const legacyOut = join(dir, "legacy.json");
  const l = spawnSync(join(root, "node_modules/.bin/tsx"), ["scripts/migration/parity/validate-legacy.ts", checksFile, legacyOut], {
    cwd: root, encoding: "utf8", env: { ...process.env, TZ: "UTC", DATABASE_URL: `file:${legacyDb}`, MRTA_BACKEND: "legacy", MRTA_AUTOMATION_ENABLED: "false" },
  });
  if (l.status !== 0) throw new Error(`legacy validator failed:\n${(l.stdout + l.stderr).slice(-3000)}`);

  // Spring: a throwaway platform account owning a verbatim import of the same baseline.
  const csrf = await fetch(`${SPRING}/api/v1/auth/csrf`);
  const cookies = csrf.headers.getSetCookie().map((c) => c.split(";")[0]);
  const xsrf = decodeURIComponent(cookies.find((c) => c.startsWith("XSRF-TOKEN="))?.split("=")[1] ?? "");
  const email = "parity-tools@example.test"; // one reusable throwaway owner (registration is rate-limited)
  const reg = await fetch(`${SPRING}/api/v1/auth/register`, {
    method: "POST", headers: { "content-type": "application/json", cookie: cookies.join("; "), "x-xsrf-token": xsrf },
    body: JSON.stringify({ email, displayName: "Validator parity", password: "scenario parity password" }),
  });
  if (![201, 409, 429].includes(reg.status)) throw new Error(`register failed: ${reg.status} ${await reg.text()}`);
  const tool = (...args) => spawnSync(join(root, "scripts/migration/run-tool.sh"), args, { encoding: "utf8", maxBuffer: 1 << 26 });
  const imp = tool("import-developer", `--mrta.import.source=${baseline}`, `--mrta.import.owner-email=${email}`);
  envId = /environment ([0-9a-f-]{36}) ready/.exec(imp.stdout + imp.stderr)?.[1];
  if (!envId) throw new Error(`import-developer failed:\n${(imp.stdout + imp.stderr).slice(-2000)}`);
  const springOut = join(dir, "spring.json");
  const v = tool("validate-checks", `--mrta.validate.environment=${envId}`, `--mrta.validate.checks=${checksFile}`, `--mrta.validate.out=${springOut}`);
  if (v.status !== 0) throw new Error(`validate-checks failed:\n${(v.stdout + v.stderr).slice(-3000)}`);

  const a = JSON.parse(readFileSync(legacyOut, "utf8"));
  const b = JSON.parse(readFileSync(springOut, "utf8"));
  let failed = 0;
  const byKind = new Map();
  list.forEach((check, i) => {
    const kind = check.split("&&")[0].split(":")[0] || "(empty)";
    const same = JSON.stringify(a[i]) === JSON.stringify(b[i]);
    byKind.set(kind, (byKind.get(kind) ?? 0) + 1);
    if (!same) {
      failed++;
      if (failed <= 25) console.log(`✗ ${check}\n    legacy ${JSON.stringify(a[i]).slice(0, 400)}\n    spring ${JSON.stringify(b[i]).slice(0, 400)}`);
    } else if (verbose) console.log(`✓ ${check} → ${a[i].ok ?? "threw"}`);
  });
  const okCount = a.filter((x) => x.ok === true).length;
  console.log(`\nvalidator parity: ${list.length - failed} passed, ${failed} failed (${byKind.size} kinds; ${okCount} checks pass, ${a.filter((x) => x.threw).length} throw on legacy)`);
  process.exitCode = failed ? 1 : 0;
} finally {
  await deleteHarnessEnvironment(SPRING, "parity-tools@example.test", envId);
  rmSync(dir, { recursive: true, force: true });
}
