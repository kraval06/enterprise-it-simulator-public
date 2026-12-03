/**
 * Verified SQLite backups and restores for the organization migration tooling
 * (scripts/org-migrate.ts, scripts/org-restore.ts). Server-only (node:fs, child_process).
 *
 * A backup is a consistent snapshot made by SQLite itself (VACUUM INTO), re-opened and
 * checked (integrity_check, record counts equal to the source), checksummed (SHA-256) and
 * described by a JSON manifest next to it. Restores only accept a manifest whose checksum
 * and integrity still verify, and always take a verified backup of the database they
 * overwrite first.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { PrismaClient } from "@prisma/client";
import { DEFAULT_ORG, type OrgIdentity } from "@/lib/org";
import { identityOf, readOrganization } from "@/server/services/organizationService";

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

/** SQLite file behind a Prisma DATABASE_URL ("file:./dev.db" is relative to prisma/). */
export function sqlitePathFromUrl(url: string, schemaDir: string): string {
  if (!url.startsWith("file:")) throw new Error(`Only SQLite databases are supported (DATABASE_URL must start with file:), got "${url.split(":")[0]}:".`);
  const raw = url.slice(5).split("?")[0];
  return isAbsolute(raw) ? raw : resolve(schemaDir, raw);
}

export function defaultBackupDir() {
  return process.env.MRTA_BACKUP_DIR?.trim() || join(homedir(), "mrta-db-backups");
}

export function sha256File(path: string) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Other processes holding the database (or its rollback journal) open: e.g. a running dev server. */
export function processesHolding(dbPath: string): { pid: number; command: string }[] {
  const files = [dbPath, `${dbPath}-journal`, `${dbPath}-wal`].filter((f) => existsSync(f));
  if (!files.length) return [];
  let out = "";
  try {
    out = execFileSync("lsof", ["-F", "pc", ...files], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch (err) {
    // lsof exits 1 when nothing holds the files.
    out = (err as { stdout?: string }).stdout ?? "";
  }
  const found: { pid: number; command: string }[] = [];
  let pid = 0;
  for (const line of out.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("c") && pid && pid !== process.pid && !found.some((f) => f.pid === pid)) found.push({ pid, command: line.slice(1) });
  }
  return found;
}

const clientFor = (path: string) => new PrismaClient({ datasources: { db: { url: `file:${path}` } } });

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
