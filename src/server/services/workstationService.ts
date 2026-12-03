import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { setServiceStatus } from "@/server/services/deviceService";
import { effectiveShareAccess, ACCESS_LABEL, type AccessLevel } from "@/server/services/fileShareService";
import { drivesFor, probePath } from "@/server/services/driveMapService";
import type { Operator } from "@prisma/client";

/**
 * Task Manager, Disk Management and File Explorer for a remote workstation. Nothing here
 * is a free-standing fake: the process list is derived from the device's real services
 * and installed apps (ending a service's process stops that service), volumes from its
 * storage size and BitLocker state, and File Explorer's shares/mapped drives from the
 * real share permissions and the Group Policy drive maps that apply to its primary user.
 */

/** Deterministic small hash so PIDs/memory figures are stable per device. */
function hash(s: string) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return Math.abs(h);
}

export interface ProcessRow {
  pid: number;
  name: string;
  description: string;
  kind: "System" | "Service" | "App";
  /** Windows service hosted by this process, if any. */
  service: string | null;
  memoryMB: number;
  critical: boolean;
}

const CRITICAL = [
  ["System", "NT Kernel & System"],
  ["smss.exe", "Windows Session Manager"],
  ["csrss.exe", "Client Server Runtime Process"],
  ["wininit.exe", "Windows Start-Up Application"],
  ["services.exe", "Services and Controller app"],
  ["lsass.exe", "Local Security Authority Process"],
] as const;

const SERVICE_IMAGE: Record<string, string> = {
  Spooler: "spoolsv.exe",
  WinDefend: "MsMpEng.exe",
  MpsSvc: "svchost.exe",
  Dnscache: "svchost.exe",
  wuauserv: "svchost.exe",
  Dhcp: "svchost.exe",
};

const APP_IMAGES: [RegExp, string][] = [
  [/microsoft 365|office/i, "OUTLOOK.EXE"],
  [/chrome/i, "chrome.exe"],
  [/edge/i, "msedge.exe"],
  [/teams/i, "ms-teams.exe"],
  [/acrobat|adobe reader/i, "Acrobat.exe"],
  [/creative cloud|adobe cc/i, "Creative Cloud.exe"],
  [/visio/i, "VISIO.EXE"],
  [/project/i, "WINPROJ.EXE"],
  [/zoom/i, "Zoom.exe"],
  [/7-zip/i, "7zFM.exe"],
  [/vpn|globalprotect|anyconnect/i, "vpnagent.exe"],
];

export function imageForApp(appName: string) {
  return APP_IMAGES.find(([re]) => re.test(appName))?.[1] ?? `${appName.replace(/[^A-Za-z0-9]/g, "").slice(0, 16) || "app"}.exe`;
}

export async function listProcesses(deviceId: string): Promise<ProcessRow[]> {
  const d = await prisma.device.findUniqueOrThrow({ where: { id: deviceId }, include: { services: true, installedApps: { where: { status: "SUCCEEDED" } } } });
  if (d.onlineStatus !== "ONLINE") return [];
  const ended = new Set(d.endedProcesses.split(",").filter(Boolean));
  const row = (name: string, description: string, kind: ProcessRow["kind"], service: string | null, critical = false): ProcessRow => {
    const h = hash(`${d.id}:${name}:${service ?? ""}`);
    return { pid: name === "System" ? 4 : 100 + (h % 9800) * 4, name, description, kind, service, memoryMB: critical ? 2 + (h % 30) : 8 + (h % 240), critical };
  };
  const rows: ProcessRow[] = CRITICAL.map(([n, desc]) => row(n, desc, "System", null, true));
  for (const svc of d.services.filter((s) => s.status === "Running")) {
    rows.push(row(SERVICE_IMAGE[svc.serviceName] ?? "svchost.exe", `${svc.displayName}${SERVICE_IMAGE[svc.serviceName] === "svchost.exe" || !SERVICE_IMAGE[svc.serviceName] ? ` (svchost -s ${svc.serviceName})` : ""}`, "Service", svc.serviceName));
  }
  if (!ended.has("explorer.exe")) rows.push(row("explorer.exe", "Windows Explorer", "App", null));
  for (const app of d.installedApps) {
    const image = imageForApp(app.appName);
    if (!ended.has(image) && !rows.some((r) => r.name === image)) rows.push(row(image, app.appName, "App", null));
  }
  return rows.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
}

/** "End task" / Stop-Process / taskkill. Returns what happened, in Windows' words. */
export async function endProcess(deviceId: string, target: { pid?: number; name?: string }, actor: Operator): Promise<string> {
  const device = await prisma.device.findUniqueOrThrow({ where: { id: deviceId } });
  const procs = await listProcesses(deviceId);
  const matches = procs.filter((p) => (target.pid !== undefined ? p.pid === target.pid : p.name.toLowerCase() === (target.name ?? "").toLowerCase()));
  if (!matches.length) throw new Error(target.pid !== undefined ? `The process "${target.pid}" not found.` : `The process "${target.name}" not found.`);
  if (matches.some((p) => p.critical)) throw new Error(`Access is denied. ${matches[0].name} is a critical system process; ending it would crash ${device.hostname}.`);
  const out: string[] = [];
  for (const p of matches) {
    if (p.service) {
      await setServiceStatus(deviceId, p.service, "Stopped", actor);
      await prisma.eventLogEntry.create({ data: { deviceId, level: "Error", source: "Service Control Manager", eventId: 7034, message: `The ${p.description.replace(/ \(svchost.*\)$/, "")} service terminated unexpectedly.` } });
      out.push(`SUCCESS: The process "${p.name}" with PID ${p.pid} has been terminated — the ${p.service} service is now stopped.`);
    } else {
      const ended = new Set(device.endedProcesses.split(",").filter(Boolean));
      ended.add(p.name);
      await prisma.device.update({ where: { id: deviceId }, data: { endedProcesses: [...ended].join(",") } });
      out.push(`SUCCESS: The process "${p.name}" with PID ${p.pid} has been terminated.`);
    }
  }
  await logAudit({ actor, action: "DEVICE_END_PROCESS", targetType: "Device", targetId: deviceId, details: `${device.hostname}: ended ${matches.map((p) => `${p.name} (${p.pid})`).join(", ")}` });
  return out.join("\n");
}

// ── Disk Management ────────────────────────────────────────────────────────────

export interface VolumeRow {
  letter: string | null;
  label: string;
  fileSystem: string;
  sizeGB: number;
  freeGB: number | null;
  status: string;
  bitlocker: "On" | "Off" | "n/a";
}

export async function listVolumes(deviceId: string): Promise<{ disk: { number: number; sizeGB: number; partitionStyle: string; model: string }; volumes: VolumeRow[] }> {
  const d = await prisma.device.findUniqueOrThrow({ where: { id: deviceId }, include: { installedApps: true, asset: true } });
  const cSize = Math.round((d.storageGB - 0.85) * 10) / 10;
  // Used space: OS image + updates + installed apps, a stable per-device user-data share.
  const usedGB = Math.min(cSize - 1, 38 + d.installedApps.length * 3.5 + (hash(d.id) % Math.max(1, Math.round(d.storageGB * 0.35))));
  return {
    disk: { number: 0, sizeGB: d.storageGB, partitionStyle: "GPT", model: `${d.asset?.manufacturer ?? "NVMe"} SSD ${d.storageGB} GB` },
    volumes: [
      { letter: null, label: "EFI System Partition", fileSystem: "FAT32", sizeGB: 0.1, freeGB: null, status: "Healthy (EFI System Partition)", bitlocker: "n/a" },
      { letter: "C:", label: "Windows", fileSystem: "NTFS", sizeGB: cSize, freeGB: Math.round((cSize - usedGB) * 10) / 10, status: "Healthy (Boot, Page File, Crash Dump, Basic Data Partition)", bitlocker: d.encryptionEnabled ? "On" : "Off" },
      { letter: null, label: "Recovery", fileSystem: "NTFS", sizeGB: 0.75, freeGB: null, status: "Healthy (Recovery Partition)", bitlocker: "n/a" },
    ],
  };
}

// ── File Explorer ──────────────────────────────────────────────────────────────

export interface ShareEntry {
  shareId: string;
  name: string;
  uncPath: string;
  access: AccessLevel;
  accessLabel: string;
  grantedVia: string[];
  deniedBy: { group: string; access: string }[];
}

/**
 * What the device's signed-in (primary) user sees in File Explorer: their mapped drives
 * (Group Policy as last applied + their own mappings, with live status) and the shares on
 * the file servers they can reach. Everything is evaluated as that user, from that computer,
 * through fileServerService — never as the technician looking at it.
 */
export async function explorerView(deviceId: string) {
  const d = await prisma.device.findUniqueOrThrow({ where: { id: deviceId }, include: { assignedEmployee: true } });
  const user = d.assignedEmployee;
  const online = d.onlineStatus === "ONLINE";
  const entries: ShareEntry[] = [];
  if (user && online && d.domainJoined) {
    const shares = await prisma.fileShare.findMany({ where: { enabled: true }, orderBy: { name: "asc" } });
    for (const s of shares) {
      const p = await probePath(s.uncPath, user.id, d.id);
      if (!p.share) continue; // unreachable from here (server, DNS, network)
      const a = await effectiveShareAccess(user.id, s.id);
      entries.push({ shareId: s.id, name: s.name, uncPath: s.uncPath, access: a.level, accessLabel: ACCESS_LABEL[a.level], grantedVia: a.grantedVia, deniedBy: a.deniedBy });
    }
  }
  const driveRows = user && d.domainJoined ? await drivesFor(user.id, d.id, prisma, { markDisconnected: true }) : [];
  const drives = driveRows.map((x) => ({
    letter: x.letter,
    path: x.uncPath,
    gpo: x.gpo ?? "",
    source: x.source,
    status: x.status,
    error: x.error,
    detail: x.detail,
    persistent: x.persistent,
    credentialUser: x.credentialUser,
    share: x.shareId ? (entries.find((e) => e.shareId === x.shareId) ?? { shareId: x.shareId, name: x.shareName ?? "", uncPath: x.uncPath, access: x.access, accessLabel: x.accessLabel, grantedVia: [], deniedBy: [] }) : null,
  }));
  const appliedAt = user ? (await prisma.employee.findUnique({ where: { id: user.id }, select: { gpoAppliedAt: true } }))?.gpoAppliedAt ?? null : null;
  return {
    hostname: d.hostname,
    deviceId: d.id,
    user: user ? { id: user.id, displayName: user.displayName, username: user.username } : null,
    online,
    domainJoined: d.domainJoined,
    policyAppliedAt: appliedAt,
    shares: entries,
    drives,
    note: !online ? `${d.hostname} is offline — network locations are unavailable.` : !user ? "No primary user is signed in to this device." : !d.domainJoined ? `${d.hostname} isn't joined to the domain, so domain shares and Group Policy drive maps are unavailable.` : null,
  };
}
