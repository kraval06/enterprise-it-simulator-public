/**
 * Named to run last: it starts many sessions, which clears the seed's open tickets that
 * older suites read from.
 *
 * Major incidents, Device Manager and drivers, technician mistakes, hardware repairs,
 * scenario variety and requester exclusion. Real services over the throwaway test
 * database; the five acceptance scenarios from the spec are at the end.
 */
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { PrismaClient, type Operator, type Ticket } from "@prisma/client";
import { SCENARIOS, getScenario } from "../src/server/scenarios/definitions";
import { diversityFactor, generateScenarioTicket, orderScenarios } from "../src/server/scenarios/engine";
import { incidentTemplates } from "../src/server/scenarios/incidents";
import { INCIDENT_POLICY, addInvestigationNote, getMajorIncident, identifyRootCause, listMajorIncidents, maybeStartMajorIncident, publishCommunication, setIncidentStatus, startMajorIncident, syncMajorIncidents, takeOwnership, notificationsFor } from "../src/server/services/majorIncidentService";
import { validateResolution } from "../src/server/services/resolutionValidator";
import { getTicketHints } from "../src/server/services/ticketHintService";
import { AUTO_CLOSE_DELAY_MS, runLifecycleSweep } from "../src/server/services/ticketLifecycleService";
import { applyInfraFix, ensureInfrastructure, FLAP_MS, outageState, renewCertificate, setInfraServiceRunning, syncInfrastructure } from "../src/server/services/infrastructureService";
import { startSession, auditRequesterConflicts } from "../src/server/services/simulationService";
import { computeSessionStats } from "../src/server/services/sessionStatsService";
import { processAdminActions } from "../src/server/services/mistakeService";
import { setAdEnabled } from "../src/server/services/employeeService";
import { addGroupMember, removeGroupMember } from "../src/server/services/groupService";
import { restartDevice, setDnsServers, setNetworkAdapter, setServiceStatus } from "../src/server/services/deviceService";
import { installDriverPackage, listDriverPackages, listDrivers, rollBackDriver, updateDriver, ensureDrivers, setDriverEnabled } from "../src/server/services/driverService";
import { createWorkOrder, ensureHardware, getHardware, listSpareParts, orderPart, partsForWorkOrder, performOnSiteRepair, receiveDueParts, recordDiagnosis, replacePrinterSupply, reservePart, runHardwareDiagnostics, verifyRepair, assetLifecycle, cancelWorkOrder } from "../src/server/services/hardwareService";
import { evaluateRemoteAccess } from "../src/server/services/remoteAccessService";
import { runCommand } from "../src/server/services/commandService";
import { explorerView } from "../src/server/services/workstationService";
import { buildSituation } from "../src/server/services/employeeChat/situation";
import { sendMessageToRequester } from "../src/server/services/employeeConversationService";
import { excludedRequesterIds, employeeIdForOperator } from "../src/server/services/requesterPolicy";
import { generateTicketBatch } from "../src/server/services/ticketGeneratorService";
import { processArrivals, ensureSystemOperator } from "../src/lib/ticketGeneratorScheduler";
import { ACTION_RISK, riskOf } from "../src/lib/adminRisk";
import { DEVICE_CATEGORIES } from "../src/lib/driverCatalog";
import { MODEL_PROFILES, modelsWithoutPart, partFits } from "../src/lib/hardwareProfiles";
import { createRng } from "../src/lib/rng";
import { FILE_SHARES } from "../src/server/scenarios/referenceData";
import { effectiveGroupIds, effectiveShareAccess } from "../src/server/services/fileShareService";
import { solveTicket } from "./helpers/solveTicket";
import { primaryAdmin } from "../src/server/services/administratorAccount";

const prisma = new PrismaClient();
let admin: Operator;
let system: Operator;
let sessionId: string;

const fresh = async (difficulty: "EASY" | "MEDIUM" | "HARD" = "MEDIUM") => {
  sessionId = (await startSession(admin, { difficulty, seed: 90210, initialTickets: 0 })).session.id;
};
// A fixed seed per call (not the clock), so the people and devices a run picks can be reproduced.
let generated = 0;
async function generate(id: string): Promise<Ticket> {
  const t = await generateScenarioTicket({ actor: system, sessionId, scenarioIds: [id], rng: createRng(5000 + ++generated) });
  assert.ok(t, `${id} produced a ticket`);
  return t!;
}
const reload = (id: string) => prisma.ticket.findUniqueOrThrow({ where: { id } });
const resource = (name: string) => prisma.networkResource.findUniqueOrThrow({ where: { name }, include: { services: true, certificates: true, events: { orderBy: { timestamp: "desc" } } } });
const dataOf = (t: Ticket) => JSON.parse(t.scenarioDataJson!) as Record<string, string>;
const anyDevice = (where: object = {}) => prisma.device.findFirstOrThrow({ where: { retired: false, onlineStatus: "ONLINE", assignedEmployeeId: { not: null }, assignedEmployee: { employmentStatus: "ACTIVE" }, ...where }, orderBy: { hostname: "desc" } });

/** A fitting part with stock. Stock persists across tests, so order one if it has run out. */
async function stockedPart(workOrderId: string) {
  const fitting = (await partsForWorkOrder(workOrderId)).find((p) => p.fits)!;
  if (fitting.available > 0) return fitting;
  await orderPart(fitting.id, admin);
  await receiveDueParts(new Date(Date.now() + 3_600_000));
  return (await partsForWorkOrder(workOrderId)).find((p) => p.id === fitting.id)!;
}

before(async () => {
  admin = await prisma.operator.findUniqueOrThrow({ where: { username: primaryAdmin().username } });
  system = await ensureSystemOperator();
  await ensureInfrastructure();
});
beforeEach(() => fresh());
after(() => prisma.$disconnect());

// ── Scenario library ────────────────────────────────────────────────────────────

test("at least 100 distinct scenarios, each with hints and an employee view of their own", () => {
  const ids = new Set(SCENARIOS.map((s) => s.id));
  assert.equal(ids.size, SCENARIOS.length);
  assert.ok(SCENARIOS.length + incidentTemplates().length >= 100, `${SCENARIOS.length} + ${incidentTemplates().length}`);
  assert.ok(SCENARIOS.length >= 100, `${SCENARIOS.length} random-arrival scenarios`);
  for (const area of ["Account Management", "Microsoft 365", "Windows", "Network", "Printing", "Hardware", "Drivers", "Security", "Group Policy", "Device Management"]) {
    assert.ok(SCENARIOS.some((s) => s.category === area), `category ${area}`);
  }
});

test("the same symptom has several different root causes", () => {
  const bySymptom = new Map<string, string[]>();
  for (const s of SCENARIOS) if (s.symptom) bySymptom.set(s.symptom, [...(bySymptom.get(s.symptom) ?? []), s.id]);
  assert.ok((bySymptom.get("outlook_prompts") ?? []).length >= 2);
  assert.ok((bySymptom.get("no_network") ?? []).length >= 5);
  assert.ok((bySymptom.get("cant_print") ?? []).length >= 4);
  assert.ok((bySymptom.get("touchpad_broken") ?? []).length >= 2);
});

test("employee descriptions don't give away the root cause or the fix", async () => {
  for (const s of SCENARIOS.filter((x) => x.guide)) {
    let t = await generateScenarioTicket({ actor: system, sessionId, scenarioIds: [s.id], rng: createRng(s.id.length) });
    if (!t) {
      // The queue is holding what it needs. A new session repairs everything.
      await fresh();
      t = await generateScenarioTicket({ actor: system, sessionId, scenarioIds: [s.id], rng: createRng(s.id.length) });
    }
    assert.ok(t, s.id);
    const blob = `${t.shortDescription} ${t.description}`.toLowerCase();
    assert.doesNotMatch(blob, /\bgroup policy\b|\bou\b|code \d\d|blocker|\bsmart\b|\bgpo\b/, `${s.id}: ${blob}`);
  }
});

test("drive-map GPO targeting: never picks someone who also holds the Read group (the fault couldn't take effect)", async (ctx) => {
  // Someone in both their department's Modify chain and its Read group (Read approved earlier, say) keeps the
  // drive when the item is retargeted to Read: the engine rejects that fault, and the scenario used to fail with
  // it instead of choosing someone else. Here every team but one gets that extra membership.
  const rejected: string[] = [];
  ctx.mock.method(console, "warn", (msg: unknown) => {
    if (String(msg).includes("fs_gpo_targeting_wrong")) rejected.push(String(msg));
  });
  const shares = FILE_SHARES.filter((d) => d.department && d.letter);
  let produced = 0;
  for (const kept of shares) {
    await fresh();
    const added: { employeeId: string; groupId: string }[] = [];
    try {
      for (const def of shares.filter((d) => d !== kept)) {
        const share = await prisma.fileShare.findFirstOrThrow({ where: { OR: [{ key: def.name }, { name: def.name }] } });
        const read = await prisma.securityGroup.findUniqueOrThrow({ where: { name: `FS-${def.name}-Read` } });
        const members = await prisma.employee.findMany({ where: { deletedAt: null, groupMemberships: { some: { group: { name: def.department! } }, none: { groupId: read.id } } }, select: { id: true } });
        for (const m of members) {
          if ((await effectiveShareAccess(m.id, share.id)).level !== "MODIFY") continue;
          await prisma.groupMembership.create({ data: { employeeId: m.id, groupId: read.id } });
          added.push({ employeeId: m.id, groupId: read.id });
        }
      }
      assert.ok(added.length > 0);
      // A team can have nobody available at all (computers offline after earlier suites): that's a null, not a rejection.
      const t = await generateScenarioTicket({ actor: system, sessionId, scenarioIds: ["fs_gpo_targeting_wrong"], rng: createRng(7) });
      if (!t) continue;
      produced++;
      const d = dataOf(t);
      assert.equal(d.share, kept.name, "the target comes from the team without the extra Read membership");
      assert.ok(!(await effectiveGroupIds(d.employeeId)).has((await prisma.securityGroup.findUniqueOrThrow({ where: { name: d.readGroup } })).id));
      assert.equal((await validateResolution(t.resolutionCheck)).ok, false, "the fault took effect");
    } finally {
      for (const a of added) await prisma.groupMembership.deleteMany({ where: a });
    }
  }
  assert.deepEqual(rejected, [], "the fault was never applied to someone it couldn't affect");
  assert.ok(produced > 0, "at least one team had someone to pick");
});

test("diversity: recently used scenarios and categories are damped, but nothing is removed", () => {
  const a = SCENARIOS[0];
  const history = { scenarioIds: [a.id], categories: [a.category, a.category, a.category] };
  assert.ok(diversityFactor(a, history) < 0.05);
  assert.ok(diversityFactor(SCENARIOS.find((s) => s.category !== a.category)!, history) === 1);
  const counts = new Map<string, number>();
  const rng = createRng(1234);
  const recent: string[] = [];
  const cats: string[] = [];
  for (let i = 0; i < 300; i++) {
    const [pick] = orderScenarios(rng, { BASIC: 3, INTERMEDIATE: 3, ADVANCED: 1 }, SCENARIOS, { scenarioIds: recent, categories: cats });
    counts.set(pick.id, (counts.get(pick.id) ?? 0) + 1);
    recent.unshift(pick.id);
    cats.unshift(pick.category);
  }
  assert.ok(counts.size >= 70, `saw ${counts.size} different scenarios in 300 tickets`);
  assert.ok(Math.max(...counts.values()) <= 15, "nothing dominates");
  // Consecutive repeats are rare.
  const repeats = recent.filter((id, i) => id === recent[i + 1]).length;
  assert.ok(repeats <= 2, `${repeats} back-to-back repeats`);
});

test("every new scenario's hints name real resources at all three levels", async () => {
  for (const id of ["outlook_profile_corrupt", "hw_battery_worn", "wifi_driver_missing", "printer_toner"]) {
    const t = await generate(id);
    const h = await getTicketHints(t.id);
    assert.ok(h.direction && h.diagnosis.length && h.fix.length && h.verify.length, id);
    assert.doesNotMatch(JSON.stringify(h), /\{(host|name|driver|printer)\}/, `${id}: no unfilled placeholder`);
  }
});

// ── Major incidents ────────────────────────────────────────────────────────────

test("incidents: no root cause until identified; correct cause reveals it, a wrong one doesn't", async () => {
  const inc = await startMajorIncident({ sessionId, actor: system, templateId: "mi_dns_outage", ticketCount: 3, blocker: false, seed: 5 });
  assert.ok(inc);
  const seen = await getMajorIncident(inc!.id);
  assert.equal(seen.status, "INVESTIGATING");
  assert.equal(seen.rootCause, null);
  assert.equal(JSON.stringify(seen).includes("rootCheck"), false);
  assert.equal(JSON.stringify(seen).includes("MRTA-DNS"), false, "nothing leaks the server");
  assert.equal(seen.tickets.length, 3);
  assert.equal(new Set(seen.tickets.map((t) => t.requestingEmployee.id)).size, 3, "one ticket per employee");

  const wrong = await resource("MRTA-FS01");
  const r1 = await identifyRootCause(inc!.id, { resourceId: wrong.id, component: "LanmanServer" }, admin);
  assert.equal(r1.correct, false);
  assert.equal((await getMajorIncident(inc!.id)).rootCause, null);

  const dns = await resource("MRTA-DNS01");
  const r2 = await identifyRootCause(inc!.id, { resourceId: dns.id, component: "DNS" }, admin);
  assert.equal(r2.correct, true);
  const after = await getMajorIncident(inc!.id);
  assert.equal(after.status, "IDENTIFIED");
  assert.match(after.rootCause!, /DNS/);
});

test("incidents: status machine refuses a Resolve while checks fail; moves to Monitoring by itself", async () => {
  const inc = (await startMajorIncident({ sessionId, actor: system, templateId: "mi_vpn_service", ticketCount: 2, seed: 6 }))!;
  await assert.rejects(setIncidentStatus(inc.id, "RESOLVED", admin), /can't be resolved yet/);
  await assert.rejects(setIncidentStatus(inc.id, "CLOSED", admin), /Resolve the incident/);
  await assert.rejects(setIncidentStatus(inc.id, "MITIGATING", admin), /Identify/);
  const gw = await resource("MRTA-VPN-GW01");
  await identifyRootCause(inc.id, { resourceId: gw.id, component: "IKEEXT" }, admin);
  await setIncidentStatus(inc.id, "MITIGATING", admin);
  await setInfraServiceRunning(gw.services[0].id, true, admin);
  await syncMajorIncidents();
  assert.equal((await getMajorIncident(inc.id)).status, "MONITORING");
  await setInfraServiceRunning(gw.services[0].id, false, admin);
  await syncMajorIncidents();
  const back = await getMajorIncident(inc.id);
  assert.equal(back.status, "IDENTIFIED");
  assert.equal(back.recurrences, 1);
  await setInfraServiceRunning(gw.services[0].id, true, admin);
  await syncMajorIncidents();
  await setIncidentStatus(inc.id, "RESOLVED", admin);
  await setIncidentStatus(inc.id, "CLOSED", admin);
  assert.equal((await getMajorIncident(inc.id)).status, "CLOSED");
});

test("incidents: root cause can be documented after restoration (Monitoring deadlock regression)", async () => {
  // 1-2. Generate an incident and fix its fault without recording a root cause.
  const inc = (await startMajorIncident({ sessionId, actor: system, templateId: "mi_vpn_service", ticketCount: 3, blocker: false, seed: 31 }))!;
  const ticketIds = (await prisma.ticket.findMany({ where: { majorIncidentId: inc.id }, select: { id: true } })).map((t) => t.id);
  const gw = await resource("MRTA-VPN-GW01");
  await setInfraServiceRunning(gw.services[0].id, true, admin);
  // 3-4. Related tickets resolve on their own; the sweep moves the incident to Monitoring.
  await runLifecycleSweep();
  for (const tid of ticketIds) assert.equal((await reload(tid)).status, "RESOLVED");
  await syncMajorIncidents();
  const monitoring = await getMajorIncident(inc.id);
  assert.equal(monitoring.status, "MONITORING");
  assert.equal(monitoring.closure.restored, true);
  assert.equal(monitoring.closure.rootCauseDocumented, false);
  assert.equal(monitoring.closure.canResolve, false);
  const updatesBefore = monitoring.updates.length;
  // 5-6. Resolving asks for the root cause.
  await assert.rejects(setIncidentStatus(inc.id, "RESOLVED", admin), /Record the root cause/);
  // 7. Entering it now works, and Monitoring is kept.
  const r = await identifyRootCause(inc.id, { resourceId: gw.id, component: "IKEEXT", explanation: "IKEEXT was stopped" }, admin);
  assert.equal(r.correct, true);
  const documented = await getMajorIncident(inc.id);
  assert.equal(documented.status, "MONITORING", "documenting doesn't move it backwards");
  assert.equal(documented.closure.canResolve, true);
  // 8. Resolve.
  await setIncidentStatus(inc.id, "RESOLVED", admin);
  const done = await getMajorIncident(inc.id);
  assert.equal(done.status, "RESOLVED");
  // 9. History preserved.
  assert.ok(done.updates.length >= updatesBefore + 2, "earlier timeline kept, new entries appended");
  for (const tid of ticketIds) assert.ok(["RESOLVED", "CLOSED"].includes((await reload(tid)).status));
  assert.ok(await prisma.auditEvent.count({ where: { targetId: inc.id, action: "MAJOR_INCIDENT_ROOT_CAUSE" } }));
});

test("incidents: root cause edits keep the status; resolved/closed records can be completed", async () => {
  const inc = (await startMajorIncident({ sessionId, actor: system, templateId: "mi_vpn_service", ticketCount: 2, blocker: false, seed: 32 }))!;
  const gw = await resource("MRTA-VPN-GW01");
  await identifyRootCause(inc.id, { resourceId: gw.id, component: "IKEEXT" }, admin);
  await setIncidentStatus(inc.id, "MITIGATING", admin);
  await identifyRootCause(inc.id, { resourceId: gw.id, component: "IKEEXT", explanation: "service crashed after patching" }, admin);
  const m = await getMajorIncident(inc.id);
  assert.equal(m.status, "MITIGATING", "an edit during Mitigating doesn't reset it to Identified");
  assert.match(m.identifiedCause!, /patching/);
  assert.ok(await prisma.auditEvent.count({ where: { targetId: inc.id, action: "MAJOR_INCIDENT_ROOT_CAUSE_EDIT" } }));
  // A wrong claim never replaces a correct record.
  const fs = await resource("MRTA-FS01");
  assert.equal((await identifyRootCause(inc.id, { resourceId: fs.id, component: "LanmanServer" }, admin)).correct, false);
  assert.match((await getMajorIncident(inc.id)).identifiedCause!, /IKEEXT/);
  await assert.rejects(setIncidentStatus(inc.id, "CLOSED", admin), /Resolve the incident/);
  await assert.rejects(setIncidentStatus(inc.id, "MITIGATING", admin), /already/);
  await setInfraServiceRunning(gw.services[0].id, true, admin);
  await syncMajorIncidents();
  await setIncidentStatus(inc.id, "RESOLVED", admin);
  await setIncidentStatus(inc.id, "CLOSED", admin);
  await assert.rejects(setIncidentStatus(inc.id, "RESOLVED", admin), /can't move from closed/);

  // A record left without documentation by the old bug (or a session restart) can be completed.
  const legacy = (await startMajorIncident({ sessionId, actor: system, templateId: "mi_vpn_service", ticketCount: 1, blocker: false, seed: 33 }))!;
  await setInfraServiceRunning(gw.services[0].id, true, admin);
  await prisma.majorIncident.update({ where: { id: legacy.id }, data: { status: "CLOSED", closedAt: new Date(), resolvedAt: new Date() } });
  const closedAt = (await prisma.majorIncident.findUniqueOrThrow({ where: { id: legacy.id } })).closedAt;
  assert.equal((await identifyRootCause(legacy.id, { resourceId: gw.id, component: "IKEEXT" }, admin)).correct, true);
  const fixed = await prisma.majorIncident.findUniqueOrThrow({ where: { id: legacy.id } });
  assert.equal(fixed.status, "CLOSED");
  assert.deepEqual(fixed.closedAt, closedAt, "timestamps preserved");
  assert.ok(fixed.identifiedAt);
});

test("incidents: a service whose real problem isn't fixed falls over again", async () => {
  const inc = (await startMajorIncident({ sessionId, actor: system, templateId: "mi_fileserver_outage", ticketCount: 2, blocker: true, seed: 7 }))!;
  const fs = await resource("MRTA-FS01");
  const svc = fs.services.find((s) => s.name === "LanmanServer")!;
  assert.ok(svc.blocker);
  await setInfraServiceRunning(svc.id, true, admin);
  assert.equal((await validateResolution(inc.rootCheck)).ok, false, "still has the blocker");
  await syncInfrastructure(new Date(Date.now() + FLAP_MS + 1000));
  assert.equal((await prisma.infraService.findUniqueOrThrow({ where: { id: svc.id } })).status, "Stopped");
  const wrongFix = await applyInfraFix(fs.id, "restore-zone-file", admin);
  assert.equal(wrongFix.changed, false);
  assert.equal((await applyInfraFix(fs.id, "clear-log-volume", admin)).changed, true);
  await setInfraServiceRunning(svc.id, true, admin);
  assert.equal((await validateResolution(inc.rootCheck)).ok, true);
});

test("incidents: tickets with an independent fault stay open after the root cause is fixed", async () => {
  const inc = (await startMajorIncident({ sessionId, actor: system, templateId: "mi_vpn_service", ticketCount: 3, independentChance: 1, seed: 8 }))!;
  const gw = await resource("MRTA-VPN-GW01");
  await identifyRootCause(inc.id, { resourceId: gw.id, component: "IKEEXT" }, admin);
  await setInfraServiceRunning(gw.services[0].id, true, admin);
  await syncMajorIncidents();
  await setIncidentStatus(inc.id, "RESOLVED", admin);
  const view = await getMajorIncident(inc.id);
  const withDevice = view.tickets.filter((t) => t.affectedDevice);
  assert.ok(withDevice.length);
  for (const t of withDevice) assert.notEqual(t.status, "RESOLVED", `${t.number} still has its own fault`);
  const full = await reload(withDevice[0].id);
  const hints = await getTicketHints(full.id);
  assert.ok(hints.fix.some((f) => /its own problem/.test(f)));
});

test("incidents: only the failing resource is down; each change lands in the history", async () => {
  const inc = (await startMajorIncident({ sessionId, actor: system, templateId: "mi_vpn_service", ticketCount: 2, seed: 13 }))!;
  const state = await outageState();
  assert.equal(state.vpnDown, true);
  for (const quiet of [state.dnsDown, state.dhcpDown, state.printServerDown, state.authDown, state.exchangeDown]) assert.equal(quiet, false);
  assert.deepEqual(state.downFileServers, []);
  const gw = await resource("MRTA-VPN-GW01");
  await addInvestigationNote(inc.id, "Users can't connect.", admin);
  await identifyRootCause(inc.id, { resourceId: gw.id, component: "IKEEXT" }, admin);
  const kinds = (await getMajorIncident(inc.id)).updates.map((u) => u.kind);
  assert.ok(kinds.includes("NOTE"));
  assert.ok(kinds.includes("STATUS"));
});

test("incidents: communications notify the affected and comment on tickets; employees refer to them", async () => {
  const inc = (await startMajorIncident({ sessionId, actor: system, templateId: "mi_northyard_switch", ticketCount: 2, seed: 9 }))!;
  const before = await getMajorIncident(inc.id);
  const { recipients } = await publishCommunication(inc.id, "We're investigating the North Yard network.", admin);
  assert.equal(recipients, before.affectedEmployees);
  const person = before.tickets[0].requestingEmployee.id;
  assert.ok((await notificationsFor(person)).some((n) => /North Yard/.test(n.body)));
  const outsider = await prisma.employee.findFirstOrThrow({ where: { officeLocation: { not: "North Yard Operations Facility" } } });
  assert.equal((await notificationsFor(outsider.id)).length, 0);
  const comments = await prisma.ticketComment.findMany({ where: { ticketId: before.tickets[0].id, visibility: "CUSTOMER", body: { contains: inc.number } } });
  assert.equal(comments.length, 1);
  const sw = await resource("NorthYard-SW01");
  await identifyRootCause(inc.id, { resourceId: sw.id, component: "Uplink" }, admin);
  const s = await buildSituation(before.tickets[0].id);
  assert.equal(s.incident?.number, inc.number);
  assert.equal(s.fixed, false);
  await takeOwnership(inc.id, admin);
  await addInvestigationNote(inc.id, "Checked the switch.", admin);
  assert.equal((await getMajorIncident(inc.id)).ownerName, admin.displayName);
});

test("incidents: one at a time, within the difficulty's budget; none too early", async () => {
  const session = await prisma.simulationSession.findUniqueOrThrow({ where: { id: sessionId } });
  assert.equal(await maybeStartMajorIncident(system, () => 0), null, "not in the first few arrivals");
  await prisma.simulationSession.update({ where: { id: session.id }, data: { generatedCount: 10 } });
  const first = await maybeStartMajorIncident(system, () => 0.001);
  assert.ok(first);
  assert.equal(await maybeStartMajorIncident(system, () => 0.001), null, "one concurrent");
  assert.ok(INCIDENT_POLICY.EASY.chance < INCIDENT_POLICY.MEDIUM.chance && INCIDENT_POLICY.MEDIUM.chance < INCIDENT_POLICY.HARD.chance);
  assert.equal((await listMajorIncidents({ open: true })).length, 1);
});

test("every incident template starts, has real evidence and can be solved", async () => {
  for (const t of incidentTemplates()) {
    await fresh();
    const inc = await startMajorIncident({ sessionId, actor: system, templateId: t.id, ticketCount: 2, blocker: true, seed: t.id.length });
    assert.ok(inc, t.id);
    const tickets = await prisma.ticket.findMany({ where: { majorIncidentId: inc!.id } });
    assert.ok(tickets.length >= 1, t.id);
    assert.equal((await validateResolution(inc!.rootCheck)).ok, false, t.id);
    const h = await getTicketHints(tickets[0].id);
    assert.ok(h.fix.length && h.diagnosis.length, t.id);
    assert.equal(h.tool.appId, "network-admin");
    await solveTicket({ resolutionCheck: inc!.rootCheck }, admin);
    assert.equal((await validateResolution(inc!.rootCheck)).ok, true, t.id);
    await runLifecycleSweep();
    assert.equal((await reload(tickets[0].id)).status, "RESOLVED", t.id);
  }
});

test("outage effects come from the server state: DNS, shares, updates, deployments, sign-in", async () => {
  const inc = (await startMajorIncident({ sessionId, actor: system, templateId: "mi_dns_outage", ticketCount: 1, blocker: false, seed: 11 }))!;
  assert.equal((await outageState()).dnsDown, true);
  const device = await anyDevice();
  const ns = await runCommand("nslookup MRTA-FS01", { actor: admin, currentHostname: device.hostname });
  assert.match(ns.output, /timed out/);
  assert.match((await runCommand("Test-NetConnection MRTA-DNS01 -Port 53", { actor: admin, currentHostname: null })).output, /TcpTestSucceeded : False/);
  assert.match((await runCommand("ping MRTA-DNS01", { actor: admin, currentHostname: null })).output, /Reply from/);
  assert.match((await runCommand("Get-InfraService MRTA-DNS02", { actor: admin, currentHostname: null })).output, /Stopped/);
  assert.equal((await explorerView(device.id)).shares.length, 0);
  await solveTicket({ resolutionCheck: inc.rootCheck }, admin);
  assert.match((await runCommand("nslookup MRTA-FS01", { actor: admin, currentHostname: device.hostname })).output, /Name:\s+MRTA-FS01/);
  assert.ok((await explorerView(device.id)).shares.length > 0);
});

test("expired certificates are detected and renewed", async () => {
  const inc = (await startMajorIncident({ sessionId, actor: system, templateId: "mi_vpn_cert", ticketCount: 1, seed: 12 }))!;
  const gw = await resource("MRTA-VPN-GW01");
  assert.ok(gw.certificates[0].expiresAt < new Date());
  assert.match((await runCommand("Get-InfraCertificate MRTA-VPN-GW01", { actor: admin, currentHostname: null })).output, /EXPIRED/);
  await renewCertificate(gw.certificates[0].id, admin);
  assert.equal((await validateResolution(inc.rootCheck)).ok, true);
});

// ── Device Manager and drivers ─────────────────────────────────────────────────

test("Device Manager is built from each model's own hardware, in all the categories", async () => {
  const laptops = await prisma.device.findMany({ where: { deviceType: "WINDOWS_LAPTOP", retired: false, asset: { isNot: null } }, include: { asset: true }, take: 40 });
  const a = laptops.find((d) => d.asset?.model === "ThinkPad T14")!;
  const b = laptops.find((d) => d.asset?.model !== "ThinkPad T14" && d.asset?.model !== "Latitude 5440")!;
  assert.ok(a && b);
  await ensureDrivers(a.id);
  await ensureDrivers(b.id);
  const [ra, rb] = await Promise.all([listDrivers(a.id), listDrivers(b.id)]);
  assert.notDeepEqual(ra.map((d) => d.friendlyName).sort(), rb.map((d) => d.friendlyName).sort());
  const classes = new Set(ra.map((d) => d.deviceClass));
  for (const c of ["Display", "Net", "Bluetooth", "DiskDrive", "Storage", "AudioEndpoint", "Keyboard", "Mouse", "Monitor", "USB", "Camera", "Battery", "HID", "System"]) assert.ok(classes.has(c), c);
  assert.ok(DEVICE_CATEGORIES.every((c) => c.label));
  const desktop = await prisma.device.findFirstOrThrow({ where: { deviceType: "WINDOWS_DESKTOP", retired: false } });
  await ensureDrivers(desktop.id);
  assert.equal((await listDrivers(desktop.id)).some((d) => d.deviceClass === "Battery"), false);
  const row = ra.find((d) => d.deviceClass === "Net")!;
  assert.ok(row.manufacturer && row.hardwareId && row.instanceId);
});

test("drivers: a package for other hardware is refused; a defective one reports its code and rolls back", async () => {
  const device = await anyDevice({ deviceType: "WINDOWS_DESKTOP" });
  await ensureDrivers(device.id);
  const net = (await listDrivers(device.id)).find((d) => d.deviceClass === "Net" && d.id)!;
  const packages = await listDriverPackages(device.id, net.id!);
  const wrong = packages.find((p) => !p.compatible)!;
  await assert.rejects(installDriverPackage(device.id, net.id!, wrong.id, admin), /not intended|compatible/);
  const failed = await prisma.auditEvent.findFirst({ where: { action: "DEVICE_DRIVER_INSTALL_FAILED", targetId: device.id } });
  assert.ok(failed && !failed.success);
  const good = (await listDrivers(device.id)).find((d) => d.id === net.id)!;
  assert.equal(good.problemCode, 0, "nothing changed");
  const bad = packages.find((p) => p.compatible && /Code 10/.test(p.known ?? ""))!;
  await installDriverPackage(device.id, net.id!, bad.id, admin);
  assert.equal((await listDrivers(device.id)).find((d) => d.id === net.id)!.problemCode, 10);
  assert.equal((await prisma.device.findUniqueOrThrow({ where: { id: device.id } })).onlineStatus, "OFFLINE", "a desktop with a dead NIC goes offline");
  const access = await evaluateRemoteAccess(device.id, admin, "rdp");
  assert.equal(access.ok, false);
  assert.equal(access.outOfBandAvailable, true, "no dead end");
  await rollBackDriver(device.id, net.id!, admin);
  assert.equal((await prisma.device.findUniqueOrThrow({ where: { id: device.id } })).onlineStatus, "ONLINE");
});

test("drivers: a driver that needs a restart isn't active until the computer restarts", async () => {
  const t = await generate("audio_driver_outdated");
  const { deviceId, driverId } = dataOf(t);
  const msg = await updateDriver(deviceId, driverId, admin);
  assert.match(msg, /Restart/);
  assert.equal((await validateResolution(t.resolutionCheck)).ok, false);
  assert.ok((await listDrivers(deviceId)).find((d) => d.id === driverId)!.pendingVersion);
  await restartDevice(deviceId, admin);
  assert.equal((await validateResolution(t.resolutionCheck)).ok, true);
});

test("a disabled adapter shows Code 22 and has a recovery path", async () => {
  const device = await anyDevice({ deviceType: "WINDOWS_DESKTOP" });
  await setNetworkAdapter(device.id, { ethernetEnabled: false, wifiEnabled: false }, admin);
  await ensureDrivers(device.id);
  const net = (await listDrivers(device.id)).find((d) => d.deviceClass === "Net")!;
  assert.equal(net.problemCode, 22);
  assert.equal((await evaluateRemoteAccess(device.id, admin, "oob")).ok, true);
  await setDriverEnabled(device.id, net.id!, true, admin);
  assert.equal((await prisma.device.findUniqueOrThrow({ where: { id: device.id } })).onlineStatus, "ONLINE");
});

// ── Mistakes ───────────────────────────────────────────────────────────────────

test("risk table: the dangerous actions are high risk, and looking around is nothing", () => {
  assert.equal(riskOf("DISABLE_AD_ACCOUNT"), "HIGH");
  assert.equal(riskOf("DEVICE_NETWORK_ADAPTER"), "HIGH");
  assert.equal(riskOf("DEVICE_RESTART"), "MEDIUM");
  assert.equal(riskOf("VIEW_ANYTHING"), "LOW");
  assert.ok(Object.keys(ACTION_RISK).length > 20);
});

test("legitimate work isn't a mistake: acting on what a ticket is about", async () => {
  const t = await generate("account_lockout");
  await solveTicket(t, admin);
  assert.deepEqual(await processAdminActions(new Date(Date.now() + 1000)), []);
  const stats = await computeSessionStats(sessionId);
  assert.equal(stats.operations!.mistakes.incorrectActions, 0);
});

test("an action that fails or changes nothing isn't punished", async () => {
  const device = await anyDevice({ deviceType: "WINDOWS_DESKTOP" });
  await ensureDrivers(device.id);
  const net = (await listDrivers(device.id)).find((d) => d.deviceClass === "Net" && d.id)!;
  const wrong = (await listDriverPackages(device.id, net.id!)).find((p) => !p.compatible)!;
  await installDriverPackage(device.id, net.id!, wrong.id, admin).catch(() => undefined);
  assert.deepEqual(await processAdminActions(new Date(Date.now() + 1000)), []);
});

test("wrong group removal raises one real ticket that's fixed by reversing it; no duplicates", async () => {
  const membership = await prisma.groupMembership.findFirstOrThrow({ where: { employee: { employmentStatus: "ACTIVE", department: { name: "Finance" } }, group: { name: { startsWith: "Dept-" } } } });
  const check = `group_member:${membership.employeeId}:${membership.groupId}`;
  // Earlier work can leave a closed ticket with this very check: the dept_group_missing scenario uses it, and earlier
  // suites start sessions without a fixed seed, so sometimes they pick this employee. That's history, not a duplicate,
  // and it mustn't stop the new ticket. Plant one so this case is exercised on every run, not only by chance.
  await prisma.ticket.create({ data: { number: `INC6${Date.now().toString().slice(-6)}`, type: "INC", shortDescription: "Earlier group ticket", description: "x", category: "Account Management", priority: "P3", impact: "Low", urgency: "Low", source: "PHONE", status: "CLOSED", requestingEmployeeId: membership.employeeId, resolutionCheck: check, scenarioId: "dept_group_missing", sessionId, slaDeadline: new Date() } });
  const earlier = new Set((await prisma.ticket.findMany({ where: { resolutionCheck: check }, select: { id: true } })).map((t) => t.id));
  await removeGroupMember(membership.groupId, membership.employeeId, admin);
  const [m] = await processAdminActions(new Date(Date.now() + 1000));
  assert.equal(m.kind, "REQUIRED_GROUP_REMOVED");
  assert.equal(m.severity, "RECOVERABLE");
  const ticket = await reload(m.secondaryTicketId!);
  assert.equal(ticket.requestingEmployeeId, membership.employeeId);
  assert.equal((await validateResolution(ticket.resolutionCheck)).ok, false);
  const hints = await getTicketHints(ticket.id);
  assert.match(hints.note!, /Audit Log/);
  assert.equal(ticket.resolutionCheck, check);
  const raised = await prisma.ticket.findMany({ where: { resolutionCheck: check, archived: false, id: { notIn: [...earlier] } }, select: { id: true } });
  assert.deepEqual(raised.map((t) => t.id), [ticket.id], "exactly one new ticket for this change");
  assert.deepEqual(await processAdminActions(new Date(Date.now() + 1500)), [], "a second pass raises nothing more");
  assert.equal(await prisma.ticket.count({ where: { resolutionCheck: check, archived: false, status: { notIn: ["RESOLVED", "CLOSED"] } } }), 1, "one open ticket");
  await addGroupMember(membership.groupId, membership.employeeId, admin);
  await processAdminActions(new Date(Date.now() + 2000));
  await runLifecycleSweep();
  assert.equal((await reload(ticket.id)).status, "RESOLVED");
  const after = await prisma.technicianMistake.findUniqueOrThrow({ where: { id: m.id } });
  assert.ok(after.correctedAt && after.downtimeMs > 0);
});

test("unnecessary access is recorded without a ticket, and a DNS change or adapter disable raises one", async () => {
  const e = await prisma.employee.findFirstOrThrow({ where: { employmentStatus: "ACTIVE", department: { name: "Legal and Compliance" } } });
  const group = await prisma.securityGroup.findFirstOrThrow({ where: { name: "Domain Admins" } });
  if (await prisma.groupMembership.findUnique({ where: { employeeId_groupId: { employeeId: e.id, groupId: group.id } } })) return;
  await addGroupMember(group.id, e.id, admin);
  const device = await anyDevice({ deviceType: "WINDOWS_LAPTOP", assignedEmployee: { department: { name: "Operations" } } });
  await setDnsServers(device.id, "8.8.8.8,8.8.4.4", admin);
  const out = await processAdminActions(new Date(Date.now() + 1000));
  const grant = out.find((m) => m.kind === "UNNECESSARY_ACCESS")!;
  assert.equal(grant.severity, "SERIOUS");
  assert.equal(grant.secondaryTicketId, null);
  const dns = out.find((m) => m.kind === "DNS_CHANGED")!;
  assert.ok(dns.secondaryTicketId);
  await removeGroupMember(group.id, e.id, admin);
  await setDnsServers(device.id, "10.10.1.10,10.10.1.11", admin);
  await processAdminActions(new Date(Date.now() + 2000));
  const stats = await computeSessionStats(sessionId);
  assert.equal(stats.operations!.mistakes.unnecessaryGrants, 1);
  assert.equal(stats.operations!.mistakes.corrected, 2);
});

test("restarting and stopping the wrong thing are judged by what's actually true", async () => {
  const device = await anyDevice({ deviceType: "WINDOWS_DESKTOP", services: { some: { serviceName: "Spooler", status: "Running" } } });
  await restartDevice(device.id, admin);
  await setServiceStatus(device.id, "Spooler", "Stopped", admin);
  const out = await processAdminActions(new Date(Date.now() + 1000));
  assert.ok(out.find((m) => m.kind === "WRONG_DEVICE_RESTART" && m.severity === "MINOR" && m.correctedAt));
  const stop = out.find((m) => m.kind === "SERVICE_STOPPED")!;
  assert.ok(stop.secondaryTicketId);
  await setServiceStatus(device.id, "Spooler", "Running", admin);
});

test("diagnostics and looking around are never mistakes", async () => {
  const device = await anyDevice({ deviceType: "WINDOWS_DESKTOP" });
  await runHardwareDiagnostics(device.id, admin);
  await runCommand("ipconfig /all", { actor: admin, currentHostname: device.hostname });
  await runCommand("Get-InfraService MRTA-DNS01", { actor: admin, currentHostname: null });
  await listDrivers(device.id);
  await explorerView(device.id);
  assert.deepEqual(await processAdminActions(new Date(Date.now() + 1000)), []);
  assert.equal((await computeSessionStats(sessionId)).operations!.mistakes.incorrectActions, 0);
});

test("a mistake on the technician's own account never makes them the requester", async () => {
  const me = (await employeeIdForOperator(admin))!;
  const m = await prisma.groupMembership.findFirst({ where: { employeeId: me, group: { name: { startsWith: "Dept-" } } } });
  if (m) await removeGroupMember(m.groupId, me, admin);
  const device = await prisma.device.findFirst({ where: { assignedEmployeeId: me, retired: false } });
  if (device) await setDnsServers(device.id, "8.8.8.8,8.8.4.4", admin);
  await processAdminActions(new Date(Date.now() + 1000));
  assert.equal(await prisma.ticket.count({ where: { sessionId, requestingEmployeeId: me } }), 0);
  if (m) await addGroupMember(m.groupId, me, admin);
  if (device) await setDnsServers(device.id, "10.10.1.10,10.10.1.11", admin);
});

test("generator and system actions are never mistakes", async () => {
  const t = await generate("device_offline");
  void t;
  assert.deepEqual(await processAdminActions(new Date(Date.now() + 1000)), []);
});

test("a mistake's penalty scales with difficulty and shrinks when corrected", async () => {
  const { MISTAKE_POINTS, CORRECTED_FACTOR } = await import("../src/lib/adminRisk");
  assert.ok(MISTAKE_POINTS.HARD.SERIOUS > MISTAKE_POINTS.EASY.SERIOUS);
  assert.ok(CORRECTED_FACTOR < 1);
});

// ── Hardware ───────────────────────────────────────────────────────────────────

test("no hardware scenario can land on a computer with no spare for that part", async () => {
  // Soldered memory has no spare: this is the one real gap, and scenarios must avoid it.
  assert.deepEqual(modelsWithoutPart("RAM"), ["Latitude 7420"]);
  for (const kind of ["BATTERY", "SSD", "FAN", "KEYBOARD", "ETHERNET", "AUDIO", "USB_PORT", "DISPLAY", "TOUCHPAD", "WEBCAM", "WIFI", "CHARGER"] as const) assert.deepEqual(modelsWithoutPart(kind), [], kind);
  for (let i = 0; i < 25; i++) {
    const t = await generate("hw_ram_fault");
    const device = await prisma.device.findUniqueOrThrow({ where: { id: t.affectedDeviceId! }, include: { asset: true } });
    assert.notEqual(device.asset?.model, "Latitude 7420");
    await fresh();
  }
});

test("every model's parts: an incompatible install is refused", async () => {
  assert.ok(MODEL_PROFILES.length >= 8);
  const t = await generate("hw_battery_worn");
  const { deviceId } = dataOf(t);
  await runHardwareDiagnostics(deviceId, admin);
  const wo = await createWorkOrder({ deviceId, ticketId: t.id, componentKind: "BATTERY", faultDescription: "Short battery life" }, admin);
  await assert.rejects(reservePart(wo.id, (await listSpareParts())[0].id, admin), /Record the diagnosis/);
  await recordDiagnosis(wo.id, "Health 21%", admin);
  const parts = await partsForWorkOrder(wo.id);
  const wrong = parts.find((p) => !p.fits)!;
  const stockBefore = wrong.quantity;
  await assert.rejects(reservePart(wo.id, wrong.id, admin), /Incompatible/);
  assert.equal((await prisma.sparePart.findUniqueOrThrow({ where: { id: wrong.id } })).quantity, stockBefore);
  assert.equal(partFits({ kind: "SSD", compatibleModels: "*", spec: "NVMe M.2 2230" }, { kind: "SSD", spec: "NVMe M.2 2280", partNumber: "x" }, "ThinkPad T14").fits, false);
});

test("a part with no stock leaves the work order Awaiting Parts until it arrives; stock moves only on real use", async () => {
  const device = await anyDevice({ deviceType: "WINDOWS_LAPTOP", asset: { is: { model: "ProBook 450 G9" } } });
  await ensureHardware(device.id);
  const wo = await createWorkOrder({ deviceId: device.id, componentKind: "BATTERY", faultDescription: "Won't hold charge" }, admin);
  await runHardwareDiagnostics(device.id, admin);
  await recordDiagnosis(wo.id, "See diagnostics", admin);
  const fitting = (await partsForWorkOrder(wo.id)).find((p) => p.fits)!;
  // Seeded out of stock, but earlier tests may have ordered or received some: start from empty.
  await prisma.sparePart.update({ where: { id: fitting.id }, data: { quantity: 0, reserved: 0, onOrderQty: 0, expectedAt: null } });
  const part = (await partsForWorkOrder(wo.id)).find((p) => p.id === fitting.id)!;
  assert.equal(part.quantity, 0, "this one starts out of stock");
  await assert.rejects(reservePart(wo.id, part.id, admin), /out of stock/);
  assert.equal((await prisma.repairWorkOrder.findUniqueOrThrow({ where: { id: wo.id } })).status, "AWAITING_PARTS");
  await orderPart(part.id, admin);
  await receiveDueParts(new Date(Date.now() + 3_600_000));
  await reservePart(wo.id, part.id, admin);
  const held = await prisma.sparePart.findUniqueOrThrow({ where: { id: part.id } });
  assert.equal(held.quantity, 2);
  assert.equal(held.reserved, 1);
  await cancelWorkOrder(wo.id, admin);
  const released = await prisma.sparePart.findUniqueOrThrow({ where: { id: part.id } });
  assert.equal(released.quantity, 2, "cancelling never consumes it");
  assert.equal(released.reserved, 0);
});

test("replacing the wrong component uses the part, doesn't fix it, and verification says so", async () => {
  const t = await generate("hw_keyboard");
  const { deviceId } = dataOf(t);
  await runHardwareDiagnostics(deviceId, admin);
  const wo = await createWorkOrder({ deviceId, ticketId: t.id, componentKind: "SSD", faultDescription: "Guessing" }, admin);
  await recordDiagnosis(wo.id, "Guess", admin);
  const part = await stockedPart(wo.id);
  await reservePart(wo.id, part.id, admin);
  await performOnSiteRepair(wo.id, admin);
  assert.equal((await prisma.sparePart.findUniqueOrThrow({ where: { id: part.id } })).quantity, part.quantity - 1);
  const v = await verifyRepair(wo.id, admin);
  assert.equal(v.passed, false);
  assert.equal((await validateResolution(t.resolutionCheck)).ok, false);
  const stored = await prisma.repairWorkOrder.findUniqueOrThrow({ where: { id: wo.id } });
  assert.equal(stored.misdiagnosed, true);
  assert.equal(stored.status, "AWAITING_DIAGNOSIS");
});

test("dust is serviced, not replaced; a dead fan needs a part", async () => {
  const t = await generate("hw_overheat_dust");
  await solveTicket(t, admin);
  assert.equal((await validateResolution(t.resolutionCheck)).ok, true);
  const dead = await generate("hw_fan_dead");
  const { deviceId } = dataOf(dead);
  await runHardwareDiagnostics(deviceId, admin);
  const wo = await createWorkOrder({ deviceId, componentKind: "FAN", repairType: "SERVICE", faultDescription: "Clean it" }, admin);
  await recordDiagnosis(wo.id, "Try cleaning", admin);
  await performOnSiteRepair(wo.id, admin);
  assert.equal((await verifyRepair(wo.id, admin)).passed, false);
  assert.equal((await validateResolution(dead.resolutionCheck)).ok, false);
});

test("physical repairs have no Remote Desktop path, and a printer supply really consumes stock", async () => {
  const fs = await import("node:fs/promises");
  const session = await fs.readFile("src/components/apps/remote-desktop/HardwareDiagnosticsApp.tsx", "utf8");
  assert.doesNotMatch(session, /performOnSite|\/repair|\/reserve/, "the remote app is read-only");
  const t = await generate("printer_toner");
  const { printerId } = dataOf(t);
  const printer = await prisma.printer.findUniqueOrThrow({ where: { id: printerId } });
  const part = await prisma.sparePart.findFirstOrThrow({ where: { kind: "PRINTER_TONER", compatibleModels: printer.model } });
  await replacePrinterSupply(printerId, "toner", admin);
  assert.equal((await prisma.sparePart.findUniqueOrThrow({ where: { id: part.id } })).quantity, part.quantity - 1);
  await assert.rejects(replacePrinterSupply(printerId, "toner", admin), /wouldn't help/);
});

test("asset lifecycle: repeat failures and repair cost drive the retirement recommendation", async () => {
  const device = await anyDevice({ deviceType: "WINDOWS_LAPTOP", asset: { isNot: null } });
  const asset = await prisma.asset.findFirstOrThrow({ where: { deviceId: device.id } });
  // Earlier tests may already have repaired this laptop's keyboard (which laptop they pick varies), so count from here.
  const priorKeyboard = await prisma.repairWorkOrder.count({ where: { assetId: asset.id, componentKind: "KEYBOARD", status: "COMPLETED" } });
  const before = await assetLifecycle(asset.id);
  // With no repairs on record yet, nothing argues for retirement.
  if ((await prisma.repairWorkOrder.count({ where: { assetId: asset.id, status: "COMPLETED" } })) === 0) assert.equal(before.retirementRecommended, false);
  await ensureHardware(device.id);
  for (let i = 0; i < 2; i++) {
    await prisma.deviceComponent.update({ where: { deviceId_kind: { deviceId: device.id, kind: "KEYBOARD" } }, data: { status: "FAILED" } });
    await runHardwareDiagnostics(device.id, admin);
    const wo = await createWorkOrder({ deviceId: device.id, componentKind: "KEYBOARD", faultDescription: "keys" }, admin);
    await recordDiagnosis(wo.id, "dead keys", admin);
    const part = await stockedPart(wo.id);
    await reservePart(wo.id, part.id, admin);
    await performOnSiteRepair(wo.id, admin);
    assert.equal((await verifyRepair(wo.id, admin)).passed, true);
  }
  const lc = await assetLifecycle(asset.id);
  assert.equal(lc.repeatFailures.find((r) => r.kind === "KEYBOARD")!.count, priorKeyboard + 2);
  assert.equal(lc.retirementRecommended, true);
  assert.ok(lc.totalRepairCost > 0);
  assert.equal((await getHardware(device.id)).components.find((c) => c.kind === "KEYBOARD")!.replacements >= 2, true);
});

// ── Requester exclusion ────────────────────────────────────────────────────────

test("the signed-in technician is never a requester, from any generation path", async () => {
  const me = await employeeIdForOperator(admin);
  assert.ok(me, "the admin has a linked employee");
  const session = await prisma.simulationSession.findUniqueOrThrow({ where: { id: sessionId } });
  assert.equal(session.technicianEmployeeId, me);
  const excluded = await excludedRequesterIds(sessionId);
  assert.ok(excluded.has(me!));
  const tickets = await generateTicketBatch(30, system);
  assert.ok(tickets.length > 5);
  assert.ok(tickets.every((t) => t.requestingEmployeeId !== me));
  await prisma.simulationSession.update({ where: { id: sessionId }, data: { nextArrivalAt: new Date(0) } });
  await processArrivals(new Date());
  const inc = await startMajorIncident({ sessionId, actor: system, templateId: "mi_mail_flow", ticketCount: 8, seed: 3 });
  const ticketsAfter = await prisma.ticket.findMany({ where: { sessionId } });
  assert.ok(ticketsAfter.every((t) => t.requestingEmployeeId !== me));
  assert.ok(inc);
  assert.equal(await prisma.employee.count({ where: { id: me!, adEnabled: true } }), 1, "the account stays fully functional");
});

test("an outage can affect the technician, without a ticket or a conversation", async () => {
  const me = (await employeeIdForOperator(admin))!;
  const inc = (await startMajorIncident({ sessionId, actor: system, templateId: "mi_dns_outage", ticketCount: 3, blocker: false, seed: 4 }))!;
  const everyone = await getMajorIncident(inc.id);
  assert.ok(everyone.affectedEmployees > 10);
  await publishCommunication(inc.id, "DNS is down.", admin);
  assert.ok((await notificationsFor(me)).length >= 1);
  assert.equal(await prisma.ticket.count({ where: { majorIncidentId: inc.id, requestingEmployeeId: me } }), 0);
});

test("IT staff can be requesters; only the technician working the session is excluded", async () => {
  const staff = await prisma.groupMembership.findFirstOrThrow({ where: { group: { name: { in: ["Domain Admins", "IT-SystemAdmins", "IT-Helpdesk-L1", "IT-Helpdesk-L2"] } }, employee: { username: { not: primaryAdmin().username }, employmentStatus: "ACTIVE" } } });
  const me = await employeeIdForOperator(admin);
  const excluded = await excludedRequesterIds(sessionId);
  assert.ok(excluded.has(me!), "this technician is always excluded");
  assert.equal(excluded.has(staff.employeeId), false, "other IT staff are ordinary requesters");
});

test("two technicians: both excluded while signed in, whichever started the session", async () => {
  const tech = await prisma.operator.findUniqueOrThrow({ where: { username: "tech" } });
  const link = (await employeeIdForOperator(tech))!;
  assert.ok(link, "the technician login is linked to an employee");
  assert.equal((await excludedRequesterIds(sessionId)).has(link), false, "not signed in");
  const s = await prisma.session.create({ data: { operatorId: tech.id, expiresAt: new Date(Date.now() + 3_600_000) } });
  assert.ok((await excludedRequesterIds(sessionId)).has(link), "signed in");
  await prisma.session.delete({ where: { id: s.id } });
});

test("an empty requester pool is safe: nothing generated, nothing left behind", async () => {
  const before = await prisma.ticket.count();
  // Everyone but the excluded technician goes on leave, so nobody can raise a ticket.
  const active = await prisma.employee.findMany({ where: { employmentStatus: "ACTIVE" }, select: { id: true } });
  await prisma.employee.updateMany({ where: { id: { in: active.map((e) => e.id) } }, data: { employmentStatus: "ON_LEAVE" } });
  try {
    const t = await generateScenarioTicket({ actor: system, sessionId, rng: createRng(1) });
    assert.equal(t, null);
    assert.equal(await prisma.ticket.count(), before);
    assert.equal(await startMajorIncident({ sessionId, actor: system, templateId: "mi_dns_outage", ticketCount: 2, seed: 1 }), null);
    assert.equal((await outageState()).dnsDown, false, "the failed attempt rolled back");
  } finally {
    await prisma.employee.updateMany({ where: { id: { in: active.map((e) => e.id) } }, data: { employmentStatus: "ACTIVE" } });
  }
});

test("existing self-requested tickets leave the queue without touching history; no self-replies", async () => {
  const me = (await employeeIdForOperator(admin))!;
  const device = await prisma.device.findFirst({ where: { assignedEmployeeId: me } });
  const active = await prisma.ticket.create({ data: { number: `INC8${Date.now().toString().slice(-6)}`, type: "INC", shortDescription: "Self ticket", description: "x", category: "Windows", priority: "P3", impact: "Low", urgency: "Low", source: "SELF_SERVICE_PORTAL", requestingEmployeeId: me, resolutionCheck: `account_unlocked:${me}`, scenarioId: "account_lockout", scenarioDataJson: JSON.stringify({ employeeId: me }), sessionId, slaDeadline: new Date(Date.now() + 86_400_000), affectedDeviceId: device?.id } });
  await prisma.employee.update({ where: { id: me }, data: { adLockedOut: true } });
  const closed = await prisma.ticket.create({ data: { number: `INC7${Date.now().toString().slice(-6)}`, type: "INC", shortDescription: "Old", description: "x", category: "Windows", priority: "P3", impact: "Low", urgency: "Low", source: "PHONE", status: "CLOSED", requestingEmployeeId: me, scenarioId: "account_lockout", sessionId, slaDeadline: new Date() } });
  const reply = await sendMessageToRequester(active.id, "Hi", admin);
  assert.ok(reply.noReplyReason);
  assert.equal(reply.reply, null);
  const removed = await auditRequesterConflicts();
  assert.ok(removed >= 1);
  const a = await reload(active.id);
  assert.equal(a.archived, true);
  assert.match(a.archiveReason!, /technician/);
  const c = await reload(closed.id);
  assert.equal(c.archived, false);
  assert.equal(c.status, "CLOSED");
  assert.equal((await prisma.employee.findUniqueOrThrow({ where: { id: me } })).adLockedOut, false, "the fault was repaired");
  assert.equal(await auditRequesterConflicts(), 0);
});

// ── The five acceptance scenarios ──────────────────────────────────────────────

test("Acceptance 1: organization-wide DNS failure, one fix, all related tickets clear and close", async () => {
  const inc = (await startMajorIncident({ sessionId, actor: system, templateId: "mi_dns_outage", ticketCount: 4, blocker: true, seed: 21 }))!;
  const tickets = await prisma.ticket.findMany({ where: { majorIncidentId: inc.id } });
  assert.equal(tickets.length, 4);
  for (const t of tickets) assert.equal((await validateResolution(t.resolutionCheck)).ok, false);
  await publishCommunication(inc.id, "We're investigating reports of internal sites not loading.", admin);
  const dns1 = await resource("MRTA-DNS01");
  assert.ok(dns1.events.some((e) => /zone file/.test(e.message)), "the evidence is in the event log");
  await identifyRootCause(inc.id, { resourceId: dns1.id, component: "DNS", explanation: "nslookup times out; port 53 refused" }, admin);
  await setInfraServiceRunning(dns1.services[0].id, true, admin);
  await syncInfrastructure(new Date(Date.now() + FLAP_MS + 1000));
  assert.equal((await outageState()).dnsDown, true, "restarting alone doesn't hold: it fell over again");
  await applyInfraFix(dns1.id, "restore-zone-file", admin);
  await setInfraServiceRunning(dns1.services[0].id, true, admin);
  await setInfraServiceRunning((await resource("MRTA-DNS02")).services[0].id, true, admin);
  await syncMajorIncidents();
  assert.equal((await getMajorIncident(inc.id)).status, "MONITORING");
  await setIncidentStatus(inc.id, "RESOLVED", admin);
  for (const t of tickets) assert.equal((await reload(t.id)).status, "RESOLVED", "no per-ticket fix needed");
  const later = new Date(Date.now() + AUTO_CLOSE_DELAY_MS + 1000);
  await runLifecycleSweep(() => later);
  for (const t of tickets) assert.equal((await reload(t.id)).status, "CLOSED");
  await setIncidentStatus(inc.id, "CLOSED", admin);
  const stats = await computeSessionStats(sessionId);
  assert.equal(stats.operations!.incidents.handled, 1);
  assert.equal(stats.operations!.incidents.restored, 1);
  assert.ok(stats.operations!.incidents.employeesAffected > 50);
  assert.ok(stats.operations!.incidents.avgRestorationMs !== null);
});

test("Acceptance 2: missing network driver, recovered through the out-of-band console", async () => {
  const t = await generate("wifi_driver_missing");
  const { deviceId, driverId } = dataOf(t);
  const device = await prisma.device.findUniqueOrThrow({ where: { id: deviceId } });
  assert.equal(device.onlineStatus, "OFFLINE");
  const rdp = await evaluateRemoteAccess(deviceId, admin, "rdp");
  assert.equal(rdp.ok, false);
  assert.equal(rdp.outOfBandAvailable, true);
  assert.equal((await evaluateRemoteAccess(deviceId, admin, "oob")).ok, true);
  const row = (await listDrivers(deviceId)).find((d) => d.id === driverId)!;
  assert.equal(row.problemCode, 28);
  assert.match(row.status, /Code 28/);
  assert.ok(row.events.length >= 1, "the Properties window shows the event");
  const packages = await listDriverPackages(deviceId, driverId);
  const wrong = packages.find((p) => !p.compatible);
  if (wrong) await assert.rejects(installDriverPackage(deviceId, driverId, wrong.id, admin));
  await installDriverPackage(deviceId, driverId, packages.find((p) => p.compatible && !p.known)!.id, admin);
  assert.equal((await prisma.device.findUniqueOrThrow({ where: { id: deviceId } })).onlineStatus, "ONLINE");
  assert.equal((await evaluateRemoteAccess(deviceId, admin, "rdp")).ok, true);
  await runLifecycleSweep();
  assert.equal((await reload(t.id)).status, "RESOLVED");
});

test("Acceptance 3: wrong account disabled, secondary ticket, recovered, mistake corrected", async () => {
  const victim = await prisma.employee.findFirstOrThrow({ where: { employmentStatus: "ACTIVE", adEnabled: true, department: { name: "Procurement" } } });
  await setAdEnabled(victim.id, false, admin);
  const [m] = await processAdminActions(new Date(Date.now() + 1000));
  assert.equal(m.kind, "WRONG_ACCOUNT_DISABLED");
  assert.equal(m.risk, "HIGH");
  assert.equal(m.severity, "SERIOUS");
  const ticket = await reload(m.secondaryTicketId!);
  assert.equal(ticket.requestingEmployeeId, victim.id);
  assert.match(ticket.shortDescription, /locked out/);
  const s = await buildSituation(ticket.id);
  assert.match(s.signInError!, /disabled/);
  assert.match(s.originalReport!, /disabled/);
  let stats = await computeSessionStats(sessionId);
  assert.equal(stats.operations!.mistakes.incorrectActions, 1);
  assert.equal(stats.operations!.mistakes.highRisk, 1);
  assert.equal(stats.operations!.mistakes.secondaryTickets, 1);
  assert.equal(stats.operations!.mistakes.corrected, 0);
  const penaltyBefore = stats.operations!.mistakes.scorePenalty;
  assert.ok(penaltyBefore > 0);
  await setAdEnabled(victim.id, true, admin);
  await processAdminActions(new Date(Date.now() + 2000));
  await runLifecycleSweep();
  assert.equal((await reload(ticket.id)).status, "RESOLVED");
  stats = await computeSessionStats(sessionId);
  assert.equal(stats.operations!.mistakes.corrected, 1);
  assert.ok(stats.operations!.mistakes.scorePenalty < penaltyBefore);
});

test("Acceptance 4: battery replacement: diagnosis, part, on-site repair, verification, stock down by one", async () => {
  const t = await generate("hw_battery_worn");
  const { deviceId } = dataOf(t);
  const hw = await getHardware(deviceId);
  const battery = hw.components.find((c) => c.kind === "BATTERY")!;
  assert.equal(battery.status, "DEGRADED");
  assert.match(battery.reading, /Health 21%/);
  const diag = await runHardwareDiagnostics(deviceId, admin);
  assert.equal(diag.lines.find((l) => l.kind === "BATTERY")!.verdict, "WARNING");
  const wo = await createWorkOrder({ deviceId, ticketId: t.id, componentKind: "BATTERY", faultDescription: "Half an hour of battery" }, admin);
  assert.equal(wo.status, "AWAITING_DIAGNOSIS");
  await recordDiagnosis(wo.id, "Battery health 21%, 1180 cycles", admin);
  let part = (await partsForWorkOrder(wo.id)).find((p) => p.fits)!;
  assert.ok(part, "a part fits this laptop's model");
  if (part.available === 0) {
    await orderPart(part.id, admin);
    await receiveDueParts(new Date(Date.now() + 3_600_000));
    part = (await partsForWorkOrder(wo.id)).find((p) => p.fits)!;
  }
  await reservePart(wo.id, part.id, admin);
  assert.equal((await prisma.sparePart.findUniqueOrThrow({ where: { id: part.id } })).quantity, part.quantity, "reserving doesn't deduct");
  await assert.rejects(verifyRepair(wo.id, admin), /repair before verifying/);
  assert.equal((await validateResolution(t.resolutionCheck)).ok, false);
  await performOnSiteRepair(wo.id, admin);
  assert.equal((await prisma.sparePart.findUniqueOrThrow({ where: { id: part.id } })).quantity, part.quantity - 1, "stock down one");
  assert.equal((await validateResolution(t.resolutionCheck)).ok, false, "not resolved until verified");
  const v = await verifyRepair(wo.id, admin);
  assert.equal(v.passed, true);
  const done = await prisma.repairWorkOrder.findUniqueOrThrow({ where: { id: wo.id } });
  assert.equal(done.status, "COMPLETED");
  assert.ok(done.cost > 0);
  await runLifecycleSweep();
  assert.equal((await reload(t.id)).status, "RESOLVED");
  assert.match((await getHardware(deviceId)).components.find((c) => c.kind === "BATTERY")!.reading, /Health 100%/);
  const asset = await prisma.asset.findFirstOrThrow({ where: { deviceId } });
  assert.ok((await prisma.assetMaintenanceEvent.findMany({ where: { assetId: asset.id } })).some((e) => e.notes?.includes(done.number)));
  const stats = await computeSessionStats(sessionId);
  assert.equal(stats.operations!.repairs.completed, 1);
  assert.equal(stats.operations!.repairs.partsUsed, 1);
  assert.equal(stats.operations!.repairs.accuracy, 1);
});

test("Acceptance 5: an incorrect driver update breaks the adapter; rollback recovers it; the stats record it", async () => {
  const device = await anyDevice({ deviceType: "WINDOWS_DESKTOP", assignedEmployee: { department: { name: "Customer Service" } } });
  await ensureDrivers(device.id);
  const net = (await listDrivers(device.id)).find((d) => d.deviceClass === "Net" && d.id)!;
  const bad = (await listDriverPackages(device.id, net.id!)).find((p) => p.compatible && /Code 10/.test(p.known ?? ""))!;
  await installDriverPackage(device.id, net.id!, bad.id, admin);
  const [m] = await processAdminActions(new Date(Date.now() + 1000));
  assert.equal(m.kind, "BAD_DRIVER_INSTALLED");
  assert.equal(m.severity, "SERIOUS");
  const ticket = await reload(m.secondaryTicketId!);
  assert.equal(ticket.affectedDeviceId, device.id);
  assert.equal((await prisma.device.findUniqueOrThrow({ where: { id: device.id } })).onlineStatus, "OFFLINE");
  assert.equal((await evaluateRemoteAccess(device.id, admin, "oob")).ok, true);
  await rollBackDriver(device.id, net.id!, admin);
  assert.equal((await listDrivers(device.id)).find((d) => d.id === net.id)!.problemCode, 0);
  await processAdminActions(new Date(Date.now() + 2000));
  await runLifecycleSweep();
  assert.equal((await reload(ticket.id)).status, "RESOLVED");
  const stats = (await computeSessionStats(sessionId)).operations!.mistakes;
  assert.equal(stats.incorrectActions, 1);
  assert.equal(stats.secondaryTickets, 1);
  assert.equal(stats.corrected, 1);
  assert.ok(stats.avgRecoveryMs !== null);
  void getScenario;
});
