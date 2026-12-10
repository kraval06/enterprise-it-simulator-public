/**
 * Verified SQLite backups and restores for the organization migration tooling
 * (scripts/org-migrate.ts, scripts/org-restore.ts). Server-only (node:fs, child_process).
 *
 * A backup is a consistent snapshot made by SQLite itself (VACUUM INTO), re-opened and
 * checked (integrity_check, record counts equal to the source), checksummed (SHA-256) and
 * described by a JSON manifest next to it. Restores only accept a manifest whose checksum
 * and integrity still verify, and always take a verified backup of the database they
 * overwrite first.
 *
 * Nothing here may change a database while another program has it open. checkDatabaseHolders() finds out (lsof on
 * macOS/Linux, the Windows Restart Manager on Windows) and says so when it can't, and the tools then refuse.
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path, { basename, dirname, join } from "node:path";
import { PrismaClient } from "@prisma/client";
import { DEFAULT_ORG, type OrgIdentity } from "@/lib/org";
import { identityOf, readOrganization } from "@/server/services/organizationService";
import { sqliteFileUrl } from "../../../scripts/lib/sqlite-url.mjs";

export const MANIFEST_TOOL = "mrta-org-backup";

export interface DatabaseSummary {
  organization: OrgIdentity | null;
  counts: Record<string, number>;
  migrations: string[];
}

export interface BackupManifest {
  tool: typeof MANIFEST_TOOL;
  file: string;
  createdAt: string;
  reason: string;
  sourcePath: string;
  sha256: string;
  bytes: number;
  summary: DatabaseSummary;
}

/**
 * SQLite file behind a Prisma DATABASE_URL ("file:./dev.db" is relative to prisma/), in the platform's own form:
 * `file:C:/Users/x/dev.db` → `C:\Users\x\dev.db` on Windows. `p` is for tests (path.win32 / path.posix).
 */
export function sqlitePathFromUrl(url: string, schemaDir: string, p: path.PlatformPath = path): string {
  if (!url.startsWith("file:")) throw new Error(`Only SQLite databases are supported (DATABASE_URL must start with file:), got "${url.split(":")[0]}:".`);
  const raw = url.slice(5).split("?")[0];
  return p.isAbsolute(raw) ? p.resolve(raw) : p.resolve(schemaDir, raw);
}

export function defaultBackupDir() {
  return process.env.MRTA_BACKUP_DIR?.trim() || join(homedir(), "mrta-db-backups");
}

export function sha256File(path: string) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export interface DatabaseHolder {
  pid: number;
  command: string;
}
/** Either who has the database open (possibly nobody), or why that couldn't be established. */
export type HolderCheck = { ok: true; holders: DatabaseHolder[] } | { ok: false; reason: string };
export type CommandRunner = (command: string, args: string[], env?: Record<string, string>) => { status: number | null; stdout: string; stderr: string; error?: NodeJS.ErrnoException };
export interface HolderCheckOptions {
  platform?: NodeJS.Platform;
  run?: CommandRunner;
  /** This process: its own connection doesn't count. */
  selfPid?: number;
  exists?: (file: string) => boolean;
}

const runCommand: CommandRunner = (command, args, env) => {
  const r = spawnSync(command, args, { encoding: "utf8", env: env ? { ...process.env, ...env } : process.env, stdio: ["ignore", "pipe", "pipe"], timeout: 120_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", error: r.error as NodeJS.ErrnoException | undefined };
};

const lastLine = (text: string) => text.trim().split(/\r?\n/).at(-1) ?? "";

/** Marks output from the Windows check that ran to the end (anything else is a failure, never "nobody"). */
export const WINDOWS_CHECK_SENTINEL = "MRTA-OPEN-FILE-CHECK-OK";

/**
 * The Windows Restart Manager (what Explorer uses for "the file is open in …") lists every process with any of the
 * files open, whatever their sharing mode. Run by Windows PowerShell 5.1, which every Windows 10/11 has; the paths come
 * in an environment variable ("|" can't occur in a Windows path), so nothing is quoted on a command line.
 */
export const WINDOWS_CHECK = `
$ErrorActionPreference = 'Stop'
try {
  Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class MrtaOpenFiles {
  [StructLayout(LayoutKind.Sequential)]
  struct RM_UNIQUE_PROCESS { public int dwProcessId; public System.Runtime.InteropServices.ComTypes.FILETIME ProcessStartTime; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct RM_PROCESS_INFO {
    public RM_UNIQUE_PROCESS Process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string strAppName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string strServiceShortName;
    public int ApplicationType; public uint AppStatus; public uint TSSessionId;
    [MarshalAs(UnmanagedType.Bool)] public bool bRestartable;
  }
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmStartSession(out uint handle, int flags, StringBuilder key);
  [DllImport("rstrtmgr.dll")] static extern int RmEndSession(uint handle);
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmRegisterResources(uint handle, uint nFiles, string[] files, uint nApps, RM_UNIQUE_PROCESS[] apps, uint nServices, string[] services);
  [DllImport("rstrtmgr.dll")] static extern int RmGetList(uint handle, out uint needed, ref uint count, [In, Out] RM_PROCESS_INFO[] info, ref uint reasons);
  public static string[] Holders(string[] files) {
    uint handle;
    int rc = RmStartSession(out handle, 0, new StringBuilder(64));
    if (rc != 0) throw new Exception("RmStartSession failed (" + rc + ")");
    try {
      rc = RmRegisterResources(handle, (uint)files.Length, files, 0, null, 0, null);
      if (rc != 0) throw new Exception("RmRegisterResources failed (" + rc + ")");
      uint needed = 0, count = 0, reasons = 0;
      RM_PROCESS_INFO[] info = null;
      for (int attempt = 0; ; attempt++) {
        rc = RmGetList(handle, out needed, ref count, info, ref reasons);
        if (rc == 0) break;
        if (rc != 234 || attempt == 5) throw new Exception("RmGetList failed (" + rc + ")"); // 234: ERROR_MORE_DATA
        count = needed;
        info = new RM_PROCESS_INFO[count];
      }
      List<string> list = new List<string>();
      for (int i = 0; i < count; i++) list.Add(info[i].Process.dwProcessId + "\\t" + info[i].strAppName);
      return list.ToArray();
    } finally { RmEndSession(handle); }
  }
}
'@
  $files = @($env:MRTA_OPEN_FILE_CHECK -split '\\|' | Where-Object { $_ -ne '' })
  $holders = [MrtaOpenFiles]::Holders($files)
  foreach ($h in $holders) { [Console]::Out.WriteLine($h) }
  [Console]::Out.WriteLine('${WINDOWS_CHECK_SENTINEL}')
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 3
}
`;

/**
 * Which other processes have the database (or its journal/WAL) open, e.g. a running dev server, or `ok: false` with
 * the reason when that can't be established (no lsof, PowerShell unavailable, an error). Callers must then refuse:
 * "couldn't check" is never treated as "nobody".
 */
export function checkDatabaseHolders(dbPath: string, options: HolderCheckOptions = {}): HolderCheck {
  const { platform = process.platform, run = runCommand, selfPid = process.pid, exists = existsSync } = options;
  const files = [dbPath, `${dbPath}-journal`, `${dbPath}-wal`].filter((f) => exists(f));
  if (!files.length) return { ok: true, holders: [] };
  const found: DatabaseHolder[] = [];
  const add = (pid: number, command: string) => {
    if (pid && pid !== selfPid && !found.some((f) => f.pid === pid)) found.push({ pid, command });
  };

  if (platform === "win32") {
    const powershell = path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const r = run(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(WINDOWS_CHECK, "utf16le").toString("base64")], { MRTA_OPEN_FILE_CHECK: files.join("|") });
    if (r.error) return { ok: false, reason: `Windows PowerShell couldn't be started to ask Windows which programs have the database open (${r.error.code ?? r.error.message})` };
    const lines = r.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (r.status !== 0 || lines.at(-1) !== WINDOWS_CHECK_SENTINEL) {
      return { ok: false, reason: `Windows couldn't report which programs have the database open (${lastLine(r.stderr) || `exit ${r.status ?? "killed"}`})` };
    }
    for (const line of lines.slice(0, -1)) {
      const m = /^(\d+)\t(.*)$/.exec(line);
      if (!m) return { ok: false, reason: `unexpected answer from the Windows check: ${line.slice(0, 120)}` };
      add(Number(m[1]), m[2] || "unknown program");
    }
    return { ok: true, holders: found };
  }

  // macOS, Linux and other Unix systems: lsof. It exits 1 when nothing holds the files.
  const r = run("lsof", ["-F", "pc", ...files]);
  if (r.error) {
    return { ok: false, reason: r.error.code === "ENOENT" ? "the lsof command isn't installed (it's how this tool sees which programs have the database open); install it, then run this again" : `lsof couldn't be run (${r.error.code ?? r.error.message})` };
  }
  if (r.status !== 0 && r.status !== 1) return { ok: false, reason: `lsof failed (${lastLine(r.stderr) || `exit ${r.status ?? "killed"}`})` };
  let pid = 0;
  for (const line of r.stdout.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("c")) add(pid, line.slice(1));
  }
  return { ok: true, holders: found };
}

/**
 * Why the database at `dbPath` mustn't be changed right now, or null when it's safe: another program has it open, or
 * that couldn't be checked. The organization tools refuse with this message; they never close anything themselves.
 */
export function databaseInUseProblem(dbPath: string, options?: HolderCheckOptions): string | null {
  const check = checkDatabaseHolders(dbPath, options);
  if (!check.ok) {
    return `Couldn't check whether another program has the database open: ${check.reason}. To protect your data this tool only changes the database when it can confirm nothing else is using it. Nothing was changed.`;
  }
  if (check.holders.length) {
    return `The database is open in another process — stop the simulator first (Ctrl+C in its terminal, or kill the PID), then run this again. Nothing was changed.\n${check.holders.map((h) => `  PID ${h.pid} ${h.command}`).join("\n")}`;
  }
  return null;
}

const clientFor = (file: string) => new PrismaClient({ datasources: { db: { url: sqliteFileUrl(file) } } });

export async function summarizeDatabase(db: PrismaClient): Promise<DatabaseSummary> {
  let organization: OrgIdentity | null = null;
  try {
    const o = await readOrganization(db);
    organization = o ? identityOf(o) : identityOf(DEFAULT_ORG);
  } catch {
    organization = null; // an older backup from before OrganizationSettings existed
  }
  const count = async (sql: string) => {
    try {
      const rows = await db.$queryRawUnsafe<{ n: bigint | number }[]>(sql);
      return Number(rows[0]?.n ?? 0);
    } catch {
      return -1;
    }
  };
  const counts = {
    employees: await count('SELECT COUNT(*) AS n FROM "Employee"'),
    devices: await count('SELECT COUNT(*) AS n FROM "Device"'),
    assets: await count('SELECT COUNT(*) AS n FROM "Asset"'),
    tickets: await count('SELECT COUNT(*) AS n FROM "Ticket"'),
    operators: await count('SELECT COUNT(*) AS n FROM "Operator"'),
    auditEvents: await count('SELECT COUNT(*) AS n FROM "AuditEvent"'),
    licenseAssignments: await count('SELECT COUNT(*) AS n FROM "LicenseAssignment"'),
  };
  let migrations: string[] = [];
  try {
    migrations = (await db.$queryRawUnsafe<{ migration_name: string }[]>('SELECT migration_name FROM "_prisma_migrations" WHERE finished_at IS NOT NULL ORDER BY migration_name')).map((m) => m.migration_name);
  } catch {
    migrations = [];
  }
  return { organization, counts, migrations };
}

async function integrityOk(path: string) {
  const db = clientFor(path);
  try {
    const r = await db.$queryRawUnsafe<{ integrity_check: string }[]>("PRAGMA integrity_check");
    return { ok: r.length === 1 && r[0].integrity_check === "ok", summary: await summarizeDatabase(db), detail: JSON.stringify(r).slice(0, 300) };
  } finally {
    await db.$disconnect();
  }
}

const stamp = (d = new Date()) => d.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);

/**
 * Snapshot `source` (an open client on the database at `sourcePath`) into `dir`, then open
 * the copy and verify it before returning its manifest. Throws if verification fails
 * (the unverified copy is removed).
 */
export async function createVerifiedBackup(source: PrismaClient, sourcePath: string, dir: string, reason: string, label: string): Promise<BackupManifest> {
  mkdirSync(dir, { recursive: true });
  const safe = label.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 60);
  const file = join(dir, `${basename(sourcePath, ".db")}-${stamp()}-${safe}.db`);
  if (existsSync(file)) throw new Error(`Backup file already exists: ${file}`);
  await source.$executeRawUnsafe(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  const sourceSummary = await summarizeDatabase(source);
  const check = await integrityOk(file);
  const problems: string[] = [];
  if (!check.ok) problems.push(`integrity_check: ${check.detail}`);
  for (const [k, v] of Object.entries(sourceSummary.counts)) if (check.summary.counts[k] !== v) problems.push(`${k}: source ${v}, backup ${check.summary.counts[k]}`);
  if (problems.length) {
    unlinkSync(file);
    throw new Error(`Backup verification failed (${problems.join("; ")}). Nothing was changed.`);
  }
  const manifest: BackupManifest = { tool: MANIFEST_TOOL, file, createdAt: new Date().toISOString(), reason, sourcePath, sha256: sha256File(file), bytes: statSync(file).size, summary: check.summary };
  writeFileSync(`${file}.json`, JSON.stringify(manifest, null, 2));
  return manifest;
}

/** Manifests in `dir`, newest first. */
export function listBackups(dir: string): BackupManifest[] {
  if (!existsSync(dir)) return [];
  const out: BackupManifest[] = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".db.json")) continue;
    try {
      const m = JSON.parse(readFileSync(join(dir, f), "utf8")) as BackupManifest;
      if (m.tool === MANIFEST_TOOL && existsSync(m.file)) out.push(m);
    } catch {
      // not ours
    }
  }
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Checksum and integrity of a backup against its manifest. */
export async function verifyBackup(m: BackupManifest): Promise<string[]> {
  const problems: string[] = [];
  if (!existsSync(m.file)) return [`missing file ${m.file}`];
  const sum = sha256File(m.file);
  if (sum !== m.sha256) problems.push(`checksum mismatch (manifest ${m.sha256.slice(0, 12)}…, file ${sum.slice(0, 12)}…)`);
  const check = await integrityOk(m.file);
  if (!check.ok) problems.push(`integrity_check: ${check.detail}`);
  return problems;
}

/**
 * Replace the database at `targetPath` with the verified backup. The caller must have
 * confirmed with the person, checked no process holds the file, and taken a backup of the
 * current database. Copy → verify → atomic rename, so a failure leaves the target as it was.
 */
export async function restoreBackup(m: BackupManifest, targetPath: string): Promise<DatabaseSummary> {
  const problems = await verifyBackup(m);
  if (problems.length) throw new Error(`Backup does not verify: ${problems.join("; ")}`);
  const tmp = join(dirname(targetPath), `.${basename(targetPath)}.restore-${process.pid}`);
  copyFileSync(m.file, tmp);
  const fd = openSync(tmp, "r+");
  fsyncSync(fd);
  closeSync(fd);
  if (sha256File(tmp) !== m.sha256) {
    unlinkSync(tmp);
    throw new Error("Copy does not match the backup checksum; the database was not changed.");
  }
  renameSync(tmp, targetPath);
  // A rollback journal left from the replaced file would be applied to the restored one.
  for (const side of ["-journal", "-wal", "-shm"]) if (existsSync(`${targetPath}${side}`)) unlinkSync(`${targetPath}${side}`);
  const after = await integrityOk(targetPath);
  if (!after.ok) throw new Error(`Restored database failed integrity_check: ${after.detail}`);
  return after.summary;
}
