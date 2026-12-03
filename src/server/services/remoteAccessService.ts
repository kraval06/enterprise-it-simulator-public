import { prisma } from "@/lib/prisma";
import { workingAdapter } from "@/server/services/connectivityService";
import { logAudit } from "@/lib/audit";
import { remoteDesktopSupport } from "@/lib/remoteSupport";
import type { Operator } from "@prisma/client";

/**
 * Whether an operator can open a remote session to a device right now, decided from the
 * device's real state. Every entry point (the Remote Desktop search box, Intune's button)
 * goes through this check, so none of them can skip it.
 *
 * "oob" is the out-of-band console (Intel AMT): it reaches the machine below Windows, so
 * it survives faults on the device itself (disabled adapters, Remote Desktop turned off,
 * a blocking firewall rule). Without it a device with both adapters disabled could never
 * be repaired remotely. It can't get past permissions, retirement, or a network outage.
 */
export type RemoteSessionMode = "rdp" | "oob";

export type RemoteAccessCode = "OK" | "NOT_FOUND" | "UNSUPPORTED" | "UNAUTHORIZED" | "NETWORK_PATH" | "OFFLINE" | "RDP_DISABLED" | "FIREWALL_BLOCKED";

export interface RemoteAccessResult {
  ok: boolean;
  code: RemoteAccessCode;
  message: string;
  deviceId: string;
  hostname: string | null;
  mode: RemoteSessionMode;
  warnings: string[];
  /** The out-of-band console can reach this device even though Remote Desktop can't. */
  outOfBandAvailable: boolean;
}

const CORPORATE_DNS = "10.10.1.10,10.10.1.11";
const CORE_RESOURCES = ["HQ-CORE-SW01", "HQ-EDGE-RTR01"];
const SITE_SWITCHES: Record<string, string> = {
  "North Yard Operations Facility": "NorthYard-SW01",
  "South Maintenance Depot": "SouthDepot-SW01",
};
export const PRIVILEGED_GROUPS = ["Domain Admins", "IT-SystemAdmins"];

/** Why this operator may not connect, or null if they may. */
async function authorizationProblem(device: { id: string; hostname: string; deviceType: string; assignedEmployeeId: string | null }, operator: Operator): Promise<string | null> {
  if (operator.role === "ADMIN") return null;
  if (device.deviceType === "WINDOWS_SERVER") return `Your account doesn't have permission to sign in to ${device.hostname}. Servers accept remote connections from administrators only.`;
  if (!device.assignedEmployeeId) return null;
  const privileged = await prisma.groupMembership.findFirst({
    where: { employeeId: device.assignedEmployeeId, group: { name: { in: PRIVILEGED_GROUPS } } },
    select: { group: { select: { name: true } } },
  });
  if (!privileged) return null;
  // Support on an admin's workstation needs a reason on record: an open ticket for this machine.
  const openTicket = await prisma.ticket.findFirst({ where: { affectedDeviceId: device.id, archived: false, status: { notIn: ["RESOLVED", "CLOSED"] } }, select: { id: true } });
  if (openTicket) return null;
  return `Your account doesn't have permission to sign in to ${device.hostname}. Its primary user is in ${privileged.group.name}, so technicians need an open ticket for this computer, or an administrator can connect instead.`;
}

export async function evaluateRemoteAccess(deviceId: string, operator: Operator, mode: RemoteSessionMode = "rdp"): Promise<RemoteAccessResult> {
  const device = await prisma.device.findUnique({
    where: { id: deviceId },
    include: {
      assignedEmployee: { select: { officeLocation: true } },
      firewallRules: { where: { enabled: true, direction: "Inbound", localPort: "3389" } },
      drivers: { where: { deviceClass: "Net" } },
    },
  });
  const fail = (code: RemoteAccessCode, message: string, outOfBandAvailable = false): RemoteAccessResult => ({ ok: false, code, message, deviceId, hostname: device?.hostname ?? null, mode, warnings: [], outOfBandAvailable });
  if (!device) return fail("NOT_FOUND", "That computer no longer exists in the directory.");

  const support = remoteDesktopSupport(device);
  if (!support.supported) return fail("UNSUPPORTED", support.reason!);

  const denied = await authorizationProblem(device, operator);
  if (denied) return fail("UNAUTHORIZED", denied);

  const switchName = SITE_SWITCHES[device.assignedEmployee?.officeLocation ?? ""];
  const path = await prisma.networkResource.findMany({ where: { name: { in: [...CORE_RESOURCES, ...(switchName ? [switchName] : [])] } }, select: { name: true, status: true } });
  const down = path.find((r) => r.status === "Offline");
  if (down) return fail("NETWORK_PATH", `Remote Desktop can't reach ${device.hostname}: ${down.name} on the network path is offline. Check Network Administration.`);

  const faultMessages: [boolean, RemoteAccessCode, string, boolean][] = [
    [device.onlineStatus !== "ONLINE", "OFFLINE", device.ethernetEnabled || device.wifiEnabled ? `Remote Desktop can't connect to ${device.hostname}: the computer is ${device.onlineStatus.toLowerCase()} and not responding. It may be turned off.` : `Remote Desktop can't connect to ${device.hostname}: the computer is offline because both its Ethernet and Wi-Fi adapters are disabled.`, !workingAdapter(device, device.drivers)],
    [!device.remoteDesktopEnabled, "RDP_DISABLED", `Remote Desktop is turned off on ${device.hostname}. Turn it on from Intune's device details, or with the out-of-band console.`, true],
    [device.firewallRules.some((r) => r.action === "Block"), "FIREWALL_BLOCKED", `${device.hostname} is reachable, but an inbound firewall rule is blocking Remote Desktop on port 3389.`, true],
  ];
  const fault = faultMessages.find(([applies]) => applies);
  if (fault && mode === "rdp") return fail(fault[1], fault[2], fault[3]);
  if (fault && !fault[3]) return fail(fault[1], fault[2]);

  const warnings: string[] = [];
  if (device.dnsServers !== CORPORATE_DNS) warnings.push(`${device.hostname} is using non-corporate DNS servers (${device.dnsServers.replaceAll(",", ", ")}), so it can't resolve internal names.`);
  if (!device.domainJoined) warnings.push(`${device.hostname} isn't joined to the domain. You're signed in with its local administrator account.`);
  const degraded = path.find((r) => r.status === "Degraded");
  if (degraded) warnings.push(`${degraded.name} on the network path is degraded, so this session may be slow.`);

  return { ok: true, code: "OK", message: `Connected to ${device.hostname}.`, deviceId, hostname: device.hostname, mode, warnings, outOfBandAvailable: false };
}

/** Starts a session: the check plus an audit record, whichever way it goes. */
export async function connectRemoteSession(deviceId: string, actor: Operator, mode: RemoteSessionMode = "rdp"): Promise<RemoteAccessResult> {
  const result = await evaluateRemoteAccess(deviceId, actor, mode);
  const how = mode === "oob" ? "Out-of-band console" : "Remote Desktop";
  await logAudit({
    actor,
    action: result.ok ? "REMOTE_SESSION_CONNECT" : "REMOTE_SESSION_DENIED",
    targetType: "Device",
    targetId: deviceId,
    details: result.ok ? `${how} session opened to ${result.hostname}` : `${how} connection to ${result.hostname ?? deviceId} refused (${result.code}): ${result.message}`,
    success: result.ok,
  });
  return result;
}

export async function disconnectRemoteSession(deviceId: string, actor: Operator, mode: RemoteSessionMode = "rdp") {
  const device = await prisma.device.findUnique({ where: { id: deviceId }, select: { hostname: true } });
  await logAudit({ actor, action: "REMOTE_SESSION_DISCONNECT", targetType: "Device", targetId: deviceId, details: `${mode === "oob" ? "Out-of-band console" : "Remote Desktop"} session to ${device?.hostname ?? deviceId} closed` });
}
