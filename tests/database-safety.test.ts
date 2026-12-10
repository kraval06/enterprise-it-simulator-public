/**
 * The organization tools' database safety (databaseBackupService): SQLite paths and URLs on Windows and Unix, and the
 * open-database check, which must say "can't tell" (and make the tools refuse) rather than "nobody" whenever it can't
 * run. Fake command runners cover each platform's answers and failures on any OS; the last test asks the real OS.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, openSync, closeSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { sqliteFileUrl } from "../scripts/lib/sqlite-url.mjs";
import {
  WINDOWS_CHECK,
  WINDOWS_CHECK_SENTINEL,
  checkDatabaseHolders,
  databaseInUseProblem,
  sqlitePathFromUrl,
  type CommandRunner,
} from "../src/server/services/databaseBackupService";

const WIN_DB = "C:\\Users\\Pat Lee\\enterprise-it-simulator\\prisma\\dev.db";
const UNIX_DB = "/home/pat/enterprise-it-simulator/prisma/dev.db";
const errno = (code: string) => Object.assign(new Error(code), { code });
/** A runner that records its call and answers with `result`. */
function fake(result: Partial<ReturnType<CommandRunner>>) {
  const calls: { command: string; args: string[]; env?: Record<string, string> }[] = [];
  const run: CommandRunner = (command, args, env) => {
    calls.push({ command, args, env });
    return { status: 0, stdout: "", stderr: "", ...result };
  };
  return { run, calls };
}
const everyFile = () => true;

test("[db-safety] Windows paths: DATABASE_URL ↔ file path, forward-slash URLs, relative to prisma/", () => {
  const w = path.win32;
  assert.equal(sqliteFileUrl(WIN_DB), "file:C:/Users/Pat Lee/enterprise-it-simulator/prisma/dev.db");
  assert.equal(sqlitePathFromUrl(sqliteFileUrl(WIN_DB), "C:\\ignored", w), WIN_DB, "round trip");
  assert.equal(sqlitePathFromUrl(`file:${WIN_DB}`, "C:\\ignored", w), WIN_DB, "backslash URLs still read");
  assert.equal(sqlitePathFromUrl("file:./dev.db", "C:\\Users\\Pat Lee\\enterprise-it-simulator\\prisma", w), WIN_DB);
  assert.equal(sqlitePathFromUrl("file:C:/Temp/x.db?connection_limit=1", "C:\\", w), "C:\\Temp\\x.db");
  assert.throws(() => sqlitePathFromUrl("postgresql://localhost/mrta", "C:\\", w), /Only SQLite/);
});

test("[db-safety] Unix paths: unchanged", () => {
  const p = path.posix;
  assert.equal(sqliteFileUrl(UNIX_DB), `file:${UNIX_DB}`);
  assert.equal(sqlitePathFromUrl(`file:${UNIX_DB}`, "/x", p), UNIX_DB);
  assert.equal(sqlitePathFromUrl("file:./dev.db", "/home/pat/enterprise-it-simulator/prisma", p), UNIX_DB);
});

test("[db-safety] the backup service builds its SQLite URLs with the shared helper", () => {
  const src = readFileSync("src/server/services/databaseBackupService.ts", "utf8");
  assert.match(src, /url: sqliteFileUrl\(file\)/);
  assert.doesNotMatch(src, /`file:\$\{/);
});

test("[db-safety] Windows: asks the Restart Manager through the system's PowerShell, never itself", () => {
  const { run, calls } = fake({ stdout: `1234\tnode.exe\r\n999\tthis tool\r\n4321\tDB Browser for SQLite\r\n${WINDOWS_CHECK_SENTINEL}\r\n` });
  const check = checkDatabaseHolders(WIN_DB, { platform: "win32", run, selfPid: 999, exists: everyFile });
  assert.deepEqual(check, { ok: true, holders: [{ pid: 1234, command: "node.exe" }, { pid: 4321, command: "DB Browser for SQLite" }] });
  const [call] = calls;
  assert.match(call.command, /[\\/]System32[\\/]WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/i, "the system copy, not one found on PATH");
  assert.equal(Buffer.from(call.args.at(-1)!, "base64").toString("utf16le"), WINDOWS_CHECK, "the script is passed encoded, nothing quoted");
  assert.equal(call.env?.MRTA_OPEN_FILE_CHECK, `${WIN_DB}|${WIN_DB}-journal|${WIN_DB}-wal`, "the database, journal and WAL");
  // What PowerShell receives (the script lives in a JS template string): the split and the tab survive.
  assert.match(WINDOWS_CHECK, /-split '\\\|'/);
  assert.match(WINDOWS_CHECK, /dwProcessId \+ "\\t" \+/);
  assert.match(WINDOWS_CHECK, /RmRegisterResources[\s\S]*RmGetList[\s\S]*RmEndSession/);
  assert.equal(databaseInUseProblem(WIN_DB, { platform: "win32", run, selfPid: 999, exists: everyFile })?.split("\n")[0], "The database is open in another process — stop the simulator first (Ctrl+C in its terminal, or kill the PID), then run this again. Nothing was changed.");
});

test("[db-safety] Windows: nobody else → safe", () => {
  const { run } = fake({ stdout: `999\tthis tool\r\n${WINDOWS_CHECK_SENTINEL}\r\n` });
  assert.deepEqual(checkDatabaseHolders(WIN_DB, { platform: "win32", run, selfPid: 999, exists: everyFile }), { ok: true, holders: [] });
  assert.equal(databaseInUseProblem(WIN_DB, { platform: "win32", run, selfPid: 999, exists: everyFile }), null);
});

test("[db-safety] Windows: every way the check can fail refuses (never 'nobody')", () => {
  const cases: [string, Partial<ReturnType<CommandRunner>>, RegExp][] = [
    ["PowerShell missing", { status: null, error: errno("ENOENT") }, /PowerShell couldn't be started.*ENOENT/],
    ["timed out", { status: null, error: errno("ETIMEDOUT") }, /ETIMEDOUT/],
    ["Restart Manager error", { status: 3, stderr: "RmGetList failed (5)\r\n" }, /RmGetList failed \(5\)/],
    ["blocked by policy", { status: 1, stderr: "Add-Type : Cannot add type. Compilation is disabled.\r\n" }, /Compilation is disabled/],
    ["killed half-way (no sentinel)", { status: 0, stdout: "1234\tnode.exe\r\n" }, /couldn't report/],
    ["no output at all", { status: 0, stdout: "" }, /couldn't report/],
    ["killed by a signal", { status: null, stdout: "" }, /exit killed/],
    ["unexpected output", { status: 0, stdout: `garbage\r\n${WINDOWS_CHECK_SENTINEL}\r\n` }, /unexpected answer/],
  ];
  for (const [name, result, reason] of cases) {
    const options = { platform: "win32" as const, run: fake(result).run, selfPid: 1, exists: everyFile };
    const check = checkDatabaseHolders(WIN_DB, options);
    assert.equal(check.ok, false, name);
    assert.match(check.ok ? "" : check.reason, reason, name);
    assert.match(databaseInUseProblem(WIN_DB, options) ?? "", /^Couldn't check whether another program has the database open: [\s\S]*Nothing was changed\.$/, name);
  }
});

test("[db-safety] macOS/Linux: lsof as before; missing or failing lsof refuses", () => {
  const unix = (result: Partial<ReturnType<CommandRunner>>) => ({ platform: "darwin" as const, run: fake(result).run, selfPid: 999, exists: everyFile });
  assert.deepEqual(checkDatabaseHolders(UNIX_DB, unix({ status: 0, stdout: "p123\ncnode\nf4\np999\ncnode\np123\ncnode\n" })), { ok: true, holders: [{ pid: 123, command: "node" }] });
  assert.deepEqual(checkDatabaseHolders(UNIX_DB, unix({ status: 1, stdout: "" })), { ok: true, holders: [] }, "lsof exits 1 when nothing holds the files");
  const { run, calls } = fake({ status: 1 });
  checkDatabaseHolders(UNIX_DB, { platform: "linux", run, exists: everyFile });
  assert.deepEqual(calls[0], { command: "lsof", args: ["-F", "pc", UNIX_DB, `${UNIX_DB}-journal`, `${UNIX_DB}-wal`], env: undefined });
  for (const [result, reason] of [
    [{ status: null, error: errno("ENOENT") }, /lsof command isn't installed/],
    [{ status: null, error: errno("EACCES") }, /lsof couldn't be run \(EACCES\)/],
    [{ status: 2, stderr: "lsof: status error\n" }, /lsof failed \(lsof: status error\)/],
    [{ status: null }, /exit killed/],
  ] as const) {
    const check = checkDatabaseHolders(UNIX_DB, unix(result));
    assert.equal(check.ok, false);
    assert.match(check.ok ? "" : check.reason, reason);
    assert.match(databaseInUseProblem(UNIX_DB, unix(result)) ?? "", /^Couldn't check[\s\S]*Nothing was changed\.$/);
  }
});

test("[db-safety] a database that doesn't exist yet has no holders (nothing is run)", () => {
  const run: CommandRunner = () => assert.fail("no command should run");
  for (const platform of ["win32", "darwin", "linux"] as const) {
    assert.deepEqual(checkDatabaseHolders(WIN_DB, { platform, run, exists: () => false }), { ok: true, holders: [] });
  }
});

test("[db-safety] this OS: another process holding the file is found; this process and a closed file aren't", async () => {
  const dir = mkdtempSync(join(tmpdir(), "db safety "));
  const db = join(dir, "held.db");
  writeFileSync(db, "not really a database");
  const own = openSync(db, "r"); // this process's own handle never counts
  const holder = spawn(process.execPath, ["-e", "require('node:fs').openSync(process.argv[1], 'r'); console.log('open'); setInterval(() => {}, 1 << 30);", db], { stdio: ["ignore", "pipe", "ignore"] });
  try {
    await new Promise<void>((resolve, reject) => {
      holder.stdout!.once("data", () => resolve());
      holder.once("exit", (code) => reject(new Error(`the file-holding process exited early (${code})`)));
    });
    const held = checkDatabaseHolders(db);
    assert.ok(held.ok, held.ok ? "" : held.reason);
    assert.deepEqual(held.holders.map((h) => h.pid), [holder.pid], JSON.stringify(held));
    assert.match(databaseInUseProblem(db) ?? "", new RegExp(`open in another process[\\s\\S]*PID ${holder.pid}`));
  } finally {
    holder.kill();
  }
  if (holder.exitCode === null && holder.signalCode === null) await new Promise((r) => holder.once("exit", r));
  try {
    assert.deepEqual(checkDatabaseHolders(db), { ok: true, holders: [] });
    assert.equal(databaseInUseProblem(db), null);
  } finally {
    closeSync(own);
    rmSync(dir, { recursive: true, force: true });
  }
});
