#!/usr/bin/env node
/**
 * Environment customization parity: the legacy organization migration (src/server/services/organizationMigrationService.ts,
 * run on a private COPY of a SQLite database) against the Spring port (POST /api/v1/environments/{id}/customization/*,
 * on a verbatim import of the same copy into a throwaway DEVELOPER environment).
 *
 *   node scripts/migration/parity/customization-parity.mjs [<sqlite db to copy>]   (default backend/target/legacy-baseline.db)
 *
 * Compares, for several targets (a full rename, names only, domains only, an invalid one, the current identity): every
 * planned field change, conflicts, what is left as it is, the counts, host renames and ticket notes. Then applies the
 * full rename on both and compares each changed field's stored value, the organization row and the notes added.
 * The source file is only ever copied, never opened for writing. Requires the compose backend on :8080.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { HARNESS_PASSWORDS, deleteHarnessEnvironment } from "./spring-env.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const SPRING = (process.env.MRTA_BACKEND_URL ?? "http://127.0.0.1:8080").replace(/\/$/, "");
const source = resolve(process.argv[2] ?? join(root, "backend/target/legacy-baseline.db"));
const dir = mkdtempSync(join(tmpdir(), "mrta-custom-parity-"));
const copy = join(dir, "legacy.db");
copyFileSync(source, copy);
chmodSync(copy, 0o600); // the copy only: a source kept read-only (mode 400) stays as it is

const base = { name: "Northstar Logistics", shortName: "NST", emailDomain: "northstar.example", adDomain: "corp.northstar.example", hostnamePrefix: "NST", serviceDeskName: "NST IT Service Desk", portalName: "NST IT Self-Service" };
const current = { name: "Harborview Civic Services", shortName: "MRTA", emailDomain: "corp.mrta.test", adDomain: "corp.mrta.test", hostnamePrefix: "MRTA", serviceDeskName: "MRTA IT Service Desk", portalName: "MRTA IT Self-Service" };
const targets = [
  base,
  { ...current, name: "Lakeside Services", serviceDeskName: "Lakeside IT Desk" },
  { ...current, emailDomain: "mrta.example", adDomain: "ad.mrta.example" },
  { ...base, emailDomain: "Bad Domain", hostnamePrefix: "nst-toolong1" },
  current,
];
const APPLY = 0;

// Background jobs would move the imported environment on (closing tickets whose checks pass) while the legacy copy stands
// still: the backend must run with them off for this comparison.
{
  const inspect = spawnSync("docker", ["inspect", process.env.PARITY_BACKEND_CONTAINER ?? "mrta-backend-1", "--format", "{{json .Config.Env}}"], { encoding: "utf8" });
  const env = inspect.status === 0 ? JSON.parse(inspect.stdout) : [];
  if (!env.includes("MRTA_HEARTBEAT_ENABLED=false")) {
    throw new Error("start the backend with background jobs off first:\n  MRTA_HEARTBEAT_ENABLED=false docker compose up -d backend\n(and afterwards: docker compose up -d backend)");
  }
}

// ── Spring: a throwaway owner and a verbatim import of the copy (taken before the legacy side writes to it) ──
const jar = new Map();
async function call(method, path, body) {
  const headers = { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (method !== "GET" && jar.has("XSRF-TOKEN")) headers["x-xsrf-token"] = decodeURIComponent(jar.get("XSRF-TOKEN"));
  const res = await fetch(SPRING + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  for (const c of res.headers.getSetCookie()) {
    const [kv] = c.split(";");
    const i = kv.indexOf("=");
    jar.set(kv.slice(0, i), kv.slice(i + 1));
  }
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, json, text };
}
const email = "parity-tools@example.test";
await call("GET", "/api/v1/auth/csrf");
let signedIn = (await call("POST", "/api/v1/auth/register", { email, displayName: "Parity", password: HARNESS_PASSWORDS[0] })).status === 201;
for (const password of HARNESS_PASSWORDS) {
  if (signedIn) break;
  await call("GET", "/api/v1/auth/csrf");
  signedIn = (await call("POST", "/api/v1/auth/login", { email, password })).status === 200;
}
if (!signedIn) throw new Error("couldn't sign in as the harness owner");
const springCopy = join(dir, "spring.db");
copyFileSync(copy, springCopy);
const imp = spawnSync(join(root, "scripts/migration/run-tool.sh"), ["import-developer", `--mrta.import.source=${springCopy}`, `--mrta.import.owner-email=${email}`], { encoding: "utf8" });
const envId = /environment ([0-9a-f-]{36}) ready/.exec(imp.stdout + imp.stderr)?.[1];
if (!envId) throw new Error(`import-developer failed:\n${(imp.stdout + imp.stderr).slice(-2000)}`);
await call("GET", "/api/v1/auth/csrf");

let failures = 0;
const check = (label, a, b) => {
  const x = JSON.stringify(a);
  const y = JSON.stringify(b);
  if (x === y) {
    console.log(`  ok    ${label}`);
    return;
  }
  failures++;
  console.log(`  DIFF  ${label}\n        legacy: ${x.slice(0, 600)}\n        spring: ${y.slice(0, 600)}`);
};
const sortKeys = (o) => Object.fromEntries(Object.entries(o ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)));
const changeKey = (c) => `${c.model}|${c.id}|${c.field}`;
const comparable = (p) => ({
  from: Object.fromEntries(["name", "shortName", "emailDomain", "adDomain", "hostnamePrefix", "serviceDeskName", "portalName", "revision"].map((k) => [k, p.from[k]])),
  to: p.to,
  noop: p.noop,
  conflicts: [...p.conflicts].sort(),
  notMigrated: [...p.notMigrated].sort(),
  counts: sortKeys(p.counts),
  hostRenames: sortKeys(p.hostRenames),
  changes: [...p.changes].map((c) => ({ model: c.model, id: c.id, field: c.field, from: c.from, to: c.to })).sort((a, b) => (changeKey(a) < changeKey(b) ? -1 : 1)),
  ticketNotes: [...p.ticketNotes].map((n) => ({ ticketId: n.ticketId, number: n.number, mappings: n.mappings })).sort((a, b) => (a.ticketId < b.ticketId ? -1 : 1)),
  historyKept: sortKeys(p.historyKept),
});

try {
  // ── Spring previews (read-only), then the legacy run (plans, then the apply on its copy) ──
  const springPlans = [];
  for (const t of targets) {
    const r = await call("POST", `/api/v1/environments/${envId}/customization/preview`, t);
    if (r.status !== 200) throw new Error(`spring preview ${r.status}: ${r.text.slice(0, 300)}`);
    springPlans.push(r.json);
  }
  const legacy = spawnSync(join(root, "node_modules/.bin/tsx"), ["scripts/migration/parity/customization-legacy.ts", JSON.stringify(targets), String(APPLY)], {
    cwd: root, encoding: "utf8", maxBuffer: 1 << 28, env: { ...process.env, TZ: "UTC", DATABASE_URL: `file:${copy}`, MRTA_BACKEND: "legacy" },
  });
  if (legacy.status !== 0) throw new Error(`legacy run failed:\n${(legacy.stdout + legacy.stderr).slice(-3000)}`);
  const out = JSON.parse(legacy.stdout.trim().split("\n").at(-1));

  console.log(`source ${source}`);
  targets.forEach((t, i) => {
    const a = comparable(out.plans[i]);
    const b = comparable(springPlans[i]);
    console.log(`target ${i + 1}: ${t.name} / ${t.emailDomain} / ${t.hostnamePrefix}- (${a.changes.length} change(s), ${a.conflicts.length} conflict(s))`);
    for (const k of Object.keys(a)) check(k, a[k], b[k]);
  });

  // ── apply the full rename on Spring and compare stored values ──
  const applied = await call("POST", `/api/v1/environments/${envId}/customization/apply`, targets[APPLY]);
  if (applied.status !== 200) throw new Error(`spring apply ${applied.status}: ${applied.text.slice(0, 500)}`);
  console.log(`apply: ${out.applied.plan.changes.length} legacy / ${applied.json.plan.changes.length} spring field change(s)`);
  check("applied plan", comparable(out.applied.plan), comparable(applied.json.plan));
  const { models } = JSON.parse((await import("node:fs")).readFileSync(join(root, "backend/src/main/resources/legacy/model-map.json"), "utf8"));
  const byModel = Object.fromEntries(models.map((m) => [m.model, m]));
  const sql = (q) => JSON.parse(spawnSync("sqlite3", ["-readonly", "-json", copy, q], { encoding: "utf8", maxBuffer: 1 << 28 }).stdout || "[]");
  const pg = (q) => JSON.parse(spawnSync("docker", ["compose", "exec", "-T", "postgres", "psql", "-U", "mrta_owner", "-d", "mrta", "-At", "-c", q], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 }).stdout || "[]");
  let stored = 0;
  let storedDiffs = 0;
  const grouped = {};
  for (const c of out.applied.plan.changes) (grouped[c.model] ??= []).push(c);
  for (const [model, list] of Object.entries(grouped)) {
    const m = byModel[model];
    const fields = [...new Set(list.map((c) => c.field))];
    const col = (f) => m.columns.find((c) => c.field === f).column;
    const l = new Map(sql(`SELECT id, ${fields.map((f) => `"${f}"`).join(", ")} FROM "${model}"`).map((r) => [r.id, r]));
    const s = new Map(pg(`SELECT coalesce(json_agg(t), '[]') FROM (SELECT id, ${fields.map((f) => `"${col(f)}" AS "${f}"`).join(", ")} FROM "${m.table}" WHERE environment_id = '${envId}') t`).map((r) => [r.id, r]));
    for (const c of list) {
      stored++;
      const a = l.get(c.id)?.[c.field];
      const b = s.get(c.id)?.[c.field];
      if (a !== c.to || b !== c.to) {
        storedDiffs++;
        if (storedDiffs <= 5) console.log(`  DIFF  stored ${model}.${c.field} ${c.id}: legacy ${JSON.stringify(a)?.slice(0, 120)} spring ${JSON.stringify(b)?.slice(0, 120)}`);
      }
    }
  }
  if (storedDiffs) failures++;
  console.log(`  ${storedDiffs ? "DIFF" : "ok  "}  stored values: ${stored - storedDiffs}/${stored} as planned on both sides`);
  const orgL = sql(`SELECT name, shortName, emailDomain, adDomain, hostnamePrefix, serviceDeskName, portalName, revision, formerJson FROM OrganizationSettings`)[0];
  const orgS = pg(`SELECT json_agg(t) FROM (SELECT name, short_name AS "shortName", email_domain AS "emailDomain", ad_domain AS "adDomain", hostname_prefix AS "hostnamePrefix", service_desk_name AS "serviceDeskName", portal_name AS "portalName", revision, former_json AS "formerJson" FROM organization_settings WHERE environment_id = '${envId}') t`)[0];
  orgL.formerJson = JSON.parse(orgL.formerJson);
  orgS.formerJson = JSON.parse(orgS.formerJson);
  check("organization row", orgL, orgS);
  const notesL = sql(`SELECT ticketId, body FROM TicketComment WHERE authorName = 'Organization migration' ORDER BY ticketId`);
  const notesS = pg(`SELECT coalesce(json_agg(t ORDER BY "ticketId"), '[]') FROM (SELECT ticket_id AS "ticketId", body FROM ticket_comment WHERE environment_id = '${envId}' AND author_name = 'Organization migration') t`);
  check(`ticket notes (${notesL.length})`, notesL, notesS);
  const auditL = sql(`SELECT action, actorName, targetType FROM AuditEvent WHERE action = 'ORG_MIGRATION'`);
  const auditS = pg(`SELECT coalesce(json_agg(t), '[]') FROM (SELECT action, actor_name AS "actorName", target_type AS "targetType" FROM audit_event WHERE environment_id = '${envId}' AND action = 'ORG_MIGRATION') t`);
  check("ORG_MIGRATION audit event", auditL, auditS);
  check("verification lines", out.applied.verification.length, applied.json.verification.length);
} finally {
  await deleteHarnessEnvironment(SPRING, email, envId);
  if (!process.env.KEEP_DIR) rmSync(dir, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} difference(s)` : "\ncustomization parity: identical");
process.exitCode = failures ? 1 : 0;
