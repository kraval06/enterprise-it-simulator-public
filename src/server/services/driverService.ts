import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { DRIVER_CATALOG, catalogDevice, catalogVersion, driverPackagesFor, newerGoodVersion, PROBLEM_TEXT, USB_STORAGE_DEVICE } from "@/lib/driverCatalog";
import { pnpFor, profileFor } from "@/lib/hardwareProfiles";
import { refreshConnectivity } from "@/server/services/connectivityService";
import { setNetworkAdapter } from "@/server/services/deviceService";
import { usbStorageBlocked } from "@/server/services/registryService";
import type { Device, DeviceDriver, Operator, Prisma } from "@prisma/client";

type Db = Prisma.TransactionClient | typeof prisma;

/**
 * Device Manager: each managed PC's Plug and Play devices and their drivers. Problem
 * codes follow from the installed version (a known-bad release reports its code),
 * from faults a scenario applied (a corrupt install reports Code 10 until the device is
 * uninstalled and redetected), and from Disable (Code 22). Network adapters map onto
 * the device's Ethernet/Wi-Fi switches so both views always agree.
 */

/** Seeds the image's devices the first time they're needed (new devices, older databases). */
export async function ensureDrivers(deviceId: string, db: Db = prisma) {
  const existing = await db.deviceDriver.findMany({ where: { deviceId }, select: { deviceClass: true } });
  // Older databases have the first six rows only; the System class marks the full tree.
  if (existing.some((d) => d.deviceClass === "System")) return;
  const device = await db.device.findUniqueOrThrow({ where: { id: deviceId }, include: { asset: { select: { model: true } } } });
  if (!device.deviceType.startsWith("WINDOWS")) return;
  const laptop = device.deviceType === "WINDOWS_LAPTOP";
  const profile = profileFor(device.asset?.model, device.deviceType);
  if (!existing.length) {
    for (const c of DRIVER_CATALOG.filter((c) => laptop || !c.laptopOnly)) {
      const v = catalogVersion(c.instanceId, c.baseline)!;
      await db.deviceDriver.create({
        data: { deviceId, instanceId: c.instanceId, friendlyName: c.friendlyName, deviceClass: c.deviceClass, provider: c.provider, version: c.baseline, driverDate: new Date(v.date), previousVersion: c.baselinePrevious },
      });
    }
  }
  // The model's own hardware names on the shared driver rows, and the rest of its tree.
  const names: Record<string, string | undefined> = { Display: profile.graphics, AudioEndpoint: profile.audio, Camera: profile.webcam };
  for (const [deviceClass, friendlyName] of Object.entries(names)) {
    if (friendlyName) await db.deviceDriver.updateMany({ where: { deviceId, deviceClass }, data: { friendlyName } });
  }
  const ethernet = DRIVER_CATALOG.find((c) => c.adapter === "ethernetEnabled")!;
  const wifi = DRIVER_CATALOG.find((c) => c.adapter === "wifiEnabled")!;
  await db.deviceDriver.updateMany({ where: { deviceId, instanceId: ethernet.instanceId }, data: { friendlyName: profile.ethernet } });
  if (profile.wifi) await db.deviceDriver.updateMany({ where: { deviceId, instanceId: wifi.instanceId }, data: { friendlyName: profile.wifi } });
  for (const r of pnpFor(profile)) {
    await db.deviceDriver.create({
      data: { deviceId, instanceId: r.instanceId, friendlyName: r.friendlyName, deviceClass: r.deviceClass, provider: r.provider, manufacturer: r.manufacturer, hardwareId: r.hardwareId, version: r.version, driverDate: new Date(r.date) },
    });
  }
}

export interface DriverView {
  id: string | null; // null = derived (card reader), no actions
  instanceId: string;
  friendlyName: string;
  deviceClass: string;
  provider: string;
  version: string;
  driverDate: string | null;
  previousVersion: string | null;
  enabled: boolean;
  installed: boolean;
  problemCode: number;
  status: string;
  note: string | null;
  canUpdate: boolean;
  manufacturer: string;
  hardwareId: string;
  pendingVersion: string | null;
  hardwareFailed: boolean;
  events: { timestamp: string; level: string; eventId: number; message: string }[];
}

/** The code Device Manager shows: disabled beats everything; a bad version reports its code. */
export function effectiveProblem(d: Pick<DeviceDriver, "enabled" | "problemCode" | "instanceId" | "version"> & { hardwareFailed?: boolean }, device?: Pick<Device, "ethernetEnabled" | "wifiEnabled">) {
  const adapter = catalogDevice(d.instanceId)?.adapter;
  const enabled = adapter && device ? device[adapter] : d.enabled;
  if (!enabled) return 22;
  if (d.hardwareFailed) return 43;
  return d.problemCode || catalogVersion(d.instanceId, d.version)?.problemCode || 0;
}

export async function listDrivers(deviceId: string): Promise<DriverView[]> {
  await ensureDrivers(deviceId);
  const device = await prisma.device.findUniqueOrThrow({ where: { id: deviceId }, include: { drivers: { where: { installed: true }, orderBy: [{ deviceClass: "asc" }, { friendlyName: "asc" }] }, printers: { include: { printer: true } } } });
  const logs = await prisma.eventLogEntry.findMany({ where: { deviceId, source: { in: ["Microsoft-Windows-Kernel-PnP", "Display", "disk", "Kernel-Power", "Hardware-Monitor"] } }, orderBy: { timestamp: "desc" }, take: 80 });
  const rows: DriverView[] = device.drivers.map((d) => {
    const code = effectiveProblem(d, device);
    const v = catalogVersion(d.instanceId, d.version);
    const hwId = d.instanceId.split("\\")[1] ?? "";
    return {
      manufacturer: d.manufacturer ?? d.provider,
      hardwareId: d.hardwareId ?? d.instanceId.split("\\").slice(0, 2).join("\\"),
      pendingVersion: d.pendingVersion,
      hardwareFailed: d.hardwareFailed,
      events: logs.filter((l) => l.message.includes(d.instanceId) || l.message.includes(d.friendlyName) || (hwId && l.message.includes(hwId))).slice(0, 6).map((l) => ({ timestamp: l.timestamp.toISOString(), level: l.level, eventId: l.eventId, message: l.message })),
      id: d.id,
      instanceId: d.instanceId,
      friendlyName: d.friendlyName,
      deviceClass: d.deviceClass,
      provider: d.provider,
      version: d.version,
      driverDate: d.driverDate.toISOString(),
      previousVersion: d.previousVersion,
      enabled: code !== 22,
      installed: true,
      problemCode: code,
      status: PROBLEM_TEXT[code] ?? `Code ${code}`,
      note: v?.note ?? null,
      canUpdate: !!newerGoodVersion(d.instanceId, d.version),
    };
  });
  if (device.deviceType === "WINDOWS_LAPTOP") {
    const code = (await usbStorageBlocked(deviceId)) ? 39 : 0;
    rows.unshift({ id: null, instanceId: USB_STORAGE_DEVICE.instanceId, friendlyName: USB_STORAGE_DEVICE.friendlyName, deviceClass: "USB", provider: USB_STORAGE_DEVICE.provider, version: USB_STORAGE_DEVICE.version, driverDate: null, previousVersion: null, enabled: true, installed: true, problemCode: code, status: PROBLEM_TEXT[code], note: code ? "Its driver is the USBSTOR service. Check HKLM\\SYSTEM\\CurrentControlSet\\Services\\USBSTOR\\Start (3 = load on demand, 4 = disabled)." : null, canUpdate: false, manufacturer: "Realtek", hardwareId: USB_STORAGE_DEVICE.instanceId.split("\\").slice(0, 2).join("\\"), pendingVersion: null, hardwareFailed: false, events: [] });
  }
  // Print queues are real printer connections on this computer, managed in Settings.
  for (const c of device.printers) {
    const offline = c.printer.status !== "Online" || !c.printer.spoolerRunning;
    rows.push({ id: null, instanceId: `SWD\\PRINTENUM\\${c.printer.name}`, friendlyName: `${c.printer.name}${c.isDefault ? " (default)" : ""}`, deviceClass: "PrintQueue", provider: "Microsoft", version: "10.0.22621.1", driverDate: null, previousVersion: null, enabled: true, installed: true, problemCode: 0, status: offline ? `This print queue is working, but the printer is ${c.printer.status}.` : PROBLEM_TEXT[0], note: null, canUpdate: false, manufacturer: c.printer.model, hardwareId: `PRINTENUM\\${c.printer.driverName}`, pendingVersion: null, hardwareFailed: false, events: [] });
  }
  return rows;
}

async function driverFor(deviceId: string, idOrInstance: string) {
  await ensureDrivers(deviceId);
  const d = await prisma.deviceDriver.findFirst({ where: { deviceId, OR: [{ id: idOrInstance }, { instanceId: idOrInstance }] }, include: { device: true } });
  if (!d) throw new Error(`No device with instance ID "${idOrInstance}" on this computer.`);
  return d;
}

async function event(deviceId: string, level: string, eventId: number, message: string) {
  await prisma.eventLogEntry.create({ data: { deviceId, level, source: "Microsoft-Windows-Kernel-PnP", eventId, message } });
}

async function audit(actor: Operator, d: { id: string; deviceId: string; device: Device; friendlyName: string }, what: string) {
  await logAudit({ actor, action: "DEVICE_DRIVER_CHANGE", relatedId: d.id, targetType: "Device", targetId: d.deviceId, details: `${d.device.hostname}: ${d.friendlyName} — ${what}` });
}

/** Applies a driver version (Roll Back, Update, WU optional driver). A fresh install clears install faults. */
async function applyVersion(d: DeviceDriver, version: string, previous: string | null) {
  const v = catalogVersion(d.instanceId, version);
  return prisma.deviceDriver.update({ where: { id: d.id }, data: { version, previousVersion: previous, driverDate: v ? new Date(v.date) : d.driverDate, problemCode: 0 } });
}

export async function rollBackDriver(deviceId: string, driverId: string, actor: Operator) {
  const d = await driverFor(deviceId, driverId);
  if (!d.previousVersion) throw new Error(`Roll Back Driver isn't available for ${d.friendlyName}: no previous driver is installed.`);
  const from = d.version;
  await applyVersion(d, d.previousVersion, null);
  await prisma.deviceDriver.update({ where: { id: d.id }, data: { pendingVersion: null } });
  await refreshConnectivity(deviceId);
  await event(deviceId, "Information", 400, `Device ${d.instanceId} was configured. Driver version ${d.previousVersion} (rolled back from ${from}).`);
  await audit(actor, d, `rolled back ${from} → ${d.previousVersion}`);
  return `${d.friendlyName} rolled back from ${from} to ${d.previousVersion}.`;
}

/** "Update driver > Search automatically for drivers": Windows Update is the source. */
export async function updateDriver(deviceId: string, driverId: string, actor: Operator) {
  const d = await driverFor(deviceId, driverId);
  const newer = newerGoodVersion(d.instanceId, d.version);
  if (!newer) return `The best drivers for ${d.friendlyName} are already installed (${d.version}).`;
  if (d.device.onlineStatus !== "ONLINE") throw new Error(`Windows couldn't search for drivers: ${d.device.hostname} has no network connection.`);
  const wuRow = newer.wuKb ? await prisma.deviceUpdate.findUnique({ where: { deviceId_kb: { deviceId, kb: newer.wuKb } } }) : null;
  if (newer.requiresRestart) {
    await prisma.deviceDriver.update({ where: { id: d.id }, data: { pendingVersion: newer.version, problemCode: 0 } });
    await event(deviceId, "Information", 400, `Device ${d.instanceId}: driver ${newer.version} installed; a restart is required before it takes effect.`);
    await audit(actor, d, `updated to ${newer.version} (restart pending)`);
    return `${d.friendlyName} ${newer.version} is installed. Restart ${d.device.hostname} to finish.`;
  }
  if (newer.wuKb && wuRow?.status !== "Installed") {
    // Same path as Settings > Windows Update > Optional updates (so a stopped wuauserv blocks it too).
    const { checkForUpdates, installUpdates } = await import("@/server/services/windowsUpdateService");
    await checkForUpdates(deviceId, actor);
    await installUpdates(deviceId, [newer.wuKb], actor);
  } else {
    // Package already downloaded (in the driver store) — install it directly.
    await installDriverVersion(deviceId, d.instanceId, newer.version);
  }
  await refreshConnectivity(deviceId);
  await audit(actor, d, `updated ${d.version} → ${newer.version}`);
  return `Windows has successfully updated your drivers: ${d.friendlyName} ${newer.version}.`;
}

/** Called by Windows Update when an optional driver update installs. */
export async function installDriverVersion(deviceId: string, instanceId: string, version: string, db: Db = prisma) {
  const d = await db.deviceDriver.findFirst({ where: { deviceId, instanceId } });
  if (!d || d.version === version) return;
  const v = catalogVersion(instanceId, version);
  await db.deviceDriver.update({ where: { id: d.id }, data: { version, previousVersion: d.version, driverDate: v ? new Date(v.date) : d.driverDate, problemCode: 0, installed: true } });
  await db.eventLogEntry.create({ data: { deviceId, level: "Information", source: "Microsoft-Windows-Kernel-PnP", eventId: 400, message: `Device ${instanceId} was configured. Driver version ${version}.` } });
}

export async function setDriverEnabled(deviceId: string, driverId: string, enabled: boolean, actor: Operator) {
  const d = await driverFor(deviceId, driverId);
  const adapter = catalogDevice(d.instanceId)?.adapter;
  if (adapter) {
    await setNetworkAdapter(deviceId, { [adapter]: enabled }, actor);
  } else {
    await prisma.deviceDriver.update({ where: { id: d.id }, data: { enabled } });
    await event(deviceId, "Information", enabled ? 400 : 420, `Device ${d.instanceId} ${d.friendlyName} was ${enabled ? "enabled" : "disabled"}.`);
    await audit(actor, d, enabled ? "enabled" : "disabled");
  }
  return `${d.friendlyName} ${enabled ? "enabled" : "disabled"}.`;
}

/** "Uninstall device" (optionally "Attempt to remove the driver for this device"). */
export async function uninstallDevice(deviceId: string, driverId: string, removeDriver: boolean, actor: Operator) {
  const d = await driverFor(deviceId, driverId);
  if (catalogDevice(d.instanceId)?.adapter) throw new Error(`Uninstalling ${d.friendlyName} would disconnect ${d.device.hostname} from the network and end this remote session. Disable/enable it instead, or do this on-site.`);
  // Removing the driver package means redetection falls back to the previous driver in the store.
  const reinstall = removeDriver && d.previousVersion ? d.previousVersion : d.version;
  await prisma.deviceDriver.update({ where: { id: d.id }, data: { installed: false, version: reinstall, previousVersion: removeDriver ? null : d.previousVersion } });
  await event(deviceId, "Information", 420, `Device ${d.instanceId} was deleted.${removeDriver ? " Driver package removed from the driver store." : ""}`);
  await audit(actor, d, `uninstalled${removeDriver ? " (driver package removed)" : ""}`);
  return `${d.friendlyName} was uninstalled. Run "Scan for hardware changes" (or restart) to detect it again.`;
}

/** "Scan for hardware changes" / `pnputil /scan-devices`: redetects uninstalled devices with a fresh install. */
export async function scanForHardwareChanges(deviceId: string, actor: Operator) {
  await ensureDrivers(deviceId);
  const device = await prisma.device.findUniqueOrThrow({ where: { id: deviceId } });
  const missing = await prisma.deviceDriver.findMany({ where: { deviceId, installed: false } });
  for (const d of missing) {
    await prisma.deviceDriver.update({ where: { id: d.id }, data: { installed: true, enabled: true, problemCode: 0 } });
    await event(deviceId, "Information", 400, `Device ${d.instanceId} was configured. Driver version ${d.version}.`);
  }
  await refreshConnectivity(deviceId);
  await logAudit({ actor, action: "DEVICE_HARDWARE_SCAN", targetType: "Device", targetId: deviceId, details: `${device.hostname}: scan for hardware changes — ${missing.length ? `reinstalled ${missing.map((d) => d.friendlyName).join(", ")}` : "no changes"}` });
  return missing.length ? `Detected and installed: ${missing.map((d) => `${d.friendlyName} (${d.version})`).join(", ")}.` : "Scan complete. No hardware changes were detected.";
}

/** For the resolution check: installed, enabled, and no problem code. */
export async function driverHealthy(driverId: string, db: Db = prisma) {
  const d = await db.deviceDriver.findUnique({ where: { id: driverId }, include: { device: true } });
  if (!d) return { ok: false, reason: "Referenced device driver no longer exists." };
  if (!d.installed) return { ok: false, reason: `${d.friendlyName} on ${d.device.hostname} is uninstalled — scan for hardware changes to detect it again.` };
  const code = effectiveProblem(d, d.device);
  if (code) return { ok: false, reason: `${d.friendlyName} on ${d.device.hostname} still reports: ${PROBLEM_TEXT[code] ?? `Code ${code}`}` };
  return { ok: true, reason: `${d.friendlyName} on ${d.device.hostname} is working properly (${d.version}).` };
}


/** "Update driver > Browse my computer": the driver store for this device's class. */
export async function listDriverPackages(deviceId: string, driverId: string) {
  const d = await driverFor(deviceId, driverId);
  return driverPackagesFor(d.instanceId, d.deviceClass);
}

/**
 * Installs a specific package from the driver store. It works with no network, which is
 * what makes a missing network driver recoverable from the out-of-band console. A package
 * for other hardware is refused and changes nothing; a known-bad one installs and then
 * reports its problem, as it would on real hardware.
 */
export async function installDriverPackage(deviceId: string, driverId: string, packageId: string, actor: Operator) {
  const d = await driverFor(deviceId, driverId);
  const [instanceId, version] = packageId.split("|");
  const pkg = driverPackagesFor(d.instanceId, d.deviceClass).find((p) => p.id === packageId);
  if (!pkg) throw new Error("That driver package isn't in the driver store.");
  if (!pkg.compatible) {
    await event(deviceId, "Error", 411, `Device ${d.instanceId} ${d.friendlyName}: driver install failed. ${pkg.deviceName} ${version} doesn't match this hardware ID (${instanceId.split("\\")[1]}).`);
    await logAudit({ actor, action: "DEVICE_DRIVER_INSTALL_FAILED", targetType: "Device", targetId: deviceId, details: `${d.device.hostname}: ${pkg.deviceName} ${version} refused for ${d.friendlyName}`, success: false });
    throw new Error(`Windows could not install this driver: ${pkg.deviceName} ${version} is not intended for ${d.friendlyName}. The folder doesn't contain a compatible driver for your device.`);
  }
  if (d.version === version && !d.problemCode) return `${d.friendlyName} is already using ${version}.`;
  if (pkg.requiresRestart) {
    await prisma.deviceDriver.update({ where: { id: d.id }, data: { pendingVersion: version, problemCode: 0 } });
    await event(deviceId, "Information", 400, `Device ${d.instanceId}: driver ${version} installed; a restart is required before it takes effect.`);
    await audit(actor, d, `installed ${version} from the driver store (restart pending)`);
    return `${d.friendlyName} ${version} is installed. Restart ${d.device.hostname} to finish.`;
  }
  const had = d.version !== "Not installed" ? d.version : null;
  await applyVersion(d, version, had);
  await refreshConnectivity(deviceId);
  const known = catalogVersion(d.instanceId, version)?.problemCode;
  await event(deviceId, known ? "Warning" : "Information", 400, `Device ${d.instanceId} was configured. Driver version ${version}.`);
  await audit(actor, d, `installed ${version} from the driver store (was ${d.version})`);
  return known ? `${d.friendlyName} ${version} installed, but the device reports a problem: ${PROBLEM_TEXT[known] ?? `Code ${known}`}` : `${d.friendlyName} ${version} installed.`;
}

/** Called by a restart: drivers waiting on one take effect. */
export async function applyPendingDrivers(deviceId: string, db: Db = prisma) {
  const pending = await db.deviceDriver.findMany({ where: { deviceId, pendingVersion: { not: null } } });
  for (const d of pending) {
    const v = catalogVersion(d.instanceId, d.pendingVersion!);
    await db.deviceDriver.update({ where: { id: d.id }, data: { version: d.pendingVersion!, previousVersion: d.version === "Not installed" ? null : d.version, pendingVersion: null, driverDate: v ? new Date(v.date) : d.driverDate, problemCode: 0 } });
  }
  return pending.length;
}


/** Disable then enable, like pnputil /restart-device. Only clears a transient error, not a real one. */
export async function restartPnpDevice(deviceId: string, driverId: string, actor: Operator) {
  const d = await driverFor(deviceId, driverId);
  const code = effectiveProblem(d, d.device);
  if (code === 22) throw new Error(`${d.friendlyName} is disabled. Enable it instead.`);
  await event(deviceId, "Information", 400, `Device ${d.instanceId} ${d.friendlyName} was restarted.`);
  await audit(actor, d, "restarted");
  return code ? `${d.friendlyName} restarted, and it still reports Code ${code}.` : `${d.friendlyName} restarted.`;
}
