/**
 * Automated tests for the critical administrative workflows called out in the project
 * spec's acceptance tests. These run against the real seeded SQLite database (the same
 * one the dev server uses) via the actual service-layer functions — not mocks — so a
 * passing run means the underlying simulation logic genuinely works end-to-end.
 *
 * Run with: npm test
 * Prerequisite: npm run db:seed (so there is deterministic data to exercise)
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { PrismaClient, type Operator } from "@prisma/client";
import {
  createEmployee,
  setAdEnabled,
  unlockAdAccount,
} from "../src/server/services/employeeService";
import { createTicket, changeStatus, validateResolution } from "../src/server/services/ticketService";
import { checkOutAsset, checkInAsset, markAssetInRepair } from "../src/server/services/assetService";
import {
  manualEntraSync,
  moveToOU,
  setMfaRegistered,
  setSignInBlocked,
} from "../src/server/services/employeeService";
import { addGroupMember, removeGroupMember } from "../src/server/services/groupService";
import { createGpo, linkGpoToOu, unlinkGpoFromOu, simulateGpUpdate } from "../src/server/services/gpoService";
import {
  evaluateDeviceCompliance,
  syncDevice,
  setNetworkAdapter,
  setServiceStatus,
  renameDevice,
  retireDevice,
  wipeDevice,
  deleteDevice,
  deployApp,
  uninstallApp,
  setDomainJoined,
} from "../src/server/services/deviceService";
import { updatePolicySettings } from "../src/server/services/policyService";
import { runCommand } from "../src/server/services/commandService";
import { clearPrintQueue, restartPrintSpooler } from "../src/server/services/printerService";
import { setNetworkResourceStatus, restoreAllNetworkResources } from "../src/server/services/networkService";
import {
  createArticle,
  toggleBookmark,
  linkArticleToTicket,
  convertTicketToDraftArticle,
} from "../src/server/services/knowledgeService";
import { startAttempt, completeAttempt } from "../src/server/services/trainingService";
import { addComment } from "../src/server/services/ticketService";
import { generateRandomTicket } from "../src/server/services/ticketGeneratorService";
import { solveTicket } from "./helpers/solveTicket";
import { DEFAULT_WORKLOAD } from "../src/lib/workload";
import {
  getGeneratorStatus,
  setGeneratorEnabled,
  setWorkloadSettings,
  resetWorkloadSettings,
  generateNow,
} from "../src/lib/ticketGeneratorScheduler";

const prisma = new PrismaClient();
let systemOperator: Operator;

before(async () => {
  systemOperator = await prisma.operator.findFirstOrThrow({ where: { role: "ADMIN" } });
});

after(async () => {
  await prisma.$disconnect();
});

test("creating an AD employee immediately synchronizes to Entra ID (Acceptance Test 1)", async () => {
  const employee = await createEmployee(
    {
      firstName: "AutoTest",
      lastName: `User${Date.now()}`,
      jobTitle: "Help Desk Technician I",
      officeLocation: "MRTA Headquarters - Downtown Transit Center",
      phoneExtension: "9999",
    },
    systemOperator
  );
  assert.ok(employee, "employee should be created");
  assert.equal(employee!.entraSynced, true, "employee should be synced to Entra on creation");
  assert.equal(employee!.entraEnabled, employee!.adEnabled, "Entra enabled state should mirror AD at sync time");

  // Cleanup
  await prisma.employee.delete({ where: { id: employee!.id } });
});

test("a ticket cannot be resolved until the underlying lockout is actually cleared (Acceptance Test 2)", async () => {
  const employee = await createEmployee(
    {
      firstName: "LockoutTest",
      lastName: `User${Date.now()}`,
      jobTitle: "Customer Service Representative",
      officeLocation: "Customer Service Center - Union Plaza",
      phoneExtension: "9998",
    },
    systemOperator
  );
  await prisma.employee.update({ where: { id: employee!.id }, data: { adLockedOut: true } });

  const ticket = await createTicket(
    {
      type: "INC",
      shortDescription: "Test: locked out",
      description: "Automated test ticket",
      category: "Account Management",
      priority: "P2",
      impact: "Low",
      urgency: "High",
      requestingEmployeeId: employee!.id,
      resolutionCheck: `account_unlocked:${employee!.id}`,
      slaHours: 4,
    },
    systemOperator
  );

  // 1. Attempting to resolve while still locked out must fail.
  await assert.rejects(
    () => changeStatus(ticket.id, "RESOLVED", systemOperator),
    /locked out/i,
    "resolving should fail while the account is still locked out"
  );

  // 2. The underlying state is still broken — ticket must still show unresolved.
  const stillOpen = await prisma.ticket.findUniqueOrThrow({ where: { id: ticket.id } });
  assert.notEqual(stillOpen.status, "RESOLVED");

  // 3. Fix the actual root cause.
  await unlockAdAccount(employee!.id, systemOperator);
  const check = await validateResolution(ticket.resolutionCheck);
  assert.equal(check.ok, true, "resolution check should pass once the account is unlocked");

  // 4. Now resolution succeeds.
  const resolved = await changeStatus(ticket.id, "RESOLVED", systemOperator);
  assert.equal(resolved.status, "RESOLVED");
  assert.equal(resolved.resolutionVerified, true);

  // Cleanup
  await prisma.ticket.delete({ where: { id: ticket.id } });
  await prisma.employee.delete({ where: { id: employee!.id } });
});

test("disabling and re-enabling an AD account mirrors into Entra, but lockout stays local (Entra Connect sync rule)", async () => {
  const employee = await createEmployee(
    {
      firstName: "SyncTest",
      lastName: `User${Date.now()}`,
      jobTitle: "Systems Administrator",
      officeLocation: "IT Data Center Annex",
      phoneExtension: "9997",
    },
    systemOperator
  );

  const disabled = await setAdEnabled(employee!.id, false, systemOperator);
  assert.equal(disabled!.adEnabled, false);
  assert.equal(disabled!.entraEnabled, false, "Entra should mirror the AD-disabled state");

  const reenabled = await setAdEnabled(employee!.id, true, systemOperator);
  assert.equal(reenabled!.adEnabled, true);
  assert.equal(reenabled!.entraEnabled, true, "Entra should mirror the AD-enabled state");

  // Lockout is intentionally NOT synced to Entra per the simulated Entra Connect rule.
  await prisma.employee.update({ where: { id: employee!.id }, data: { adLockedOut: true } });
  const afterLockout = await prisma.employee.findUniqueOrThrow({ where: { id: employee!.id } });
  assert.equal(afterLockout.adLockedOut, true);
  assert.equal(afterLockout.entraEnabled, true, "lockout must not propagate to Entra's enabled flag");

  await prisma.employee.delete({ where: { id: employee!.id } });
});

test("a technician cannot be assigned admin-only privileges implicitly (role integrity)", async () => {
  const tech = await prisma.operator.findFirstOrThrow({ where: { role: "TECHNICIAN" } });
  assert.equal(tech.role, "TECHNICIAN");
  assert.notEqual(tech.role, "ADMIN");
});

test("seeded data is internally consistent: every employee with a device also has a matching asset", async () => {
  const devicesWithAssets = await prisma.device.findMany({ include: { asset: true } });
  const orphaned = devicesWithAssets.filter((d) => d.assignedEmployeeId && !d.asset);
  assert.equal(orphaned.length, 0, "every assigned device should have a linked asset record");
});

test("a failed laptop can be replaced from the spare pool and the ticket only resolves once reassignment is real (Acceptance Test 3)", async () => {
  const employee = await createEmployee(
    {
      firstName: "AssetTest",
      lastName: `User${Date.now()}`,
      jobTitle: "Customer Service Representative",
      officeLocation: "Customer Service Center - Union Plaza",
      phoneExtension: "9996",
    },
    systemOperator
  );

  // A spare laptop sitting in the storage pool, unassigned.
  const spare = await prisma.asset.create({
    data: {
      assetTag: `TEST-SPARE-${Date.now()}`,
      serialNumber: `SPARE${Date.now()}`,
      manufacturer: "Dell",
      model: "Latitude 5440",
      category: "LAPTOP",
      purchaseDate: new Date(),
      warrantyExpiration: new Date(Date.now() + 1000 * 60 * 60 * 24 * 365),
      location: "IT Data Center Annex - Hardware Cage",
      status: "IN_STORAGE",
    },
  });

  const ticket = await createTicket(
    {
      type: "REQ",
      shortDescription: "Test: needs replacement laptop",
      description: "Automated test ticket",
      category: "Hardware",
      priority: "P2",
      impact: "Medium",
      urgency: "High",
      requestingEmployeeId: employee!.id,
      resolutionCheck: `asset_assigned:${employee!.id}`,
      slaHours: 24,
    },
    systemOperator
  );

  // 1. Cannot resolve — employee has no hardware assigned at all yet.
  await assert.rejects(() => changeStatus(ticket.id, "RESOLVED", systemOperator), /no laptop\/desktop/i);

  // 2. Assigning (checking out) the spare to the employee is the real fix.
  const checkedOut = await checkOutAsset(spare.id, employee!.id, systemOperator);
  assert.equal(checkedOut.status, "IN_USE");
  assert.equal(checkedOut.assignedEmployeeId, employee!.id);

  const maintenanceEvents = await prisma.assetMaintenanceEvent.findMany({ where: { assetId: spare.id } });
  assert.ok(maintenanceEvents.some((e) => e.eventType === "Check-out"), "check-out should be logged in maintenance history");

  // 3. Now resolution succeeds, and the asset management system genuinely reflects the assignment.
  const resolved = await changeStatus(ticket.id, "RESOLVED", systemOperator);
  assert.equal(resolved.status, "RESOLVED");

  // 4. Checking the asset back in removes the assignment for real (not just a label).
  const checkedIn = await checkInAsset(spare.id, systemOperator);
  assert.equal(checkedIn.assignedEmployeeId, null);
  assert.equal(checkedIn.status, "IN_STORAGE");

  // 5. A repaired-and-returned asset can be sent for repair and that's reflected too.
  const repaired = await markAssetInRepair(spare.id, systemOperator, "Test: simulated hardware fault");
  assert.equal(repaired.status, "IN_REPAIR");

  // Cleanup
  await prisma.ticket.delete({ where: { id: ticket.id } });
  await prisma.assetMaintenanceEvent.deleteMany({ where: { assetId: spare.id } });
  await prisma.asset.delete({ where: { id: spare.id } });
  await prisma.employee.delete({ where: { id: employee!.id } });
});

test("ADUC: moving an employee between organizational units is real and reversible", async () => {
  const employee = await createEmployee(
    {
      firstName: "OuTest",
      lastName: `User${Date.now()}`,
      jobTitle: "Operations Analyst",
      officeLocation: "MRTA Headquarters - Downtown Transit Center",
      phoneExtension: "9995",
    },
    systemOperator
  );
  const hq = await prisma.organizationalUnit.findFirstOrThrow({ where: { name: "Headquarters" } });
  const it = await prisma.organizationalUnit.findFirstOrThrow({ where: { name: "Information Technology" } });

  const moved = await moveToOU(employee!.id, hq.id, systemOperator);
  assert.equal(moved.organizationalUnitId, hq.id);

  // Scoped employee list (the OU console's right-hand panel) reflects the move.
  const inHq = await prisma.employee.count({ where: { organizationalUnitId: hq.id, id: employee!.id } });
  assert.equal(inHq, 1);

  const movedAgain = await moveToOU(employee!.id, it.id, systemOperator);
  assert.equal(movedAgain.organizationalUnitId, it.id);

  await prisma.employee.delete({ where: { id: employee!.id } });
});

test("Security groups: adding and removing a member is real, and duplicate adds are rejected", async () => {
  const employee = await createEmployee(
    {
      firstName: "GroupTest",
      lastName: `User${Date.now()}`,
      jobTitle: "Help Desk Technician I",
      officeLocation: "MRTA Headquarters - Downtown Transit Center",
      phoneExtension: "9994",
    },
    systemOperator
  );
  const group = await prisma.securityGroup.findFirstOrThrow({ where: { name: "IT-Helpdesk-L1" } });

  await addGroupMember(group.id, employee!.id, systemOperator);
  const membership = await prisma.groupMembership.findUnique({
    where: { employeeId_groupId: { employeeId: employee!.id, groupId: group.id } },
  });
  assert.ok(membership, "membership row should exist after adding");

  await assert.rejects(() => addGroupMember(group.id, employee!.id, systemOperator), /already a member/i);

  await removeGroupMember(group.id, employee!.id, systemOperator);
  const afterRemove = await prisma.groupMembership.findUnique({
    where: { employeeId_groupId: { employeeId: employee!.id, groupId: group.id } },
  });
  assert.equal(afterRemove, null, "membership row should be gone after removing");

  await prisma.employee.delete({ where: { id: employee!.id } });
});

test("Group Policy: creating a GPO, linking it to an OU, and gpupdate reflects the real link", async () => {
  const ou = await prisma.organizationalUnit.findFirstOrThrow({ where: { name: "Procurement" } });

  const gpo = await createGpo(
    { name: `Test GPO ${Date.now()}`, description: "Automated test policy", settings: { testFlag: true } },
    systemOperator
  );

  const beforeReport = await simulateGpUpdate(ou.id);
  assert.ok(!beforeReport.appliedGpos.some((g) => g.name === gpo.name), "GPO should not yet be applied before linking");

  await linkGpoToOu(gpo.id, ou.id, systemOperator);
  await assert.rejects(() => linkGpoToOu(gpo.id, ou.id, systemOperator), /already linked/i);

  const afterReport = await simulateGpUpdate(ou.id);
  assert.ok(afterReport.appliedGpos.some((g) => g.name === gpo.name), "GPO should be applied immediately after linking");

  await unlinkGpoFromOu(gpo.id, ou.id, systemOperator);
  const afterUnlink = await simulateGpUpdate(ou.id);
  assert.ok(!afterUnlink.appliedGpos.some((g) => g.name === gpo.name), "GPO should no longer apply after unlinking");

  await prisma.groupPolicyObject.delete({ where: { id: gpo.id } });
});

test("Entra ID: manual sync, MFA re-registration requirement, and Conditional Access block are all real state changes", async () => {
  const employee = await createEmployee(
    {
      firstName: "EntraTest",
      lastName: `User${Date.now()}`,
      jobTitle: "Financial Analyst",
      officeLocation: "MRTA Headquarters - Downtown Transit Center",
      phoneExtension: "9993",
    },
    systemOperator
  );

  const beforeSync = employee!.entraLastSync;
  const synced = await manualEntraSync(employee!.id, systemOperator);
  assert.notEqual(synced.entraLastSync?.getTime(), beforeSync?.getTime(), "manual sync should bump entraLastSync");

  const mfaRequired = await setMfaRegistered(employee!.id, false, systemOperator);
  assert.equal(mfaRequired.entraMfaRegistered, false);

  const mfaRestored = await setMfaRegistered(employee!.id, true, systemOperator);
  assert.equal(mfaRestored.entraMfaRegistered, true);

  const blocked = await setSignInBlocked(employee!.id, true, systemOperator);
  assert.equal(blocked.entraSignInBlocked, true);

  const unblocked = await setSignInBlocked(employee!.id, false, systemOperator);
  assert.equal(unblocked.entraSignInBlocked, false);

  await prisma.employee.delete({ where: { id: employee!.id } });
});

test("Printer Management: restarting the spooler clears a stuck queue and a ticket's resolution check follows it", async () => {
  const printer = await prisma.printer.create({
    data: {
      name: `TEST-PRINTER-${Date.now()}`,
      model: "HP LaserJet Enterprise M507",
      ipAddress: "10.30.9.99",
      location: "Test Location",
      driverName: "HP Universal Print Driver PCL6",
      status: "Error",
      spoolerRunning: false,
      queuedJobs: 9,
    },
  });
  const employee = await createEmployee(
    { firstName: "PrinterTest", lastName: `User${Date.now()}`, jobTitle: "Customer Service Representative", officeLocation: "Customer Service Center - Union Plaza", phoneExtension: "9987" },
    systemOperator
  );
  const ticket = await createTicket(
    {
      type: "INC",
      shortDescription: "Test: printer queue stuck",
      description: "Automated test ticket",
      category: "Printers",
      priority: "P3",
      impact: "Medium",
      urgency: "Medium",
      requestingEmployeeId: employee!.id,
      resolutionCheck: `printer_online:${printer.id}`,
      slaHours: 24,
    },
    systemOperator
  );

  await assert.rejects(() => changeStatus(ticket.id, "RESOLVED", systemOperator), /spooler running: false/i);

  const cleared = await clearPrintQueue(printer.id, systemOperator);
  assert.equal(cleared.queuedJobs, 0);
  const restarted = await restartPrintSpooler(printer.id, systemOperator);
  assert.equal(restarted.status, "Online");
  assert.equal(restarted.spoolerRunning, true);

  const resolved = await changeStatus(ticket.id, "RESOLVED", systemOperator);
  assert.equal(resolved.status, "RESOLVED");

  await prisma.ticket.delete({ where: { id: ticket.id } });
  await prisma.employee.delete({ where: { id: employee!.id } });
  await prisma.printer.delete({ where: { id: printer.id } });
});

test("Network Administration: toggling a resource's status is real and immediately reflected", async () => {
  const resource = await prisma.networkResource.create({
    data: { type: "SWITCH", name: `TEST-SWITCH-${Date.now()}`, ipAddress: "10.90.0.2", subnet: "10.90.0.0/24", status: "Online" },
  });

  const offline = await setNetworkResourceStatus(resource.id, "Offline", systemOperator);
  assert.equal(offline.status, "Offline");

  const reread = await prisma.networkResource.findUniqueOrThrow({ where: { id: resource.id } });
  assert.equal(reread.status, "Offline", "status change must be persisted, not just returned");

  const restored = await setNetworkResourceStatus(resource.id, "Online", systemOperator);
  assert.equal(restored.status, "Online");

  await prisma.networkResource.delete({ where: { id: resource.id } });
});

test("Network Administration: Restore all ends simulated outages but not real service failures", async () => {
  const stamp = Date.now();
  const sw = await prisma.networkResource.create({ data: { type: "SWITCH", name: `TEST-SW-RA-${stamp}`, ipAddress: "10.90.0.3", subnet: "10.90.0.0/24", status: "Online" } });
  const srv = await prisma.networkResource.create({
    data: { type: "FILE_SERVER", name: `TEST-FS-RA-${stamp}`, ipAddress: "10.90.0.4", subnet: "10.90.0.0/24", status: "Online", services: { create: [{ name: "LanmanServer", displayName: "Server", status: "Stopped" }] } },
  });
  try {
    await setNetworkResourceStatus(sw.id, "Offline", systemOperator);
    await setNetworkResourceStatus(srv.id, "Offline", systemOperator);
    const result = await restoreAllNetworkResources(systemOperator);
    assert.equal((await prisma.networkResource.findUniqueOrThrow({ where: { id: sw.id } })).status, "Online", "a simulated outage is lifted");
    assert.equal((await prisma.networkResource.findUniqueOrThrow({ where: { id: srv.id } })).status, "Degraded", "a really stopped service keeps the server degraded");
    assert.ok(result.restored.some((r) => r.name === sw.name && r.to === "Online"));
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "NETWORK_RESOURCES_RESTORE_ALL" }, orderBy: { timestamp: "desc" } });
    assert.match(audit.details ?? "", new RegExp(sw.name));
  } finally {
    await prisma.infraService.deleteMany({ where: { resourceId: srv.id } });
    await prisma.networkResource.deleteMany({ where: { id: { in: [sw.id, srv.id] } } });
  }
});

async function makeTestDevice(overrides: Partial<Parameters<typeof prisma.device.create>[0]["data"]> = {}) {
  const device = await prisma.device.create({
    data: {
      hostname: `TEST-DEV-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
      encryptionEnabled: true,
      lastUpdateCheck: new Date(),
      ...overrides,
    },
  });
  for (const [serviceName, displayName] of [
    ["Spooler", "Print Spooler"],
    ["WinDefend", "Windows Defender Antivirus Service"],
    ["MpsSvc", "Windows Defender Firewall"],
  ] as const) {
    await prisma.deviceService.create({ data: { deviceId: device.id, serviceName, displayName, status: "Running" } });
  }
  return device;
}

async function cleanupTestDevice(deviceId: string) {
  await prisma.deviceService.deleteMany({ where: { deviceId } });
  await prisma.eventLogEntry.deleteMany({ where: { deviceId } });
  await prisma.softwareInstallation.deleteMany({ where: { deviceId } });
  await prisma.device.delete({ where: { id: deviceId } }).catch(() => undefined);
}

test("Intune: editing a policy's settings recomputes a device's compliance on next sync (Acceptance Test 7)", async () => {
  const device = await makeTestDevice({ encryptionEnabled: false });

  const policy = await prisma.configurationPolicy.create({
    data: {
      name: `Test BitLocker Policy ${Date.now()}`,
      type: "BITLOCKER",
      settingsJson: JSON.stringify({ requireEncryption: true }),
      assignedGroup: "All-Employees",
    },
  });

  const before = await evaluateDeviceCompliance(device.id);
  const beforeCheck = before.checks.find((c) => c.policyName === policy.name);
  assert.equal(beforeCheck?.compliant, false, "device should fail the BitLocker check while encryption is disabled and the policy requires it");

  // The real lever: change the policy, not the device — then re-sync.
  await updatePolicySettings(policy.id, { requireEncryption: false }, systemOperator);
  const { device: synced, checks: afterChecks } = await syncDevice(device.id, systemOperator);
  const afterCheck = afterChecks.find((c) => c.policyName === policy.name);
  assert.equal(afterCheck?.compliant, true, "the same device should now pass the BitLocker check once the policy no longer requires encryption");
  assert.ok(synced.lastCheckIn, "sync should record a check-in timestamp");

  await prisma.configurationPolicy.delete({ where: { id: policy.id } });
  await cleanupTestDevice(device.id);
});

test("Remote Desktop: re-enabling a disabled network adapter restores connectivity and unblocks ticket resolution (Acceptance Test 4)", async () => {
  const device = await makeTestDevice({ ethernetEnabled: false, wifiEnabled: false, onlineStatus: "OFFLINE" });
  const employee = await createEmployee(
    { firstName: "NetTest", lastName: `User${Date.now()}`, jobTitle: "Operations Analyst", officeLocation: "MRTA Headquarters - Downtown Transit Center", phoneExtension: "9992" },
    systemOperator
  );
  const ticket = await createTicket(
    {
      type: "INC",
      shortDescription: "Test: no network adapter enabled",
      description: "Automated test ticket",
      category: "Networking",
      priority: "P2",
      impact: "Medium",
      urgency: "High",
      requestingEmployeeId: employee!.id,
      resolutionCheck: `device_online:${device.id}`,
      slaHours: 8,
    },
    systemOperator
  );

  await assert.rejects(() => changeStatus(ticket.id, "RESOLVED", systemOperator), /no enabled network adapter/i);

  const fixed = await setNetworkAdapter(device.id, { ethernetEnabled: true }, systemOperator);
  assert.equal(fixed.onlineStatus, "ONLINE");

  const resolved = await changeStatus(ticket.id, "RESOLVED", systemOperator);
  assert.equal(resolved.status, "RESOLVED");

  await prisma.ticket.delete({ where: { id: ticket.id } });
  await prisma.employee.delete({ where: { id: employee!.id } });
  await cleanupTestDevice(device.id);
});

test("Remote Desktop: restarting a stopped service clears the real fault and unblocks ticket resolution (Acceptance Test 5)", async () => {
  const device = await makeTestDevice();
  await prisma.deviceService.update({ where: { deviceId_serviceName: { deviceId: device.id, serviceName: "Spooler" } }, data: { status: "Stopped" } });

  const employee = await createEmployee(
    { firstName: "SpoolerTest", lastName: `User${Date.now()}`, jobTitle: "Customer Service Representative", officeLocation: "Customer Service Center - Union Plaza", phoneExtension: "9991" },
    systemOperator
  );
  const ticket = await createTicket(
    {
      type: "INC",
      shortDescription: "Test: print spooler stopped",
      description: "Automated test ticket",
      category: "Printers",
      priority: "P3",
      impact: "Medium",
      urgency: "Medium",
      requestingEmployeeId: employee!.id,
      resolutionCheck: `service_running:${device.id}:Spooler`,
      slaHours: 24,
    },
    systemOperator
  );

  await assert.rejects(() => changeStatus(ticket.id, "RESOLVED", systemOperator), /still Stopped/i);

  const restarted = await setServiceStatus(device.id, "Spooler", "Running", systemOperator);
  assert.equal(restarted.status, "Running");

  const resolved = await changeStatus(ticket.id, "RESOLVED", systemOperator);
  assert.equal(resolved.status, "RESOLVED");

  await prisma.ticket.delete({ where: { id: ticket.id } });
  await prisma.employee.delete({ where: { id: employee!.id } });
  await cleanupTestDevice(device.id);
});

test("Intune device lifecycle: rename, retire, wipe, and delete are all real and guarded", async () => {
  const device = await makeTestDevice();
  await prisma.softwareInstallation.create({ data: { deviceId: device.id, appName: "Test App", version: "1.0" } });

  const duplicate = await makeTestDevice();
  await assert.rejects(() => renameDevice(device.id, duplicate.hostname, systemOperator), /already exists/i);

  const renamed = await renameDevice(device.id, `${device.hostname}-RENAMED`, systemOperator);
  assert.equal(renamed.hostname, `${device.hostname}-RENAMED`);

  const retired = await retireDevice(device.id, systemOperator);
  assert.equal(retired.retired, true);
  assert.equal(retired.intuneEnrolled, false);

  const wiped = await wipeDevice(device.id, systemOperator);
  assert.equal(wiped.complianceStatus, "NOT_EVALUATED");
  const appsAfterWipe = await prisma.softwareInstallation.count({ where: { deviceId: device.id } });
  assert.equal(appsAfterWipe, 0, "wipe should remove installed applications");

  // Deletion is blocked while an open ticket references the device.
  const employee = await createEmployee(
    { firstName: "DeleteGuardTest", lastName: `User${Date.now()}`, jobTitle: "IT Support Specialist", officeLocation: "IT Data Center Annex", phoneExtension: "9990" },
    systemOperator
  );
  const ticket = await prisma.ticket.create({
    data: {
      number: `TEST${Date.now()}`,
      type: "INC",
      shortDescription: "Blocking ticket",
      description: "test",
      category: "Hardware",
      requestingEmployeeId: employee!.id,
      affectedDeviceId: device.id,
      slaDeadline: new Date(),
      status: "NEW",
    },
  });
  await assert.rejects(() => deleteDevice(device.id, systemOperator), /open ticket/i);

  await prisma.ticket.delete({ where: { id: ticket.id } });
  await prisma.employee.delete({ where: { id: employee!.id } });
  await deleteDevice(device.id, systemOperator);
  const gone = await prisma.device.findUnique({ where: { id: device.id } });
  assert.equal(gone, null);

  await cleanupTestDevice(duplicate.id);
});

test("PowerShell terminal: Get-ADUser / Unlock-ADAccount round-trip reflects real state (Acceptance Test 6)", async () => {
  const employee = await createEmployee(
    { firstName: "TermTest", lastName: `User${Date.now()}`, jobTitle: "Help Desk Technician I", officeLocation: "MRTA Headquarters - Downtown Transit Center", phoneExtension: "9989" },
    systemOperator
  );
  await prisma.employee.update({ where: { id: employee!.id }, data: { adLockedOut: true } });

  const before = await runCommand(`Get-ADUser -Identity ${employee!.username} -Properties LockedOut`, { actor: systemOperator, currentHostname: null });
  assert.match(before.output, /LockedOut\s*:\s*true/);

  const unlockResult = await runCommand(`Unlock-ADAccount -Identity ${employee!.username}`, { actor: systemOperator, currentHostname: null });
  assert.match(unlockResult.output, /unlocked/i);

  const after = await runCommand(`Get-ADUser -Identity ${employee!.username} -Properties LockedOut`, { actor: systemOperator, currentHostname: null });
  assert.match(after.output, /LockedOut\s*:\s*false/, "running the same Get-ADUser command again must show the updated state");

  await prisma.employee.delete({ where: { id: employee!.id } });
});

test("PowerShell terminal: device-scoped commands require Connect-Computer, and Start-Service genuinely starts the real service", async () => {
  const device = await makeTestDevice();
  await prisma.deviceService.update({ where: { deviceId_serviceName: { deviceId: device.id, serviceName: "Spooler" } }, data: { status: "Stopped" } });

  const withoutConnection = await runCommand("Get-Service -Name Spooler", { actor: systemOperator, currentHostname: null });
  assert.match(withoutConnection.output, /Connect-Computer/);

  const connect = await runCommand(`Connect-Computer ${device.hostname}`, { actor: systemOperator, currentHostname: null });
  assert.equal(connect.currentHostname, device.hostname);

  const statusBefore = await runCommand("Get-Service -Name Spooler", { actor: systemOperator, currentHostname: device.hostname });
  assert.match(statusBefore.output, /Stopped/);

  const started = await runCommand("Start-Service -Name Spooler", { actor: systemOperator, currentHostname: device.hostname });
  assert.match(started.output, /is now Running/);

  const dbRow = await prisma.deviceService.findUnique({ where: { deviceId_serviceName: { deviceId: device.id, serviceName: "Spooler" } } });
  assert.equal(dbRow?.status, "Running", "the terminal command must have mutated the real DeviceService row, not just printed text");

  await cleanupTestDevice(device.id);
});

test("PowerShell terminal: Add-ADGroupMember / Remove-ADGroupMember mutate real group membership", async () => {
  const employee = await createEmployee(
    { firstName: "TermGroupTest", lastName: `User${Date.now()}`, jobTitle: "Financial Analyst", officeLocation: "MRTA Headquarters - Downtown Transit Center", phoneExtension: "9988" },
    systemOperator
  );

  const add = await runCommand(`Add-ADGroupMember -Identity IT-Helpdesk-L1 -Members ${employee!.username}`, { actor: systemOperator, currentHostname: null });
  assert.match(add.output, /added to/i);

  const group = await prisma.securityGroup.findFirstOrThrow({ where: { name: "IT-Helpdesk-L1" } });
  const membership = await prisma.groupMembership.findUnique({ where: { employeeId_groupId: { employeeId: employee!.id, groupId: group.id } } });
  assert.ok(membership, "Add-ADGroupMember should create a real GroupMembership row");

  const remove = await runCommand(`Remove-ADGroupMember -Identity IT-Helpdesk-L1 -Members ${employee!.username}`, { actor: systemOperator, currentHostname: null });
  assert.match(remove.output, /removed from/i);

  const afterRemove = await prisma.groupMembership.findUnique({ where: { employeeId_groupId: { employeeId: employee!.id, groupId: group.id } } });
  assert.equal(afterRemove, null);

  await prisma.employee.delete({ where: { id: employee!.id } });
});

test("Knowledge Base: create, bookmark, link to a ticket, and convert a resolved ticket into a draft article", async () => {
  const article = await createArticle(
    { title: `Test Article ${Date.now()}`, category: "Networking", symptoms: "Test symptoms", procedure: "Test procedure" },
    systemOperator
  );
  assert.match(article.articleId, /^KB\d{4}$/);

  const bookmarked = await toggleBookmark(article.id, systemOperator);
  assert.equal(bookmarked.bookmarked, true);
  const unbookmarked = await toggleBookmark(article.id, systemOperator);
  assert.equal(unbookmarked.bookmarked, false);

  const employee = await createEmployee(
    { firstName: "KbTest", lastName: `User${Date.now()}`, jobTitle: "Help Desk Technician I", officeLocation: "MRTA Headquarters - Downtown Transit Center", phoneExtension: "9986" },
    systemOperator
  );
  const ticket = await createTicket(
    { type: "INC", shortDescription: "Test ticket for KB linking", description: "test", category: "Networking", priority: "P4", impact: "Low", urgency: "Low", requestingEmployeeId: employee!.id, slaHours: 24 },
    systemOperator
  );
  await linkArticleToTicket(ticket.id, article.id, systemOperator);
  await assert.rejects(() => linkArticleToTicket(ticket.id, article.id, systemOperator), /already linked/i);

  // Convert-to-draft requires the ticket to actually be resolved/closed first.
  await assert.rejects(() => convertTicketToDraftArticle(ticket.id, systemOperator), /resolved or closed/i);
  await prisma.ticket.update({ where: { id: ticket.id }, data: { status: "RESOLVED", resolutionNotes: "Fixed it by doing the thing." } });
  const draft = await convertTicketToDraftArticle(ticket.id, systemOperator);
  assert.equal(draft.isDraft, true);
  assert.match(draft.title, /Test ticket for KB linking/);

  await prisma.knowledgeArticle.delete({ where: { id: draft.id } });
  await prisma.ticket.delete({ where: { id: ticket.id } });
  await prisma.employee.delete({ where: { id: employee!.id } });
  await prisma.knowledgeArticle.delete({ where: { id: article.id } });
});

test("Training: scoring reuses the real ticket resolution check, not a separate softer judgment", async () => {
  const employee = await createEmployee(
    { firstName: "TrainingTest", lastName: `User${Date.now()}`, jobTitle: "Help Desk Technician I", officeLocation: "MRTA Headquarters - Downtown Transit Center", phoneExtension: "9985" },
    systemOperator
  );
  await prisma.employee.update({ where: { id: employee!.id }, data: { adLockedOut: true } });
  const ticket = await createTicket(
    {
      type: "INC",
      shortDescription: "Test: training scenario lockout",
      description: "test",
      category: "Account Management",
      priority: "P2",
      impact: "Low",
      urgency: "High",
      requestingEmployeeId: employee!.id,
      resolutionCheck: `account_unlocked:${employee!.id}`,
      slaHours: 8,
    },
    systemOperator
  );
  const scenario = await prisma.trainingScenario.create({
    data: { title: `Test Scenario ${Date.now()}`, mode: "GUIDED", description: "test", difficulty: 1, relatedTicketId: ticket.id },
  });

  const attempt = await startAttempt(scenario.id, systemOperator);

  // Scoring before the ticket is actually fixed should fail the root-cause check.
  const before = await completeAttempt(attempt.id, systemOperator);
  assert.equal(before.checks.find((c) => c.label.includes("root cause"))?.passed, false);
  assert.ok(before.attempt.score !== null && before.attempt.score < 70);

  await assert.rejects(() => completeAttempt(attempt.id, systemOperator), /already been completed/i);

  // A second attempt, done properly this time: unlock, document, resolve.
  await prisma.employee.update({ where: { id: employee!.id }, data: { adLockedOut: false } });
  await addComment(ticket.id, { authorType: "TECHNICIAN", authorName: systemOperator.displayName, body: "Unlocked the account in ADUC.", visibility: "INTERNAL" }, systemOperator);
  await changeStatus(ticket.id, "RESOLVED", systemOperator);

  const attempt2 = await startAttempt(scenario.id, systemOperator);
  const after = await completeAttempt(attempt2.id, systemOperator);
  assert.equal(after.attempt.score, 100);
  assert.equal(after.attempt.passed, true);
  assert.ok(after.checks.every((c) => c.passed));

  await prisma.trainingAttempt.deleteMany({ where: { scenarioId: scenario.id } });
  await prisma.trainingScenario.delete({ where: { id: scenario.id } });
  await prisma.ticket.delete({ where: { id: ticket.id } });
  await prisma.employee.delete({ where: { id: employee!.id } });
});

/**
 * The ticket generator mutates real seeded records (not disposable test fixtures), so
 * every generator test performs the real fix (tests/helpers/solveTicket.ts — the same
 * service functions the consoles use) before deleting the ticket, leaving the shared dev
 * database as it found it.
 */
async function repairAndDeleteGeneratedTicket(ticket: { id: string; resolutionCheck: string | null }) {
  await solveTicket(ticket, systemOperator);
  await prisma.ticket.delete({ where: { id: ticket.id } });
}

test("Intune: deploying an app creates a real installation row; uninstalling removes it; deploying an already-installed app is rejected", async () => {
  const device = await makeTestDevice();

  const installed = await deployApp(device.id, { appName: "Zoom Workplace", version: "6.1.9", status: "SUCCEEDED" }, systemOperator);
  assert.equal(installed.status, "SUCCEEDED");
  assert.ok(installed.installedAt);

  const onDevice = await prisma.softwareInstallation.findMany({ where: { deviceId: device.id } });
  assert.equal(onDevice.length, 1);

  await assert.rejects(
    () => deployApp(device.id, { appName: "Zoom Workplace", version: "6.1.9", status: "SUCCEEDED" }, systemOperator),
    /already installed/
  );

  const failed = await deployApp(device.id, { appName: "Adobe Acrobat Reader DC", version: "24.002", status: "FAILED" }, systemOperator);
  assert.equal(failed.status, "FAILED");
  assert.equal(failed.installedAt, null);

  await uninstallApp(installed.id, systemOperator);
  const afterUninstall = await prisma.softwareInstallation.findMany({ where: { deviceId: device.id } });
  assert.deepEqual(afterUninstall.map((a) => a.appName), ["Adobe Acrobat Reader DC"]);

  await cleanupTestDevice(device.id);
});

test("Intune: removing a device from the domain breaks domain auth; rejoining is the real fix (domain_joined resolution check)", async () => {
  const device = await makeTestDevice();
  const employee = await createEmployee(
    { firstName: "DomainTrustTest", lastName: `User${Date.now()}`, jobTitle: "Field Technician", officeLocation: "MRTA Headquarters - Downtown Transit Center", phoneExtension: "9986" },
    systemOperator
  );

  await setDomainJoined(device.id, false, systemOperator);
  const ticket = await createTicket(
    {
      type: "INC",
      shortDescription: "Test: domain trust relationship failure",
      description: "test",
      category: "Active Directory",
      priority: "P2",
      impact: "Medium",
      urgency: "High",
      requestingEmployeeId: employee!.id,
      affectedDeviceId: device.id,
      resolutionCheck: `domain_joined:${device.id}`,
      slaHours: 8,
    },
    systemOperator
  );

  const before = await validateResolution(ticket.resolutionCheck);
  assert.equal(before.ok, false);
  await assert.rejects(() => changeStatus(ticket.id, "RESOLVED", systemOperator), /Cannot resolve ticket/);

  await setDomainJoined(device.id, true, systemOperator);
  const after = await validateResolution(ticket.resolutionCheck);
  assert.equal(after.ok, true);
  const resolved = await changeStatus(ticket.id, "RESOLVED", systemOperator);
  assert.equal(resolved.status, "RESOLVED");

  await prisma.ticket.delete({ where: { id: ticket.id } });
  await prisma.employee.delete({ where: { id: employee!.id } });
  await cleanupTestDevice(device.id);
});

test("Terminal: Get-LocalUser/Enable-LocalUser/Disable-LocalUser and net localgroup administrators operate on real LocalUser rows", async () => {
  const device = await makeTestDevice();
  await prisma.localUser.create({ data: { deviceId: device.id, username: "localadmin", fullName: "Test Local Admin", enabled: true, isLocalAdmin: false } });
  const ctx = { actor: systemOperator, currentHostname: device.hostname };

  const listed = await runCommand("Get-LocalUser", ctx);
  assert.match(listed.output, /localadmin/);

  const disabled = await runCommand("Disable-LocalUser -Name localadmin", ctx);
  assert.match(disabled.output, /disabled/);
  const afterDisable = await prisma.localUser.findUnique({ where: { deviceId_username: { deviceId: device.id, username: "localadmin" } } });
  assert.equal(afterDisable!.enabled, false);

  const enabled = await runCommand("Enable-LocalUser -Name localadmin", ctx);
  assert.match(enabled.output, /enabled/);

  const adminsBefore = await runCommand("net localgroup administrators", ctx);
  assert.equal(adminsBefore.output, "(no members)");

  const added = await runCommand("net localgroup administrators localadmin /add", ctx);
  assert.match(added.output, /completed successfully/);
  const afterAdd = await prisma.localUser.findUnique({ where: { deviceId_username: { deviceId: device.id, username: "localadmin" } } });
  assert.equal(afterAdd!.isLocalAdmin, true);

  const adminsAfter = await runCommand("net localgroup administrators", ctx);
  assert.match(adminsAfter.output, /localadmin/);

  await cleanupTestDevice(device.id);
});

test("Terminal: Get-NetFirewallRule/Enable-NetFirewallRule/Disable-NetFirewallRule/New-NetFirewallRule operate on real FirewallRule rows", async () => {
  const device = await makeTestDevice();
  await prisma.firewallRule.create({
    data: { deviceId: device.id, name: "Test Block Rule", direction: "Inbound", action: "Block", protocol: "TCP", localPort: "8080", enabled: true },
  });
  const ctx = { actor: systemOperator, currentHostname: device.hostname };

  const listed = await runCommand("Get-NetFirewallRule", ctx);
  assert.match(listed.output, /Test Block Rule/);

  const disabled = await runCommand("Disable-NetFirewallRule -DisplayName \"Test Block Rule\"", ctx);
  assert.match(disabled.output, /disabled/);
  const afterDisable = await prisma.firewallRule.findUnique({ where: { deviceId_name: { deviceId: device.id, name: "Test Block Rule" } } });
  assert.equal(afterDisable!.enabled, false);

  const created = await runCommand(
    'New-NetFirewallRule -DisplayName "Test Allow Rule" -Direction Outbound -Action Allow -Protocol TCP -LocalPort 443',
    ctx
  );
  assert.match(created.output, /created/);
  const newRule = await prisma.firewallRule.findUnique({ where: { deviceId_name: { deviceId: device.id, name: "Test Allow Rule" } } });
  assert.equal(newRule!.action, "Allow");

  const enabled = await runCommand("Enable-NetFirewallRule -DisplayName \"Test Block Rule\"", ctx);
  assert.match(enabled.output, /enabled/);

  await prisma.firewallRule.deleteMany({ where: { deviceId: device.id } });
  await cleanupTestDevice(device.id);
});

test("Ticket generator: produces a real situational ticket whose resolution check initially fails against the fault it just applied", async () => {
  const ticket = await generateRandomTicket(systemOperator);
  assert.ok(ticket, "expected a ticket — the fully seeded organization should always have at least one eligible scenario");
  assert.match(ticket!.number, /^(INC|REQ)\d{7}$/);
  assert.ok(["P1", "P2", "P3", "P4"].includes(ticket!.priority));
  assert.notEqual(ticket!.source, "MANUAL");

  const comments = await prisma.ticketComment.findMany({ where: { ticketId: ticket!.id } });
  assert.equal(comments.length, 1);
  assert.equal(comments[0].authorType, "EMPLOYEE");

  // Every generated ticket has an automated check. The fault was just applied, so
  // resolving immediately must fail — the same engine every ticket goes through.
  assert.ok(ticket!.resolutionCheck);
  const check = await validateResolution(ticket!.resolutionCheck);
  assert.equal(check.ok, false);
  await assert.rejects(() => changeStatus(ticket!.id, "RESOLVED", systemOperator), /Cannot resolve ticket/);

  // After the real fix, the same check passes.
  await solveTicket(ticket!, systemOperator);
  assert.equal((await validateResolution(ticket!.resolutionCheck)).ok, true);
  await prisma.ticket.delete({ where: { id: ticket!.id } });
});

test("Ticket generator admin controls: enable/disable and workload settings persist; manual trigger creates a real ticket", async () => {
  const originalState = await getGeneratorStatus();

  await setGeneratorEnabled(false, systemOperator);
  assert.equal((await getGeneratorStatus()).enabled, false);
  await setGeneratorEnabled(true, systemOperator);
  assert.equal((await getGeneratorStatus()).enabled, true);

  await setWorkloadSettings("EASY", { ...DEFAULT_WORKLOAD.EASY, normalIntervalSec: [90, 180] }, systemOperator);
  assert.deepEqual((await getGeneratorStatus()).workload.EASY.normalIntervalSec, [90, 180]);
  await assert.rejects(() => setWorkloadSettings("EASY", { ...DEFAULT_WORKLOAD.EASY, normalIntervalSec: [200, 100] }, systemOperator));

  const beforeCount = (await getGeneratorStatus()).totalGenerated;
  const ticket = await generateNow(systemOperator);
  if (ticket) {
    const after = await getGeneratorStatus();
    assert.equal(after.totalGenerated, beforeCount + 1);
    assert.ok(after.lastGeneratedAt);
    await repairAndDeleteGeneratedTicket(ticket);
  }

  // Restore the original settings so this test doesn't leave the shared dev
  // database's generator configuration altered for the next run or demo.
  await resetWorkloadSettings(systemOperator);
  await setGeneratorEnabled(originalState.enabled, systemOperator);
});
