/**
 * Legacy side of customization-parity.mjs, on the run's private copy only (DATABASE_URL is always a throwaway file).
 *
 *   DATABASE_URL=file:/tmp/copy.db npx tsx scripts/migration/parity/customization-legacy.ts '<targets json>' <apply index>
 *
 * Prints one JSON line: { plans: [planMigration(target) for each target], applied: applyMigration(targets[i]) }.
 */
import { PrismaClient } from "@prisma/client";
import { applyMigration, planMigration } from "../../../src/server/services/organizationMigrationService";

async function main() {
  const targets = JSON.parse(process.argv[2]);
  const applyIndex = Number(process.argv[3]);
  const db = new PrismaClient();
  try {
    const plans = [];
    for (const t of targets) plans.push(await planMigration(db, t));
    const applied = await applyMigration(db, targets[applyIndex], { backupPath: "parity", backupSha256: "parity", ranBy: "parity" });
    console.log(JSON.stringify({ plans, applied }));
  } finally {
    await db.$disconnect();
  }
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
