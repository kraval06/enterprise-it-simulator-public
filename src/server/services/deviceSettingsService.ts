import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { DRIVER_CATALOG } from "@/lib/driverCatalog";
import { listVolumes } from "@/server/services/workstationService";
import type { Operator, Prisma } from "@prisma/client";
import { allShortNames } from "@/lib/org";

/**
 * The per-computer settings only Windows Settings owns: display, Bluetooth, peripherals,
 * printer connections, Remote Desktop. Every row is keyed to one device, so changing one
 * computer never changes another. Existing devices get their defaults the first time
 * they're read, which adds them to an existing database without a reseed.
 */
export const DISPLAY_RESOLUTIONS = ["1366 x 768", "1920 x 1080", "1920 x 1200", "2560 x 1440"];
export const DISPLAY_SCALES = [100, 125, 150, 175];

interface PeripheralDefault {
  name: string;
  kind: string;
  connection: string;
}

export const PAIRABLE_PERIPHERALS: PeripheralDefault[] = [
  { name: "Microsoft Bluetooth Mouse", kind: "Mouse", connection: "Bluetooth" },
  { name: "Logitech MX Keys Keyboard", kind: "Keyboard", connection: "Bluetooth" },
  { name: "Jabra Evolve2 65 Headset", kind: "Headset", connection: "Bluetooth" },
];

function hash(s: string) {
  let h = 0;
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h;
}

function defaultPeripherals(device: { id: string; deviceType: string }): PeripheralDefault[] {
  const monitor = { name: `Dell P24${10 + (hash(device.id) % 3) * 5} Monitor`, kind: "Monitor", connection: "DisplayPort" };
  if (device.deviceType === "WINDOWS_LAPTOP") {
    const bt = PAIRABLE_PERIPHERALS[hash(device.id) % PAIRABLE_PERIPHERALS.length];
    return [bt, { name: "Dell WD19 USB-C Dock", kind: "Dock", connection: "USB" }, monitor];
  }
  return [{ name: "Dell USB Keyboard", kind: "Keyboard", connection: "USB" }, { name: "Dell USB Optical Mouse", kind: "Mouse", connection: "USB" }, monitor];
}

/** Office location → site, treating the employee directory's HQ spellings as one place. */
function siteOf(location: string | null | undefined) {
  if (!location) return null;
  const l = location.toLowerCase();
  return l.startsWith("hq") || l.startsWith("headquarters") || allShortNames().some((n) => l.startsWith(`${n.toLowerCase()} headquarters`)) ? "HQ" : location;
}

export async function ensureDeviceSettings(deviceId: string, db: Prisma.TransactionClient) {
  const claimed = await db.device.updateMany({ where: { id: deviceId, settingsInitializedAt: null }, data: { settingsInitializedAt: new Date() } });
  if (!claimed.count) return;
  const device = await db.device.findUniqueOrThrow({ where: { id: deviceId }, include: { assignedEmployee: { select: { officeLocation: true } } } });
  for (const p of defaultPeripherals(device)) await db.devicePeripheral.create({ data: { deviceId, ...p } });
  const printers = await db.printer.findMany({ orderBy: { name: "asc" } });
  const site = siteOf(device.assignedEmployee?.officeLocation);
  const local = printers.filter((p) => siteOf(p.location) === site);
  const chosen = (local.length ? local : printers).slice(0, 2);
  for (const [i, p] of chosen.entries()) await db.devicePrinter.create({ data: { deviceId, printerId: p.id, isDefault: i === 0 } });
}

export async function getDeviceSettings(deviceId: string) {
  await prisma.$transaction((tx) => ensureDeviceSettings(deviceId, tx));
  const device = await prisma.device.findUniqueOrThrow({
    where: { id: deviceId },
    include: {
      peripherals: { orderBy: { name: "asc" } },
      printers: { include: { printer: true }, orderBy: { printer: { name: "asc" } } },
      firewallRules: { where: { direction: "Inbound", localPort: "3389" } },
      drivers: { where: { deviceClass: "Bluetooth" } },
    },
  });
  const attached = new Set(device.printers.map((p) => p.printerId));
  const otherPrinters = await prisma.printer.findMany({ where: { id: { notIn: [...attached] } }, orderBy: { name: "asc" }, select: { id: true, name: true, location: true } });
  const bluetoothSupported = device.deviceType === "WINDOWS_LAPTOP" && DRIVER_CATALOG.some((d) => d.deviceClass === "Bluetooth");
  const pairedNames = new Set(device.peripherals.map((p) => p.name));
  return {
    display: { resolution: device.displayResolution, scale: device.displayScale, nightLight: device.nightLightEnabled, resolutions: DISPLAY_RESOLUTIONS, scales: DISPLAY_SCALES },
    bluetooth: { supported: bluetoothSupported, enabled: device.bluetoothEnabled, pairable: bluetoothSupported ? PAIRABLE_PERIPHERALS.filter((p) => !pairedNames.has(p.name)) : [] },
    peripherals: device.peripherals.map((p) => ({ id: p.id, name: p.name, kind: p.kind, connection: p.connection, connected: p.connected })),
    printers: device.printers.map((c) => ({ ...c.printer, isDefault: c.isDefault })),
    otherPrinters,
    remoteDesktop: { enabled: device.remoteDesktopEnabled, firewallBlocked: device.firewallRules.some((r) => r.enabled && r.action === "Block") },
    storage: await listVolumes(deviceId),
  };
}

export type DeviceSettingsAction =
  | { action: "display"; resolution?: string; scale?: number; nightLight?: boolean }
  | { action: "bluetooth"; enabled: boolean }
  | { action: "peripheral-connection"; peripheralId: string; connected: boolean }
  | { action: "peripheral-remove"; peripheralId: string }
  | { action: "peripheral-pair"; name: string }
  | { action: "printer-add"; printerId: string }
  | { action: "printer-remove"; printerId: string }
  | { action: "printer-default"; printerId: string }
  | { action: "remote-desktop"; enabled: boolean };

/** Settings > System > Remote Desktop, Intune's "Enable Remote Desktop", and fDenyTSConnections. */
export async function setRemoteDesktopEnabled(deviceId: string, enabled: boolean, actor: Operator) {
  const device = await prisma.device.update({ where: { id: deviceId }, data: { remoteDesktopEnabled: enabled } });
  await logAudit({ actor, action: "DEVICE_REMOTE_DESKTOP", targetType: "Device", targetId: deviceId, details: `${device.hostname}: Remote Desktop ${enabled ? "enabled" : "disabled"}` });
  return device;
}

async function ownedPeripheral(deviceId: string, peripheralId: string) {
  const p = await prisma.devicePeripheral.findFirst({ where: { id: peripheralId, deviceId } });
  if (!p) throw new Error("That peripheral isn't attached to this computer.");
  return p;
}

async function ownedPrinter(deviceId: string, printerId: string) {
  const c = await prisma.devicePrinter.findFirst({ where: { deviceId, printerId }, include: { printer: true } });
  if (!c) throw new Error("That printer isn't installed on this computer.");
  return c;
}

export async function applyDeviceSetting(deviceId: string, input: DeviceSettingsAction, actor: Operator) {
  const device = await prisma.device.findUniqueOrThrow({ where: { id: deviceId } });
  await prisma.$transaction((tx) => ensureDeviceSettings(deviceId, tx));
  let details: string;
  switch (input.action) {
    case "display": {
      if (input.resolution !== undefined && !DISPLAY_RESOLUTIONS.includes(input.resolution)) throw new Error(`Display resolution must be one of: ${DISPLAY_RESOLUTIONS.join(", ")}.`);
      if (input.scale !== undefined && !DISPLAY_SCALES.includes(input.scale)) throw new Error(`Display scale must be one of: ${DISPLAY_SCALES.join(", ")}.`);
      const updated = await prisma.device.update({ where: { id: deviceId }, data: { displayResolution: input.resolution, displayScale: input.scale, nightLightEnabled: input.nightLight } });
      details = `display set to ${updated.displayResolution} at ${updated.displayScale}%, night light ${updated.nightLightEnabled ? "on" : "off"}`;
      break;
    }
    case "bluetooth": {
      if (device.deviceType !== "WINDOWS_LAPTOP") throw new Error(`${device.hostname} doesn't have a Bluetooth adapter.`);
      await prisma.$transaction(async (tx) => {
        await tx.device.update({ where: { id: deviceId }, data: { bluetoothEnabled: input.enabled } });
        if (!input.enabled) await tx.devicePeripheral.updateMany({ where: { deviceId, connection: "Bluetooth" }, data: { connected: false } });
      });
      details = `Bluetooth turned ${input.enabled ? "on" : "off"}`;
      break;
    }
    case "peripheral-connection": {
      const p = await ownedPeripheral(deviceId, input.peripheralId);
      if (input.connected && p.connection === "Bluetooth" && !device.bluetoothEnabled) throw new Error("Turn Bluetooth on first.");
      await prisma.devicePeripheral.update({ where: { id: p.id }, data: { connected: input.connected } });
      details = `${p.name} ${input.connected ? "connected" : "disconnected"}`;
      break;
    }
    case "peripheral-remove": {
      const p = await ownedPeripheral(deviceId, input.peripheralId);
      await prisma.devicePeripheral.delete({ where: { id: p.id } });
      details = `${p.name} removed`;
      break;
    }
    case "peripheral-pair": {
      const candidate = PAIRABLE_PERIPHERALS.find((p) => p.name === input.name);
      if (!candidate) throw new Error("That device isn't in pairing range.");
      if (device.deviceType !== "WINDOWS_LAPTOP") throw new Error(`${device.hostname} doesn't have a Bluetooth adapter.`);
      if (!device.bluetoothEnabled) throw new Error("Turn Bluetooth on first.");
      await prisma.devicePeripheral.upsert({ where: { deviceId_name: { deviceId, name: candidate.name } }, create: { deviceId, ...candidate }, update: { connected: true } });
      details = `${candidate.name} paired`;
      break;
    }
    case "printer-add": {
      const printer = await prisma.printer.findUnique({ where: { id: input.printerId } });
      if (!printer) throw new Error("That printer doesn't exist.");
      if (device.onlineStatus !== "ONLINE") throw new Error(`${device.hostname} is offline, so it can't connect to ${printer.name}.`);
      await prisma.$transaction(async (tx) => {
        const first = !(await tx.devicePrinter.count({ where: { deviceId } }));
        await tx.devicePrinter.upsert({ where: { deviceId_printerId: { deviceId, printerId: printer.id } }, create: { deviceId, printerId: printer.id, isDefault: first }, update: {} });
      });
      details = `printer ${printer.name} added`;
      break;
    }
    case "printer-remove": {
      const c = await ownedPrinter(deviceId, input.printerId);
      await prisma.$transaction(async (tx) => {
        await tx.devicePrinter.delete({ where: { id: c.id } });
        if (c.isDefault) {
          const next = await tx.devicePrinter.findFirst({ where: { deviceId }, orderBy: { printer: { name: "asc" } } });
          if (next) await tx.devicePrinter.update({ where: { id: next.id }, data: { isDefault: true } });
        }
      });
      details = `printer ${c.printer.name} removed`;
      break;
    }
    case "printer-default": {
      const c = await ownedPrinter(deviceId, input.printerId);
      await prisma.$transaction([prisma.devicePrinter.updateMany({ where: { deviceId }, data: { isDefault: false } }), prisma.devicePrinter.update({ where: { id: c.id }, data: { isDefault: true } })]);
      details = `default printer set to ${c.printer.name}`;
      break;
    }
    case "remote-desktop":
      await setRemoteDesktopEnabled(deviceId, input.enabled, actor);
      return getDeviceSettings(deviceId);
    default:
      throw new Error("Unknown setting.");
  }
  await logAudit({ actor, action: input.action === "printer-remove" ? "DEVICE_PRINTER_REMOVE" : "DEVICE_SETTING_CHANGE", relatedId: input.action === "printer-remove" ? input.printerId : undefined, targetType: "Device", targetId: deviceId, details: `${device.hostname}: ${details}` });
  return getDeviceSettings(deviceId);
}
