import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { INFRA_FIXES, infraCertificates, infraServices } from "@/lib/infrastructure";
import { srv } from "@/lib/org";
import { SPARE_PARTS } from "@/lib/hardwareProfiles";
import type { Operator, Prisma } from "@prisma/client";
import { ensureTopology, loadTopology } from "@/server/services/networkTopologyService";
import { defaultVolumeFor } from "@/lib/networkTopology";

type Db = Prisma.TransactionClient | typeof prisma;
const DAY = 86_400_000;
/** A service restarted without clearing what's wrong stays up this long. */
export const FLAP_MS = 30_000;

/**
 * Servers and network gear as things that can actually fail. Outage effects aren't copied
 * onto employees or devices: nslookup, File Explorer, Windows Update and the rest ask this
 * service what's working, so restoring the server restores everything at once.
 */

/** Creates missing service/certificate rows and spare parts. Idempotent, so an existing database gains them without a reseed. */
export async function ensureInfrastructure(db: Db = prisma) {
  await ensureTopology(db);
  const resources = await db.networkResource.findMany({ include: { services: { select: { name: true } }, certificates: { select: { name: true } } } });
  const now = new Date();
  for (const r of resources) {
    for (const seed of infraServices()[r.name] ?? []) {
      if (!r.services.some((s) => s.name === seed.name)) await db.infraService.create({ data: { resourceId: r.id, name: seed.name, displayName: seed.displayName } });
    }
    for (const c of infraCertificates().filter((c) => c.resource === r.name)) {
      if (!r.certificates.some((x) => x.name === c.name)) await db.infraCertificate.create({ data: { resourceId: r.id, name: c.name, subject: c.subject, issuedAt: new Date(now.getTime() - 200 * DAY), expiresAt: new Date(now.getTime() + 165 * DAY) } });
    }
  }
  const known = new Set((await db.sparePart.findMany({ select: { partNumber: true } })).map((p) => p.partNumber));
  for (const p of SPARE_PARTS) {
    if (known.has(p.partNumber)) continue;
    await db.sparePart.create({ data: { partNumber: p.partNumber, description: p.description, kind: p.kind, compatibleModels: p.models, spec: p.spec, quantity: p.quantity, location: p.location, condition: p.condition ?? "New", unitCost: p.unitCost } });
  }
}

const healthy = (s: { status: string; blocker: string | null } | undefined) => !!s && s.status === "Running" && !s.blocker;

export interface OutageState {
  dnsDown: boolean;
  dhcpDown: boolean;
  downFileServers: string[];
  printServerDown: boolean;
  vpnDown: boolean;
  vpnCertExpired: boolean;
  appServerDown: boolean;
  appCertExpired: boolean;
  wsusDown: boolean;
  intuneConnectorDown: boolean;
  exchangeDown: boolean;
  authDown: boolean;
  downSwitches: string[];
  downAccessPoints: string[];
}

/** What's actually broken in the organization right now. */
export async function outageState(db: Db = prisma, now = new Date()): Promise<OutageState> {
  const resources = await db.networkResource.findMany({ include: { services: true, certificates: true } });
  // A server behind a failed switch is as unavailable as a stopped one (seen from the data center).
  const topo = await loadTopology(db);
  const up = (name: string, service: string) => {
    const r = resources.find((x) => x.name === name);
    if (!r) return true;
    const s = r.services.find((x) => x.name === service);
    return r.status !== "Offline" && (s ? healthy(s) : true) && topo.fromProbe(name).ok;
  };
  const certOk = (name: string, cert: string) => {
    const c = resources.find((x) => x.name === name)?.certificates.find((x) => x.name === cert);
    return !c || c.expiresAt > now;
  };
  return {
    dnsDown: !up(srv("DNS01"), "DNS") && !up(srv("DNS02"), "DNS"),
    dhcpDown: !up(srv("DHCP01"), "DHCPServer"),
    downFileServers: [srv("FS01"), srv("FS02")].filter((n) => !up(n, "LanmanServer")),
    printServerDown: !up("PRINTSRV01", "Spooler"),
    vpnDown: !up(srv("VPN-GW01"), "IKEEXT"),
    vpnCertExpired: !certOk(srv("VPN-GW01"), "VPN gateway"),
    appServerDown: !up(srv("APP01"), "W3SVC"),
    appCertExpired: !certOk(srv("APP01"), "Internal apps (HTTPS)"),
    wsusDown: !up(srv("APP02"), "WsusService"),
    intuneConnectorDown: !up(srv("APP02"), "IntuneConnector"),
    exchangeDown: !up(srv("APP02"), "MSExchangeTransport") || !certOk(srv("APP02"), "Exchange hybrid transport"),
    authDown: !up(srv("DC01"), "Kdc") && !up(srv("DC02"), "Kdc"),
    downSwitches: ["HQ-FLOOR2-SW02", "NorthYard-SW01", "SouthDepot-SW01"].filter((n) => !up(n, "Uplink")),
    downAccessPoints: ["HQ-AP-1F-01", "HQ-AP-2F-01", "CustomerService-AP-01"].filter((n) => !up(n, "Radio")),
  };
}

const PORT_SERVICE: Record<number, string> = { 53: "DNS", 67: "DHCPServer", 88: "Kdc", 389: "NTDS", 445: "LanmanServer", 443: "W3SVC", 500: "IKEEXT", 8530: "WsusService", 25: "MSExchangeTransport" };

/** Test-NetConnection -Port: is the service listening? Null when this resource doesn't host one on that port. */
export async function portListening(resourceName: string, port: number, db: Db = prisma): Promise<boolean | null> {
  const name = PORT_SERVICE[port];
  if (!name) return null;
  const r = await db.networkResource.findUnique({ where: { name: resourceName }, include: { services: true } });
  const s = r?.services.find((x) => x.name === name);
  return s ? s.status === "Running" : null;
}

async function recordEvent(db: Db, resourceId: string, level: string, source: string, eventId: number, message: string, timestamp?: Date) {
  await db.infraEvent.create({ data: { resourceId, level, source, eventId, message, timestamp } });
}

/** Offline for single-purpose gear whose only job has stopped, Degraded for a server. */
async function syncResourceStatus(resourceId: string, db: Db = prisma) {
  const r = await db.networkResource.findUniqueOrThrow({ where: { id: resourceId }, include: { services: true } });
  if (!r.services.length) return;
  const down = r.services.some((s) => s.status !== "Running");
  const network = ["SWITCH", "ACCESS_POINT"].includes(r.type);
  await db.networkResource.update({ where: { id: r.id }, data: { status: !down ? "Online" : network ? "Offline" : "Degraded" } });
}

export async function listInfrastructure() {
  await ensureInfrastructure();
  return prisma.networkResource.findMany({
    orderBy: [{ type: "asc" }, { name: "asc" }],
    include: { services: { orderBy: { name: "asc" } }, certificates: { orderBy: { name: "asc" } }, events: { orderBy: { timestamp: "desc" }, take: 25 } },
  });
}

/** Starts or stops one service. Starting with the underlying problem still present lasts only a moment. */
export async function setInfraServiceRunning(serviceId: string, running: boolean, actor: Operator) {
  const svc = await prisma.infraService.findUniqueOrThrow({ where: { id: serviceId }, include: { resource: true } });
  const where = `${svc.displayName} on ${svc.resource.name}`;
  if (!running) {
    await prisma.infraService.update({ where: { id: serviceId }, data: { status: "Stopped", failsAt: null } });
    await recordEvent(prisma, svc.resourceId, "Warning", "Service Control Manager", 7036, `The ${svc.displayName} service entered the stopped state (stopped by ${actor.displayName}).`);
    await syncResourceStatus(svc.resourceId);
    await logAudit({ actor, action: "INFRA_SERVICE_STOP", targetType: "NetworkResource", targetId: svc.resourceId, details: `${where} stopped` });
    return { message: `${where} stopped.` };
  }
  const failsAt = svc.blocker ? new Date(Date.now() + FLAP_MS) : null;
  await prisma.infraService.update({ where: { id: serviceId }, data: { status: "Running", failsAt } });
  await recordEvent(prisma, svc.resourceId, "Information", "Service Control Manager", 7036, `The ${svc.displayName} service entered the running state.`);
  if (svc.blocker) await recordEvent(prisma, svc.resourceId, "Warning", svc.displayName, 7031, `${svc.displayName} started, but the underlying problem is still there: ${svc.blocker} It's expected to stop again shortly.`);
  await syncResourceStatus(svc.resourceId);
  await logAudit({ actor, action: "INFRA_SERVICE_START", targetType: "NetworkResource", targetId: svc.resourceId, details: `${where} started${svc.blocker ? " (underlying problem not fixed)" : ""}` });
  return { message: svc.blocker ? `${where} started, but the event log shows it won't stay up: ${svc.blocker}` : `${where} is running.` };
}

/** A maintenance action on a server. It clears a matching blocker; otherwise it reports there was nothing to do. */
export async function applyInfraFix(resourceId: string, fixId: string, actor: Operator) {
  const fix = INFRA_FIXES.find((f) => f.id === fixId);
  if (!fix) throw new Error("Unknown maintenance action.");
  const resource = await prisma.networkResource.findUniqueOrThrow({ where: { id: resourceId }, include: { services: true } });
  const matching = resource.services.filter((s) => s.blockerFix === fixId);
  for (const s of matching) await prisma.infraService.update({ where: { id: s.id }, data: { blocker: null, blockerFix: null, failsAt: null } });
  if (matching.length) await recordEvent(prisma, resourceId, "Information", "Maintenance", 1000, `${fix.label} completed by ${actor.displayName}.`);
  await logAudit({ actor, action: "INFRA_MAINTENANCE", targetType: "NetworkResource", targetId: resourceId, details: `${resource.name}: ${fix.label}${matching.length ? "" : " (nothing to change)"}` });
  if (!matching.length) return { message: `${fix.label} ran on ${resource.name} and found nothing to change.`, changed: false };
  const stopped = matching.filter((s) => s.status !== "Running").map((s) => s.displayName);
  return { message: `${fix.label} completed on ${resource.name}.${stopped.length ? ` Now start ${stopped.join(", ")}.` : ""}`, changed: true };
}

export async function renewCertificate(certificateId: string, actor: Operator) {
  const cert = await prisma.infraCertificate.findUniqueOrThrow({ where: { id: certificateId }, include: { resource: true } });
  const now = new Date();
  await prisma.infraCertificate.update({ where: { id: cert.id }, data: { issuedAt: now, expiresAt: new Date(now.getTime() + 365 * DAY) } });
  await recordEvent(prisma, cert.resourceId, "Information", "CertificateServicesClient", 19, `Certificate ${cert.subject} renewed for 365 days by ${actor.displayName}.`);
  await logAudit({ actor, action: "INFRA_CERT_RENEW", targetType: "NetworkResource", targetId: cert.resourceId, details: `${cert.resource.name}: ${cert.name} renewed` });
  return { message: `${cert.subject} renewed on ${cert.resource.name}, valid for 365 days.` };
}

/** Heartbeat: a service restarted without its real problem fixed falls over again. */
export async function syncInfrastructure(now = new Date()) {
  const due = await prisma.infraService.findMany({ where: { failsAt: { lte: now }, blocker: { not: null } } });
  for (const s of due) {
    await prisma.infraService.update({ where: { id: s.id }, data: { status: "Stopped", failsAt: null } });
    await recordEvent(prisma, s.resourceId, "Error", "Service Control Manager", 7034, `The ${s.displayName} service terminated unexpectedly. ${s.blocker}`);
    await syncResourceStatus(s.resourceId);
  }
  return due.length;
}

export async function resetInfrastructure(db: Db) {
  const now = new Date();
  const faulted = await db.infraService.findMany({ where: { OR: [{ status: { not: "Running" } }, { blocker: { not: null } }] }, select: { id: true, resourceId: true } });
  await db.infraService.updateMany({ where: { id: { in: faulted.map((f) => f.id) } }, data: { status: "Running", blocker: null, blockerFix: null, failsAt: null } });
  await db.infraCertificate.updateMany({ where: { expiresAt: { lte: now } }, data: { issuedAt: now, expiresAt: new Date(now.getTime() + 365 * DAY) } });
  // Powered-off servers, stale DNS records and a filled data volume are part of the baseline too.
  const off = await db.networkResource.findMany({ where: { status: "Offline" }, select: { id: true } });
  await db.networkResource.updateMany({ where: { status: "Offline" }, data: { status: "Online" } });
  await db.networkResource.updateMany({ where: { dnsRecordIp: { not: null } }, data: { dnsRecordIp: null } });
  for (const r of await db.networkResource.findMany({ where: { type: "FILE_SERVER", diskCapacityGB: { not: null } } })) {
    const [cap, base] = defaultVolumeFor(r.type) ?? [r.diskCapacityGB!, 40];
    if ((r.diskSystemUsedGB ?? 0) > base) await db.networkResource.update({ where: { id: r.id }, data: { diskSystemUsedGB: base, diskCapacityGB: Math.max(r.diskCapacityGB ?? cap, cap) } });
  }
  for (const id of new Set([...faulted.map((f) => f.resourceId), ...off.map((o) => o.id)])) await syncResourceStatus(id, db);
  return faulted.length;
}

export { syncResourceStatus, recordEvent as recordInfraEvent };
