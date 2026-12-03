/**
 * Employee portal tickets are real Service Desk tickets: one table, the main queue, real
 * faults and validators (linked to an existing fault, or applied to the requester's own
 * resources), automatic resolution with factual notes and honest attribution, 60-second
 * closure, manual triage that requires a technician's notes, requester reopen, and
 * per-employee access control. Runs against the throwaway test database (npm test).
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { PrismaClient, type Employee, type Operator } from "@prisma/client";
import { primaryAdmin } from "../src/server/services/administratorAccount";
import { createPortalAccount, createPortalTicket, getOwnTicket, listOwnTickets, reopenPortalTicket } from "../src/server/services/portalService";
import { classifyReport } from "../src/server/services/portalTicketService";
import { generateScenarioTicket, busyResourceIds } from "../src/server/scenarios/engine";
import { runLifecycleSweep } from "../src/server/services/ticketLifecycleService";
import { assignTicket, changeStatus, validateResolution } from "../src/server/services/ticketService";
import { listTicketQueue } from "../src/server/services/ticketQueueService";
import { ensureSystemOperator } from "../src/server/services/systemOperator";
import { createRng } from "../src/lib/rng";
import { solveTicket } from "./helpers/solveTicket";

const prisma = new PrismaClient();
let admin: Operator;
let tech: Operator;
let system: Operator;
const made: string[] = [];
const later = (s: number) => () => new Date(Date.now() + s * 1000);

before(async () => {
  admin = await prisma.operator.findUniqueOrThrow({ where: { username: primaryAdmin().username } });
  tech = await prisma.operator.findUniqueOrThrow({ where: { username: "tech" } });
  system = await ensureSystemOperator();
});
after(async () => {
  await prisma.ticket.updateMany({ where: { id: { in: made } }, data: { archived: true, archivedAt: new Date(), archiveReason: "Test ticket (portal tickets suite)" } });
  await prisma.$disconnect();
});

/** A portal login for `e` (re-using one if it exists). */
async function portalLogin(e: Employee) {
  const existing = await prisma.operator.findFirst({ where: { employeeId: e.id, deletedAt: null } });
  if (existing) return existing;
  const { id } = await createPortalAccount(e.id, "Portal123!", admin);
  return prisma.operator.findUniqueOrThrow({ where: { id } });
}
/** An active employee with an online laptop and no open ticket (so a fault can be applied). */
async function freeEmployee(skip: string[] = []) {
  const busy = await busyResourceIds();
  const staffIds = (await prisma.operator.findMany({ where: { staffEmployeeId: { not: null } }, select: { staffEmployeeId: true } })).map((o) => o.staffEmployeeId!);
  const rows = await prisma.employee.findMany({
    where: { employmentStatus: "ACTIVE", deletedAt: null, adEnabled: true, portalAccount: null, id: { notIn: [...staffIds, ...skip] }, devices: { some: { retired: false, onlineStatus: "ONLINE", deviceType: "WINDOWS_LAPTOP" } } },
    include: { devices: { where: { retired: false } } },
    orderBy: { username: "asc" },
  });
  const e = rows.find((r) => !busy.has(r.id) && r.devices.every((d) => !busy.has(d.id)));
  assert.ok(e, "a free employee with a laptop");
  return e!;
}
async function submit(e: Employee, op: Operator, input: Record<string, unknown>) {
  const view = await createPortalTicket(op, e, { type: "INC", urgency: "Medium", ...input } as Parameters<typeof createPortalTicket>[2]);
  made.push(view.id);
  return prisma.ticket.findUniqueOrThrow({ where: { id: view.id } });
}

test("[portal] classification uses the scenario registry's symptom families", () => {
  assert.equal(classifyReport({ shortDescription: "My printer isn't working" })?.id, "printing");
  assert.equal(classifyReport({ shortDescription: "No internet since this morning" })?.id, "network");
  assert.equal(classifyReport({ category: "Printing", shortDescription: "Help", description: "It is broken" })?.id, "printing");
  assert.equal(classifyReport({ category: "Other", shortDescription: "The coffee machine is leaking" }), null);
});

test("[portal] a report about an existing fault links to it, enters the queue, and resolves + closes with it", async () => {
  const sessionId = (await prisma.simulationSession.findFirst({ where: { status: { in: ["ACTIVE", "PAUSED"] } } }))?.id ?? null;
  const original = await generateScenarioTicket({ actor: system, sessionId, scenarioIds: ["print_spooler_stopped"], rng: createRng(4242) });
  assert.ok(original, "a spooler fault exists");
  made.push(original!.id);
  const e = await prisma.employee.findUniqueOrThrow({ where: { id: original!.requestingEmployeeId } });
  const op = await portalLogin(e);

  const t = await submit(e, op, { category: "Printing", shortDescription: "My printer isn't working", description: "Nothing comes out when I print.", deviceId: original!.affectedDeviceId });
  assert.equal(t.intakeMatch, "EXISTING_FAULT");
  assert.equal(t.linkedTicketId, original!.id);
  assert.equal(t.resolutionCheck, original!.resolutionCheck, "same validator, no second fault");
  assert.equal(t.requestingEmployeeId, e.id);
  assert.equal(t.affectedDeviceId, original!.affectedDeviceId);
  assert.equal(t.source, "PORTAL");
  assert.equal(t.assignedTechnicianId, null);
  assert.equal((await validateResolution(t.resolutionCheck)).ok, false, "the fault is real");
  // Main queue (Unassigned) and the employee's own list show the same record.
  const queue = await listTicketQueue({ assignedTechnicianId: "unassigned", session: "all" });
  assert.ok(queue.some((q) => q.id === t.id), "in the Unassigned queue");
  assert.ok((await listOwnTickets(e.id)).some((x) => x.id === t.id && x.tracking === "AUTOMATIC"));

  // Assigned to the technician, fixed by the administrator (another technician).
  await assignTicket(t.id, tech.id, admin);
  await solveTicket(original!, admin);
  await runLifecycleSweep();
  for (const id of [t.id, original!.id]) {
    const r = await prisma.ticket.findUniqueOrThrow({ where: { id } });
    assert.equal(r.status, "RESOLVED", `${r.number} resolved`);
    assert.equal(r.resolvedByType, "SYSTEM");
    assert.equal(r.resolvedByOperatorId, null, "no human invented for the automatic transition");
    assert.equal(r.correctiveActionByName, admin.displayName, "the person who really fixed it");
    assert.match(r.resolutionNotes!, /Cause: .+\nAction taken: .*device service change|Action taken: .*Spooler/i);
    assert.match(r.resolutionNotes!, /Verification: automated validation passed/);
  }
  assert.equal((await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } })).assignedTechnicianId, tech.id, "assignment kept");
  const seen = await getOwnTicket(e.id, t.id);
  assert.equal(seen.status, "RESOLVED");
  assert.ok(seen.resolutionNotes);
  assert.match(seen.resolvedBy!, /automatically/);
  assert.equal(seen.fixedBy, admin.displayName);

  await runLifecycleSweep(later(61));
  assert.equal((await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } })).status, "CLOSED");
  assert.equal((await getOwnTicket(e.id, t.id)).status, "CLOSED");
});

test("[portal] a supported report with no fault yet gets a real fault on the reporter's own computer, then resolves when fixed", async () => {
  const e = await freeEmployee();
  const op = await portalLogin(e);
  const laptop = (await prisma.device.findFirstOrThrow({ where: { assignedEmployeeId: e.id, retired: false, deviceType: "WINDOWS_LAPTOP" } })).id;
  const others = await prisma.device.findMany({ where: { assignedEmployeeId: { not: e.id } }, select: { id: true, onlineStatus: true, ethernetEnabled: true, dnsServers: true } });

  const t = await submit(e, op, { category: "Network", shortDescription: "No internet on my laptop", description: "My laptop says it has no network connection.", deviceId: laptop });
  assert.equal(t.intakeMatch, "SIMULATED_FAULT");
  assert.ok(t.resolutionCheck && t.scenarioId);
  assert.equal(t.affectedDeviceId, laptop, "the computer the employee reported");
  assert.equal((await validateResolution(t.resolutionCheck)).ok, false, "a real, failing fault");
  const data = Object.values(JSON.parse(t.scenarioDataJson!) as Record<string, string>);
  const foreign = await prisma.device.count({ where: { id: { in: data }, assignedEmployeeId: { not: e.id } } });
  assert.equal(foreign, 0, "no one else's computer was touched");
  const after = await prisma.device.findMany({ where: { id: { in: others.map((o) => o.id) } }, select: { id: true, onlineStatus: true, ethernetEnabled: true, dnsServers: true } });
  assert.deepEqual(after, others, "other computers unchanged");

  await solveTicket(t, tech);
  await runLifecycleSweep();
  const r = await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } });
  assert.equal(r.status, "RESOLVED");
  assert.equal(r.correctiveActionByName, tech.displayName);
  assert.ok(r.resolutionNotes);
});

test("[portal] unsupported free text stays open for manual triage and needs a technician's notes", async () => {
  const e = await freeEmployee();
  const op = await portalLogin(e);
  const t = await submit(e, op, { category: "Other", shortDescription: "The coffee machine on floor 3 leaks", description: "Water all over the counter near the kitchen." });
  assert.equal(t.intakeMatch, "MANUAL_TRIAGE");
  assert.equal(t.resolutionCheck, null);
  await runLifecycleSweep();
  assert.equal((await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } })).status, "NEW", "never auto-resolved because it was submitted");
  assert.equal((await getOwnTicket(e.id, t.id)).tracking.mode, "MANUAL");
  await assert.rejects(changeStatus(t.id, "RESOLVED", tech), /resolution notes are required/);
  await assert.rejects(changeStatus(t.id, "CLOSED", tech), /resolution notes are required/);
  await assert.rejects(changeStatus(t.id, "RESOLVED", tech, { causeUnknown: true, action: "short", verification: "ok" }), /action performed/);
  await changeStatus(t.id, "RESOLVED", tech, { causeUnknown: true, action: "Reported the leak to Facilities, who replaced the hose", verification: "Requester confirmed the counter is dry" });
  const r = await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } });
  assert.equal(r.status, "RESOLVED");
  assert.equal(r.resolvedByType, "TECHNICIAN");
  assert.equal(r.resolvedByName, tech.displayName);
  assert.equal(r.resolutionNotesBy, tech.displayName);
  assert.match(r.resolutionNotes!, /^Cause: Unknown/);
  await runLifecycleSweep(later(61));
  assert.equal((await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } })).status, "CLOSED", "manual tickets close after 60 seconds too");
});

test("[portal] an employee who says the topic doesn't fit gets manual triage", async () => {
  const e = await freeEmployee();
  const op = await portalLogin(e);
  const t = await submit(e, op, { category: "Printing", shortDescription: "Printer question", description: "Where is the colour printer on floor 2?", confirmTopic: false });
  assert.equal(t.intakeMatch, "MANUAL_TRIAGE");
  assert.equal(t.resolutionCheck, null);
});

test("[portal] reopening: requester can reopen a Resolved ticket; a passing check no longer auto-resolves it; Closed can't reopen", async () => {
  const e = await freeEmployee();
  const op = await portalLogin(e);
  const laptop = (await prisma.device.findFirstOrThrow({ where: { assignedEmployeeId: e.id, retired: false, deviceType: "WINDOWS_LAPTOP" } })).id;
  const t = await submit(e, op, { category: "Network", shortDescription: "Internet keeps dropping", description: "My laptop can't reach any websites.", deviceId: laptop });
  assert.ok(t.resolutionCheck, "validated ticket");
  await solveTicket(t, tech);
  await runLifecycleSweep();
  const reopened = await reopenPortalTicket(op, e, t.id, "Still can't open the intranet");
  assert.equal(reopened.status, "REOPENED");
  const r = await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } });
  assert.equal(r.autoResolveSuspended, true);
  assert.equal(r.resolutionNotes, null, "old notes withdrawn (kept in the activity log)");
  assert.ok(await prisma.ticketActivity.findFirst({ where: { ticketId: t.id, action: "RESOLUTION_WITHDRAWN" } }));
  await runLifecycleSweep();
  assert.equal((await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } })).status, "REOPENED", "not bounced back to Resolved");
  await changeStatus(t.id, "RESOLVED", tech, { cause: "Browser proxy cache", action: "Cleared the browser cache and re-tested the intranet", verification: "Intranet loads for the requester" });
  await runLifecycleSweep(later(61));
  assert.equal((await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } })).status, "CLOSED");
  await assert.rejects(reopenPortalTicket(op, e, t.id, "again broken"), /closed/);
});

test("[portal] a fault that recurs in the closure window reopens the ticket and clears its resolution", async () => {
  const e = await freeEmployee();
  const op = await portalLogin(e);
  const laptop = (await prisma.device.findFirstOrThrow({ where: { assignedEmployeeId: e.id, retired: false, deviceType: "WINDOWS_LAPTOP" } }));
  const t = await submit(e, op, { category: "Network", shortDescription: "Network is down", description: "No network connection at all on my laptop.", deviceId: laptop.id });
  await solveTicket(t, tech);
  await runLifecycleSweep();
  assert.equal((await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } })).status, "RESOLVED");
  // Break it again: the same fault the scenario applied.
  const snapshot = await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } });
  const kind = snapshot.resolutionCheck!.split(":")[0];
  if (kind === "device_online") await prisma.device.update({ where: { id: laptop.id }, data: { ethernetEnabled: false, wifiEnabled: false, onlineStatus: "OFFLINE" } });
  else if (kind === "dns_correct") await prisma.device.update({ where: { id: laptop.id }, data: { dnsServers: "8.8.8.8,1.1.1.1" } });
  else return; // another network scenario was chosen; recurrence is covered by the lifecycle suite
  await runLifecycleSweep();
  const r = await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } });
  assert.equal(r.status, "REOPENED");
  assert.equal(r.resolutionNotes, null);
  assert.equal(r.autoCloseAt, null);
});

test("[portal] employees can't see or reopen each other's tickets", async () => {
  const a = await freeEmployee();
  const opA = await portalLogin(a);
  const b = await freeEmployee([a.id]);
  const opB = await portalLogin(b);
  const t = await submit(a, opA, { category: "Other", shortDescription: "Need a new chair", description: "My chair is broken and unsafe." });
  await assert.rejects(getOwnTicket(b.id, t.id), /not found/i);
  await assert.rejects(reopenPortalTicket(opB, b, t.id, "not mine but trying"), /not found/i);
  assert.ok(!(await listOwnTickets(b.id)).some((x) => x.id === t.id));
});
