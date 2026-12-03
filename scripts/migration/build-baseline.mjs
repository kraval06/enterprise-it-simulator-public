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

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const out = resolve(process.argv[2] ?? join(root, "backend/target/legacy-baseline.db"));
const dir = mkdtempSync(join(tmpdir(), "mrta-baseline-"));
const db = join(dir, "baseline.db");
const env = {
  ...process.env,
  DATABASE_URL: `file:${db}`,
  // Throwaway: the template's administrator password is replaced by an unusable one at import.
  MRTA_ADMIN_PASSWORD: `Baseline-${randomBytes(12).toString("hex")}`,
  // Defined but empty, so the seed doesn't pick up a demo portal password from the local .env.
  MRTA_DEMO_EMPLOYEE_PASSWORD: "",
  // Likewise the administrator: a baseline always has the generic `admin` / "IT Administrator", never a local identity.
  MRTA_ADMIN_USERNAME: "",
  MRTA_ADMIN_FIRST_NAME: "",
  MRTA_ADMIN_LAST_NAME: "",
};
const bin = (n) => join(root, "node_modules", ".bin", n);
const run = (cmd, args) => {
  const r = spawnSync(cmd, args, { cwd: root, env, stdio: "inherit" });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed`);
};
try {
  run(bin("prisma"), ["migrate", "deploy"]);
  run(bin("tsx"), ["prisma/seed.ts"]);
  run(bin("tsx"), ["scripts/migration/baseline-reconcile.ts"]);
  mkdirSync(dirname(out), { recursive: true });
  copyFileSync(db, out);
  // For the parity harness only (target/ is git-ignored): the throwaway legacy admin password.
  // The installed template never uses it (its administrator gets an unusable password).
  writeFileSync(`${out}.admin-password`, env.MRTA_ADMIN_PASSWORD, { mode: 0o600 });
  console.log(`[baseline] wrote ${out}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
