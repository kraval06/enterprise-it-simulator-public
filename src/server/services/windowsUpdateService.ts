import { DRIVER_CATALOG } from "@/lib/driverCatalog";
import { installDriverVersion } from "@/server/services/driverService";
import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { UPDATE_CATALOG, catalogUpdate, requiredUpdates, type CatalogUpdate } from "@/lib/windowsUpdates";
import type { Device, Operator, Prisma } from "@prisma/client";

type Db = Prisma.TransactionClient | typeof prisma;

/**
 * Windows Update on a simulated device (Settings > Windows Update, PowerShell). Scans and
 * installs genuinely depend on the device's state: it must be online, the Windows Update
 * service (wuauserv) must be running, and updates must not be paused. A scan records
 * lastUpdateCheck, which Intune's compliance policy reads; installs that need a restart
 * stay PendingRestart until the device restarts (deviceService.restartDevice).
 */

export interface UpdateRow extends CatalogUpdate {
  status: "Available" | "PendingRestart" | "Installed" | "Failed";
  errorCode: string | null;
  installedAt: string | null;
}

export interface UpdateState {
  deviceId: string;
  hostname: string;
  osVersion: string;
  lastUpdateCheck: string | null;
  pausedUntil: string | null;
  serviceRunning: boolean;
  online: boolean;
  upToDate: boolean;
  restartRequired: boolean;
  available: UpdateRow[];
  history: UpdateRow[];
}

/** Why a scan or install can't run right now — the same text the Settings page and PowerShell show. */
export async function updateBlocker(device: Device, db: Db = prisma): Promise<string | null> {
  if (device.onlineStatus !== "ONLINE") return `We couldn't connect to the update service (0x8024402c). ${device.hostname} has no network connection.`;
  const svc = await db.deviceService.findUnique({ where: { deviceId_serviceName: { deviceId: device.id, serviceName: "wuauserv" } } });
  if (svc && svc.status !== "Running") return `There were problems installing updates (0x80070422): the Windows Update service (wuauserv) on ${device.hostname} is ${svc.status.toLowerCase()}.`;
  const { active } = await import("@/server/services/windowsUpdateHealth");
  const wuProblem = await active(device.id, db);
  if (wuProblem) return wuProblem;
  if (device.updatesPausedUntil && device.updatesPausedUntil > new Date()) return `Updates are paused until ${device.updatesPausedUntil.toLocaleDateString()}. Resume updates first.`;
  return null;
}

/** Required updates the device is still missing or hasn't finished (restart pending). */
export async function missingRequiredUpdates(deviceId: string, db: Db = prisma): Promise<{ missing: CatalogUpdate[]; pendingRestart: CatalogUpdate[] }> {
  const rows = await db.deviceUpdate.findMany({ where: { deviceId } });
  const status = new Map(rows.map((r) => [r.kb, r.status]));
  const required = requiredUpdates();
  return {
    missing: required.filter((u) => !["Installed", "PendingRestart"].includes(status.get(u.kb) ?? "")),
    pendingRestart: required.filter((u) => status.get(u.kb) === "PendingRestart"),
  };
}

export async function getUpdateState(deviceId: string): Promise<UpdateState> {
  const device = await prisma.device.findUniqueOrThrow({ where: { id: deviceId }, include: { updates: true, services: { where: { serviceName: "wuauserv" } } } });
  const rows: UpdateRow[] = device.updates
    .map((r) => {
      const meta = catalogUpdate(r.kb);
      return meta ? { ...meta, status: r.status as UpdateRow["status"], errorCode: r.errorCode, installedAt: r.installedAt?.toISOString() ?? null } : null;
    })
    .filter((r): r is UpdateRow => !!r);
  const { missing, pendingRestart } = await missingRequiredUpdates(deviceId);
  return {
    deviceId,
    hostname: device.hostname,
    osVersion: device.osVersion,
    lastUpdateCheck: device.lastUpdateCheck?.toISOString() ?? null,
    pausedUntil: device.updatesPausedUntil && device.updatesPausedUntil > new Date() ? device.updatesPausedUntil.toISOString() : null,
    serviceRunning: (device.services[0]?.status ?? "Running") === "Running",
    online: device.onlineStatus === "ONLINE",
    upToDate: missing.length === 0 && pendingRestart.length === 0,
    restartRequired: rows.some((r) => r.status === "PendingRestart"),
    available: rows.filter((r) => r.status === "Available" || r.status === "Failed" || r.status === "PendingRestart").sort((a, b) => b.released.localeCompare(a.released)),
    history: rows.filter((r) => r.status === "Installed").sort((a, b) => (b.installedAt ?? "").localeCompare(a.installedAt ?? "")),
  };
}

async function event(deviceId: string, level: string, eventId: number, message: string, db: Db = prisma) {
  await db.eventLogEntry.create({ data: { deviceId, level, source: "Microsoft-Windows-WindowsUpdateClient", eventId, message } });
}

/** "Check for updates": detects every applicable update the device lacks. Cumulative
 * updates supersede older ones, so only the newest missing cumulative is offered. */
export async function checkForUpdates(deviceId: string, actor: Operator) {
  const device = await prisma.device.findUniqueOrThrow({ where: { id: deviceId } });
  const blocker = await updateBlocker(device);
  if (blocker) {
    await logAudit({ actor, action: "WINDOWS_UPDATE_SCAN", targetType: "Device", targetId: deviceId, details: `${device.hostname}: ${blocker}`, success: false });
    throw new Error(blocker);
  }
  const rows = await prisma.deviceUpdate.findMany({ where: { deviceId } });
  const have = new Set(rows.map((r) => r.kb));
  const installedCumulative = rows.filter((r) => r.status !== "Available" && catalogUpdate(r.kb)?.cumulative).map((r) => catalogUpdate(r.kb)!.released).sort().pop() ?? "";
  const newestCumulative = UPDATE_CATALOG.filter((u) => u.cumulative).sort((a, b) => b.released.localeCompare(a.released))[0];
  const offer = UPDATE_CATALOG.filter((u) => {
    if (have.has(u.kb)) return false;
    if (u.cumulative) return u === newestCumulative && u.released > installedCumulative;
    if (u.osVersion && device.osVersion >= u.osVersion) return false;
    return true;
  });
  // Older cumulatives still sitting in Available are superseded by the newest.
  await prisma.deviceUpdate.deleteMany({ where: { deviceId, status: "Available", kb: { in: UPDATE_CATALOG.filter((u) => u.cumulative && u !== newestCumulative).map((u) => u.kb) } } });
  for (const u of offer) await prisma.deviceUpdate.create({ data: { deviceId, kb: u.kb, status: "Available" } });
  await prisma.device.update({ where: { id: deviceId }, data: { lastUpdateCheck: new Date() } });
  await logAudit({ actor, action: "WINDOWS_UPDATE_SCAN", targetType: "Device", targetId: deviceId, details: `${device.hostname}: ${offer.length} new update(s) found${offer.length ? ` — ${offer.map((u) => u.kb).join(", ")}` : ""}` });
  return getUpdateState(deviceId);
}

/** Installs the given available updates, or every non-optional one ("Install all"). */
export async function installUpdates(deviceId: string, kbs: string[] | "all", actor: Operator) {
  const device = await prisma.device.findUniqueOrThrow({ where: { id: deviceId } });
  const blocker = await updateBlocker(device);
  if (blocker) {
    await logAudit({ actor, action: "WINDOWS_UPDATE_INSTALL", targetType: "Device", targetId: deviceId, details: `${device.hostname}: ${blocker}`, success: false });
    throw new Error(blocker);
  }
  const candidates = await prisma.deviceUpdate.findMany({ where: { deviceId, status: { in: ["Available", "Failed"] } } });
  const chosen = candidates.filter((r) => {
    const meta = catalogUpdate(r.kb);
    return meta && (kbs === "all" ? !meta.optional : kbs.includes(r.kb));
  });
  if (!chosen.length) throw new Error(kbs === "all" ? "No updates are waiting to install. Check for updates first." : "None of those updates are available on this device.");
  const now = new Date();
  const failed: string[] = [];
  for (const r of chosen) {
    const meta = catalogUpdate(r.kb)!;
    // Servicing a corrupt component store fails like real Windows (0x800f081f); definitions and drivers don't use it.
    if (device.componentStoreCorrupt && (meta.classification === "Security" || meta.classification === "Update" || meta.classification === "Feature")) {
      await prisma.deviceUpdate.update({ where: { id: r.id }, data: { status: "Failed", errorCode: "0x800f081f" } });
      await event(deviceId, "Error", 20, `Installation Failure: Windows failed to install the following update with error 0x800F081F: ${meta.title}`);
      failed.push(r.kb);
      continue;
    }
    await prisma.deviceUpdate.update({ where: { id: r.id }, data: meta.requiresRestart ? { status: "PendingRestart", errorCode: null } : { status: "Installed", installedAt: now, errorCode: null } });
    await event(deviceId, "Information", meta.requiresRestart ? 43 : 19, meta.requiresRestart ? `Installation Started: Windows has started installing the following update: ${meta.title}` : `Installation Successful: Windows successfully installed the following update: ${meta.title}`);
    const driver = meta.classification === "Driver" ? DRIVER_CATALOG.find((c) => c.versions.some((v) => v.wuKb === meta.kb)) : undefined;
    if (driver) await installDriverVersion(deviceId, driver.instanceId, driver.versions.find((v) => v.wuKb === meta.kb)!.version);
  }
  const done = chosen.filter((r) => !failed.includes(r.kb));
  const pending = done.filter((r) => catalogUpdate(r.kb)!.requiresRestart).length;
  await logAudit({ actor, action: "WINDOWS_UPDATE_INSTALL", targetType: "Device", targetId: deviceId, success: failed.length === 0, details: `${device.hostname}: ${done.length ? `installed ${done.map((r) => r.kb).join(", ")}` : "nothing installed"}${pending ? ` — restart required to finish ${pending}` : ""}${failed.length ? ` — FAILED ${failed.join(", ")} (0x800f081f: component store corrupt)` : ""}` });
  if (failed.length) throw new Error(`Some updates failed to install (0x800f081f): ${failed.join(", ")}. The component store on ${device.hostname} is corrupt — run DISM /Online /Cleanup-Image /RestoreHealth, then try again.`);
  return getUpdateState(deviceId);
}

/** Called by restartDevice(): finishes every PendingRestart install. */
export async function completePendingUpdates(deviceId: string, db: Db = prisma) {
  const pending = await db.deviceUpdate.findMany({ where: { deviceId, status: "PendingRestart" } });
  const now = new Date();
  for (const r of pending) {
    const meta = catalogUpdate(r.kb);
    await db.deviceUpdate.update({ where: { id: r.id }, data: { status: "Installed", installedAt: now } });
    if (meta?.osVersion) await db.device.update({ where: { id: deviceId }, data: { osVersion: meta.osVersion } });
    if (meta) await event(deviceId, "Information", 19, `Installation Successful: Windows successfully installed the following update: ${meta.title}`, db);
  }
  return pending.length;
}

export async function setUpdatesPaused(deviceId: string, days: number | null, actor: Operator) {
  const until = days ? new Date(Date.now() + days * 86_400_000) : null;
  const device = await prisma.device.update({ where: { id: deviceId }, data: { updatesPausedUntil: until } });
  await logAudit({ actor, action: days ? "WINDOWS_UPDATE_PAUSE" : "WINDOWS_UPDATE_RESUME", targetType: "Device", targetId: deviceId, details: days ? `${device.hostname}: updates paused until ${until!.toLocaleDateString()}` : `${device.hostname}: updates resumed` });
  return getUpdateState(deviceId);
}
