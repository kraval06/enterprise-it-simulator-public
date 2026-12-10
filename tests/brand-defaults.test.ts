/**
 * The rebrand: the product is "Enterprise IT Simulator", new databases start as the fictional Northstar Technologies,
 * and databases created before the rebrand (old organization, old app and site names) keep working unchanged.
 *
 * The shared suite database carries the pre-rebrand fixture identity (scripts/run-tests.mjs), so the default is
 * checked on a copy whose organization row is removed, exactly as on a brand-new database.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PrismaClient } from "@prisma/client";
import { sqliteFileUrl } from "../scripts/lib/node-cli.mjs";
import { prisma } from "../src/lib/prisma";
import { DEFAULT_ORG, appTitle, headquarters, siteAliases } from "../src/lib/org";
import { PRODUCT_NAME, PRODUCT_TAGLINE } from "../src/lib/product";
import { ensureOrganization } from "../src/server/services/organizationService";
import { DISPATCH_APP, REVENUE_PORTAL, enterpriseApps, lobAppName, softwareCatalog, FILE_SHARES } from "../src/server/scenarios/referenceData";

const work = mkdtempSync(join(tmpdir(), "brand-test-"));
const clients: PrismaClient[] = [];

async function freshCopy(name: string) {
  const path = join(work, `${name}.db`);
  await prisma.$executeRawUnsafe(`VACUUM INTO '${path.replace(/'/g, "''")}'`);
  const db = new PrismaClient({ datasources: { db: { url: sqliteFileUrl(path) } } });
  clients.push(db);
  return db;
}

after(async () => {
  for (const c of clients) await c.$disconnect();
  rmSync(work, { recursive: true, force: true });
});

test("[brand] the product name and tagline are fixed and independent of the organization", () => {
  assert.equal(PRODUCT_NAME, "Enterprise IT Simulator");
  assert.match(PRODUCT_TAGLINE, /^An interactive enterprise IT training platform/);
  assert.equal(appTitle(), PRODUCT_NAME);
});

test("[brand] the default organization is the neutral fictional Northstar Technologies on reserved .test domains", () => {
  assert.equal(DEFAULT_ORG.name, "Northstar Technologies");
  assert.equal(DEFAULT_ORG.shortName, "Northstar");
  assert.equal(DEFAULT_ORG.emailDomain, "corp.northstar.test");
  assert.equal(DEFAULT_ORG.adDomain, "corp.northstar.test");
  assert.equal(DEFAULT_ORG.hostnamePrefix, "NST");
  assert.equal(headquarters(DEFAULT_ORG), "Northstar Headquarters - Downtown Campus");
  for (const v of Object.values(DEFAULT_ORG)) if (typeof v === "string") assert.doesNotMatch(v, /MRTA|Transit|Metro/i);
});

test("[brand] a database without an organization row gets Northstar (new databases), one with a row keeps it", async () => {
  const db = await freshCopy("new");
  await db.organizationSettings.deleteMany();
  const created = await ensureOrganization(db);
  assert.equal(created.name, "Northstar Technologies");
  assert.equal(created.emailDomain, "corp.northstar.test");
  // A database that already has an identity (here the suite's pre-rebrand fixture) is never relabelled.
  const existing = await ensureOrganization(prisma);
  assert.equal(existing.shortName, "MRTA");
});

test("[brand] default reference data carries no transit terms", () => {
  const text = JSON.stringify([softwareCatalog().map((a) => [a.name, a.description]), enterpriseApps().map((a) => a.name), FILE_SHARES.map((s) => s.description)]);
  assert.doesNotMatch(text.replace(/"formerNames":\[[^\]]*\]/g, ""), /\b(fare|transit|rail|timetables?)\b/i);
});

test("[brand] old site names still match: the HQ site aliases include its pre-rebrand wording", () => {
  assert.deepEqual(siteAliases("MRTA Headquarters - Downtown Campus"), ["MRTA Headquarters - Downtown Campus", "MRTA Headquarters - Downtown Transit Center"]);
  assert.deepEqual(siteAliases("North Yard Operations Facility"), ["North Yard Operations Facility"]);
});

test("[brand] an environment with the pre-rebrand app names keeps them: no duplicates, scenarios use the name it has", async () => {
  const db = await freshCopy("old-names");
  await db.enterpriseApp.update({ where: { name: DISPATCH_APP }, data: { name: "TransitOps Dispatch" } });
  await db.enterpriseApp.update({ where: { name: REVENUE_PORTAL }, data: { name: "Fare Revenue Portal" } });
  const billing = softwareCatalog().find((a) => a.name.endsWith(" Billing Client"))!;
  await db.softwareCatalogApp.update({ where: { name: billing.name }, data: { name: billing.formerNames![0] } });
  const before = { apps: await db.enterpriseApp.count(), catalog: await db.softwareCatalogApp.count() };

  const { ensureReferenceData } = await import("../src/server/scenarios/referenceData");
  await ensureReferenceData(db);

  assert.equal(await db.enterpriseApp.count(), before.apps, "no app recreated under its new name");
  assert.equal(await db.softwareCatalogApp.count(), before.catalog, "no catalog app recreated under its new name");
  assert.equal(await lobAppName(db, DISPATCH_APP), "TransitOps Dispatch");
  assert.equal(await lobAppName(prisma, DISPATCH_APP), "FieldOps Dispatch");
});
