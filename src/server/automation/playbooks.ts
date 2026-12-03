import { prisma } from "@/lib/prisma";
import { CORPORATE_DNS } from "@/server/services/resolutionValidator";
import { friendlyService } from "@/server/services/ticketEventService";
import { setNetworkAdapter, setDnsServers, setServiceStatus, setServiceStartType, syncDevice, enableBitlocker, restartDevice, setIpConfiguration } from "@/server/services/deviceService";
import { setPrinterStatus, restartPrintSpooler, clearPrintQueue } from "@/server/services/printerService";
import { unlockAdAccount, manualEntraSync } from "@/server/services/employeeService";
import { checkForUpdates, installUpdates, setUpdatesPaused } from "@/server/services/windowsUpdateService";
import { installDriverPackage, listDriverPackages, rollBackDriver, setDriverEnabled, updateDriver, uninstallDevice, scanForHardwareChanges } from "@/server/services/driverService";
import { catalogVersion } from "@/lib/driverCatalog";
import { runMaintenance, enableMailboxArchive } from "@/server/services/deviceIssueService";
import { ISSUE_KINDS, REGISTRY_PROXY_PATH, opFor } from "@/lib/deviceIssues";
import { applyDeviceSetting } from "@/server/services/deviceSettingsService";
import { setRegistryValue } from "@/server/services/registryService";
import { runCommand } from "@/server/services/commandService";
import type { Operator } from "@prisma/client";
import { org } from "@/lib/org";
import { ACCESS_LABEL, effectiveShareAccess, type AccessLevel } from "@/server/services/fileShareService";
import { applyUserPolicy, drivesFor, mapDrive, policyDriveMapsFor, primaryDeviceFor, probePath, reconnectDrive, unmapDrive } from "@/server/services/driveMapService";
import { fulfillAccessRequest } from "@/server/services/accessRequestService";

/**
 * Automated Support playbooks: one per resolution-check kind it may handle on its own.
 *
 * Each playbook only READS real state in `inspect`/`issue` (what a technician would see
 * in the console) and only CHANGES state in `fix`, through the same service functions the
 * consoles and PowerShell call — never by writing the fields the validator reads. Whether
 * the problem is fixed is decided afterwards by the existing validator, not here.
 *
 * Deliberately NOT automated (they stay with a technician): password resets and anything
 * that needs identity verification, sign-in blocks and session revocation (security
 * review), group/licence/app/role/share/admin grants (need approval), account expiry and
 * re-enabling a disabled account (HR/manager decision), USB and firewall policy, physical
 * repairs and cables, onboarding and asset checkout, infrastructure servers.
 */

export interface Inspection {
  /** Employee-facing: what is being checked. */
  employee: string;
  /** Employee-safe diagnostic result (real values). */
  diagnostic: string | null;
  /** Technician-facing detail. */
  internal: string;
  resource: string | null;
}

export interface Playbook {
  /** What kind of problem this is, in the employee's terms (may depend on the arguments). */
  topic: string | ((args: string[]) => string);
  /** The computer this condition is on (for the remote connection), if any. */
  device(args: string[]): Promise<string | null>;
  /** A reason automation must not act, or null. */
  authorize?(args: string[]): Promise<string | null>;
  inspect(args: string[]): Promise<Inspection>;
  /** Employee-facing description of the problem as it is right now. */
  issue(args: string[]): Promise<string>;
  /** Employee-facing: the change about to be made. */
  fixing(args: string[]): Promise<string>;
  /** Performs the change through real services; returns what was done (employee-facing). */
  fix(args: string[], actor: Operator): Promise<string>;
  /** Employee-facing: what the final check tests. */
  verify: string;
}

export class NothingToChange extends Error {}

const host = async (deviceId: string) => (await prisma.device.findUnique({ where: { id: deviceId }, select: { hostname: true } }))?.hostname ?? "the computer";
const yourPc = async (deviceId: string) => `your computer (${await host(deviceId)})`;
const onDevice = (args: string[]) => Promise.resolve(args[0] ?? null);
const noDevice = () => Promise.resolve(null);

async function service(deviceId: string, name: string) {
  return prisma.deviceService.findUnique({ where: { deviceId_serviceName: { deviceId, serviceName: name } } });
}

const SERVICE_TOPICS: Record<string, string> = { Spooler: "printing", wuauserv: "Windows Update", Dnscache: "network", Dhcp: "network", WlanSvc: "Wi-Fi", LanmanWorkstation: "shared drive", AudioSrv: "sound", WinDefend: "security", MpsSvc: "security", bthserv: "Bluetooth" };
const serviceTopic = (args: string[]) => SERVICE_TOPICS[args[1]] ?? "Windows service";

async function shareRow(id: string) {
  return prisma.fileShare.findUniqueOrThrow({ where: { id } });
}

const PLAYBOOKS: Record<string, Playbook> = {
  // An approved shared drive request. Never acts before approval (authorize), and the
  // grant is the approved group only — the validator then demands exactly that access.
  access_request_fulfilled: {
    topic: "shared drive access",
    device: noDevice,
    async authorize([id]) {
      const r = await prisma.accessRequest.findUnique({ where: { id } });
      if (!r) return "the access request no longer exists";
      if (r.status === "PENDING_APPROVAL" || r.status === "PENDING_ADMIN_REVIEW") return "the request is still waiting for approval";
      if (r.status === "DENIED" || r.status === "EXPIRED" || r.status === "CANCELLED") return `the request was ${r.status.toLowerCase()}`;
      return null;
    },
    async inspect([id]) {
      const r = await prisma.accessRequest.findUniqueOrThrow({ where: { id }, include: { share: true } });
      const a = await effectiveShareAccess(r.employeeId, r.shareId);
      return { employee: `Reviewing your current permissions on the ${r.share.name} shared drive.`, diagnostic: `Current access: ${ACCESS_LABEL[a.level]}; requested: ${ACCESS_LABEL[r.level as AccessLevel]}; approved by ${r.decidedByName ?? "(not recorded)"}`, internal: `share=${r.share.uncPath} level=${a.level} want=${r.level} group=${r.groupName}`, resource: r.share.name };
    },
    issue: async ([id]) => {
      const r = await prisma.accessRequest.findUniqueOrThrow({ where: { id }, include: { share: true } });
      return `Your ${ACCESS_LABEL[r.level as AccessLevel]} access to ${r.share.name} was approved but not yet applied.`;
    },
    fixing: async () => "Updating your Active Directory group membership with the approved access.",
    async fix([id], actor) {
      const r = await fulfillAccessRequest(id, actor);
      if (!r.added && !r.verification.accessOk) throw new NothingToChange(`Already in the approved group, but access is still ${r.verification.level}: ${r.verification.text}`);
      return `Applied the approved access to your account. ${r.verification.ok ? "Verified the shared drive opens." : "Verification is still pending."}`;
    },
    verify: "Verifying shared drive access",
  },
  // A drive letter that's missing, stale, disconnected or mapped with the wrong account.
  // Fixes stay on the user's own computer (remap, reconnect, gpupdate); a broken GPO,
  // missing permission or server fault goes to a technician.
  drive_mapped: {
    topic: "mapped drive",
    device: async ([e]) => (await primaryDeviceFor(e))?.id ?? null,
    async inspect([e, l, shareId]) {
      const device = await primaryDeviceFor(e);
      const share = await shareRow(shareId);
      const drive = (await drivesFor(e, device?.id ?? null)).find((d) => d.letter === `${l}:`);
      return { employee: `Checking your ${l}: drive on ${device ? `your computer (${device.hostname})` : "your account"}.`, diagnostic: drive ? `${l}: → ${drive.uncPath} (${drive.source === "GPO" ? "Group Policy" : "mapped by you"}): ${drive.status === "OK" ? "connected" : (drive.error ?? drive.status)}` : `${l}: isn't mapped`, internal: drive ? `${drive.source} ${drive.uncPath} status=${drive.status} cred=${drive.credentialUser} detail=${drive.detail}` : `no ${l}: drive; expected ${share.uncPath}`, resource: share.name };
    },
    async issue([e, l, shareId]) {
      const device = await primaryDeviceFor(e);
      const drive = (await drivesFor(e, device?.id ?? null)).find((d) => d.letter === `${l}:`);
      const share = await shareRow(shareId);
      if (!drive) return `Your ${l}: drive wasn't mapped.`;
      if (drive.status === "DISCONNECTED") return `Your ${l}: drive was disconnected.`;
      if (drive.shareId !== share.id) return `Your ${l}: drive pointed at an old location (${drive.uncPath}).`;
      return `Your ${l}: drive couldn't open ${share.name}.`;
    },
    fixing: async ([, l]) => `Repairing your ${l}: drive mapping.`,
    async authorize([e, l, shareId]) {
      const plan = await drivePlan(e, l, shareId);
      return plan.kind === "blocked" ? plan.reason : null;
    },
    async fix([e, l, shareId], actor) {
      const device = await primaryDeviceFor(e);
      const share = await shareRow(shareId);
      const letter = `${l}:`;
      const plan = await drivePlan(e, l, shareId);
      switch (plan.kind) {
        case "blocked":
          throw new NothingToChange(plan.reason);
        case "reconnect": {
          const r = await reconnectDrive(e, device?.id ?? null, letter, actor);
          if (r.reconnected) return `Reconnected your ${letter} drive.`;
          throw new NothingToChange(r.error ?? `${letter} didn't reconnect.`);
        }
        case "gpupdate": {
          const applied = await applyUserPolicy(e);
          await prisma.auditEvent.create({ data: { actorId: actor.id, actorName: actor.displayName, action: "GPUPDATE", targetType: "Device", targetId: device?.id ?? e, relatedId: e, details: `gpupdate /force: ${applied.drives.length} drive map(s) applied` } });
          return `Refreshed Group Policy on your computer; your ${letter} drive is back.`;
        }
        case "map": {
          const drive = (await drivesFor(e, device?.id ?? null)).find((d) => d.letter === letter);
          if (drive) await unmapDrive(e, letter, actor, prisma, device?.id ?? null);
          await mapDrive(e, device?.id ?? null, letter, share.uncPath, { persistent: true }, actor);
          return `Mapped your ${letter} drive to ${share.uncPath} so it reconnects at every sign-in.`;
        }
      }
    },
    verify: "Opening the drive to confirm it works",
  },
  // Only the computer-side causes: its network adapters and DNS client settings.
  share_reachable: {
    topic: "shared drive",
    device: onDevice,
    async inspect([d, shareId]) {
      const share = await shareRow(shareId);
      const p = await probePath(share.uncPath, null, d);
      return { employee: `Testing the connection from ${await yourPc(d)} to ${share.name}.`, diagnostic: p.ok ? `${share.uncPath} opens` : `${share.uncPath}: ${p.error}`, internal: p.detail ?? "ok", resource: share.name };
    },
    async issue([d, shareId]) {
      const share = await shareRow(shareId);
      const x = await prisma.device.findUniqueOrThrow({ where: { id: d } });
      if (x.onlineStatus !== "ONLINE") return "Your computer wasn't connected to the network.";
      if (x.dnsServers.replace(/\s/g, "") !== CORPORATE_DNS) return "Your computer was using the wrong DNS servers, so it couldn't find the file server.";
      return `Your computer couldn't reach ${share.name}.`;
    },
    fixing: async () => "Repairing your computer's network settings.",
    async fix([d, shareId], actor) {
      const x = await prisma.device.findUniqueOrThrow({ where: { id: d } });
      const done: string[] = [];
      if (!x.ethernetEnabled || (!x.wifiEnabled && x.deviceType !== "WINDOWS_DESKTOP")) {
        await setNetworkAdapter(d, { ethernetEnabled: true, wifiEnabled: true }, actor);
        done.push("re-enabled the network adapters");
      }
      if (x.dnsServers.replace(/\s/g, "") !== CORPORATE_DNS) {
        await setDnsServers(d, CORPORATE_DNS, actor);
        done.push("set the company DNS servers");
      }
      if (!done.length) {
        const share = await shareRow(shareId);
        const p = await probePath(share.uncPath, null, d);
        throw new NothingToChange(`The computer's own settings are fine; the problem is elsewhere: ${p.detail ?? p.error ?? "unknown"}.`);
      }
      return `On your computer: ${done.join(" and ")}.`;
    },
    verify: "Opening the shared drive to confirm it works",
  },
  service_not_disabled: {
    topic: serviceTopic,
    device: onDevice,
    async inspect([d, name]) {
      const s = await service(d, name);
      return { employee: `Checking the ${friendlyService(name, s?.displayName)} on ${await yourPc(d)}.`, diagnostic: s ? `Startup type: ${s.startType}; status: ${s.status}` : "Service not found", internal: `${name}: startType=${s?.startType} status=${s?.status}`, resource: name };
    },
    async issue([d, name]) {
      const s = await service(d, name);
      return `The ${friendlyService(name, s?.displayName)} was set to Disabled, so it can't start.`;
    },
    fixing: async ([, name]) => `Setting the ${friendlyService(name)} to start automatically.`,
    async fix([d, name], actor) {
      await setServiceStartType(d, name, "Automatic", actor);
      return `Set the ${friendlyService(name)} to start automatically.`;
    },
    verify: "Confirming the service can start",
  },
  service_running: {
    topic: serviceTopic,
    device: onDevice,
    async inspect([d, name]) {
      const s = await service(d, name);
      return { employee: `Checking the ${friendlyService(name, s?.displayName)} on ${await yourPc(d)}.`, diagnostic: s ? `Status: ${s.status}; startup type: ${s.startType}` : "Service not found", internal: `${name}: status=${s?.status} startType=${s?.startType}`, resource: name };
    },
    async issue([d, name]) {
      const s = await service(d, name);
      return `The ${friendlyService(name, s?.displayName)} on your computer was ${(s?.status ?? "not running").toLowerCase()}.`;
    },
    fixing: async ([, name]) => `Starting the ${friendlyService(name)} on your computer.`,
    async fix([d, name], actor) {
      await setServiceStatus(d, name, "Running", actor);
      const device = await prisma.device.findUnique({ where: { id: d }, select: { intuneEnrolled: true } });
      if (device?.intuneEnrolled) await syncDevice(d, actor);
      return `Started the ${friendlyService(name)} on your computer.`;
    },
    verify: "Confirming the service is running",
  },
  printer_online: {
    topic: "printing",
    device: noDevice,
    async inspect([p]) {
      const printer = await prisma.printer.findUniqueOrThrow({ where: { id: p } });
      return { employee: `Checking the printer ${printer.name}: its connection and print queue.`, diagnostic: `Printer status: ${printer.status}; print queue service: ${printer.spoolerRunning ? "running" : "stopped"}; ${printer.queuedJobs} job(s) waiting`, internal: `status=${printer.status} spoolerRunning=${printer.spoolerRunning} queuedJobs=${printer.queuedJobs}`, resource: printer.name };
    },
    async issue([p]) {
      const printer = await prisma.printer.findUniqueOrThrow({ where: { id: p } });
      return !printer.spoolerRunning ? `The print queue for ${printer.name} had stopped, so jobs weren't reaching the printer.` : `The printer ${printer.name} was showing as ${printer.status}.`;
    },
    fixing: async ([p]) => `Restarting the print queue and bringing ${(await prisma.printer.findUniqueOrThrow({ where: { id: p } })).name} back online.`,
    async fix([p], actor) {
      const printer = await prisma.printer.findUniqueOrThrow({ where: { id: p } });
      const done: string[] = [];
      if (!printer.spoolerRunning) {
        await restartPrintSpooler(p, actor);
        done.push("restarted its print queue");
      }
      if ((await prisma.printer.findUniqueOrThrow({ where: { id: p } })).status !== "Online") {
        await setPrinterStatus(p, "Online", actor);
        done.push("brought it back online");
      }
      if (!done.length) throw new NothingToChange("The printer is online and its queue is running; the cause is elsewhere.");
      return `For ${printer.name}: ${done.join(" and ")}.`;
    },
    verify: "Testing that the printer accepts jobs",
  },
  print_queue_clear: {
    topic: "printing",
    device: noDevice,
    async inspect([p]) {
      const printer = await prisma.printer.findUniqueOrThrow({ where: { id: p } });
      return { employee: `Reviewing the print queue for ${printer.name}.`, diagnostic: `${printer.queuedJobs} job(s) waiting in the queue`, internal: `queuedJobs=${printer.queuedJobs}`, resource: printer.name };
    },
    issue: async ([p]) => `Print jobs were stuck in the queue for ${(await prisma.printer.findUniqueOrThrow({ where: { id: p } })).name}.`,
    fixing: async () => "Clearing the stuck print jobs.",
    async fix([p], actor) {
      await clearPrintQueue(p, actor);
      return "Cleared the stuck print jobs.";
    },
    verify: "Checking the print queue is empty",
  },
  default_printer: {
    topic: "printing",
    device: onDevice,
    async inspect([d, p]) {
      const mapped = await prisma.devicePrinter.findMany({ where: { deviceId: d }, include: { printer: { select: { id: true, name: true } } } });
      const def = mapped.find((m) => m.isDefault)?.printer.name ?? "none";
      return { employee: `Checking which printer is the default on ${await yourPc(d)}.`, diagnostic: `Default printer: ${def}`, internal: `default=${def}; expected=${p}`, resource: await host(d) };
    },
    issue: async () => "Your computer's default printer was set to the wrong printer.",
    fixing: async ([, p]) => `Setting ${(await prisma.printer.findUniqueOrThrow({ where: { id: p } })).name} as your default printer.`,
    async fix([d, p], actor) {
      await applyDeviceSetting(d, { action: "printer-default", printerId: p }, actor);
      return `Set ${(await prisma.printer.findUniqueOrThrow({ where: { id: p } })).name} as your default printer.`;
    },
    verify: "Confirming the default printer",
  },
  printer_connected: {
    topic: "printing",
    device: onDevice,
    async inspect([d]) {
      const n = await prisma.devicePrinter.count({ where: { deviceId: d } });
      return { employee: `Checking which printers are installed on ${await yourPc(d)}.`, diagnostic: `${n} printer(s) installed`, internal: `devicePrinters=${n}`, resource: await host(d) };
    },
    issue: async ([, p]) => `The printer ${(await prisma.printer.findUniqueOrThrow({ where: { id: p } })).name} wasn't installed on your computer.`,
    fixing: async ([, p]) => `Adding the printer ${(await prisma.printer.findUniqueOrThrow({ where: { id: p } })).name} to your computer.`,
    async fix([d, p], actor) {
      await applyDeviceSetting(d, { action: "printer-add", printerId: p }, actor);
      return `Added the printer ${(await prisma.printer.findUniqueOrThrow({ where: { id: p } })).name} to your computer.`;
    },
    verify: "Confirming the printer is installed",
  },
  device_online: {
    topic: "network",
    device: onDevice,
    async inspect([d]) {
      const x = await prisma.device.findUniqueOrThrow({ where: { id: d } });
      return {
        employee: `Checking the network adapters on ${await yourPc(d)}.`,
        diagnostic: `Ethernet adapter: ${x.ethernetEnabled ? "enabled" : "disabled"}; Wi-Fi adapter: ${x.wifiEnabled ? "enabled" : "disabled"}; network cable: ${x.ethernetCableConnected ? "connected" : "not connected"}; status: ${x.onlineStatus.toLowerCase()}`,
        internal: `ethernetEnabled=${x.ethernetEnabled} wifiEnabled=${x.wifiEnabled} cable=${x.ethernetCableConnected} onlineStatus=${x.onlineStatus} ip=${x.ipAddress}`,
        resource: x.hostname,
      };
    },
    async issue([d]) {
      const x = await prisma.device.findUniqueOrThrow({ where: { id: d } });
      const off = [!x.ethernetEnabled && "Ethernet", !x.wifiEnabled && "Wi-Fi"].filter(Boolean);
      return off.length ? `Your computer's ${off.join(" and ")} adapter${off.length > 1 ? "s were" : " was"} disabled, so it had no network connection.` : "Your computer had no network connection although its adapters are enabled.";
    },
    fixing: async () => "Re-enabling your computer's network adapter.",
    async fix([d], actor) {
      const x = await prisma.device.findUniqueOrThrow({ where: { id: d } });
      if (x.ethernetEnabled && x.wifiEnabled) throw new NothingToChange("Both adapters are already enabled; the cause is elsewhere (cable, driver or hardware).");
      await setNetworkAdapter(d, { ...(x.ethernetEnabled ? {} : { ethernetEnabled: true }), ...(x.wifiEnabled ? {} : { wifiEnabled: true }) }, actor);
      return `Re-enabled the ${[!x.ethernetEnabled && "Ethernet", !x.wifiEnabled && "Wi-Fi"].filter(Boolean).join(" and ")} adapter on your computer.`;
    },
    verify: "Testing network connectivity",
  },
  dns_correct: {
    topic: "network",
    device: onDevice,
    async inspect([d]) {
      const x = await prisma.device.findUniqueOrThrow({ where: { id: d } });
      return { employee: `Reviewing the IP and DNS configuration on ${await yourPc(d)}.`, diagnostic: `DNS servers: ${x.dnsServers} (${org().shortName} uses ${CORPORATE_DNS})`, internal: `dnsServers=${x.dnsServers} ip=${x.ipAddress} static=${x.staticIp}`, resource: x.hostname };
    },
    issue: async () => "Your computer was using the wrong DNS servers, so it couldn't find company websites and services.",
    fixing: async () => "Updating your computer's DNS settings to the company servers.",
    async fix([d], actor) {
      await setDnsServers(d, CORPORATE_DNS, actor);
      return "Updated your computer's DNS settings to the company DNS servers.";
    },
    verify: "Testing name resolution and connectivity",
  },
  ip_dhcp: {
    topic: "network",
    device: onDevice,
    async inspect([d]) {
      const x = await prisma.device.findUniqueOrThrow({ where: { id: d } });
      return { employee: `Reviewing the IP configuration on ${await yourPc(d)}.`, diagnostic: `IP address: ${x.ipAddress ?? "none"} (${x.staticIp ? "set manually" : "automatic (DHCP)"})`, internal: `ip=${x.ipAddress} static=${x.staticIp}`, resource: x.hostname };
    },
    issue: async () => "Your computer had a manually set IP address that doesn't work on the company network.",
    fixing: async () => "Switching your computer back to automatic IP addressing (DHCP).",
    async fix([d], actor) {
      await setIpConfiguration(d, { mode: "dhcp" }, actor);
      return "Switched your computer back to automatic IP addressing (DHCP).";
    },
    verify: "Testing network connectivity",
  },
  proxy_disabled: {
    topic: "network",
    device: onDevice,
    inspect: async ([d]) => ({ employee: `Checking the internet proxy settings on ${await yourPc(d)}.`, diagnostic: null, internal: `HKLM ${REGISTRY_PROXY_PATH} ProxyEnable`, resource: await host(d) }),
    issue: async () => "Your computer was sending web traffic through a proxy server that isn't in use.",
    fixing: async () => "Turning off the incorrect proxy setting.",
    async fix([d], actor) {
      await setRegistryValue(d, REGISTRY_PROXY_PATH, "ProxyEnable", "REG_DWORD", "0", actor);
      return "Turned off the incorrect proxy setting on your computer.";
    },
    verify: "Testing web access",
  },
  account_unlocked: {
    topic: "account",
    device: noDevice,
    async authorize([e]) {
      const emp = await prisma.employee.findUnique({ where: { id: e } });
      if (!emp || emp.deletedAt) return "the account no longer exists";
      if (emp.employmentStatus !== "ACTIVE") return `the employee is ${emp.employmentStatus.toLowerCase().replace("_", " ")}`;
      if (!emp.adEnabled) return "the account is disabled — re-enabling an account needs a technician's review";
      return null;
    },
    async inspect([e]) {
      const emp = await prisma.employee.findUniqueOrThrow({ where: { id: e } });
      const since = new Date(Date.now() - 24 * 3600_000);
      const failures = await prisma.signInLog.count({ where: { employeeId: e, result: { not: "Success" }, timestamp: { gte: since } } });
      return {
        employee: "Checking the status of your account.",
        diagnostic: `Account ${emp.adLockedOut ? "locked" : "not locked"}; ${emp.adBadPasswordCount} recent incorrect password attempt(s); ${failures} failed sign-in(s) in the last 24 hours`,
        internal: `adEnabled=${emp.adEnabled} adLockedOut=${emp.adLockedOut} badPwd=${emp.adBadPasswordCount} failedSignIns24h=${failures}`,
        resource: "your account",
      };
    },
    issue: async () => "Your account was locked after too many incorrect password attempts.",
    fixing: async () => "Unlocking your account.",
    async fix([e], actor) {
      const emp = await prisma.employee.findUniqueOrThrow({ where: { id: e } });
      if (!emp.adLockedOut) throw new NothingToChange("The account isn't locked; the cause is elsewhere.");
      await unlockAdAccount(e, actor);
      return "Unlocked your account. Your password was not changed.";
    },
    verify: "Confirming you can sign in",
  },
  entra_synced: {
    topic: "account",
    device: noDevice,
    inspect: async () => ({ employee: "Checking that your account is in sync with Microsoft 365.", diagnostic: null, internal: "Entra sync state", resource: "your account" }),
    issue: async () => "Your account's latest changes hadn't reached Microsoft 365 yet.",
    fixing: async () => "Syncing your account to Microsoft Entra ID.",
    async fix([e], actor) {
      await manualEntraSync(e, actor);
      return "Synced your account to Microsoft Entra ID.";
    },
    verify: "Confirming the sync completed",
  },
  device_compliant: {
    topic: "device management",
    device: onDevice,
    async inspect([d]) {
      const x = await prisma.device.findUniqueOrThrow({ where: { id: d }, include: { services: { where: { serviceName: { in: ["WinDefend", "MpsSvc"] } } } } });
      return {
        employee: `Checking ${await yourPc(d)}'s security and compliance status in Intune.`,
        diagnostic: `Compliance: ${x.complianceStatus.toLowerCase().replace("_", " ")}; drive encryption: ${x.encryptionEnabled ? "on" : "off"}; ${x.services.map((s) => `${friendlyService(s.serviceName, s.displayName)}: ${s.status.toLowerCase()}`).join("; ")}`,
        internal: `compliance=${x.complianceStatus} encryption=${x.encryptionEnabled} ${x.services.map((s) => `${s.serviceName}=${s.status}`).join(" ")}`,
        resource: x.hostname,
      };
    },
    issue: async () => "Your computer didn't meet the company's security requirements, so it was marked non-compliant.",
    fixing: async () => "Turning the required security protections back on.",
    async fix([d], actor) {
      const x = await prisma.device.findUniqueOrThrow({ where: { id: d } });
      const done: string[] = [];
      if (!x.encryptionEnabled) {
        await enableBitlocker(d, actor);
        done.push("turned on drive encryption");
      }
      for (const name of ["WinDefend", "MpsSvc"]) {
        const s = await service(d, name);
        if (s && s.status !== "Running" && s.startType !== "Disabled") {
          await setServiceStatus(d, name, "Running", actor);
          done.push(`started the ${friendlyService(name, s.displayName)}`);
        }
      }
      await syncDevice(d, actor);
      done.push("re-checked compliance with Intune");
      return `${done.join(", ").replace(/^./, (c) => c.toUpperCase())}.`;
    },
    verify: "Confirming the computer is compliant",
  },
  checked_in_since: {
    topic: "device management",
    device: onDevice,
    async inspect([d]) {
      const x = await prisma.device.findUniqueOrThrow({ where: { id: d } });
      return { employee: `Checking when ${await yourPc(d)} last checked in with Intune.`, diagnostic: `Last check-in: ${x.lastCheckIn?.toISOString().replace("T", " ").slice(0, 16) ?? "never"} UTC`, internal: `lastCheckIn=${x.lastCheckIn?.toISOString()}`, resource: x.hostname };
    },
    issue: async () => "Your computer hadn't checked in with device management recently.",
    fixing: async () => "Syncing your computer with Intune.",
    async fix([d], actor) {
      await syncDevice(d, actor);
      return "Synced your computer with Intune.";
    },
    verify: "Confirming the check-in",
  },
  updates_not_paused: {
    topic: "Windows Update",
    device: onDevice,
    async inspect([d]) {
      const x = await prisma.device.findUniqueOrThrow({ where: { id: d } });
      return { employee: `Checking Windows Update settings on ${await yourPc(d)}.`, diagnostic: x.updatesPausedUntil ? `Updates paused until ${x.updatesPausedUntil.toISOString().slice(0, 10)}` : "Updates not paused", internal: `updatesPausedUntil=${x.updatesPausedUntil?.toISOString()}`, resource: x.hostname };
    },
    issue: async () => "Windows Update was paused on your computer.",
    fixing: async () => "Resuming Windows Update.",
    async fix([d], actor) {
      await setUpdatesPaused(d, null, actor);
      return "Resumed Windows Update on your computer.";
    },
    verify: "Confirming updates are no longer paused",
  },
  updates_installed: {
    topic: "Windows Update",
    device: onDevice,
    async inspect([d]) {
      const pending = await prisma.deviceUpdate.count({ where: { deviceId: d, status: { not: "Installed" } } }).catch(() => null);
      const wu = await service(d, "wuauserv");
      return { employee: `Checking Windows Update on ${await yourPc(d)}.`, diagnostic: `Windows Update service: ${wu?.status.toLowerCase() ?? "unknown"}${pending === null ? "" : `; ${pending} update(s) not installed`}`, internal: `wuauserv=${wu?.status}/${wu?.startType} pending=${pending}`, resource: await host(d) };
    },
    issue: async () => "Your computer was missing required Windows updates.",
    fixing: async () => "Installing the missing Windows updates (your computer will restart).",
    async fix([d], actor) {
      const wu = await service(d, "wuauserv");
      if (wu && wu.status !== "Running") await setServiceStatus(d, "wuauserv", "Running", actor);
      await checkForUpdates(d, actor);
      await installUpdates(d, "all", actor);
      await restartDevice(d, actor);
      return "Installed the missing Windows updates and restarted your computer to finish.";
    },
    verify: "Confirming the updates are installed",
  },
  driver_ok: {
    topic: "device driver",
    device: async ([id]) => (await prisma.deviceDriver.findUnique({ where: { id }, select: { deviceId: true } }))?.deviceId ?? null,
    async inspect([id]) {
      const x = await prisma.deviceDriver.findUniqueOrThrow({ where: { id }, include: { device: { select: { hostname: true } } } });
      return { employee: `Checking the ${x.friendlyName} in Device Manager on your computer (${x.device.hostname}).`, diagnostic: `Driver ${x.enabled ? "enabled" : "disabled"}; version ${x.version}${x.problemCode ? `; problem code ${x.problemCode}` : ""}`, internal: `enabled=${x.enabled} version=${x.version} previous=${x.previousVersion} problemCode=${x.problemCode} hardwareFailed=${x.hardwareFailed}`, resource: x.friendlyName };
    },
    async authorize([id]) {
      const x = await prisma.deviceDriver.findUnique({ where: { id } });
      return x?.hardwareFailed ? "the hardware itself has failed — it needs a repair, not a driver change" : null;
    },
    issue: async ([id]) => `The ${(await prisma.deviceDriver.findUniqueOrThrow({ where: { id } })).friendlyName} wasn't working because of a driver problem.`,
    fixing: async ([id]) => `Repairing the driver for the ${(await prisma.deviceDriver.findUniqueOrThrow({ where: { id } })).friendlyName}.`,
    async fix([id], actor) {
      const x = await prisma.deviceDriver.findUniqueOrThrow({ where: { id } });
      if (!x.enabled) {
        await setDriverEnabled(x.deviceId, x.id, true, actor);
        return `Re-enabled the ${x.friendlyName}.`;
      }
      if (x.version === "Not installed") {
        const pkg = (await listDriverPackages(x.deviceId, x.id)).find((p) => p.compatible && !p.known);
        if (!pkg) throw new NothingToChange("No compatible driver package is available.");
        await installDriverPackage(x.deviceId, x.id, pkg.id, actor);
        return `Installed the driver for the ${x.friendlyName}.`;
      }
      if (x.previousVersion) {
        await rollBackDriver(x.deviceId, x.id, actor);
        return `Rolled back the ${x.friendlyName} driver to the previous version.`;
      }
      if (catalogVersion(x.instanceId, x.version)?.problemCode) {
        await updateDriver(x.deviceId, x.id, actor);
        await restartDevice(x.deviceId, actor);
        return `Updated the ${x.friendlyName} driver and restarted your computer.`;
      }
      await uninstallDevice(x.deviceId, x.id, false, actor);
      await scanForHardwareChanges(x.deviceId, actor);
      return `Reinstalled the ${x.friendlyName}.`;
    },
    verify: "Confirming the device works in Device Manager",
  },
  issue_cleared: {
    topic: "application",
    device: onDevice,
    async inspect([d, kind]) {
      const k = ISSUE_KINDS[kind];
      return { employee: `Reviewing the application error logs on ${await yourPc(d)}.`, diagnostic: k ? `Found: ${k.symptom}` : null, internal: k ? `${k.source} ${k.eventId}: ${k.event}` : kind, resource: k?.source ?? null };
    },
    issue: async ([, kind]) => `${ISSUE_KINDS[kind]?.symptom ?? "An application problem"} on your computer.`,
    fixing: async ([, kind]) => `Running the repair: ${opFor(ISSUE_KINDS[kind]?.op ?? "")?.label ?? "application repair"}.`,
    async fix([d, kind], actor) {
      const op = ISSUE_KINDS[kind]?.op;
      if (!op) throw new NothingToChange(`Unknown issue kind ${kind}`);
      await runMaintenance(d, op, actor);
      return `Ran the repair: ${opFor(op)?.label ?? op}.`;
    },
    verify: "Checking the application works again",
  },
  mailbox_has_space: {
    topic: "Outlook",
    device: noDevice,
    inspect: async () => ({ employee: "Checking your mailbox storage.", diagnostic: null, internal: "mailbox quota", resource: "your mailbox" }),
    issue: async () => "Your mailbox was full, so new email couldn't arrive.",
    fixing: async () => "Turning on the online archive for your mailbox.",
    async fix([e], actor) {
      await enableMailboxArchive(e, actor);
      return "Turned on the online archive so older mail moves out of your inbox.";
    },
    verify: "Confirming the mailbox has space",
  },
  display_resolution: {
    topic: "display",
    device: onDevice,
    async inspect([d]) {
      const x = await prisma.device.findUniqueOrThrow({ where: { id: d } });
      return { employee: `Checking the display settings on ${await yourPc(d)}.`, diagnostic: `Resolution: ${x.displayResolution}`, internal: `displayResolution=${x.displayResolution}`, resource: x.hostname };
    },
    issue: async () => "Your screen resolution wasn't the recommended setting for your display.",
    fixing: async ([, r]) => `Setting the screen resolution to ${r.replaceAll("_", " ")}.`,
    async fix([d, r], actor) {
      await applyDeviceSetting(d, { action: "display", resolution: r.replaceAll("_", " ") }, actor);
      return `Set the screen resolution to ${r.replaceAll("_", " ")}.`;
    },
    verify: "Confirming the display setting",
  },
  night_light_off: {
    topic: "display",
    device: onDevice,
    async inspect([d]) {
      const x = await prisma.device.findUniqueOrThrow({ where: { id: d } });
      return { employee: `Checking the display colour settings on ${await yourPc(d)}.`, diagnostic: `Night light: ${x.nightLightEnabled ? "on" : "off"}`, internal: `nightLight=${x.nightLightEnabled}`, resource: x.hostname };
    },
    issue: async () => "Night light was turned on, which makes the screen look yellow.",
    fixing: async () => "Turning off night light.",
    async fix([d], actor) {
      await applyDeviceSetting(d, { action: "display", nightLight: false }, actor);
      return "Turned off night light.";
    },
    verify: "Confirming the display setting",
  },
  bluetooth_on: {
    topic: "Bluetooth",
    device: onDevice,
    async inspect([d]) {
      const x = await prisma.device.findUniqueOrThrow({ where: { id: d } });
      return { employee: `Checking Bluetooth on ${await yourPc(d)}.`, diagnostic: `Bluetooth: ${x.bluetoothEnabled ? "on" : "off"}`, internal: `bluetooth=${x.bluetoothEnabled}`, resource: x.hostname };
    },
    issue: async () => "Bluetooth was turned off, so your wireless devices couldn't connect.",
    fixing: async () => "Turning Bluetooth back on.",
    async fix([d], actor) {
      await applyDeviceSetting(d, { action: "bluetooth", enabled: true }, actor);
      return "Turned Bluetooth back on.";
    },
    verify: "Confirming Bluetooth is on",
  },
  system_files_healthy: {
    topic: "Windows",
    device: onDevice,
    async inspect([d]) {
      const x = await prisma.device.findUniqueOrThrow({ where: { id: d } });
      return { employee: `Checking Windows system files on ${await yourPc(d)}.`, diagnostic: null, internal: `systemFilesCorrupt=${x.systemFilesCorrupt} componentStoreCorrupt=${x.componentStoreCorrupt}`, resource: x.hostname };
    },
    issue: async () => "Some Windows system files on your computer were damaged.",
    fixing: async () => "Repairing Windows system files (DISM, then System File Checker).",
    async fix([d], actor) {
      const ctx = { actor, currentHostname: await host(d) };
      await runCommand("DISM /Online /Cleanup-Image /RestoreHealth", ctx);
      await runCommand("sfc /scannow", ctx);
      return "Repaired the Windows system files.";
    },
    verify: "Confirming system files are healthy",
  },
};

/**
 * How a drive letter would be repaired, decided read-only (authorize and fix both use it).
 * A letter Group Policy is meant to provide is fixed by refreshing policy, never by a hand
 * mapping that would hide a broken policy from everyone else; if policy itself is wrong,
 * or the share doesn't open for this user at all, it is a technician's job.
 */
async function drivePlan(e: string, l: string, shareId: string): Promise<{ kind: "reconnect" | "gpupdate" | "map" } | { kind: "blocked"; reason: string }> {
  const device = await primaryDeviceFor(e);
  const share = await shareRow(shareId);
  const letter = `${l}:`;
  const reach = await probePath(share.uncPath, e, device?.id ?? null);
  if (!reach.ok) return { kind: "blocked", reason: `${share.uncPath} itself doesn't open for this user (${reach.error}); remapping the drive won't help` };
  const drive = (await drivesFor(e, device?.id ?? null)).find((d) => d.letter === letter);
  if (drive?.status === "DISCONNECTED" && drive.shareId === share.id && !drive.credentialUser) return { kind: "reconnect" };
  const samePath = (p: string) => p.toLowerCase() === share.uncPath.toLowerCase();
  const policy = await policyDriveMapsFor(e);
  const items = (await prisma.groupPolicyObject.findMany({ select: { settingsJson: true } })).flatMap((g) => {
    try {
      return (JSON.parse(g.settingsJson || "{}") as { drives?: { letter: string; path: string }[] }).drives ?? [];
    } catch {
      return [];
    }
  });
  const policyJob = drive?.source === "GPO" || items.some((i) => samePath(i.path) && i.letter.replace(/:?$/, ":").toUpperCase() === letter) || policy.some((p) => p.letter === letter || (!drive && samePath(p.path)));
  if (!policyJob) return { kind: "map" };
  const fromPolicy = policy.find((p) => p.letter === letter);
  if (fromPolicy && samePath(fromPolicy.path) && !(drive?.source === "USER")) return { kind: "gpupdate" };
  return { kind: "blocked", reason: `Group Policy is meant to provide ${letter} for ${share.uncPath} but doesn't give this user a working one${fromPolicy ? ` (it maps ${fromPolicy.path})` : ""}; the policy needs a technician` };
}

export function playbookFor(kind: string): Playbook | undefined {
  return PLAYBOOKS[kind];
}
export const AUTOMATED_CHECK_KINDS = Object.keys(PLAYBOOKS);

/** Order of repair: a disabled service has to be re-enabled before it can be started. */
export const FIX_ORDER = (kind: string) => (kind === "service_not_disabled" ? 0 : 1);

export function topicOf(kind: string, args: string[]) {
  const t = PLAYBOOKS[kind]?.topic;
  return typeof t === "function" ? t(args) : (t ?? kind);
}
