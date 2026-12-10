#!/usr/bin/env node
/**
 * Builds the sanitized-at-import baseline: a FRESH legacy database from the deterministic
 * seed (faker.seed 4200) plus the startup reconcilers. Never reads or writes prisma/dev.db.
 *
 *   node scripts/migration/build-baseline.mjs [output.db]     default: backend/target/legacy-baseline.db
 *
 * Install it as the next baseline template version with scripts/migration/install-baseline.sh.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { nodeCli, sqliteFileUrl } from "../lib/node-cli.mjs";
import { ensurePrismaClient } from "../lib/prisma-client.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const out = resolve(process.argv[2] ?? join(root, "backend/target/legacy-baseline.db"));
const dir = mkdtempSync(join(tmpdir(), "mrta-baseline-"));
const db = join(dir, "baseline.db");
const env = {
  ...process.env,
  // Forward slashes: a SQLite URL with Windows backslashes isn't reliable.
  DATABASE_URL: sqliteFileUrl(db),
  // Throwaway: the template's administrator password is replaced by an unusable one at import.
  MRTA_ADMIN_PASSWORD: `Baseline-${randomBytes(12).toString("hex")}`,
  // Defined but empty, so the seed doesn't pick up a demo portal password from the local .env.
  MRTA_DEMO_EMPLOYEE_PASSWORD: "",
  // Likewise the administrator: a baseline always has the generic `admin` / "IT Administrator", never a local identity.
  MRTA_ADMIN_USERNAME: "",
  MRTA_ADMIN_FIRST_NAME: "",
  MRTA_ADMIN_LAST_NAME: "",
};
// A package's command-line entry run with this Node (scripts/lib/node-cli.mjs), not its .bin shim: on Windows that is a .cmd file, which
// spawnSync can't start without a shell (and a shell would mangle paths with spaces). Same on every platform.
const run = (pkg, args) => {
  const cmd = nodeCli(pkg, args, { root });
  const r = spawnSync(cmd.command, cmd.args, { cwd: root, env, stdio: "inherit" });
  if (r.status !== 0) throw new Error(`${pkg} ${args.join(" ")} failed${r.error ? `: ${r.error.message}` : ""}`);
};
try {
  // The seed imports @prisma/client: generate it first if `npm install` didn't (see scripts/lib/prisma-client.mjs).
  ensurePrismaClient(root, { env });
  run("prisma", ["migrate", "deploy"]);
  run("tsx", ["prisma/seed.ts"]);
  run("tsx", ["scripts/migration/baseline-reconcile.ts"]);
  mkdirSync(dirname(out), { recursive: true });
  copyFileSync(db, out);
  // For the parity harness only (target/ is git-ignored): the throwaway legacy admin password.
  // The installed template never uses it (its administrator gets an unusable password).
  writeFileSync(`${out}.admin-password`, env.MRTA_ADMIN_PASSWORD, { mode: 0o600 });
  console.log(`[baseline] wrote ${out}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
