#!/usr/bin/env node
/**
 * Scenario parity: every ported scenario generated from the same seed on the same baseline, through the legacy engine (on a
 * private copy) and the Spring engine (on a verbatim import, via the generate-scenarios tool). Compared: which ticket each
 * step produced, and every database change each side made (rows added, changed, removed), after masking new ids and
 * expressing new timestamps relative to each run's start (rounded to the hour).
 *
 *   node scripts/migration/parity/scenario-parity.mjs [--only id,id] [--seed N] [--verbose]
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deleteHarnessEnvironment } from "./spring-env.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const baseline = join(root, "backend/target/legacy-baseline.db");
const SPRING = (process.env.MRTA_BACKEND_URL ?? "http://127.0.0.1:8080").replace(/\/$/, "");
const arg = (k) => (process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : null);
const verbose = process.argv.includes("--verbose");
const seed0 = Number(arg("--seed") ?? 4242);

// Ported scenarios: the ones the Spring registry implements (read from the Java sources).
const catalog = JSON.parse(readFileSync(join(root, "backend/src/main/resources/legacy/catalogs.json"), "utf8"));
const javaSrc = spawnSync("grep", ["-rhoE", '[cf]\\.put\\("[a-z0-9_]+"', join(root, "backend/src/main/java/io/mrta/simulator/scenarios")], { encoding: "utf8" }).stdout;
const ported = new Set([...javaSrc.matchAll(/"([a-z0-9_]+)"/g)].map((m) => m[1]));
// Generic factory faults: every issueScenario() and hardware hw() spec is implemented by FactoryScenarios itself.
for (const sp of catalog.scenarioSpecs) if (sp.issue) ported.add(sp.id);
for (const h of catalog.hardwareScenarioFaults) ported.add(h.id);
let ids = catalog.scenarios.filter((s) => !s.internal && ported.has(s.id)).map((s) => s.id);
if (arg("--only")) ids = arg("--only").split(",");
let plan = ids.map((scenarioId, i) => ({ scenarioId, seed: (seed0 * 31 + i * 7919) >>> 0 }));
// --session: faults left behind by a dozen scenarios, then a full session cycle (start repairs + archives + seeded batch,
// pause, resume, end with frozen stats, and a second start that supersedes nothing).
if (process.argv.includes("--session")) {
  plan = [
    ...plan.slice(0, 12),
    { op: "start", actor: "admin", difficulty: "MEDIUM", seed: seed0, initialTickets: 6 },
    { op: "pause", actor: "admin" },
    { op: "resume", actor: "admin" },
    { op: "end", actor: "admin" },
    { op: "end", actor: "admin" },
    { op: "start", actor: "admin", difficulty: "HARD", seed: seed0 + 1 },
    { op: "start", actor: "admin", difficulty: "EASY", seed: seed0 + 2, initialTickets: 3 },
  ];
}

// --incidents: every incident template started from a seed (each followed by a harness reset so the next can start), then
// inside a HARD session: the post-arrival roll, an incident with independent faults, and late reports 100 s / 200 s on.
if (process.argv.includes("--incidents")) {
  const templates = catalog.incidents.templates.map((t) => t.id);
  plan = [
    ...templates.flatMap((templateId, i) => [
      { op: "incident", actor: "system.monitor", templateId, seed: (seed0 * 17 + i * 104729) >>> 0, difficulty: i % 2 ? "HARD" : "MEDIUM" },
      { op: "closeIncidents", actor: "system.monitor" },
    ]),
    { op: "incident", actor: "system.monitor", seed: seed0, difficulty: "EASY" },
    { op: "closeIncidents", actor: "system.monitor" },
    { op: "start", actor: "admin", difficulty: "HARD", seed: seed0, initialTickets: 4 },
    ...[1, 2, 3, 4, 5, 6].map((k) => ({ op: "maybeIncident", actor: "system.monitor", seed: seed0 + k })),
    { op: "closeIncidents", actor: "system.monitor" },
    { op: "incident", actor: "system.monitor", templateId: "mi_northyard_switch", seed: seed0 + 99, difficulty: "HARD", inSession: true, ticketCount: 2, independentChance: 1 },
    { op: "incidentLate", actor: "system.monitor", offsetMs: 100_000 },
    { op: "incidentLate", actor: "system.monitor", offsetMs: 150_000 },
    { op: "incidentLate", actor: "system.monitor", offsetMs: 300_000 },
    { op: "end", actor: "admin" },
  ];
}

// --replies: requester replies to a spread of technician messages on every open baseline ticket (stable ids keep the
// deterministic phrasing choices comparable), then a dozen scenarios so faults are live for the next round.
if (process.argv.includes("--replies")) {
  const bodies = [
    "Hi",
    "When did it start and what does the error say?",
    "Which computer are you using? Can you restart it?",
    "Can you run ipconfig and tell me the IP address?",
    "I've reset it, can you try again now?",
    "Is anyone else having the same problem? What's your extension?",
    "Could you check the printer and the shared drive? Is the internet working?",
    "Can I remote into your computer? Where are you located? What security groups are you in?",
    "Which app is it? Why do you need it, who approved it?",
    "Can you tell me more? Please flush the DNS cache from PowerShell.",
    "Can you sign in with the temporary password and set a new password?",
    "asdf qwerty",
    "Thanks!",
    "Is it working now? Can I close this ticket?",
  ];
  plan = [{ op: "replies", actor: "admin", bodies }, ...plan, { op: "situations", actor: "admin" }];
}

let lastDeep = null;
function normResult(out, r) {
  changes(out);
  // Session results (and errors) compared after the same masking as rows; a fresh row id in a result is <new>.
  return lastDeep({ ...r, result: r?.result ?? null });
}

function changes(out) {
  const start = Date.parse(out.startedAt);
  const known = new Set();
  for (const rows of Object.values(out.before)) for (const r of rows) if (r.id != null) known.add(String(r.id));
  const ts = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/;
  const maskText = (v) =>
    v
      .replace(/c[a-z0-9]{24}/g, (m) => (known.has(m) ? m : "<new>"))
      .replace(/SIM-\d{8}-[A-Z0-9]{6}/g, "SIM-<code>")
      // Epoch milliseconds of the run ("password_reset:<id>:<ms>"), relative to its start.
      .replace(/\b1\d{12}\b/g, (m) => (Math.abs(Number(m) - start) < 86_400_000 ? `<ms${Math.round((Number(m) - start) / 3600_000)}h>` : m))
      .replace(/after \d+s/g, "after <n>s")
      // Wall-clock text: a validation's time of day, and a rate over a session that lasted seconds.
      .replace(/\b\d\d:\d\d:\d\d UTC\b/g, "<hh:mm:ss> UTC")
      .replace(/\(\d+(\.\d+)? per hour\)/g, "(<n> per hour)");
  // Values derived from wall-clock durations (activeMs, pausedMs, resolution times) differ by milliseconds between runs.
  const deep = (v, k) => {
    if (Array.isArray(v)) return v.map((x) => deep(x, k));
    if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((key) => [key, deep(v[key], key)]));
    if (typeof v === "number" && k && /(^ms|Ms|PerHour)$/.test(k)) return "<ms>";
    if (typeof v === "number" && !Number.isInteger(v)) return Number(v.toPrecision(13));
    if (typeof v === "string" && ts.test(v)) return `<t${Math.round((Date.parse(v) - start) / 3600_000)}h>`;
    if (typeof v === "string") return maskText(v);
    return v;
  };
  const norm = (v, k, beforeRow) => {
    if (typeof v === "number" && /Ms$/.test(k)) return "<ms>";
    if (typeof v === "string" && v.startsWith("{") && k.endsWith("Json")) {
      try {
        return JSON.stringify(deep(JSON.parse(v)));
      } catch {
        /* not JSON */
      }
    }
    // Prisma's SQLite float round trip can lose the last bit (499.92099679938553 is stored back as …3855); 13 digits is plenty.
    if (typeof v === "number" && !Number.isInteger(v)) return Number(v.toPrecision(13));
    if (typeof v === "string" && ts.test(v)) {
      if (beforeRow && beforeRow[k] === v) return v;
      return `<t${Math.round((Date.parse(v) - start) / 3600_000)}h>`;
    }
    if (typeof v === "string") return maskText(v);
    return v;
  };
  lastDeep = deep;
  const list = [];
  for (const [model, rows] of Object.entries(out.after)) {
    const before = new Map((out.before[model] ?? []).map((r) => [String(r.id), r]));
    const seen = new Set();
    for (const r of rows) {
      const id = String(r.id);
      const b = before.get(id);
      seen.add(id);
      if (b && JSON.stringify(b) === JSON.stringify(r)) continue;
      const row = {};
      for (const k of Object.keys(r).sort()) {
        if (b && JSON.stringify(b[k]) === JSON.stringify(r[k])) continue;
        row[k] = norm(r[k], k, b);
      }
      if (b) row.id = id; // a changed row keeps its (baseline) id
      list.push(`${model} ${b ? "changed" : "added"} ${JSON.stringify(row)}`);
    }
    for (const id of before.keys()) if (!seen.has(id)) list.push(`${model} removed ${id}`);
  }
  return list.sort();
}

const dir = mkdtempSync(join(tmpdir(), "mrta-scenario-parity-"));
let envId;
try {
  const planFile = join(dir, "plan.json");
  writeFileSync(planFile, JSON.stringify(plan));
  const legacyDb = join(dir, "legacy.db");
  copyFileSync(baseline, legacyDb);
  const legacyOut = join(dir, "legacy.json");
  const lStart = new Date().toISOString();
  const l = spawnSync(join(root, "node_modules/.bin/tsx"), ["scripts/migration/parity/scenario-legacy.ts", planFile, legacyOut], {
    cwd: root, encoding: "utf8", maxBuffer: 1 << 28, env: { ...process.env, TZ: "UTC", DATABASE_URL: `file:${legacyDb}`, MRTA_BACKEND: "legacy", MRTA_AUTOMATION_ENABLED: "false" },
  });
  if (l.status !== 0) throw new Error(`legacy generation failed:\n${(l.stdout + l.stderr).slice(-3000)}`);

  const csrf = await fetch(`${SPRING}/api/v1/auth/csrf`);
  const cookies = csrf.headers.getSetCookie().map((c) => c.split(";")[0]);
  const xsrf = decodeURIComponent(cookies.find((c) => c.startsWith("XSRF-TOKEN="))?.split("=")[1] ?? "");
  const email = "parity-tools@example.test"; // one reusable throwaway owner (registration is rate-limited)
  const reg = await fetch(`${SPRING}/api/v1/auth/register`, {
    method: "POST", headers: { "content-type": "application/json", cookie: cookies.join("; "), "x-xsrf-token": xsrf },
    body: JSON.stringify({ email, displayName: "Scenario parity", password: "scenario parity password" }),
  });
  if (![201, 409, 429].includes(reg.status)) throw new Error(`register failed: ${reg.status} ${await reg.text()}`);
  const tool = (...args) => spawnSync(join(root, "scripts/migration/run-tool.sh"), args, { encoding: "utf8", maxBuffer: 1 << 26 });
  const imp = tool("import-developer", `--mrta.import.source=${baseline}`, `--mrta.import.owner-email=${email}`);
  envId = /environment ([0-9a-f-]{36}) ready/.exec(imp.stdout + imp.stderr)?.[1];
  if (!envId) throw new Error(`import-developer failed:\n${(imp.stdout + imp.stderr).slice(-2000)}`);
  const springOut = join(dir, "spring.json");
  const sStart = new Date().toISOString();
  const g = tool("generate-scenarios", `--mrta.generate.environment=${envId}`, `--mrta.generate.plan=${planFile}`, `--mrta.generate.out=${springOut}`);
  if (g.status !== 0) throw new Error(`generate-scenarios failed:\n${(g.stdout + g.stderr).slice(-4000)}`);

  const a = { ...JSON.parse(readFileSync(legacyOut, "utf8")), startedAt: lStart };
  const b = { ...JSON.parse(readFileSync(springOut, "utf8")), startedAt: sStart };
  let failed = 0;
  const [ca, cb] = [changes(a), changes(b)];
  plan.forEach((p, i) => {
    if (p.op) {
      const [x, y] = [JSON.stringify(normResult(a, a.results[i])), JSON.stringify(normResult(b, b.results[i]))];
      if (x !== y) {
        failed++;
        console.log(`✗ ${p.op} (step ${i}):\n  legacy ${x.slice(0, 1500)}\n  spring ${y.slice(0, 1500)}`);
      } else if (verbose) console.log(`✓ ${p.op} ${x.slice(0, 200)}`);
      return;
    }
    const [x, y] = [a.results[i]?.ticket ?? null, b.results[i]?.ticket ?? null];
    if (x !== y) {
      failed++;
      console.log(`✗ ${p.scenarioId}: legacy ${x} vs spring ${y}`);
    } else if (verbose) console.log(`✓ ${p.scenarioId} → ${x}`);
  });
  const count = (l) => l.reduce((m, k) => m.set(k, (m.get(k) ?? 0) + 1), new Map());
  const [ma, mb] = [count(ca), count(cb)];
  let diffs = 0;
  for (const k of new Set([...ma.keys(), ...mb.keys()])) {
    if ((ma.get(k) ?? 0) !== (mb.get(k) ?? 0)) {
      diffs++;
      if (diffs <= 40) console.log(`  ${(ma.get(k) ?? 0) > (mb.get(k) ?? 0) ? "legacy only" : "spring only"}: ${k.slice(0, 700)}`);
    }
  }
  if (diffs) {
    failed++;
    // Pair each table's one-sided rows in order and name the fields that disagree.
    const side = (m, o) => [...m.keys()].filter((k) => (m.get(k) ?? 0) > (o.get(k) ?? 0));
    const [la, lb] = [side(ma, mb), side(mb, ma)];
    la.forEach((k, i) => {
      const l = k.match(/^(\S+ \S+) (.*)$/s), r = lb[i]?.match(/^(\S+ \S+) (.*)$/s);
      if (!l || !r || l[1] !== r[1]) return;
      try {
        const [x, y] = [JSON.parse(l[2]), JSON.parse(r[2])];
        const f = Object.keys(x).filter((n) => JSON.stringify(x[n]) !== JSON.stringify(y[n]));
        const at = (n) => { const [p, q] = [JSON.stringify(x[n]), JSON.stringify(y[n])]; let j = 0; while (j < p.length && p[j] === q[j]) j++; return Math.max(0, j - 60); };
        console.log(`  ${l[1]} #${i}: ` + f.map((n) => `${n}: …${JSON.stringify(x[n]).slice(at(n), at(n) + 200)} ≠ …${JSON.stringify(y[n]).slice(at(n), at(n) + 200)}`).join("; "));
      } catch {
        /* not a JSON row */
      }
    });
  }
  console.log(`\nscenario parity: ${plan.length} scenarios, ${a.results.filter((r) => r.ticket).length} tickets on legacy, ${ca.length} changes; ${diffs} differing change lines`);
  process.exitCode = failed ? 1 : 0;
} finally {
  await deleteHarnessEnvironment(SPRING, "parity-tools@example.test", envId);
  if (!process.env.KEEP) rmSync(dir, { recursive: true, force: true });
  else console.log(`kept ${dir}`);
}
