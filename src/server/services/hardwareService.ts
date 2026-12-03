import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { COMPONENT_DEVICE_CLASS, COMPONENT_LABEL, componentsFor, partFits, profileFor, type ComponentKind } from "@/lib/hardwareProfiles";
import { catalogDevice } from "@/lib/driverCatalog";
import { ensureDrivers } from "@/server/services/driverService";
import { refreshConnectivity } from "@/server/services/connectivityService";
import type { Operator, Prisma } from "@prisma/client";

type Db = Prisma.TransactionClient | typeof prisma;
const PARTS_LEAD_MS = 90_000;

type Metrics = Record<string, number | boolean | string>;
const parse = (json: string) => JSON.parse(json || "{}") as Metrics;

/**
 * Physical hardware. Diagnostics read each component's own readings, replacement happens
 * only through an on-site work order, and a ticket clears only after post-repair
 * diagnostics pass on the repaired state. See the check kinds component_ok and repair_verified.
 */

/** Creates this computer's components from its model the first time they're needed. */
export async function ensureHardware(deviceId: string, db: Db = prisma) {
  if (await db.deviceComponent.count({ where: { deviceId } })) return;
  const device = await db.device.findUniqueOrThrow({ where: { id: deviceId }, include: { asset: { select: { model: true } } } });
  if (!["WINDOWS_LAPTOP", "WINDOWS_DESKTOP"].includes(device.deviceType)) return;
  const profile = profileFor(device.asset?.model, device.deviceType);
  let n = 0;
  for (const c of componentsFor(profile, deviceId, device.ramGB, device.storageGB)) {
    await db.deviceComponent.create({ data: { deviceId, kind: c.kind, name: c.name, partNumber: c.partNumber, spec: c.spec, serialNumber: `${c.kind.slice(0, 3)}${deviceId.slice(-8).toUpperCase()}${n++}`, metricsJson: JSON.stringify(c.metrics) } });
  }
}

/** The Device Manager row (if any) that shows this component's failure. */
async function linkedDriver(db: Db, deviceId: string, kind: string) {
  const deviceClass = COMPONENT_DEVICE_CLASS[kind as ComponentKind];
  if (!deviceClass) return null;
  const rows = await db.deviceDriver.findMany({ where: { deviceId, deviceClass } });
  if (kind === "ETHERNET" || kind === "WIFI") return rows.find((d) => catalogDevice(d.instanceId)?.adapter === (kind === "WIFI" ? "wifiEnabled" : "ethernetEnabled")) ?? null;
  if (kind === "BATTERY") return rows.find((d) => /Battery/.test(d.friendlyName)) ?? null;
  return rows[0] ?? null;
}

export interface HardwareFaultSpec {
  kind: ComponentKind;
  status: "DEGRADED" | "FAILED";
  metrics: Metrics;
  note: string;
  event: { level: string; source: string; eventId: number; message: string };
  /** Show the failure on the Device Manager row. */
  pnpFailure?: boolean;
}

/** Applies a real hardware fault: the readings change, and the evidence is logged. */
export async function applyHardwareFault(db: Db, deviceId: string, spec: HardwareFaultSpec, now = new Date()) {
  await ensureDrivers(deviceId, db);
  await ensureHardware(deviceId, db);
  const c = await db.deviceComponent.findUnique({ where: { deviceId_kind: { deviceId, kind: spec.kind } } });
  if (!c || c.status !== "OK") return null;
  const updated = await db.deviceComponent.update({ where: { id: c.id }, data: { status: spec.status, faultNote: spec.note, metricsJson: JSON.stringify({ ...parse(c.metricsJson), ...spec.metrics }) } });
  await db.eventLogEntry.create({ data: { deviceId, timestamp: new Date(now.getTime() - 40 * 60_000), level: spec.event.level, source: spec.event.source, eventId: spec.event.eventId, message: spec.event.message } });
  if (spec.pnpFailure) {
    const row = await linkedDriver(db, deviceId, spec.kind);
    if (row) await db.deviceDriver.update({ where: { id: row.id }, data: { hardwareFailed: true } });
  }
  if (spec.kind === "PSU") await db.deviceDriver.updateMany({ where: { deviceId, deviceClass: "Net" }, data: { hardwareFailed: true } });
  await refreshConnectivity(deviceId, db);
  return updated;
}

const DIAGNOSTIC_READS: Record<string, (m: Metrics) => string> = {
  BATTERY: (m) => `Health ${m.healthPercent}% (${m.fullChargeWh} of ${m.designWh} Wh), ${m.cycleCount} cycles, ${m.charging ? "charging" : "not charging"}`,
  SSD: (m) => `Health ${m.healthPercent}%, reallocated sectors ${m.reallocatedSectors}, media errors ${m.mediaErrors}`,
  RAM: (m) => `${m.detectedGB} of ${m.capacityGB} GB detected, memory test errors ${m.memtestErrors}`,
  FAN: (m) => `Fan ${m.rpm} RPM, CPU ${m.cpuTempC}°C, GPU ${m.gpuTempC}°C${m.dustBuildup ? ", airflow restricted" : ""}`,
  KEYBOARD: (m) => `Stuck keys ${m.stuckKeys}, dead keys ${m.deadKeys}`,
  TOUCHPAD: (m) => (m.responding ? "Responding to input" : "Not responding to input"),
  DISPLAY: (m) => `Dead pixels ${m.deadPixels}, backlight ${m.backlightOk ? "OK" : "failed"}`,
  MONITOR: (m) => `Signal ${m.signalDetected ? "detected" : "not detected"}, dead pixels ${m.deadPixels}`,
  DOCK: (m) => `${m.connected ? "Connected" : "Not detected"}, ${m.displaysDetected} displays, USB ${m.usbOk ? "OK" : "failing"}`,
  USB_PORT: (m) => `${m.portsWorking} of ${m.portsTotal} ports working`,
  ETHERNET: (m) => `Link ${m.linkSpeedMbps ? `${m.linkSpeedMbps} Mbps` : "down"}, errors ${m.linkErrors}`,
  WIFI: (m) => `Signal ${m.signalDbm} dBm, radio ${m.radioOk ? "OK" : "failed"}`,
  WEBCAM: (m) => (m.capturing ? "Capturing video" : "No video from sensor"),
  AUDIO: (m) => (m.outputDetected ? "Output detected" : "No output device detected"),
  CHARGER: (m) => `${m.acConnected ? "AC connected" : "AC not detected"}, output ${m.outputWatts} W`,
  PSU: (m) => `Rails ${m.railVoltageOk ? "in spec" : "out of spec"}, unexpected shutdowns ${m.unexpectedShutdowns}`,
};

export async function getHardware(deviceId: string) {
  await ensureDrivers(deviceId);
  await ensureHardware(deviceId);
  const device = await prisma.device.findUniqueOrThrow({
    where: { id: deviceId },
    include: {
      asset: true,
      components: { orderBy: { kind: "asc" } },
      workOrders: { orderBy: { createdAt: "desc" }, take: 10, select: { id: true, number: true, status: true, componentKind: true, createdAt: true, completedAt: true, verificationPassed: true } },
      diagnosticRuns: { orderBy: { createdAt: "desc" }, take: 5 },
    },
  });
  return {
    hostname: device.hostname,
    model: device.asset?.model ?? null,
    manufacturer: device.asset?.manufacturer ?? null,
    serialNumber: device.asset?.serialNumber ?? null,
    assetTag: device.asset?.assetTag ?? null,
    warrantyExpiration: device.asset?.warrantyExpiration ?? null,
    components: device.components.map((c) => ({ id: c.id, kind: c.kind, label: COMPONENT_LABEL[c.kind as ComponentKind] ?? c.kind, name: c.name, spec: c.spec, serialNumber: c.serialNumber, status: c.status, reading: DIAGNOSTIC_READS[c.kind]?.(parse(c.metricsJson)) ?? "", replacements: c.replacements, installedAt: c.installedAt })),
    workOrders: device.workOrders,
    diagnosticRuns: device.diagnosticRuns.map((r) => ({ id: r.id, passed: r.passed, actorName: r.actorName, createdAt: r.createdAt, results: JSON.parse(r.resultsJson) })),
  };
}

export interface DiagnosticLine {
  kind: string;
  label: string;
  name: string;
  verdict: "PASS" | "WARNING" | "FAIL";
  reading: string;
}

/** Runs the OEM diagnostics. Read-only apart from recording the run. */
export async function runHardwareDiagnostics(deviceId: string, actor: Operator, workOrderId?: string) {
  await ensureHardware(deviceId);
  const components = await prisma.deviceComponent.findMany({ where: { deviceId }, orderBy: { kind: "asc" } });
  const lines: DiagnosticLine[] = components.map((c) => ({ kind: c.kind, label: COMPONENT_LABEL[c.kind as ComponentKind] ?? c.kind, name: c.name, verdict: c.status === "OK" ? "PASS" : c.status === "DEGRADED" ? "WARNING" : "FAIL", reading: DIAGNOSTIC_READS[c.kind]?.(parse(c.metricsJson)) ?? "" }));
  const passed = lines.every((l) => l.verdict === "PASS");
  const run = await prisma.hardwareDiagnosticRun.create({ data: { deviceId, workOrderId, passed, resultsJson: JSON.stringify(lines), actorName: actor.displayName } });
  await logAudit({ actor, action: "HARDWARE_DIAGNOSTICS", targetType: "Device", targetId: deviceId, details: `Diagnostics ${passed ? "passed" : "found problems"}` });
  return { id: run.id, passed, lines, createdAt: run.createdAt };
}

// ── Work orders ───────────────────────────────────────────────────────────────────

async function nextWorkOrderNumber(db: Db) {
  const latest = await db.repairWorkOrder.findFirst({ orderBy: { number: "desc" }, select: { number: true } });
  return `WO${String((latest ? parseInt(latest.number.slice(2), 10) : 1000) + 1).padStart(7, "0")}`;
}

async function woAudit(actor: Operator, wo: { id: string; number: string }, details: string, success = true) {
  await logAudit({ actor, action: "REPAIR_WORK_ORDER", targetType: "RepairWorkOrder", targetId: wo.id, details: `${wo.number}: ${details}`, success });
}

export async function createWorkOrder(input: { deviceId: string; ticketId?: string | null; componentKind: string; repairType?: "REPLACE" | "SERVICE"; faultDescription: string }, actor: Operator) {
  await ensureHardware(input.deviceId);
  const device = await prisma.device.findUniqueOrThrow({ where: { id: input.deviceId }, include: { asset: true } });
  const component = await prisma.deviceComponent.findUnique({ where: { deviceId_kind: { deviceId: input.deviceId, kind: input.componentKind } } });
  if (!component) throw new Error(`${device.hostname} doesn't have a ${input.componentKind.toLowerCase().replaceAll("_", " ")}.`);
  if (!input.faultDescription.trim()) throw new Error("Describe the fault.");
  const open = await prisma.repairWorkOrder.findFirst({ where: { deviceId: input.deviceId, componentKind: input.componentKind, status: { notIn: ["COMPLETED", "CANCELLED"] } } });
  if (open) throw new Error(`${open.number} is already open for this ${COMPONENT_LABEL[input.componentKind as ComponentKind].toLowerCase()}.`);
  const ticket = input.ticketId ? await prisma.ticket.findUnique({ where: { id: input.ticketId }, select: { sessionId: true } }) : null;
  const session = await prisma.simulationSession.findFirst({ where: { status: { in: ["ACTIVE", "PAUSED"] } }, select: { id: true } });
  const wo = await prisma.repairWorkOrder.create({
    data: { number: await nextWorkOrderNumber(prisma), deviceId: device.id, assetId: device.asset?.id, employeeId: device.assignedEmployeeId, ticketId: input.ticketId ?? null, sessionId: ticket?.sessionId ?? session?.id ?? null, componentId: component.id, componentKind: component.kind, repairType: input.repairType ?? "REPLACE", faultDescription: input.faultDescription.trim(), assignedTechnician: actor.displayName },
  });
  if (input.ticketId) await prisma.ticketActivity.create({ data: { ticketId: input.ticketId, actor: actor.displayName, action: "WORK_ORDER_CREATED", details: `${wo.number} opened for ${component.name}` } });
  await woAudit(actor, wo, `opened for ${device.hostname} ${component.name}`);
  return wo;
}

/** Records findings from a diagnostics run on this computer; the work order then needs a part. */
export async function recordDiagnosis(workOrderId: string, findings: string, actor: Operator) {
  const wo = await prisma.repairWorkOrder.findUniqueOrThrow({ where: { id: workOrderId } });
  if (wo.status !== "AWAITING_DIAGNOSIS") throw new Error("This work order has already been diagnosed.");
  const run = await prisma.hardwareDiagnosticRun.findFirst({ where: { deviceId: wo.deviceId, createdAt: { gte: new Date(Date.now() - 24 * 3_600_000) } }, orderBy: { createdAt: "desc" } });
  if (!run) throw new Error("Run hardware diagnostics on this computer first, so the findings come from evidence.");
  const updated = await prisma.repairWorkOrder.update({ where: { id: wo.id }, data: { diagnosticFindings: findings.trim() || "See the attached diagnostics run.", status: wo.repairType === "SERVICE" ? "READY_FOR_REPAIR" : "AWAITING_PARTS" } });
  await woAudit(actor, wo, "diagnosis recorded");
  return updated;
}

export async function listSpareParts() {
  await receiveDueParts();
  const parts = await prisma.sparePart.findMany({ orderBy: [{ kind: "asc" }, { partNumber: "asc" }] });
  return parts.map((p) => ({ ...p, available: p.quantity - p.reserved, reservationStatus: p.reserved ? `${p.reserved} reserved` : "None reserved" }));
}

/** Parts on this work order's menu, each marked with whether it fits. */
export async function partsForWorkOrder(workOrderId: string) {
  const wo = await prisma.repairWorkOrder.findUniqueOrThrow({ where: { id: workOrderId }, include: { component: true, asset: { select: { model: true } } } });
  const parts = await listSpareParts();
  return parts
    .filter((p) => p.kind === wo.componentKind)
    .map((p) => {
      const fit = wo.component ? partFits(p, wo.component, wo.asset?.model ?? null) : { fits: false, reason: "No component on record." };
      return { ...p, fits: fit.fits, fitReason: fit.reason };
    });
}

/** Holds a compatible part. Stock isn't deducted until the part is actually used. */
export async function reservePart(workOrderId: string, partId: string, actor: Operator) {
  await receiveDueParts();
  return prisma.$transaction(async (tx) => {
    const wo = await tx.repairWorkOrder.findUniqueOrThrow({ where: { id: workOrderId }, include: { component: true, asset: { select: { model: true } }, reservations: { where: { status: "RESERVED" } } } });
    if (wo.status !== "AWAITING_PARTS") throw new Error(wo.status === "AWAITING_DIAGNOSIS" ? "Record the diagnosis first." : "This work order isn't waiting for a part.");
    if (wo.reservations.length) throw new Error("A part is already reserved for this work order.");
    const part = await tx.sparePart.findUniqueOrThrow({ where: { id: partId } });
    if (!wo.component) throw new Error("This work order has no component on record.");
    const fit = partFits(part, wo.component, wo.asset?.model ?? null);
    if (!fit.fits) throw new Error(`Incompatible part: ${fit.reason}`);
    const { count } = await tx.sparePart.updateMany({ where: { id: partId, reserved: { lt: part.quantity } }, data: { reserved: { increment: 1 } } });
    if (!count) throw new Error(`${part.partNumber} is out of stock. Order it and the work order stays Awaiting Parts until it arrives.`);
    await tx.partReservation.create({ data: { workOrderId, partId } });
    const updated = await tx.repairWorkOrder.update({ where: { id: workOrderId }, data: { status: "READY_FOR_REPAIR" } });
    await tx.auditEvent.create({ data: { actorId: actor.id, actorName: actor.displayName, action: "REPAIR_WORK_ORDER", targetType: "RepairWorkOrder", targetId: wo.id, details: `${wo.number}: reserved ${part.partNumber}` } });
    return updated;
  });
}

export async function orderPart(partId: string, actor: Operator) {
  const part = await prisma.sparePart.findUniqueOrThrow({ where: { id: partId } });
  if (part.expectedAt) return { message: `${part.partNumber} is already on order, due ${part.expectedAt.toLocaleTimeString()}.`, expectedAt: part.expectedAt };
  const expectedAt = new Date(Date.now() + PARTS_LEAD_MS);
  await prisma.sparePart.update({ where: { id: partId }, data: { onOrderQty: 2, expectedAt } });
  await logAudit({ actor, action: "PART_ORDERED", targetType: "SparePart", targetId: partId, details: `${part.partNumber}: 2 ordered` });
  return { message: `Ordered 2 × ${part.partNumber}. Expected at ${expectedAt.toLocaleTimeString()}.`, expectedAt };
}

export async function receiveDueParts(now = new Date()) {
  const due = await prisma.sparePart.findMany({ where: { expectedAt: { lte: now } } });
  for (const p of due) await prisma.sparePart.update({ where: { id: p.id }, data: { quantity: { increment: p.onOrderQty }, onOrderQty: 0, expectedAt: null } });
  return due.length;
}

/**
 * The hands-on step, available only here and never through Remote Desktop. The component
 * is replaced whatever its state, but only replacing the one that's actually at fault
 * fixes anything: otherwise the part is used and the fault stays, as it would in real life.
 */
export async function performOnSiteRepair(workOrderId: string, actor: Operator) {
  const wo = await prisma.repairWorkOrder.findUniqueOrThrow({ where: { id: workOrderId }, include: { component: true, device: true, reservations: { where: { status: "RESERVED" }, include: { part: true } } } });
  if (wo.status !== "READY_FOR_REPAIR") throw new Error(wo.status === "AWAITING_PARTS" ? "Reserve a compatible part first." : wo.status === "AWAITING_DIAGNOSIS" ? "Record the diagnosis first." : "This work order isn't ready for repair.");
  if (!wo.component) throw new Error("This work order has no component on record.");
  const component = wo.component;
  const reservation = wo.reservations[0];
  if (wo.repairType === "REPLACE" && !reservation) throw new Error("No part is reserved.");
  const now = new Date();
  const wasFaulty = component.status !== "OK";
  const metrics = parse(component.metricsJson);
  const profileModel = await prisma.asset.findFirst({ where: { deviceId: wo.deviceId }, select: { model: true } });
  const baseline = componentsFor(profileFor(profileModel?.model, wo.device.deviceType), wo.deviceId, wo.device.ramGB, wo.device.storageGB).find((c) => c.kind === component.kind)?.metrics ?? metrics;
  await prisma.$transaction(async (tx) => {
    await tx.repairWorkOrder.update({ where: { id: wo.id }, data: { status: "IN_REPAIR", startedAt: wo.startedAt ?? now } });
    if (wo.repairType === "REPLACE") {
      const fresh = { ...baseline, ...(component.kind === "BATTERY" ? { healthPercent: 100, cycleCount: 0, fullChargeWh: baseline.designWh, charging: true } : {}), ...(component.kind === "SSD" ? { healthPercent: 100 } : {}) };
      await tx.deviceComponent.update({ where: { id: component.id }, data: { status: "OK", faultNote: null, metricsJson: JSON.stringify(fresh), installedAt: now, replacements: { increment: 1 }, serialNumber: `${component.kind.slice(0, 3)}${Date.now().toString(36).toUpperCase()}` } });
      await tx.sparePart.update({ where: { id: reservation.partId }, data: { quantity: { decrement: 1 }, reserved: { decrement: 1 } } });
      await tx.partReservation.update({ where: { id: reservation.id }, data: { status: "CONSUMED" } });
    } else if (metrics.dustBuildup) {
      // Cleaning clears heat caused by dust. A dead fan still needs a new fan.
      await tx.deviceComponent.update({ where: { id: component.id }, data: { status: "OK", faultNote: null, metricsJson: JSON.stringify({ ...metrics, dustBuildup: false, cpuTempC: 52, gpuTempC: 50, rpm: 2300 }) } });
    }
    if (component.kind === "SSD") await tx.device.update({ where: { id: wo.deviceId }, data: { systemFilesCorrupt: false, componentStoreCorrupt: false } });
    if (wasFaulty) {
      const row = await linkedDriver(tx, wo.deviceId, component.kind);
      const serviceFixedIt = wo.repairType === "REPLACE" || metrics.dustBuildup;
      if (row && serviceFixedIt) await tx.deviceDriver.update({ where: { id: row.id }, data: { hardwareFailed: false } });
      if (component.kind === "PSU") await tx.deviceDriver.updateMany({ where: { deviceId: wo.deviceId, deviceClass: "Net" }, data: { hardwareFailed: false } });
    }
    await refreshConnectivity(wo.deviceId, tx);
    await tx.repairWorkOrder.update({ where: { id: wo.id }, data: { status: "TESTING", cost: wo.repairType === "REPLACE" ? reservation.part.unitCost : 25, misdiagnosed: !wasFaulty } });
    await tx.eventLogEntry.create({ data: { deviceId: wo.deviceId, level: "Information", source: "On-site service", eventId: 1000, message: `${wo.number}: ${component.name} ${wo.repairType === "REPLACE" ? `replaced with ${reservation.part.partNumber}` : "serviced"} by ${actor.displayName}.` } });
  });
  await woAudit(actor, wo, `on-site ${wo.repairType === "REPLACE" ? `replacement with ${reservation.part.partNumber}` : "service"} performed on ${wo.device.hostname}`);
  return prisma.repairWorkOrder.findUniqueOrThrow({ where: { id: wo.id } });
}

/** Post-repair diagnostics: completes the work order only if the hardware now really passes. */
export async function verifyRepair(workOrderId: string, actor: Operator) {
  const wo = await prisma.repairWorkOrder.findUniqueOrThrow({ where: { id: workOrderId }, include: { component: true, asset: true, device: true } });
  if (wo.status !== "TESTING") throw new Error("Perform the on-site repair before verifying it.");
  const run = await runHardwareDiagnostics(wo.deviceId, actor, wo.id);
  const line = run.lines.find((l) => l.kind === wo.componentKind);
  // A sound part swapped for another sound part proves nothing: the reported fault is still there.
  const passed = line?.verdict === "PASS" && !wo.misdiagnosed;
  const now = new Date();
  if (!passed) {
    await prisma.repairWorkOrder.update({ where: { id: wo.id }, data: { status: "AWAITING_DIAGNOSIS", verificationPassed: false, verificationJson: JSON.stringify(run.lines), diagnosticFindings: null } });
    await woAudit(actor, wo, `post-repair diagnostics failed: ${run.lines.filter((l) => l.verdict !== "PASS").map((l) => `${l.label} ${l.reading}`).join("; ")}`, false);
    return { passed: false, lines: run.lines, message: "Post-repair diagnostics failed: the fault is still there. Review the results and diagnose again." };
  }
  const repaired = await prisma.$transaction(async (tx) => {
    const updated = await tx.repairWorkOrder.update({ where: { id: wo.id }, data: { status: "COMPLETED", completedAt: now, verificationPassed: true, verificationJson: JSON.stringify(run.lines) } });
    if (wo.asset) {
      const previous = await tx.repairWorkOrder.count({ where: { assetId: wo.assetId, status: "COMPLETED" } });
      await tx.asset.update({ where: { id: wo.asset.id }, data: { totalRepairCost: { increment: wo.cost }, conditionRating: previous >= 3 ? "Poor" : previous === 2 ? "Fair" : "Good" } });
      await tx.assetMaintenanceEvent.create({ data: { assetId: wo.asset.id, eventType: "Repair", notes: `${wo.number}: ${wo.component?.name ?? wo.componentKind} ${wo.repairType === "REPLACE" ? "replaced" : "serviced"} ($${wo.cost.toFixed(2)}). Post-repair diagnostics passed.`, performedBy: actor.displayName } });
    }
    if (wo.ticketId) await tx.ticketActivity.create({ data: { ticketId: wo.ticketId, actor: actor.displayName, action: "REPAIR_VERIFIED", details: `${wo.number} passed post-repair diagnostics` } });
    return updated;
  });
  await woAudit(actor, wo, "post-repair diagnostics passed");
  return { passed: true, lines: run.lines, message: `${repaired.number} completed: diagnostics passed.` };
}

export async function cancelWorkOrder(workOrderId: string, actor: Operator) {
  const wo = await prisma.repairWorkOrder.findUniqueOrThrow({ where: { id: workOrderId }, include: { reservations: { where: { status: "RESERVED" } } } });
  if (["COMPLETED", "CANCELLED", "IN_REPAIR", "TESTING"].includes(wo.status)) throw new Error("This work order can't be cancelled now.");
  await prisma.$transaction(async (tx) => {
    for (const r of wo.reservations) {
      await tx.sparePart.update({ where: { id: r.partId }, data: { reserved: { decrement: 1 } } });
      await tx.partReservation.update({ where: { id: r.id }, data: { status: "RELEASED" } });
    }
    await tx.repairWorkOrder.update({ where: { id: wo.id }, data: { status: "CANCELLED" } });
  });
  await woAudit(actor, wo, "cancelled; reserved parts released");
}

export async function listWorkOrders(filter: { sessionId?: string | null; deviceId?: string; assetId?: string; ticketId?: string } = {}) {
  const orders = await prisma.repairWorkOrder.findMany({
    where: { ...(filter.sessionId ? { sessionId: filter.sessionId } : {}), ...(filter.deviceId ? { deviceId: filter.deviceId } : {}), ...(filter.assetId ? { assetId: filter.assetId } : {}), ...(filter.ticketId ? { ticketId: filter.ticketId } : {}) },
    orderBy: { createdAt: "desc" },
    take: 200,
    include: { device: { select: { id: true, hostname: true } }, asset: { select: { id: true, assetTag: true, serialNumber: true, model: true } }, employee: { select: { id: true, displayName: true } }, ticket: { select: { id: true, number: true, status: true } }, component: { select: { name: true, spec: true, status: true } }, reservations: { include: { part: { select: { partNumber: true, description: true, unitCost: true } } } } },
  });
  return orders;
}

export async function getWorkOrder(id: string) {
  const [order] = await prisma.repairWorkOrder.findMany({
    where: { id },
    include: { device: { select: { id: true, hostname: true } }, asset: { select: { id: true, assetTag: true, serialNumber: true, model: true } }, employee: { select: { id: true, displayName: true } }, ticket: { select: { id: true, number: true, status: true } }, component: { select: { name: true, spec: true, status: true } }, reservations: { include: { part: { select: { partNumber: true, description: true, unitCost: true } } } } },
  });
  if (!order) throw new Error("Work order not found.");
  const latestRun = await prisma.hardwareDiagnosticRun.findFirst({ where: { deviceId: order.deviceId }, orderBy: { createdAt: "desc" } });
  return { ...order, latestDiagnostics: latestRun ? { passed: latestRun.passed, createdAt: latestRun.createdAt, lines: JSON.parse(latestRun.resultsJson) as DiagnosticLine[] } : null };
}

/** Asset view: repairs, components and whether it's time to replace the machine. */
export async function assetLifecycle(assetId: string) {
  const asset = await prisma.asset.findUniqueOrThrow({ where: { id: assetId } });
  const orders = await listWorkOrders({ assetId });
  const completed = orders.filter((o) => o.status === "COMPLETED");
  const byKind = new Map<string, number>();
  completed.forEach((o) => byKind.set(o.componentKind, (byKind.get(o.componentKind) ?? 0) + 1));
  const repeatFailures = [...byKind.entries()].filter(([, n]) => n > 1).map(([kind, n]) => ({ kind, label: COMPONENT_LABEL[kind as ComponentKind] ?? kind, count: n }));
  const outOfWarranty = asset.warrantyExpiration < new Date();
  const reasons = [repeatFailures.length ? `Repeat failures: ${repeatFailures.map((r) => `${r.label} (${r.count})`).join(", ")}.` : null, completed.length >= 4 ? `${completed.length} repairs on record.` : null, outOfWarranty && asset.totalRepairCost >= 300 ? `Out of warranty with $${asset.totalRepairCost.toFixed(2)} spent on repairs.` : null].filter((r): r is string => !!r);
  const components = asset.deviceId ? await prisma.deviceComponent.findMany({ where: { deviceId: asset.deviceId }, orderBy: { kind: "asc" } }) : [];
  return {
    conditionRating: asset.conditionRating,
    totalRepairCost: asset.totalRepairCost,
    warranty: outOfWarranty ? "Expired" : "Active",
    warrantyExpiration: asset.warrantyExpiration,
    workOrders: orders,
    repeatFailures,
    retirementRecommended: reasons.length > 0,
    retirementReasons: reasons,
    components: components.map((c) => ({ kind: c.kind, name: c.name, status: c.status, replacements: c.replacements, installedAt: c.installedAt, spec: c.spec })),
  };
}


/** Puts faulted components back to their healthy readings, for tickets leaving play. */
export async function resetFaultedComponents(db: Db, deviceId?: string) {
  const faulted = await db.deviceComponent.findMany({ where: { status: { not: "OK" }, ...(deviceId ? { deviceId } : {}) }, include: { device: { include: { asset: { select: { model: true } } } } } });
  for (const c of faulted) {
    const healthy = componentsFor(profileFor(c.device.asset?.model, c.device.deviceType), c.deviceId, c.device.ramGB, c.device.storageGB).find((x) => x.kind === c.kind);
    await db.deviceComponent.update({ where: { id: c.id }, data: { status: "OK", faultNote: null, metricsJson: JSON.stringify(healthy?.metrics ?? {}) } });
  }
  return faulted.length;
}

// ── On-site work with no work order: cables and printer supplies ──────────────────

export async function reconnectCable(deviceId: string, actor: Operator) {
  const device = await prisma.device.findUniqueOrThrow({ where: { id: deviceId } });
  if (device.ethernetCableConnected) throw new Error(`${device.hostname}'s network cable is already connected.`);
  await prisma.device.update({ where: { id: deviceId }, data: { ethernetCableConnected: true } });
  await refreshConnectivity(deviceId);
  await logAudit({ actor, action: "ONSITE_CABLE_RECONNECT", targetType: "Device", targetId: deviceId, details: `${device.hostname}: network cable reconnected on site` });
}

/** Replaces a printer consumable: toner, or a fuser kit. Uses one compatible spare. */
export async function replacePrinterSupply(printerId: string, supply: "toner" | "fuser", actor: Operator) {
  const printer = await prisma.printer.findUniqueOrThrow({ where: { id: printerId } });
  const expected = supply === "toner" ? "Low Toner" : "Needs Maintenance";
  const kind = supply === "toner" ? "PRINTER_TONER" : "PRINTER_FUSER";
  const parts = await prisma.sparePart.findMany({ where: { kind, compatibleModels: printer.model } });
  const part = parts.find((p) => p.quantity - p.reserved > 0);
  if (!part) throw new Error(`No ${supply === "toner" ? "toner" : "fuser kit"} for a ${printer.model} is in stock. Order one from Parts.`);
  if (printer.consumablesStatus !== expected) {
    await logAudit({ actor, action: "PRINTER_SUPPLY", targetType: "Printer", targetId: printerId, details: `${printer.name}: ${supply} not needed (status ${printer.consumablesStatus})`, success: false });
    throw new Error(`${printer.name} reports ${printer.consumablesStatus}, so a new ${supply === "toner" ? "toner" : "fuser kit"} wouldn't help.`);
  }
  await prisma.$transaction([prisma.printer.update({ where: { id: printerId }, data: { consumablesStatus: "OK" } }), prisma.sparePart.update({ where: { id: part.id }, data: { quantity: { decrement: 1 } } })]);
  await logAudit({ actor, action: "PRINTER_SUPPLY", targetType: "Printer", targetId: printerId, details: `${printer.name}: ${part.partNumber} installed` });
  return { message: `${part.description} installed in ${printer.name}. ${part.quantity - 1} left in stock.` };
}
