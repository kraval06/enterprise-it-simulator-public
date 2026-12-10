/**
 * Running package command-line tools without node_modules/.bin shims (scripts/lib/node-cli.mjs), as npm test, the
 * baseline build and the tests that start child processes do. The Windows and Unix paths are checked as pure functions
 * on any OS; the real tools are then started on this one. CI runs this file on Windows, macOS and Linux.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { nodeCli, packageCli, sqliteFileUrl } from "../scripts/lib/node-cli.mjs";

const manifests: Record<string, { bin?: string | Record<string, string> }> = {
  tsx: { bin: "./dist/cli.mjs" },
  prisma: { bin: { prisma: "build/index.js" } },
  multi: { bin: { one: "a.js", two: "b.js" } },
};
const fake = (file: string) => manifests[file.split(/[/\\]/).at(-2)!];

test("[node-cli] Windows: the entry point under a path with spaces, run by node.exe, no .cmd shim", () => {
  const root = "C:\\Users\\Pat Lee\\enterprise-it-simulator";
  const opts = { root, platform: "win32" as const, readManifest: fake };
  assert.equal(packageCli("tsx", opts), "C:\\Users\\Pat Lee\\enterprise-it-simulator\\node_modules\\tsx\\dist\\cli.mjs");
  assert.equal(packageCli("prisma", opts), "C:\\Users\\Pat Lee\\enterprise-it-simulator\\node_modules\\prisma\\build\\index.js");
  const cmd = nodeCli("tsx", ["--test", "tests\\a.test.ts"], { ...opts, execPath: "C:\\Program Files\\nodejs\\node.exe" });
  assert.equal(cmd.command, "C:\\Program Files\\nodejs\\node.exe");
  assert.deepEqual(cmd.args.slice(1), ["--test", "tests\\a.test.ts"]);
  assert.doesNotMatch(cmd.command + cmd.args.join(" "), /\.bin|\.cmd\b|\bnpx\b|cmd\.exe/);
});

test("[node-cli] macOS/Linux: the entry point, run by node, no .bin symlink or sh script", () => {
  const opts = { root: "/home/pat/enterprise-it-simulator", platform: "linux" as const, readManifest: fake };
  assert.equal(packageCli("tsx", opts), "/home/pat/enterprise-it-simulator/node_modules/tsx/dist/cli.mjs");
  const cmd = nodeCli("prisma", ["migrate", "deploy"], { ...opts, execPath: "/usr/local/bin/node" });
  assert.deepEqual(cmd, { command: "/usr/local/bin/node", args: ["/home/pat/enterprise-it-simulator/node_modules/prisma/build/index.js", "migrate", "deploy"] });
  assert.equal(packageCli("multi", { ...opts, binName: "two" }), "/home/pat/enterprise-it-simulator/node_modules/multi/b.js");
  assert.throws(() => packageCli("multi", opts), /no "multi" command-line entry/);
});

test("[node-cli] SQLite file URLs use forward slashes on every platform", () => {
  assert.equal(sqliteFileUrl("C:\\Users\\Pat Lee\\AppData\\Local\\Temp\\mrta-test-db-x\\test.db"), "file:C:/Users/Pat Lee/AppData/Local/Temp/mrta-test-db-x/test.db");
  assert.equal(sqliteFileUrl("/tmp/mrta-test-db-x/test.db"), "file:/tmp/mrta-test-db-x/test.db");
});

test("[node-cli] tsx and prisma really start this way on this OS (no shell)", () => {
  for (const [pkg, args, out] of [
    ["tsx", ["-e", "console.log('tsx ok ' + process.platform)"], /tsx ok/],
    ["prisma", ["--version"], /prisma\s+:\s+6\./],
  ] as const) {
    const cmd = nodeCli(pkg, [...args], { root: process.cwd() });
    const r = spawnSync(cmd.command, cmd.args, { cwd: process.cwd(), encoding: "utf8", shell: false });
    assert.equal(r.error, undefined, `${pkg}: ${r.error?.message}`);
    assert.equal(r.status, 0, `${pkg} exited ${r.status}: ${r.stderr}`);
    assert.match(r.stdout, out);
  }
});

test("[node-cli] npm test, the baseline build and the tests don't use shims, npx or POSIX-only tools", () => {
  for (const f of ["scripts/run-tests.mjs", "scripts/migration/build-baseline.mjs"]) {
    const src = readFileSync(f, "utf8");
    assert.doesNotMatch(src, /["'`]\.bin["'`]|node_modules[/\\]\.bin|shell:\s*true/, f);
    assert.match(src, /nodeCli\(/, `${f} runs its tools through nodeCli`);
  }
  for (const name of readdirSync("tests").filter((n) => n.endsWith(".ts") && n !== "node-cli.test.ts")) {
    const src = readFileSync(join("tests", name), "utf8");
    // A child process started by name must be portable: no .bin shims, npx, or tools Windows lacks.
    assert.doesNotMatch(src, /["']\.bin["']|node_modules[/\\]\.bin|(?:spawn|spawnSync|execFile|execFileSync|execSync)\(\s*["'](?:npx|npm|tail|sqlite3|lsof|sh|bash|cat|grep)["']/, `tests/${name}`);
  }
});
