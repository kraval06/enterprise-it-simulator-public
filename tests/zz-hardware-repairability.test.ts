/**
 * Hardware replacement faults only on computers a compatible part exists for. A computer can
 * legitimately have no asset record (Admin Control Panel > Enroll Device creates none), and a
 * model-specific part can't fit a computer of unknown model: such a computer must never get an
 * unrepairable replacement ticket, and its work orders report "no part fits" instead of failing.
 * Named zz- to run after the suites that expect the seeded open tickets: it starts sessions.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { PrismaClient, type Operator } from "@prisma/client";
import { generateScenarioTicket } from "../src/server/scenarios/engine";
import { startSession } from "../src/server/services/simulationService";
import { createDevice } from "../src/server/services/deviceService";
import { createWorkOrder, partsForWorkOrder } from "../src/server/services/hardwareService";
import { ensureSystemOperator } from "../src/lib/ticketGeneratorScheduler";
import { createRng } from "../src/lib/rng";
import { primaryAdmin } from "../src/server/services/administratorAccount";
import { repairableModels } from "../src/lib/hardwareProfiles";

const prisma = new PrismaClient();
let admin: Operator;
let noAsset: { id: string };

before(async () => {
  admin = await prisma.operator.findUniqueOrThrow({ where: { username: primaryAdmin().username } });
  await startSession(admin, { difficulty: "MEDIUM", seed: 4200, initialTickets: 0 });
  const owner = await prisma.employee.findFirstOrThrow({ where: { employmentStatus: "ACTIVE", adEnabled: true, deletedAt: null, devices: { none: {} } }, orderBy: { id: "asc" } });
  noAsset = await createDevice({ hostname: "HW-NOASSET01", deviceType: "WINDOWS_LAPTOP", assignedEmployeeId: owner.id }, admin);
  await prisma.device.update({ where: { id: noAsset.id }, data: { onlineStatus: "ONLINE" } });
  assert.equal(await prisma.asset.count({ where: { deviceId: noAsset.id } }), 0, "enrolled without an asset record");
});

after(async () => {
  // The test computer leaves service; a new session resets what the tests changed.
  await prisma.device.update({ where: { id: noAsset.id }, data: { retired: true, onlineStatus: "OFFLINE" } });
  await startSession(admin, { difficulty: "MEDIUM", seed: 4201, initialTickets: 0 });
  await prisma.$disconnect();
});

test("a replacement fault is never applied to a computer no part can fit (no asset record)", async () => {
  // Only the asset-less laptop is a candidate; exactly the laptops taken offline here come back.
  const others = (await prisma.device.findMany({ where: { id: { not: noAsset.id }, deviceType: "WINDOWS_LAPTOP", retired: false, onlineStatus: "ONLINE" }, select: { id: true } })).map((d) => d.id);
  assert.ok(others.length > 0);
  await prisma.device.updateMany({ where: { id: { in: others } }, data: { onlineStatus: "OFFLINE" } });
  try {
    const system = await ensureSystemOperator();
    for (const id of ["hw_battery_worn", "hw_keyboard", "hw_display"]) {
      const t = await generateScenarioTicket({ actor: system, sessionId: null, scenarioIds: [id], rng: createRng(7) });
      assert.equal(t, null, `${id}: no ticket rather than one that can't be repaired`);
    }
  } finally {
    await prisma.device.updateMany({ where: { id: { in: others } }, data: { onlineStatus: "ONLINE" } });
  }
});

test("a battery fault still lands on catalogued laptops, and its work order has a part that fits", async () => {
  const system = await ensureSystemOperator();
  const t = await generateScenarioTicket({ actor: system, sessionId: null, scenarioIds: ["hw_battery_worn"], rng: createRng(8) });
  assert.ok(t, "a repairable laptop was found");
  const asset = await prisma.asset.findFirstOrThrow({ where: { deviceId: t!.affectedDeviceId! } });
  assert.ok(repairableModels("BATTERY").includes(asset.model!), `${asset.model} has a battery part`);
  const wo = await createWorkOrder({ deviceId: t!.affectedDeviceId!, ticketId: t!.id, componentKind: "BATTERY", faultDescription: "Battery worn" }, admin);
  assert.ok((await partsForWorkOrder(wo.id)).some((p) => p.fits), "a compatible part exists");
});

test("a work order on a computer with no asset record lists parts as not fitting instead of failing", async () => {
  const wo = await createWorkOrder({ deviceId: noAsset.id, componentKind: "BATTERY", faultDescription: "Battery worn" }, admin);
  const parts = await partsForWorkOrder(wo.id);
  assert.ok(parts.length > 0);
  assert.ok(parts.every((p) => !p.fits && p.fitReason), "every battery part says why it doesn't fit");
});
