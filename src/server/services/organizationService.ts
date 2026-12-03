import { prisma } from "@/lib/prisma";
import { DEFAULT_ORG, IDENTITY_FIELDS, setOrgCache, type OrgConfig, type OrgIdentity } from "@/lib/org";
import type { OrganizationSettings, Prisma, PrismaClient } from "@prisma/client";

type Db = PrismaClient | Prisma.TransactionClient;

export const ORG_ROW_ID = "org";

export function identityOf(o: OrgIdentity): OrgIdentity {
  return Object.fromEntries(IDENTITY_FIELDS.map((f) => [f, o[f]])) as unknown as OrgIdentity;
}

export function configFromRow(row: OrganizationSettings): OrgConfig {
  let former: OrgIdentity[] = [];
  try {
    former = (JSON.parse(row.formerJson) as OrgIdentity[]).map(identityOf);
  } catch {
    former = [];
  }
  return { ...identityOf(row), revision: row.revision, former };
}

/**
 * The stored organization, without writing anything (null when the row doesn't exist yet,
 * which means the identity is still the default). Used by the dry run and the preview.
 */
export async function readOrganization(db: Db = prisma): Promise<OrgConfig | null> {
  const row = await db.organizationSettings.findUnique({ where: { id: ORG_ROW_ID } });
  return row ? configFromRow(row) : null;
}

/** Create the row from the defaults if it's missing (idempotent; startup and seed). */
export async function ensureOrganization(db: Db = prisma): Promise<OrgConfig> {
  const existing = await readOrganization(db);
  if (existing) return existing;
  try {
    await db.organizationSettings.create({ data: { id: ORG_ROW_ID, ...identityOf(DEFAULT_ORG) } });
  } catch (err) {
    if ((err as { code?: string }).code !== "P2002") throw err; // created concurrently
  }
  return (await readOrganization(db))!;
}

/** Read the stored organization and make it the process-wide identity. */
export async function loadOrganization(db: Db = prisma): Promise<OrgConfig> {
  const config = (await readOrganization(db)) ?? DEFAULT_ORG;
  setOrgCache(config);
  return config;
}
