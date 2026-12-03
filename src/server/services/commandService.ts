import { runSfc, runDism } from "@/server/services/systemIntegrityService";
import { listDrivers, setDriverEnabled, scanForHardwareChanges, uninstallDevice } from "@/server/services/driverService";
import { readKey, setRegistryValue, deleteRegistryValue } from "@/server/services/registryService";
import { listProcesses, endProcess, explorerView } from "@/server/services/workstationService";
import { maintenanceForCommand, runMaintenance } from "@/server/services/deviceIssueService";
import { outageState, portListening } from "@/server/services/infrastructureService";
import { accountStatus, setAccountExpiration } from "@/server/services/accountPolicyService";
import { checkForUpdates, installUpdates, getUpdateState } from "@/server/services/windowsUpdateService";
import { prisma } from "@/lib/prisma";
import { runShareCommand } from "@/server/services/shareCommands";
import type { Operator } from "@prisma/client";
import {
  unlockAdAccount,
  setAdEnabled,
  resetAdPassword,
} from "@/server/services/employeeService";
import {
  setServiceStatus,
  setNetworkAdapter,
  restartDevice,
  enableBitlocker,
  setServiceStartType,
} from "@/server/services/deviceService";
import { addGroupMember, addNestedGroup, removeGroupMember, removeNestedGroup } from "@/server/services/groupService";
import { listLocalUsers, findLocalUser, setLocalUserEnabled, setLocalAdmin } from "@/server/services/localUserService";
import { listFirewallRules, findFirewallRule, setFirewallRuleEnabled, createFirewallRule } from "@/server/services/firewallService";
import { ADMIN_WORKSTATION_ROLE, fqdn, org, srv } from "@/lib/org";

const CORPORATE_DNS = ["10.10.1.10", "10.10.1.11"];
/** The fictional admin workstation (not a seeded Device row), named with the current prefix. */
const cmdHostname = () => srv(ADMIN_WORKSTATION_ROLE);

/** A name inside the organization's AD or mail domain (current or former), e.g. a server FQDN. */
function isOrgDomainName(target: string) {
  const o = org();
  const domains = [o.adDomain, o.emailDomain, ...o.former.flatMap((f) => [f.adDomain, f.emailDomain])].map((d) => d.toLowerCase());
  const t = target.toLowerCase();
  return domains.some((d) => t === d || t.endsWith(`.${d}`));
}

export interface TerminalContext {
  actor: Operator;
  currentHostname: string | null; // the device this session is "connected to", if any
}

export interface CommandOutcome {
  output: string;
  currentHostname?: string | null; // set when Connect-Computer/Disconnect-Computer changes the session target
}

/** Tokenizes a command line respecting "quoted strings" and PowerShell -Flag Value pairs. */
function tokenize(input: string): string[] {
  const tokens: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(input)) !== null) {
    tokens.push(m[1] ?? m[2] ?? m[3]);
  }
  return tokens;
}

/** Parses PowerShell-style `-FlagName value` pairs (and bare `/switches`) into a map. */
function parseFlags(tokens: string[]): Map<string, string> {
  const flags = new Map<string, string>();
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.startsWith("-") || /^\/[A-Za-z][A-Za-z-]*$/.test(t)) {
      const name = t.slice(1).toLowerCase();
      const next = tokens[i + 1];
      if (next && !next.startsWith("-") && !/^\/[A-Za-z][A-Za-z-]*$/.test(next)) {
        flags.set(name, next);
        i++;
      } else {
        flags.set(name, "true");
      }
    }
  }
  return flags;
}

async function resolveEmployee(identity: string | undefined) {
  if (!identity) return null;
  return prisma.employee.findFirst({ where: { username: identity.replace(/^.*\\/, "") } });
}

async function resolveDeviceByHostname(hostname: string | null) {
  if (!hostname) return null;
  return prisma.device.findUnique({ where: { hostname } });
}

function err(message: string): CommandOutcome {
  return { output: message };
}

export async function runCommand(input: string, context: TerminalContext): Promise<CommandOutcome> {
  const trimmed = input.trim();
  if (!trimmed) return { output: "" };

  const tokens = tokenize(trimmed);
  const first = tokens[0];
  const firstLower = first.toLowerCase();

  // ── Session targeting (not a real PowerShell cmdlet — a convenience for this
  // simulator so device-scoped commands know which machine they're running against,
  // mirroring what `Enter-PSSession -ComputerName` would do in real life) ──
  if (firstLower === "connect-computer") {
    const hostname = tokens[1];
    if (!hostname) return err("Usage: Connect-Computer <hostname>");
    const device = await resolveDeviceByHostname(hostname);
    if (!device) return err(`Connect-Computer : Cannot find a managed computer named '${hostname}'.`);
    return { output: `Connected to ${device.hostname}.`, currentHostname: device.hostname };
  }
  if (firstLower === "disconnect-computer") {
    return { output: `Disconnected. Session is now local to ${cmdHostname()}.`, currentHostname: null };
  }

  // Windows maintenance commands that have a real spelling (w32tm /resync, cleanmgr, ...).
  const maintenance = maintenanceForCommand(trimmed);
  if (maintenance) {
    if (!context.currentHostname) return err(`${first} : Connect to a computer first: Connect-Computer <hostname>`);
    const target = await resolveDeviceByHostname(context.currentHostname);
    if (!target) return err(`${first} : Cannot find ${context.currentHostname}.`);
    try {
      return { output: (await runMaintenance(target.id, maintenance.id, context.actor)).message };
    } catch (e) {
      return err(e instanceof Error ? e.message : String(e));
    }
  }
  if (firstLower === "get-infraservice" || firstLower === "get-infraevent" || firstLower === "get-infracertificate") {
    const name = tokens[1];
    if (!name) return err(`Usage: ${first} <server>`);
    const r = await prisma.networkResource.findUnique({ where: { name }, include: { services: { orderBy: { name: "asc" } }, certificates: true, events: { orderBy: { timestamp: "desc" }, take: 15 } } });
    if (!r) return err(`${first} : Cannot find a server named '${name}'.`);
    if (firstLower === "get-infraservice") return { output: `${r.name} (${r.status})\n` + (r.services.map((s) => `${s.status.padEnd(9)}${s.name.padEnd(22)}${s.displayName}`).join("\n") || "No monitored services.") };
    if (firstLower === "get-infracertificate") return { output: `${r.name}\n` + (r.certificates.map((c) => `${c.subject}  NotAfter: ${c.expiresAt.toISOString()}${c.expiresAt < new Date() ? "  (EXPIRED)" : ""}`).join("\n") || "No certificates tracked.") };
    return { output: `${r.name} event log\n` + (r.events.map((e) => `${e.timestamp.toISOString()}  ${e.level.padEnd(12)}${e.source}  ${e.eventId}  ${e.message}`).join("\n") || "No events.") };
  }
  if (firstLower === "devmgmt.msc") return { output: "Device Manager is a graphical tool. In a Remote Desktop session it's on the Start menu, or use Get-PnpDevice here." };

  const flags = parseFlags(tokens.slice(1));
  const computerName = flags.get("computername") ?? context.currentHostname;

  async function requireDevice() {
    if (!computerName) {
      return { device: null, error: err("This command requires a target computer. Use: Connect-Computer <hostname>  (or pass -ComputerName <hostname>)") };
    }
    const device = await resolveDeviceByHostname(computerName);
    if (!device) {
      return { device: null, error: err(`Cannot find a managed computer named '${computerName}'.`) };
    }
    return { device, error: null };
  }

  // Shared drives, SMB, Group Policy drive maps, DNS records (shareCommands.ts).
  {
    const target = computerName ? await resolveDeviceByHostname(computerName) : null;
    const shared = await runShareCommand(firstLower, tokens, flags, { actor: context.actor, device: target, deviceError: computerName && !target ? `Cannot find a managed computer named '${computerName}'.` : null });
    if (shared) return shared;
  }

  switch (firstLower) {
    case "whoami":
      return { output: `corp\\${context.actor.username}` };

    case "hostname":
      return { output: computerName ?? cmdHostname() };

    case "net": {
      const sub = (tokens[1] ?? "").toLowerCase();
      if (sub === "user") {
        const username = tokens[2];
        const employee = await resolveEmployee(username);
        if (!employee) return err(username ? `The user name could not be found.` : "Usage: net user <username>");
        const status = await accountStatus(employee);
        return {
          output: [
            `User name                    ${employee.username}`,
            `Full Name                    ${employee.displayName}`,
            `Account active                ${employee.adEnabled ? "Yes" : "No"}`,
            `Account locked                ${employee.adLockedOut ? "Yes" : "No"}`,
            `Account expires               ${employee.adAccountExpires ? `${employee.adAccountExpires.toLocaleString()}${status.accountExpired ? " (expired)" : ""}` : "Never"}`,
            `Password last set             ${employee.adPasswordLastSet.toLocaleString()}`,
            `Password expires              ${status.passwordExpires ? `${new Date(status.passwordExpires).toLocaleString()}${status.passwordExpired ? " (expired)" : ""}` : "Never"}`,
            `Can sign in                   ${status.canSignIn ? "Yes" : `No — ${status.reasons.join("; ")}`}`,
          ].join("\n"),
        };
      }
      if (sub === "localgroup") {
        const groupName = (tokens[2] ?? "").toLowerCase();
        if (groupName !== "administrators") {
          return err("Local group management in this simulator only models the built-in Administrators group. Use Get-ADGroup / Get-ADGroupMember for AD security groups.");
        }
        const { device, error } = await requireDevice();
        if (error) return error;
        const member = tokens[3];
        const op = (tokens[4] ?? "").toLowerCase();
        if (!member) {
          const admins = (await listLocalUsers(device!.id)).filter((u) => u.isLocalAdmin);
          if (admins.length === 0) return { output: "(no members)" };
          return { output: ["Alias                Administrators", "Members", "-------------------------------------------", ...admins.map((u) => u.username)].join("\n") };
        }
        const user = await findLocalUser(device!.id, member);
        if (!user) return err(`net localgroup : The user name could not be found: ${member}`);
        if (op !== "/add" && op !== "/delete") {
          return err("Usage: net localgroup administrators [<username> /add | /delete]");
        }
        try {
          await setLocalAdmin(device!.id, member, op === "/add", context.actor);
          return { output: "The command completed successfully." };
        } catch (e) {
          return err(e instanceof Error ? e.message : "Operation failed.");
        }
      }
      return err(`The syntax of this command is incorrect. Supported: net user <username>, net localgroup, net use`);
    }

    case "ipconfig": {
      const flag = (tokens[1] ?? "/all").toLowerCase();
      const { device, error } = await requireDevice();
      if (error) return error;
      if (flag === "/flushdns") return { output: "Successfully flushed the DNS Resolver Cache." };
      if (flag === "/release") return { output: `Ethernet adapter: IPv4 address released. ${device!.hostname} no longer has an IP configuration.` };
      if (flag === "/renew") {
        await prisma.device.update({ where: { id: device!.id }, data: { ipAddress: device!.ipAddress ?? "10.20.1.50" } });
        return { output: `Ethernet adapter: IPv4 address renewed — ${device!.ipAddress ?? "10.20.1.50"}` };
      }
      return {
        output: [
          `Windows IP Configuration`,
          ``,
          `Ethernet adapter Ethernet:`,
          `   Connection-specific DNS Suffix  . : ${org().adDomain}`,
          `   DHCP Enabled. . . . . . . . . . . : ${device!.staticIp ? "No" : "Yes"}`,
          `   IPv4 Address. . . . . . . . . . . : ${device!.ipAddress ?? "(none)"}`,
          `   Subnet Mask . . . . . . . . . . . : 255.255.255.0`,
          `   Default Gateway . . . . . . . . . : 10.10.0.1`,
          `   DNS Servers . . . . . . . . . . . : ${device!.dnsServers.replaceAll(",", ", ")}`,
          `   Physical Address. . . . . . . . . : ${device!.macAddress ?? "(unknown)"}`,
          `   Media State . . . . . . . . . . . : ${device!.ethernetEnabled || device!.wifiEnabled ? "Connected" : "Media disconnected"}`,
        ].join("\n"),
      };
    }

    case "ping":
    case "tracert":
    case "test-netconnection":
    case "test-connection": {
      const target = flags.get("computername") && firstLower.startsWith("test") ? flags.get("computername") : tokens[1] ?? flags.get("computername");
      if (!target) return err(`Usage: ${first} <hostname-or-ip>`);
      const resource = await prisma.networkResource.findFirst({ where: { OR: [{ name: target }, { ipAddress: target }] } });
      const targetDevice = await resolveDeviceByHostname(target);
      const port = flags.get("port");

      if (!resource && !targetDevice && !/^\d+\.\d+\.\d+\.\d+$/.test(target)) {
        return err(`${first} : Ping request could not find host ${target}. Please check the name and try again.`);
      }

      let reachable = true;
      let reason = "";
      if (targetDevice) {
        reachable = targetDevice.onlineStatus === "ONLINE";
        reason = reachable ? "" : `${targetDevice.hostname} is offline (no network adapter enabled).`;
      } else if (resource) {
        // A degraded server still answers ping; only its failed service stops listening.
        reachable = resource.status !== "Offline";
        reason = reachable ? "" : `${resource.name} is reporting status: ${resource.status}.`;
        if (reachable && port) {
          const listening = await portListening(resource.name, Number(port));
          if (listening === false) {
            return { output: `ComputerName     : ${target}\nRemoteAddress    : ${resource.ipAddress}\nRemotePort       : ${port}\nTcpTestSucceeded : False\nPingSucceeded    : True` };
          }
        }
      }

      if (firstLower === "ping") {
        if (!reachable) return { output: `Pinging ${target}...\nRequest timed out.\n${reason}` };
        return { output: `Pinging ${target} [${resource?.ipAddress ?? targetDevice?.ipAddress ?? target}] with 32 bytes of data:\nReply from ${resource?.ipAddress ?? targetDevice?.ipAddress ?? target}: bytes=32 time<1ms TTL=128\n\nPing statistics: Sent = 4, Received = 4, Lost = 0 (0% loss)` };
      }
      if (firstLower === "tracert") {
        if (!reachable) return { output: `Tracing route to ${target}...\n  1    *        *        *     Request timed out.\n${reason}` };
        return { output: `Tracing route to ${target} over a maximum of 30 hops:\n\n  1     1 ms     1 ms     1 ms  HQ-EDGE-RTR01 [10.10.0.1]\n  2     2 ms     1 ms     2 ms  ${resource?.name ?? target} [${resource?.ipAddress ?? targetDevice?.ipAddress}]\n\nTrace complete.` };
      }
      // Test-NetConnection / Test-Connection
      return {
        output: reachable
          ? `ComputerName     : ${target}\nRemoteAddress    : ${resource?.ipAddress ?? targetDevice?.ipAddress ?? target}\n${port ? `RemotePort       : ${port}\nTcpTestSucceeded : True` : "PingSucceeded    : True"}`
          : `ComputerName     : ${target}\n${port ? "TcpTestSucceeded : False" : "PingSucceeded    : False"}\nReason           : ${reason}`,
      };
    }

    case "nslookup": {
      const target = tokens[1];
      if (!target) return err("Usage: nslookup <hostname>");
      const { device } = await requireDevice();
      const resource = await prisma.networkResource.findFirst({ where: { name: target } });
      const targetDevice = await resolveDeviceByHostname(target);
      const isInternal = !!resource || !!targetDevice || isOrgDomainName(target) || !target.includes(".");

      if (isInternal && device) {
        const dnsServers = device.dnsServers.split(",").map((s) => s.trim());
        const usingCorporateDns = CORPORATE_DNS.every((d) => dnsServers.includes(d));
        if (!usingCorporateDns) {
          return { output: `Server:  UnKnown\nAddress:  ${dnsServers[0]}\n\n*** UnKnown can't find ${target}: Non-existent domain` };
        }
      }
      if (isInternal && (await outageState()).dnsDown) {
        return { output: `DNS request timed out.\n    timeout was 2 seconds.\nServer:  UnKnown\nAddress:  10.10.1.10\n\n*** Request to UnKnown timed-out` };
      }
      const ip = resource ? (resource.dnsRecordIp ?? resource.ipAddress) : targetDevice?.ipAddress;
      if (!ip) return { output: `Server:  ${fqdn(srv("DNS01"))}\nAddress:  10.10.1.10\n\n*** ${fqdn(srv("DNS01"))} can't find ${target}: Non-existent domain` };
      return { output: `Server:  ${fqdn(srv("DNS01"))}\nAddress:  10.10.1.10\n\nName:    ${target}\nAddress:  ${ip}` };
    }

    case "systeminfo":
    case "get-computerinfo": {
      const { device, error } = await requireDevice();
      if (error) return error;
      return {
        output: [
          `Host Name:                 ${device!.hostname}`,
          `OS Name:                   ${device!.operatingSystem}`,
          `OS Version:                ${device!.osVersion}`,
          `System Manufacturer:       (see Asset record)`,
          `Processor(s):              ${device!.cpu}`,
          `Total Physical Memory:     ${device!.ramGB} GB`,
          `Domain:                    ${device!.domainJoined ? org().adDomain : "WORKGROUP"}`,
        ].join("\n"),
      };
    }

    case "netstat": {
      const { device, error } = await requireDevice();
      if (error) return error;
      if (device!.onlineStatus !== "ONLINE") return { output: "Active Connections\n\n  (no network adapter is enabled)" };
      const ip = device!.ipAddress ?? "0.0.0.0";
      const procs = await listProcesses(device!.id);
      const pidOf = (service: string) => procs.find((p) => p.service === service)?.pid ?? 4;
      const rules = await prisma.firewallRule.findMany({ where: { deviceId: device!.id, enabled: true, direction: "Inbound", action: "Allow" } });
      const listening = [...new Set(["135", "445", ...rules.map((r) => r.localPort).filter((p): p is string => !!p && /^\d+$/.test(p))])];
      const view = await explorerView(device!.id);
      const lines = [
        ...listening.map((port) => `  TCP    0.0.0.0:${port.padEnd(17)} 0.0.0.0:0              LISTENING       ${port === "135" || port === "445" ? 4 : pidOf("MpsSvc")}`),
        ...device!.dnsServers.split(",").map((dns, i) => `  UDP    ${`${ip}:${52000 + i}`.padEnd(22)} ${`${dns.trim()}:53`.padEnd(22)} *:*             ${pidOf("Dnscache")}`),
        ...view.drives.filter((d) => d.share && d.share.access !== "NONE").map((d, i) => `  TCP    ${`${ip}:${49700 + i}`.padEnd(22)} ${"10.10.1.20:445".padEnd(22)} ESTABLISHED     4`),
      ];
      return { output: ["Active Connections", "", "  Proto  Local Address          Foreign Address        State           PID", ...lines].join("\n") };
    }

    case "tasklist":
    case "get-process": {
      const { device, error } = await requireDevice();
      if (error) return error;
      const procs = await listProcesses(device!.id);
      if (!procs.length) return err(`${device!.hostname} is offline.`);
      const nameFilter = firstLower === "get-process" ? (flags.get("name") ?? tokens[1])?.toLowerCase().replace(/\.exe$/, "") : undefined;
      const rows = nameFilter ? procs.filter((p) => p.name.toLowerCase().replace(/\.exe$/, "") === nameFilter) : procs;
      if (nameFilter && !rows.length) return err(`Get-Process : Cannot find a process with the name "${nameFilter}".`);
      return {
        output:
          firstLower === "tasklist"
            ? ["Image Name                     PID   Mem Usage", "========================= ======== ============", ...rows.map((p) => `${p.name.padEnd(25)} ${String(p.pid).padStart(8)} ${`${(p.memoryMB * 1024).toLocaleString()} K`.padStart(12)}`)].join("\n")
            : ["   Id  WS(MB)  ProcessName          Description", "  ---  ------  -----------          -----------", ...rows.map((p) => `${String(p.pid).padStart(5)}  ${String(p.memoryMB).padStart(6)}  ${p.name.replace(/\.exe$/i, "").padEnd(20)} ${p.description}`)].join("\n"),
      };
    }

    case "stop-process":
    case "taskkill": {
      const { device, error } = await requireDevice();
      if (error) return error;
      const pidRaw = flags.get("pid") ?? flags.get("id");
      const name = flags.get("im") ?? flags.get("name") ?? (firstLower === "stop-process" && !pidRaw ? tokens[1] : undefined);
      if (!pidRaw && !name) return err(firstLower === "taskkill" ? "Usage: taskkill /PID <pid> /F  or  taskkill /IM <image> /F" : "Usage: Stop-Process -Id <pid>  or  Stop-Process -Name <name>");
      try {
        const n = name && !/\.exe$/i.test(name) && name !== "System" ? `${name}.exe` : name;
        return { output: await endProcess(device!.id, pidRaw ? { pid: Number(pidRaw) } : { name: n }, context.actor) };
      } catch (e) {
        return err(`${firstLower === "taskkill" ? "ERROR" : "Stop-Process"}: ${e instanceof Error ? e.message : "failed"}`);
      }
    }

    case "sfc": {
      const { device, error } = await requireDevice();
      if (error) return error;
      if (flags.has("scannow")) return { output: await runSfc(device!.id, "scannow", context.actor) };
      if (flags.has("verifyonly")) return { output: await runSfc(device!.id, "verifyonly", context.actor) };
      return err("Usage: sfc /scannow   (scan and repair)   or   sfc /verifyonly   (scan only)");
    }

    case "dism": {
      const { device, error } = await requireDevice();
      if (error) return error;
      const op = (["restorehealth", "scanhealth", "checkhealth"] as const).find((o) => flags.has(o));
      if (!flags.has("online") || !flags.has("cleanup-image") || !op) return err("Usage: DISM /Online /Cleanup-Image /CheckHealth | /ScanHealth | /RestoreHealth");
      return { output: await runDism(device!.id, op, context.actor) };
    }

    case "set-service": {
      const { device, error } = await requireDevice();
      if (error) return error;
      const name = flags.get("name") ?? tokens[1];
      const raw = (flags.get("startuptype") ?? "").toLowerCase();
      const startType = ({ automatic: "Automatic", manual: "Manual", disabled: "Disabled" } as const)[raw as "automatic"];
      if (!name || !startType) return err("Usage: Set-Service -Name <serviceName> -StartupType Automatic|Manual|Disabled");
      try {
        const svc = await setServiceStartType(device!.id, name, startType, context.actor);
        return { output: `${svc.displayName} startup type set to ${svc.startType}.` };
      } catch {
        return err(`Set-Service : Service '${name}' was not found on computer '${device!.hostname}'.`);
      }
    }

    case "get-pnpdevice": {
      const { device, error } = await requireDevice();
      if (error) return error;
      const cls = flags.get("class")?.toLowerCase();
      const status = flags.get("status")?.toLowerCase();
      const fname = flags.get("friendlyname");
      const re = fname ? new RegExp(`^${fname.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`, "i") : null;
      const rows = (await listDrivers(device!.id)).filter((d) => (!cls || d.deviceClass.toLowerCase() === cls) && (!status || (status === "error" ? d.problemCode !== 0 && d.problemCode !== 22 : status === "ok" ? d.problemCode === 0 : true)) && (!re || re.test(d.friendlyName)));
      if (!rows.length) return err("Get-PnpDevice : No matching Win32_PnPEntity objects found.");
      return {
        output: ["Status     Class          FriendlyName                                      InstanceId", "------     -----          ------------                                      ----------", ...rows.map((d) => `${(d.problemCode === 0 ? "OK" : d.problemCode === 22 ? "Error" : "Error").padEnd(10)} ${d.deviceClass.padEnd(14)} ${d.friendlyName.padEnd(49)} ${d.instanceId}${d.problemCode ? `   [Code ${d.problemCode}]` : ""}`)].join("\n"),
      };
    }

    case "enable-pnpdevice":
    case "disable-pnpdevice": {
      const { device, error } = await requireDevice();
      if (error) return error;
      const instanceId = flags.get("instanceid");
      if (!instanceId) return err(`Usage: ${first} -InstanceId "<instance id from Get-PnpDevice>" -Confirm:$false`);
      try {
        return { output: await setDriverEnabled(device!.id, instanceId, firstLower === "enable-pnpdevice", context.actor) };
      } catch (e) {
        return err(`${first} : ${e instanceof Error ? e.message : "failed"}`);
      }
    }

    case "pnputil": {
      const { device, error } = await requireDevice();
      if (error) return error;
      if (flags.has("scan-devices")) return { output: `Scanning for device hardware changes.\n${await scanForHardwareChanges(device!.id, context.actor)}` };
      if (flags.has("remove-device")) {
        const id = flags.get("remove-device");
        if (!id || id === "true") return err('Usage: pnputil /remove-device "<instance id>"');
        try {
          return { output: await uninstallDevice(device!.id, id, false, context.actor) };
        } catch (e) {
          return err(`Failed to remove device: ${e instanceof Error ? e.message : "failed"}`);
        }
      }
      if (flags.has("enum-devices")) {
        const rows = (await listDrivers(device!.id)).filter((d) => !flags.has("problem") || d.problemCode !== 0);
        if (!rows.length) return { output: "Microsoft PnP Utility\n\nNo devices were found on the system." };
        return { output: ["Microsoft PnP Utility", "", ...rows.flatMap((d) => [`Instance ID:                ${d.instanceId}`, `Device Description:         ${d.friendlyName}`, `Class Name:                 ${d.deviceClass}`, `Status:                     ${d.problemCode === 0 ? "Started" : d.problemCode === 22 ? "Disabled" : "Problem"}`, ...(d.problemCode && d.problemCode !== 22 ? [`Problem Code:               ${d.problemCode}`] : []), `Driver Version:             ${d.version}`, ""])].join("\n") };
      }
      return err('Usage: pnputil /enum-devices [/problem] | /scan-devices | /remove-device "<instance id>"');
    }

    case "reg": {
      const { device, error } = await requireDevice();
      if (error) return error;
      const sub = tokens[1]?.toLowerCase();
      const key = tokens[2];
      if (!["query", "add", "delete"].includes(sub ?? "") || !key) return err('Usage: reg query <key> [/v <name>] | reg add <key> /v <name> /t <type> /d <data> /f | reg delete <key> /v <name> /f   (quote keys with spaces)');
      try {
        if (sub === "query") {
          const k = await readKey(device!.id, key);
          const name = flags.get("v");
          const vals = name ? k.values.filter((v) => v.name.toLowerCase() === name.toLowerCase()) : k.values;
          if (name && !vals.length) return err("ERROR: The system was unable to find the specified registry key or value.");
          const fullKey = k.path.replace(/^HKLM/, "HKEY_LOCAL_MACHINE");
          return { output: ["", fullKey, ...vals.map((v) => `    ${v.name.padEnd(28)} ${v.type.padEnd(14)} ${v.type === "REG_DWORD" ? `0x${Number(v.data).toString(16)}` : v.data}`), ...(name ? [] : ["", ...k.subkeys.map((s) => `${fullKey}\\${s}`)])].join("\n") };
        }
        const name = flags.get("v");
        if (!name || name === "true") return err(`ERROR: /v <value name> is required.`);
        if (sub === "delete") {
          await deleteRegistryValue(device!.id, key, name, context.actor);
          return { output: "The operation completed successfully." };
        }
        await setRegistryValue(device!.id, key, name, (flags.get("t") ?? "REG_SZ").toUpperCase(), flags.get("d") ?? "", context.actor);
        return { output: "The operation completed successfully." };
      } catch (e) {
        return err(e instanceof Error ? e.message : "The registry operation failed.");
      }
    }

    case "get-itemproperty":
    case "set-itemproperty":
    case "new-itemproperty":
    case "remove-itemproperty": {
      const { device, error } = await requireDevice();
      if (error) return error;
      const path = flags.get("path") ?? tokens[1];
      const name = flags.get("name");
      if (!path) return err(`Usage: ${first} -Path "HKLM:\\SOFTWARE\\..." -Name <name>${firstLower.startsWith("get") || firstLower.startsWith("remove") ? "" : " -Value <data>"}`);
      try {
        if (firstLower === "get-itemproperty") {
          const k = await readKey(device!.id, path);
          const vals = name ? k.values.filter((v) => v.name.toLowerCase() === name.toLowerCase()) : k.values;
          if (name && !vals.length) return err(`Get-ItemProperty : Property ${name} does not exist at path ${k.path.replace(/^HKLM/, "HKEY_LOCAL_MACHINE")}.`);
          const w = Math.max(12, ...vals.map((v) => v.name.length));
          return { output: [...vals.map((v) => `${v.name.padEnd(w)} : ${v.data}`), `${"PSPath".padEnd(w)} : Microsoft.PowerShell.Core\\Registry::${k.path.replace(/^HKLM/, "HKEY_LOCAL_MACHINE")}`].join("\n") };
        }
        if (!name) return err(`${first} : -Name is required.`);
        if (firstLower === "remove-itemproperty") {
          await deleteRegistryValue(device!.id, path, name, context.actor);
          return { output: "" };
        }
        const value = flags.get("value");
        if (value === undefined) return err(`${first} : -Value is required.`);
        const psType = (flags.get("type") ?? flags.get("propertytype") ?? "").toLowerCase();
        const mapped = ({ string: "REG_SZ", expandstring: "REG_EXPAND_SZ", multistring: "REG_MULTI_SZ", dword: "REG_DWORD", qword: "REG_QWORD" } as Record<string, string>)[psType];
        let type = mapped;
        if (!type) {
          const existing = (await readKey(device!.id, path).catch(() => null))?.values.find((v) => v.name.toLowerCase() === name.toLowerCase());
          type = existing?.type ?? "REG_SZ";
        }
        await setRegistryValue(device!.id, path, name, type, value, context.actor);
        return { output: "" };
      } catch (e) {
        return err(`${first} : ${e instanceof Error ? e.message : "failed"}`);
      }
    }

    case "get-service":
    case "start-service":
    case "stop-service":
    case "restart-service": {
      const { device, error } = await requireDevice();
      if (error) return error;
      const name = flags.get("name") ?? tokens[1];
      if (firstLower === "get-service") {
        const services = name
          ? await prisma.deviceService.findMany({ where: { deviceId: device!.id, serviceName: { contains: name } } })
          : await prisma.deviceService.findMany({ where: { deviceId: device!.id } });
        if (services.length === 0) return err(`Cannot find any service with service name '${name}'.`);
        return {
          output: ["Status   Name               StartType   DisplayName", "------   ----               ---------   -----------", ...services.map((s) => `${s.status === "Running" ? "Running " : "Stopped "} ${s.serviceName.padEnd(18)} ${s.startType.padEnd(11)} ${s.displayName}`)].join("\n"),
        };
      }
      if (!name) return err(`Usage: ${first} -Name <serviceName>`);
      const newStatus = firstLower === "stop-service" ? "Stopped" : "Running";
      try {
        const service = await setServiceStatus(device!.id, name, newStatus, context.actor);
        return { output: `${service.displayName} is now ${service.status}.` };
      } catch (e) {
        return err(e instanceof Error ? e.message : "Service operation failed.");
      }
    }

    case "get-netadapter": {
      const { device, error } = await requireDevice();
      if (error) return error;
      return {
        output: [
          "Name                      Status       MacAddress",
          "----                      ------       ----------",
          `Ethernet                  ${device!.ethernetEnabled ? "Up" : "Disabled"}     ${device!.macAddress ?? "—"}`,
          `Wi-Fi                     ${device!.wifiEnabled ? "Up" : "Disabled"}     —`,
        ].join("\n"),
      };
    }
    case "enable-netadapter":
    case "disable-netadapter": {
      const { device, error } = await requireDevice();
      if (error) return error;
      const name = (flags.get("name") ?? tokens[1] ?? "").toLowerCase();
      const enabled = firstLower === "enable-netadapter";
      if (name.includes("wi")) {
        await setNetworkAdapter(device!.id, { wifiEnabled: enabled }, context.actor);
        return { output: `Wi-Fi adapter ${enabled ? "enabled" : "disabled"}.` };
      }
      await setNetworkAdapter(device!.id, { ethernetEnabled: enabled }, context.actor);
      return { output: `Ethernet adapter ${enabled ? "enabled" : "disabled"}.` };
    }

    case "get-netipconfiguration": {
      const { device, error } = await requireDevice();
      if (error) return error;
      return {
        output: [
          `InterfaceAlias           : Ethernet`,
          `IPv4Address              : ${device!.ipAddress ?? "(none)"}`,
          `IPv4DefaultGateway       : 10.10.0.1`,
          `DNSServer                : ${device!.dnsServers}`,
        ].join("\n"),
      };
    }

    case "get-eventlog":
    case "get-winevent": {
      const { device, error } = await requireDevice();
      if (error) return error;
      const logs = await prisma.eventLogEntry.findMany({ where: { deviceId: device!.id }, orderBy: { timestamp: "desc" }, take: 20 });
      if (logs.length === 0) return { output: "No matching events found." };
      return {
        output: ["   Level   Date/Time              Source                  EventID  Message", ...logs.map((l) => `   ${l.level.padEnd(8)}${l.timestamp.toLocaleString().padEnd(23)}${l.source.padEnd(24)}${String(l.eventId).padEnd(9)}${l.message}`)].join("\n"),
      };
    }

    case "get-aduser": {
      const identity = flags.get("identity") ?? tokens[1];
      const employee = await resolveEmployee(identity);
      if (!employee) return err(`Get-ADUser : Cannot find an object with identity: '${identity}'.`);
      const props = flags.get("properties");
      const base = `Name                 : ${employee.displayName}\nSamAccountName       : ${employee.username}\nEnabled              : ${employee.adEnabled}`;
      const status = await accountStatus(employee);
      const extra = [
        props?.toLowerCase().includes("lockedout") || props === "*" ? `LockedOut            : ${employee.adLockedOut}` : null,
        props?.toLowerCase().includes("accountexpirationdate") || props === "*" ? `AccountExpirationDate: ${employee.adAccountExpires?.toLocaleString() ?? ""}` : null,
        props?.toLowerCase().includes("passwordexpired") || props === "*" ? `PasswordExpired      : ${status.passwordExpired}` : null,
        props?.toLowerCase().includes("passwordneverexpires") || props === "*" ? `PasswordNeverExpires : ${employee.adPasswordNeverExpires}` : null,
      ].filter(Boolean);
      return { output: [base, ...extra].join("\n") };
    }

    case "set-aduser": {
      const identity = flags.get("identity") ?? tokens[1];
      const employee = await resolveEmployee(identity);
      if (!employee) return err(`Set-ADUser : Cannot find an object with identity: '${identity}'.`);
      if (flags.has("enabled")) {
        const enable = flags.get("enabled")?.toLowerCase() !== "$false" && flags.get("enabled") !== "false";
        await setAdEnabled(employee.id, enable, context.actor);
        return { output: `${employee.username} account ${enable ? "enabled" : "disabled"}.` };
      }
      if (flags.has("reset")) {
        await resetAdPassword(employee.id, context.actor);
        return { output: `${employee.username} password reset.` };
      }
      return err("Set-ADUser : No recognized parameter supplied (supported: -Enabled $true/$false, -Reset).");
    }

    case "set-adaccountexpiration":
    case "clear-adaccountexpiration": {
      const identity = flags.get("identity") ?? tokens[1];
      const employee = await resolveEmployee(identity);
      if (!employee) return err(`${first} : Cannot find an object with identity: '${identity}'.`);
      if (firstLower === "clear-adaccountexpiration") {
        await setAccountExpiration(employee.id, null, context.actor);
        return { output: `${employee.username}: account set to never expire.` };
      }
      const raw = flags.get("datetime") ?? flags.get("date");
      const when = raw ? new Date(raw.replace(/^["']|["']$/g, "")) : null;
      if (!when || Number.isNaN(when.getTime())) return err("Set-ADAccountExpiration : supply -DateTime <date>, e.g. -DateTime 2027-06-30 (or use Clear-ADAccountExpiration).");
      await setAccountExpiration(employee.id, when, context.actor);
      return { output: `${employee.username}: account expires ${when.toLocaleString()}.` };
    }

    case "unlock-adaccount": {
      const identity = flags.get("identity") ?? tokens[1];
      const employee = await resolveEmployee(identity);
      if (!employee) return err(`Unlock-ADAccount : Cannot find an object with identity: '${identity}'.`);
      await unlockAdAccount(employee.id, context.actor);
      return { output: `${employee.username} account unlocked.` };
    }
    case "disable-adaccount":
    case "enable-adaccount": {
      const identity = flags.get("identity") ?? tokens[1];
      const employee = await resolveEmployee(identity);
      if (!employee) return err(`${first} : Cannot find an object with identity: '${identity}'.`);
      await setAdEnabled(employee.id, firstLower === "enable-adaccount", context.actor);
      return { output: `${employee.username} account ${firstLower === "enable-adaccount" ? "enabled" : "disabled"}.` };
    }

    case "get-adgroup": {
      const identity = flags.get("identity") ?? tokens[1];
      const group = await prisma.securityGroup.findFirst({ where: { name: identity } });
      if (!group) return err(`Get-ADGroup : Cannot find an object with identity: '${identity}'.`);
      const count = await prisma.groupMembership.count({ where: { groupId: group.id } });
      return { output: `Name          : ${group.name}\nGroupCategory : ${group.type}\nMembers       : ${count}` };
    }
    case "get-adgroupmember": {
      const identity = flags.get("identity") ?? tokens[1];
      const group = await prisma.securityGroup.findFirst({ where: { name: identity } });
      if (!group) return err(`Get-ADGroupMember : Cannot find an object with identity: '${identity}'.`);
      const members = await prisma.groupMembership.findMany({ where: { groupId: group.id }, include: { employee: true } });
      if (members.length === 0) return { output: "(no members)" };
      return { output: members.map((m) => `${m.employee.username.padEnd(16)} ${m.employee.displayName}`).join("\n") };
    }
    case "add-adgroupmember":
    case "remove-adgroupmember": {
      const identity = flags.get("identity") ?? tokens[1];
      const memberName = flags.get("members");
      const group = await prisma.securityGroup.findFirst({ where: { name: identity } });
      if (!group) return err(`${first} : Cannot find an object with identity: '${identity}'.`);
      const employee = await resolveEmployee(memberName);
      // A group as the member nests it (AGDLP), e.g. Add-ADGroupMember FS-Finance-Modify -Members Dept-Finance.
      const memberGroup = employee ? null : await prisma.securityGroup.findFirst({ where: { name: memberName } });
      if (memberGroup) {
        try {
          if (firstLower === "add-adgroupmember") await addNestedGroup(group.id, memberGroup.id, context.actor);
          else await removeNestedGroup(group.id, memberGroup.id, context.actor);
          return { output: `${memberGroup.name} ${firstLower === "add-adgroupmember" ? "added to" : "removed from"} ${group.name}.` };
        } catch (e) {
          return err(`${first} : ${e instanceof Error ? e.message : "Operation failed."}`);
        }
      }
      if (!employee) return err(`${first} : Cannot find a member with identity: '${memberName}'.`);
      try {
        if (firstLower === "add-adgroupmember") await addGroupMember(group.id, employee.id, context.actor);
        else await removeGroupMember(group.id, employee.id, context.actor);
        return { output: `${employee.username} ${firstLower === "add-adgroupmember" ? "added to" : "removed from"} ${group.name}.` };
      } catch (e) {
        return err(e instanceof Error ? e.message : "Operation failed.");
      }
    }

    case "get-mguser": {
      const identity = flags.get("userid") ?? tokens[1];
      const employee = await resolveEmployee(identity);
      if (!employee) return err(`Get-MgUser : Cannot find a user with identity '${identity}'.`);
      return { output: `DisplayName       : ${employee.displayName}\nUserPrincipalName : ${employee.email}\nAccountEnabled    : ${employee.entraEnabled}\nId                : ${employee.entraObjectId ?? "(not synced)"}` };
    }
    case "get-mgdevice": {
      const name = tokens[1];
      const device = await resolveDeviceByHostname(name ?? computerName);
      if (!device) return err(`Get-MgDevice : Cannot find a device with identity '${name}'.`);
      return { output: `DisplayName     : ${device.hostname}\nOperatingSystem : ${device.operatingSystem}\nIsCompliant     : ${device.complianceStatus === "COMPLIANT"}` };
    }

    case "get-localuser": {
      const { device, error } = await requireDevice();
      if (error) return error;
      const name = flags.get("name") ?? tokens[1];
      if (name) {
        const user = await findLocalUser(device!.id, name);
        if (!user) return err(`Get-LocalUser : Cannot find a local user account with name '${name}'.`);
        return { output: `Name    : ${user.username}\nEnabled : ${user.enabled}\nFullName: ${user.fullName}` };
      }
      const users = await listLocalUsers(device!.id);
      return { output: ["Name                 Enabled", "----                 -------", ...users.map((u) => `${u.username.padEnd(21)}${u.enabled}`)].join("\n") };
    }
    case "enable-localuser":
    case "disable-localuser": {
      const { device, error } = await requireDevice();
      if (error) return error;
      const name = flags.get("name") ?? tokens[1];
      if (!name) return err(`${first} : Usage: ${first} -Name <username>`);
      try {
        await setLocalUserEnabled(device!.id, name, firstLower === "enable-localuser", context.actor);
        return { output: `${name} ${firstLower === "enable-localuser" ? "enabled" : "disabled"}.` };
      } catch (e) {
        return err(e instanceof Error ? e.message : "Operation failed.");
      }
    }

    case "get-netfirewallrule": {
      const { device, error } = await requireDevice();
      if (error) return error;
      const name = flags.get("displayname") ?? tokens[1];
      if (name) {
        const rule = await findFirewallRule(device!.id, name);
        if (!rule) return err(`Get-NetFirewallRule : No MSFT_NetFirewallRule objects found with property 'DisplayName' equal to '${name}'.`);
        return {
          output: `DisplayName : ${rule.name}\nEnabled     : ${rule.enabled}\nDirection   : ${rule.direction}\nAction      : ${rule.action}\nProtocol    : ${rule.protocol}\nLocalPort   : ${rule.localPort ?? "Any"}`,
        };
      }
      const rules = await listFirewallRules(device!.id);
      if (rules.length === 0) return { output: "(no rules)" };
      return {
        output: [
          "DisplayName                                 Direction  Action  Enabled",
          "-----------                                 ---------  ------  -------",
          ...rules.map((r) => `${r.name.padEnd(45)}${r.direction.padEnd(11)}${r.action.padEnd(8)}${r.enabled}`),
        ].join("\n"),
      };
    }
    case "enable-netfirewallrule":
    case "disable-netfirewallrule": {
      const { device, error } = await requireDevice();
      if (error) return error;
      const name = flags.get("displayname") ?? tokens[1];
      if (!name) return err(`${first} : Usage: ${first} -DisplayName <name>`);
      try {
        await setFirewallRuleEnabled(device!.id, name, firstLower === "enable-netfirewallrule", context.actor);
        return { output: `${name} ${firstLower === "enable-netfirewallrule" ? "enabled" : "disabled"}.` };
      } catch (e) {
        return err(e instanceof Error ? e.message : "Operation failed.");
      }
    }
    case "new-netfirewallrule": {
      const { device, error } = await requireDevice();
      if (error) return error;
      const name = flags.get("displayname");
      const direction = flags.get("direction");
      const action = flags.get("action");
      const protocol = flags.get("protocol") ?? "Any";
      const localPort = flags.get("localport");
      if (!name || !direction || !action) {
        return err("New-NetFirewallRule : Usage: New-NetFirewallRule -DisplayName <name> -Direction <Inbound|Outbound> -Action <Allow|Block> [-Protocol <TCP|UDP|Any>] [-LocalPort <port>]");
      }
      if (direction !== "Inbound" && direction !== "Outbound") return err("New-NetFirewallRule : -Direction must be Inbound or Outbound.");
      if (action !== "Allow" && action !== "Block") return err("New-NetFirewallRule : -Action must be Allow or Block.");
      if (protocol !== "TCP" && protocol !== "UDP" && protocol !== "Any") return err("New-NetFirewallRule : -Protocol must be TCP, UDP, or Any.");
      try {
        await createFirewallRule(device!.id, { name, direction, action, protocol, localPort }, context.actor);
        return { output: `${name} created.` };
      } catch (e) {
        return err(e instanceof Error ? e.message : "Operation failed.");
      }
    }

    case "get-printer": {
      const printers = await prisma.printer.findMany();
      return { output: ["Name                        PrinterStatus", "----                        -------------", ...printers.map((p) => `${p.name.padEnd(28)}${p.status}`)].join("\n") };
    }
    case "get-printjob": {
      const printer = await prisma.printer.findFirst({ where: { name: tokens[1] ?? flags.get("printername") } });
      if (!printer) return err("Get-PrintJob : -PrinterName not found. Usage: Get-PrintJob -PrinterName <name>");
      return { output: printer.queuedJobs > 0 ? `${printer.queuedJobs} job(s) queued on ${printer.name} (spooler running: ${printer.spoolerRunning}).` : `No jobs queued on ${printer.name}.` };
    }

    case "get-bitlockervolume":
    case "enable-bitlocker": {
      const { device, error } = await requireDevice();
      if (error) return error;
      if (firstLower === "get-bitlockervolume") {
        return { output: `MountPoint ProtectionStatus EncryptionPercentage\n---------- ---------------- --------------------\nC:         ${device!.encryptionEnabled ? "On " : "Off"}              ${device!.encryptionEnabled ? 100 : 0}` };
      }
      try {
        await enableBitlocker(device!.id, context.actor);
        return { output: `BitLocker enabled on C: (${device!.hostname}). Recovery password escrowed to Intune. Run an Intune Sync to re-evaluate compliance.` };
      } catch (e) {
        return err(e instanceof Error ? e.message : "Enable-BitLocker failed.");
      }
    }

    case "get-windowsupdate": {
      const { device, error } = await requireDevice();
      if (error) return error;
      try {
        const state = await checkForUpdates(device!.id, context.actor);
        if (!state.available.length) return { output: `${device!.hostname}: no updates available. You're up to date.` };
        return { output: ["ComputerName  Status          KB                 Size     Title", "------------  --------------  -----------------  -------  -----", ...state.available.map((u) => `${device!.hostname.padEnd(12)}  ${u.status.padEnd(14)}  ${u.kb.padEnd(17)}  ${`${u.sizeMB}MB`.padEnd(7)}  ${u.title}${u.optional ? " (optional)" : ""}`)].join("\n") };
      } catch (e) {
        return err(`Get-WindowsUpdate : ${e instanceof Error ? e.message : "scan failed"}`);
      }
    }

    case "install-windowsupdate": {
      const { device, error } = await requireDevice();
      if (error) return error;
      const kb = flags.get("kbarticleid");
      if (!kb && !tokens.some((t) => t.toLowerCase() === "-acceptall")) return err("Install-WindowsUpdate : specify -AcceptAll to install every available update, or -KBArticleID <KB>.");
      try {
        const state = await installUpdates(device!.id, kb ? [kb.toUpperCase().startsWith("KB") || kb.startsWith("DRV-") ? kb : `KB${kb}`] : "all", context.actor);
        return { output: state.restartRequired ? `Installed. ${device!.hostname} must restart to finish installing updates (Restart-Computer).` : `Installed. ${device!.hostname} is up to date.` };
      } catch (e) {
        return err(`Install-WindowsUpdate : ${e instanceof Error ? e.message : "install failed"}`);
      }
    }

    case "get-hotfix": {
      const { device, error } = await requireDevice();
      if (error) return error;
      const state = await getUpdateState(device!.id);
      return { output: ["Source        HotFixID           InstalledOn", "------        --------           -----------", ...state.history.map((u) => `${device!.hostname.padEnd(12)}  ${u.kb.padEnd(17)}  ${u.installedAt ? new Date(u.installedAt).toLocaleDateString() : ""}`)].join("\n") };
    }

    case "restart-computer": {
      const { device, error } = await requireDevice();
      if (error) return error;
      await restartDevice(device!.id, context.actor);
      return { output: `Restarting ${device!.hostname}...` };
    }

    default:
      return err(`'${first}' is not recognized as a supported command in this simulator. See the Knowledge Base for the supported commands.`);
  }
}
