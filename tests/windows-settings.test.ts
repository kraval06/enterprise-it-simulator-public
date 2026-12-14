/**
 * Windows Update simulation and the Settings app's device operations (Phase 7):
 * scans/installs depend on real device state, restarts finish installs, compliance
 * reads the scan time, and the "Windows Update not installing" ticket resolves only
 * through the real fix.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { PrismaClient, type Operator, type Prisma } from "@prisma/client";
import { generateScenarioTicket } from "../src/server/scenarios/engine";
import { validateResolution } from "../src/server/services/resolutionValidator";
import { getTicketHints } from "../src/server/services/ticketHintService";
import { checkForUpdates, installUpdates, getUpdateState, setUpdatesPaused } from "../src/server/services/windowsUpdateService";
import { setServiceStatus, setNetworkAdapter, restartDevice, setIpConfiguration, evaluateDeviceCompliance } from "../src/server/services/deviceService";
import { runCommand } from "../src/server/services/commandService";
import { startSession } from "../src/server/services/simulationService";
import { ensureSystemOperator } from "../src/lib/ticketGeneratorScheduler";
import { createRng } from "../src/lib/rng";
import { accountStatus, setAccountExpiration, setPasswordNeverExpires } from "../src/server/services/accountPolicyService";
import { primaryAdmin } from "../src/server/services/administratorAccount";

const prisma = new PrismaClient();
let admin: Operator;
let system: Operator;
let sessionId: string;

before(async () => {
  admin = await prisma.operator.findUniqueOrThrow({ where: { username: primaryAdmin().username } });
  system = await ensureSystemOperator();
  sessionId = (await startSession(admin, { difficulty: "MEDIUM", seed: 777, initialTickets: 0 })).session.id;
});
after(() => prisma.$disconnect());

const used = new Set<string>();
/** An online laptop no earlier test here used and no open ticket is about; `where` narrows it (state it relies on). */
async function freshDevice(where: Prisma.DeviceWhereInput = {}) {
  const patched = new Set((await prisma.deviceUpdate.findMany({ where: { kb: "KB5066835" }, select: { deviceId: true } })).map((u) => u.deviceId));
  const busy = new Set<string | null>([...used, ...patched, ...(await prisma.ticket.findMany({ where: { archived: false, status: { notIn: ["RESOLVED", "CLOSED"] }, affectedDeviceId: { not: null } }, select: { affectedDeviceId: true } })).map((t) => t.affectedDeviceId)]);
  const devices = await prisma.device.findMany({ where: { ...where, retired: false, onlineStatus: "ONLINE", deviceType: "WINDOWS_LAPTOP" }, orderBy: { hostname: "desc" } });
  const device = devices.find((d) => !busy.has(d.id))!;
  used.add(device.id);
  return device;
}

test("Windows Update: scan offers only the newest cumulative; install needs a restart to finish; feature update is optional", async () => {
  const device = await freshDevice();
  const before = await getUpdateState(device.id);
  assert.equal(before.upToDate, false, "seeded devices lack the October cumulative");
  const state = await checkForUpdates(device.id, admin);
  const kbs = state.available.map((u) => u.kb);
  assert.ok(kbs.includes("KB5066835"));
  assert.ok(!kbs.includes("KB5062553"), "older (installed/superseded) cumulatives are never offered");
  assert.ok(state.available.some((u) => u.optional && u.osVersion === "24H2"));
  assert.ok((await prisma.device.findUniqueOrThrow({ where: { id: device.id } })).lastUpdateCheck!.getTime() > Date.now() - 5000);

  const installed = await installUpdates(device.id, "all", admin);
  assert.equal(installed.restartRequired, true);
  assert.equal(installed.upToDate, false, "pending restart isn't up to date");
  assert.ok(installed.history.some((u) => u.kb === "KB2267602"), "definition updates install without a restart");
  assert.ok(installed.available.some((u) => u.optional && u.status === "Available"), "Install all leaves optional updates alone");

  await restartDevice(device.id, admin);
  const after = await getUpdateState(device.id);
  assert.equal(after.upToDate, true);
  assert.equal(after.restartRequired, false);
  assert.equal(after.osVersion, "23H2", "the optional feature update wasn't installed");
  assert.ok(await prisma.eventLogEntry.findFirst({ where: { deviceId: device.id, source: "Microsoft-Windows-WindowsUpdateClient", eventId: 19 } }));

  await installUpdates(device.id, ["KB5068861"], admin);
  await restartDevice(device.id, admin);
  assert.equal((await getUpdateState(device.id)).osVersion, "24H2", "feature update upgrades the OS version on restart");
  assert.equal((await checkForUpdates(device.id, admin)).available.filter((u) => u.kb === "KB5068861").length, 0);
});

test("Windows Update depends on the service, the network and pause state", async () => {
  const device = await freshDevice();
  await setServiceStatus(device.id, "wuauserv", "Stopped", admin);
  await assert.rejects(checkForUpdates(device.id, admin), /0x80070422/);
  await setServiceStatus(device.id, "wuauserv", "Running", admin);
  await setNetworkAdapter(device.id, { ethernetEnabled: false, wifiEnabled: false }, admin);
  await assert.rejects(checkForUpdates(device.id, admin), /0x8024402c/);
  const restarted = await restartDevice(device.id, admin);
  assert.equal(restarted.onlineStatus, "OFFLINE", "a restart doesn't bring a device with no adapters online");
  await setNetworkAdapter(device.id, { ethernetEnabled: true }, admin);
  await setUpdatesPaused(device.id, 7, admin);
  await assert.rejects(checkForUpdates(device.id, admin), /paused/);
  await setUpdatesPaused(device.id, null, admin);
  assert.ok((await checkForUpdates(device.id, admin)).available.length > 0);
});

test("Static IP / DHCP: validated, conflict-checked, reflected in ipconfig", async () => {
  const device = await freshDevice();
  const other = await prisma.device.findFirstOrThrow({ where: { id: { not: device.id }, ipAddress: { not: null } } });
  await assert.rejects(setIpConfiguration(device.id, { mode: "static", ipAddress: "192.168.1.50" }, admin), /outside MRTA's corporate network/);
  await assert.rejects(setIpConfiguration(device.id, { mode: "static", ipAddress: "10.1.2.300" }, admin), /not a valid IPv4/);
  await assert.rejects(setIpConfiguration(device.id, { mode: "static", ipAddress: other.ipAddress! }, admin), /already in use/);
  const s = await setIpConfiguration(device.id, { mode: "static", ipAddress: "10.20.9.77" }, admin);
  assert.equal(s.staticIp, true);
  const out = await runCommand("ipconfig", { actor: admin, currentHostname: device.hostname });
  assert.match(out.output, /10\.20\.9\.77/);
  const d = await setIpConfiguration(device.id, { mode: "dhcp" }, admin);
  assert.equal(d.staticIp, false);
  assert.match(d.ipAddress!, /^10\.20\.0\.\d+$/);
});

test("PowerShell Get-WindowsUpdate / Install-WindowsUpdate / Get-HotFix operate on the connected device", async () => {
  const device = await freshDevice();
  const ctx = { actor: admin, currentHostname: device.hostname };
  assert.match((await runCommand("Get-WindowsUpdate", ctx)).output, /KB5066835/);
  assert.match((await runCommand("Install-WindowsUpdate -AcceptAll", ctx)).output, /must restart/);
  await runCommand("Restart-Computer", ctx);
  assert.match((await runCommand("Get-HotFix", ctx)).output, /KB5066835/);
});

test("ticket: 'Windows Update not installing' is a real fault, gives hints, and resolves only after start + install + restart", async () => {
  const ticket = await generateScenarioTicket({ actor: system, sessionId, scenarioIds: ["windows_update_stalled"], rng: createRng(99) });
  assert.ok(ticket);
  const deviceId = ticket!.affectedDeviceId!;
  assert.equal(ticket!.resolutionCheck, `updates_installed:${deviceId}`);
  assert.equal((await prisma.deviceService.findUniqueOrThrow({ where: { deviceId_serviceName: { deviceId, serviceName: "wuauserv" } } })).status, "Stopped");
  const compliance = await evaluateDeviceCompliance(deviceId);
  assert.ok(compliance.checks.some((c) => /update/i.test(c.reason) && !c.compliant) || compliance.checks.length === 0, "stale update scan fails the update compliance check where one applies");
  const hints = await getTicketHints(ticket!.id);
  assert.equal(hints.tool.appId, "remote-desktop");
  assert.ok(hints.powershell.includes("Install-WindowsUpdate -AcceptAll"));

  await assert.rejects(checkForUpdates(deviceId, admin), /0x80070422/);
  await setServiceStatus(deviceId, "wuauserv", "Running", admin);
  assert.equal((await validateResolution(ticket!.resolutionCheck!)).ok, false, "starting the service alone isn't enough");
  await checkForUpdates(deviceId, admin);
  await installUpdates(deviceId, "all", admin);
  const pending = await validateResolution(ticket!.resolutionCheck!);
  assert.equal(pending.ok, false);
  assert.match(pending.reason, /needs a restart/);
  await restartDevice(deviceId, admin);
  assert.equal((await validateResolution(ticket!.resolutionCheck!)).ok, true);
});

test("account expiry: sign-in status, terminal output, and the 'Contractor account expired' ticket", async () => {
  const ticket = await generateScenarioTicket({ actor: system, sessionId, scenarioIds: ["account_expired"], rng: createRng(5) });
  assert.ok(ticket);
  const employeeId = ticket!.requestingEmployeeId;
  assert.equal(ticket!.resolutionCheck, `account_not_expired:${employeeId}`);
  let employee = await prisma.employee.findUniqueOrThrow({ where: { id: employeeId } });
  const status = await accountStatus(employee);
  assert.equal(status.canSignIn, false);
  assert.ok(status.reasons.some((r) => /expired/.test(r)));
  assert.match((await runCommand(`net user ${employee.username}`, { actor: admin, currentHostname: null })).output, /Can sign in\s+No/);
  assert.equal((await getTicketHints(ticket!.id)).tool.appId, "active-directory");
  assert.equal((await validateResolution(ticket!.resolutionCheck!)).ok, false);

  // A past date doesn't fix it; a future date (via PowerShell) does.
  await setAccountExpiration(employeeId, new Date(Date.now() - 3_600_000), admin);
  assert.equal((await validateResolution(ticket!.resolutionCheck!)).ok, false);
  await runCommand(`Set-ADAccountExpiration -Identity ${employee.username} -DateTime 2027-06-30`, { actor: admin, currentHostname: null });
  assert.equal((await validateResolution(ticket!.resolutionCheck!)).ok, true);
  employee = await prisma.employee.findUniqueOrThrow({ where: { id: employeeId } });
  assert.equal((await accountStatus(employee)).canSignIn, true);
});

test("password expiry follows the OU's Group Policy max age unless 'password never expires'", async () => {
  const employee = await prisma.employee.findFirstOrThrow({ where: { employmentStatus: "ACTIVE", adEnabled: true, adLockedOut: false, adAccountExpires: null, organizationalUnit: { gpoLinks: { some: { gpo: { name: "Default Domain Password Policy" } } } } } });
  const old = await prisma.employee.update({ where: { id: employee.id }, data: { adPasswordLastSet: new Date(Date.now() - 120 * 86_400_000), adPasswordNeverExpires: false } });
  const s = await accountStatus(old);
  assert.equal(s.maxPasswordAgeDays, 90);
  assert.equal(s.passwordExpired, true);
  assert.equal(s.canSignIn, false);
  const never = await setPasswordNeverExpires(employee.id, true, admin);
  assert.equal((await accountStatus(never)).canSignIn, true);
  await prisma.employee.update({ where: { id: employee.id }, data: { adPasswordLastSet: employee.adPasswordLastSet, adPasswordNeverExpires: employee.adPasswordNeverExpires } });
});

test("Entra: privileged roles need MFA; last Global Admin can't be removed; technicians can't assign", async () => {
  const { assignRole, removeRole, listRoles } = await import("../src/server/services/entraAccessService");
  const e = await prisma.employee.findFirstOrThrow({ where: { employmentStatus: "ACTIVE", entraEnabled: true, entraRoles: { none: {} } } });
  await prisma.employee.update({ where: { id: e.id }, data: { entraMfaRegistered: false } });
  await assert.rejects(assignRole(e.id, "Global Administrator", admin), /must register MFA/);
  const a = await assignRole(e.id, "Helpdesk Administrator", admin);
  await assert.rejects(assignRole(e.id, "Helpdesk Administrator", admin), /already holds/);
  await assert.rejects(assignRole(e.id, "Security Reader", { ...admin, role: "TECHNICIAN" }), /Only simulator administrators/);
  await removeRole(a.id, admin);
  const ga = (await listRoles()).find((r) => r.name === "Global Administrator")!.assignments;
  assert.ok(ga.length >= 1, "seeded Global Administrators exist");
  for (const x of ga.slice(1)) await removeRole(x.id, admin);
  await assert.rejects(removeRole(ga[0].id, admin), /last Global Administrator/);
});

test("Entra What If: app assignment via nested groups, compliant-device CA, disabled device object; AD expiry doesn't block cloud", async () => {
  const { evaluateSignIn, assignApp, setEntraDeviceEnabled } = await import("../src/server/services/entraAccessService");
  const dispatch = await prisma.enterpriseApp.findUniqueOrThrow({ where: { name: "FieldOps Dispatch" } });
  const device = await prisma.device.findFirstOrThrow({ where: { retired: false, complianceStatus: "COMPLIANT", intuneEnrolled: true, entraDeviceEnabled: true, assignedEmployee: { employmentStatus: "ACTIVE", entraEnabled: true, entraSignInBlocked: false, groupMemberships: { some: { group: { name: "Dept-Operations" } } } } } });
  const empId = device.assignedEmployeeId!;
  await prisma.employee.update({ where: { id: empId }, data: { entraMfaRegistered: true, adAccountExpires: new Date(Date.now() - 86_400_000) } });
  assert.equal((await evaluateSignIn(empId, dispatch.id, device.id)).result, "Success", "AD accountExpires isn't synced to Entra");
  assert.equal((await evaluateSignIn(empId, dispatch.id, null)).result, "Failure", "compliant device required");
  await setEntraDeviceEnabled(device.id, false, admin);
  const r = await evaluateSignIn(empId, dispatch.id, device.id);
  assert.ok(r.checks.some((c) => !c.ok && /disabled/.test(c.detail)));
  await setEntraDeviceEnabled(device.id, true, admin);
  await prisma.employee.update({ where: { id: empId }, data: { adAccountExpires: null } });

  const portal = await prisma.enterpriseApp.findUniqueOrThrow({ where: { name: "Revenue Reporting Portal" } });
  const outsider = await prisma.employee.findFirstOrThrow({ where: { employmentStatus: "ACTIVE", entraEnabled: true, entraSignInBlocked: false, groupMemberships: { none: { group: { name: "Dept-Finance" } } } } });
  await prisma.employee.update({ where: { id: outsider.id }, data: { entraMfaRegistered: true } });
  await prisma.enterpriseApp.update({ where: { id: portal.id }, data: { requireCompliantDevice: false } });
  assert.ok((await evaluateSignIn(outsider.id, portal.id, null)).checks.some((c) => !c.ok && /AADSTS50105/.test(c.detail)));
  await assignApp(portal.id, { employeeId: outsider.id }, admin);
  assert.equal((await evaluateSignIn(outsider.id, portal.id, null)).result, "Success");
  await prisma.enterpriseApp.update({ where: { id: portal.id }, data: { requireCompliantDevice: true } });
});

test("tickets: compromised account needs reset AND revoke; disabled Entra device object resolves by enabling it", async () => {
  const { revokeSessions, setEntraDeviceEnabled } = await import("../src/server/services/entraAccessService");
  const { resetAdPassword } = await import("../src/server/services/employeeService");
  const t = await generateScenarioTicket({ actor: system, sessionId, scenarioIds: ["compromised_account"], rng: createRng(11) });
  assert.ok(t);
  assert.ok(await prisma.signInLog.findFirst({ where: { employeeId: t!.requestingEmployeeId, result: "Success", location: { not: "MRTA HQ" } } }));
  const hints = await getTicketHints(t!.id);
  assert.match(hints.scenario, /compromised/i);
  assert.equal(hints.tool.appId, "entra-id");
  assert.ok(hints.fix.some((f) => /Revoke sessions/.test(f)) && hints.fix.some((f) => /Reset/.test(f)));
  await new Promise((r) => setTimeout(r, 5));
  await resetAdPassword(t!.requestingEmployeeId, admin);
  assert.equal((await validateResolution(t!.resolutionCheck!)).ok, false, "reset alone leaves the attacker's session");
  await revokeSessions(t!.requestingEmployeeId, admin);
  assert.equal((await validateResolution(t!.resolutionCheck!)).ok, true);

  const d = await generateScenarioTicket({ actor: system, sessionId, scenarioIds: ["entra_device_disabled"], rng: createRng(12) });
  assert.ok(d);
  assert.equal((await validateResolution(d!.resolutionCheck!)).ok, false);
  await setEntraDeviceEnabled(d!.affectedDeviceId!, true, admin);
  assert.equal((await validateResolution(d!.resolutionCheck!)).ok, true);
});

test("Task Manager: processes come from real services/apps; ending a service process stops the service; critical processes refused; restart relaunches apps", async () => {
  const { listProcesses, endProcess, listVolumes } = await import("../src/server/services/workstationService");
  // Processes come from installed apps: computers provisioned by earlier suites have none until an app is deployed.
  const device = await freshDevice({ installedApps: { some: { appName: "Microsoft 365 Apps for Enterprise", status: "SUCCEEDED" } } });
  const procs = await listProcesses(device.id);
  const spooler = procs.find((p) => p.service === "Spooler")!;
  assert.equal(spooler.name, "spoolsv.exe");
  assert.ok(procs.some((p) => p.name === "OUTLOOK.EXE"), "Microsoft 365 Apps baseline install shows as a process");
  await assert.rejects(endProcess(device.id, { name: "lsass.exe" }, admin), /critical system process/);
  await endProcess(device.id, { pid: spooler.pid }, admin);
  assert.equal((await prisma.deviceService.findUniqueOrThrow({ where: { deviceId_serviceName: { deviceId: device.id, serviceName: "Spooler" } } })).status, "Stopped");
  assert.equal((await validateResolution(`service_running:${device.id}:Spooler`)).ok, false);
  assert.ok(!(await listProcesses(device.id)).some((p) => p.name === "spoolsv.exe"));
  assert.ok(await prisma.eventLogEntry.findFirst({ where: { deviceId: device.id, eventId: 7034 } }));

  const ctx = { actor: admin, currentHostname: device.hostname };
  assert.match((await runCommand("taskkill /IM OUTLOOK.EXE /F", ctx)).output, /SUCCESS.*OUTLOOK\.EXE/);
  assert.ok(!(await listProcesses(device.id)).some((p) => p.name === "OUTLOOK.EXE"));
  assert.match((await runCommand("Get-Process", ctx)).output, /explorer/);
  await restartDevice(device.id, admin);
  assert.ok((await listProcesses(device.id)).some((p) => p.name === "OUTLOOK.EXE"), "restart relaunches the ended app");
  await setServiceStatus(device.id, "Spooler", "Running", admin);

  const vols = await listVolumes(device.id);
  const c = vols.volumes.find((v) => v.letter === "C:")!;
  assert.equal(c.bitlocker, device.encryptionEnabled ? "On" : "Off");
  assert.ok(c.freeGB! > 0 && c.freeGB! < c.sizeGB);
});

test("File Explorer: shares open per real effective access; GPO drive maps apply to the user's OU", async () => {
  const { explorerView } = await import("../src/server/services/workstationService");
  const { effectiveShareAccess } = await import("../src/server/services/fileShareService");
  // Other suites may leave a random batch open (one can unlink this very GPO): start clean.
  const { startSession } = await import("../src/server/services/simulationService");
  await startSession(admin, { difficulty: "MEDIUM", seed: 77, initialTickets: 0 });
  const financeDevice = await prisma.device.findFirstOrThrow({ where: { retired: false, onlineStatus: "ONLINE", domainJoined: true, assignedEmployee: { organizationalUnit: { name: "Finance" } } }, orderBy: { hostname: "asc" } });
  const view = await explorerView(financeDevice.id);
  assert.ok(view.drives.some((d) => d.letter === "F:" && /Finance/.test(d.path)), "Map Network Drives - Finance GPO maps F:");
  for (const s of view.shares) assert.equal(s.access, (await effectiveShareAccess(financeDevice.assignedEmployeeId!, s.shareId)).level);
  assert.ok(view.shares.some((s) => s.access === "NONE"), "some shares are denied");
  await setNetworkAdapter(financeDevice.id, { ethernetEnabled: false, wifiEnabled: false }, admin);
  const off = await explorerView(financeDevice.id);
  assert.equal(off.shares.length, 0);
  assert.match(off.note!, /offline/);
  await setNetworkAdapter(financeDevice.id, { ethernetEnabled: true, wifiEnabled: true }, admin);
});

test("Scenario E onboarding: request ticket resolves only once every provisioning step is done; technicians can't enroll", async () => {
  const { onboardEmployee, onboardingStatus } = await import("../src/server/services/onboardingService");
  const { createDevice } = await import("../src/server/services/deviceService");
  const t = await generateScenarioTicket({ actor: system, sessionId, scenarioIds: ["new_hire_onboarding"], rng: createRng(21) });
  assert.ok(t, "onboarding ticket generated");
  const [, firstName, lastName, departmentId, licenseId] = t!.resolutionCheck!.split(":");
  assert.match((await validateResolution(t!.resolutionCheck!)).reason, /No AD account exists/);
  assert.match((await getTicketHints(t!.id)).scenario, /onboarding/i);

  const tech = await prisma.operator.findUniqueOrThrow({ where: { username: "tech" } });
  const laptop = await prisma.asset.findFirstOrThrow({ where: { category: "LAPTOP", status: "IN_STORAGE" } });
  const r = await onboardEmployee({ firstName, lastName, jobTitle: "Analyst", departmentId, officeLocation: "HQ", phoneExtension: "x1", licenseId, laptopAssetId: laptop.id, hostname: "NB-ONBOARD01" }, tech);
  assert.equal(r.ok, false);
  assert.deepEqual(r.steps.map((s) => s.ok), [true, true, true, true, false]);
  assert.match(r.steps[4].detail, /administrator role/);
  const check = await validateResolution(t!.resolutionCheck!);
  assert.equal(check.ok, false);
  assert.match(check.reason, /isn't enrolled|No managed Windows laptop/);
  const status = await onboardingStatus(r.employeeId!, { departmentId, licenseId });
  assert.deepEqual(status.filter((s) => !s.ok).map((s) => s.key), ["device"]);
  assert.equal((await prisma.asset.findUniqueOrThrow({ where: { id: laptop.id } })).assignedEmployeeId, r.employeeId);

  // An admin finishes the last step by hand in Admin Control Panel > Enroll Device.
  const dev = await createDevice({ hostname: "NB-ONBOARD01", deviceType: "WINDOWS_LAPTOP", assignedEmployeeId: r.employeeId }, admin);
  await prisma.device.update({ where: { id: dev.id }, data: { intuneEnrolled: true, domainJoined: true } });
  assert.equal((await validateResolution(t!.resolutionCheck!)).ok, true);
  await assert.rejects(onboardEmployee({ firstName: "X", lastName: "Y", jobTitle: "Z", departmentId, officeLocation: "", phoneExtension: "", licenseId, laptopAssetId: laptop.id, hostname: "NB-ONBOARD02" }, admin), /isn't an In Storage laptop/);
});
