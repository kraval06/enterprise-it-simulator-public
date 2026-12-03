#!/usr/bin/env node
/**
 * Behavioural parity between the legacy backend and the Spring backend.
 *
 * The SAME legacy baseline database is served by both:
 *   legacy: `next dev` (legacy mode) on a private COPY of backend/target/legacy-baseline.db, after
 *           fixture-legacy.ts has added the state no route can create (an open major incident)
 *   spring: the running Spring backend (docker compose), with that same copy imported verbatim
 *           into a DEVELOPER environment owned by a throwaway platform account
 * Every case in cases.mjs is sent to both, in order (mutations included, so both sides
 * move through the same states), and the responses are compared after normalization:
 * ids created during the run and timestamps after the run started are replaced by
 * placeholders numbered in order of appearance.
 *
 *   node scripts/migration/parity/run-parity.mjs [--suite main|mistakes|monitoring|portal|automation] [--only <group>] [--verbose]
 *   --suite monitoring: cases-monitoring.mjs (Network Monitoring on its own; see the file for the polling discipline)
 *   --suite mistakes: cases-mistakes.mjs, with the fixture's active session (mistakes are only judged in one)
 *   PEEK=<path fragment> …   also prints the legacy status and body for matching cases
 *
 * Requires: compose backend on :8080 (MRTA_BACKEND_URL), backend jar built, baseline built
 * (node scripts/migration/build-baseline.mjs). Never touches prisma/dev.db.
 * Another stack: MRTA_BACKEND_URL, MRTA_DB_URL (for the import tool) and PARITY_BACKEND_CONTAINER (whose settings are
 * checked; default mrta-backend-1).
 */
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cases as mainCases } from "./cases.mjs";
import { cases as mistakeCases } from "./cases-mistakes.mjs";
import { cases as monitoringCases } from "./cases-monitoring.mjs";
import { cases as portalCases } from "./cases-portal.mjs";
import { cases as automationCases } from "./cases-automation.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const baseline = join(root, "backend/target/legacy-baseline.db");
const adminPassword = readFileSync(`${baseline}.admin-password`, "utf8").trim();
const SPRING = (process.env.MRTA_BACKEND_URL ?? "http://127.0.0.1:8080").replace(/\/$/, "");
const LEGACY_PORT = Number(process.env.PARITY_LEGACY_PORT ?? 3201);
const LEGACY = `http://127.0.0.1:${LEGACY_PORT}`;
const only = process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1] : null;
const verbose = process.argv.includes("--verbose");
const startedAt = Date.now() - 1000;

class Jar {
  cookies = new Map();
  store(res) {
    for (const c of res.headers.getSetCookie?.() ?? []) {
      const [pair] = c.split(";");
      const i = pair.indexOf("=");
      this.cookies.set(pair.slice(0, i), pair.slice(i + 1));
    }
  }
  header() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}

async function call(base, jar, method, path, body, extraHeaders = {}) {
  const headers = { cookie: jar.header(), ...extraHeaders };
  // { __form: { field: "text" | { name, content | size } } } is sent as multipart/form-data (fetch sets the boundary).
  let payload = body === undefined ? undefined : JSON.stringify(body);
  if (body && body.__form) {
    payload = new FormData();
    for (const [k, v] of Object.entries(body.__form)) {
      if (typeof v === "string") payload.append(k, v);
      else payload.append(k, new Blob([v.size != null ? new Uint8Array(v.size).fill(65) : v.content]), v.name);
    }
  } else if (body !== undefined) headers["content-type"] = "application/json";
  const xsrf = jar.cookies.get("XSRF-TOKEN");
  if (xsrf && method !== "GET") headers["x-xsrf-token"] = decodeURIComponent(xsrf);
  const res = await fetch(base + path, { method, headers, body: payload, redirect: "manual" });
  jar.store(res);
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text.slice(0, 200);
  }
  const disposition = res.headers.get("content-disposition");
  if (disposition) json = { download: json, headers: Object.fromEntries(["content-type", "content-disposition", "x-content-type-options", "content-security-policy"].map((h) => [h, res.headers.get(h)])) };
  return { status: res.status, json };
}

// ── normalization ────────────────────────────────────────────────────────────────
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const CUID = /^c[a-z0-9]{20,30}$/;
function normalizer(knownIds) {
  const ids = new Map();
  const times = new Map();
  const norm = (v, key) => {
    if (Array.isArray(v)) return v.map((x) => norm(x, key));
    if (v && typeof v === "object") {
      const out = {};
      for (const k of Object.keys(v).sort()) out[k] = norm(v[k], k);
      return out;
    }
    if (typeof v === "string") {
      if (ISO.test(v) && Date.parse(v) >= startedAt) {
        if (!times.has(v)) times.set(v, `<time-${times.size + 1}>`);
        return "<time>";
      }
      if (CUID.test(v) && !knownIds.has(v)) {
        if (!ids.has(v)) ids.set(v, `<new-id-${ids.size + 1}>`);
        return ids.get(v);
      }
      // Ids embedded in text ("entra-<id>", "deleted~<id>@…").
      return v.replace(/c[a-z0-9]{24}/g, (m) => {
        if (knownIds.has(m)) return m;
        if (!ids.has(m)) ids.set(m, `<new-id-${ids.size + 1}>`);
        return ids.get(m);
      });
    }
    return v;
  };
  return norm;
}

function diff(a, b, path = "") {
  if (JSON.stringify(a) === JSON.stringify(b)) return [];
  if (a && b && typeof a === "object" && typeof b === "object" && Array.isArray(a) === Array.isArray(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    if (Array.isArray(a) && a.length !== b.length) return [`${path || "/"}: array length legacy ${a.length} vs spring ${b.length}`];
    return [...keys].flatMap((k) => diff(a[k], b[k], `${path}/${k}`));
  }
  if (typeof a === "string" && typeof b === "string" && (a.length > 160 || b.length > 160)) {
    // Long text: show where it starts to differ.
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    const at = Math.max(0, i - 60);
    return [`${path || "/"}: differs at char ${i}: legacy …${JSON.stringify(a.slice(at, i + 140))} vs spring …${JSON.stringify(b.slice(at, i + 140))}`];
  }
  return [`${path || "/"}: legacy ${JSON.stringify(a)?.slice(0, 160)} vs spring ${JSON.stringify(b)?.slice(0, 160)}`];
}

// ── set up both sides ────────────────────────────────────────────────────────────
function knownIdsOf(db) {
  const r = spawnSync("sqlite3", ["-readonly", db, "SELECT name FROM sqlite_master WHERE type='table'"], { encoding: "utf8" });
  const ids = new Set();
  for (const t of r.stdout.split("\n").filter((x) => x && !x.startsWith("_") && !x.startsWith("sqlite"))) {
    const q = spawnSync("sqlite3", ["-readonly", db, `SELECT id FROM "${t}"`], { encoding: "utf8", maxBuffer: 1 << 26 });
    for (const id of q.stdout.split("\n")) if (id) ids.add(id);
  }
  return ids;
}

async function waitFor(url, ms = 180000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const r = await fetch(url, { redirect: "manual" });
      if (r.status < 500) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`timed out waiting for ${url}`);
}

const dir = mkdtempSync(join(tmpdir(), "mrta-parity-"));
const legacyDb = join(dir, "legacy.db");
copyFileSync(baseline, legacyDb);
// State no route can create (an open major incident…), made by the legacy code on the copy; Spring imports the result.
const suite = process.argv.includes("--suite") ? process.argv[process.argv.indexOf("--suite") + 1] : "main";
const SUITES = { main: mainCases, mistakes: mistakeCases, monitoring: monitoringCases, portal: portalCases, automation: automationCases };
if (!SUITES[suite]) throw new Error(`unknown suite ${suite}`);
const cases = SUITES[suite];
// Automated Support runs in real time on both sides, so only its own suite turns it on (with a fixed step pause);
// the backend container must have been started with the same settings.
const automation = suite === "automation" ? { MRTA_AUTOMATION_ENABLED: "true", MRTA_AUTOMATION_STEP_MS: "3000" } : { MRTA_AUTOMATION_ENABLED: "false" };
{
  const inspect = spawnSync("docker", ["inspect", process.env.PARITY_BACKEND_CONTAINER ?? "mrta-backend-1", "--format", "{{json .Config.Env}}"], { encoding: "utf8" });
  if (inspect.status === 0) {
    const env = JSON.parse(inspect.stdout);
    const get = (k) => env.find((e) => e.startsWith(`${k}=`))?.slice(k.length + 1);
    const wrong = Object.entries(automation).filter(([k, v]) => get(k) !== v);
    if (wrong.length) {
      const set = Object.entries(automation).map(([k, v]) => `${k}=${v}`).join(" ");
      throw new Error(`suite ${suite} needs the backend started with ${set} (it has ${wrong.map(([k]) => `${k}=${get(k)}`).join(" ")}):\n  ${set} docker compose up -d backend`);
    }
    // Legacy's scheduler always runs (requester replies, lifecycle sweep, monitoring polls); Spring's heartbeat must too,
    // or every reply a case waits for never arrives on the Spring side.
    if ((get("MRTA_HEARTBEAT_ENABLED") ?? "true").trim().toLowerCase() === "false")
      throw new Error(`suite ${suite} needs the backend's heartbeat (it has MRTA_HEARTBEAT_ENABLED=false):\n  MRTA_HEARTBEAT_ENABLED=true docker compose up -d backend`);
  }
}
const fixture = spawnSync(join(root, "node_modules/.bin/tsx"), ["scripts/migration/parity/fixture-legacy.ts", ...(suite === "mistakes" ? [suite] : [])], {
  cwd: root, encoding: "utf8", env: { ...process.env, TZ: "UTC", DATABASE_URL: `file:${legacyDb}`, MRTA_AUTOMATION_ENABLED: "false" },
});
if (fixture.status !== 0) throw new Error(`parity fixture failed:\n${(fixture.stdout + fixture.stderr).slice(-3000)}`);
const knownIds = knownIdsOf(legacyDb);
let legacyProc;
let envId;
let sJarOwner;
try {
  // Spring: a platform account owning a verbatim import of the same baseline.
  const sJar = new Jar();
  sJarOwner = sJar;
  await call(SPRING, sJar, "GET", "/api/v1/auth/csrf");
  // One reusable throwaway owner (sign-ups are rate-limited per address): register the first time, sign in after.
  const email = "parity-tools@example.test"; // shared with scenario-parity and validator-parity
  const password = "scenario parity password";
  const reg = await call(SPRING, sJar, "POST", "/api/v1/auth/register", { email, displayName: "Parity", password });
  if (reg.status !== 201) {
    const login = await call(SPRING, sJar, "POST", "/api/v1/auth/login", { email, password });
    if (login.status !== 200) throw new Error(`spring register/login failed: ${JSON.stringify(reg.json)} / ${JSON.stringify(login.json)}`);
  }
  const imp = spawnSync(join(root, "scripts/migration/run-tool.sh"), ["import-developer", `--mrta.import.source=${legacyDb}`, `--mrta.import.owner-email=${email}`], { encoding: "utf8" });
  envId = /environment ([0-9a-f-]{36}) ready/.exec(imp.stdout + imp.stderr)?.[1];
  if (!envId) throw new Error(`import-developer failed:\n${(imp.stdout + imp.stderr).slice(-2000)}`);
  const act = await call(SPRING, sJar, "POST", `/api/v1/environments/${envId}/activate`, {});
  if (act.status !== 200) throw new Error(`activate failed: ${JSON.stringify(act.json)}`);

  // Legacy: next dev on the private copy. A server already on the port (one left behind by an interrupted run) would
  // answer instead, from another database: refuse rather than compare against it.
  if (await fetch(`${LEGACY}/login`).then(() => true, () => false)) throw new Error(`port ${LEGACY_PORT} is already in use (a legacy server left by an interrupted run?): stop it first`);
  legacyProc = spawn(join(root, "node_modules/.bin/next"), ["dev", "-p", String(LEGACY_PORT)], {
    cwd: root,
    env: { ...process.env, TZ: "UTC", DATABASE_URL: `file:${legacyDb}`, MRTA_BACKEND: "legacy", AUTH_SECRET: "parity-harness-secret-0123456789abcdef", ...automation, MRTA_ADMIN_PASSWORD: adminPassword, MRTA_ADMIN_USERNAME: "", MRTA_ADMIN_FIRST_NAME: "", MRTA_ADMIN_LAST_NAME: "" },
    stdio: verbose ? "inherit" : "ignore",
  });
  await waitFor(`${LEGACY}/login`);
  const lJar = new Jar();

  const sides = {
    legacy: (m, p, b) => call(LEGACY, lJar, m, `/api${p}`, b),
    spring: (m, p, b) => call(SPRING, sJar, m, `/api/v1/sim${p}`, b),
  };
  const normL = normalizer(knownIds);
  const normS = normalizer(knownIds);
  // Each side keeps its own captured values: records created during the run have different ids.
  // The organization's hostname prefix in this baseline (NST for Northstar): server names in the cases are built from it.
  const prefix = spawnSync("sqlite3", ["-readonly", legacyDb, "SELECT hostnamePrefix FROM OrganizationSettings LIMIT 1"], { encoding: "utf8" }).stdout.trim();
  if (!/^[A-Z0-9]{2,6}$/.test(prefix)) throw new Error(`couldn't read the organization's hostname prefix from the baseline (got "${prefix}")`);
  const ctxL = { adminPassword, prefix, vars: {} };
  const ctxS = { adminPassword, prefix, vars: {} };
  let failed = 0;
  let passed = 0;
  const casesL = cases(ctxL);
  const casesS = cases(ctxS);
  for (let i = 0; i < casesL.length; i++) {
    const c = casesL[i];
    const cs = casesS[i];
    if (only && c.group !== only) continue;
    const path = typeof c.path === "function" ? c.path(ctxL) : c.path;
    const body = typeof c.body === "function" ? c.body(ctxL) : c.body;
    const pathS = typeof cs.path === "function" ? cs.path(ctxS) : cs.path;
    const bodyS = typeof cs.body === "function" ? cs.body(ctxS) : cs.body;
    // `until`: repeat the request on each side (concurrently, both run in real time) until it holds or time runs out.
    const poll = async (side, m, p, b) => {
      const deadline = Date.now() + (c.timeoutMs ?? 60_000);
      for (;;) {
        const r = await side(m, p, b);
        if (!c.until || c.until(r.json) || Date.now() > deadline) return r;
        await new Promise((res) => setTimeout(res, 200));
      }
    };
    const [l, s] = c.until
      ? await Promise.all([poll(sides.legacy, c.method, path, body), poll(sides.spring, cs.method, pathS, bodyS)])
      : [await sides.legacy(c.method, path, body), await sides.spring(cs.method, pathS, bodyS)];
    c.capture?.(ctxL, l.json);
    cs.capture?.(ctxS, s.json);
    const a = { status: l.status, body: normL(c.ignore ? c.ignore(l.json) : l.json) };
    const b = { status: s.status, body: normS(c.ignore ? c.ignore(s.json) : s.json) };
    if (process.env.PEEK && path.includes(process.env.PEEK)) console.log(`· ${c.method} ${path.slice(0, 90)} → ${l.status} ${JSON.stringify(l.json).slice(0, process.env.PEEK_FULL ? undefined : 140)}`);
    const d = diff(a, b);
    if (d.length) {
      failed++;
      console.log(`✗ [${c.group}] ${c.method} ${path}`);
      for (const line of d.slice(0, 12)) console.log(`    ${line}`);
      // Audit lists that differ: name the events one side has more of.
      const ev = (x) => (Array.isArray(x?.events) ? x.events.map((e) => `${e.action} ${e.success === false ? "(failed) " : ""}${e.details ?? ""}`) : null);
      const [el, es] = [ev(a.body), ev(b.body)];
      if (el && es) {
        const count = (l) => l.reduce((m, k) => m.set(k, (m.get(k) ?? 0) + 1), new Map());
        const [cl, cs] = [count(el), count(es)];
        for (const k of new Set([...cl.keys(), ...cs.keys()])) if ((cl.get(k) ?? 0) !== (cs.get(k) ?? 0)) console.log(`    audit ${k.slice(0, 200)}: legacy ${cl.get(k) ?? 0} vs spring ${cs.get(k) ?? 0}`);
      }
      if (d.length > 12) console.log(`    … ${d.length - 12} more`);
    } else {
      passed++;
      if (verbose) console.log(`✓ [${c.group}] ${c.method} ${path}`);
    }
  }
  console.log(`\nparity: ${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
} finally {
  legacyProc?.kill("SIGTERM");
  // The imported environment was only for this run: delete it (KEEP_DIR=1 keeps it, with the temp files, to look at).
  if (envId && sJarOwner && !process.env.KEEP_DIR) {
    const del = await call(SPRING, sJarOwner, "DELETE", `/api/v1/environments/${envId}`, { confirmName: "Developer environment (imported)" }).catch((e) => ({ status: String(e) }));
    if (del.status !== 204) console.warn(`couldn't delete parity environment ${envId}: ${del.status}`);
  }
  if (process.env.KEEP_DIR) console.log(`kept ${dir}`);
  else rmSync(dir, { recursive: true, force: true });
}
