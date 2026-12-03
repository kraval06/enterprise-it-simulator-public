/**
 * Test helper: performs the *real* fix for a generated ticket, condition by condition,
 * through the same service functions the consoles call (never by writing the fields the
 * validator reads). Used to prove every scenario is solvable, to exercise the automatic
 * Resolved → Closed lifecycle, and to put shared seeded state back after a test.
 */
import { revokeSessions, setEntraDeviceEnabled } from "../../src/server/services/entraAccessService";
import { setAccountExpiration } from "../../src/server/services/accountPolicyService";
import { checkForUpdates, installUpdates } from "../../src/server/services/windowsUpdateService";
import { onboardEmployee } from "../../src/server/services/onboardingService";
import { installDriverPackage, listDriverPackages, rollBackDriver, setDriverEnabled, updateDriver, uninstallDevice, scanForHardwareChanges } from "../../src/server/services/driverService";
import { catalogVersion } from "../../src/lib/driverCatalog";
import { prisma } from "../../src/lib/prisma";
import type { Operator } from "@prisma/client";
import { splitCheck, CORPORATE_DNS } from "../../src/server/services/resolutionValidator";
import { unlockAdAccount, setAdEnabled, resetAdPassword, setSignInBlocked } from "../../src/server/services/employeeService";
import {
  setNetworkAdapter,
  setDnsServers,
  setServiceStatus,
  syncDevice,
  enableBitlocker,
  setDomainJoined,
  rotateBitlockerKey,
  deployApp,
  restartDevice,
  setServiceStartType,
} from "../../src/server/services/deviceService";
import { setPrinterStatus, restartPrintSpooler } from "../../src/server/services/printerService";
import { checkOutAsset } from "../../src/server/services/assetService";
import { addGroupMember, removeGroupMember } from "../../src/server/services/groupService";
import { assignLicense } from "../../src/server/services/licenseService";
import { runCommand } from "../../src/server/services/commandService";
import { effectiveShareAccess, ACCESS_RANK, type AccessLevel } from "../../src/server/services/fileShareService";
import { DENY_GROUP } from "../../src/server/scenarios/referenceData";
import { moveToOU, setMfaRegistered, manualEntraSync } from "../../src/server/services/employeeService";
import { assignApp, assignRole } from "../../src/server/services/entraAccessService";
import { setPasswordNeverExpires } from "../../src/server/services/accountPolicyService";
import { enableMailboxArchive, removeMailboxForwarding, setMailboxDelegate, runMaintenance } from "../../src/server/services/deviceIssueService";
import { ISSUE_KINDS, REGISTRY_PROXY_PATH } from "../../src/lib/deviceIssues";
import { applyDeviceSetting, setRemoteDesktopEnabled } from "../../src/server/services/deviceSettingsService";
import { setUpdatesPaused } from "../../src/server/services/windowsUpdateService";
import { enrollInIntune, setPrimaryUser, setIpConfiguration } from "../../src/server/services/deviceService";
import { reconnectCable, replacePrinterSupply, runHardwareDiagnostics, createWorkOrder, recordDiagnosis, partsForWorkOrder, orderPart, receiveDueParts, reservePart, performOnSiteRepair, verifyRepair } from "../../src/server/services/hardwareService";
import { setRegistryValue } from "../../src/server/services/registryService";
import { linkGpoToOu, unlinkGpoFromOu } from "../../src/server/services/gpoService";
import { clearPrintQueue } from "../../src/server/services/printerService";
import { setLocalAdmin } from "../../src/server/services/localUserService";
import { applyInfraFix, renewCertificate, setInfraServiceRunning } from "../../src/server/services/infrastructureService";

import { solveShareCondition, grantShareLevel } from "./solveShares";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function solveCondition(kind: string, args: string[], actor: Operator) {
  switch (kind) {
    case "account_unlocked":
      await unlockAdAccount(args[0], actor);
      await setAdEnabled(args[0], true, actor);
      return;
    case "password_reset":
      await sleep(5); // the check compares against the ticket's epoch-ms
      await resetAdPassword(args[0], actor);
      return;
    case "entra_signin_allowed":
      await setSignInBlocked(args[0], false, actor);
      return;
    case "device_online":
      await setNetworkAdapter(args[0], { ethernetEnabled: true, wifiEnabled: true }, actor);
      return;
    case "dns_correct":
      await setDnsServers(args[0], CORPORATE_DNS, actor);
      return;
    case "service_running": {
      const [deviceId, name] = args;
      await setServiceStatus(deviceId, name, "Running", actor);
      const device = await prisma.device.findUnique({ where: { id: deviceId } });
      if (device?.intuneEnrolled) await syncDevice(deviceId, actor);
      return;
    }
    case "device_compliant": {
      const device = await prisma.device.findUniqueOrThrow({ where: { id: args[0] } });
      if (!device.encryptionEnabled) await enableBitlocker(device.id, actor);
      for (const svc of ["WinDefend", "MpsSvc"]) await setServiceStatus(device.id, svc, "Running", actor).catch(() => undefined);
      await syncDevice(device.id, actor);
      return;
    }
    case "printer_online": {
      const printer = await prisma.printer.findUniqueOrThrow({ where: { id: args[0] } });
      if (!printer.spoolerRunning) await restartPrintSpooler(printer.id, actor);
      if (printer.status !== "Online") await setPrinterStatus(printer.id, "Online", actor);
      return;
    }
    case "asset_assigned": {
      const spare = await prisma.asset.findFirstOrThrow({ where: { status: "IN_STORAGE", category: { in: ["LAPTOP", "DESKTOP"] } } });
      await checkOutAsset(spare.id, args[0], actor);
      return;
    }
    case "domain_joined":
      await setDomainJoined(args[0], true, actor);
      return;
    case "local_user_enabled": {
      const device = await prisma.device.findUniqueOrThrow({ where: { id: args[0] } });
      await runCommand(`Enable-LocalUser -Name ${args[1]}`, { actor, currentHostname: device.hostname });
      return;
    }
    case "firewall_rule_disabled": {
      const [deviceId, ...name] = args;
      const device = await prisma.device.findUniqueOrThrow({ where: { id: deviceId } });
      await runCommand(`Disable-NetFirewallRule -DisplayName "${name.join(":")}"`, { actor, currentHostname: device.hostname });
      return;
    }
    case "sessions_revoked":
      await revokeSessions(args[0], actor);
      return;
    case "entra_device_enabled":
      await setEntraDeviceEnabled(args[0], true, actor);
      return;
    case "system_files_healthy": {
      const device = await prisma.device.findUniqueOrThrow({ where: { id: args[0] } });
      const ctx = { actor, currentHostname: device.hostname };
      await runCommand("DISM /Online /Cleanup-Image /RestoreHealth", ctx);
      await runCommand("sfc /scannow", ctx);
      return;
    }
    case "driver_ok": {
      const d = await prisma.deviceDriver.findUniqueOrThrow({ where: { id: args[0] } });
      if (!d.enabled) {
        await setDriverEnabled(d.deviceId, d.id, true, actor);
      } else if (d.version === "Not installed") {
        const pkg = (await listDriverPackages(d.deviceId, d.id)).find((p) => p.compatible && !p.known);
        await installDriverPackage(d.deviceId, d.id, pkg!.id, actor);
      } else if (d.previousVersion) {
        await rollBackDriver(d.deviceId, d.id, actor);
      } else if (catalogVersion(d.instanceId, d.version)?.problemCode) {
        await updateDriver(d.deviceId, d.id, actor);
        await restartDevice(d.deviceId, actor);
      } else {
        await uninstallDevice(d.deviceId, d.id, false, actor);
        await scanForHardwareChanges(d.deviceId, actor);
      }
      return;
    }
    case "usb_storage_enabled": {
      const device = await prisma.device.findUniqueOrThrow({ where: { id: args[0] } });
      await runCommand("reg add HKLM\\SYSTEM\\CurrentControlSet\\Services\\USBSTOR /v Start /t REG_DWORD /d 3 /f", { actor, currentHostname: device.hostname });
      return;
    }
    case "service_not_disabled":
      await setServiceStartType(args[0], args[1], "Automatic", actor);
      return;
    case "onboarded": {
      const [firstName, lastName, departmentId, licenseId] = args;
      const laptop = await prisma.asset.findFirstOrThrow({ where: { category: "LAPTOP", status: "IN_STORAGE" }, orderBy: { assetTag: "asc" } });
      const r = await onboardEmployee({ firstName, lastName, jobTitle: "New Hire", departmentId, officeLocation: "Headquarters", phoneExtension: "x4000", licenseId, laptopAssetId: laptop.id, hostname: `NB-${lastName.slice(0, 6).toUpperCase()}${Date.now() % 10000}` }, actor);
      if (!r.ok) throw new Error(`onboarding failed: ${JSON.stringify(r.steps)}`);
      return;
    }
    case "account_not_expired":
      await setAccountExpiration(args[0], null, actor);
      return;
    case "updates_installed": {
      await setServiceStatus(args[0], "wuauserv", "Running", actor);
      await checkForUpdates(args[0], actor);
      await installUpdates(args[0], "all", actor);
      await restartDevice(args[0], actor);
      return;
    }
    case "bitlocker_key_rotated":
      await rotateBitlockerKey(args[0], actor);
      return;
    case "software_installed": {
      const [deviceId, appId] = args;
      const app = await prisma.softwareCatalogApp.findUniqueOrThrow({ where: { id: appId } });
      const device = await prisma.device.findUniqueOrThrow({ where: { id: deviceId } });
      const employeeId = device.assignedEmployeeId!;
      if (app.requiredLicenseSku) {
        const license = await prisma.license.findFirstOrThrow({ where: { skuName: app.requiredLicenseSku } });
        const has = await prisma.licenseAssignment.findUnique({ where: { employeeId_licenseId: { employeeId, licenseId: license.id } } });
        if (!has) await assignLicense(employeeId, license.id, actor);
      }
      if (app.requiredGroupName) {
        const group = await prisma.securityGroup.findUniqueOrThrow({ where: { name: app.requiredGroupName } });
        const member = await prisma.groupMembership.findFirst({ where: { groupId: group.id, employeeId } });
        if (!member) await addGroupMember(group.id, employeeId, actor);
      }
      await deployApp(deviceId, { appName: app.name, status: "SUCCEEDED" }, actor);
      return;
    }
    case "share_access": {
      const [employeeId, shareId, level] = args as [string, string, AccessLevel];
      const deny = await prisma.securityGroup.findUnique({ where: { name: DENY_GROUP } });
      if (deny && (await prisma.groupMembership.findFirst({ where: { groupId: deny.id, employeeId } }))) {
        await removeGroupMember(deny.id, employeeId, actor);
      }
      const access = await effectiveShareAccess(employeeId, shareId);
      if (ACCESS_RANK[access.level] < ACCESS_RANK[level]) await grantShareLevel(employeeId, shareId, level, actor);
      return;
    }
    case "password_not_expired":
      await resetAdPassword(args[0], actor);
      return;
    case "employee_in_ou":
      await moveToOU(args[0], args[1], actor);
      return;
    case "group_member":
      await addGroupMember(args[1], args[0], actor);
      return;
    case "not_group_member":
      await removeGroupMember(args[1], args[0], actor);
      return;
    case "mfa_registered":
      await setMfaRegistered(args[0], true, actor);
      return;
    case "entra_synced":
      await manualEntraSync(args[0], actor);
      return;
    case "license_assigned":
      await assignLicense(args[0], args[1], actor);
      return;
    case "app_access":
      await assignApp(args[1], { employeeId: args[0] }, actor);
      return;
    case "entra_role":
      await assignRole(args[0], args[1], actor);
      return;
    case "password_policy_enforced":
      await setPasswordNeverExpires(args[0], false, actor);
      return;
    case "mailbox_has_space":
      await enableMailboxArchive(args[0], actor);
      return;
    case "mailbox_no_forwarding":
      await removeMailboxForwarding(args[0], actor);
      return;
    case "mailbox_delegate":
      await setMailboxDelegate(args[0], args[1], true, actor);
      return;
    case "issue_cleared":
      await runMaintenance(args[0], ISSUE_KINDS[args[1]].op, actor);
      return;
    case "display_resolution":
      await applyDeviceSetting(args[0], { action: "display", resolution: args[1].replaceAll("_", " ") }, actor);
      return;
    case "night_light_off":
      await applyDeviceSetting(args[0], { action: "display", nightLight: false }, actor);
      return;
    case "bluetooth_on":
      await applyDeviceSetting(args[0], { action: "bluetooth", enabled: true }, actor);
      return;
    case "updates_not_paused":
      await setUpdatesPaused(args[0], null, actor);
      return;
    case "intune_enrolled":
      await enrollInIntune(args[0], actor);
      return;
    case "checked_in_since":
      await sleep(5);
      await syncDevice(args[0], actor);
      return;
    case "encryption_enabled":
      await enableBitlocker(args[0], actor);
      return;
    case "primary_user":
      await setPrimaryUser(args[0], args[1], actor);
      return;
    case "ip_dhcp":
      await setIpConfiguration(args[0], { mode: "dhcp" }, actor);
      return;
    case "cable_connected":
      await reconnectCable(args[0], actor);
      return;
    case "proxy_disabled":
      await setRegistryValue(args[0], REGISTRY_PROXY_PATH, "ProxyEnable", "REG_DWORD", "0", actor);
      return;
    case "gpo_linked":
      await linkGpoToOu(args[0], args[1], actor);
      return;
    case "gpo_not_linked":
      await unlinkGpoFromOu(args[0], args[1], actor);
      return;
    case "print_queue_clear":
      await clearPrintQueue(args[0], actor);
      return;
    case "printer_consumables_ok": {
      const p = await prisma.printer.findUniqueOrThrow({ where: { id: args[0] } });
      await replacePrinterSupply(p.id, p.consumablesStatus === "Low Toner" ? "toner" : "fuser", actor);
      return;
    }
    case "default_printer":
      await applyDeviceSetting(args[0], { action: "printer-default", printerId: args[1] }, actor);
      return;
    case "printer_connected":
      await applyDeviceSetting(args[0], { action: "printer-add", printerId: args[1] }, actor);
      return;
    case "remote_desktop_enabled":
      await setRemoteDesktopEnabled(args[0], true, actor);
      return;
    case "local_admin":
      await setLocalAdmin(args[0], args[1], true, actor);
      return;
    case "not_local_admin":
      await setLocalAdmin(args[0], args[1], false, actor);
      return;
    case "component_ok":
      await repairComponent(args[0], args[1], actor);
      return;
    case "repair_verified":
      return; // completed by component_ok's work order
    case "infra_service_running": {
      const r = await prisma.networkResource.findUniqueOrThrow({ where: { id: args[0] }, include: { services: { where: { name: args[1] } } } });
      const svc = r.services[0];
      if (svc.blockerFix) await applyInfraFix(r.id, svc.blockerFix, actor);
      await setInfraServiceRunning(svc.id, true, actor);
      return;
    }
    case "infra_cert_valid": {
      const c = await prisma.infraCertificate.findUniqueOrThrow({ where: { resourceId_name: { resourceId: args[0], name: args[1] } } });
      await renewCertificate(c.id, actor);
      return;
    }
    case "share_reachable":
    case "share_writable":
    case "folder_access":
    case "drive_mapped":
    case "dns_record_correct":
    case "network_resource_online":
    case "access_request_fulfilled":
      await solveShareCondition(kind, args, actor);
      return;
    default:
      throw new Error(`solveCondition: no solver for ${kind}`);
  }
}

/** The full repair: diagnostics, work order, part, on-site, verification. */
export async function repairComponent(deviceId: string, kind: string, actor: Operator) {
  const before = await prisma.deviceComponent.findUniqueOrThrow({ where: { deviceId_kind: { deviceId, kind } } });
  const dust = JSON.parse(before.metricsJson).dustBuildup === true;
  await runHardwareDiagnostics(deviceId, actor);
  const wo = await createWorkOrder({ deviceId, componentKind: kind, repairType: dust ? "SERVICE" : "REPLACE", faultDescription: "Diagnosed from the ticket" }, actor);
  await recordDiagnosis(wo.id, "Confirmed by diagnostics", actor);
  if (!dust) {
    const parts = await partsForWorkOrder(wo.id);
    let part = parts.find((p) => p.fits && p.available > 0);
    if (!part) {
      // Out of stock: the delivery is a real wait in the app; here it arrives immediately.
      const target = parts.find((p) => p.fits);
      if (!target) throw new Error(`No compatible part exists for ${kind} on this model`);
      await orderPart(target.id, actor);
      await receiveDueParts(new Date(Date.now() + 3_600_000));
      part = (await partsForWorkOrder(wo.id)).find((p) => p.id === target.id)!;
    }
    await reservePart(wo.id, part.id, actor);
  }
  await performOnSiteRepair(wo.id, actor);
  const result = await verifyRepair(wo.id, actor);
  if (!result.passed) throw new Error(result.message);
}

export async function solveTicket(ticket: { resolutionCheck: string | null }, actor: Operator) {
  if (!ticket.resolutionCheck) return;
  // A disabled service has to be re-enabled before it can be started.
  const conditions = splitCheck(ticket.resolutionCheck).sort((a, b) => Number(b.kind === "service_not_disabled") - Number(a.kind === "service_not_disabled"));
  for (const c of conditions) await solveCondition(c.kind, c.args, actor);
}
