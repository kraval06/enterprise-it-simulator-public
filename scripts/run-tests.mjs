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
import { nodeCli, sqliteFileUrl } from "./lib/node-cli.mjs";
import { ensurePrismaClient } from "./lib/prisma-client.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// prisma and tsx run as `node <their entry point>`, not through the .bin shims (sh scripts, or .cmd on Windows): same on every OS.
const tool = (pkg, args) => nodeCli(pkg, args, { root });
const dir = mkdtempSync(join(tmpdir(), "mrta-test-db-"));
// The tests run as the generic default administrator whatever the local .env names (defined-but-empty values are
// never overridden by .env loading, and mean "use the default").
const env = { ...process.env, MRTA_BACKEND: "legacy", DATABASE_URL: sqliteFileUrl(join(dir, "test.db")), MRTA_ADMIN_USERNAME: "", MRTA_ADMIN_FIRST_NAME: "", MRTA_ADMIN_LAST_NAME: "" };

/** Exit status of a tool run; 1 when it couldn't start or was killed by a signal (the message says which). */
function finished(result, { command, args }) {
  if (result.error) console.error(`Couldn't run ${command} ${args.join(" ")}: ${result.error.message}`);
  return result.status ?? 1;
}

function run(pkg, args) {
  const cmd = tool(pkg, args);
  return finished(spawnSync(cmd.command, cmd.args, { cwd: root, env, stdio: "inherit" }), cmd);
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

function runInput(pkg, args, input) {
  const cmd = tool(pkg, args);
  return finished(spawnSync(cmd.command, cmd.args, { cwd: root, env, input, stdio: ["pipe", "inherit", "inherit"] }), cmd);
}

let status = 1;
try {
  // The seed and the tests import @prisma/client: generate it first if `npm install` didn't (scripts/lib/prisma-client.mjs).
  try {
    ensurePrismaClient(root, { env });
    status = 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
  }
  if (status === 0) status = run("prisma", ["migrate", "deploy"]);
  if (status === 0) status = runInput("prisma", ["db", "execute", "--stdin", "--schema", "prisma/schema.prisma"], FIXTURE_ORG);
  if (status === 0) status = run("tsx", ["prisma/seed.ts"]);
  if (status === 0) status = run("tsx", ["--import", "./tests/support/load-organization.mts", "--test", "--test-concurrency=1", ...files]);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
process.exit(status);
