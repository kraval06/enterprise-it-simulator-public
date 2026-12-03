import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { NETWORK_TYPES, siteNameFor, siteSwitchFor } from "@/lib/networkTopology";
import { loadTopology, PROBE, type Topology } from "@/server/services/networkTopologyService";
import { outageState, type OutageState } from "@/server/services/infrastructureService";
import { volumeUsage, type VolumeUsage } from "@/server/services/fileServerService";
import type { InfraService, MonitorDevice, MonitorSensor, NetworkResource, Operator, Printer, Device, Prisma } from "@prisma/client";

type Db = Prisma.TransactionClient | typeof prisma;

/**
 * Network Monitoring: a PRTG-style monitor over the simulated infrastructure.
 *
 * Every sensor reading is computed from live simulation state on each poll — resource and
 * service status, topology reachability, DNS records, DHCP scope use, printer status, file
 * server volume use, recent file-access failures. Where a "measurement" needs a magnitude
 * (CPU %, ping ms, traffic), it is a deterministic function of that state (load from the
 * number of clients actually reaching the device, services thrashing while a blocker is
 * present, a full log volume) plus small time-based variation, so a graph moves with the
 * simulation and never shows a fault that isn't there or hides one that is.
 *
 * Nothing here changes infrastructure: acknowledging an alert or pausing a sensor never
 * fixes anything, and a sensor only returns to Up when its next check passes.
 */

export const SAMPLE_MS = 60_000;
export const RETENTION_MS = 6 * 3600_000;
const ACCESS_LOG_RETENTION_MS = 30 * 86_400_000;
const POLL_MIN_MS = 4_000;

export const SENSOR_TYPES = ["PING", "CPU", "MEMORY", "DISK", "NIC", "DNS", "DHCP", "SERVICE", "PRINTER", "SMB", "SHARES", "DNS_RECORD"] as const;
export type SensorType = (typeof SENSOR_TYPES)[number];
export type SensorStatus = "UP" | "DOWN" | "WARNING" | "PAUSED" | "UNKNOWN";

/** Default thresholds (value units in parentheses). Null = status comes from state, not a number. */
export const DEFAULT_THRESHOLDS: Record<SensorType, { warn: number | null; crit: number | null; unit: string; label: string }> = {
  PING: { warn: 100, crit: 500, unit: "ms", label: "Ping" },
  CPU: { warn: 80, crit: 95, unit: "%", label: "CPU Load" },
  MEMORY: { warn: 85, crit: 95, unit: "%", label: "Memory" },
  DISK: { warn: 85, crit: 95, unit: "%", label: "Disk Space" },
  NIC: { warn: 70, crit: 90, unit: "%", label: "Traffic" },
  DNS: { warn: 200, crit: null, unit: "ms", label: "DNS Resolution" },
  DHCP: { warn: 80, crit: 95, unit: "%", label: "DHCP Scope" },
  SERVICE: { warn: null, crit: null, unit: "", label: "Windows Service" },
  PRINTER: { warn: null, crit: null, unit: "", label: "Printer Status" },
  SMB: { warn: null, crit: null, unit: "", label: "SMB (File Sharing)" },
  SHARES: { warn: null, crit: null, unit: "shares", label: "Shared Folders" },
  DNS_RECORD: { warn: null, crit: null, unit: "", label: "DNS Record" },
};

/** Value-based sensors whose thresholds can be configured. */
export const THRESHOLD_TYPES: SensorType[] = ["PING", "CPU", "MEMORY", "DISK", "NIC", "DNS", "DHCP"];

// ── deterministic variation ──────────────────────────────────────────────────────────

function hash(s: string) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0) / 4294967296;
}
/** Smoothly varying 0..1 per key over time (minute buckets, interpolated). */
function wave(key: string, t: number) {
  const m = t / 60_000;
  const a = hash(`${key}:${Math.floor(m)}`);
  const b = hash(`${key}:${Math.floor(m) + 1}`);
  const f = m - Math.floor(m);
  return a + (b - a) * f;
}
const round = (v: number, d = 1) => Math.round(v * 10 ** d) / 10 ** d;
const clamp = (v: number, lo = 0, hi = 100) => Math.max(lo, Math.min(hi, v));

// ── discovery ────────────────────────────────────────────────────────────────────────

interface SensorSeed {
  type: SensorType;
  name: string;
  target?: string;
}

function resourceSensors(r: NetworkResource & { services: InfraService[] }): SensorSeed[] {
  const out: SensorSeed[] = [{ type: "PING", name: "Ping" }];
  if (NETWORK_TYPES.includes(r.type)) {
    if (r.type !== "ACCESS_POINT") out.push({ type: "NIC", name: r.type === "SWITCH" ? "Uplink Traffic" : "WAN Traffic" });
    for (const s of r.services) if (s.name !== "Uplink") out.push({ type: "SERVICE", name: s.displayName, target: s.name });
    return out;
  }
  out.push({ type: "CPU", name: "CPU Load" }, { type: "MEMORY", name: "Memory" });
  if (r.diskCapacityGB) out.push({ type: "DISK", name: "Disk Free: D:" });
  for (const s of r.services) {
    if (r.type === "DNS_SERVER" && s.name === "DNS") out.push({ type: "DNS", name: "DNS Resolution", target: "DNS" }, { type: "SERVICE", name: s.displayName, target: s.name });
    else if (r.type === "DHCP_SERVER" && s.name === "DHCPServer") out.push({ type: "DHCP", name: "DHCP Scope 10.20.0.0/22", target: "DHCPServer" }, { type: "SERVICE", name: s.displayName, target: s.name });
    else if (r.type === "FILE_SERVER" && s.name === "LanmanServer") out.push({ type: "SMB", name: "SMB Service", target: "LanmanServer" });
    else out.push({ type: "SERVICE", name: s.displayName, target: s.name });
  }
  if (r.type === "FILE_SERVER") out.push({ type: "SHARES", name: "Shared Folders" }, { type: "DNS_RECORD", name: "DNS Record (A)" });
  return out;
}

async function addSensors(db: Db, monitorDeviceId: string, seeds: SensorSeed[]) {
  const existing = await db.monitorSensor.findMany({ where: { monitorDeviceId }, select: { type: true, target: true } });
  for (const s of seeds) {
    const target = s.target ?? "";
    if (existing.some((e) => e.type === s.type && e.target === target)) continue;
    const d = DEFAULT_THRESHOLDS[s.type];
    await db.monitorSensor.create({ data: { monitorDeviceId, type: s.type, name: s.name, target, unit: d.unit, warnThreshold: d.warn, critThreshold: d.crit } });
  }
}

/** The sensors a target supports (what "Add sensor" can offer). */
export async function supportedSensors(kind: string, targetId: string, db: Db = prisma): Promise<SensorSeed[]> {
  if (kind === "RESOURCE") {
    const r = await db.networkResource.findUnique({ where: { id: targetId }, include: { services: true } });
    return r ? resourceSensors(r) : [];
  }
  if (kind === "PRINTER") return [{ type: "PING", name: "Ping" }, { type: "PRINTER", name: "Printer Status" }];
  if (kind === "DEVICE") return [{ type: "PING", name: "Ping" }, { type: "DISK", name: "Disk Free: C:" }];
  return [];
}

/**
 * First run (an empty monitor) discovers everything: every network resource, printer and
 * workstation. Later runs only add sensors for services that appeared on already-monitored
 * resources; devices an administrator removed stay removed. `discoverAll` (the admin
 * "Auto-discover" button) adds anything not yet monitored.
 */
export async function ensureMonitoring(db: Db = prisma, opts: { discoverAll?: boolean } = {}) {
  const first = (await db.monitorDevice.count()) === 0;
  const all = first || !!opts.discoverAll;
  const existing = await db.monitorDevice.findMany({ select: { id: true, kind: true, targetId: true } });
  const has = (kind: string, id: string) => existing.find((e) => e.kind === kind && e.targetId === id);
  let added = 0;
  const resources = await db.networkResource.findMany({ include: { services: true }, orderBy: { name: "asc" } });
  for (const r of resources) {
    let md = has("RESOURCE", r.id);
    if (!md && !all) continue;
    if (!md) {
      md = await db.monitorDevice.create({ data: { kind: "RESOURCE", targetId: r.id, name: r.name, groupName: NETWORK_TYPES.includes(r.type) ? "Network Infrastructure" : "Servers", site: siteNameFor(r.name) }, select: { id: true, kind: true, targetId: true } });
      added++;
    }
    await addSensors(db, md.id, resourceSensors(r));
  }
  if (all) {
    for (const p of await db.printer.findMany({ orderBy: { name: "asc" } })) {
      if (has("PRINTER", p.id)) continue;
      const md = await db.monitorDevice.create({ data: { kind: "PRINTER", targetId: p.id, name: p.name, groupName: "Printers", site: siteNameFor(p.name, p.location) } });
      await addSensors(db, md.id, await supportedSensors("PRINTER", p.id, db));
      added++;
    }
    const devices = await db.device.findMany({ where: { retired: false, deviceType: { in: ["WINDOWS_LAPTOP", "WINDOWS_DESKTOP"] } }, include: { assignedEmployee: { select: { officeLocation: true } } }, orderBy: { hostname: "asc" } });
    for (const d of devices) {
      if (has("DEVICE", d.id)) continue;
      const md = await db.monitorDevice.create({ data: { kind: "DEVICE", targetId: d.id, name: d.hostname, groupName: "Workstations", site: siteNameFor(d.hostname, d.assignedEmployee?.officeLocation ?? "") } });
      await addSensors(db, md.id, [{ type: "PING", name: "Ping" }]);
      added++;
    }
  }
  return added;
}

// ── evaluation ───────────────────────────────────────────────────────────────────────

interface World {
  now: Date;
  t: number;
  topo: Topology;
  outages: OutageState;
  resources: Map<string, NetworkResource & { services: InfraService[] }>;
  printers: Map<string, Printer>;
  devices: Map<string, Device & { assignedEmployee: { officeLocation: string } | null }>;
  onlineClients: { location: string | null }[];
  volumes: Map<string, VolumeUsage>;
  shares: { id: string; name: string; server: string; enabled: boolean }[];
  accessFailures: Map<string, number>;
  dhcpLeases: number;
}

const DHCP_SCOPE_SIZE = 1000;

async function loadWorld(now: Date, db: Db = prisma): Promise<World> {
  const [topo, outages, resources, printers, devices, shares] = await Promise.all([
    loadTopology(db),
    outageState(db, now),
    db.networkResource.findMany({ include: { services: true } }),
    db.printer.findMany(),
    db.device.findMany({ where: { retired: false }, include: { assignedEmployee: { select: { officeLocation: true } } } }),
    db.fileShare.findMany({ select: { id: true, name: true, server: true, enabled: true } }),
  ]);
  const volumes = new Map<string, VolumeUsage>();
  for (const r of resources.filter((x) => x.type === "FILE_SERVER")) volumes.set(r.name, await volumeUsage(r.name, db));
  const since = new Date(now.getTime() - 15 * 60_000);
  const fails = await db.shareAccessLog.groupBy({ by: ["shareId"], where: { at: { gte: since }, result: { in: ["DENIED", "FAILED"] } }, _count: { _all: true } });
  const accessFailures = new Map<string, number>();
  for (const f of fails) {
    const server = shares.find((s) => s.id === f.shareId)?.server;
    if (server) accessFailures.set(server, (accessFailures.get(server) ?? 0) + f._count._all);
  }
  const win = devices.filter((d) => d.deviceType === "WINDOWS_LAPTOP" || d.deviceType === "WINDOWS_DESKTOP");
  return {
    now,
    t: now.getTime(),
    topo,
    outages,
    resources: new Map(resources.map((r) => [r.id, r])),
    printers: new Map(printers.map((p) => [p.id, p])),
    devices: new Map(devices.map((d) => [d.id, d])),
    onlineClients: win.filter((d) => d.onlineStatus === "ONLINE").map((d) => ({ location: d.assignedEmployee?.officeLocation ?? null })),
    volumes,
    shares,
    accessFailures,
    dhcpLeases: win.filter((d) => !d.staticIp && d.ipAddress).length,
  };
}

export interface Reading {
  status: SensorStatus;
  value: number | null;
  value2: number | null;
  message: string;
}

const healthyService = (s: InfraService | undefined) => !!s && s.status === "Running" && !s.blocker;

function thresholdStatus(sensor: Pick<MonitorSensor, "warnThreshold" | "critThreshold">, value: number): SensorStatus {
  if (sensor.critThreshold != null && value >= sensor.critThreshold) return "DOWN";
  if (sensor.warnThreshold != null && value >= sensor.warnThreshold) return "WARNING";
  return "UP";
}

/** Clients whose traffic crosses this resource on the way to the data center. */
function clientsThrough(w: World, name: string) {
  const below = new Set<string>();
  const node = w.topo.byName.get(name);
  if (!node) return 0;
  const stack = [node.id];
  while (stack.length) {
    const id = stack.pop()!;
    const n = w.topo.byId.get(id);
    if (!n || below.has(n.name)) continue;
    below.add(n.name);
    stack.push(...w.topo.children(id).map((c) => c.id));
  }
  return w.onlineClients.filter((c) => below.has(siteSwitchFor(c.location))).length;
}

function serverLoad(w: World, r: NetworkResource & { services: InfraService[] }) {
  const reach = w.topo.fromProbe(r.name);
  const clients = reach.ok ? w.onlineClients.filter((c) => w.topo.fromSite(c.location, r.name).ok).length : 0;
  const perClient: Record<string, number> = { FILE_SERVER: 0.12, DOMAIN_CONTROLLER: 0.07, DNS_SERVER: 0.05, DHCP_SERVER: 0.02, PRINT_SERVER: 0.04, APP_SERVER: 0.09 };
  const thrashing = r.services.some((s) => s.status === "Running" && s.blocker);
  const allStopped = r.services.length > 0 && r.services.every((s) => s.status !== "Running");
  const base = 6 + hash(`${r.id}:cpu`) * 14;
  let cpu = base + clients * (perClient[r.type] ?? 0.05) + wave(`${r.id}:cpu`, w.t) * 6;
  if (thrashing) cpu += 45;
  if (allStopped) cpu *= 0.45;
  let mem = 36 + hash(`${r.id}:mem`) * 20 + clients * 0.05 + wave(`${r.id}:mem`, w.t) * 3;
  if (thrashing) mem += 24;
  return { clients, cpu: round(clamp(cpu)), mem: round(clamp(mem)), thrashing };
}

function evaluateResource(sensor: MonitorSensor, r: NetworkResource & { services: InfraService[] }, w: World): Reading {
  const reach = w.topo.fromProbe(r.name);
  const offline = r.status === "Offline";
  const unreachable = offline || !reach.ok;
  const why = offline ? `${r.name} is offline (no response).` : (reach.reason ?? `No route: ${reach.brokenAt} is down.`);
  const svc = sensor.target ? r.services.find((s) => s.name === sensor.target) : undefined;
  switch (sensor.type as SensorType) {
    case "PING": {
      if (unreachable) return { status: "DOWN", value: null, value2: 100, message: `Request timed out. ${why}` };
      const load = NETWORK_TYPES.includes(r.type) ? 10 : serverLoad(w, r).cpu;
      // A stopped service marks the server Degraded but doesn't touch its network path.
      const degraded = r.status === "Degraded" && r.services.every((x) => x.status === "Running");
      const ms = round(0.3 + reach.hops * 0.45 + (load / 100) * 1.4 + wave(`${r.id}:ping`, w.t) * 0.7 + (degraded ? 18 : 0), 2);
      const loss = degraded ? 4 : 0;
      const st = thresholdStatus(sensor, ms);
      return { status: st === "UP" && loss ? "WARNING" : st, value: ms, value2: loss, message: `${ms} ms, ${loss}% packet loss${degraded ? ` (${r.name} is degraded)` : ""}` };
    }
    case "CPU":
    case "MEMORY": {
      if (unreachable) return { status: "DOWN", value: null, value2: null, message: `No data: ${why}` };
      const l = serverLoad(w, r);
      const v = sensor.type === "CPU" ? l.cpu : l.mem;
      const st = thresholdStatus(sensor, v);
      const totalGB = r.type === "FILE_SERVER" ? 32 : 16;
      return { status: st, value: v, value2: sensor.type === "MEMORY" ? round(totalGB * (1 - v / 100), 2) : null, message: sensor.type === "CPU" ? `${v}% average load across cores${l.thrashing ? " — a service is crash-looping" : ""}` : `${v}% used (${round(totalGB * (1 - v / 100), 1)} GB available of ${totalGB} GB)` };
    }
    case "DISK": {
      if (unreachable) return { status: "DOWN", value: null, value2: null, message: `No data: ${why}` };
      const logFull = r.services.find((s) => s.blockerFix === "clear-log-volume" && s.blocker);
      if (logFull) return { status: "DOWN", value: 99.6, value2: 0.2, message: `Log volume full: ${logFull.blocker}` };
      const v = w.volumes.get(r.name);
      const cap = r.diskCapacityGB ?? 0;
      const used = v ? v.usedGB : (r.diskSystemUsedGB ?? 0);
      const pct = cap ? round((used / cap) * 100) : 0;
      const free = round(Math.max(0, cap - used), 2);
      return { status: thresholdStatus(sensor, pct), value: pct, value2: free, message: `${pct}% used, ${free} GB free of ${cap} GB` };
    }
    case "NIC": {
      if (offline) return { status: "DOWN", value: null, value2: null, message: `Interface down: ${r.name} is offline.` };
      const uplink = r.services.find((s) => s.name === "Uplink");
      if (uplink && !healthyService(uplink)) return { status: "DOWN", value: 0, value2: 1200 + Math.round(wave(`${r.id}:err`, w.t) * 300), message: `${uplink.displayName} is down (link errors, no traffic).` };
      if (!reach.ok) return { status: "DOWN", value: null, value2: null, message: `No data: ${why}` };
      const clients = clientsThrough(w, r.name) + (r.type === "ROUTER" ? w.onlineClients.length * 0.3 : 0);
      const pct = round(clamp(2 + clients * 0.35 + wave(`${r.id}:nic`, w.t) * 6));
      return { status: thresholdStatus(sensor, pct), value: pct, value2: 0, message: `${pct}% of 1 Gbit/s (${round(pct * 10, 0)} Mbit/s), 0 errors` };
    }
    case "DNS": {
      if (unreachable) return { status: "DOWN", value: null, value2: null, message: `Resolution failed: ${why}` };
      if (!healthyService(svc)) return { status: "DOWN", value: null, value2: null, message: `Resolution failed: ${svc?.displayName ?? "DNS Server"} ${svc?.status === "Running" ? `won't stay up (${svc.blocker})` : "is stopped"}.` };
      const ms = round(1.5 + wave(`${r.id}:dns`, w.t) * 3, 2);
      return { status: thresholdStatus(sensor, ms), value: ms, value2: null, message: `Resolved the domain controllers' SRV records in ${ms} ms` };
    }
    case "DHCP": {
      if (unreachable) return { status: "DOWN", value: null, value2: null, message: `No response: ${why}` };
      if (!healthyService(svc)) return { status: "DOWN", value: null, value2: null, message: `DHCP Server service ${svc?.status === "Running" ? `is failing: ${svc.blocker}` : "is stopped"}; no leases are being offered.` };
      const pct = round((w.dhcpLeases / DHCP_SCOPE_SIZE) * 100);
      return { status: thresholdStatus(sensor, pct), value: pct, value2: DHCP_SCOPE_SIZE - w.dhcpLeases, message: `${w.dhcpLeases} of ${DHCP_SCOPE_SIZE} addresses leased (${DHCP_SCOPE_SIZE - w.dhcpLeases} available)` };
    }
    case "SERVICE":
    case "SMB": {
      if (unreachable) return { status: "DOWN", value: null, value2: null, message: `Can't query the service: ${why}` };
      if (!svc) return { status: "UNKNOWN", value: null, value2: null, message: `${sensor.target} isn't installed on ${r.name}.` };
      if (svc.status !== "Running") return { status: "DOWN", value: 0, value2: null, message: `${svc.displayName} is stopped.` };
      if (svc.blocker) return { status: "WARNING", value: 1, value2: null, message: `${svc.displayName} is running but failing: ${svc.blocker}` };
      return { status: "UP", value: 1, value2: null, message: `${svc.displayName} is running.` };
    }
    case "SHARES": {
      const mine = w.shares.filter((s) => s.server === r.name);
      const errors = w.accessFailures.get(r.name) ?? 0;
      const smb = r.services.find((s) => s.name === "LanmanServer");
      if (unreachable || !healthyService(smb)) return { status: "DOWN", value: 0, value2: errors, message: `0 of ${mine.length} shares available: ${unreachable ? why : "the Server (SMB) service isn't running."}` };
      const off = mine.filter((s) => !s.enabled);
      const vol = w.volumes.get(r.name);
      const full = vol?.freeGB != null && vol.freeGB < 0.5;
      const status: SensorStatus = full ? "DOWN" : off.length ? "WARNING" : "UP";
      return { status, value: mine.length - off.length, value2: errors, message: `${mine.length - off.length} of ${mine.length} shares available${off.length ? ` (disabled: ${off.map((s) => s.name).join(", ")})` : ""}${full ? "; volume D: is full — writes fail" : ""}; ${errors} failed or denied access attempt(s) in the last 15 minutes` };
    }
    case "DNS_RECORD": {
      if (w.outages.dnsDown) return { status: "DOWN", value: null, value2: null, message: `No DNS server answered for ${r.name}.` };
      if (r.dnsRecordIp && r.dnsRecordIp !== r.ipAddress) return { status: "DOWN", value: null, value2: null, message: `${r.name} resolves to ${r.dnsRecordIp}, but the server is at ${r.ipAddress} (stale A record).` };
      return { status: "UP", value: null, value2: null, message: `${r.name} resolves to ${r.ipAddress}.` };
    }
    default:
      return { status: "UNKNOWN", value: null, value2: null, message: `${sensor.type} sensors aren't supported on ${r.name}.` };
  }
}

function evaluatePrinter(sensor: MonitorSensor, p: Printer, w: World): Reading {
  const sw = siteSwitchFor(p.location);
  const reach = w.topo.fromProbe(sw);
  const offline = p.status === "Offline";
  if (sensor.type === "PING") {
    if (!reach.ok) return { status: "DOWN", value: null, value2: 100, message: `Request timed out: ${reach.reason ?? `${reach.brokenAt} is down`}.` };
    if (offline) return { status: "DOWN", value: null, value2: 100, message: `Request timed out: ${p.name} (${p.ipAddress}) is offline.` };
    const ms = round(0.8 + reach.hops * 0.5 + wave(`${p.id}:ping`, w.t), 2);
    return { status: thresholdStatus(sensor, ms), value: ms, value2: 0, message: `${ms} ms, 0% packet loss` };
  }
  if (sensor.type === "PRINTER") {
    if (!reach.ok || offline) return { status: "DOWN", value: 0, value2: p.queuedJobs, message: `${p.name} isn't responding (SNMP).` };
    if (!p.spoolerRunning) return { status: "DOWN", value: 0, value2: p.queuedJobs, message: `Print queue stopped; ${p.queuedJobs} job(s) waiting.` };
    if (p.status === "Error") return { status: "DOWN", value: 0, value2: p.queuedJobs, message: `Printer error. ${p.queuedJobs} job(s) waiting.` };
    if (p.consumablesStatus === "Out of Paper") return { status: "WARNING", value: 1, value2: p.queuedJobs, message: `Paper: tray empty. ${p.queuedJobs} job(s) waiting.` };
    if (p.consumablesStatus === "Low Toner" || p.status === "Low Toner") return { status: "WARNING", value: 1, value2: p.queuedJobs, message: "Toner low (replace soon). Paper OK." };
    if (p.consumablesStatus === "Needs Maintenance") return { status: "WARNING", value: 1, value2: p.queuedJobs, message: "Maintenance kit required." };
    return { status: "UP", value: 1, value2: p.queuedJobs, message: `Ready. Paper OK, toner OK, ${p.queuedJobs} job(s) queued.` };
  }
  return { status: "UNKNOWN", value: null, value2: null, message: "Not supported for printers." };
}

function evaluateDevice(sensor: MonitorSensor, d: World["devices"] extends Map<string, infer V> ? V : never, w: World): Reading {
  const reach = w.topo.fromProbe(siteSwitchFor(d.assignedEmployee?.officeLocation));
  if (sensor.type === "PING") {
    if (d.onlineStatus !== "ONLINE") return { status: "DOWN", value: null, value2: 100, message: `Request timed out: ${d.hostname} is ${d.onlineStatus.toLowerCase()}.` };
    if (!reach.ok) return { status: "DOWN", value: null, value2: 100, message: `Request timed out: ${reach.reason ?? `${reach.brokenAt} is down`}.` };
    const ms = round(0.9 + reach.hops * 0.5 + wave(`${d.id}:ping`, w.t) * 1.5, 2);
    return { status: thresholdStatus(sensor, ms), value: ms, value2: 0, message: `${ms} ms, 0% packet loss` };
  }
  if (sensor.type === "DISK") {
    if (d.onlineStatus !== "ONLINE" || !reach.ok) return { status: "DOWN", value: null, value2: null, message: `No data: ${d.hostname} isn't reachable.` };
    const cap = d.storageGB - 0.85;
    // Same model as Disk Management (workstationService.listVolumes).
    const used = Math.min(cap - 1, 38 + (hash(d.id) * 1e9 % Math.max(1, Math.round(d.storageGB * 0.35))));
    const pct = round((used / cap) * 100);
    return { status: thresholdStatus(sensor, pct), value: pct, value2: round(cap - used, 1), message: `${pct}% used on C:` };
  }
  return { status: "UNKNOWN", value: null, value2: null, message: "Not supported for workstations." };
}

export function evaluateSensor(sensor: MonitorSensor, md: MonitorDevice, w: World): Reading {
  if (md.paused || sensor.paused) return { status: "PAUSED", value: null, value2: null, message: md.paused ? `Paused (device)${md.pausedReason ? `: ${md.pausedReason}` : ""}` : "Paused by an administrator" };
  if (md.kind === "RESOURCE") {
    const r = w.resources.get(md.targetId);
    return r ? evaluateResource(sensor, r, w) : { status: "UNKNOWN", value: null, value2: null, message: "The monitored resource no longer exists." };
  }
  if (md.kind === "PRINTER") {
    const p = w.printers.get(md.targetId);
    return p ? evaluatePrinter(sensor, p, w) : { status: "UNKNOWN", value: null, value2: null, message: "The monitored printer no longer exists." };
  }
  const d = w.devices.get(md.targetId);
  return d ? evaluateDevice(sensor, d, w) : { status: "UNKNOWN", value: null, value2: null, message: "The monitored computer is retired or no longer exists." };
}

// ── polling ──────────────────────────────────────────────────────────────────────────

const globalForMonitor = globalThis as unknown as { __mrtaMonitorChain?: Promise<unknown>; __mrtaMonitorLast?: number; __mrtaMonitorPruned?: number };

/** One poll of every sensor. Serialized; `force` skips the minimum interval (tests, admin actions). */
export function pollMonitoring(now: Date = new Date(), opts: { force?: boolean } = {}): Promise<{ checked: number; changed: number }> {
  const previous = globalForMonitor.__mrtaMonitorChain ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(async () => {
    if (!opts.force && globalForMonitor.__mrtaMonitorLast && now.getTime() - globalForMonitor.__mrtaMonitorLast < POLL_MIN_MS) return { checked: 0, changed: 0 };
    globalForMonitor.__mrtaMonitorLast = now.getTime();
    return poll(now);
  });
  globalForMonitor.__mrtaMonitorChain = next.catch(() => undefined);
  return next;
}

async function poll(now: Date) {
  if ((await prisma.monitorDevice.count()) === 0) await ensureMonitoring();
  const devices = await prisma.monitorDevice.findMany({ include: { sensors: true } });
  const w = await loadWorld(now);
  const samples: Prisma.SensorSampleCreateManyInput[] = [];
  let changed = 0;
  let checked = 0;
  for (const md of devices) {
    for (const s of md.sensors) {
      checked++;
      const r = evaluateSensor(s, md, w);
      const statusChanged = r.status !== s.status;
      const due = !s.lastSampleAt || now.getTime() - s.lastSampleAt.getTime() >= SAMPLE_MS;
      if (statusChanged) changed++;
      if (statusChanged || due || r.message !== s.message) {
        await prisma.monitorSensor.update({
          where: { id: s.id },
          data: {
            status: r.status,
            lastValue: r.value,
            lastValue2: r.value2,
            message: r.message,
            lastCheckAt: now,
            ...(r.status === "UP" ? { lastUpAt: now } : r.status === "DOWN" ? { lastDownAt: now } : {}),
            ...(statusChanged ? { statusSince: now } : {}),
            ...(due || statusChanged ? { lastSampleAt: now } : {}),
          },
        });
      }
      if ((due || statusChanged) && r.status !== "PAUSED") samples.push({ sensorId: s.id, at: now, value: r.value, value2: r.value2, status: r.status });
      if (r.status !== "PAUSED" && r.status !== "UNKNOWN") await reconcileAlert(s, md, r, now);
    }
  }
  if (samples.length) await prisma.sensorSample.createMany({ data: samples });
  if (!globalForMonitor.__mrtaMonitorPruned || now.getTime() - globalForMonitor.__mrtaMonitorPruned > SAMPLE_MS) {
    globalForMonitor.__mrtaMonitorPruned = now.getTime();
    await prisma.sensorSample.deleteMany({ where: { at: { lt: new Date(now.getTime() - RETENTION_MS) } } });
    await prisma.shareAccessLog.deleteMany({ where: { at: { lt: new Date(now.getTime() - ACCESS_LOG_RETENTION_MS) } } });
    await prisma.monitorAlert.deleteMany({ where: { status: "RECOVERED", recoveredAt: { lt: new Date(now.getTime() - 7 * 86_400_000) } } });
  }
  await correlateAlerts(now);
  return { checked, changed };
}

async function reconcileAlert(s: MonitorSensor, md: MonitorDevice, r: Reading, now: Date) {
  const active = await prisma.monitorAlert.findFirst({ where: { sensorId: s.id, status: "ACTIVE" } });
  if (r.status === "UP") {
    if (active) await prisma.monitorAlert.update({ where: { id: active.id }, data: { status: "RECOVERED", recoveredAt: now, lastValue: r.value, diagnostic: `${active.diagnostic ?? ""}\nRecovered: ${r.message}`.trim() } });
    return;
  }
  // Workstations going offline are routine: a warning, not a critical alarm.
  const severity = r.status === "DOWN" && md.kind !== "DEVICE" ? "CRITICAL" : "WARNING";
  if (!active) {
    await prisma.monitorAlert.create({ data: { sensorId: s.id, deviceName: md.name, sensorName: s.name, targetKind: md.kind, targetId: md.targetId, severity, message: `${s.name} on ${md.name}: ${r.status === "DOWN" ? "Down" : "Warning"}`, diagnostic: r.message, lastValue: r.value, startedAt: now } });
  } else if (active.severity !== severity || active.diagnostic !== r.message) {
    await prisma.monitorAlert.update({ where: { id: active.id }, data: { severity: severity === "CRITICAL" || active.severity === "CRITICAL" ? "CRITICAL" : "WARNING", message: `${s.name} on ${md.name}: ${r.status === "DOWN" ? "Down" : "Warning"}`, diagnostic: r.message, lastValue: r.value } });
  }
}

// ── correlation with tickets and major incidents ─────────────────────────────────────

const OPEN_TICKET = ["NEW", "ASSIGNED", "IN_PROGRESS", "REOPENED", "PENDING_USER", "PENDING_VENDOR"] as const;

/** Open tickets whose fix depends on this resource (directly, or through a share it hosts). */
export async function ticketsDependingOn(resourceId: string, db: Db = prisma) {
  const r = await db.networkResource.findUnique({ where: { id: resourceId } });
  if (!r) return [];
  const topo = await loadTopology(db);
  // Everything behind this device on the network.
  const behind = new Set<string>([r.id]);
  const stack = [r.id];
  while (stack.length)
    for (const c of topo.children(stack.pop()!))
      if (!behind.has(c.id)) {
        behind.add(c.id);
        stack.push(c.id);
      }
  const names = [...behind].map((id) => topo.byId.get(id)?.name).filter((n): n is string => !!n);
  const shareIds = (await db.fileShare.findMany({ where: { server: { in: names } }, select: { id: true } })).map((s) => s.id);
  const keys = [...behind, ...shareIds];
  const tickets = await db.ticket.findMany({ where: { archived: false, status: { in: [...OPEN_TICKET] }, resolutionCheck: { not: null } }, select: { id: true, number: true, status: true, shortDescription: true, requestingEmployeeId: true, majorIncidentId: true, resolutionCheck: true, createdAt: true } });
  return tickets.filter((t) => keys.some((k) => t.resolutionCheck!.includes(k)));
}

/** What actually has to be fixed for a down resource: the first failed device on its path, or its stopped services. */
export async function rootFor(resourceId: string, db: Db = prisma) {
  const r = await db.networkResource.findUnique({ where: { id: resourceId }, include: { services: true } });
  if (!r) return null;
  const topo = await loadTopology(db);
  const path = topo.fromProbe(r.name);
  const culprit = !path.ok && path.brokenAt && path.brokenAt !== r.name ? await db.networkResource.findUnique({ where: { name: path.brokenAt }, include: { services: true } }) : r;
  if (!culprit) return null;
  if (culprit.status === "Offline") return { resource: culprit, check: `network_resource_online:${culprit.id}`, what: `${culprit.name} is offline` };
  const bad = culprit.services.filter((s) => s.status !== "Running" || s.blocker);
  if (!bad.length) return null;
  return { resource: culprit, check: bad.map((s) => `infra_service_running:${culprit.id}:${s.name}`).join("&&"), what: `${bad.map((s) => s.displayName).join(", ")} on ${culprit.name} ${bad.some((s) => s.status !== "Running") ? "stopped" : "failing"}` };
}

const CORRELATION_MIN_REPORTERS = 2;

async function correlateAlerts(now: Date) {
  const alerts = await prisma.monitorAlert.findMany({ where: { status: "ACTIVE", severity: "CRITICAL", targetKind: "RESOURCE" } });
  if (!alerts.length) return;
  const { createMonitoringIncident } = await import("@/server/services/majorIncidentService");
  const { ensureSystemOperator } = await import("@/server/services/systemOperator");
  for (const resourceId of [...new Set(alerts.map((a) => a.targetId))]) {
    const root = await rootFor(resourceId);
    if (!root) continue;
    const open = await prisma.majorIncident.findFirst({ where: { status: { in: ["INVESTIGATING", "IDENTIFIED", "MITIGATING", "MONITORING"] }, OR: [{ rootCheck: { contains: root.resource.id } }, { rootCheck: { contains: resourceId } }] } });
    if (open) await prisma.monitorAlert.updateMany({ where: { targetId: resourceId, status: "ACTIVE", majorIncidentId: null }, data: { majorIncidentId: open.id } });
    const tickets = (await ticketsDependingOn(root.resource.id)).filter((t) => !t.majorIncidentId);
    const reporters = new Set(tickets.map((t) => t.requestingEmployeeId));
    // Fewer reports than an outage needs are only linked to an incident about the cause itself (the one
    // createMonitoringIncident links to). `open` can be about the alerting device while the cause is upstream.
    const aboutCause = open?.rootCheck.includes(root.resource.id) ? open : await prisma.majorIncident.findFirst({ where: { status: { in: ["INVESTIGATING", "IDENTIFIED", "MITIGATING", "MONITORING"] }, rootCheck: { contains: root.resource.id } }, select: { id: true } });
    if (reporters.size < CORRELATION_MIN_REPORTERS && !aboutCause) continue;
    if (!tickets.length) continue;
    const inc = await createMonitoringIncident({ resourceId: root.resource.id, rootCheck: root.check, title: `Multiple reports: ${root.resource.type === "FILE_SERVER" ? "shared drives unavailable" : "services unavailable"} (${root.resource.name})`, summary: `${root.what}, so everything that depends on it is unavailable.`, services: [root.resource.type === "FILE_SERVER" ? "File shares" : root.resource.type.replaceAll("_", " ").toLowerCase()], ticketIds: tickets.map((t) => t.id), actor: await ensureSystemOperator(), now });
    if (inc) await prisma.monitorAlert.updateMany({ where: { targetId: { in: [resourceId, root.resource.id] }, status: "ACTIVE" }, data: { majorIncidentId: inc.id } });
  }
}

// ── read models ──────────────────────────────────────────────────────────────────────

const STATUS_RANK: Record<string, number> = { DOWN: 0, WARNING: 1, UNKNOWN: 2, PAUSED: 3, UP: 4 };
const worst = (statuses: string[]) => statuses.reduce((a, b) => (STATUS_RANK[b] < STATUS_RANK[a] ? b : a), "UP");

export async function monitoringDashboard(now = new Date()) {
  await pollMonitoring(now);
  const devices = await prisma.monitorDevice.findMany({ include: { sensors: { orderBy: [{ type: "asc" }, { name: "asc" }] } }, orderBy: [{ groupName: "asc" }, { name: "asc" }] });
  const sensors = devices.flatMap((d) => d.sensors);
  const count = (st: string) => sensors.filter((s) => s.status === st).length;
  const alerts = await prisma.monitorAlert.findMany({ where: { status: "ACTIVE" }, orderBy: [{ severity: "asc" }, { startedAt: "desc" }] });
  const recent = await prisma.monitorAlert.findMany({ where: { status: "RECOVERED" }, orderBy: { recoveredAt: "desc" }, take: 10 });
  // Availability: share of non-paused samples that weren't Down, over the retention window.
  const since = new Date(now.getTime() - RETENTION_MS);
  const [total, down] = await Promise.all([prisma.sensorSample.count({ where: { at: { gte: since } } }), prisma.sensorSample.count({ where: { at: { gte: since }, status: "DOWN" } })]);
  const pingIds = sensors.filter((s) => s.type === "PING").map((s) => s.id);
  const buckets = await availabilityBuckets(pingIds, since, now);
  const groups = new Map<string, Map<string, typeof devices>>();
  for (const d of devices) {
    const site = groups.get(d.site) ?? new Map();
    site.set(d.groupName, [...(site.get(d.groupName) ?? []), d]);
    groups.set(d.site, site);
  }
  const shapeDevice = (d: (typeof devices)[number]) => ({
    id: d.id,
    name: d.name,
    kind: d.kind,
    targetId: d.targetId,
    groupName: d.groupName,
    site: d.site,
    paused: d.paused,
    status: d.paused ? "PAUSED" : worst(d.sensors.map((s) => s.status)),
    counts: { up: d.sensors.filter((s) => s.status === "UP").length, down: d.sensors.filter((s) => s.status === "DOWN").length, warning: d.sensors.filter((s) => s.status === "WARNING").length, other: d.sensors.filter((s) => ["PAUSED", "UNKNOWN"].includes(s.status)).length },
    sensors: d.sensors.map(shapeSensor),
  });
  return {
    polledAt: now.toISOString(),
    totals: { devices: devices.length, sensors: sensors.length, up: count("UP"), down: count("DOWN"), warning: count("WARNING"), paused: count("PAUSED"), unknown: count("UNKNOWN") },
    health: sensors.length ? Math.round((count("UP") / Math.max(1, sensors.length - count("PAUSED"))) * 1000) / 10 : 100,
    availability: total ? Math.round(((total - down) / total) * 10000) / 100 : null,
    alerts: { active: alerts.length, unacknowledged: alerts.filter((a) => !a.acknowledgedAt).length, list: alerts.map(shapeAlert) },
    recentOutages: recent.map(shapeAlert),
    availabilityHistory: buckets,
    tree: [...groups.entries()].sort(([a], [b]) => (a === "Headquarters" ? -1 : b === "Headquarters" ? 1 : a.localeCompare(b))).map(([site, gs]) => ({
      site,
      groups: [...gs.entries()].sort(([a], [b]) => GROUP_ORDER.indexOf(a) - GROUP_ORDER.indexOf(b)).map(([name, ds]) => ({ name, status: worst(ds.map((d) => (d.paused ? "PAUSED" : worst(d.sensors.map((s) => s.status))))), devices: ds.map(shapeDevice) })),
    })),
  };
}
const GROUP_ORDER = ["Network Infrastructure", "Servers", "Printers", "Workstations"];

async function availabilityBuckets(sensorIds: string[], since: Date, now: Date) {
  if (!sensorIds.length) return [];
  const rows = await prisma.sensorSample.findMany({ where: { sensorId: { in: sensorIds }, at: { gte: since } }, select: { at: true, status: true } });
  const size = 10 * 60_000;
  const out: { at: string; availability: number | null }[] = [];
  for (let t = Math.floor(since.getTime() / size) * size; t <= now.getTime(); t += size) {
    const inB = rows.filter((r) => r.at.getTime() >= t && r.at.getTime() < t + size);
    out.push({ at: new Date(t).toISOString(), availability: inB.length ? Math.round((inB.filter((r) => r.status !== "DOWN").length / inB.length) * 1000) / 10 : null });
  }
  return out;
}

export function shapeSensor(s: MonitorSensor) {
  return { id: s.id, type: s.type, name: s.name, target: s.target, unit: s.unit, status: s.status, lastValue: s.lastValue, lastValue2: s.lastValue2, message: s.message, warnThreshold: s.warnThreshold, critThreshold: s.critThreshold, paused: s.paused, lastCheckAt: s.lastCheckAt?.toISOString() ?? null, lastUpAt: s.lastUpAt?.toISOString() ?? null, lastDownAt: s.lastDownAt?.toISOString() ?? null, statusSince: s.statusSince.toISOString(), configurable: THRESHOLD_TYPES.includes(s.type as SensorType) };
}

export function shapeAlert(a: Prisma.MonitorAlertGetPayload<object>) {
  return { id: a.id, sensorId: a.sensorId, deviceName: a.deviceName, sensorName: a.sensorName, targetKind: a.targetKind, targetId: a.targetId, severity: a.severity, status: a.status, message: a.message, diagnostic: a.diagnostic, lastValue: a.lastValue, startedAt: a.startedAt.toISOString(), recoveredAt: a.recoveredAt?.toISOString() ?? null, acknowledgedAt: a.acknowledgedAt?.toISOString() ?? null, acknowledgedByName: a.acknowledgedByName, ackNote: a.ackNote, majorIncidentId: a.majorIncidentId, ticketId: a.ticketId };
}

export async function sensorDetail(sensorId: string, rangeMs = RETENTION_MS, now = new Date()) {
  const s = await prisma.monitorSensor.findUnique({ where: { id: sensorId }, include: { monitorDevice: true } });
  if (!s) throw new MonitorError("No MonitorSensor found", 404);
  const samples = await prisma.sensorSample.findMany({ where: { sensorId, at: { gte: new Date(now.getTime() - rangeMs) } }, orderBy: { at: "asc" }, select: { at: true, value: true, value2: true, status: true } });
  const alerts = await prisma.monitorAlert.findMany({ where: { sensorId }, orderBy: { startedAt: "desc" }, take: 20 });
  const lastFailed = await prisma.sensorSample.findFirst({ where: { sensorId, status: "DOWN" }, orderBy: { at: "desc" }, select: { at: true } });
  const related = await relatedWork(s.monitorDevice.kind, s.monitorDevice.targetId);
  return {
    sensor: shapeSensor(s),
    device: { id: s.monitorDevice.id, name: s.monitorDevice.name, kind: s.monitorDevice.kind, targetId: s.monitorDevice.targetId, groupName: s.monitorDevice.groupName, site: s.monitorDevice.site, paused: s.monitorDevice.paused },
    lastFailedCheck: (s.lastDownAt ?? lastFailed?.at)?.toISOString() ?? null,
    samples: samples.map((x) => ({ at: x.at.toISOString(), value: x.value, value2: x.value2, status: x.status })),
    events: alerts.map(shapeAlert),
    ...related,
  };
}

/** Tickets and incidents tied to a monitored target. */
export async function relatedWork(kind: string, targetId: string) {
  const tickets = kind === "RESOURCE" ? await ticketsDependingOn(targetId) : await prisma.ticket.findMany({ where: { archived: false, status: { notIn: ["CLOSED"] }, OR: [{ affectedDeviceId: targetId }, { resolutionCheck: { contains: targetId } }] }, select: { id: true, number: true, status: true, shortDescription: true, requestingEmployeeId: true, majorIncidentId: true, resolutionCheck: true, createdAt: true }, take: 20 });
  const incidents = await prisma.majorIncident.findMany({ where: { OR: [{ rootCheck: { contains: targetId } }, { id: { in: [...new Set(tickets.map((t) => t.majorIncidentId).filter((x): x is string => !!x))] } }] }, orderBy: { startedAt: "desc" }, take: 10, select: { id: true, number: true, title: true, status: true, severity: true, startedAt: true } });
  return {
    tickets: tickets.map((t) => ({ id: t.id, number: t.number, status: t.status, shortDescription: t.shortDescription, majorIncidentId: t.majorIncidentId })),
    incidents: incidents.map((i) => ({ ...i, startedAt: i.startedAt.toISOString() })),
  };
}

/** Topology for the map: nodes (network gear, servers, printers grouped by switch) and links with status. */
export async function topologyView(now = new Date()) {
  await pollMonitoring(now);
  const topo = await loadTopology();
  const monitored = await prisma.monitorDevice.findMany({ include: { sensors: { select: { status: true } } } });
  const statusOf = (kind: string, id: string) => {
    const m = monitored.find((d) => d.kind === kind && d.targetId === id);
    return m ? (m.paused ? "PAUSED" : worst(m.sensors.map((s) => s.status))) : "UNKNOWN";
  };
  const resources = await prisma.networkResource.findMany({ orderBy: { name: "asc" } });
  const printers = await prisma.printer.findMany({ orderBy: { name: "asc" } });
  const devices = await prisma.device.findMany({ where: { retired: false, deviceType: { in: ["WINDOWS_LAPTOP", "WINDOWS_DESKTOP"] } }, include: { assignedEmployee: { select: { officeLocation: true } } } });
  const nodes = [
    ...resources.map((r) => ({ id: r.id, kind: "RESOURCE", name: r.name, type: r.type, ip: r.ipAddress, parentId: r.uplinkId, status: statusOf("RESOURCE", r.id), reachable: topo.fromProbe(r.name).ok, monitorId: monitored.find((m) => m.kind === "RESOURCE" && m.targetId === r.id)?.id ?? null })),
    ...printers.map((p) => {
      const sw = topo.byName.get(siteSwitchFor(p.location));
      return { id: p.id, kind: "PRINTER", name: p.name, type: "PRINTER", ip: p.ipAddress, parentId: sw?.id ?? null, status: statusOf("PRINTER", p.id), reachable: sw ? topo.fromProbe(sw.name).ok && p.status !== "Offline" : false, monitorId: monitored.find((m) => m.kind === "PRINTER" && m.targetId === p.id)?.id ?? null };
    }),
  ];
  // Workstations are summarized per access switch rather than drawn one by one.
  const endpoints = new Map<string, { total: number; online: number; reachable: number }>();
  for (const d of devices) {
    const sw = siteSwitchFor(d.assignedEmployee?.officeLocation);
    const e = endpoints.get(sw) ?? { total: 0, online: 0, reachable: 0 };
    e.total++;
    if (d.onlineStatus === "ONLINE") {
      e.online++;
      if (topo.fromProbe(sw).ok) e.reachable++;
    }
    endpoints.set(sw, e);
  }
  for (const [sw, e] of endpoints) {
    const swNode = topo.byName.get(sw);
    if (swNode) nodes.push({ id: `endpoints:${swNode.id}`, kind: "ENDPOINTS", name: `${e.total} workstations`, type: "WORKSTATIONS", ip: "", parentId: swNode.id, status: e.reachable === e.online ? (e.online ? "UP" : "UNKNOWN") : "DOWN", reachable: e.reachable > 0, monitorId: null });
  }
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const links = nodes.filter((n) => n.parentId && byId.has(n.parentId)).map((n) => {
    const parent = byId.get(n.parentId!)!;
    const pNode = topo.byId.get(parent.id);
    const cNode = topo.byId.get(n.id);
    const up = (pNode ? pNode.up && topo.fromProbe(pNode.name).ok : true) && (cNode ? cNode.up : n.reachable);
    return { from: parent.id, to: n.id, up };
  });
  return { probe: PROBE, nodes, links, endpoints: Object.fromEntries(endpoints) };
}

// ── administration ───────────────────────────────────────────────────────────────────

export class MonitorError extends Error {
  constructor(
    message: string,
    public status = 400
  ) {
    super(message);
  }
}

export async function acknowledgeAlert(alertId: string, note: string | null | undefined, actor: Operator) {
  const a = await prisma.monitorAlert.findUnique({ where: { id: alertId } });
  if (!a) throw new MonitorError("Alert not found.", 404);
  if (a.status !== "ACTIVE") throw new MonitorError("Only active alerts can be acknowledged.");
  if (a.acknowledgedAt) throw new MonitorError(`Already acknowledged by ${a.acknowledgedByName}.`, 409);
  // Acknowledging records ownership only; the sensor keeps checking the real state.
  await prisma.monitorAlert.update({ where: { id: alertId }, data: { acknowledgedAt: new Date(), acknowledgedByName: actor.displayName, ackNote: note?.trim() || null } });
  await logAudit({ actor, action: "MONITOR_ALERT_ACK", targetType: "MonitorAlert", targetId: alertId, details: `${a.deviceName} / ${a.sensorName}${note?.trim() ? `: ${note.trim()}` : ""}` });
}

export async function setSensorThresholds(sensorId: string, input: { warn: number | null; crit: number | null }, actor: Operator) {
  const s = await prisma.monitorSensor.findUnique({ where: { id: sensorId }, include: { monitorDevice: true } });
  if (!s) throw new MonitorError("Sensor not found.", 404);
  if (!THRESHOLD_TYPES.includes(s.type as SensorType)) throw new MonitorError(`${DEFAULT_THRESHOLDS[s.type as SensorType]?.label ?? s.type} sensors report state, not a value; there are no thresholds to set.`);
  for (const v of [input.warn, input.crit]) if (v != null && (!Number.isFinite(v) || v < 0 || (s.unit === "%" && v > 100))) throw new MonitorError(`Thresholds must be ${s.unit === "%" ? "between 0 and 100" : "positive numbers"}.`);
  if (input.warn != null && input.crit != null && input.warn >= input.crit) throw new MonitorError("The warning threshold must be below the critical threshold.");
  await prisma.monitorSensor.update({ where: { id: sensorId }, data: { warnThreshold: input.warn, critThreshold: input.crit } });
  await logAudit({ actor, action: "MONITOR_THRESHOLDS", targetType: "MonitorSensor", targetId: sensorId, details: `${s.monitorDevice.name} / ${s.name}: warning ${input.warn ?? "none"}, critical ${input.crit ?? "none"} (was ${s.warnThreshold ?? "none"}/${s.critThreshold ?? "none"})` });
  await pollMonitoring(new Date(), { force: true });
}

export async function setPaused(target: { sensorId?: string; deviceId?: string }, paused: boolean, reason: string | null, actor: Operator) {
  if (target.sensorId) {
    const s = await prisma.monitorSensor.findUnique({ where: { id: target.sensorId }, include: { monitorDevice: true } });
    if (!s) throw new MonitorError("Sensor not found.", 404);
    await prisma.monitorSensor.update({ where: { id: s.id }, data: { paused } });
    await logAudit({ actor, action: paused ? "MONITOR_PAUSE" : "MONITOR_RESUME", targetType: "MonitorSensor", targetId: s.id, details: `${s.monitorDevice.name} / ${s.name}${reason ? `: ${reason}` : ""}` });
  } else if (target.deviceId) {
    const d = await prisma.monitorDevice.findUnique({ where: { id: target.deviceId } });
    if (!d) throw new MonitorError("Monitored device not found.", 404);
    await prisma.monitorDevice.update({ where: { id: d.id }, data: { paused, pausedReason: paused ? reason?.trim() || null : null } });
    await logAudit({ actor, action: paused ? "MONITOR_PAUSE" : "MONITOR_RESUME", targetType: "MonitorDevice", targetId: d.id, details: `${d.name}${reason ? `: ${reason}` : ""}` });
  }
  await pollMonitoring(new Date(), { force: true });
}

/** Targets not yet monitored (for "Add device"). */
export async function unmonitoredTargets() {
  const have = await prisma.monitorDevice.findMany({ select: { kind: true, targetId: true } });
  const has = (k: string, id: string) => have.some((h) => h.kind === k && h.targetId === id);
  const [resources, printers, devices] = await Promise.all([prisma.networkResource.findMany({ orderBy: { name: "asc" } }), prisma.printer.findMany({ orderBy: { name: "asc" } }), prisma.device.findMany({ where: { retired: false, deviceType: { in: ["WINDOWS_LAPTOP", "WINDOWS_DESKTOP"] } }, orderBy: { hostname: "asc" } })]);
  return [
    ...resources.filter((r) => !has("RESOURCE", r.id)).map((r) => ({ kind: "RESOURCE", id: r.id, name: r.name, detail: r.type.replaceAll("_", " ").toLowerCase() })),
    ...printers.filter((p) => !has("PRINTER", p.id)).map((p) => ({ kind: "PRINTER", id: p.id, name: p.name, detail: p.location })),
    ...devices.filter((d) => !has("DEVICE", d.id)).map((d) => ({ kind: "DEVICE", id: d.id, name: d.hostname, detail: d.deviceType === "WINDOWS_DESKTOP" ? "desktop" : "laptop" })),
  ];
}

export async function addMonitoredDevice(kind: string, targetId: string, actor: Operator) {
  if (!["RESOURCE", "PRINTER", "DEVICE"].includes(kind)) throw new MonitorError("Choose a server, network device, printer or workstation.");
  if (await prisma.monitorDevice.findUnique({ where: { kind_targetId: { kind, targetId } } })) throw new MonitorError("That device is already monitored.", 409);
  let name: string, groupName: string, site: string;
  if (kind === "RESOURCE") {
    const r = await prisma.networkResource.findUnique({ where: { id: targetId } });
    if (!r) throw new MonitorError("Resource not found.", 404);
    [name, groupName, site] = [r.name, NETWORK_TYPES.includes(r.type) ? "Network Infrastructure" : "Servers", siteNameFor(r.name)];
  } else if (kind === "PRINTER") {
    const p = await prisma.printer.findUnique({ where: { id: targetId } });
    if (!p) throw new MonitorError("Printer not found.", 404);
    [name, groupName, site] = [p.name, "Printers", siteNameFor(p.name, p.location)];
  } else {
    const d = await prisma.device.findUnique({ where: { id: targetId }, include: { assignedEmployee: { select: { officeLocation: true } } } });
    if (!d || d.retired) throw new MonitorError("Computer not found.", 404);
    [name, groupName, site] = [d.hostname, "Workstations", siteNameFor(d.hostname, d.assignedEmployee?.officeLocation ?? "")];
  }
  const md = await prisma.monitorDevice.create({ data: { kind, targetId, name, groupName, site } });
  const seeds = await supportedSensors(kind, targetId);
  await addSensors(prisma, md.id, kind === "DEVICE" ? seeds.filter((s) => s.type === "PING") : seeds);
  await logAudit({ actor, action: "MONITOR_DEVICE_ADD", targetType: "MonitorDevice", targetId: md.id, details: `${name} (${groupName}) with ${seeds.length} sensor(s)` });
  await pollMonitoring(new Date(), { force: true });
  return md;
}

export async function addSensor(monitorDeviceId: string, type: string, target: string | null, actor: Operator) {
  const md = await prisma.monitorDevice.findUnique({ where: { id: monitorDeviceId }, include: { sensors: true } });
  if (!md) throw new MonitorError("Monitored device not found.", 404);
  const seed = (await supportedSensors(md.kind, md.targetId)).find((s) => s.type === type && (s.target ?? "") === (target ?? ""));
  if (!seed) throw new MonitorError(`A ${type} sensor isn't supported on ${md.name}.`);
  if (md.sensors.some((s) => s.type === type && s.target === (target ?? ""))) throw new MonitorError(`${md.name} already has that sensor.`, 409);
  await addSensors(prisma, md.id, [seed]);
  await logAudit({ actor, action: "MONITOR_SENSOR_ADD", targetType: "MonitorDevice", targetId: md.id, details: `${md.name}: ${seed.name}` });
  await pollMonitoring(new Date(), { force: true });
}

export async function removeSensor(sensorId: string, actor: Operator) {
  const s = await prisma.monitorSensor.findUnique({ where: { id: sensorId }, include: { monitorDevice: true } });
  if (!s) throw new MonitorError("Sensor not found.", 404);
  await prisma.monitorSensor.delete({ where: { id: sensorId } });
  await logAudit({ actor, action: "MONITOR_SENSOR_REMOVE", targetType: "MonitorDevice", targetId: s.monitorDeviceId, details: `${s.monitorDevice.name}: ${s.name} (monitoring only; nothing on the device changed)` });
}

/** Stops monitoring a device. The server/printer/computer itself is untouched; alert history is kept. */
export async function removeMonitoredDevice(id: string, actor: Operator) {
  const d = await prisma.monitorDevice.findUnique({ where: { id } });
  if (!d) throw new MonitorError("Monitored device not found.", 404);
  await prisma.monitorDevice.delete({ where: { id } });
  await logAudit({ actor, action: "MONITOR_DEVICE_REMOVE", targetType: "MonitorDevice", targetId: id, details: `${d.name}: monitoring removed (the ${d.kind === "RESOURCE" ? "resource" : d.kind.toLowerCase()} itself is unchanged)` });
}

/** Opens an incident ticket from an alert, raised by the technician (their own employee record). */
export async function ticketFromAlert(alertId: string, actor: Operator) {
  const a = await prisma.monitorAlert.findUnique({ where: { id: alertId } });
  if (!a) throw new MonitorError("Alert not found.", 404);
  if (a.ticketId) {
    const t = await prisma.ticket.findUnique({ where: { id: a.ticketId }, select: { number: true } });
    throw new MonitorError(`${t?.number ?? "A ticket"} already tracks this alert.`, 409);
  }
  const { employeeIdForOperator } = await import("@/server/services/requesterPolicy");
  const me = await employeeIdForOperator(actor);
  if (!me) throw new MonitorError("Your login has no employee record to raise the ticket as.");
  let check: string | null = null;
  let device: string | undefined;
  if (a.targetKind === "RESOURCE") check = (await rootFor(a.targetId))?.check ?? null;
  else if (a.targetKind === "PRINTER") check = `printer_online:${a.targetId}`;
  else {
    check = `device_online:${a.targetId}`;
    device = a.targetId;
  }
  if (!check || (await (await import("@/server/services/resolutionValidator")).validateResolution(check)).ok) throw new MonitorError("The condition behind this alert has already cleared; there's nothing to raise.");
  const { createTicket } = await import("@/server/services/ticketService");
  const session = await prisma.simulationSession.findFirst({ where: { status: { in: ["ACTIVE", "PAUSED"] } }, select: { id: true } });
  const t = await createTicket({ type: "INC", shortDescription: `Monitoring alert: ${a.sensorName} on ${a.deviceName}`, description: `Raised from Network Monitoring.\n\n${a.message}\n${a.diagnostic ?? ""}\nAlert started ${a.startedAt.toISOString()}.`, category: a.targetKind === "PRINTER" ? "Printing" : "Network", subcategory: "Monitoring Alert", priority: a.severity === "CRITICAL" ? "P2" : "P3", impact: "Medium", urgency: a.severity === "CRITICAL" ? "High" : "Medium", requestingEmployeeId: me, affectedDeviceId: device, resolutionCheck: check, slaHours: a.severity === "CRITICAL" ? 8 : 24, source: "MONITORING_ALERT", sessionId: session?.id ?? null }, actor);
  await prisma.monitorAlert.update({ where: { id: a.id }, data: { ticketId: t.id } });
  return t;
}

export async function listAlerts(filter: { status?: string } = {}) {
  const rows = await prisma.monitorAlert.findMany({ where: filter.status ? { status: filter.status } : {}, orderBy: { startedAt: "desc" }, take: 200 });
  return rows.map(shapeAlert);
}
