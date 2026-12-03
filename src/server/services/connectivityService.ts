import { prisma } from "@/lib/prisma";
import { catalogDevice, catalogVersion } from "@/lib/driverCatalog";
import type { Device, DeviceDriver, Prisma } from "@prisma/client";

type Db = Prisma.TransactionClient | typeof prisma;

/**
 * Whether a computer is on the network, worked out from the things that can actually take
 * it off: each adapter must be enabled, have a working driver and sound hardware, and a
 * wired adapter also needs its cable. Desktops have no Wi-Fi hardware, so only Ethernet
 * counts for them. Settings, Device Manager, PowerShell and repairs all end up here, so
 * they always agree.
 */
export function workingAdapter(device: Pick<Device, "deviceType" | "ethernetEnabled" | "wifiEnabled" | "ethernetCableConnected">, drivers: Pick<DeviceDriver, "instanceId" | "installed" | "problemCode" | "version" | "hardwareFailed">[]): boolean {
  const usable = (adapter: "ethernetEnabled" | "wifiEnabled") => {
    const row = drivers.find((d) => catalogDevice(d.instanceId)?.adapter === adapter);
    // Devices whose driver rows haven't been created yet are as healthy as their flags say.
    if (!row) return true;
    return row.installed && !row.hardwareFailed && !row.problemCode && !catalogVersion(row.instanceId, row.version)?.problemCode;
  };
  const wired = device.ethernetEnabled && device.ethernetCableConnected && usable("ethernetEnabled");
  const wireless = device.deviceType !== "WINDOWS_DESKTOP" && device.wifiEnabled && usable("wifiEnabled");
  return wired || wireless;
}

export async function hasWorkingAdapter(deviceId: string, db: Db = prisma) {
  const device = await db.device.findUniqueOrThrow({ where: { id: deviceId }, include: { drivers: { where: { deviceClass: "Net" } } } });
  return workingAdapter(device, device.drivers);
}

/** Recomputes onlineStatus after anything that changes an adapter, driver or NIC. */
export async function refreshConnectivity(deviceId: string, db: Db = prisma) {
  const online = await hasWorkingAdapter(deviceId, db);
  return db.device.update({ where: { id: deviceId }, data: { onlineStatus: online ? "ONLINE" : "OFFLINE" } });
}
