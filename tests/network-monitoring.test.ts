/**
 * Network Monitoring: discovery from real records, sensors that read live state, alerts
 * (acknowledge ≠ fix), recovery, topology-aware outages, thresholds, pause, retention,
 * add/remove monitoring without touching the device, tickets from alerts, and major
 * incident correlation. Runs against the throwaway test database (npm test).
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PrismaClient, type Operator } from "@prisma/client";
import { primaryAdmin } from "../src/server/services/administratorAccount";
import * as mon from "../src/server/services/monitoringService";
import { ensureReferenceData } from "../src/server/scenarios/referenceData";
import { ensureInfrastructure, setInfraServiceRunning } from "../src/server/services/infrastructureService";
import { setNetworkResourceStatus } from "../src/server/services/networkService";
import { startServer } from "../src/server/services/fileServerAdminService";
import { generateScenarioTicket } from "../src/server/scenarios/engine";
import { ensureSystemOperator } from "../src/server/services/systemOperator";
import { loadTopology } from "../src/server/services/networkTopologyService";
import { siteSwitchFor } from "../src/lib/networkTopology";
import { createRng } from "../src/lib/rng";
import { createTicket } from "../src/server/services/ticketService";

const prisma = new PrismaClient();
let admin: Operator;
let tech: Operator;
const made: string[] = [];
let clock = Date.now();
/** Each poll is a fresh minute, so every poll takes a sample. */
const poll = () => mon.pollMonitoring(new Date((clock += 61_000)), { force: true });

before(async () => {
  await ensureReferenceData();
  await ensureInfrastructure();
  admin = await prisma.operator.findUniqueOrThrow({ where: { username: primaryAdmin().username } });
  tech = await prisma.operator.findUniqueOrThrow({ where: { username: "tech" } });
  await mon.ensureMonitoring(undefined, { discoverAll: true });
  await poll();
});
after(async () => {
  await prisma.ticket.updateMany({ where: { id: { in: made } }, data: { archived: true, archivedAt: new Date(), archiveReason: "Test ticket (monitoring suite)" } });
  await prisma.majorIncident.updateMany({ where: { scenarioId: "monitoring_correlated", status: { not: "CLOSED" } }, data: { status: "CLOSED" } });
  await prisma.$disconnect();
});

const fileServer = () => prisma.networkResource.findFirstOrThrow({ where: { type: "FILE_SERVER", name: { contains: "FS01" } }, include: { services: true } });
const sensorOf = async (kind: string, targetId: string, type: string) => {
  const d = await prisma.monitorDevice.findUniqueOrThrow({ where: { kind_targetId: { kind, targetId } }, include: { sensors: true } });
  const s = d.sensors.find((x) => x.type === type);
  assert.ok(s, `${d.name} has a ${type} sensor`);
  return prisma.monitorSensor.findUniqueOrThrow({ where: { id: s!.id } });
};

test("[monitor] discovery covers every server, network device, printer and workstation, grouped from real records", async () => {
  const [resources, printers, workstations] = await Promise.all([prisma.networkResource.count(), prisma.printer.count(), prisma.device.count({ where: { retired: false, deviceType: { in: ["WINDOWS_LAPTOP", "WINDOWS_DESKTOP"] } } })]);
  const monitored = await prisma.monitorDevice.groupBy({ by: ["kind"], _count: true });
  const n = (k: string) => monitored.find((m) => m.kind === k)?._count ?? 0;
  assert.equal(n("RESOURCE"), resources);
  assert.equal(n("PRINTER"), printers);
  assert.equal(n("DEVICE"), workstations);
  const dash = await mon.monitoringDashboard(new Date(clock));
  assert.equal(dash.totals.devices, resources + printers + workstations);
  assert.equal(dash.totals.up + dash.totals.down + dash.totals.warning + dash.totals.paused + dash.totals.unknown, dash.totals.sensors);
  const groups = new Set(dash.tree.flatMap((s) => s.groups.map((g) => g.name)));
  for (const g of ["Network Infrastructure", "Servers", "Printers", "Workstations"]) assert.ok(groups.has(g), `${g} group`);

  // The file server carries the file-service sensors.
  const fs = await fileServer();
  const types = (await prisma.monitorSensor.findMany({ where: { monitorDevice: { kind: "RESOURCE", targetId: fs.id } } })).map((s) => s.type);
  for (const t of ["PING", "SMB", "SHARES", "DISK", "DNS_RECORD"]) assert.ok(types.includes(t), `file server ${t} sensor`);
  // Re-running discovery doesn't duplicate anything.
  const before = await prisma.monitorSensor.count();
  await mon.ensureMonitoring(undefined, { discoverAll: true });
  assert.equal(await prisma.monitorSensor.count(), before);
});

test("[monitor] sensors read live state: SMB stopped → Down + critical alert; acknowledging doesn't fix it; starting the service recovers it", async () => {
  const fs = await fileServer();
  const smb = fs.services.find((s) => s.name === "LanmanServer")!;
  await setInfraServiceRunning(smb.id, false, admin);
  await poll();
  const s = await sensorOf("RESOURCE", fs.id, "SMB");
  assert.equal(s.status, "DOWN");
  assert.equal((await sensorOf("RESOURCE", fs.id, "PING")).status, "UP", "the server still answers ping");
  const alert = await prisma.monitorAlert.findFirstOrThrow({ where: { sensorId: s.id, status: "ACTIVE" } });
  assert.equal(alert.severity, "CRITICAL");

  await mon.acknowledgeAlert(alert.id, "Looking at it", tech);
  await poll();
  const acked = await prisma.monitorAlert.findUniqueOrThrow({ where: { id: alert.id } });
  assert.equal(acked.status, "ACTIVE", "acknowledged, still active");
  assert.equal(acked.acknowledgedByName, tech.displayName);
  assert.equal((await sensorOf("RESOURCE", fs.id, "SMB")).status, "DOWN", "acknowledging didn't change the sensor");
  assert.ok(await prisma.auditEvent.findFirst({ where: { action: "MONITOR_ALERT_ACK", targetId: alert.id } }));

  await setInfraServiceRunning(smb.id, true, admin);
  await poll();
  assert.equal((await sensorOf("RESOURCE", fs.id, "SMB")).status, "UP");
  const recovered = await prisma.monitorAlert.findUniqueOrThrow({ where: { id: alert.id } });
  assert.equal(recovered.status, "RECOVERED");
  assert.ok(recovered.recoveredAt);
  const detail = await mon.sensorDetail(s.id, 6 * 3600_000, new Date(clock));
  assert.ok(detail.samples.some((x) => x.status === "DOWN") && detail.samples.some((x) => x.status === "UP"), "history shows the outage and the recovery");
  assert.ok(detail.lastFailedCheck);
});

test("[monitor] topology: a switch uplink failure takes down only what's behind that switch", async () => {
  const topo = await loadTopology();
  const devices = await prisma.device.findMany({ where: { retired: false, onlineStatus: "ONLINE", deviceType: { in: ["WINDOWS_LAPTOP", "WINDOWS_DESKTOP"] } }, include: { assignedEmployee: true } });
  const bySwitch = new Map<string, typeof devices>();
  for (const d of devices) {
    const sw = siteSwitchFor(d.assignedEmployee?.officeLocation);
    if (topo.byName.get(sw)) bySwitch.set(sw, [...(bySwitch.get(sw) ?? []), d]);
  }
  const [[swName, behind], [, elsewhere]] = [...bySwitch.entries()].filter(([, v]) => v.length).slice(0, 2);
  assert.ok(swName && elsewhere, "two switches with workstations");
  const sw = await prisma.networkResource.findUniqueOrThrow({ where: { name: swName }, include: { services: true } });
  const uplink = sw.services.find((s) => s.name === "Uplink")!;
  await setInfraServiceRunning(uplink.id, false, admin);
  await poll();
  assert.equal((await sensorOf("DEVICE", behind[0].id, "PING")).status, "DOWN", "a workstation behind the failed switch");
  assert.equal((await sensorOf("DEVICE", elsewhere[0].id, "PING")).status, "UP", "a workstation on another switch");
  assert.equal((await sensorOf("RESOURCE", (await fileServer()).id, "PING")).status, "UP", "the file server");
  const view = await mon.topologyView(new Date(clock));
  assert.ok(view.links.some((l) => l.from === sw.id && !l.up), "links below the switch are drawn down");
  // Workstation alerts are warnings (one PC isn't an outage).
  const ws = await prisma.monitorAlert.findFirst({ where: { targetId: behind[0].id, status: "ACTIVE" } });
  assert.equal(ws?.severity, "WARNING");
  await setInfraServiceRunning(uplink.id, true, admin);
  await poll();
  assert.equal((await sensorOf("DEVICE", behind[0].id, "PING")).status, "UP");
});

test("[monitor] thresholds, pause/resume, sample retention, and removing monitoring never deletes the device", async () => {
  const fs = await fileServer();
  const disk = await sensorOf("RESOURCE", fs.id, "DISK");
  assert.ok(disk.lastValue != null, "a real reading");
  // Percent-used sensor: a warning threshold below the current value trips it.
  await mon.setSensorThresholds(disk.id, { warn: Math.max(0, disk.lastValue! - 1), crit: 99.9 }, admin);
  await poll();
  assert.equal((await prisma.monitorSensor.findUniqueOrThrow({ where: { id: disk.id } })).status, "WARNING");
  await assert.rejects(mon.setSensorThresholds(disk.id, { warn: 50, crit: 10 }, admin), /below the critical/);
  await mon.setSensorThresholds(disk.id, { warn: 99, crit: 99.9 }, admin);
  await poll();
  assert.equal((await prisma.monitorSensor.findUniqueOrThrow({ where: { id: disk.id } })).status, "UP");

  await mon.setPaused({ sensorId: disk.id }, true, "maintenance", admin);
  await poll();
  assert.equal((await prisma.monitorSensor.findUniqueOrThrow({ where: { id: disk.id } })).status, "PAUSED");
  await mon.setPaused({ sensorId: disk.id }, false, null, admin);
  await poll();
  assert.equal((await prisma.monitorSensor.findUniqueOrThrow({ where: { id: disk.id } })).status, "UP");

  // Samples older than the retention window are pruned.
  await prisma.sensorSample.create({ data: { sensorId: disk.id, at: new Date(clock - 7 * 3600_000), value: 1, status: "UP" } });
  await poll();
  assert.equal(await prisma.sensorSample.count({ where: { sensorId: disk.id, at: { lt: new Date(clock - 6 * 3600_000 - 120_000) } } }), 0);

  const printer = await prisma.printer.findFirstOrThrow();
  const md = await prisma.monitorDevice.findUniqueOrThrow({ where: { kind_targetId: { kind: "PRINTER", targetId: printer.id } } });
  await mon.removeMonitoredDevice(md.id, admin);
  assert.ok(await prisma.printer.findUnique({ where: { id: printer.id } }), "the printer itself still exists");
  assert.ok((await mon.unmonitoredTargets()).some((t) => t.id === printer.id));
  await mon.ensureMonitoring();
  assert.equal(await prisma.monitorDevice.count({ where: { kind: "PRINTER", targetId: printer.id } }), 0, "a removed device stays removed");
  const re = await mon.addMonitoredDevice("PRINTER", printer.id, admin);
  assert.ok(re);
  await assert.rejects(mon.addMonitoredDevice("PRINTER", printer.id, admin), /already monitored/);
});

test("[monitor] configuration routes are administrator-only; acknowledge and create-ticket are open to technicians", () => {
  const src = readFileSync("src/app/api/monitoring/route.ts", "utf8");
  const ackIdx = src.indexOf('action === "ack" || action === "ticket"');
  const adminIdx = src.indexOf('requireOperator("ADMIN")');
  const switchIdx = src.indexOf("switch (action)");
  assert.ok(ackIdx > 0 && adminIdx > ackIdx && switchIdx > adminIdx, "every configuration action runs after requireOperator(\"ADMIN\")");
  for (const a of ["discover", "add-device", "remove-device", "add-sensor", "remove-sensor", "pause", "thresholds"]) assert.ok(src.indexOf(`"${a}"`) > adminIdx, `${a} is behind the admin check`);
});

test("[monitor] file server down: alert → ticket from alert; several reports behind it are correlated into one major incident; recovery follows the fix", async () => {
  const system = await ensureSystemOperator();
  const a = await generateScenarioTicket({ actor: system, sessionId: null, scenarioIds: ["fs_missing_group"], rng: createRng(71) });
  const b = await generateScenarioTicket({ actor: system, sessionId: null, scenarioIds: ["fs_missing_group"], rng: createRng(72) });
  assert.ok(a && b);
  made.push(a.id, b.id);
  assert.notEqual(a.requestingEmployeeId, b.requestingEmployeeId);

  const fs = await fileServer();
  await setNetworkResourceStatus(fs.id, "Offline", admin);
  await poll();
  const ping = await sensorOf("RESOURCE", fs.id, "PING");
  assert.equal(ping.status, "DOWN");
  assert.equal(ping.lastValue, null, "no made-up latency for a host that doesn't answer");
  const alert = await prisma.monitorAlert.findFirstOrThrow({ where: { sensorId: ping.id, status: "ACTIVE" } });

  const t = await mon.ticketFromAlert(alert.id, tech);
  made.push(t.id);
  assert.equal(t.source, "MONITORING_ALERT");
  assert.equal((await prisma.monitorAlert.findUniqueOrThrow({ where: { id: alert.id } })).ticketId, t.id);

  const linked = await prisma.ticket.findMany({ where: { id: { in: [a.id, b.id] } } });
  const mi = linked[0].majorIncidentId;
  assert.ok(mi, "the reports were linked to a major incident");
  assert.ok(linked.every((x) => x.majorIncidentId === mi));
  const inc = await prisma.majorIncident.findUniqueOrThrow({ where: { id: mi! } });
  assert.match(inc.rootCheck ?? "", new RegExp(`network_resource_online:${fs.id}`));
  assert.equal((await prisma.monitorAlert.findUniqueOrThrow({ where: { id: alert.id } })).majorIncidentId, mi);
  const related = await mon.relatedWork("RESOURCE", fs.id);
  assert.ok(related.incidents.some((i) => i.id === mi));
  assert.ok(related.tickets.some((x) => x.id === a.id));

  await startServer(fs.id, admin);
  await poll();
  assert.equal((await sensorOf("RESOURCE", fs.id, "PING")).status, "UP");
  assert.equal((await prisma.monitorAlert.findUniqueOrThrow({ where: { id: alert.id } })).status, "RECOVERED");
});

test("[monitor] an incident about one device doesn't let a single report behind a different failure open another incident", async () => {
  // HQ-FLOOR2-SW02 has two access points behind it. An open incident is about one of them; then the switch fails.
  // The access point's alert matches that incident, but the cause is the switch: a report that depends on the switch
  // still needs reports from two people before Network Monitoring opens an incident for it.
  const sw = await prisma.networkResource.findFirstOrThrow({ where: { name: "HQ-FLOOR2-SW02" } });
  const aps = await prisma.networkResource.findMany({ where: { uplinkId: sw.id }, orderBy: { name: "asc" } });
  assert.ok(aps.length >= 2, "two access points behind the floor switch");
  const [ap1, ap2] = aps;
  assert.deepEqual(await mon.ticketsDependingOn(sw.id), [], "no other open report depends on the floor switch");
  const people = await prisma.employee.findMany({ where: { deletedAt: null, staffAccount: null }, orderBy: { id: "asc" }, take: 2 });
  const report = (who: string) =>
    createTicket({ type: "INC", shortDescription: "Wi-Fi drops on the second floor", description: "Monitoring correlation test.", category: "Network", priority: "P3", impact: "Low", urgency: "Medium", requestingEmployeeId: who, resolutionCheck: `network_resource_online:${ap2.id}`, slaHours: 24 }, tech);
  const incident = await prisma.majorIncident.create({
    data: { number: "MI9990001", title: "Access point outage (test)", severity: "SEV3", scenarioId: "test_ap_outage", rootCheck: `network_resource_online:${ap1.id}`, rootCauseSummary: "test" },
  });
  const incidentsBefore = await prisma.majorIncident.count();
  try {
    const first = await report(people[0].id);
    made.push(first.id);
    await setNetworkResourceStatus(sw.id, "Offline", admin);
    await poll();
    const apAlerts = await prisma.monitorAlert.findMany({ where: { targetId: ap1.id, status: "ACTIVE", severity: "CRITICAL" } });
    assert.ok(apAlerts.length > 0 && apAlerts.every((a) => a.majorIncidentId === incident.id), "the access point's alerts are linked to the incident about it");
    assert.equal((await prisma.ticket.findUniqueOrThrow({ where: { id: first.id } })).majorIncidentId, null, "one report is not an outage");
    assert.equal(await prisma.majorIncident.count(), incidentsBefore, "no incident opened for a single report");

    // A second person reporting the same thing is an outage of the switch: a new incident about the switch.
    const second = await report(people[1].id);
    made.push(second.id);
    await poll();
    const linked = await prisma.ticket.findMany({ where: { id: { in: [first.id, second.id] } } });
    const mi = linked[0].majorIncidentId;
    assert.ok(mi && linked.every((t) => t.majorIncidentId === mi), "both reports linked to one incident");
    assert.notEqual(mi, incident.id, "not to the incident about the access point");
    assert.match((await prisma.majorIncident.findUniqueOrThrow({ where: { id: mi! } })).rootCheck, new RegExp(`network_resource_online:${sw.id}`));
  } finally {
    await setNetworkResourceStatus(sw.id, "Online", admin);
    await poll();
    await prisma.majorIncident.update({ where: { id: incident.id }, data: { status: "CLOSED", closedAt: new Date() } });
  }
});
