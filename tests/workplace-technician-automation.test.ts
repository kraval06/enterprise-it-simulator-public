/**
 * Live Technician Activity + Automated Support. Runs on the throwaway test database
 * (npm test). Steps are driven by calling runAutomation() (the scheduler does it every
 * second in the app) with MRTA_AUTOMATION_STEP_MS=0, so nothing here waits on timers.
 * Every fix is checked against real state and the existing validator.
 */
process.env.MRTA_AUTOMATION_STEP_MS = "0";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { PrismaClient, type Employee, type Operator, type Ticket } from "@prisma/client";
import { primaryAdmin } from "../src/server/services/administratorAccount";
import { createPortalAccount, createPortalTicket, ownTicketTimeline } from "../src/server/services/portalService";
import { generateScenarioTicket, busyResourceIds } from "../src/server/scenarios/engine";
import { runLifecycleSweep } from "../src/server/services/ticketLifecycleService";
import { assignTicket, validateResolution } from "../src/server/services/ticketService";
import { splitCheck } from "../src/server/services/resolutionValidator";
import { listTicketQueue } from "../src/server/services/ticketQueueService";
import { ensureAutomationOperator, ensureSystemOperator } from "../src/server/services/systemOperator";
import { queueAutomation, runAutomation, takeOverAutomation, MAX_STEP_ATTEMPTS } from "../src/server/services/automationService";
import { projectTicketEvents, stageFor, ticketTimeline } from "../src/server/services/ticketEventService";
import { setServiceStartType, setServiceStatus } from "../src/server/services/deviceService";
import { createRng } from "../src/lib/rng";
import { solveTicket } from "./helpers/solveTicket";

const prisma = new PrismaClient();
let admin: Operator;
let tech: Operator;
let system: Operator;
let automation: Operator;
const made: string[] = [];
const later = (s: number) => () => new Date(Date.now() + s * 1000);

before(async () => {
  admin = await prisma.operator.findUniqueOrThrow({ where: { username: primaryAdmin().username } });
  tech = await prisma.operator.findUniqueOrThrow({ where: { username: "tech" } });
  system = await ensureSystemOperator();
  automation = await ensureAutomationOperator();
});
after(async () => {
  // Put shared state back: any fault this suite left in place is repaired with the real
  // fix before its ticket is archived (some scenarios change org-wide state, e.g. GPO links).
  for (const t of await prisma.ticket.findMany({ where: { id: { in: made }, status: { notIn: ["RESOLVED", "CLOSED"] } } })) {
    if (t.resolutionCheck && !(await validateResolution(t.resolutionCheck)).ok) await solveTicket(t, admin).catch((err) => console.error(`cleanup ${t.number}:`, err.message));
  }
  await prisma.automationRun.updateMany({ where: { ticketId: { in: made }, status: { in: ["QUEUED", "RUNNING"] } }, data: { status: "CANCELLED", failureReason: "test cleanup" } });
  await prisma.ticket.updateMany({ where: { id: { in: made } }, data: { archived: true, archivedAt: new Date(), archiveReason: "Test ticket (automation suite)" } });
  await prisma.$disconnect();
});

async function portalLogin(e: Employee) {
  const existing = await prisma.operator.findFirst({ where: { employeeId: e.id, deletedAt: null } });
  if (existing) return existing;
  const { id } = await createPortalAccount(e.id, "Portal123!", admin);
  return prisma.operator.findUniqueOrThrow({ where: { id } });
}
async function freeEmployee(skip: string[] = []) {
  const busy = await busyResourceIds();
  const staffIds = (await prisma.operator.findMany({ where: { staffEmployeeId: { not: null } }, select: { staffEmployeeId: true } })).map((o) => o.staffEmployeeId!);
  const rows = await prisma.employee.findMany({
    where: { employmentStatus: "ACTIVE", deletedAt: null, adEnabled: true, adLockedOut: false, portalAccount: null, id: { notIn: [...staffIds, ...skip] }, devices: { some: { retired: false, onlineStatus: "ONLINE", deviceType: "WINDOWS_LAPTOP" } } },
    include: { devices: { where: { retired: false } } },
    orderBy: { username: "desc" },
  });
  const e = rows.find((r) => !busy.has(r.id) && r.devices.every((d) => !busy.has(d.id)));
  assert.ok(e, "a free employee with a laptop");
  return e!;
}
async function submit(e: Employee, input: Record<string, unknown>) {
  const op = await portalLogin(e);
  const view = await createPortalTicket(op, e, { type: "INC", urgency: "Medium", ...input } as Parameters<typeof createPortalTicket>[2]);
  made.push(view.id);
  return prisma.ticket.findUniqueOrThrow({ where: { id: view.id } });
}
/** A generated fault turned into a portal ticket (deterministic scenario choice). */
async function portalTicketFor(scenarioId: string, seed: number) {
  const t = await generateScenarioTicket({ actor: system, sessionId: null, scenarioIds: [scenarioId], rng: createRng(seed) });
  assert.ok(t, `${scenarioId} generated`);
  made.push(t!.id);
  return prisma.ticket.update({ where: { id: t!.id }, data: { source: "PORTAL", intakeMatch: "SIMULATED_FAULT" } });
}
/** Drives the executor until the run finishes (or `maxSteps` ticks). */
async function drive(ticketId: string, maxSteps = 40) {
  for (let i = 0; i < maxSteps; i++) {
    const run = await prisma.automationRun.findUnique({ where: { ticketId } });
    if (!run || !["QUEUED", "RUNNING"].includes(run.status)) break;
    await runAutomation();
  }
  await projectTicketEvents();
  return prisma.automationRun.findUnique({ where: { ticketId } });
}
const categories = async (ticketId: string) => (await prisma.ticketEvent.findMany({ where: { ticketId }, orderBy: [{ at: "asc" }, { id: "asc" }] })).map((e) => e.category);
function inOrder(seen: string[], expected: string[]) {
  let i = 0;
  for (const c of seen) if (c === expected[i]) i++;
  assert.equal(i, expected.length, `expected ${expected.join(" → ")} in order; got ${seen.join(", ")}`);
}
async function assertResolvedByAutomation(t: Ticket) {
  const r = await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } });
  assert.equal(r.status, "RESOLVED");
  assert.equal(r.resolvedByType, "AUTOMATION");
  assert.equal(r.resolvedByName, "Automated Support");
  assert.equal(r.resolvedByOperatorId, null, "no human credited with the status change");
  assert.equal(r.correctiveActionByName, "Automated Support", "the audited fixer is the automation identity");
  assert.equal(r.resolutionNotesBy, "Automated Support");
  assert.equal(r.assignedTechnicianId, automation.id);
  assert.ok(r.autoCloseAt && r.autoCloseAt.getTime() - r.resolvedAt!.getTime() === 60_000, "60-second closure scheduled");
  assert.match(r.resolutionNotes!, /^Investigated: .+\nFound: .+\nAction taken: .+\nVerification: automated validation passed at .+\nResolved by: Automated Support \(automated workflow; no technician performed these steps\) at /);
  assert.equal((await validateResolution(r.resolutionCheck)).ok, true, "the real fault is fixed");
  return r;
}

test("[automation] stage follows real events, not timers", () => {
  const open = { status: "IN_PROGRESS", assignedTechnicianId: "x" };
  assert.equal(stageFor({ status: "NEW", assignedTechnicianId: null }, []), "WAITING");
  assert.equal(stageFor(open, [{ category: "INVESTIGATION_STARTED" }]), "INVESTIGATING");
  assert.equal(stageFor(open, [{ category: "INVESTIGATION_STARTED" }, { category: "DIAGNOSTIC_PERFORMED" }]), "DIAGNOSING");
  assert.equal(stageFor(open, [{ category: "ISSUE_IDENTIFIED" }, { category: "CORRECTIVE_ACTION_STARTED" }]), "APPLYING_FIX");
  assert.equal(stageFor(open, [{ category: "CORRECTIVE_ACTION_COMPLETED" }, { category: "VERIFICATION_STARTED" }]), "VERIFYING");
  assert.equal(stageFor({ status: "NEW", assignedTechnicianId: null }, [{ category: "VERIFICATION_STARTED" }, { category: "AUTOMATION_STOPPED" }]), "WAITING");
  assert.equal(stageFor({ status: "RESOLVED", assignedTechnicianId: "x" }, []), "RESOLVED");
  assert.equal(stageFor({ status: "REOPENED", assignedTechnicianId: null }, [{ category: "VERIFICATION_STARTED" }, { category: "TICKET_REOPENED" }]), "WAITING");
});

test("[automation] printer: portal ticket → queue → Automated Support restarts the real service → validator → notes → Resolved → Closed; full history afterwards", async () => {
  const e = await freeEmployee();
  const laptop = (await prisma.device.findFirstOrThrow({ where: { assignedEmployeeId: e.id, retired: false, deviceType: "WINDOWS_LAPTOP" } })).id;
  const t = await submit(e, { category: "Printing", shortDescription: "My printer isn't working", description: "Nothing comes out when I print.", deviceId: laptop });
  assert.equal(t.intakeMatch, "SIMULATED_FAULT");
  assert.ok(["print_spooler_stopped", "spooler_disabled", "printer_offline"].includes(t.scenarioId!), t.scenarioId!);
  assert.equal((await validateResolution(t.resolutionCheck)).ok, false, "a real fault exists");
  // In the main queue, unassigned, before anything runs.
  assert.ok((await listTicketQueue({ assignedTechnicianId: "unassigned", session: "all" })).some((q) => q.id === t.id));
  const queued = await prisma.automationRun.findUniqueOrThrow({ where: { ticketId: t.id } });
  assert.equal(queued.status, "QUEUED");
  assert.equal(await prisma.automationRun.count({ where: { ticketId: t.id } }), 1);

  // One step: the run picks the ticket up (assignment to the automation identity).
  await runAutomation();
  const picked = await prisma.ticket.findUniqueOrThrow({ where: { id: t.id }, include: { assignedTechnician: true } });
  assert.equal(picked.assignedTechnicianId, automation.id);
  assert.equal(picked.status, "IN_PROGRESS");
  assert.equal(picked.assignedTechnician!.isSystem, true);

  const run = await drive(t.id);
  assert.equal(run!.status, "SUCCEEDED", run!.failureReason ?? "");
  const r = await assertResolvedByAutomation(t);
  // The real operation went through the real service, as Automated Support.
  const audited = await prisma.auditEvent.findMany({ where: { actorId: automation.id, action: { in: ["DEVICE_SERVICE_CHANGE", "DEVICE_SERVICE_STARTTYPE", "PRINTER_RESTART_SPOOLER", "PRINTER_STATUS_CHANGE"] }, timestamp: { gte: t.createdAt } } });
  assert.ok(audited.length >= 1, "an audited corrective operation by Automated Support");

  inOrder(await categories(t.id), ["TICKET_CREATED", "TICKET_ASSIGNED", "INVESTIGATION_STARTED", "DIAGNOSTIC_PERFORMED", "ISSUE_IDENTIFIED", "CORRECTIVE_ACTION_STARTED", "CORRECTIVE_ACTION_COMPLETED", "VERIFICATION_STARTED", "VERIFICATION_PASSED", "TICKET_RESOLVED"]);

  // Closure after 60 seconds, then the employee can still read the whole history.
  await runLifecycleSweep(later(61));
  await projectTicketEvents();
  assert.equal((await prisma.ticket.findUniqueOrThrow({ where: { id: r.id } })).status, "CLOSED");
  const seen = await ownTicketTimeline(e.id, t.id);
  assert.equal(seen.ticket.stage, "CLOSED");
  assert.equal(seen.ticket.automation?.state, "SUCCEEDED");
  inOrder(seen.events.map((x) => x.category), ["TICKET_CREATED", "INVESTIGATION_STARTED", "CORRECTIVE_ACTION_COMPLETED", "VERIFICATION_PASSED", "TICKET_RESOLVED", "TICKET_CLOSED"]);
  for (let i = 1; i < seen.events.length; i++) assert.ok(seen.events[i - 1].at <= seen.events[i].at, "chronological");
  assert.equal(new Set(seen.events.map((x) => x.id)).size, seen.events.length, "no duplicates");
  assert.ok(seen.events.every((x) => !("detail" in x)), "no technician-only detail in the employee view");
  assert.ok(seen.events.filter((x) => x.actorType === "AUTOMATION").every((x) => x.actorName === "Automated Support"));
  // A second pass of the projector or executor adds nothing.
  const before = await prisma.ticketEvent.count({ where: { ticketId: t.id } });
  await projectTicketEvents();
  await runAutomation();
  assert.equal(await prisma.ticketEvent.count({ where: { ticketId: t.id } }), before);
});

test("[automation] network: adapter fault fixed through the out-of-band console, connectivity verified", async () => {
  const e = await freeEmployee();
  const laptop = await prisma.device.findFirstOrThrow({ where: { assignedEmployeeId: e.id, retired: false, deviceType: "WINDOWS_LAPTOP" } });
  const t = await submit(e, { category: "Network", shortDescription: "My laptop can't connect to the network", description: "It says not connected, no internet at all.", deviceId: laptop.id });
  assert.equal(t.intakeMatch, "SIMULATED_FAULT");
  assert.ok(["device_offline", "network_multi_fault", "dns_misconfigured"].includes(t.scenarioId!), t.scenarioId!);
  const run = await drive(t.id);
  assert.equal(run!.status, "SUCCEEDED", run!.failureReason ?? "");
  await assertResolvedByAutomation(t);
  const device = await prisma.device.findUniqueOrThrow({ where: { id: laptop.id } });
  assert.equal(device.onlineStatus, "ONLINE");
  const events = await prisma.ticketEvent.findMany({ where: { ticketId: t.id, source: "AUTOMATION" }, orderBy: { id: "asc" } });
  if (t.scenarioId !== "dns_misconfigured") assert.ok(events.some((x) => /out-of-band/.test(x.description)), "connected out of band while offline");
  assert.ok(events.some((x) => x.category === "DIAGNOSTIC_PERFORMED" && x.diagnostic && /adapter|DNS servers/.test(x.diagnostic)), "real diagnostic values recorded");
});

test("[automation] account: lockout unlocked (password unchanged), sign-in verified", async () => {
  const e = await freeEmployee();
  const pwdSetBefore = e.adPasswordLastSet?.getTime() ?? null;
  const t = await submit(e, { category: "Account Access", shortDescription: "I can't sign in to my computer", description: "It says my account is locked out." });
  assert.equal(t.scenarioId, "account_lockout");
  const run = await drive(t.id);
  assert.equal(run!.status, "SUCCEEDED", run!.failureReason ?? "");
  await assertResolvedByAutomation(t);
  const after = await prisma.employee.findUniqueOrThrow({ where: { id: e.id } });
  assert.equal(after.adLockedOut, false);
  assert.equal(after.adPasswordLastSet?.getTime() ?? null, pwdSetBefore, "no password reset");
  const text = (await prisma.ticketEvent.findMany({ where: { ticketId: t.id } })).map((x) => `${x.description} ${x.diagnostic ?? ""}`).join("\n");
  assert.doesNotMatch(text, /password(hash)?\s*[:=]|token\s*[:=]|\$2[aby]\$/i, "no secrets in the activity feed");
});

test("[automation] unsupported scenarios stay open for a technician (password reset, free text)", async () => {
  const e = await freeEmployee();
  const t = await submit(e, { category: "Account Access", shortDescription: "I forgot my password", description: "Please reset my password, I can't remember it." });
  assert.equal(t.scenarioId, "password_reset");
  assert.equal(await prisma.automationRun.count({ where: { ticketId: t.id } }), 0, "no run for an unsupported workflow");
  const m = await submit(await freeEmployee([e.id]), { category: "Other", shortDescription: "The coffee machine leaks", description: "Water everywhere on floor 3." });
  assert.equal(await prisma.automationRun.count({ where: { ticketId: m.id } }), 0);
  await runAutomation();
  await runLifecycleSweep();
  await projectTicketEvents();
  for (const x of [t, m]) {
    const r = await prisma.ticket.findUniqueOrThrow({ where: { id: x.id } });
    assert.equal(r.status, "NEW");
    assert.equal(r.assignedTechnicianId, null);
    const ev = await prisma.ticketEvent.findUniqueOrThrow({ where: { dedupeKey: `noauto:${x.id}` } });
    assert.match(ev.description, /needs a technician/);
  }
  assert.equal((await ownTicketTimeline(e.id, t.id)).ticket.stage, "WAITING");
});

test("[automation] a fix that can't be applied stops safely and returns the ticket to the Unassigned queue", async () => {
  const t = await portalTicketFor("print_spooler_stopped", 7101);
  const [, deviceId] = t.resolutionCheck!.split(":");
  await queueAutomation(t.id);
  // Someone disables the service before Automated Support gets to it: starting it is now impossible.
  await setServiceStartType(deviceId, "Spooler", "Disabled", admin);
  const run = await drive(t.id);
  assert.equal(run!.status, "FAILED");
  assert.match(run!.failureReason!, /service_running/);
  const r = await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } });
  assert.equal(r.status, "NEW");
  assert.equal(r.assignedTechnicianId, null, "back in the Unassigned queue");
  assert.equal((await validateResolution(r.resolutionCheck)).ok, false, "not falsely resolved");
  const note = await prisma.ticketComment.findFirstOrThrow({ where: { ticketId: t.id, authorName: "Automated Support", visibility: "INTERNAL" } });
  assert.match(note.body, /Findings:[\s\S]*Actions:[\s\S]*FAILED/);
  const stop = await prisma.ticketEvent.findFirstOrThrow({ where: { ticketId: t.id, category: "AUTOMATION_STOPPED" } });
  assert.match(stop.description, /passed to the Service Desk team/);
  await runLifecycleSweep();
  assert.equal((await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } })).status, "NEW");
  // A technician finishes the job; their own actions appear on the timeline under their name.
  await setServiceStartType(deviceId, "Spooler", "Automatic", tech);
  await setServiceStatus(deviceId, "Spooler", "Running", tech);
  await runLifecycleSweep();
  await projectTicketEvents();
  const done = await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } });
  assert.equal(done.status, "RESOLVED");
  assert.equal(done.correctiveActionByName, tech.displayName);
  const manual = await prisma.ticketEvent.findMany({ where: { ticketId: t.id, source: "AUDIT", actorName: tech.displayName } });
  assert.ok(manual.some((x) => /started the printing service/.test(x.description)), manual.map((x) => x.description).join(" | "));
});

test("[automation] manual takeover stops the run before it changes anything; reassigning also takes over", async () => {
  const t = await portalTicketFor("print_spooler_stopped", 7202);
  await queueAutomation(t.id);
  await runAutomation(); // start
  await runAutomation(); // connect
  await takeOverAutomation(t.id, tech);
  const run = await prisma.automationRun.findUniqueOrThrow({ where: { ticketId: t.id } });
  assert.equal(run.status, "TAKEN_OVER");
  assert.equal(run.takenOverByName, tech.displayName);
  const r = await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } });
  assert.equal(r.assignedTechnicianId, tech.id);
  for (let i = 0; i < 6; i++) await runAutomation();
  assert.equal((await validateResolution(t.resolutionCheck)).ok, false, "automation made no further change");
  assert.equal(await prisma.auditEvent.count({ where: { actorId: automation.id, action: "DEVICE_SERVICE_CHANGE", timestamp: { gte: t.createdAt } } }), 0);
  assert.ok(await prisma.ticketComment.findFirst({ where: { ticketId: t.id, body: { contains: "took over from Automated Support" } } }));
  await projectTicketEvents();
  const seen = await ticketTimeline(t.id, "employee");
  assert.ok(seen!.events.some((x) => x.category === "AUTOMATION_STOPPED" && x.description.includes(tech.displayName)));
  await assert.rejects(takeOverAutomation(t.id, tech), /isn't working on this ticket/);

  const t2 = await portalTicketFor("dns_misconfigured", 7303);
  await queueAutomation(t2.id);
  await runAutomation();
  await assignTicket(t2.id, tech.id, admin);
  assert.equal((await prisma.automationRun.findUniqueOrThrow({ where: { ticketId: t2.id } })).status, "TAKEN_OVER");
  for (let i = 0; i < 6; i++) await runAutomation();
  assert.equal((await validateResolution(t2.resolutionCheck)).ok, false);
});

test("[automation] no duplicate runs or events; an interrupted step is recovered without repeating itself", async () => {
  const t = await portalTicketFor("dns_misconfigured", 7404);
  const a = await queueAutomation(t.id);
  const b = await queueAutomation(t.id);
  assert.equal(a!.id, b!.id);
  assert.equal(await prisma.automationRun.count({ where: { ticketId: t.id } }), 1);
  await Promise.all([runAutomation(), runAutomation(), runAutomation()]);
  // Simulate a crash right after the start step wrote its effects: rewind and hold an expired lock.
  await prisma.automationRun.update({ where: { ticketId: t.id }, data: { stepIndex: 0, status: "RUNNING", lockToken: "crashed-worker", lockedUntil: new Date(Date.now() - 1000) } });
  const run = await drive(t.id);
  assert.equal(run!.status, "SUCCEEDED", run!.failureReason ?? "");
  const cats = await categories(t.id);
  assert.equal(cats.filter((c) => c === "TICKET_ASSIGNED").length, 1, "start step not repeated in the timeline");
  assert.equal(cats.filter((c) => c === "INVESTIGATION_STARTED").length, 1);
  assert.equal(await prisma.ticketActivity.count({ where: { ticketId: t.id, actor: "Automated Support", action: "ASSIGNED" } }), 1);
  await assertResolvedByAutomation(t);
});

test("[automation] a step that keeps failing is retried a bounded number of times, then handed to a person", async () => {
  const t = await portalTicketFor("dns_misconfigured", 7505);
  const run = await queueAutomation(t.id);
  // Corrupt the plan so a step throws unexpectedly every time.
  await prisma.automationRun.update({ where: { id: run!.id }, data: { planJson: JSON.stringify({ conditions: [], steps: [{ type: "inspect", c: 99 }] }) } });
  for (let i = 0; i <= MAX_STEP_ATTEMPTS + 1; i++) await runAutomation(later(10 * (i + 1)));
  const r = await prisma.automationRun.findUniqueOrThrow({ where: { id: run!.id } });
  assert.equal(r.status, "FAILED");
  assert.match(r.failureReason!, new RegExp(`failed ${MAX_STEP_ATTEMPTS} times`));
  assert.equal((await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } })).assignedTechnicianId, null);
});

test("[activity] technician actions on the ticket's resources appear for the employee; unrelated admin work never does", async () => {
  const t = await portalTicketFor("print_spooler_stopped", 7606);
  const [, deviceId] = t.resolutionCheck!.split(":");
  const elsewhere = await prisma.device.findFirstOrThrow({ where: { id: { not: deviceId }, retired: false, services: { some: { serviceName: "Spooler" } } } });
  await setServiceStatus(elsewhere.id, "Spooler", "Running", tech); // unrelated computer
  await setServiceStatus(deviceId, "Spooler", "Running", tech); // this ticket's computer
  await projectTicketEvents();
  const ev = await prisma.ticketEvent.findMany({ where: { ticketId: t.id, source: "AUDIT" } });
  assert.equal(ev.length, 1, ev.map((x) => x.description).join(" | "));
  assert.equal(ev[0].actorName, tech.displayName);
  assert.equal(ev[0].actorType, "TECHNICIAN");
  assert.match(ev[0].description, /^The technician started the printing service \(Print Spooler\) on /);
  assert.match(ev[0].detail!, /DEVICE_SERVICE_CHANGE/);
});

test("[activity] employees only see their own ticket's activity", async () => {
  const t = await portalTicketFor("dns_misconfigured", 7707);
  const other = await prisma.employee.findFirstOrThrow({ where: { id: { not: t.requestingEmployeeId }, employmentStatus: "ACTIVE" } });
  await assert.rejects(ownTicketTimeline(other.id, t.id), /not found/i);
  await queueAutomation(t.id);
  await drive(t.id);
  const own = await ownTicketTimeline(t.requestingEmployeeId, t.id);
  const all = await prisma.ticketEvent.count({ where: { ticketId: t.id } });
  const customer = await prisma.ticketEvent.count({ where: { ticketId: t.id, visibility: "CUSTOMER" } });
  assert.equal(own.events.length, customer);
  assert.ok(all >= customer);
});

test("[automation] a technician who fixes the fault before Automated Support starts gets normal resolution; the run cancels itself", async () => {
  const t = await portalTicketFor("dns_misconfigured", 7808);
  await queueAutomation(t.id);
  const [, deviceId] = t.resolutionCheck!.split(":");
  const { setDnsServers } = await import("../src/server/services/deviceService");
  const { CORPORATE_DNS } = await import("../src/server/services/resolutionValidator");
  await setDnsServers(deviceId, CORPORATE_DNS, tech);
  await runLifecycleSweep();
  const r = await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } });
  assert.equal(r.status, "RESOLVED");
  assert.equal(r.resolvedByType, "SYSTEM");
  assert.equal(r.correctiveActionByName, tech.displayName, "credited to the technician who fixed it");
  await runAutomation();
  const run = await prisma.automationRun.findUniqueOrThrow({ where: { ticketId: t.id } });
  assert.equal(run.status, "CANCELLED");
  assert.equal(await prisma.auditEvent.count({ where: { actorId: automation.id, action: "DEVICE_DNS_CHANGE", timestamp: { gte: t.createdAt } } }), 0, "automation changed nothing");
});

test("[automation] coverage: every scenario Automated Support accepts, it really fixes (validator-verified)", async () => {
  const { SCENARIOS } = await import("../src/server/scenarios/definitions");
  const { busyResourceIds, ScenarioRejected } = await import("../src/server/scenarios/engine");
  const { automationEligibility } = await import("../src/server/services/automationService");
  const { playbookFor } = await import("../src/server/automation/playbooks");
  const supported: string[] = [];
  const manual: string[] = [];
  for (const [i, s] of SCENARIOS.entries()) {
    // Dry run first, rolled back: which check kinds does this scenario produce? Scenarios
    // left to technicians then leave nothing behind (no faults, no parts used on cleanup).
    let kinds: string[] | null = null;
    await prisma
      .$transaction(async (tx) => {
        const built = await s.create({ tx, rng: createRng(9000 + i), busy: await busyResourceIds(), now: new Date(), actor: system } as never);
        if (built) kinds = splitCheck(built.ticket.resolutionCheck!).map((c) => c.kind);
        throw new ScenarioRejected("dry run");
      })
      .catch((err) => {
        if (!(err instanceof ScenarioRejected)) throw err;
      });
    if (!kinds) continue; // no eligible resources left in this database for that scenario
    const missing = (kinds as string[]).filter((k) => !playbookFor(k));
    if (missing.length) {
      manual.push(`${s.id} (no playbook: ${[...new Set(missing)].join(", ")})`);
      continue;
    }
    const g = await generateScenarioTicket({ actor: system, sessionId: null, scenarioIds: [s.id], rng: createRng(9000 + i) });
    if (!g) continue;
    made.push(g.id);
    const t = await prisma.ticket.update({ where: { id: g.id }, data: { source: "PORTAL", intakeMatch: "SIMULATED_FAULT" } });
    const e = await automationEligibility(t);
    if (!e.ok) {
      manual.push(`${s.id} (${e.reason})`);
      continue; // repaired with the real fix by after()
    }
    await queueAutomation(t.id);
    const run = await drive(t.id, 60);
    assert.equal(run!.status, "SUCCEEDED", `${s.id}: ${run!.failureReason}`);
    await assertResolvedByAutomation(t);
    supported.push(s.id);
  }
  console.log(`# Automated Support coverage: ${supported.length} scenario(s) automated: ${supported.join(", ")}`);
  console.log(`# Left for technicians: ${manual.length}: ${manual.join("; ")}`);
  assert.ok(supported.length >= 10, "a meaningful share of the scenario library is automated");
});
