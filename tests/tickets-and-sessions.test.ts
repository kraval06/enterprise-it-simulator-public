/**
 * Tests for scenario-backed tickets, the ticket lifecycle (automatic Resolved → Closed),
 * adaptive workload, the queue, hints, the desktop shell's window persistence, and
 * simulation sessions. Like the other suites these run against the real seeded SQLite
 * database through the real service functions — no mocks. Time-dependent behavior is
 * driven by passing explicit clocks (`runLifecycleSweep(() => t)`, `processArrivals(t)`).
 *
 * Run with: npm test   (prerequisite: npm run db:seed)
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { nodeCli } from "../scripts/lib/node-cli.mjs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PrismaClient, type Operator, type Ticket } from "@prisma/client";
import { SCENARIOS } from "../src/server/scenarios/definitions";
import { generateScenarioTicket, busyResourceIds } from "../src/server/scenarios/engine";
import { validateResolution, isSupportedCheck, splitCheck, CORPORATE_DNS } from "../src/server/services/resolutionValidator";
import { getTicketHints, revealHint, redactHints, getRevealedLevels } from "../src/server/services/ticketHintService";
import { runLifecycleSweep, AUTO_CLOSE_DELAY_MS } from "../src/server/services/ticketLifecycleService";
import { listTicketQueue } from "../src/server/services/ticketQueueService";
import { changeStatus } from "../src/server/services/ticketService";
import { deployApp, setDnsServers } from "../src/server/services/deviceService";
import { addGroupMember, removeGroupMember } from "../src/server/services/groupService";
import { assignLicense } from "../src/server/services/licenseService";
import { effectiveShareAccess, approvedGroupFor } from "../src/server/services/fileShareService";
import { startSession, endSession, pauseSession, resumeSession, getSessionResults, listSessions, getActiveSimulationSession } from "../src/server/services/simulationService";
import { computeSessionStats } from "../src/server/services/sessionStatsService";
import { getSessionDetails } from "../src/server/services/sessionDetailsService";
import { addComment } from "../src/server/services/ticketService";
import { generateTicketBatch } from "../src/server/services/ticketGeneratorService";
import { auditTicketIntegrity } from "../src/server/services/ticketIntegrityService";
import { processArrivals, setGeneratorEnabled, countActionable, ensureSystemOperator } from "../src/lib/ticketGeneratorScheduler";
import { arrivalDelaySeconds, DEFAULT_WORKLOAD, DIFFICULTIES } from "../src/lib/workload";
import { STATUS_ORDER, sortTickets, compareTickets, QUEUE_FILTERS } from "../src/lib/ticketOrdering";
import { createRng } from "../src/lib/rng";
import { useWindowStore } from "../src/store/windowStore";
import Window from "../src/components/desktop/Window";

type WindowProps = Parameters<typeof Window>[0];
import { withApiErrors } from "../src/lib/api";
import { DENY_GROUP } from "../src/server/scenarios/referenceData";
import { solveTicket } from "./helpers/solveTicket";
import { primaryAdmin } from "../src/server/services/administratorAccount";

const prisma = new PrismaClient();
let admin: Operator;
let system: Operator;
let sessionId: string;

const BAD_DNS = "8.8.8.8,8.8.4.4";
const at = (base: Date, ms: number) => () => new Date(base.getTime() + ms);

// A fixed seed per call (not the clock), so the people and devices a run picks can be reproduced.
let generated = 0;
async function generate(scenarioId: string): Promise<Ticket> {
  const ticket = await generateScenarioTicket({ actor: system, sessionId, scenarioIds: [scenarioId], rng: createRng(1000 + ++generated) });
  assert.ok(ticket, `scenario ${scenarioId} produced a ticket`);
  return ticket!;
}

const reload = (id: string) => prisma.ticket.findUniqueOrThrow({ where: { id } });

before(async () => {
  admin = await prisma.operator.findUniqueOrThrow({ where: { username: primaryAdmin().username } });
  system = await ensureSystemOperator();
  await setGeneratorEnabled(true, admin);
  // A fresh, empty session: every ticket in this suite is generated explicitly.
  sessionId = (await startSession(admin, { difficulty: "MEDIUM", seed: 4242, initialTickets: 0 })).session.id;
});

after(async () => {
  await prisma.$disconnect();
});

// ── 1. Every generated ticket is valid ─────────────────────────────────────────

test("[12.1] every scenario generates a ticket with a scenario definition and an automated validator that fails until the real fix", async () => {
  assert.ok(SCENARIOS.length >= 20);
  for (const scenario of SCENARIOS) {
    const ticket = await generate(scenario.id);
    assert.equal(ticket.scenarioId, scenario.id);
    assert.equal(ticket.sessionId, sessionId);
    assert.ok(ticket.scenarioDataJson && Object.keys(JSON.parse(ticket.scenarioDataJson)).length > 0, `${scenario.id} records its resources`);
    assert.ok(isSupportedCheck(ticket.resolutionCheck), `${scenario.id} has a supported check: ${ticket.resolutionCheck}`);
    const before = await validateResolution(ticket.resolutionCheck);
    assert.equal(before.automated, true);
    assert.equal(before.ok, false, `${scenario.id} starts with a real, unresolved fault`);

    const hints = await getTicketHints(ticket.id);
    assert.equal(hints.automatedCheck, true, `${scenario.id}: no "No automated resolution check" on a generated ticket`);
    assert.doesNotMatch(JSON.stringify(hints), /No automated resolution check/);

    // Solving it with the real console actions satisfies the validator.
    await solveTicket(ticket, admin);
    const afterFix = await validateResolution(ticket.resolutionCheck);
    assert.equal(afterFix.ok, true, `${scenario.id} recognized as solved: ${afterFix.reason}`);
    // Resolve and close it, as the queue would: its requester is free for the next scenario
    // (the library is larger than the number of people in one department).
    await runLifecycleSweep();
    await runLifecycleSweep(() => new Date(Date.now() + 61_000));
    const closed = await prisma.ticket.findUniqueOrThrow({ where: { id: ticket.id } });
    assert.equal(closed.status, "CLOSED", `${scenario.id} closes once solved (a later fault must not break it)`);
  }
  await runLifecycleSweep();
  // Close them all: otherwise every requester stays busy for the tests that follow.
  await runLifecycleSweep(() => new Date(Date.now() + 61_000));
});

test("generation is transactional: a scenario whose check would already pass is rejected and leaves nothing behind", async () => {
  const before = await prisma.ticket.count();
  const auditsBefore = await prisma.auditEvent.count({ where: { action: "SIMULATED_FAULT" } });
  // A pool containing only an unknown id yields no ticket and no partial writes.
  const none = await generateScenarioTicket({ actor: system, sessionId, scenarioIds: ["does_not_exist"] });
  assert.equal(none, null);
  assert.equal(await prisma.ticket.count(), before);
  assert.equal(await prisma.auditEvent.count({ where: { action: "SIMULATED_FAULT" } }), auditsBefore);
});

test("integrity audit: archives (never deletes) tickets whose check is unsupported, with a reason; manual technician tickets are kept", async () => {
  const employee = await prisma.employee.findFirstOrThrow({ where: { employmentStatus: "ACTIVE" } });
  const broken = await prisma.ticket.create({
    data: {
      number: `INC9${Date.now().toString().slice(-6)}`,
      type: "INC",
      shortDescription: "Legacy ticket with an unsupported check",
      description: "test",
      category: "Identity",
      priority: "P3",
      impact: "Low",
      urgency: "Low",
      source: "MONITORING_ALERT",
      requestingEmployeeId: employee.id,
      resolutionCheck: "legacy_unknown_check:" + employee.id,
      slaDeadline: new Date(Date.now() + 86_400_000),
    },
  });
  const report = await auditTicketIntegrity();
  assert.ok(report.archived.some((a) => a.number === broken.number));
  const after = await reload(broken.id);
  assert.equal(after.archived, true);
  assert.ok(after.archiveReason);
  assert.equal((await listTicketQueue({ status: QUEUE_FILTERS.ARCHIVED, session: "all" })).some((t) => t.id === broken.id), true);
});

// ── 2. Software installation tickets ───────────────────────────────────────────

test("[12.2–12.4] software tickets name a real catalog app + device; only the correct app on the correct device satisfies them", async () => {
  const ticket = await generate("software_install");
  const data = JSON.parse(ticket.scenarioDataJson!) as { employeeId: string; deviceId: string; appId: string };
  const app = await prisma.softwareCatalogApp.findUniqueOrThrow({ where: { id: data.appId } });
  const device = await prisma.device.findUniqueOrThrow({ where: { id: data.deviceId } });
  const employee = await prisma.employee.findUniqueOrThrow({ where: { id: data.employeeId } });
  assert.equal(device.assignedEmployeeId, employee.id, "target is the requester's own computer");
  for (const s of [app.name, app.version, device.hostname, employee.displayName]) assert.ok(ticket.description.includes(s), `description includes ${s}`);
  assert.equal(ticket.affectedDeviceId, device.id);

  // Wrong app on the right device: not resolved.
  const wrongApp = await prisma.softwareCatalogApp.findFirstOrThrow({
    where: { id: { not: app.id }, availableInIntune: true, requiredLicenseSku: null, requiredGroupName: null, name: { notIn: (await prisma.softwareInstallation.findMany({ where: { deviceId: device.id } })).map((i) => i.appName) } },
  });
  await deployApp(device.id, { appName: wrongApp.name, status: "SUCCEEDED" }, admin);
  assert.equal((await validateResolution(ticket.resolutionCheck)).ok, false, "wrong application doesn't count");

  // Right app on the wrong device: not resolved.
  const otherDevice = await prisma.device.findFirstOrThrow({ where: { id: { not: device.id }, retired: false, intuneEnrolled: true } });
  if (!(await prisma.softwareInstallation.findFirst({ where: { deviceId: otherDevice.id, appName: app.name, status: "SUCCEEDED" } }))) {
    await deployApp(otherDevice.id, { appName: app.name, status: "SUCCEEDED" }, admin);
  }
  assert.equal((await validateResolution(ticket.resolutionCheck)).ok, false, "wrong device doesn't count");

  // A failed deployment of the right app: not resolved.
  await deployApp(device.id, { appName: app.name, status: "FAILED" }, admin);
  const failed = await validateResolution(ticket.resolutionCheck);
  assert.equal(failed.ok, false);
  assert.match(failed.reason, /FAILED/);

  // The correct app, successfully installed on the correct device: resolved.
  await deployApp(device.id, { appName: app.name, status: "SUCCEEDED" }, admin);
  assert.equal((await validateResolution(ticket.resolutionCheck)).ok, true);
  assert.ok(await prisma.softwareInstallation.findFirst({ where: { deviceId: device.id, appName: app.name, status: "SUCCEEDED" } }), "app is in the device inventory");
});

test("licensed software: deploying without the license fails with a reason; assigning the license then redeploying resolves it", async () => {
  const ticket = await generate("software_license_required");
  const data = JSON.parse(ticket.scenarioDataJson!) as { employeeId: string; deviceId: string; appId: string; licenseId: string };
  const app = await prisma.softwareCatalogApp.findUniqueOrThrow({ where: { id: data.appId } });
  const attempt = await deployApp(data.deviceId, { appName: app.name, status: "SUCCEEDED" }, admin);
  assert.equal(attempt.status, "FAILED");
  assert.match(attempt.errorMessage ?? "", /license/i);
  assert.equal((await validateResolution(ticket.resolutionCheck)).ok, false);
  await assignLicense(data.employeeId, data.licenseId, admin);
  await deployApp(data.deviceId, { appName: app.name, status: "SUCCEEDED" }, admin);
  assert.equal((await validateResolution(ticket.resolutionCheck)).ok, true);
});

test("software not packaged for Intune cannot be deployed", async () => {
  const autocad = await prisma.softwareCatalogApp.findFirstOrThrow({ where: { availableInIntune: false } });
  const device = await prisma.device.findFirstOrThrow({ where: { retired: false } });
  await assert.rejects(() => deployApp(device.id, { appName: autocad.name, status: "SUCCEEDED" }, admin), /not packaged for Intune/);
  await assert.rejects(() => deployApp(device.id, { appName: "Totally Fake App", status: "SUCCEEDED" }, admin), /not in the MRTA software catalog/);
});

// ── 3. Shared drive tickets ────────────────────────────────────────────────────

test("[12.5–12.6] shared-drive tickets start with genuinely insufficient access; only the approved group's exact level resolves them", async () => {
  const ticket = await generate("share_access_read");
  const data = JSON.parse(ticket.scenarioDataJson!) as { employeeId: string; shareId: string; level: "READ" };
  const share = await prisma.fileShare.findUniqueOrThrow({ where: { id: data.shareId } });
  assert.ok(ticket.description.includes(share.uncPath), "ticket names the UNC path");
  assert.equal((await effectiveShareAccess(data.employeeId, data.shareId)).level, "NONE", "employee genuinely lacks access");

  // An unrelated group (another share's group) doesn't count.
  const unrelated = await prisma.securityGroup.findFirstOrThrow({ where: { name: { startsWith: "FS-" }, NOT: { name: { startsWith: `FS-${share.name}-` } } } });
  await addGroupMember(unrelated.id, data.employeeId, admin);
  assert.equal((await validateResolution(ticket.resolutionCheck)).ok, false, "unrelated group doesn't count");
  await removeGroupMember(unrelated.id, data.employeeId, admin);

  // Excessive access (Modify for a Read request) doesn't count either.
  const modify = (await approvedGroupFor(data.shareId, "MODIFY"))!;
  await addGroupMember(modify.id, data.employeeId, admin);
  const excessive = await validateResolution(ticket.resolutionCheck);
  assert.equal(excessive.ok, false);
  assert.match(excessive.reason, /more access|excessive/i);
  await removeGroupMember(modify.id, data.employeeId, admin);

  // The approved Read group: effective Read — resolved.
  const read = (await approvedGroupFor(data.shareId, "READ"))!;
  await addGroupMember(read.id, data.employeeId, admin);
  assert.equal((await effectiveShareAccess(data.employeeId, data.shareId)).level, "READ");
  assert.equal((await validateResolution(ticket.resolutionCheck)).ok, true);
});

test("shared-drive deny: a DENY entry overrides an allow until the deny-group membership is removed", async () => {
  const ticket = await generate("share_access_denied");
  const [{ args }] = splitCheck(ticket.resolutionCheck!);
  const [employeeId, shareId] = args;
  const access = await effectiveShareAccess(employeeId, shareId);
  assert.equal(access.level, "NONE");
  assert.ok(access.deniedBy.some((d) => d.group === DENY_GROUP));
  assert.ok(access.shareLevel !== "NONE" || access.ntfsLevel !== "NONE", "an allow exists but the deny wins");
  const deny = await prisma.securityGroup.findUniqueOrThrow({ where: { name: DENY_GROUP } });
  await removeGroupMember(deny.id, employeeId, admin);
  assert.equal((await validateResolution(ticket.resolutionCheck)).ok, true);
});

test("nested groups grant effective access transitively (department group nested in the share's Modify group)", async () => {
  const share = await prisma.fileShare.findUniqueOrThrow({ where: { name: "Finance" } });
  const member = await prisma.groupMembership.findFirstOrThrow({ where: { group: { name: "Dept-Finance" } } });
  const direct = await prisma.groupMembership.findFirst({ where: { employeeId: member.employeeId, group: { name: { startsWith: "FS-Finance" } } } });
  assert.equal(direct, null, "no direct FS-* membership");
  const access = await effectiveShareAccess(member.employeeId, share.id);
  assert.equal(access.level, "MODIFY");
  assert.ok(access.grantedVia.includes("FS-Finance-Modify"));
});

// ── 4. Hints ───────────────────────────────────────────────────────────────────

test("[12.7] hints name the actual user, device and required action; levels reveal in order and are recorded once", async () => {
  const ticket = await generate("dns_misconfigured");
  const device = await prisma.device.findUniqueOrThrow({ where: { id: ticket.affectedDeviceId! } });
  const employee = await prisma.employee.findUniqueOrThrow({ where: { id: ticket.requestingEmployeeId } });
  const hints = await getTicketHints(ticket.id);
  const text = JSON.stringify(hints);
  assert.ok(text.includes(device.hostname));
  assert.ok(text.includes(employee.displayName) || text.includes(employee.username));
  assert.match(hints.fix.join(" "), /DNS/);
  assert.ok(hints.fix.join(" ").includes(CORPORATE_DNS.split(",")[0]) || hints.verify.join(" ").includes(CORPORATE_DNS), "names the correct DNS servers");
  assert.ok(hints.powershell.includes(`Connect-Computer ${device.hostname}`));

  // Reveal tracking: in order, idempotent, redacted until revealed.
  assert.equal(await getRevealedLevels(ticket.id), 0);
  await assert.rejects(() => revealHint(ticket.id, 2, admin), /Reveal hint 1 first/);
  assert.equal(await revealHint(ticket.id, 1, admin), 1);
  assert.equal(await revealHint(ticket.id, 1, admin), 1);
  assert.equal(await prisma.hintReveal.count({ where: { ticketId: ticket.id } }), 1, "a repeated reveal isn't double-counted");
  const redacted = redactHints(hints, 1);
  assert.ok(redacted.direction);
  assert.equal(redacted.fix, undefined, "level-3 content stays hidden until revealed");
  assert.equal((await prisma.hintReveal.findFirstOrThrow({ where: { ticketId: ticket.id } })).sessionId, sessionId);
  await solveTicket(ticket, admin);
  await runLifecycleSweep();
});

// ── 5. Queue ───────────────────────────────────────────────────────────────────

test("[12.9] status ordering: Open, Assigned, Reopened, In Progress, Resolved, Pending User, Pending Vendor, Closed — then priority, then oldest", () => {
  assert.deepEqual([...STATUS_ORDER], ["NEW", "ASSIGNED", "REOPENED", "IN_PROGRESS", "RESOLVED", "PENDING_USER", "PENDING_APPROVAL", "PENDING_VENDOR", "CLOSED"]);
  const t = (status: string, priority: string, minute: number) => ({ status, priority, createdAt: new Date(2026, 0, 1, 0, minute), key: `${status}/${priority}/${minute}` });
  const shuffled = [
    t("CLOSED", "P1", 1),
    t("PENDING_VENDOR", "P1", 1),
    t("RESOLVED", "P1", 1),
    t("NEW", "P3", 1),
    t("NEW", "P1", 5),
    t("NEW", "P1", 2),
    t("IN_PROGRESS", "P2", 1),
    t("REOPENED", "P4", 1),
    t("PENDING_USER", "P1", 1),
    t("ASSIGNED", "P4", 1),
  ];
  assert.deepEqual(
    sortTickets(shuffled).map((x) => x.key),
    ["NEW/P1/2", "NEW/P1/5", "NEW/P3/1", "ASSIGNED/P4/1", "REOPENED/P4/1", "IN_PROGRESS/P2/1", "RESOLVED/P1/1", "PENDING_USER/P1/1", "PENDING_VENDOR/P1/1", "CLOSED/P1/1"]
  );
});

test("the backend queue is returned in the shared order and supports priority/category/requester/technician filters", async () => {
  const queue = await listTicketQueue({ status: QUEUE_FILTERS.ALL });
  for (let i = 1; i < queue.length; i++) assert.ok(compareTickets(queue[i - 1], queue[i]) <= 0, "sorted by the shared comparator");
  const sample = queue.find((t) => t.status !== "CLOSED")!;
  for (const t of await listTicketQueue({ priority: sample.priority })) assert.equal(t.priority, sample.priority);
  for (const t of await listTicketQueue({ category: sample.category })) assert.equal(t.category, sample.category);
  for (const t of await listTicketQueue({ requestingEmployeeId: sample.requestingEmployeeId })) assert.equal(t.requestingEmployeeId, sample.requestingEmployeeId);
  for (const t of await listTicketQueue({ assignedTechnicianId: "unassigned" })) assert.equal(t.assignedTechnicianId, null);
  for (const t of await listTicketQueue({ q: sample.requestingEmployee.displayName })) assert.ok(t.requestingEmployee.displayName.includes(sample.requestingEmployee.displayName) || t.shortDescription.includes(sample.requestingEmployee.displayName));
});

// ── 6/7. Adaptive arrivals ──────────────────────────────────────────────────────

test("[12.10] arrival frequency depends on workload mode and the actionable backlog", () => {
  const mid = () => 0.5;
  for (const d of DIFFICULTIES) {
    const s = DEFAULT_WORKLOAD[d];
    const empty = arrivalDelaySeconds(s, 0, mid)!;
    const low = arrivalDelaySeconds(s, 1, mid)!;
    const target = arrivalDelaySeconds(s, s.targetBacklog[0], mid)!;
    const high = arrivalDelaySeconds(s, s.targetBacklog[1] + 2, mid)!;
    assert.ok(empty >= s.emptyQueueIntervalSec[0] && empty <= s.emptyQueueIntervalSec[1], `${d}: empty queue uses the fast interval`);
    assert.ok(low < target, `${d}: below target arrives faster`);
    assert.ok(target >= s.normalIntervalSec[0] && target <= s.normalIntervalSec[1], `${d}: in the target band uses the normal interval`);
    assert.ok(high > target, `${d}: above target slows down`);
    assert.equal(arrivalDelaySeconds(s, s.maxActionable, mid), null, `${d}: nothing arrives at the cap`);
  }
  // Same backlog, harder mode → faster arrivals; plus the spec's default table.
  for (const backlog of [0, 3]) {
    const [e, m, h] = DIFFICULTIES.map((d) => arrivalDelaySeconds(DEFAULT_WORKLOAD[d], backlog, mid)!);
    assert.ok(e > m && m > h, `backlog ${backlog}: Easy ${e}s > Medium ${m}s > Hard ${h}s`);
  }
  assert.deepEqual(
    DIFFICULTIES.map((d) => [DEFAULT_WORKLOAD[d].initialTickets, DEFAULT_WORKLOAD[d].normalIntervalSec, DEFAULT_WORKLOAD[d].emptyQueueIntervalSec, DEFAULT_WORKLOAD[d].targetBacklog]),
    [
      [5, [300, 480], [60, 120], [3, 6]],
      [8, [120, 240], [20, 45], [6, 12]],
      [12, [30, 90], [5, 15], [12, 25]],
    ]
  );
  // Deterministic for a given seed.
  const a = createRng(99), b = createRng(99);
  assert.deepEqual([a.next(), a.next(), a.next()], [b.next(), b.next(), b.next()]);
});

test("difficulty shapes scenario complexity: Easy never draws advanced multi-fault scenarios; Hard does", () => {
  assert.equal(DEFAULT_WORKLOAD.EASY.tierWeights.ADVANCED, 0);
  assert.ok(DEFAULT_WORKLOAD.HARD.tierWeights.ADVANCED > DEFAULT_WORKLOAD.MEDIUM.tierWeights.ADVANCED);
  assert.ok(SCENARIOS.some((s) => s.tier === "ADVANCED" && s.multiStep));
});

test("server-side arrivals: schedule persisted on the session, generated when due, adapted to the backlog", async () => {
  await prisma.simulationSession.update({ where: { id: sessionId }, data: { nextArrivalAt: null } });
  const now = new Date();
  assert.equal(await processArrivals(now), "scheduled");
  const scheduled = (await prisma.simulationSession.findUniqueOrThrow({ where: { id: sessionId } })).nextArrivalAt!;
  assert.ok(scheduled > now, "next arrival is a persisted future timestamp");
  assert.equal(await processArrivals(now), "waiting", "not due yet → nothing generated");

  const before = await prisma.ticket.count({ where: { sessionId } });
  assert.equal(await processArrivals(new Date(scheduled.getTime() + 1)), "generated");
  assert.equal(await prisma.ticket.count({ where: { sessionId } }), before + 1);
  const next = (await prisma.simulationSession.findUniqueOrThrow({ where: { id: sessionId } })).nextArrivalAt!;
  assert.ok(next > scheduled, "a new arrival was scheduled");
  assert.ok((await countActionable(sessionId)) >= 1);
});

test("[12.11] no duplicate scenarios: a batch doesn't repeat a scenario type, and no two active tickets target the same fault", async () => {
  const batch = await generateTicketBatch(6, system);
  assert.equal(batch.length, 6);
  assert.equal(new Set(batch.map((t) => t.scenarioId)).size, batch.length);
  const active = await prisma.ticket.findMany({ where: { archived: false, status: { notIn: ["RESOLVED", "CLOSED"] }, resolutionCheck: { not: null } } });
  const checks = active.map((t) => t.resolutionCheck);
  assert.equal(new Set(checks).size, checks.length, "no duplicate active faults");
  const busy = await busyResourceIds();
  for (const t of batch) assert.ok(busy.has(t.requestingEmployeeId) || (t.affectedDeviceId && busy.has(t.affectedDeviceId)));
  for (const t of batch) await solveTicket(t, admin);
  await runLifecycleSweep();
});

// ── 14. Automatic resolution and closure ───────────────────────────────────────

test("[14.1–14.6] fixing the issue auto-resolves; it stays Resolved (and in the default queue) for 60 s, then closes and leaves the default queue", async () => {
  const ticket = await generate("dns_misconfigured");
  const t0 = new Date();
  await setDnsServers(ticket.affectedDeviceId!, CORPORATE_DNS, admin);
  const sweep = await runLifecycleSweep(() => t0);
  assert.ok(sweep.resolved.includes(ticket.number));

  const resolved = await reload(ticket.id);
  assert.equal(resolved.status, "RESOLVED");
  assert.equal(resolved.resolvedAt!.getTime(), t0.getTime(), "exact resolution timestamp");
  assert.equal(resolved.autoCloseAt!.getTime(), t0.getTime() + AUTO_CLOSE_DELAY_MS, "persistent 60-second closure deadline");
  const note = await prisma.ticketComment.findFirstOrThrow({ where: { ticketId: ticket.id, authorType: "SYSTEM" } });
  assert.match(note.body, /Automatically resolved/);
  assert.match(note.body, /DNS/);
  assert.ok((await listTicketQueue()).some((t) => t.id === ticket.id), "Resolved stays in the default queue");

  await runLifecycleSweep(at(t0, 59_000));
  assert.equal((await reload(ticket.id)).status, "RESOLVED", "doesn't close before 60 seconds");

  await runLifecycleSweep(at(t0, 60_000));
  const closed = await reload(ticket.id);
  assert.equal(closed.status, "CLOSED");
  assert.equal(closed.closedAt!.getTime(), t0.getTime() + 60_000);
  assert.equal(closed.autoCloseAt, null);
  assert.ok(await prisma.ticketActivity.findFirst({ where: { ticketId: ticket.id, action: "AUTO_CLOSED" } }));

  assert.equal((await listTicketQueue()).some((t) => t.id === ticket.id), false, "Closed leaves the default queue");
  assert.ok((await listTicketQueue({ status: "CLOSED" })).some((t) => t.id === ticket.id), "…but is under the Closed filter");
  assert.ok((await listTicketQueue({ status: QUEUE_FILTERS.ALL })).some((t) => t.id === ticket.id), "…and under All");
});

test("[12.8] closed tickets disappear from the default queue but remain accessible through filters", async () => {
  const defaultQueue = await listTicketQueue();
  assert.equal(defaultQueue.some((t) => t.status === "CLOSED"), false);
  const closed = await listTicketQueue({ status: "CLOSED" });
  assert.ok(closed.length > 0);
  assert.ok(closed.every((t) => t.status === "CLOSED"));
});

test("[14.7] the closure countdown is a persisted server-side deadline: a separate process (a 'restarted server') closes the ticket", async () => {
  const ticket = await generate("dns_misconfigured");
  await setDnsServers(ticket.affectedDeviceId!, CORPORATE_DNS, admin);
  // Resolved 61 s ago as far as the persisted timestamps are concerned.
  await runLifecycleSweep(() => new Date(Date.now() - 61_000));
  assert.equal((await reload(ticket.id)).status, "RESOLVED");
  const script = `import { runLifecycleSweep } from "./src/server/services/ticketLifecycleService"; runLifecycleSweep().then((r) => { console.log(JSON.stringify(r)); process.exit(0); });`;
  const tsx = nodeCli("tsx", ["-e", script], { root: process.cwd() }); // node + tsx's entry point: no npx/.cmd shim
  const { stdout } = await promisify(execFile)(tsx.command, tsx.args, { cwd: process.cwd() });
  assert.ok(JSON.parse(stdout.trim().split("\n").pop()!).closed.includes(ticket.number));
  assert.equal((await reload(ticket.id)).status, "CLOSED");
});

test("[14.8–14.10] the issue recurring before closure reopens the ticket and cancels the timer; fixing it again starts a new 60 s timer", async () => {
  const ticket = await generate("dns_misconfigured");
  const deviceId = ticket.affectedDeviceId!;
  const t0 = new Date();
  await setDnsServers(deviceId, CORPORATE_DNS, admin);
  await runLifecycleSweep(() => t0);
  assert.equal((await reload(ticket.id)).status, "RESOLVED");

  await setDnsServers(deviceId, BAD_DNS, admin);
  const sweep = await runLifecycleSweep(at(t0, 30_000));
  assert.ok(sweep.reopened.includes(ticket.number));
  const reopened = await reload(ticket.id);
  assert.equal(reopened.status, "REOPENED");
  assert.equal(reopened.autoCloseAt, null, "pending closure cancelled");
  assert.equal(reopened.reopenCount, 1);
  const reason = await prisma.ticketActivity.findFirstOrThrow({ where: { ticketId: ticket.id, action: "AUTO_REOPENED" } });
  assert.match(reason.details ?? "", /DNS/);
  assert.ok((await listTicketQueue()).some((t) => t.id === ticket.id && t.status === "REOPENED"), "back in the actionable queue");

  await runLifecycleSweep(at(t0, 61_000));
  assert.equal((await reload(ticket.id)).status, "REOPENED", "the old timer doesn't close it");

  const t1 = new Date(t0.getTime() + 90_000);
  await setDnsServers(deviceId, CORPORATE_DNS, admin);
  await runLifecycleSweep(() => t1);
  const again = await reload(ticket.id);
  assert.equal(again.status, "RESOLVED");
  assert.equal(again.autoCloseAt!.getTime(), t1.getTime() + AUTO_CLOSE_DELAY_MS, "new 60-second timer");
  await runLifecycleSweep(at(t1, 60_000));
  assert.equal((await reload(ticket.id)).status, "CLOSED");
});

test("a technician manually reopening a Resolved ticket cancels its pending closure", async () => {
  const ticket = await generate("dns_misconfigured");
  await setDnsServers(ticket.affectedDeviceId!, CORPORATE_DNS, admin);
  await runLifecycleSweep();
  assert.ok((await reload(ticket.id)).autoCloseAt);
  await changeStatus(ticket.id, "REOPENED", admin);
  const reopened = await reload(ticket.id);
  assert.equal(reopened.autoCloseAt, null);
  assert.equal(reopened.reopenCount, 1);
  // The fix still holds, so the next sweep resolves it again with a fresh timer.
  const t = new Date(Date.now() + 5_000);
  await runLifecycleSweep(() => t);
  assert.equal((await reload(ticket.id)).autoCloseAt!.getTime(), t.getTime() + AUTO_CLOSE_DELAY_MS);
  await runLifecycleSweep(at(t, 60_000));
});

test("[14.11] automatic transitions are idempotent: concurrent and repeated sweeps write one activity/audit entry per transition", async () => {
  const ticket = await generate("dns_misconfigured");
  await setDnsServers(ticket.affectedDeviceId!, CORPORATE_DNS, admin);
  const t0 = new Date();
  await Promise.all([runLifecycleSweep(() => t0), runLifecycleSweep(() => t0), runLifecycleSweep(() => t0)]);
  await runLifecycleSweep(() => t0);
  const close = at(t0, 60_000);
  await Promise.all([runLifecycleSweep(close), runLifecycleSweep(close)]);
  await runLifecycleSweep(close);
  const count = (action: string) => prisma.auditEvent.count({ where: { targetId: ticket.id, action } });
  assert.equal(await count("TICKET_AUTO_RESOLVED"), 1);
  assert.equal(await count("TICKET_AUTO_CLOSED"), 1);
  assert.equal(await prisma.ticketActivity.count({ where: { ticketId: ticket.id, action: "AUTO_RESOLVED" } }), 1);
  assert.equal(await prisma.ticketActivity.count({ where: { ticketId: ticket.id, action: "AUTO_CLOSED" } }), 1);
  assert.equal(await prisma.ticketComment.count({ where: { ticketId: ticket.id, authorType: "SYSTEM" } }), 1);
});

test("never closes unless the conditions still pass at closing time; legacy Resolved tickets get a countdown", async () => {
  const ticket = await generate("dns_misconfigured");
  await setDnsServers(ticket.affectedDeviceId!, CORPORATE_DNS, admin);
  const t0 = new Date();
  await runLifecycleSweep(() => t0);
  await setDnsServers(ticket.affectedDeviceId!, BAD_DNS, admin);
  await runLifecycleSweep(at(t0, 60_000));
  assert.equal((await reload(ticket.id)).status, "REOPENED", "regressed → reopened, not closed");
  await solveTicket(ticket, admin);
  await runLifecycleSweep();

  // A ticket resolved before the feature existed (no autoCloseAt) starts a countdown.
  const legacy = await generate("dns_misconfigured");
  await setDnsServers(legacy.affectedDeviceId!, CORPORATE_DNS, admin);
  await prisma.ticket.update({ where: { id: legacy.id }, data: { status: "RESOLVED", resolvedAt: new Date(Date.now() - 3_600_000), autoCloseAt: null } });
  const t1 = new Date();
  await runLifecycleSweep(() => t1);
  assert.equal((await reload(legacy.id)).autoCloseAt!.getTime(), t1.getTime() + AUTO_CLOSE_DELAY_MS);
  await runLifecycleSweep(at(t1, 60_000));
  assert.equal((await reload(legacy.id)).status, "CLOSED");
});

test("an admin action made through any API route triggers resolution validation without a manual check", async () => {
  const ticket = await generate("dns_misconfigured");
  const handler = withApiErrors(async (req: Request) => {
    assert.equal(req.method, "POST");
    await setDnsServers(ticket.affectedDeviceId!, CORPORATE_DNS, admin);
    const { NextResponse } = await import("next/server");
    return NextResponse.json({ ok: true });
  });
  await handler(new Request("http://localhost/api/devices/x/actions", { method: "POST" }));
  assert.equal((await reload(ticket.id)).status, "RESOLVED", "resolved before the response returned");
});

// ── 8/9. Desktop shell ─────────────────────────────────────────────────────────

test("[12.13] one taskbar click restores and focuses an app; clicking never minimizes it", () => {
  const store = useWindowStore;
  store.setState({ windows: [], nextZ: 10, startMenuOpen: false });
  store.getState().openApp("active-directory", "Active Directory Users and Computers");
  store.getState().openApp("service-desk", "Service Desk");
  const id = (appId: string) => store.getState().windows.find((w) => w.appId === appId)!.id;
  const top = () => store.getState().windows.filter((w) => !w.minimized).sort((a, b) => b.zIndex - a.zIndex)[0]?.appId;

  store.getState().minimizeWindow(id("active-directory"));
  store.getState().activateFromTaskbar(id("active-directory"));
  assert.equal(store.getState().windows.find((w) => w.appId === "active-directory")!.minimized, false, "restored in one click");
  assert.equal(top(), "active-directory", "and focused");

  store.getState().activateFromTaskbar(id("service-desk"));
  assert.equal(top(), "service-desk", "a window behind another is raised in one click");
  store.getState().activateFromTaskbar(id("service-desk"));
  store.getState().activateFromTaskbar(id("service-desk"));
  assert.equal(store.getState().windows.find((w) => w.appId === "service-desk")!.minimized, false, "repeated clicks never minimize");
  assert.equal(top(), "service-desk");

  // The title-bar minimize button still works.
  store.getState().minimizeWindow(id("service-desk"));
  assert.equal(store.getState().windows.find((w) => w.appId === "service-desk")!.minimized, true);
});

test("[12.12] a minimized window stays mounted (hidden), so ADUC keeps its selected employee and other state", () => {
  const store = useWindowStore;
  store.setState({ windows: [], nextZ: 10, startMenuOpen: false });
  store.getState().openApp("active-directory", "Active Directory Users and Computers");
  const win = store.getState().windows[0];
  store.getState().minimizeWindow(win.id);
  const minimized = store.getState().windows[0];
  // Render the window as the desktop does, with app content standing in for ADUC's
  // selected-user pane: it must still be in the tree (just hidden), not unmounted.
  const html = renderToStaticMarkup(createElement(Window, { win: minimized } as WindowProps, createElement("div", { "data-selected-employee": "emp-123" }, "Selected: Jane Doe")));
  assert.match(html, /data-selected-employee="emp-123"/);
  assert.match(html, /visibility:hidden/);
  assert.match(html, /data-minimized="true"/);
  store.getState().activateFromTaskbar(minimized.id);
  const restored = renderToStaticMarkup(createElement(Window, { win: store.getState().windows[0] } as WindowProps, createElement("div", { "data-selected-employee": "emp-123" })));
  assert.doesNotMatch(restored, /visibility:hidden/);
});

// ── 10/11. Sessions and statistics ─────────────────────────────────────────────

test("[12.15 / 14.12] session statistics reflect recorded actions, automatic resolutions and closures", async () => {
  const fresh = await startSession(admin, { difficulty: "EASY", seed: 777, initialTickets: 0 });
  sessionId = fresh.session.id;
  const a = await generate("dns_misconfigured");
  const b = await generate("device_offline");
  const c = await generate("printer_offline");

  await revealHint(a.id, 1, admin);
  await revealHint(a.id, 2, admin);
  await assert.rejects(() => changeStatus(c.id, "RESOLVED", admin), /Cannot resolve/); // a failed attempt
  await solveTicket(a, admin);
  await solveTicket(b, admin);
  const t0 = new Date();
  await runLifecycleSweep(() => t0);
  await runLifecycleSweep(at(t0, 60_000));

  const stats = await computeSessionStats(sessionId, new Date(t0.getTime() + 61_000));
  assert.equal(stats.session.difficulty, "EASY");
  assert.equal(stats.productivity.received, 3);
  assert.equal(stats.productivity.resolved, 2);
  assert.equal(stats.productivity.closed, 2);
  assert.equal(stats.productivity.unresolved, 1);
  assert.equal(stats.troubleshooting.hintsUsed, 2);
  assert.deepEqual(stats.troubleshooting.hintsByLevel, { 1: 1, 2: 1, 3: 0 });
  assert.equal(stats.troubleshooting.resolvedWithoutHints, 1);
  assert.equal(stats.troubleshooting.failedAttempts, 1);
  assert.equal(stats.tickets.length, 3);
  const outcomeA = stats.tickets.find((t) => t.id === a.id)!;
  assert.deepEqual(outcomeA.hintLevels.sort(), [1, 2]);
  assert.ok(outcomeA.resolutionMs !== null && outcomeA.resolutionMs >= 0);
  assert.equal(stats.tickets.find((t) => t.id === c.id)!.resolvedAt, null);
  // Achievements are only awarded when the data supports them.
  assert.equal(stats.achievements.some((x) => x.id === "accuracy"), false, "there was a failed attempt");
  assert.equal(stats.achievements.some((x) => x.id === "no-hints"), false, "hints were used");
  // A session this short isn't graded, and says why, rather than awarding an unearned A.
  assert.equal(stats.performance.score, null);
  assert.match(stats.performance.unscoredReason ?? "", /shorter than 10 active minutes/);
  const throughput = stats.performance.components.find((c) => c.name === "Throughput")!;
  assert.match(throughput.detail, /2 resolved of \d+ reasonably achievable/);
});

test("pausing stops arrivals; resuming shifts the schedule by the paused time", async () => {
  await processArrivals(new Date());
  const before = (await prisma.simulationSession.findUniqueOrThrow({ where: { id: sessionId } })).nextArrivalAt!;
  await pauseSession(admin);
  const count = await prisma.ticket.count({ where: { sessionId } });
  assert.equal(await processArrivals(new Date(before.getTime() + 3_600_000)), "no-session");
  assert.equal(await prisma.ticket.count({ where: { sessionId } }), count);
  await resumeSession(admin);
  const after = (await prisma.simulationSession.findUniqueOrThrow({ where: { id: sessionId } })).nextArrivalAt!;
  assert.ok(after >= before);
});

test("[12.14] ending a session stops ticket generation and freezes its tickets", async () => {
  const stats = await endSession(admin);
  assert.equal(stats.session.status, "ENDED");
  const ended = await prisma.simulationSession.findUniqueOrThrow({ where: { id: sessionId } });
  assert.equal(ended.status, "ENDED");
  assert.ok(ended.endedAt && ended.summaryJson);
  assert.equal(ended.nextArrivalAt, null);
  assert.equal(await getActiveSimulationSession(), null);

  const count = await prisma.ticket.count();
  assert.equal(await processArrivals(new Date(Date.now() + 86_400_000)), "no-session");
  assert.equal(await prisma.ticket.count(), count, "no tickets generated after End Session");
  await assert.rejects(() => endSession(admin), /no running simulation session/);

  // The open ticket in the ended session is frozen: fixing it later doesn't change results.
  const open = await prisma.ticket.findFirstOrThrow({ where: { sessionId, status: { notIn: ["RESOLVED", "CLOSED"] } } });
  await solveTicket(open, admin);
  await runLifecycleSweep();
  assert.notEqual((await reload(open.id)).status, "RESOLVED");
});

test("detailed results: every ticket's outcome and full history, admin actions and SLA — frozen at the session's end", async () => {
  const details = await getSessionDetails(sessionId);
  assert.equal(details.tickets.length, 3);
  const byScenario = (title: RegExp) => details.tickets.find((t) => title.test(t.scenario))!;
  const dns = byScenario(/DNS/i);
  assert.deepEqual(dns.hintLevels.sort(), [1, 2]);
  assert.equal(dns.timeline.filter((e) => e.kind === "hint").length, 2);
  assert.ok(dns.timeline.some((e) => e.kind === "attempt" && /automatic resolution verified/.test(e.title)));
  assert.ok(dns.timeline.some((e) => e.kind === "note" && e.title === "employee message"));
  assert.ok(dns.timeline.every((e, i, all) => i === 0 || all[i - 1].at <= e.at), "chronological");
  assert.ok(dns.resolvedAt);
  // (Its closure was driven by a simulated clock 60 s ahead — after the session's real end
  // time — so the frozen record correctly doesn't count it as closed within the session.)
  assert.equal(dns.closedAt, null);
  const printer = byScenario(/printer/i);
  assert.equal(printer.failedAttempts, 1);
  assert.ok(printer.timeline.some((e) => e.kind === "attempt" && e.tone === "bad"));
  assert.equal(printer.resolvedAt, null);
  assert.ok(details.adminActions.length > 0 && details.adminActions.every((a) => a.actor === admin.displayName));
  assert.ok(details.adminActions.some((a) => /DNS|NETWORK/i.test(a.action)));
  assert.equal(details.actionCounts.reduce((n, c) => n + c.count, 0), details.adminActions.length);
  assert.equal(details.slaByPriority.reduce((n, p) => n + p.met + p.breached + p.pending, 0), 3);

  // Activity added after the session ended doesn't change its record.
  await addComment(printer.id, { authorType: "TECHNICIAN", authorName: admin.displayName, body: "late note after the session ended", visibility: "INTERNAL" }, admin);
  const again = await getSessionDetails(sessionId);
  assert.equal(again.tickets.find((t) => t.id === printer.id)!.timeline.length, printer.timeline.length);
});

test("[12.16] starting a new session preserves historical results; only one session is active at a time", async () => {
  const endedId = sessionId;
  const frozen = await getSessionResults(endedId);
  const next = await startSession(admin, { difficulty: "HARD", seed: 31337, initialTickets: 2 });
  sessionId = next.session.id;
  assert.equal(next.generated.count, 2);

  const old = await prisma.simulationSession.findUniqueOrThrow({ where: { id: endedId } });
  assert.equal(old.status, "ENDED");
  const again = await getSessionResults(endedId);
  assert.deepEqual({ ...again, previous: [] }, { ...frozen, previous: [] }, "frozen results unchanged");
  assert.ok(await prisma.ticket.count({ where: { sessionId: endedId } }) >= 3, "old tickets kept");
  assert.ok((await listSessions()).some((s) => s.id === endedId));
  assert.equal(await prisma.simulationSession.count({ where: { status: { in: ["ACTIVE", "PAUSED"] } } }), 1);

  // Starting another while one runs finalizes the running one first.
  const third = await startSession(admin, { difficulty: "MEDIUM", seed: 5, initialTickets: 0 });
  assert.equal((await prisma.simulationSession.findUniqueOrThrow({ where: { id: sessionId } })).status, "ENDED");
  assert.equal(await prisma.simulationSession.count({ where: { status: { in: ["ACTIVE", "PAUSED"] } } }), 1);
  assert.ok((await computeSessionStats(third.session.id)).previous.some((p) => p.id === endedId), "comparison with previous sessions");
  sessionId = third.session.id;
});

test("ticket attachments: upload, list, download, type/size limits, removal; activity logged", async () => {
  const { addAttachment, listAttachments, getAttachment, deleteAttachment, sanitizeFileName } = await import("../src/server/services/attachmentService");
  const admin = await prisma.operator.findUniqueOrThrow({ where: { username: primaryAdmin().username } });
  const ticket = await prisma.ticket.findFirstOrThrow({ orderBy: { createdAt: "desc" } });
  const bytes = new TextEncoder().encode("2026-11-02 08:14 Event 7034 Print Spooler terminated\n");
  const a = await addAttachment(ticket.id, { name: "C:\\Users\\me\\spooler.log", bytes }, admin);
  assert.equal(a.fileName, "spooler.log");
  assert.equal(a.contentType, "text/plain");
  assert.deepEqual((await listAttachments(ticket.id)).map((x) => x.fileName), ["spooler.log"]);
  assert.equal(Buffer.from((await getAttachment(ticket.id, a.id))!.data).toString(), new TextDecoder().decode(bytes));
  await assert.rejects(addAttachment(ticket.id, { name: "evil.html", bytes }, admin), /not allowed/);
  await assert.rejects(addAttachment(ticket.id, { name: "big.zip", bytes: new Uint8Array(2 * 1024 * 1024 + 1) }, admin), /limit is 2 MB/);
  assert.equal(sanitizeFileName("../../etc/<x>.txt"), "_x_.txt");
  await assert.rejects(addAttachment(ticket.id, { name: "README", bytes }, admin), /not allowed/);
  assert.ok(await prisma.ticketActivity.findFirst({ where: { ticketId: ticket.id, action: "Attachment added" } }));
  await deleteAttachment(ticket.id, a.id, admin);
  assert.equal((await listAttachments(ticket.id)).length, 0);
});
