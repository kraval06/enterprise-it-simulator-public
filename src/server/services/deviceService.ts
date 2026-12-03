import { prisma } from "@/lib/prisma";
import { outageState } from "@/server/services/infrastructureService";
import { hasWorkingAdapter, refreshConnectivity } from "@/server/services/connectivityService";
import { logAudit } from "@/lib/audit";
import { unmetSoftwareRequirement } from "@/server/services/resolutionValidator";
import { completePendingUpdates, missingRequiredUpdates } from "@/server/services/windowsUpdateService";
import { BASELINE_INSTALLED_KBS } from "@/lib/windowsUpdates";
import type { ConfigurationPolicy, Device, Operator, Prisma } from "@prisma/client";
import { org, srv } from "@/lib/org";

const UPDATE_STALE_AFTER_DAYS = 30;

interface PolicyCheckResult {
  policyName: string;
  policyType: string;
  compliant: boolean;
  reason: string;
}

/**
 * Determines which ConfigurationPolicy rows actually apply to a device, by matching
 * `ConfigurationPolicy.assignedGroup` against either the literal "All-Employees"
 * (organization-wide) or one of the security groups the device's assigned employee is
 * actually a member of. A device with no assigned employee only receives org-wide
 * policies — mirrors how real Intune/Entra group-based assignment works.
 */
async function getApplicablePolicies(device: Device): Promise<ConfigurationPolicy[]> {
  const allPolicies = await prisma.configurationPolicy.findMany();
  if (!device.assignedEmployeeId) {
    return allPolicies.filter((p) => p.assignedGroup === "All-Employees" || !p.assignedGroup);
  }
  const memberships = await prisma.groupMembership.findMany({
    where: { employeeId: device.assignedEmployeeId },
    include: { group: true },
  });
  const groupNames = new Set(memberships.map((m) => m.group.name));
  return allPolicies.filter((p) => !p.assignedGroup || p.assignedGroup === "All-Employees" || groupNames.has(p.assignedGroup));
}

async function evaluateOnePolicy(device: Device, policy: ConfigurationPolicy): Promise<PolicyCheckResult> {
  const settings = JSON.parse(policy.settingsJson) as Record<string, unknown>;

  switch (policy.type) {
    case "BITLOCKER": {
      const compliant = !settings.requireEncryption || device.encryptionEnabled;
      return { policyName: policy.name, policyType: policy.type, compliant, reason: compliant ? "BitLocker encryption is enabled." : "BitLocker encryption is disabled but the policy requires it." };
    }
    case "DEFENDER": {
      const svc = await prisma.deviceService.findUnique({ where: { deviceId_serviceName: { deviceId: device.id, serviceName: "WinDefend" } } });
      const compliant = !settings.realTimeProtection || svc?.status === "Running";
      return { policyName: policy.name, policyType: policy.type, compliant, reason: compliant ? "Windows Defender is running." : `Windows Defender service is ${svc?.status ?? "not installed"}, but real-time protection is required.` };
    }
    case "FIREWALL": {
      const svc = await prisma.deviceService.findUnique({ where: { deviceId_serviceName: { deviceId: device.id, serviceName: "MpsSvc" } } });
      const compliant = settings.domainProfile !== "On" || svc?.status === "Running";
      return { policyName: policy.name, policyType: policy.type, compliant, reason: compliant ? "Windows Firewall domain profile is active." : `Windows Firewall service is ${svc?.status ?? "not installed"}, but the domain profile must be enforced.` };
    }
    case "WINDOWS_UPDATE": {
      const deferralDays = typeof settings.deferralDays === "number" ? settings.deferralDays : 0;
      const staleAfterMs = (UPDATE_STALE_AFTER_DAYS + deferralDays) * 24 * 60 * 60 * 1000;
      const compliant = !!device.lastUpdateCheck && Date.now() - device.lastUpdateCheck.getTime() < staleAfterMs;
      return {
        policyName: policy.name,
        policyType: policy.type,
        compliant,
        reason: compliant
          ? `Last update check was within the allowed ${UPDATE_STALE_AFTER_DAYS + deferralDays}-day window.`
          : device.lastUpdateCheck
            ? `Last update check was ${device.lastUpdateCheck.toLocaleDateString()}, outside the allowed window.`
            : "No update check has ever been recorded for this device.",
      };
    }
    case "DEVICE_COMPLIANCE": {
      const reasons: string[] = [];
      let compliant = true;
      if (settings.requireEncryption && !device.encryptionEnabled) {
        compliant = false;
        reasons.push("encryption disabled");
      }
      if (settings.requireDefender) {
        const svc = await prisma.deviceService.findUnique({ where: { deviceId_serviceName: { deviceId: device.id, serviceName: "WinDefend" } } });
        if (svc?.status !== "Running") {
          compliant = false;
          reasons.push("Defender not running");
        }
      }
      if (settings.requireFirewall) {
        const svc = await prisma.deviceService.findUnique({ where: { deviceId_serviceName: { deviceId: device.id, serviceName: "MpsSvc" } } });
        if (svc?.status !== "Running") {
          compliant = false;
          reasons.push("Firewall not running");
        }
      }
      return { policyName: policy.name, policyType: policy.type, compliant, reason: compliant ? "All device compliance checks passed." : `Failed: ${reasons.join(", ")}.` };
    }
    case "PASSWORD": {
      // A mobile passcode policy: Windows PCs authenticate with domain credentials instead.
      if (device.deviceType !== "MOBILE" && device.deviceType !== "TABLET") {
        return { policyName: policy.name, policyType: policy.type, compliant: true, reason: "Not applicable: mobile passcode policy, and this is a Windows PC (domain password policy applies instead)." };
      }
      const compliant = device.intuneEnrolled;
      return { policyName: policy.name, policyType: policy.type, compliant, reason: compliant ? `Passcode of at least ${settings.minLength ?? 4} characters is enforced by the Intune enrollment profile.` : "Device isn't enrolled, so no passcode policy is enforced." };
    }
    case "SECURITY_BASELINE": {
      const failing: string[] = [];
      const svc = async (name: string) => (await prisma.deviceService.findUnique({ where: { deviceId_serviceName: { deviceId: device.id, serviceName: name } } }))?.status;
      if (!device.encryptionEnabled) failing.push("BitLocker off");
      if ((await svc("WinDefend")) !== "Running") failing.push("Defender not running");
      if ((await svc("MpsSvc")) !== "Running") failing.push("Firewall not running");
      // Baseline grace period: a cumulative update must be installed within 30 days of release.
      const { missing } = await missingRequiredUpdates(device.id);
      const overdue = missing.filter((u) => Date.now() - new Date(u.released).getTime() > UPDATE_STALE_AFTER_DAYS * 86_400_000);
      if (overdue.length) failing.push(`overdue updates ${overdue.map((u) => u.kb).join(", ")}`);
      return { policyName: policy.name, policyType: policy.type, compliant: !failing.length, reason: failing.length ? `${settings.baseline ?? "Security baseline"} not met: ${failing.join(", ")}.` : `${settings.baseline ?? "Security baseline"} controls are in place.` };
    }
    case "APP_INSTALL": {
      const appName = typeof settings.appName === "string" ? settings.appName : null;
      if (!appName) return { policyName: policy.name, policyType: policy.type, compliant: true, reason: "No required app is configured in this policy." };
      const installed = await prisma.softwareInstallation.findFirst({ where: { deviceId: device.id, appName, status: "SUCCEEDED" } });
      return { policyName: policy.name, policyType: policy.type, compliant: !!installed, reason: installed ? `${appName} is installed.` : `Required app ${appName} is not installed.` };
    }
    default:
      return { policyName: policy.name, policyType: policy.type, compliant: true, reason: "Unknown policy type — assumed satisfied." };
  }
}

/** The real Intune policy-evaluation engine. Returns a full breakdown, not just a verdict. */
export async function evaluateDeviceCompliance(deviceId: string): Promise<{ compliant: boolean; checks: PolicyCheckResult[] }> {
  const device = await prisma.device.findUniqueOrThrow({ where: { id: deviceId } });
  const policies = await getApplicablePolicies(device);
  const checks = await Promise.all(policies.map((p) => evaluateOnePolicy(device, p)));
  const compliant = checks.every((c) => c.compliant);
  return { compliant, checks };
}

const DEFAULT_SERVICES = [
  ["Spooler", "Print Spooler"],
  ["Dnscache", "DNS Client"],
  ["WinDefend", "Windows Defender Antivirus Service"],
  ["MpsSvc", "Windows Defender Firewall"],
  ["wuauserv", "Windows Update"],
  ["Dhcp", "DHCP Client"],
] as const;

/**
 * The device record itself: domain-joined, with the standard Windows services and the
 * baseline updates of a current image. Shared by Enroll Device and staff provisioning;
 * pass `tx` to create it inside a caller's transaction. No audit entry (callers log).
 */
export async function insertManagedDevice(
  input: { hostname: string; deviceType: "WINDOWS_LAPTOP" | "WINDOWS_DESKTOP" | "WINDOWS_SERVER" | "TABLET" | "MOBILE"; organizationalUnitId?: string | null; assignedEmployeeId?: string | null; ipAddress?: string },
  db: Prisma.TransactionClient | typeof prisma = prisma
) {
  const existing = await db.device.findUnique({ where: { hostname: input.hostname } });
  if (existing) throw new Error(`A device named ${input.hostname} already exists.`);
  const now = new Date();
  const device = await db.device.create({
    data: {
      hostname: input.hostname,
      deviceType: input.deviceType,
      organizationalUnitId: input.organizationalUnitId ?? null,
      assignedEmployeeId: input.assignedEmployeeId ?? null,
      ipAddress: input.ipAddress ?? null,
      enrollmentDate: now,
      lastCheckIn: now,
      lastUpdateCheck: now,
    },
  });
  for (const [serviceName, displayName] of DEFAULT_SERVICES) {
    await db.deviceService.create({ data: { deviceId: device.id, serviceName, displayName, status: "Running" } });
  }
  for (const kb of BASELINE_INSTALLED_KBS) await db.deviceUpdate.create({ data: { deviceId: device.id, kb, status: "Installed", installedAt: now } });
  return device;
}

/** Admin Control Panel: enrolls a brand-new managed computer, with the standard set of
 * Windows services seeded so it behaves consistently with every other seeded device. */
export async function createDevice(
  input: {
    hostname: string;
    deviceType: "WINDOWS_LAPTOP" | "WINDOWS_DESKTOP" | "WINDOWS_SERVER" | "TABLET" | "MOBILE";
    organizationalUnitId?: string | null;
    assignedEmployeeId?: string | null;
    ipAddress?: string;
  },
  actor: Operator
) {
  const device = await insertManagedDevice(input);
  await logAudit({ actor, action: "CREATE_DEVICE", targetType: "Device", targetId: device.id, details: `${device.hostname} enrolled and joined to the domain` });
  return device;
}

/** "Sync device" — re-evaluates every applicable policy and persists the real compliance status. */
export async function syncDevice(deviceId: string, actor: Operator) {
  const { compliant, checks } = await evaluateDeviceCompliance(deviceId);
  const device = await prisma.device.update({
    where: { id: deviceId },
    data: {
      complianceStatus: compliant ? "COMPLIANT" : "NONCOMPLIANT",
      lastCheckIn: new Date(),
    },
  });
  const failed = checks.filter((c) => !c.compliant);
  await logAudit({
    actor,
    action: "DEVICE_SYNC",
    targetType: "Device",
    targetId: deviceId,
    details: compliant
      ? `${device.hostname} synced — compliant (${checks.length} policy check(s) evaluated)`
      : `${device.hostname} synced — NONCOMPLIANT: ${failed.map((f) => f.reason).join(" | ")}`,
  });
  return { device, checks };
}

export async function restartDevice(deviceId: string, actor: Operator) {
  const current = await prisma.device.findUniqueOrThrow({ where: { id: deviceId } });
  const finished = await completePendingUpdates(deviceId);
  const { applyPendingDrivers } = await import("@/server/services/driverService");
  await applyPendingDrivers(deviceId);
  // A restart can't bring a machine with no working network adapter back onto the network.
  const online = await hasWorkingAdapter(deviceId);
  const device = await prisma.device.update({
    where: { id: deviceId },
    // A restart relaunches startup apps ended in Task Manager.
    data: { lastCheckIn: online ? new Date() : current.lastCheckIn, onlineStatus: online ? "ONLINE" : "OFFLINE", endedProcesses: "" },
  });
  // The primary user signs in again: Group Policy applies and non-persistent drive maps are gone.
  if (online && device.assignedEmployeeId && device.domainJoined) {
    const { signInUser } = await import("@/server/services/driveMapService");
    await signInUser(device.assignedEmployeeId);
  }
  await logAudit({ actor, action: "DEVICE_RESTART", targetType: "Device", targetId: deviceId, details: `${device.hostname} restarted${finished ? ` — finished installing ${finished} update(s)` : ""}${online ? "" : " — still offline (no network adapter enabled)"}` });
  return device;
}

/** Settings > Network & internet: DHCP, or a static IPv4 address on the corporate 10.0.0.0/8 network. */
export async function setIpConfiguration(deviceId: string, input: { mode: "dhcp" } | { mode: "static"; ipAddress: string }, actor: Operator) {
  const current = await prisma.device.findUniqueOrThrow({ where: { id: deviceId } });
  let ipAddress: string;
  if (input.mode === "static") {
    ipAddress = input.ipAddress.trim();
    const octets = ipAddress.split(".").map(Number);
    if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255) || !/^\d+\.\d+\.\d+\.\d+$/.test(ipAddress)) throw new Error(`"${ipAddress}" is not a valid IPv4 address.`);
    if (octets[0] !== 10) throw new Error(`${ipAddress} is outside ${org().shortName}'s corporate network (10.0.0.0/8); the device would not be able to reach anything.`);
    if (octets[3] === 0 || octets[3] === 255) throw new Error(`${ipAddress} is a network or broadcast address.`);
    const clash = await prisma.device.findFirst({ where: { ipAddress, id: { not: deviceId } } });
    if (clash) throw new Error(`${ipAddress} is already in use by ${clash.hostname} — an IP address conflict would take both devices off the network.`);
  } else {
    // DHCP: keep a dynamic lease if it has one, otherwise lease a free address from the client scope.
    const taken = new Set((await prisma.device.findMany({ select: { ipAddress: true } })).map((d) => d.ipAddress));
    ipAddress = current.ipAddress && !current.staticIp ? current.ipAddress : "";
    for (let host = 50; !ipAddress && host < 250; host++) if (!taken.has(`10.20.0.${host}`)) ipAddress = `10.20.0.${host}`;
    if (!ipAddress) throw new Error("The DHCP scope has no free addresses.");
  }
  const device = await prisma.device.update({ where: { id: deviceId }, data: { staticIp: input.mode === "static", ipAddress } });
  await logAudit({ actor, action: "DEVICE_IP_CONFIG", targetType: "Device", targetId: deviceId, details: `${device.hostname}: ${input.mode === "static" ? `static IP ${ipAddress}` : `DHCP (lease ${ipAddress})`}` });
  return device;
}

export async function renameDevice(deviceId: string, newHostname: string, actor: Operator) {
  const existing = await prisma.device.findUnique({ where: { hostname: newHostname } });
  if (existing && existing.id !== deviceId) {
    throw new Error(`A device named ${newHostname} already exists.`);
  }
  const before = await prisma.device.findUniqueOrThrow({ where: { id: deviceId } });
  const device = await prisma.device.update({ where: { id: deviceId }, data: { hostname: newHostname } });
  await logAudit({ actor, action: "DEVICE_RENAME", targetType: "Device", targetId: deviceId, details: `${before.hostname} -> ${newHostname}` });
  return device;
}

export async function retireDevice(deviceId: string, actor: Operator) {
  const device = await prisma.device.update({
    where: { id: deviceId },
    data: { retired: true, intuneEnrolled: false, complianceStatus: "NOT_EVALUATED", assignedEmployeeId: null },
  });
  await logAudit({ actor, action: "DEVICE_RETIRE", targetType: "Device", targetId: deviceId, details: `${device.hostname} retired and unenrolled` });
  return device;
}

/** Wipes a device's data: removes installed apps, resets encryption/compliance state, generates a fresh BitLocker key. */
export async function wipeDevice(deviceId: string, actor: Operator) {
  await prisma.softwareInstallation.deleteMany({ where: { deviceId } });
  const device = await prisma.device.update({
    where: { id: deviceId },
    data: {
      encryptionEnabled: true,
      complianceStatus: "NOT_EVALUATED",
      bitlockerRecoveryKey: generateRecoveryKey(),
      lastCheckIn: new Date(),
    },
  });
  await logAudit({ actor, action: "DEVICE_WIPE", targetType: "Device", targetId: deviceId, details: `${device.hostname} wiped — all installed apps removed, device reset to factory defaults` });
  return device;
}

export async function deleteDevice(deviceId: string, actor: Operator) {
  const device = await prisma.device.findUniqueOrThrow({ where: { id: deviceId } });
  const openTickets = await prisma.ticket.count({ where: { affectedDeviceId: deviceId, status: { notIn: ["RESOLVED", "CLOSED"] } } });
  if (openTickets > 0) {
    throw new Error(`Cannot delete: ${openTickets} open ticket(s) reference this device. Resolve them first.`);
  }
  await prisma.asset.updateMany({ where: { deviceId }, data: { deviceId: null } });
  await prisma.device.delete({ where: { id: deviceId } });
  await logAudit({ actor, action: "DEVICE_DELETE", targetType: "Device", targetId: deviceId, details: `${device.hostname} permanently deleted from Intune/AD` });
}

function generateRecoveryKey(): string {
  const digits = Array.from({ length: 48 }, () => Math.floor(Math.random() * 10)).join("");
  return digits.replace(/(\d{6})(?=\d)/g, "$1-");
}

/** Reset passcode is ephemeral by design (mirrors real AD password resets — we never store the plaintext). */
export async function resetDevicePasscode(deviceId: string, actor: Operator) {
  const device = await prisma.device.findUniqueOrThrow({ where: { id: deviceId } });
  const newPasscode = String(Math.floor(100000 + Math.random() * 900000));
  await logAudit({ actor, action: "DEVICE_PASSCODE_RESET", targetType: "Device", targetId: deviceId, details: `${device.hostname} passcode reset` });
  return { newPasscode };
}

/** Remote Desktop / Network Connections: enable or disable a network adapter on a specific device. */
export async function setNetworkAdapter(
  deviceId: string,
  input: { ethernetEnabled?: boolean; wifiEnabled?: boolean },
  actor: Operator
) {
  const current = await prisma.device.findUniqueOrThrow({ where: { id: deviceId } });
  const ethernetEnabled = input.ethernetEnabled ?? current.ethernetEnabled;
  const wifiEnabled = input.wifiEnabled ?? current.wifiEnabled;
  await prisma.device.update({ where: { id: deviceId }, data: { ethernetEnabled, wifiEnabled } });
  const device = await refreshConnectivity(deviceId);
  await logAudit({
    actor,
    action: "DEVICE_NETWORK_ADAPTER",
    targetType: "Device",
    targetId: deviceId,
    details: `${device.hostname}: Ethernet ${ethernetEnabled ? "enabled" : "disabled"}, Wi-Fi ${wifiEnabled ? "enabled" : "disabled"} — now ${device.onlineStatus}`,
  });
  return device;
}

/** Remote Desktop / Network Connections: corrects (or breaks) a device's configured DNS servers. */
export async function setDnsServers(deviceId: string, dnsServers: string, actor: Operator) {
  // State and its audit record commit together: a lifecycle sweep running in between would
  // otherwise resolve the ticket before the fix is attributable to whoever made it.
  return prisma.$transaction(async (tx) => {
    const device = await tx.device.update({ where: { id: deviceId }, data: { dnsServers } });
    await logAudit({ actor, action: "DEVICE_DNS_CHANGE", targetType: "Device", targetId: deviceId, details: `${device.hostname} DNS servers set to ${dnsServers}` }, tx);
    return device;
  });
}

/** Remote Desktop / Services console: start, stop, or restart a specific Windows service on a device. */
export async function setServiceStatus(deviceId: string, serviceName: string, status: "Running" | "Stopped", actor: Operator) {
  const device = await prisma.device.findUniqueOrThrow({ where: { id: deviceId } });
  const current = await prisma.deviceService.findUniqueOrThrow({ where: { deviceId_serviceName: { deviceId, serviceName } } });
  if (status === "Running" && current.startType === "Disabled") {
    throw new Error(`Cannot start service ${serviceName} on ${device.hostname}: the service cannot be started, either because it is disabled or because it has no enabled devices associated with it (1058). Set its startup type to Automatic or Manual first.`);
  }
  const service = await prisma.deviceService.update({
    where: { deviceId_serviceName: { deviceId, serviceName } },
    data: { status },
  });
  await logAudit({
    actor,
    action: "DEVICE_SERVICE_CHANGE",
    relatedId: serviceName,
    targetType: "Device",
    targetId: deviceId,
    details: `${device.hostname}: ${service.displayName} set to ${status}`,
  });
  return service;
}

/** Services console "Startup type" / `Set-Service -StartupType` / the service's registry Start value. */
export async function setServiceStartType(deviceId: string, serviceName: string, startType: "Automatic" | "Manual" | "Disabled", actor: Operator) {
  const device = await prisma.device.findUniqueOrThrow({ where: { id: deviceId } });
  const service = await prisma.deviceService.update({ where: { deviceId_serviceName: { deviceId, serviceName } }, data: { startType } });
  await logAudit({ actor, action: "DEVICE_SERVICE_STARTTYPE", targetType: "Device", targetId: deviceId, details: `${device.hostname}: ${service.displayName} startup type set to ${startType}` });
  return service;
}

export async function rotateBitlockerKey(deviceId: string, actor: Operator) {
  const device = await prisma.device.update({
    where: { id: deviceId },
    data: { bitlockerRecoveryKey: generateRecoveryKey() },
  });
  await logAudit({ actor, action: "DEVICE_BITLOCKER_ROTATE", targetType: "Device", targetId: deviceId, details: `${device.hostname} BitLocker recovery key rotated` });
  return device;
}

/** Intune "Enable BitLocker" / `Enable-BitLocker`: turns drive encryption back on (the
 * field the BITLOCKER and DEVICE_COMPLIANCE policies read) and escrows a recovery key if
 * the device doesn't have one. Compliance itself only updates on the next Sync, same as
 * every other remediation. */
export async function enableBitlocker(deviceId: string, actor: Operator) {
  const current = await prisma.device.findUniqueOrThrow({ where: { id: deviceId } });
  if (current.encryptionEnabled) {
    throw new Error(`BitLocker is already enabled on ${current.hostname}.`);
  }
  const device = await prisma.device.update({
    where: { id: deviceId },
    data: { encryptionEnabled: true, bitlockerRecoveryKey: current.bitlockerRecoveryKey ?? generateRecoveryKey() },
  });
  await logAudit({ actor, action: "DEVICE_BITLOCKER_ENABLE", targetType: "Device", targetId: deviceId, details: `${device.hostname} BitLocker drive encryption enabled` });
  return device;
}

/** Joins or removes a device from the domain (ADUC/Intune "Join"/"Remove from
 * domain"). A device removed from the domain can no longer authenticate domain
 * accounts — mirrors the real "trust relationship between this workstation and the
 * primary domain failed" symptom; rejoining is the real fix, same as in production. */
export async function setDomainJoined(deviceId: string, joined: boolean, actor: Operator) {
  const device = await prisma.device.update({ where: { id: deviceId }, data: { domainJoined: joined } });
  await logAudit({
    actor,
    action: joined ? "DEVICE_DOMAIN_JOIN" : "DEVICE_DOMAIN_REMOVE",
    targetType: "Device",
    targetId: deviceId,
    details: joined ? `${device.hostname} joined to the domain` : `${device.hostname} removed from the domain`,
  });
  return device;
}

/** Deploys (or re-deploys) an app from the software catalog to a device. `status` is
 * decided by the caller (the API route applies simulated deployment latency/transient
 * failure the same way manual sync does — see src/lib/simulatedLatency.ts) so this
 * function stays deterministic for tests. Catalog rules are enforced here, not just
 * displayed: only catalog apps packaged for Intune can be deployed, and an app that
 * needs a license or approval group fails (recorded as FAILED with the reason) until
 * the device's primary user satisfies it — exactly what the software ticket validator
 * checks. */
export async function deployApp(
  deviceId: string,
  input: { appName: string; version?: string; status: "SUCCEEDED" | "FAILED"; errorMessage?: string },
  actor: Operator
) {
  const device = await prisma.device.findUniqueOrThrow({ where: { id: deviceId } });
  const app = await prisma.softwareCatalogApp.findUnique({ where: { name: input.appName } });
  if (!app) throw new Error(`${input.appName} is not in the ${org().shortName} software catalog.`);
  if (!app.availableInIntune) throw new Error(`${app.name} is not packaged for Intune deployment — it must be escalated to Procurement.`);
  if (device.retired) throw new Error(`${device.hostname} is retired.`);
  const existing = await prisma.softwareInstallation.findFirst({ where: { deviceId, appName: app.name } });
  if (existing && existing.status === "SUCCEEDED") {
    throw new Error(`${app.name} is already installed on ${device.hostname}.`);
  }
  const connector = (await outageState()).intuneConnectorDown ? `0x87D13B9F: the Intune connector on ${srv("APP02")} isn't responding, so the deployment can't start.` : null;
  const unmet = connector ?? (await unmetSoftwareRequirement(app, device.assignedEmployeeId));
  const status = unmet ? "FAILED" : input.status;
  const errorMessage = unmet ?? (status === "FAILED" ? input.errorMessage ?? "0x87D1041C: transient download error — retry the deployment" : null);
  const data = {
    version: input.version ?? app.version,
    status,
    errorMessage,
    installedAt: status === "SUCCEEDED" ? new Date() : null,
  } as const;
  const installation = existing
    ? await prisma.softwareInstallation.update({ where: { id: existing.id }, data })
    : await prisma.softwareInstallation.create({ data: { deviceId, appName: app.name, ...data } });
  await logAudit({
    actor,
    action: "DEVICE_APP_DEPLOY",
    relatedId: app.name,
    targetType: "Device",
    targetId: deviceId,
    details: `${device.hostname}: ${app.name} ${data.version} deployment ${status === "SUCCEEDED" ? "succeeded" : `failed — ${errorMessage}`}`,
    success: status === "SUCCEEDED",
  });
  return installation;
}

/** Uninstalls an app from a device (removes the SoftwareInstallation row entirely —
 * matches real Windows "Apps & features" uninstall, not a status flip). */
export async function uninstallApp(installationId: string, actor: Operator) {
  const installation = await prisma.softwareInstallation.findUniqueOrThrow({
    where: { id: installationId },
    include: { device: true },
  });
  await prisma.softwareInstallation.delete({ where: { id: installationId } });
  await logAudit({
    actor,
    action: "DEVICE_APP_UNINSTALL",
    targetType: "Device",
    targetId: installation.deviceId,
    details: `${installation.device.hostname}: ${installation.appName} uninstalled`,
  });
  return { ok: true };
}


/** Intune > device > Enroll: puts a device (back) under management. */
export async function enrollInIntune(deviceId: string, actor: Operator) {
  const device = await prisma.device.update({ where: { id: deviceId }, data: { intuneEnrolled: true, enrollmentDate: new Date(), lastCheckIn: new Date() } });
  await logAudit({ actor, action: "DEVICE_INTUNE_ENROLL", targetType: "Device", targetId: deviceId, details: `${device.hostname} enrolled in Intune` });
  return device;
}

/** Intune > device > Primary user. */
export async function setPrimaryUser(deviceId: string, employeeId: string | null, actor: Operator) {
  const device = await prisma.device.update({ where: { id: deviceId }, data: { assignedEmployeeId: employeeId }, include: { assignedEmployee: { select: { displayName: true } } } });
  await logAudit({ actor, action: "DEVICE_PRIMARY_USER", targetType: "Device", targetId: deviceId, relatedId: employeeId ?? undefined, details: `${device.hostname}: primary user set to ${device.assignedEmployee?.displayName ?? "none"}` });
  return device;
}
