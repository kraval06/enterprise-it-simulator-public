/**
 * The local installer (scripts/local-stack.mjs: npm run setup/stop/reset) and the cross-platform env wrapper
 * (scripts/with-env.mjs). Pure decisions only (no Docker): which Compose project it may use, which it must never touch,
 * option parsing, path ownership on each platform, and Compose's two JSON output formats. Also runs on Windows in CI.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import {
  chooseProject, DEFAULT_PORTS, DEFAULT_PROJECT, duplicatePorts, parseJsonList, parseOptions, PROTECTED_PROJECTS, samePath, validProjectName,
} from "../scripts/local-stack.mjs";
import { parseArgs, resolveCommand } from "../scripts/with-env.mjs";

test("[local-stack] never picks or accepts the developer stack's project", () => {
  assert.ok(PROTECTED_PROJECTS.includes("mrta"));
  assert.equal(validProjectName("mrta"), false);
  assert.equal(validProjectName("mrta-prod"), false);
  assert.equal(validProjectName(DEFAULT_PROJECT), true);
  assert.equal(validProjectName("Bad Name"), false);
  assert.equal(validProjectName("../x"), false);
  assert.equal(validProjectName(""), false);
  // What setup passes in: every existing project plus the protected names.
  assert.equal(chooseProject([...PROTECTED_PROJECTS]), DEFAULT_PROJECT);
  assert.equal(chooseProject(["mrta", DEFAULT_PROJECT]), `${DEFAULT_PROJECT}-2`);
  assert.equal(chooseProject([DEFAULT_PROJECT, `${DEFAULT_PROJECT}-2`, "ENTERPRISE-IT-SIMULATOR-3"]), `${DEFAULT_PROJECT}-4`);
});

test("[local-stack] options: ports, confirmation, no-open", () => {
  assert.deepEqual(parseOptions([]), { ports: {}, open: true, confirm: null });
  assert.deepEqual(parseOptions(["--frontend-port", "3100", "--backend-port", "8180", "--db-port", "5533", "--no-open"]),
    { ports: { frontend: 3100, backend: 8180, db: 5533 }, open: false, confirm: null });
  assert.equal(parseOptions(["--confirm", "enterprise-it-simulator"]).confirm, "enterprise-it-simulator");
  assert.throws(() => parseOptions(["--frontend-port", "80"]), /between 1024 and 65535/);
  assert.throws(() => parseOptions(["--frontend-port", "abc"]));
  assert.throws(() => parseOptions(["--frontend-port"]));
  assert.throws(() => parseOptions(["--delete-everything"]), /Unknown option/);
  assert.deepEqual(duplicatePorts(DEFAULT_PORTS), []);
  assert.deepEqual(duplicatePorts({ frontend: 3000, backend: 3000, db: 5433 }), ["3000 (frontend, backend)"]);
});

test("[local-stack] a project belongs to this folder only if its containers were created here", () => {
  assert.ok(samePath("C:\\Users\\Pat\\eits", "c:/users/pat/eits/", "win32"));
  assert.ok(samePath("/Users/pat/eits", "/users/pat/eits", "darwin"));
  assert.ok(!samePath("/home/pat/eits", "/home/pat/EITS", "linux"));
  assert.ok(!samePath("/Users/pat/eits", "/Users/pat/eits-2", "darwin"));
  assert.ok(!samePath("/Users/pat/mrta-helpdesk-simulator", "/Users/pat/enterprise-it-simulator", "darwin"));
});

test("[local-stack] reads both Compose JSON formats", () => {
  assert.deepEqual(parseJsonList(""), []);
  assert.deepEqual(parseJsonList('[{"Name":"a"},{"Name":"b"}]').map((p: { Name: string }) => p.Name), ["a", "b"]);
  assert.deepEqual(parseJsonList('{"Name":"a"}\r\n{"Name":"b"}\n').map((p: { Name: string }) => p.Name), ["a", "b"]);
});

test("[local-stack] the state file and the setup's mail are kept out of git", () => {
  assert.match(readFileSync(".gitignore", "utf8"), /^\/\.local-setup\.json$/m);
  // Compose files never hard-code the published ports, so setup can move them off busy ones.
  const compose = readFileSync("docker-compose.yml", "utf8");
  for (const v of ["MRTA_FRONTEND_PORT", "MRTA_BACKEND_PORT", "MRTA_POSTGRES_PORT"]) assert.match(compose, new RegExp(`\\$\\{${v}:-\\d+\\}`));
  assert.doesNotMatch(compose, /"127\.0\.0\.1:\d+:\d+"/);
});

test("[with-env] KEY=value prefixes and command resolution without shell shims", () => {
  assert.deepEqual(parseArgs(["MRTA_BACKEND=legacy", "A=b=c", "next", "build"]), { env: { MRTA_BACKEND: "legacy", A: "b=c" }, command: "next", args: ["build"] });
  assert.deepEqual(parseArgs(["X=", "node", "s.mjs"]).env, { X: "" });
  assert.throws(() => parseArgs(["ONLY=env"]), /usage/);
  assert.deepEqual(resolveCommand("node"), [process.execPath, []]);
  const [exe, [entry]] = resolveCommand("next");
  assert.equal(exe, process.execPath);
  assert.match(entry.replaceAll("\\", "/"), /node_modules\/next\/dist\/bin\/next$/);
  // npm scripts never use the POSIX-only `KEY=value command` form.
  const scripts = JSON.parse(readFileSync("package.json", "utf8")).scripts as Record<string, string>;
  for (const [name, cmd] of Object.entries(scripts)) assert.doesNotMatch(cmd, /^[A-Z_]+=\S+ /, `npm run ${name} isn't Windows-compatible`);
});

test("[docker] every file outside src/ that src/ imports is sent to the frontend image build (.dockerignore)", () => {
  // Dockerfile.frontend builds from an allowlist; a missing file breaks `next build` there (and `npm run setup`),
  // although local builds pass. That happened once with scripts/lib/sqlite-url.mjs.
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? walk(join(dir, n)) : /\.(ts|tsx|mts|mjs|js)$/.test(n) ? [join(dir, n)] : []));
  const allowed = new Set(readFileSync(".dockerignore", "utf8").split(/\r?\n/).filter((l) => l.startsWith("!")).map((l) => l.slice(1).replace(/\/$/, "")));
  const needed = new Set<string>();
  for (const file of walk("src")) {
    for (const m of readFileSync(file, "utf8").matchAll(/(?:from|import\()\s*["'](\.{1,2}\/[^"']+)["']/g)) {
      const target = relative(".", resolve(dirname(file), m[1])).replaceAll("\\", "/");
      if (target.startsWith("src/")) continue;
      needed.add(target);
      const types = target.replace(/\.mjs$/, ".d.mts");
      if (types !== target && existsSync(types)) needed.add(types);
    }
  }
  assert.ok(needed.has("scripts/lib/sqlite-url.mjs"), "finds the known import");
  for (const f of needed) assert.ok(allowed.has(f), `${f} is imported by src/ but not allowlisted in .dockerignore`);
});
