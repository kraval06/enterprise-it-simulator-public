/**
 * Who fixed it (Ticket.correctiveActionByName) comes from the audit log: the newest successful,
 * state-changing action on the ticket's resources. Looking at a computer (Remote Desktop
 * connects, diagnostics, hints) changes nothing, so any number of those after the fix must not
 * hide the person who actually fixed it.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { PrismaClient, type Operator } from "@prisma/client";
import { generateScenarioTicket } from "../src/server/scenarios/engine";
import { setDnsServers } from "../src/server/services/deviceService";
import { CORPORATE_DNS } from "../src/server/services/resolutionValidator";
import { runLifecycleSweep } from "../src/server/services/ticketLifecycleService";
import { correctiveActionsFor } from "../src/server/services/ticketResolutionService";
import { ensureSystemOperator } from "../src/lib/ticketGeneratorScheduler";
import { logAudit } from "../src/lib/audit";
import { createRng } from "../src/lib/rng";
import { primaryAdmin } from "../src/server/services/administratorAccount";

const prisma = new PrismaClient();
let admin: Operator;
let tech: Operator;

before(async () => {
  admin = await prisma.operator.findUniqueOrThrow({ where: { username: primaryAdmin().username } });
  tech = await prisma.operator.findUniqueOrThrow({ where: { username: "tech" } });
});
after(() => prisma.$disconnect());

test("the fixer is still found after many look-only actions on the same computer", async () => {
  const t = await generateScenarioTicket({ actor: await ensureSystemOperator(), sessionId: null, scenarioIds: ["dns_misconfigured"], rng: createRng(4300) });
  assert.ok(t, "fault applied");
  const deviceId = t!.affectedDeviceId!;
  await setDnsServers(deviceId, CORPORATE_DNS, tech);
  // Someone else then looks at the computer many times: nothing changes.
  for (let i = 0; i < 30; i++) await logAudit({ actor: admin, action: i % 2 ? "REMOTE_SESSION_DISCONNECT" : "REMOTE_SESSION_CONNECT", targetType: "Device", targetId: deviceId });

  const actions = await correctiveActionsFor(t!, t!.createdAt, new Date());
  assert.equal(actions[0]?.actorName, tech.displayName, "the technician's DNS change is the newest corrective action");

  await runLifecycleSweep();
  const r = await prisma.ticket.findUniqueOrThrow({ where: { id: t!.id } });
  assert.equal(r.status, "RESOLVED");
  assert.equal(r.correctiveActionByName, tech.displayName, "credited to the technician who fixed it");
  assert.match(r.resolutionNotes!, /Action taken: .*Tech/);
});
