/**
 * npm run org:migrate [-- --dry-run] [-- --backup-dir <dir>]
 *
 * Renames the simulated organization in place: name, short name, mail domain, AD domain,
 * computer-name prefix, Service Desk name (portal name follows). Interactive; shows a full
 * preview and requires typing the new short name to apply. A dry run reads only.
 *
 * Applying: refuses while another process (the dev server) has the database open; takes a
 * verified backup; applies everything in ONE database transaction that is verified before
 * it commits (anything wrong → rolled back). The organization identity lives only in the
 * database, so no files change. Restore with `npm run org:restore`.
 */
import { dirname, join } from "node:path";
import { CliAbort, Prompter, ROOT, flag, hr, loadDotEnv, option } from "./lib/orgCli";

async function main() {
  loadDotEnv();
  const dryRun = flag("dry-run");
  if (flag("help")) {
    console.log("Usage: npm run org:migrate [-- --dry-run] [-- --backup-dir <dir>]");
    return 0;
  }
  // Imports after .env is loaded: the Prisma singleton reads DATABASE_URL.
  const { PrismaClient } = await import("@prisma/client");
  const { DEFAULT_ORG, domainProblem, hostnamePrefixProblem, identityProblems, shortNameProblem, textProblem, setOrgCache } = await import("@/lib/org");
  const { readOrganization, identityOf } = await import("@/server/services/organizationService");
  const { planMigration, applyMigration, MigrationError } = await import("@/server/services/organizationMigrationService");
  const { createVerifiedBackup, defaultBackupDir, processesHolding, sqlitePathFromUrl } = await import("@/server/services/databaseBackupService");

  const url = process.env.DATABASE_URL;
  if (!url) throw new CliAbort("DATABASE_URL is not set (see .env).");
  const dbPath = sqlitePathFromUrl(url, join(ROOT, "prisma"));
  const backupDir = option("backup-dir") ?? defaultBackupDir();
  const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });
  const prompt = new Prompter();
  try {
    hr(dryRun ? "Organization migration — DRY RUN (nothing will be changed)" : "Organization migration");
    console.log(`Database: ${dbPath}`);
    const current = (await readOrganization(db)) ?? DEFAULT_ORG;
    console.log(`Current organization: ${current.name} (${current.shortName}) · mail ${current.emailDomain} · AD ${current.adDomain} · computers ${current.hostnamePrefix}-…`);
    if (current.former.length) console.log(`Earlier names: ${current.former.map((f) => f.name).join(", ")}`);
    console.log("Press Enter to keep a value.\n");

    const name = await prompt.ask("New organization name", current.name, (v) => textProblem("Organization name", v, 80));
    const shortName = await prompt.ask("Organization short name", current.shortName, shortNameProblem);
    const emailDomain = (await prompt.ask("New email domain", current.emailDomain, (v) => domainProblem(v.toLowerCase()))).toLowerCase();
    const adDomain = (await prompt.ask("New Active Directory domain", current.adDomain, (v) => domainProblem(v.toLowerCase()))).toLowerCase();
    const hostnamePrefix = (await prompt.ask("New computer hostname prefix (e.g. NST → NST-LT0148)", current.hostnamePrefix, (v) => hostnamePrefixProblem(v.toUpperCase().replace(/-$/, "")))).toUpperCase().replace(/-$/, "");
    // Names that were derived from the old short name follow the new one by default.
    const derived = (value: string, suffix: string) => (value === `${current.shortName} ${suffix}` ? `${shortName} ${suffix}` : value);
    const serviceDeskName = await prompt.ask("Service Desk name (optional)", derived(current.serviceDeskName, "IT Service Desk"), (v) => textProblem("Service Desk name", v, 60));
    const portalName = derived(current.portalName, "IT Self-Service");
    const target = { name, shortName, emailDomain, adDomain, hostnamePrefix, serviceDeskName, portalName };
    const problems = identityProblems(target);
    if (Object.keys(problems).length) throw new CliAbort(`Invalid organization settings:\n${Object.entries(problems).map(([k, v]) => `  ${k}: ${v}`).join("\n")}`);

    const plan = await planMigration(db, target);
    hr("Preview");
    const row = (k: string, a: string, b: string) => console.log(`  ${k.padEnd(20)} ${a.padEnd(36)} → ${a === b ? "(unchanged)" : b}`);
    row("Organization", plan.from.name, plan.to.name);
    row("Short name", plan.from.shortName, plan.to.shortName);
    row("Email domain", plan.from.emailDomain, plan.to.emailDomain);
    row("AD domain", plan.from.adDomain, plan.to.adDomain);
    row("Hostname prefix", `${plan.from.hostnamePrefix}-`, `${plan.to.hostnamePrefix}-`);
    row("Service Desk", plan.from.serviceDeskName, plan.to.serviceDeskName);
    row("Portal", plan.from.portalName, plan.to.portalName);
    const c = plan.counts;
    console.log("");
    console.log(`  Employee identities affected ........ ${c.employeeIdentities}`);
    console.log(`  Email addresses / Entra UPNs ........ ${c.emailAddresses} / ${c.userPrincipalNames}`);
    console.log(`  Directory records (mail, DN, OUs) ... ${c.directoryRecords}  (${c.distinguishedNames} distinguished names, ${c.organizationalUnits} OUs)`);
    console.log(`  Computer hostnames (AD + Intune) .... ${c.computerHostnames}`);
    console.log(`  Server names ........................ ${c.serverNames}`);
    console.log(`  Device references ................... ${c.deviceReferences}  (reservations ${c.reservations}, shares ${c.fileShares}, drive maps ${c.driveMaps}, monitored devices ${c.monitoredDevices}, GPOs ${c.groupPolicies}, open-ticket metadata ${c.openTicketMetadata}, registry ${c.registryValues})`);
    console.log(`  Certificates / group descriptions ... ${c.certificates} / ${c.groupDescriptions}`);
    console.log(`  Locations / local admin accounts .... ${c.locations} / ${c.localAccounts}`);
    console.log(`  Software catalog & installs ......... ${c.softwareRecords}`);
    console.log(`  Knowledge Base articles ............. ${c.knowledgeArticles}`);
    console.log(`  Open tickets getting a rename note .. ${c.openTicketsNoted}`);
    console.log(`  Total field changes ................. ${c.totalFieldChanges}`);
    const samples = Object.entries(plan.hostRenames).slice(0, 4).map(([a, b]) => `${a} → ${b}`);
    if (samples.length) console.log(`  e.g. ${samples.join(", ")}`);
    console.log("\n  Kept as history (not rewritten): " + Object.entries(plan.historyKept).map(([k, v]) => `${k} ${v}`).join(", "));
    hr("Conflicts");
    console.log(plan.conflicts.length ? plan.conflicts.map((x) => `  ✗ ${x}`).join("\n") : "  None.");
    hr("Not migrated automatically");
    console.log(plan.notMigrated.length ? plan.notMigrated.slice(0, 30).map((x) => `  • ${x}`).join("\n") + (plan.notMigrated.length > 30 ? `\n  … and ${plan.notMigrated.length - 30} more` : "") : "  Nothing.");

    if (plan.noop) {
      console.log("\nNothing to migrate: the new values are the same as the current ones.");
      return 0;
    }
    if (plan.conflicts.length) {
      console.log("\nThe migration can't run until the conflicts above are resolved. Nothing was changed.");
      return 1;
    }
    if (dryRun) {
      console.log("\nDRY RUN: nothing was changed. Run `npm run org:migrate` without --dry-run to apply.");
      return 0;
    }

    hr("Confirm");
    console.log(`This renames the organization in ${dbPath}. A verified backup is taken first (${backupDir}).`);
    if (!(await prompt.confirm(`Type the new short name (${target.shortName}) to apply, anything else cancels:`, target.shortName))) {
      console.log("Cancelled. Nothing was changed.");
      return 1;
    }

    // Block concurrent writers: nothing else may have the database open.
    const holders = processesHolding(dbPath);
    if (holders.length) {
      throw new CliAbort(`The database is open in another process — stop the simulator first (Ctrl+C in its terminal, or kill the PID), then run this again. Nothing was changed.\n${holders.map((h) => `  PID ${h.pid} ${h.command}`).join("\n")}`);
    }

    hr("Backup");
    const manifest = await createVerifiedBackup(db, dbPath, backupDir, `before organization migration ${plan.from.shortName} → ${target.shortName}`, `before-org-migration-${target.shortName}`);
    console.log(`  ✓ ${manifest.file}`);
    console.log(`    integrity ok · counts match · sha256 ${manifest.sha256} · manifest ${manifest.file}.json`);

    hr("Applying (one transaction)");
    const ranBy = process.env.USER ? `${process.env.USER} (terminal)` : "terminal";
    try {
      const result = await applyMigration(db, target, { backupPath: manifest.file, backupSha256: manifest.sha256, ranBy });
      for (const v of result.verification) console.log(`  ✓ ${v}`);
      console.log(`  ✓ Committed (migration ${result.migrationId}).`);
    } catch (err) {
      if (err instanceof MigrationError) {
        console.log(`  ✗ ${err.message}`);
        console.log(`\nRolled back: the database is exactly as it was. Backup kept at ${manifest.file}.`);
        return 1;
      }
      throw err;
    }

    // Staged follow-up (idempotent; also runs on every server start): Knowledge Base
    // procedures and reference data regenerated under the new identity.
    hr("Follow-up");
    process.env.DATABASE_URL = `file:${dbPath}`;
    const stored = (await readOrganization(db))!;
    setOrgCache(stored);
    try {
      const { ensureReferenceData } = await import("@/server/scenarios/referenceData");
      const { ensureInfrastructure } = await import("@/server/services/infrastructureService");
      const { ensureKnowledgeBase } = await import("@/server/services/knowledgeSyncService");
      await ensureReferenceData();
      await ensureInfrastructure();
      const kb = await ensureKnowledgeBase();
      console.log(`  ✓ Reference data and infrastructure checked; Knowledge Base: ${kb.updated.length} article(s) refreshed, ${kb.keptEdited.length} edited article(s) kept as written.`);
    } catch (err) {
      console.log(`  ! Follow-up step failed (${err instanceof Error ? err.message : err}). It runs again automatically when the simulator starts; the migration itself is committed.`);
    }

    hr("Done");
    console.log(`${identityOf(stored).name} (${stored.shortName}) · ${stored.emailDomain} · ${stored.adDomain} · ${stored.hostnamePrefix}-…`);
    console.log(`
Next steps:
  • Start (or restart) the simulator: npm run dev   (or npm run build && npm run start)
    It reads the organization from the database at startup and on every page load, so
    branding, new employees (…@${stored.emailDomain}), new computers (${stored.hostnamePrefix}-LT…) and new
    tickets use the new identity. Nothing is cached in the browser; reload open tabs.
  • Everyone signs in with the same username and password as before.
  • To undo: npm run org:restore   (choose the backup above: ${dirname(manifest.file)})`);
    return 0;
  } finally {
    prompt.close();
    await db.$disconnect();
  }
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    if (err instanceof CliAbort) {
      console.error(`\n${err.message}`);
      process.exit(1);
    }
    console.error(err);
    process.exit(1);
  });
