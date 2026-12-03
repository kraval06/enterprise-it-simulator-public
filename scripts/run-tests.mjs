#!/usr/bin/env node
/**
 * `npm test`: runs the suite against a throwaway, freshly seeded database in the OS temp
 * directory. The tests call the real services and mutate whatever DATABASE_URL points at,
 * so they must never run against prisma/dev.db (the user's simulation progress).
 *
 *   npm test                              every tests/*.test.ts
 *   npm test -- tests/foo.test.ts         only the named files
 *
 * The suite's fixture is a database that already has an organization identity: the one the
 * simulator used before the rebrand (FIXTURE_ORG below). Its row is written before seeding, as
 * an existing database would have it, so the many tests that name its identifiers (MRTA-FS01,
 * corp.mrta.test…) and the organization-migration tests (MRTA → Northstar → Polaris) keep
 * testing what they did. That new databases get the Northstar Technologies default is tested
 * separately (tests/brand-defaults.test.ts, on its own fresh database).
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bin = (name) => join(root, "node_modules", ".bin", name);
const dir = mkdtempSync(join(tmpdir(), "mrta-test-db-"));
// The tests run as the generic default administrator whatever the local .env names (defined-but-empty values are
// never overridden by .env loading, and mean "use the default").
const env = { ...process.env, MRTA_BACKEND: "legacy", DATABASE_URL: `file:${join(dir, "test.db")}`, MRTA_ADMIN_USERNAME: "", MRTA_ADMIN_FIRST_NAME: "", MRTA_ADMIN_LAST_NAME: "" };

function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, env, stdio: "inherit" });
  return result.status ?? 1;
}

const requested = process.argv.slice(2);
const files = requested.length
  ? requested
  : readdirSync(join(root, "tests"))
      .filter((f) => f.endsWith(".test.ts"))
      .sort()
      .map((f) => join("tests", f));

const FIXTURE_ORG = `INSERT INTO "OrganizationSettings" ("id", "name", "shortName", "emailDomain", "adDomain", "hostnamePrefix", "serviceDeskName", "portalName", "updatedAt")
VALUES ('org', 'Metro Regional Transit Authority', 'MRTA', 'corp.mrta.test', 'corp.mrta.test', 'MRTA', 'MRTA IT Service Desk', 'MRTA IT Self-Service', CURRENT_TIMESTAMP);`;

function runInput(command, args, input) {
  const result = spawnSync(command, args, { cwd: root, env, input, stdio: ["pipe", "inherit", "inherit"] });
  return result.status ?? 1;
}

let status = 1;
try {
  status = run(bin("prisma"), ["migrate", "deploy"]);
  if (status === 0) status = runInput(bin("prisma"), ["db", "execute", "--stdin", "--schema", "prisma/schema.prisma"], FIXTURE_ORG);
  if (status === 0) status = run(bin("tsx"), ["prisma/seed.ts"]);
  if (status === 0) status = run(bin("tsx"), ["--import", "./tests/support/load-organization.mts", "--test", "--test-concurrency=1", ...files]);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
process.exit(status);
