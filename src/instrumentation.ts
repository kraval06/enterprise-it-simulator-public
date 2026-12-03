/**
 * Next.js server-start hook (stable since Next 15, no config flag needed). Runs once
 * per server process — the one place in this app where we start a long-lived
 * background task (the ticket generator's self-rescheduling timer) rather than reacting
 * to a request. See src/lib/ticketGeneratorScheduler.ts.
 *
 * It also brings an existing database up to date (reference data + the ticket integrity
 * audit, see src/server/services/ticketIntegrityService.ts), and makes sure the configured primary administrator
 * account exists (see src/server/services/administratorAccount.ts) without ever creating a second administrator in a
 * database that already has one.
 */
export async function register() {
  // Spring Boot backend (the default, src/lib/backend.ts): Spring owns the data and runs the background jobs. Nothing
  // here may touch the legacy SQLite database (DATABASE_URL), so none of the startup work or the scheduler runs. Only
  // MRTA_BACKEND=legacy starts them.
  if ((process.env.MRTA_BACKEND ?? "").trim().toLowerCase() !== "legacy") {
    console.log("[startup] Spring backend mode: legacy startup tasks and the ticket scheduler are off.");
    return;
  }
  if (process.env.NEXT_RUNTIME === "nodejs") {
    // The organization's identity first: everything below builds names from it.
    const { ensureOrganization, loadOrganization } = await import("@/server/services/organizationService");
    await ensureOrganization();
    const org = await loadOrganization();
    console.log(`[startup] Organization: ${org.name} (${org.shortName}), ${org.adDomain}, computers ${org.hostnamePrefix}-…`);

    const { ensurePrimaryAdministrator, readAdminPasswordFromEnv, primaryAdmin, LEGACY_ADMIN_USERNAME, ADMIN_PASSWORD_ENV } = await import(
      "@/server/services/administratorAccount"
    );
    try {
      const result = await ensurePrimaryAdministrator({ password: readAdminPasswordFromEnv() });
      if (result === "kept-existing") {
        console.log(
          `[startup] No administrator named "${primaryAdmin().username}"; the existing administrator account is kept. ` +
            `Set MRTA_ADMIN_USERNAME (and MRTA_ADMIN_FIRST_NAME / MRTA_ADMIN_LAST_NAME) in .env to its username, or run npm run db:migrate-admin to add "${primaryAdmin().username}".`
        );
      } else if (result !== "unchanged") console.log(`[startup] Primary administrator account: ${result}.`);
    } catch (err) {
      console.warn(
        `[startup] Could not migrate the legacy "${LEGACY_ADMIN_USERNAME}" administrator — set ${ADMIN_PASSWORD_ENV} in .env and run npm run db:migrate-admin.`,
        err instanceof Error ? err.message : err
      );
    }

    // Reference data the scenario engine needs (software catalog, file shares), then
    // repair or archive any ticket that can't satisfy the scenario rules.
    try {
      const { ensureReferenceData } = await import("@/server/scenarios/referenceData");
      await ensureReferenceData();
      const { ensureDomainPasswordPolicy } = await import("@/server/services/accountPolicyService");
      if (await ensureDomainPasswordPolicy()) console.log("[startup] Default Domain Password Policy GPO updated to the simulator's password policy.");
      const { ensureKnowledgeBase } = await import("@/server/services/knowledgeSyncService");
      const kb = await ensureKnowledgeBase();
      if (kb.created.length || kb.updated.length) console.log(`[startup] Knowledge Base: ${kb.created.length} article(s) added, ${kb.updated.length} updated.`);
      // Every staff login is a real employee (AD, Entra, license, computer); then license
      // capacity follows the headcount and negative availability is repaired.
      const { ensureStaffIdentities } = await import("@/server/services/staffProvisioningService");
      for (const r of await ensureStaffIdentities()) console.log(`[startup] Staff identity ${r.username}: ${r.error ? `not completed — ${r.error}` : r.steps.join("; ")}`);
      const { ensureLicenseCapacity, describeCapacityChanges } = await import("@/server/services/licenseInventory");
      const capacity = await ensureLicenseCapacity();
      if (capacity.length) {
        console.log(`[startup] License inventory: ${describeCapacityChanges(capacity)}`);
        const { prisma } = await import("@/lib/prisma");
        const system = await prisma.operator.findFirst({ where: { isSystem: true } });
        if (system) await prisma.auditEvent.create({ data: { actorId: system.id, actorName: system.displayName, action: "LICENSE_CAPACITY_ADJUST", targetType: "License", targetId: "*", details: describeCapacityChanges(capacity) } });
      }
      const { ensureInfrastructure } = await import("@/server/services/infrastructureService");
      await ensureInfrastructure();
      const { ensureMonitoring } = await import("@/server/services/monitoringService");
      const monitored = await ensureMonitoring();
      if (monitored) console.log(`[startup] Network Monitoring: discovered ${monitored} device(s).`);
      const { auditRequesterConflicts } = await import("@/server/services/simulationService");
      const conflicts = await auditRequesterConflicts();
      if (conflicts) console.log(`[startup] Requester audit: removed ${conflicts} active ticket(s) raised by a technician from the queue.`);
      const { auditTicketIntegrity } = await import("@/server/services/ticketIntegrityService");
      const report = await auditTicketIntegrity();
      if (report.migrated.length || report.archived.length) {
        console.log(`[startup] Ticket integrity: ${report.migrated.length} migrated to scenario definitions, ${report.archived.length} archived as invalid.`);
      }
    } catch (err) {
      console.warn("[startup] Ticket integrity audit failed:", err instanceof Error ? err.message : err);
    }

    const { startTicketGeneratorScheduler } = await import("@/lib/ticketGeneratorScheduler");
    await startTicketGeneratorScheduler();
  }
}
