#!/usr/bin/env node
/**
 * CI (Windows and macOS runners): what a fresh `git clone` + `npm install` + `npm run setup` relies on, short of running
 * the Linux containers, which those runners can't (no Docker on macOS runners, Windows-containers mode on Windows):
 *   1. files that run inside Linux containers were checked out with LF, Windows batch files with CRLF (.gitattributes);
 *   2. the cross-platform env wrapper used by npm scripts works;
 *   3. without usable Linux Docker, `npm run setup` stops with a clear message and changes nothing;
 *   4. the baseline organization builds (Prisma + SQLite + tsx, no shell shims). With --simulate-ungenerated-client
 *      (CI) it starts from the state a clean `npm install` leaves when Prisma's own generate step fails: only
 *      @prisma/client's placeholder ("did not initialize yet"). The build must generate the client itself.
 * The full Docker path (images, database, baseline install, sign-up) is rehearsed on a Docker host; see CHANGELOG.md.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { prismaClientState } from "../lib/prisma-client.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};
const node = (args, opts = {}) => spawnSync(process.execPath, args, { cwd: ROOT, encoding: "utf8", ...opts });

// 1. Line endings as checked out on this runner.
for (const f of ["backend/mvnw", "docker/postgres/init-roles.sql", "scripts/backend.sh", "deploy/install-baseline.sh", "backend/Dockerfile", "Dockerfile.frontend"]) {
  check(`${f} has LF line endings`, !readFileSync(join(ROOT, f), "utf8").includes("\r"));
}
check("backend/mvnw.cmd has CRLF line endings", /\r\n/.test(readFileSync(join(ROOT, "backend/mvnw.cmd"), "utf8")));

// 2. The env wrapper (npm scripts use it instead of POSIX `KEY=value cmd`).
const wrapped = node(["scripts/with-env.mjs", "EITS_CHECK=ok value", "node", "-e", "process.exit(process.env.EITS_CHECK === 'ok value' ? 0 : 3)"]);
check("with-env passes variables through", wrapped.status === 0, wrapped.stderr.trim());

// 3. Setup without usable Linux Docker: a clear refusal, no state written.
const info = spawnSync("docker", ["info", "--format", "{{.OSType}}"], { encoding: "utf8" });
const linuxDocker = !info.error && info.status === 0 && info.stdout.trim() === "linux";
if (linuxDocker) {
  console.log("skip setup refusal check: this runner has Linux Docker (the full path is exercised elsewhere)");
} else {
  const r = node(["scripts/local-stack.mjs", "setup", "--no-open"]);
  check("setup refuses clearly without Linux Docker", r.status === 1 && /Docker/.test(r.stderr), r.stderr.trim().split("\n")[0]);
  check("setup wrote no state when refused", !existsSync(join(ROOT, ".local-setup.json")));
}
const status = node(["scripts/local-stack.mjs", "status"]);
check("status before setup explains what to do", status.status === 0 && /npm run setup/.test(status.stdout), status.stdout.trim());

// 4. The baseline organization.
if (process.argv.includes("--simulate-ungenerated-client")) {
  // What @prisma/client's postinstall writes before trying `prisma generate` (and keeps if that fails). Only the
  // regenerable node_modules/.prisma/client is replaced; meant for throwaway CI checkouts.
  const client = join(ROOT, "node_modules", ".prisma", "client");
  const placeholder = join(ROOT, "node_modules", "@prisma", "client", "scripts", "default-index.js");
  rmSync(client, { recursive: true, force: true });
  mkdirSync(client, { recursive: true });
  for (const f of ["index", "edge", "default", "wasm", "index-browser"]) copyFileSync(placeholder, join(client, `${f}.js`));
  const s = prismaClientState(ROOT);
  check("simulated a clean install without a generated Prisma Client", !s.ready, s.ready ? "still ready" : s.reason);
}
const dir = mkdtempSync(join(tmpdir(), "eits ci baseline ")); // a space in the path, as in many Windows user folders
try {
  const out = join(dir, "baseline.db");
  const b = node(["scripts/migration/build-baseline.mjs", out], { stdio: ["ignore", "inherit", "inherit"] });
  check("baseline builds", b.status === 0 && existsSync(out) && statSync(out).size > 1_000_000, existsSync(out) ? `${statSync(out).size} bytes` : "no file");
  const s = prismaClientState(ROOT);
  check("Prisma Client is generated and current afterwards", s.ready, s.ready ? "" : s.reason);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\nall installer checks passed");
