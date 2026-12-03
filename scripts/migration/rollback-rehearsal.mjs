#!/usr/bin/env node
/**
 * Rollback rehearsal: proves the frontend can be switched from the Spring Boot backend (the default) back to the legacy
 * backend and forward again, from the same checkout, and that switching changes no data.
 *
 *   node scripts/migration/rollback-rehearsal.mjs [--skip-build]
 *
 *  1. Records the SHA-1 of prisma/dev.db and a fingerprint of the developer data in Postgres (row counts of every
 *     environment's tables, via the owner role).
 *  2. Builds both frontends (Spring in .next, legacy in .next-legacy) unless --skip-build.
 *  3. Spring: the browser walk-through against the running compose backend.
 *  4. Rollback: the legacy walk-through (MRTA_BACKEND=legacy, on a throwaway copy of dev.db), and the legacy
 *     TypeScript suite (npm test, its own throwaway database).
 *  5. Forward again: the Spring walk-through.
 *  6. dev.db is byte-for-byte unchanged, and the developer environments in Postgres are unchanged.
 *
 * Nothing here deletes or rewrites prisma/dev.db, and the walk-throughs only create throwaway @example.test accounts.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const skipBuild = process.argv.includes("--skip-build");
const results = [];

const sha1 = (p) => createHash("sha1").update(readFileSync(p)).digest("hex");
const run = (what, cmd, args, env = {}) => {
  const started = Date.now();
  const r = spawnSync(cmd, args, { cwd: root, encoding: "utf8", maxBuffer: 1 << 28, env: { ...process.env, ...env } });
  const out = (r.stdout ?? "") + (r.stderr ?? "");
  const passes = (out.match(/^\s+PASS\b/gm) ?? []).length;
  const tests = /# pass (\d+)[\s\S]*?# fail (\d+)/.exec(out);
  const summary = tests ? `${tests[1]} passed, ${tests[2]} failed` : passes ? `${passes} steps passed` : "";
  const ok = r.status === 0;
  results.push({ what, ok, summary, seconds: Math.round((Date.now() - started) / 1000) });
  console.log(`${ok ? "  PASS" : "  FAIL"}  ${what}${summary ? ` — ${summary}` : ""} (${Math.round((Date.now() - started) / 1000)}s)`);
  if (!ok) {
    // Each failing test or step in full (a test's report block, a walk-through's FAIL line), then the end of the output.
    const failures = [...out.matchAll(/^not ok [\s\S]*?^ {2}\.\.\.$/gm)].map((m) => m[0]);
    const failedSteps = out.split("\n").filter((l) => /^\s+FAIL\b/.test(l));
    if (failures.length || failedSteps.length) console.log([...failures, ...failedSteps].join("\n"));
    console.log(out.slice(-4000));
    finish(1);
  }
  return out;
};
/** Row count per (environment, table) for DEVELOPER environments: anything a switch changed would show here. */
const developerFingerprint = () => {
  const sql = `SELECT string_agg(format('%s', t.table_name), ',' ORDER BY t.table_name) FROM environment_table_registry t`;
  const tables = spawnSync("docker", ["compose", "exec", "-T", "postgres", "psql", "-U", "mrta_owner", "-d", "mrta", "-Atc", sql], { cwd: root, encoding: "utf8" }).stdout.trim().split(",").filter(Boolean);
  if (!tables.length) throw new Error("couldn't read environment_table_registry (is the compose stack up?)");
  const parts = tables.map((t) => `SELECT '${t}', e.id, (SELECT count(*) FROM ${t} x WHERE x.environment_id = e.id) FROM training_environment e WHERE e.kind = 'DEVELOPER'`);
  const r = spawnSync("docker", ["compose", "exec", "-T", "postgres", "psql", "-U", "mrta_owner", "-d", "mrta", "-At"], { cwd: root, encoding: "utf8", input: parts.join(" UNION ALL ") + " ORDER BY 1, 2;" });
  if (r.status !== 0) throw new Error(r.stderr);
  return createHash("sha256").update(r.stdout).digest("hex");
};
function finish(code) {
  console.log(`\nRollback rehearsal: ${results.filter((r) => r.ok).length}/${results.length} steps passed`);
  process.exit(code);
}

console.log("Rollback rehearsal (Spring → legacy → Spring)");
const devDb = join(root, "prisma/dev.db");
const before = { devDb: sha1(devDb), developer: developerFingerprint() };
console.log(`  dev.db ${before.devDb.slice(0, 16)}, developer data ${before.developer.slice(0, 16)}`);

if (!skipBuild) {
  run("build the Spring frontend (default, .next)", "npm", ["run", "build"]);
  run("build the legacy frontend (MRTA_BACKEND=legacy, .next-legacy)", "npm", ["run", "build:legacy"]);
}
run("Spring: browser walk-through", "npm", ["run", "test:browser"]);
run("rollback — legacy: browser walk-through on a copy of dev.db", "npm", ["run", "test:browser:legacy"]);
run("rollback — legacy: TypeScript suite (npm test)", "npm", ["test"]);
run("forward again — Spring: browser walk-through", "npm", ["run", "test:browser"]);

const after = { devDb: sha1(devDb), developer: developerFingerprint() };
const same = after.devDb === before.devDb && after.developer === before.developer;
results.push({ what: "no data changed by switching", ok: same });
console.log(`${same ? "  PASS" : "  FAIL"}  no data changed by switching — dev.db ${after.devDb.slice(0, 16)}, developer data ${after.developer.slice(0, 16)}`);
finish(same ? 0 : 1);
