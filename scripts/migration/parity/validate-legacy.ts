/**
 * Legacy half of the validator parity: runs validateResolution over a JSON array of checks
 * against DATABASE_URL (always a throwaway copy) and writes the results.
 *   DATABASE_URL=file:/tmp/copy.db npx tsx scripts/migration/parity/validate-legacy.ts checks.json out.json
 */
import { readFileSync, writeFileSync } from "node:fs";
import { loadOrganization } from "../../../src/server/services/organizationService";
import { validateResolution } from "../../../src/server/services/resolutionValidator";
import { prisma } from "../../../src/lib/prisma";

async function main() {
  const [checksFile, outFile] = process.argv.slice(2);
  await loadOrganization();
  const checks = JSON.parse(readFileSync(checksFile, "utf8")) as string[];
  const out: unknown[] = [];
  for (const check of checks) {
    try {
      out.push(await validateResolution(check));
    } catch {
      out.push({ threw: true });
    }
  }
  writeFileSync(outFile, JSON.stringify(out));
  await prisma.$disconnect();
}
main();
