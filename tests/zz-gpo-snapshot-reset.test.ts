/**
 * Session reset vs. Group Policy drive maps "as last applied" (Employee.gpoDrivesJson).
 * A fault repaired by a new session must not live on in a snapshot recorded while it was in
 * place; snapshots that already match policy are left alone. Mirrors the Spring test
 * GpoSnapshotResetIT.
 * Named zz- to run after the suites that expect the seeded open tickets: it starts sessions.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { PrismaClient, type Operator } from "@prisma/client";
import { generateScenarioTicket } from "../src/server/scenarios/engine";
import { startSession } from "../src/server/services/simulationService";
import { applyUserPolicy, appliedGpoDrives } from "../src/server/services/driveMapService";
import { refreshGpoDriveSnapshots } from "../src/server/services/shareRepairService";
import { ensureSystemOperator } from "../src/lib/ticketGeneratorScheduler";
import { createRng } from "../src/lib/rng";
import { primaryAdmin } from "../src/server/services/administratorAccount";

const prisma = new PrismaClient();
let admin: Operator;
const FINANCE_GPO = "Map Network Drives - Finance";
const hasF = (drives: { letter: string; path: string }[]) => drives.some((d) => d.letter === "F:" && /\\Finance$/i.test(d.path));

before(async () => {
  admin = await prisma.operator.findUniqueOrThrow({ where: { username: primaryAdmin().username } });
  // Start from a reset environment, whatever earlier suites left open.
  await startSession(admin, { difficulty: "MEDIUM", seed: 4100, initialTickets: 0 });
});
after(() => prisma.$disconnect());

/** Finance and non-Finance people, chosen by id so the picks don't depend on other suites. */
async function people() {
  const ou = await prisma.organizationalUnit.findFirstOrThrow({ where: { name: "Finance" } });
  const finance = await prisma.employee.findMany({ where: { organizationalUnitId: ou.id, deletedAt: null, employmentStatus: "ACTIVE" }, orderBy: { id: "asc" }, take: 2 });
  const other = await prisma.employee.findFirstOrThrow({ where: { organizationalUnitId: { not: ou.id }, deletedAt: null }, orderBy: { id: "asc" } });
  assert.equal(finance.length, 2, "two Finance employees");
  return { ou, finance, other };
}

test("session reset: a drive map applied while the Finance GPO was unlinked comes back; matching snapshots keep their applied time", async () => {
  const { ou, finance, other } = await people();
  const [signedIn, neverRefreshed] = finance;
  const past = new Date(Date.now() - 3_600_000);
  for (const e of [signedIn, other]) await applyUserPolicy(e.id, prisma, past);
  await prisma.employee.update({ where: { id: neverRefreshed.id }, data: { gpoDrivesJson: null, gpoAppliedAt: null } });
  assert.ok(hasF(await appliedGpoDrives(signedIn.id)), "baseline: F: applied");

  // The real fault: the GPO is unlinked from the Finance OU, and one Finance user signs in again.
  const system = await ensureSystemOperator();
  const t = await generateScenarioTicket({ actor: system, sessionId: null, scenarioIds: ["mapped_drive_gpo_unlinked"], rng: createRng(5) });
  assert.ok(t, "fault applied");
  const gpo = await prisma.groupPolicyObject.findUniqueOrThrow({ where: { name: FINANCE_GPO } });
  assert.equal(await prisma.gPOLink.count({ where: { gpoId: gpo.id, ouId: ou.id } }), 0);
  await applyUserPolicy(signedIn.id);
  assert.ok(!hasF(await appliedGpoDrives(signedIn.id)), "the sign-in during the fault lost F:");

  await startSession(admin, { difficulty: "MEDIUM", seed: 4101, initialTickets: 0 });
  assert.equal(await prisma.gPOLink.count({ where: { gpoId: gpo.id, ouId: ou.id } }), 1, "link repaired");
  assert.ok(hasF(await appliedGpoDrives(signedIn.id)), "F: is back without another sign-in");
  const o = await prisma.employee.findUniqueOrThrow({ where: { id: other.id } });
  assert.equal(o.gpoAppliedAt?.getTime(), past.getTime(), "a snapshot that already matched policy is left alone");
  const n = await prisma.employee.findUniqueOrThrow({ where: { id: neverRefreshed.id } });
  assert.equal(n.gpoDrivesJson, null, "someone who never had policy applied still gets it on first read");
});

test("session reset: a refresh is a no-op when every snapshot already matches policy", async () => {
  const { finance } = await people();
  await applyUserPolicy(finance[0].id);
  assert.equal(await prisma.$transaction((tx) => refreshGpoDriveSnapshots(tx, new Date())), 0);
});
