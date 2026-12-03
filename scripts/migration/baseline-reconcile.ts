/**
 * Brings a freshly seeded legacy database to the state the legacy server reaches on its
 * first boot (src/instrumentation.ts), without starting the background scheduler. Used only
 * by build-baseline.mjs, against a throwaway database (DATABASE_URL must not be dev.db).
 */
import { ensureOrganization } from "@/server/services/organizationService";
import { ensurePrimaryAdministrator, readAdminPasswordFromEnv } from "@/server/services/administratorAccount";
import { ensureReferenceData } from "@/server/scenarios/referenceData";
import { ensureDomainPasswordPolicy } from "@/server/services/accountPolicyService";
import { ensureKnowledgeBase } from "@/server/services/knowledgeSyncService";
import { ensureStaffIdentities } from "@/server/services/staffProvisioningService";
import { ensureLicenseCapacity } from "@/server/services/licenseInventory";
import { ensureInfrastructure } from "@/server/services/infrastructureService";
import { ensureMonitoring } from "@/server/services/monitoringService";
import { auditRequesterConflicts } from "@/server/services/simulationService";
import { auditTicketIntegrity } from "@/server/services/ticketIntegrityService";
import { prisma } from "@/lib/prisma";

if (/dev\.db/.test(process.env.DATABASE_URL ?? "")) throw new Error("Refusing to run against dev.db");

(async () => {
  await ensureOrganization();
  await ensurePrimaryAdministrator({ password: readAdminPasswordFromEnv() });
  await ensureReferenceData();
  await ensureDomainPasswordPolicy();
  await ensureKnowledgeBase();
  await ensureStaffIdentities();
  await ensureLicenseCapacity();
  await ensureInfrastructure();
  await ensureMonitoring();
  await auditRequesterConflicts();
  await auditTicketIntegrity();
  await prisma.$disconnect();
  console.log("[baseline] reconciled");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
