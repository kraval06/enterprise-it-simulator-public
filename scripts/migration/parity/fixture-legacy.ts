/**
 * Parity fixture: state that no HTTP route can create, made with the legacy code itself on the run's private
 * copy of the baseline (DATABASE_URL, always a throwaway file) BEFORE either side starts. Spring then imports
 * that same file, so both sides begin identical.
 *
 *   DATABASE_URL=file:/tmp/copy.db npx tsx scripts/migration/parity/fixture-legacy.ts
 *
 * - one open major incident (WSUS outage, no blocker so the fix is "start the service", two reporters), started
 *   deterministically: fixed template, seed and clock.
 */
import { loadOrganization } from "../../../src/server/services/organizationService";
import { startMajorIncident } from "../../../src/server/services/majorIncidentService";
import { prisma } from "../../../src/lib/prisma";

async function main() {
  await loadOrganization();
  const actor = await prisma.operator.findFirstOrThrow({ where: { username: "system.monitor" } });
  const incident = await startMajorIncident({
    sessionId: null, actor, templateId: "mi_wsus_outage", seed: 4242, difficulty: "MEDIUM", ticketCount: 2, blocker: false, independentChance: 0,
    now: new Date("2026-01-15T09:00:00.000Z"),
  });
  if (!incident) throw new Error("fixture: the major incident could not be started");
  console.log(`fixture: ${incident.number} started`);
  if (process.argv[2] === "mistakes") {
    const admin = await prisma.operator.findFirstOrThrow({ where: { username: "admin" } });
    const session = await prisma.simulationSession.create({
      data: {
        code: "SIM-PARITY-MISTAKES", status: "ACTIVE", difficulty: "MEDIUM", seed: 4242, startedById: admin.id, startedByName: admin.displayName,
        technicianEmployeeId: admin.staffEmployeeId, nextArrivalAt: new Date("2099-01-01T00:00:00.000Z"),
      },
    });
    await prisma.ticketGeneratorState.updateMany({ data: { enabled: false } });
    const attached = await prisma.ticket.updateMany({ where: { archived: false, sessionId: null }, data: { sessionId: session.id } });
    console.log(`fixture: session ${session.code} with ${attached.count} tickets`);
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
