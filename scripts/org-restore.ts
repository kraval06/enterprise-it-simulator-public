/**
 * npm run org:restore [-- --backup-dir <dir>] [-- --list]
 *
 * Restores the simulator database from one verified backup (the ones `npm run org:migrate`
 * takes, each with a .json manifest). Shows exactly what will be overwritten, requires
 * typing RESTORE, refuses while the simulator has the database open, takes a verified
 * backup of the current database first, then swaps the file atomically and verifies it.
 */
import { join } from "node:path";
import { readdirSync } from "node:fs";
import { CliAbort, Prompter, ROOT, flag, hr, loadDotEnv, option } from "./lib/orgCli";

async function main() {
  loadDotEnv();
  const { PrismaClient } = await import("@prisma/client");
  const { createVerifiedBackup, defaultBackupDir, listBackups, processesHolding, restoreBackup, sqlitePathFromUrl, summarizeDatabase, verifyBackup } = await import("@/server/services/databaseBackupService");
  type Summary = Awaited<ReturnType<typeof summarizeDatabase>>;

  const url = process.env.DATABASE_URL;
  if (!url) throw new CliAbort("DATABASE_URL is not set (see .env).");
  const dbPath = sqlitePathFromUrl(url, join(ROOT, "prisma"));
  const backupDir = option("backup-dir") ?? defaultBackupDir();
  const backups = listBackups(backupDir);
  const describe = (s: Summary) =>
    `${s.organization ? `${s.organization.name} (${s.organization.shortName}, ${s.organization.adDomain}, ${s.organization.hostnamePrefix}-…)` : "organization settings not present (older schema)"}; ` +
    Object.entries(s.counts)
      .map(([k, v]) => `${k} ${v}`)
      .join(", ");

  hr("Restore the simulator database");
  console.log(`Database: ${dbPath}`);
  console.log(`Backups:  ${backupDir}`);
  if (!backups.length) {
    console.log("\nNo verified backups (with a .json manifest) were found. Backups are created by npm run org:migrate.");
    return 1;
  }
  console.log("");
  backups.slice(0, 20).forEach((b, i) => console.log(`  ${String(i + 1).padStart(2)}. ${b.createdAt}  ${b.reason}\n      ${b.file}\n      ${describe(b.summary)}`));
  if (flag("list")) return 0;

  const prompt = new Prompter();
  const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });
  try {
    const pick = await prompt.ask(`\nWhich backup? (1-${Math.min(20, backups.length)})`, "", (v) => (/^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= Math.min(20, backups.length) ? null : "Enter one of the numbers above."));
    const chosen = backups[Number(pick) - 1];

    hr("Verifying the backup");
    const problems = await verifyBackup(chosen);
    if (problems.length) throw new CliAbort(`This backup does not verify and can't be restored: ${problems.join("; ")}`);
    console.log(`  ✓ checksum ${chosen.sha256} matches the manifest; integrity_check ok.`);

    const current = await summarizeDatabase(db);
    hr("What will be overwritten");
    console.log(`  Current database (${dbPath}):\n    ${describe(current)}`);
    console.log(`  Will be replaced by (${chosen.createdAt}, ${chosen.reason}):\n    ${describe(chosen.summary)}`);
    const known = new Set(chosen.summary.migrations);
    const migrationDirs = readdirSync(join(ROOT, "prisma", "migrations")).filter((d) => /^\d/.test(d));
    const pending = migrationDirs.filter((d) => !known.has(d));
    if (pending.length) console.log(`  Note: this backup predates ${pending.length} schema migration(s); after restoring, run: npx prisma migrate deploy`);
    console.log("  Everything changed since that backup (tickets, accounts, settings) is replaced. The current database is backed up first.");

    if (!(await prompt.confirm(`\nType RESTORE to overwrite ${dbPath}, anything else cancels:`, "RESTORE"))) {
      console.log("Cancelled. Nothing was changed.");
      return 1;
    }
    const holders = processesHolding(dbPath);
    if (holders.length) throw new CliAbort(`The database is open in another process — stop the simulator first, then run this again. Nothing was changed.\n${holders.map((h) => `  PID ${h.pid} ${h.command}`).join("\n")}`);

    hr("Safety backup of the current database");
    const safety = await createVerifiedBackup(db, dbPath, backupDir, `before restoring ${chosen.file}`, "before-restore");
    console.log(`  ✓ ${safety.file} (sha256 ${safety.sha256})`);
    await db.$disconnect();

    hr("Restoring");
    const after = await restoreBackup(chosen, dbPath);
    const same = JSON.stringify(after.counts) === JSON.stringify(chosen.summary.counts) && JSON.stringify(after.organization) === JSON.stringify(chosen.summary.organization);
    if (!same) throw new CliAbort(`Restored database doesn't match the manifest (${describe(after)}). Your previous database is at ${safety.file}.`);
    console.log(`  ✓ Restored and verified: ${describe(after)}`);
    console.log(`\nStart the simulator again (npm run dev). To undo this restore, run npm run org:restore and choose ${safety.file}.`);
    return 0;
  } finally {
    prompt.close();
    await db.$disconnect().catch(() => undefined);
  }
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(`\n${err instanceof Error ? err.message : err}`);
    process.exit(1);
  });
