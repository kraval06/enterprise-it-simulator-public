import { driverHealthy } from "@/server/services/driverService";
import { usbStorageBlocked } from "@/server/services/registryService";
import { findNewHire, onboardingStatus } from "@/server/services/onboardingService";
import { prisma } from "@/lib/prisma";
import { accountStatus } from "@/server/services/accountPolicyService";
import { appAccess } from "@/server/services/entraAccessService";
import { COMPONENT_LABEL, type ComponentKind } from "@/lib/hardwareProfiles";
import { ISSUE_KINDS, REGISTRY_PROXY_PATH } from "@/lib/deviceIssues";
import { getRegistryValue } from "@/server/services/registryService";
import { effectiveShareAccess, ACCESS_LABEL, type AccessLevel } from "@/server/services/fileShareService";
import { missingRequiredUpdates } from "@/server/services/windowsUpdateService";
import type { Prisma, PrismaClient } from "@prisma/client";

/**
 * A ticket's `resolutionCheck` encodes, in a small DSL, what simulated state must be
 * true for the issue to count as fixed. The validator always inspects live state —
 * never a stored "fixed" flag or a button click — and is the single source of truth for
 * manual Resolve, automatic resolution/closure/reopening (ticketLifecycleService.ts),
 * ticket generation's "the fault really exists" guard, and the hints panel.
 *
 * Several conditions can be combined with `&&` (all must pass) for multi-step tickets.
 *
 *   account_unlocked:<employeeId>                 AD account enabled AND not locked out
 *   password_reset:<employeeId>:<epochMs>         AD password set after the given time
 *   entra_signin_allowed:<employeeId>             Entra sign-in not blocked and account enabled
 *   device_online:<deviceId>                      an adapter is enabled and the device reports ONLINE
 *   service_running:<deviceId>:<name>             named DeviceService status === "Running"
 *   device_compliant:<deviceId>                   Intune complianceStatus === COMPLIANT
 *   dns_correct:<deviceId>                        device.dnsServers is the corporate pair
 *   asset_assigned:<employeeId>                   employee has an IN_USE laptop/desktop
 *   printer_online:<printerId>                    printer Online AND spooler running
 *   domain_joined:<deviceId>                      device.domainJoined
 *   local_user_enabled:<deviceId>:<username>      LocalUser.enabled
 *   firewall_rule_disabled:<deviceId>:<ruleName>  FirewallRule.enabled === false
 *   software_installed:<deviceId>:<catalogAppId>  a SUCCEEDED install of that catalog app
 *                                                 on that device, with its license/approval
 *                                                 requirement satisfied for the primary user
 *   share_access:<employeeId>:<shareId>:<LEVEL>   effective share+NTFS access is exactly LEVEL
 *                                                 (less = not fixed, more = excessive access)
 *   bitlocker_key_rotated:<deviceId>:<suffix>     the recovery key no longer ends with suffix
 *
 * Shared drives (fileServerService.ts / driveMapService.ts — the same code Explorer uses):
 *   share_reachable:<deviceId>:<shareId>          the share opens from that computer (network,
 *                                                 DNS, server, SMB service, share enabled)
 *   share_writable:<shareId>                      the share's quota and server volume have room
 *   folder_access:<employeeId>:<itemId>:<LEVEL>   effective access at that folder is exactly LEVEL
 *   drive_mapped:<employeeId>:<L>:<shareId>[:PERSISTENT]
 *                                                 drive L: is applied for the user, points at that
 *                                                 share and opens from their computer (and, with
 *                                                 PERSISTENT, survives the next sign-in)
 *   dns_record_correct:<resourceId>               the server's A record points at its address
 *   access_request_fulfilled:<requestId>          the request was approved, the requester has
 *                                                 exactly the requested access, and the share
 *                                                 opens from their computer
 */

type Db = PrismaClient | Prisma.TransactionClient;

export interface ConditionResult {
  ok: boolean;
  reason: string;
}

export interface ValidationResult {
  ok: boolean;
  /** False only for manually created tickets that carry no check at all. */
  automated: boolean;
  reason: string;
  conditions: ConditionResult[];
}

export const CORPORATE_DNS = "10.10.1.10,10.10.1.11";
export const CHECK_SEPARATOR = "&&";

/** Every condition kind the validator implements — scenario definitions and the
 * ticket-integrity audit use this to reject tickets referencing anything else. */
export const SUPPORTED_CHECK_KINDS = [
  "share_reachable",
  "share_writable",
  "folder_access",
  "drive_mapped",
  "dns_record_correct",
  "access_request_fulfilled",
  "account_unlocked",
  "password_reset",
  "entra_signin_allowed",
  "device_online",
  "service_running",
  "device_compliant",
  "dns_correct",
  "asset_assigned",
  "printer_online",
  "domain_joined",
  "local_user_enabled",
  "firewall_rule_disabled",
  "software_installed",
  "share_access",
  "bitlocker_key_rotated",
  "updates_installed",
  "account_not_expired",
  "sessions_revoked",
  "entra_device_enabled",
  "onboarded",
  "system_files_healthy",
  "driver_ok",
  "usb_storage_enabled",
  "service_not_disabled",
  "password_not_expired",
  "employee_in_ou",
  "group_member",
  "not_group_member",
  "mfa_registered",
  "entra_synced",
  "license_assigned",
  "app_access",
  "entra_role",
  "password_policy_enforced",
  "mailbox_has_space",
  "mailbox_no_forwarding",
  "mailbox_delegate",
  "issue_cleared",
  "display_resolution",
  "night_light_off",
  "bluetooth_on",
  "updates_not_paused",
  "intune_enrolled",
  "checked_in_since",
  "encryption_enabled",
  "primary_user",
  "ip_dhcp",
  "cable_connected",
  "proxy_disabled",
  "gpo_linked",
  "gpo_not_linked",
  "print_queue_clear",
  "printer_consumables_ok",
  "default_printer",
  "printer_connected",
  "remote_desktop_enabled",
  "local_admin",
  "not_local_admin",
  "component_ok",
  "repair_verified",
  "infra_service_running",
  "infra_cert_valid",
  "network_resource_online",
  "software_removed",
  "asset_holder",
  "ticket_not_escalated",
] as const;

export function splitCheck(resolutionCheck: string): { kind: string; args: string[] }[] {
  return resolutionCheck.split(CHECK_SEPARATOR).map((part) => {
    const [kind, ...args] = part.split(":");
    return { kind, args };
  });
}

export function isSupportedCheck(resolutionCheck: string | null | undefined): boolean {
  if (!resolutionCheck) return false;
  return splitCheck(resolutionCheck).every((c) => (SUPPORTED_CHECK_KINDS as readonly string[]).includes(c.kind) && c.args.length > 0);
}

export async function validateResolution(resolutionCheck: string | null, db: Db = prisma): Promise<ValidationResult> {
  if (!resolutionCheck) {
    return {
      ok: true,
      automated: false,
      reason: "Manually created ticket — it has no automated check, so resolve it once you've fulfilled it.",
      conditions: [],
    };
  }
  const conditions: ConditionResult[] = [];
  for (const { kind, args } of splitCheck(resolutionCheck)) {
    conditions.push(await validateCondition(kind, args, db));
  }
  const failing = conditions.filter((c) => !c.ok);
  return {
    ok: failing.length === 0,
    automated: true,
    reason: (failing.length ? failing : conditions).map((c) => c.reason).join(" "),
    conditions,
  };
}

async function validateCondition(kind: string, rest: string[], db: Db): Promise<ConditionResult> {
  switch (kind) {
    case "account_unlocked": {
      const employee = await db.employee.findUnique({ where: { id: rest[0] } });
      if (!employee) return { ok: false, reason: "Referenced employee no longer exists." };
      if (employee.adLockedOut) return { ok: false, reason: `${employee.displayName}'s AD account is still locked out.` };
      if (!employee.adEnabled) return { ok: false, reason: `${employee.displayName}'s AD account is still disabled.` };
      return { ok: true, reason: `${employee.displayName}'s AD account is unlocked and enabled.` };
    }
    case "password_reset": {
      const [employeeId, since] = rest;
      const employee = await db.employee.findUnique({ where: { id: employeeId } });
      if (!employee) return { ok: false, reason: "Referenced employee no longer exists." };
      if (employee.adPasswordLastSet.getTime() <= Number(since)) {
        return { ok: false, reason: `${employee.displayName}'s AD password has not been reset since the ticket was opened.` };
      }
      return { ok: true, reason: `${employee.displayName}'s AD password was reset.` };
    }
    case "entra_signin_allowed": {
      const employee = await db.employee.findUnique({ where: { id: rest[0] } });
      if (!employee) return { ok: false, reason: "Referenced employee no longer exists." };
      if (employee.entraSignInBlocked) return { ok: false, reason: `Entra sign-in is still blocked for ${employee.displayName}.` };
      if (!employee.entraEnabled) return { ok: false, reason: `${employee.displayName}'s Entra account is disabled.` };
      return { ok: true, reason: `${employee.displayName} can sign in to Entra ID.` };
    }
    case "device_online": {
      const device = await db.device.findUnique({ where: { id: rest[0] } });
      if (!device) return { ok: false, reason: "Referenced device no longer exists." };
      if (!device.ethernetEnabled && !device.wifiEnabled) return { ok: false, reason: `${device.hostname} has no enabled network adapter.` };
      if (device.onlineStatus !== "ONLINE") return { ok: false, reason: `${device.hostname} is reporting status ${device.onlineStatus}.` };
      return { ok: true, reason: `${device.hostname} is online and reachable.` };
    }
    case "service_running": {
      const [deviceId, serviceName] = rest;
      const svc = await db.deviceService.findUnique({ where: { deviceId_serviceName: { deviceId, serviceName } }, include: { device: true } });
      if (!svc) return { ok: false, reason: `Service ${serviceName} not found on device.` };
      if (svc.status !== "Running") return { ok: false, reason: `${svc.displayName} on ${svc.device.hostname} is still ${svc.status}.` };
      return { ok: true, reason: `${svc.displayName} is running on ${svc.device.hostname}.` };
    }
    case "device_compliant": {
      const device = await db.device.findUnique({ where: { id: rest[0] } });
      if (!device) return { ok: false, reason: "Referenced device no longer exists." };
      if (device.complianceStatus !== "COMPLIANT") return { ok: false, reason: `${device.hostname} compliance status is ${device.complianceStatus}.` };
      return { ok: true, reason: `${device.hostname} is compliant in Intune.` };
    }
    case "dns_correct": {
      const device = await db.device.findUnique({ where: { id: rest[0] } });
      if (!device) return { ok: false, reason: "Referenced device no longer exists." };
      if (device.dnsServers !== CORPORATE_DNS) {
        return { ok: false, reason: `${device.hostname} DNS servers are "${device.dnsServers}", not the corporate DNS servers.` };
      }
      return { ok: true, reason: `${device.hostname} DNS matches the corporate standard.` };
    }
    case "asset_assigned": {
      const count = await db.asset.count({ where: { assignedEmployeeId: rest[0], status: "IN_USE", category: { in: ["LAPTOP", "DESKTOP"] } } });
      if (count === 0) return { ok: false, reason: "Employee has no laptop/desktop currently assigned." };
      return { ok: true, reason: "Replacement hardware is assigned and in use." };
    }
    case "domain_joined": {
      const device = await db.device.findUnique({ where: { id: rest[0] } });
      if (!device) return { ok: false, reason: "Referenced device no longer exists." };
      if (!device.domainJoined) return { ok: false, reason: `${device.hostname} is not currently joined to the domain.` };
      return { ok: true, reason: `${device.hostname} is joined to the domain.` };
    }
    case "local_user_enabled": {
      const [deviceId, username] = rest;
      const user = await db.localUser.findUnique({ where: { deviceId_username: { deviceId, username } } });
      if (!user) return { ok: false, reason: `Local user '${username}' no longer exists on this device.` };
      if (!user.enabled) return { ok: false, reason: `Local account '${username}' is still disabled.` };
      return { ok: true, reason: `Local account '${username}' is enabled.` };
    }
    case "firewall_rule_disabled": {
      const [deviceId, ...nameParts] = rest;
      const ruleName = nameParts.join(":");
      const rule = await db.firewallRule.findUnique({ where: { deviceId_name: { deviceId, name: ruleName } } });
      if (!rule) return { ok: false, reason: `Firewall rule '${ruleName}' no longer exists on this device.` };
      if (rule.enabled) return { ok: false, reason: `Firewall rule '${ruleName}' is still enabled.` };
      return { ok: true, reason: `Firewall rule '${ruleName}' is disabled.` };
    }
    case "printer_online": {
      const printer = await db.printer.findUnique({ where: { id: rest[0] } });
      if (!printer) return { ok: false, reason: "Referenced printer no longer exists." };
      if (printer.status !== "Online" || !printer.spoolerRunning) {
        return { ok: false, reason: `${printer.name} status is ${printer.status}; spooler running: ${printer.spoolerRunning}.` };
      }
      return { ok: true, reason: `${printer.name} is online and its spooler is running.` };
    }
    case "software_installed": {
      const [deviceId, appId] = rest;
      const [device, app] = await Promise.all([
        db.device.findUnique({ where: { id: deviceId }, include: { assignedEmployee: true } }),
        db.softwareCatalogApp.findUnique({ where: { id: appId } }),
      ]);
      if (!device || !app) return { ok: false, reason: "Referenced device or catalog application no longer exists." };
      const install = await db.softwareInstallation.findFirst({ where: { deviceId, appName: app.name } });
      if (!install) return { ok: false, reason: `${app.name} has not been deployed to ${device.hostname}.` };
      if (install.status !== "SUCCEEDED") return { ok: false, reason: `${app.name} on ${device.hostname} is ${install.status}${install.errorMessage ? ` — ${install.errorMessage}` : ""}.` };
      const unmet = await unmetSoftwareRequirement(app, device.assignedEmployeeId, db);
      if (unmet) return { ok: false, reason: unmet };
      return { ok: true, reason: `${app.name} ${install.version} is installed on ${device.hostname}.` };
    }
    case "share_access": {
      const [employeeId, shareId, required] = rest;
      const [employee, share] = await Promise.all([
        db.employee.findUnique({ where: { id: employeeId } }),
        db.fileShare.findUnique({ where: { id: shareId } }),
      ]);
      if (!employee || !share) return { ok: false, reason: "Referenced employee or file share no longer exists." };
      const access = await effectiveShareAccess(employeeId, shareId, db);
      const want = required as AccessLevel;
      if (access.level === want) {
        return { ok: true, reason: `${employee.displayName} has ${ACCESS_LABEL[want]} access to ${share.uncPath} (via ${access.grantedVia.join(", ")}).` };
      }
      const denied = access.deniedBy.length ? ` A deny entry applies via ${access.deniedBy.map((d) => d.group).join(", ")}.` : "";
      const rank = { NONE: 0, READ: 1, MODIFY: 2, FULL_CONTROL: 3 };
      if (rank[access.level] > rank[want]) {
        return { ok: false, reason: `${employee.displayName} has ${ACCESS_LABEL[access.level]} on ${share.uncPath} — more than the requested ${ACCESS_LABEL[want]} (excessive access).` };
      }
      return { ok: false, reason: `${employee.displayName}'s effective access to ${share.uncPath} is ${ACCESS_LABEL[access.level]}; ${ACCESS_LABEL[want]} is required.${denied}` };
    }
    case "bitlocker_key_rotated": {
      const [deviceId, suffix] = rest;
      const device = await db.device.findUnique({ where: { id: deviceId } });
      if (!device) return { ok: false, reason: "Referenced device no longer exists." };
      if (!device.bitlockerRecoveryKey || device.bitlockerRecoveryKey.endsWith(suffix)) {
        return { ok: false, reason: `${device.hostname}'s disclosed BitLocker recovery key has not been rotated yet.` };
      }
      return { ok: true, reason: `${device.hostname}'s BitLocker recovery key was rotated.` };
    }
    case "account_not_expired": {
      const employee = await db.employee.findUnique({ where: { id: rest[0] } });
      if (!employee) return { ok: false, reason: "Referenced employee no longer exists." };
      if (employee.adAccountExpires && employee.adAccountExpires <= new Date()) {
        return { ok: false, reason: `${employee.displayName}'s AD account expired on ${employee.adAccountExpires.toLocaleDateString()}.` };
      }
      if (!employee.adEnabled) return { ok: false, reason: `${employee.displayName}'s AD account is disabled.` };
      return { ok: true, reason: `${employee.displayName}'s AD account is active and ${employee.adAccountExpires ? `valid until ${employee.adAccountExpires.toLocaleDateString()}` : "never expires"}.` };
    }
    case "sessions_revoked": {
      const [employeeId, since] = rest;
      const employee = await db.employee.findUnique({ where: { id: employeeId } });
      if (!employee) return { ok: false, reason: "Referenced employee no longer exists." };
      if (!employee.entraSessionsRevokedAt || employee.entraSessionsRevokedAt.getTime() <= Number(since)) {
        return { ok: false, reason: `${employee.displayName}'s existing sign-in sessions haven't been revoked since the ticket was opened.` };
      }
      return { ok: true, reason: `${employee.displayName}'s sessions were revoked.` };
    }
    case "entra_device_enabled": {
      const device = await db.device.findUnique({ where: { id: rest[0] } });
      if (!device) return { ok: false, reason: "Referenced device no longer exists." };
      if (!device.entraDeviceEnabled) return { ok: false, reason: `${device.hostname}'s device object is still disabled in Entra ID.` };
      return { ok: true, reason: `${device.hostname}'s Entra device object is enabled.` };
    }
    case "system_files_healthy": {
      const device = await db.device.findUnique({ where: { id: rest[0] } });
      if (!device) return { ok: false, reason: "Referenced device no longer exists." };
      if (device.componentStoreCorrupt) return { ok: false, reason: `${device.hostname}'s component store is still corrupt (DISM /ScanHealth reports it repairable).` };
      if (device.systemFilesCorrupt) return { ok: false, reason: `${device.hostname} still has corrupt protected system files (sfc /verifyonly finds integrity violations).` };
      return { ok: true, reason: `${device.hostname}'s system files and component store are healthy.` };
    }
    case "driver_ok":
      return driverHealthy(rest[0], db);
    case "usb_storage_enabled": {
      const device = await db.device.findUnique({ where: { id: rest[0] } });
      if (!device) return { ok: false, reason: "Referenced device no longer exists." };
      if (await usbStorageBlocked(device.id, db)) return { ok: false, reason: `USB storage is still disabled on ${device.hostname} (USBSTOR Start isn't 3).` };
      return { ok: true, reason: `USB storage is enabled on ${device.hostname}.` };
    }
    case "service_not_disabled": {
      const [deviceId, serviceName] = rest;
      const svc = await db.deviceService.findUnique({ where: { deviceId_serviceName: { deviceId, serviceName } }, include: { device: true } });
      if (!svc) return { ok: false, reason: "Referenced service no longer exists." };
      if (svc.startType === "Disabled") return { ok: false, reason: `${svc.displayName} on ${svc.device.hostname} is still set to Disabled.` };
      return { ok: true, reason: `${svc.displayName} on ${svc.device.hostname} starts ${svc.startType === "Automatic" ? "automatically" : "on demand"}.` };
    }
    case "onboarded": {
      const [firstName, lastName, departmentId, licenseId, since] = rest;
      const hire = await findNewHire(firstName, lastName, new Date(Number(since)), db);
      if (!hire) return { ok: false, reason: `No AD account exists yet for new hire ${firstName} ${lastName}.` };
      const missing = (await onboardingStatus(hire.id, { departmentId, licenseId }, db)).filter((s) => !s.ok);
      if (missing.length) return { ok: false, reason: `${hire.displayName}'s onboarding is incomplete: ${missing.map((s) => s.detail).join("; ")}.` };
      return { ok: true, reason: `${hire.displayName} is fully onboarded (account, group, license, laptop, Intune).` };
    }
    case "updates_installed": {
      const device = await db.device.findUnique({ where: { id: rest[0] } });
      if (!device) return { ok: false, reason: "Referenced device no longer exists." };
      const { missing, pendingRestart } = await missingRequiredUpdates(device.id, db);
      if (missing.length) return { ok: false, reason: `${device.hostname} is still missing ${missing.map((u) => u.kb).join(", ")}.` };
      if (pendingRestart.length) return { ok: false, reason: `${device.hostname} needs a restart to finish installing ${pendingRestart.map((u) => u.kb).join(", ")}.` };
      return { ok: true, reason: `${device.hostname} has every required Windows update installed.` };
    }
    default: {
      const extended = await validateExtendedCondition(kind, rest, db);
      return extended ?? { ok: false, reason: `Unknown resolution check "${kind}".` };
    }
  }
}

/** Condition kinds added with major incidents, hardware repairs and the wider scenario library. */
async function validateExtendedCondition(kind: string, a: string[], db: Db): Promise<ConditionResult | null> {
  const gone = (what: string): ConditionResult => ({ ok: false, reason: `Referenced ${what} no longer exists.` });
  const pass = (ok: boolean, good: string, bad: string): ConditionResult => ({ ok, reason: ok ? good : bad });
  switch (kind) {
    case "password_not_expired": {
      const e = await db.employee.findUnique({ where: { id: a[0] } });
      if (!e) return gone("employee");
      return pass(!(await accountStatus(e, db)).passwordExpired, `${e.displayName}'s password is current.`, `${e.displayName}'s AD password has expired.`);
    }
    case "employee_in_ou": {
      const e = await db.employee.findUnique({ where: { id: a[0] }, include: { organizationalUnit: true } });
      const ou = await db.organizationalUnit.findUnique({ where: { id: a[1] } });
      if (!e || !ou) return gone("employee or OU");
      return pass(e.organizationalUnitId === ou.id, `${e.displayName} is in ${ou.path}.`, `${e.displayName} is in ${e.organizationalUnit?.path ?? "no OU"}, not ${ou.path}.`);
    }
    case "group_member":
    case "not_group_member": {
      const [e, g] = await Promise.all([db.employee.findUnique({ where: { id: a[0] } }), db.securityGroup.findUnique({ where: { id: a[1] } })]);
      if (!e || !g) return gone("employee or group");
      const member = !!(await db.groupMembership.findUnique({ where: { employeeId_groupId: { employeeId: e.id, groupId: g.id } } }));
      return kind === "group_member" ? pass(member, `${e.displayName} is a member of ${g.name}.`, `${e.displayName} isn't a member of ${g.name}.`) : pass(!member, `${e.displayName} is no longer in ${g.name}.`, `${e.displayName} still has unneeded membership of ${g.name}.`);
    }
    case "mfa_registered": {
      const e = await db.employee.findUnique({ where: { id: a[0] } });
      if (!e) return gone("employee");
      return pass(e.entraMfaRegistered, `${e.displayName} has MFA registered.`, `${e.displayName} has no MFA method registered.`);
    }
    case "entra_synced": {
      const e = await db.employee.findUnique({ where: { id: a[0] } });
      if (!e) return gone("employee");
      return pass(e.entraSynced && e.entraEnabled === e.adEnabled, `${e.displayName} is in sync with Entra ID.`, `${e.displayName}'s account isn't in sync with Entra ID.`);
    }
    case "license_assigned": {
      const l = await db.license.findUnique({ where: { id: a[1] } });
      if (!l) return gone("license");
      return pass(!!(await db.licenseAssignment.findUnique({ where: { employeeId_licenseId: { employeeId: a[0], licenseId: l.id } } })), `${l.skuName} is assigned.`, `No ${l.skuName} license is assigned.`);
    }
    case "app_access": {
      const app = await db.enterpriseApp.findUnique({ where: { id: a[1] } });
      if (!app) return gone("application");
      return pass((await appAccess(app.id, a[0], db)).allowed, `Access to ${app.name} is assigned.`, `The user isn't assigned to ${app.name}.`);
    }
    case "entra_role":
      return pass(!!(await db.entraRoleAssignment.findUnique({ where: { employeeId_roleName: { employeeId: a[0], roleName: a[1] } } })), `${a[1]} is assigned.`, `${a[1]} isn't assigned yet.`);
    case "password_policy_enforced": {
      const e = await db.employee.findUnique({ where: { id: a[0] } });
      if (!e) return gone("employee");
      return pass(!e.adPasswordNeverExpires, `${e.displayName}'s password follows the expiry policy.`, `${e.displayName}'s password is still set never to expire.`);
    }
    case "mailbox_has_space": {
      const m = await db.employeeMailbox.findUnique({ where: { employeeId: a[0] } });
      if (!m) return gone("mailbox");
      return pass(m.usedGB < m.quotaGB * 0.9, `The mailbox has room (${m.usedGB} of ${m.quotaGB} GB).`, `The mailbox is full (${m.usedGB} of ${m.quotaGB} GB).`);
    }
    case "mailbox_no_forwarding": {
      const m = await db.employeeMailbox.findUnique({ where: { employeeId: a[0] } });
      if (!m) return gone("mailbox");
      return pass(!m.forwardingAddress, "No mail forwarding on this mailbox.", `Mail is still forwarding to ${m.forwardingAddress}.`);
    }
    case "mailbox_delegate": {
      const m = await db.employeeMailbox.findUnique({ where: { employeeId: a[0] } });
      if (!m) return gone("mailbox");
      return pass(m.delegates.split(",").includes(a[1]), `${a[1]} has Full Access.`, `${a[1]} doesn't have Full Access yet.`);
    }
    case "issue_cleared": {
      const active = await db.deviceIssue.findFirst({ where: { deviceId: a[0], kind: a[1], clearedAt: null }, include: { device: { select: { hostname: true } } } });
      return active ? { ok: false, reason: `${active.device.hostname} still shows: ${ISSUE_KINDS[a[1]]?.symptom ?? a[1]}.` } : { ok: true, reason: `${ISSUE_KINDS[a[1]]?.symptom ?? a[1]}: no longer present.` };
    }
    case "cable_connected":
    case "display_resolution":
    case "night_light_off":
    case "bluetooth_on":
    case "updates_not_paused":
    case "intune_enrolled":
    case "encryption_enabled":
    case "primary_user":
    case "ip_dhcp":
    case "checked_in_since":
    case "remote_desktop_enabled": {
      const d = await db.device.findUnique({ where: { id: a[0] } });
      if (!d) return gone("device");
      const h = d.hostname;
      if (kind === "cable_connected") return pass(d.ethernetCableConnected, `${h}'s network cable is connected.`, `${h} reports its network cable unplugged.`);
      if (kind === "display_resolution") return pass(d.displayResolution === a[1].replaceAll("_", " "), `${h} is at the correct resolution.`, `${h} is set to ${d.displayResolution}.`);
      if (kind === "night_light_off") return pass(!d.nightLightEnabled, `Night light is off on ${h}.`, `Night light is on on ${h}.`);
      if (kind === "bluetooth_on") return pass(d.bluetoothEnabled, `Bluetooth is on on ${h}.`, `Bluetooth is off on ${h}.`);
      if (kind === "updates_not_paused") return pass(!d.updatesPausedUntil || d.updatesPausedUntil <= new Date(), `Updates are running on ${h}.`, `Updates are paused on ${h}.`);
      if (kind === "intune_enrolled") return pass(d.intuneEnrolled, `${h} is enrolled in Intune.`, `${h} isn't enrolled in Intune.`);
      if (kind === "encryption_enabled") return pass(d.encryptionEnabled, `BitLocker is on for ${h}.`, `BitLocker is off on ${h}.`);
      if (kind === "primary_user") return pass(d.assignedEmployeeId === a[1], `${h}'s primary user is correct.`, `${h}'s primary user is wrong.`);
      if (kind === "ip_dhcp") return pass(!d.staticIp, `${h} gets its address from DHCP.`, `${h} has a static address (${d.ipAddress}) on the wrong subnet.`);
      if (kind === "checked_in_since") return pass(!!d.lastCheckIn && d.lastCheckIn.getTime() >= Number(a[1]), `${h} has checked in with Intune.`, `${h} hasn't checked in with Intune recently.`);
      return pass(d.remoteDesktopEnabled, `Remote Desktop is on for ${h}.`, `Remote Desktop is off on ${h}.`);
    }
    case "proxy_disabled": {
      const value = await getRegistryValue(a[0], REGISTRY_PROXY_PATH, "ProxyEnable", db);
      return pass(!value || value === "0", "No proxy is forced on this computer.", "A manual proxy is still forced by the registry (ProxyEnable=1).");
    }
    case "gpo_linked":
    case "gpo_not_linked": {
      const [g, ou] = await Promise.all([db.groupPolicyObject.findUnique({ where: { id: a[0] } }), db.organizationalUnit.findUnique({ where: { id: a[1] } })]);
      if (!g || !ou) return gone("GPO or OU");
      const linked = !!(await db.gPOLink.findUnique({ where: { gpoId_ouId: { gpoId: g.id, ouId: ou.id } } }));
      return kind === "gpo_linked" ? pass(linked, `"${g.name}" is linked to ${ou.path}.`, `"${g.name}" isn't linked to ${ou.path}.`) : pass(!linked, `"${g.name}" no longer applies to ${ou.path}.`, `"${g.name}" is still linked to ${ou.path}.`);
    }
    case "print_queue_clear":
    case "printer_consumables_ok": {
      const p = await db.printer.findUnique({ where: { id: a[0] } });
      if (!p) return gone("printer");
      return kind === "print_queue_clear" ? pass(p.queuedJobs === 0, `${p.name}'s queue is clear.`, `${p.name} has ${p.queuedJobs} stuck job(s).`) : pass(p.consumablesStatus === "OK", `${p.name}'s consumables are OK.`, `${p.name} reports: ${p.consumablesStatus}.`);
    }
    case "default_printer":
    case "printer_connected": {
      const c = await db.devicePrinter.findUnique({ where: { deviceId_printerId: { deviceId: a[0], printerId: a[1] } }, include: { printer: true } });
      if (kind === "printer_connected") return pass(!!c, `${c?.printer.name ?? "The printer"} is installed.`, "That printer isn't installed on this computer.");
      return pass(!!c?.isDefault, `${c?.printer.name} is the default printer.`, "The right printer isn't the default on this computer.");
    }
    case "local_admin":
    case "not_local_admin": {
      const u = await db.localUser.findUnique({ where: { deviceId_username: { deviceId: a[0], username: a[1] } } });
      if (kind === "local_admin") return pass(!!u?.isLocalAdmin, `${a[1]} is a local administrator.`, `${a[1]} isn't a local administrator.`);
      return pass(!u?.isLocalAdmin || !u.enabled, `${a[1]} no longer has administrator rights.`, `${a[1]} still has local administrator rights.`);
    }
    case "component_ok": {
      const c = await db.deviceComponent.findUnique({ where: { deviceId_kind: { deviceId: a[0], kind: a[1] } }, include: { device: { select: { hostname: true } } } });
      if (!c) return gone("component");
      const label = COMPONENT_LABEL[a[1] as ComponentKind] ?? a[1];
      return pass(c.status === "OK", `${c.device.hostname}'s ${label.toLowerCase()} is healthy.`, `${c.device.hostname}'s ${label.toLowerCase()} is ${c.status.toLowerCase()}${c.faultNote ? `: ${c.faultNote}` : ""}.`);
    }
    case "repair_verified": {
      const wo = await db.repairWorkOrder.findFirst({ where: { deviceId: a[0], componentKind: a[1], status: "COMPLETED", verificationPassed: true, completedAt: { gte: new Date(Number(a[2])) } }, select: { number: true } });
      return pass(!!wo, `${wo?.number} passed post-repair diagnostics.`, "No completed work order has passed post-repair diagnostics for this repair yet.");
    }
    case "infra_service_running": {
      const r = await db.networkResource.findUnique({ where: { id: a[0] }, include: { services: { where: { name: a[1] } } } });
      const svc = r?.services[0];
      if (!r || !svc) return gone("server or service");
      if (svc.status !== "Running") return { ok: false, reason: `${svc.displayName} on ${r.name} is stopped.` };
      if (svc.blocker) return { ok: false, reason: `${svc.displayName} on ${r.name} is up but won't stay up: ${svc.blocker}` };
      return { ok: true, reason: `${svc.displayName} on ${r.name} is running.` };
    }
    case "infra_cert_valid": {
      const c = await db.infraCertificate.findUnique({ where: { resourceId_name: { resourceId: a[0], name: a[1] } }, include: { resource: true } });
      if (!c) return gone("certificate");
      return pass(c.expiresAt > new Date(), `${c.subject} on ${c.resource.name} is valid.`, `${c.subject} on ${c.resource.name} expired on ${c.expiresAt.toLocaleDateString()}.`);
    }
    case "share_reachable": {
      const [deviceId, shareId] = a;
      const [device, share] = await Promise.all([db.device.findUnique({ where: { id: deviceId } }), db.fileShare.findUnique({ where: { id: shareId } })]);
      if (!device || !share) return gone("computer or share");
      const { probePath } = await import("@/server/services/driveMapService");
      const p = await probePath(share.uncPath, null, device.id, db);
      return pass(p.ok, `${share.uncPath} opens from ${device.hostname}.`, `${share.uncPath} doesn't open from ${device.hostname}: ${p.error}${p.detail ? ` (${p.detail})` : ""}`);
    }
    case "share_writable": {
      const share = await db.fileShare.findUnique({ where: { id: a[0] } });
      if (!share) return gone("share");
      const { shareHasSpace } = await import("@/server/services/fileServerService");
      const r = await shareHasSpace(share.id, db);
      return pass(r.ok, `${share.uncPath} has room for new files.`, `Writes to ${share.uncPath} fail: ${r.reason}`);
    }
    case "folder_access": {
      const [employeeId, itemId, want] = a;
      const [employee, item] = await Promise.all([db.employee.findUnique({ where: { id: employeeId } }), db.shareItem.findUnique({ where: { id: itemId }, include: { share: true } })]);
      if (!employee || !item) return gone("employee or folder");
      const chain: string[] = [];
      for (let cur: { id: string; parentId: string | null } | null = item; cur; ) {
        chain.unshift(cur.id);
        cur = cur.parentId ? await db.shareItem.findUnique({ where: { id: cur.parentId }, select: { id: true, parentId: true } }) : null;
      }
      const { effectiveAccessAt } = await import("@/server/services/fileShareService");
      const acc = await effectiveAccessAt(employeeId, item.shareId, chain, db);
      const where = `${item.share.uncPath}\\${item.name}`;
      const rank = { NONE: 0, READ: 1, MODIFY: 2, FULL_CONTROL: 3 } as const;
      if (acc.level === want) return { ok: true, reason: `${employee.displayName} has ${ACCESS_LABEL[want as AccessLevel]} on ${where}.` };
      if (rank[acc.level] > rank[want as AccessLevel]) return { ok: false, reason: `${employee.displayName} has ${ACCESS_LABEL[acc.level]} on ${where} — more than the ${ACCESS_LABEL[want as AccessLevel]} needed (excessive access).` };
      return { ok: false, reason: `${employee.displayName}'s effective access to ${where} is ${ACCESS_LABEL[acc.level]}; ${ACCESS_LABEL[want as AccessLevel]} is needed.` };
    }
    case "drive_mapped": {
      const [employeeId, letterRaw, shareId] = a;
      const letter = `${letterRaw.replace(/:$/, "")}:`;
      const [employee, share] = await Promise.all([db.employee.findUnique({ where: { id: employeeId } }), db.fileShare.findUnique({ where: { id: shareId } })]);
      if (!employee || !share) return gone("employee or share");
      const { drivesFor, primaryDeviceFor } = await import("@/server/services/driveMapService");
      const device = await primaryDeviceFor(employeeId, db);
      const drive = (await drivesFor(employeeId, device?.id ?? null, db)).find((d) => d.letter === letter);
      if (!drive) return { ok: false, reason: `${employee.displayName} has no ${letter} drive applied${device ? ` on ${device.hostname}` : ""}.` };
      if (drive.shareId !== share.id) return { ok: false, reason: `${employee.displayName}'s ${letter} drive points at ${drive.uncPath}, which ${drive.shareId ? "is a different share" : `doesn't open (${drive.error})`}; it should open ${share.uncPath}.` };
      if (drive.status !== "OK") return { ok: false, reason: `${employee.displayName}'s ${letter} drive (${drive.uncPath}) is ${drive.status.toLowerCase()}: ${drive.detail ?? drive.error}` };
      if (a[3] === "PERSISTENT" && !drive.persistent) return { ok: false, reason: `${employee.displayName}'s ${letter} drive works now, but it isn't persistent: it will be gone again after the next sign-in.` };
      return { ok: true, reason: `${employee.displayName}'s ${letter} drive opens ${share.uncPath}.` };
    }
    case "dns_record_correct": {
      const r = await db.networkResource.findUnique({ where: { id: a[0] } });
      if (!r) return gone("server");
      return pass(!r.dnsRecordIp || r.dnsRecordIp === r.ipAddress, `The DNS A record for ${r.name} points at ${r.ipAddress}.`, `The DNS A record for ${r.name} points at ${r.dnsRecordIp}, but the server is at ${r.ipAddress}.`);
    }
    case "access_request_fulfilled": {
      const req = await db.accessRequest.findUnique({ where: { id: a[0] }, include: { employee: true, share: true } });
      if (!req) return gone("access request");
      if (!["APPROVED", "FULFILLED"].includes(req.status)) return { ok: false, reason: `The access request is ${req.status.replaceAll("_", " ").toLowerCase()}; access can only be granted after approval.` };
      const acc = await effectiveShareAccess(req.employeeId, req.shareId, db);
      const want = req.level as AccessLevel;
      const rank = { NONE: 0, READ: 1, MODIFY: 2, FULL_CONTROL: 3 } as const;
      if (acc.level === want) {
        // Verified the way the requester will use it: the share opens from their computer.
        const { primaryDeviceFor, probePath } = await import("@/server/services/driveMapService");
        const device = await primaryDeviceFor(req.employeeId, db);
        const reach = await probePath(req.share.uncPath, req.employeeId, device?.id ?? null, db);
        if (!reach.ok) return { ok: false, reason: `${req.employee.displayName} has ${ACCESS_LABEL[want]} on ${req.share.uncPath}, but it doesn't open from ${device?.hostname ?? "their computer"}: ${reach.error}` };
        return { ok: true, reason: `${req.employee.displayName} has the approved ${ACCESS_LABEL[want]} access to ${req.share.uncPath}, and it opens from ${device?.hostname ?? "their computer"}.` };
      }
      if (rank[acc.level] > rank[want]) return { ok: false, reason: `${req.employee.displayName} has ${ACCESS_LABEL[acc.level]} on ${req.share.uncPath} — more than the approved ${ACCESS_LABEL[want]}.` };
      return { ok: false, reason: `Approved, but ${req.employee.displayName}'s effective access to ${req.share.uncPath} is still ${ACCESS_LABEL[acc.level]}.` };
    }
    case "network_resource_online": {
      const r = await db.networkResource.findUnique({ where: { id: a[0] } });
      if (!r) return gone("network resource");
      return pass(r.status === "Online", `${r.name} is online.`, `${r.name} is ${r.status}.`);
    }
    case "software_removed": {
      const i = await db.softwareInstallation.findFirst({ where: { deviceId: a[0], appName: a[1], status: "SUCCEEDED" } });
      return pass(!i, `${a[1]} is no longer on this computer.`, `${a[1]} is still installed.`);
    }
    case "asset_holder": {
      const asset = await db.asset.findUnique({ where: { id: a[0] } });
      if (!asset) return gone("asset");
      return pass(asset.assignedEmployeeId === a[1], `${asset.assetTag} is assigned to the right person.`, `${asset.assetTag} is assigned to the wrong person.`);
    }
    case "ticket_not_escalated": {
      const t = await db.ticket.findUnique({ where: { id: a[0] } });
      if (!t) return gone("ticket");
      return pass(t.status !== "PENDING_VENDOR", `${t.number} isn't waiting on a vendor.`, `${t.number} is parked with a vendor it doesn't need.`);
    }
    default:
      return null;
  }
}

/** Why the primary user can't have this app yet (missing license / approval group), or null. */
export async function unmetSoftwareRequirement(
  app: { name: string; requiredLicenseSku: string | null; requiredGroupName: string | null },
  employeeId: string | null,
  db: Db = prisma
): Promise<string | null> {
  if (!app.requiredLicenseSku && !app.requiredGroupName) return null;
  if (!employeeId) return `${app.name} requires a licensed primary user, but the device has none.`;
  if (app.requiredLicenseSku) {
    const lic = await db.licenseAssignment.findFirst({ where: { employeeId, license: { skuName: app.requiredLicenseSku } } });
    if (!lic) return `${app.name} requires a ${app.requiredLicenseSku} license assigned to the device's primary user.`;
  }
  if (app.requiredGroupName) {
    const m = await db.groupMembership.findFirst({ where: { employeeId, group: { name: app.requiredGroupName } } });
    if (!m) return `${app.name} requires approval: the primary user must be a member of ${app.requiredGroupName}.`;
  }
  return null;
}
