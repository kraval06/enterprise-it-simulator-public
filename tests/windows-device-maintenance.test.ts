/**
 * System-file integrity (sfc/DISM), Device Manager drivers, and the Registry Editor:
 * each fault is real device state, every fix path goes through the same services the
 * consoles use, and the tickets built on them resolve only through a real fix.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { PrismaClient, type Operator } from "@prisma/client";
import { generateScenarioTicket } from "../src/server/scenarios/engine";
import { validateResolution } from "../src/server/services/resolutionValidator";
import { getTicketHints } from "../src/server/services/ticketHintService";
import { runCommand } from "../src/server/services/commandService";
import { startSession } from "../src/server/services/simulationService";
import { ensureSystemOperator } from "../src/lib/ticketGeneratorScheduler";
import { createRng } from "../src/lib/rng";
import { primaryAdmin } from "../src/server/services/administratorAccount";
import { setNetworkAdapter, setServiceStatus } from "../src/server/services/deviceService";
import { checkForUpdates, installUpdates } from "../src/server/services/windowsUpdateService";
import { listDrivers, rollBackDriver, setDriverEnabled, uninstallDevice, scanForHardwareChanges, updateDriver, ensureDrivers } from "../src/server/services/driverService";
import { readKey, setRegistryValue, deleteRegistryValue, getRegistryValue, USBSTOR_PATH } from "../src/server/services/registryService";

const prisma = new PrismaClient();
let admin: Operator;
let system: Operator;
let sessionId: string;

before(async () => {
  admin = await prisma.operator.findUniqueOrThrow({ where: { username: primaryAdmin().username } });
  system = await ensureSystemOperator();
  sessionId = (await startSession(admin, { difficulty: "MEDIUM", seed: 4242, initialTickets: 0 })).session.id;
});
after(() => prisma.$disconnect());

const gen = async (id: string, seed: number) => {
  const t = await generateScenarioTicket({ actor: system, sessionId, scenarioIds: [id], rng: createRng(seed) });
  assert.ok(t, `${id} ticket generated`);
  return t!;
};
const ctxFor = (hostname: string) => ({ actor: admin, currentHostname: hostname });

test("sfc/DISM: SFC can't repair until DISM fixes the store; DISM needs the network; a corrupt store fails cumulative updates", async () => {
  const t = await gen("system_file_corruption", 1);
  const device = await prisma.device.findUniqueOrThrow({ where: { id: t.affectedDeviceId! } });
  const ctx = ctxFor(device.hostname);
  assert.equal((await validateResolution(t.resolutionCheck!)).ok, false);
  assert.match((await getTicketHints(t.id)).fix.join(" "), /RestoreHealth/);

  assert.match((await runCommand("sfc /verifyonly", ctx)).output, /found integrity violations/);
  assert.match((await runCommand("DISM /Online /Cleanup-Image /ScanHealth", ctx)).output, /repairable/);
  // Corrupt store: the cumulative update fails with 0x800f081f.
  await setServiceStatus(device.id, "wuauserv", "Running", admin);
  await checkForUpdates(device.id, admin);
  const offered = await prisma.deviceUpdate.findMany({ where: { deviceId: device.id, status: "Available" } });
  if (offered.some((u) => u.kb.startsWith("KB5066835"))) {
    await assert.rejects(installUpdates(device.id, ["KB5066835"], admin), /0x800f081f/);
    assert.equal((await prisma.deviceUpdate.findUniqueOrThrow({ where: { deviceId_kb: { deviceId: device.id, kb: "KB5066835" } } })).errorCode, "0x800f081f");
  }
  assert.match((await runCommand("sfc /scannow", ctx)).output, /unable to fix some of them/);
  assert.equal((await prisma.device.findUniqueOrThrow({ where: { id: device.id } })).systemFilesCorrupt, true);

  await setNetworkAdapter(device.id, { ethernetEnabled: false, wifiEnabled: false }, admin);
  assert.match((await runCommand("DISM /Online /Cleanup-Image /RestoreHealth", ctx)).output, /source files could not be found/);
  await setNetworkAdapter(device.id, { ethernetEnabled: true, wifiEnabled: true }, admin);
  assert.match((await runCommand("DISM /Online /Cleanup-Image /RestoreHealth", ctx)).output, /corruption was repaired/);
  assert.equal((await validateResolution(t.resolutionCheck!)).ok, false, "files still corrupt until SFC runs");
  assert.match((await runCommand("sfc /scannow", ctx)).output, /successfully repaired them/);
  assert.equal((await validateResolution(t.resolutionCheck!)).ok, true);
  assert.match((await runCommand("sfc /verifyonly", ctx)).output, /did not find any integrity violations/);
  assert.match((await runCommand("sfc", ctx)).output, /Usage/);
});

test("drivers: a known-bad display version reports Code 43; roll back or Update driver (via Windows Update) fixes it", async () => {
  const t = await gen("display_driver_regression", 2);
  const { driverId } = JSON.parse(t.scenarioDataJson!) as { driverId: string };
  const drv = await prisma.deviceDriver.findUniqueOrThrow({ where: { id: driverId }, include: { device: true } });
  assert.equal(drv.version, "31.0.101.5333");
  const view = (await listDrivers(drv.deviceId)).find((d) => d.id === driverId)!;
  assert.equal(view.problemCode, 43);
  assert.match(view.note!, /Known issue/);
  assert.match((await validateResolution(t.resolutionCheck!)).reason, /Code 43/);
  const pnp = (await runCommand("Get-PnpDevice -Status Error", ctxFor(drv.device.hostname))).output;
  assert.match(pnp, /Display.*Code 43/);
  assert.ok(pnp.includes(drv.friendlyName), "names this device's display adapter");
  // Disable/enable doesn't change a bad version.
  await setDriverEnabled(drv.deviceId, driverId, false, admin);
  assert.equal((await listDrivers(drv.deviceId)).find((d) => d.id === driverId)!.problemCode, 22);
  await setDriverEnabled(drv.deviceId, driverId, true, admin);
  assert.equal((await validateResolution(t.resolutionCheck!)).ok, false);
  await rollBackDriver(drv.deviceId, driverId, admin);
  assert.equal((await prisma.deviceDriver.findUniqueOrThrow({ where: { id: driverId } })).version, "31.0.101.5186");
  assert.equal((await validateResolution(t.resolutionCheck!)).ok, true);
  await assert.rejects(rollBackDriver(drv.deviceId, driverId, admin), /no previous driver/);

  // Update driver goes through Windows Update: blocked while wuauserv is stopped, then installs 5590.
  await setServiceStatus(drv.deviceId, "wuauserv", "Stopped", admin);
  await assert.rejects(updateDriver(drv.deviceId, driverId, admin), /0x80070422/);
  await setServiceStatus(drv.deviceId, "wuauserv", "Running", admin);
  assert.match(await updateDriver(drv.deviceId, driverId, admin), /31\.0\.101\.5590/);
  assert.equal((await prisma.deviceDriver.findUniqueOrThrow({ where: { id: driverId } })).version, "31.0.101.5590");
  assert.equal((await prisma.deviceUpdate.findUniqueOrThrow({ where: { deviceId_kb: { deviceId: drv.deviceId, kb: "DRV-31.0.101.5590" } } })).status, "Installed");
  assert.match(await updateDriver(drv.deviceId, driverId, admin), /best drivers.*already installed/);
});

test("drivers: Code 10 webcam needs uninstall + scan; network adapters map to the adapter switches and can't be uninstalled remotely", async () => {
  const t = await gen("webcam_code10", 3);
  const { driverId, deviceId } = JSON.parse(t.scenarioDataJson!) as { driverId: string; deviceId: string };
  const device = await prisma.device.findUniqueOrThrow({ where: { id: deviceId } });
  await setDriverEnabled(deviceId, driverId, false, admin);
  await setDriverEnabled(deviceId, driverId, true, admin);
  assert.match((await validateResolution(t.resolutionCheck!)).reason, /Code 10/, "disable/enable doesn't repair an install");
  const cam = await prisma.deviceDriver.findUniqueOrThrow({ where: { id: driverId } });
  assert.match((await runCommand(`pnputil /remove-device "${cam.instanceId}"`, ctxFor(device.hostname))).output, /uninstalled/);
  assert.ok(!(await listDrivers(deviceId)).some((d) => d.id === driverId), "uninstalled device disappears");
  assert.match((await validateResolution(t.resolutionCheck!)).reason, /uninstalled/);
  assert.match((await runCommand("pnputil /scan-devices", ctxFor(device.hostname))).output, /Integrated Webcam/);
  assert.equal((await validateResolution(t.resolutionCheck!)).ok, true);

  const wifi = (await listDrivers(deviceId)).find((d) => /Wi-Fi/.test(d.friendlyName))!;
  await assert.rejects(uninstallDevice(deviceId, wifi.id!, false, admin), /disconnect/);
  await setDriverEnabled(deviceId, wifi.id!, false, admin);
  assert.equal((await prisma.device.findUniqueOrThrow({ where: { id: deviceId } })).wifiEnabled, false);
  assert.equal((await listDrivers(deviceId)).find((d) => d.id === wifi.id)!.problemCode, 22);
  await setNetworkAdapter(deviceId, { wifiEnabled: true }, admin);
  assert.equal((await listDrivers(deviceId)).find((d) => d.id === wifi.id)!.problemCode, 0, "both views agree");
  assert.match(await scanForHardwareChanges(deviceId, admin), /No hardware changes/);
});

test("registry: USBSTOR Start=4 blocks USB storage (Code 39) until set back to 3; mapped and read-only values behave", async () => {
  const t = await gen("usb_storage_blocked", 4);
  const device = await prisma.device.findUniqueOrThrow({ where: { id: t.affectedDeviceId! } });
  const ctx = ctxFor(device.hostname);
  assert.equal((await listDrivers(device.id)).find((d) => d.deviceClass === "USB")!.problemCode, 39);
  assert.match((await runCommand(`reg query ${USBSTOR_PATH} /v Start`, ctx)).output, /Start\s+REG_DWORD\s+0x4/);
  assert.equal((await validateResolution(t.resolutionCheck!)).ok, false);
  await assert.rejects(setRegistryValue(device.id, USBSTOR_PATH, "Start", "REG_SZ", "3", admin), /must be REG_DWORD|is REG_DWORD/);
  assert.match((await runCommand("Set-ItemProperty -Path HKLM:\\SYSTEM\\CurrentControlSet\\Services\\USBSTOR -Name Start -Value 3", ctx)).output, /^$/);
  assert.equal(await getRegistryValue(device.id, USBSTOR_PATH, "Start"), "3");
  assert.equal((await validateResolution(t.resolutionCheck!)).ok, true);
  assert.equal((await listDrivers(device.id)).find((d) => d.deviceClass === "USB")!.problemCode, 0);

  // Read-only and unsupported hives.
  await assert.rejects(setRegistryValue(device.id, "HKLM\\SYSTEM\\CurrentControlSet\\Control\\ComputerName\\ComputerName", "ComputerName", "REG_SZ", "X", admin), /Access is denied.*Rename/);
  await assert.rejects(readKey(device.id, "HKCU\\Software"), /HKEY_CURRENT_USER/);
  await assert.rejects(setRegistryValue(device.id, "HKLM\\SYSTEM\\Made\\Up", "x", "REG_SZ", "1", admin), /unable to find/);
  // Service Start ↔ startup type; a disabled service won't start.
  await setRegistryValue(device.id, "HKLM\\SYSTEM\\CurrentControlSet\\Services\\Spooler", "Start", "REG_DWORD", "4", admin);
  assert.equal((await prisma.deviceService.findUniqueOrThrow({ where: { deviceId_serviceName: { deviceId: device.id, serviceName: "Spooler" } } })).startType, "Disabled");
  await setServiceStatus(device.id, "Spooler", "Stopped", admin);
  assert.match((await runCommand("Start-Service Spooler", ctx)).output, /1058/);
  await assert.rejects(setRegistryValue(device.id, "HKLM\\SYSTEM\\CurrentControlSet\\Services\\Spooler", "Start", "REG_DWORD", "1", admin), /reserved/);
  assert.match((await runCommand("Set-Service -Name Spooler -StartupType Automatic", ctx)).output, /Automatic/);
  await setServiceStatus(device.id, "Spooler", "Running", admin);
  assert.match((await runCommand("Get-Service Spooler", ctx)).output, /Running\s+Spooler\s+Automatic/);
  // NameServer ↔ DNS servers.
  await runCommand(`reg add "HKLM\\SYSTEM\\CurrentControlSet\\Services\\Tcpip\\Parameters" /v NameServer /t REG_SZ /d 10.10.1.11,10.10.1.10 /f`, ctx);
  assert.equal((await prisma.device.findUniqueOrThrow({ where: { id: device.id } })).dnsServers, "10.10.1.11,10.10.1.10");
  await setRegistryValue(device.id, "HKLM\\SYSTEM\\CurrentControlSet\\Services\\Tcpip\\Parameters", "NameServer", "REG_SZ", "10.10.1.10,10.10.1.11", admin);
  // Custom key/value under SOFTWARE, tombstoned default.
  await setRegistryValue(device.id, "HKLM\\SOFTWARE\\MRTA\\InventoryAudit", "CardReaderPath", "REG_SZ", "E:\\", admin);
  assert.ok((await readKey(device.id, "HKLM\\SOFTWARE\\MRTA")).subkeys.includes("InventoryAudit"));
  await deleteRegistryValue(device.id, "HKLM\\SOFTWARE\\MRTA\\InventoryAudit", "CardReaderPath", admin);
  await deleteRegistryValue(device.id, "HKLM\\SOFTWARE\\MRTA", "ImageVersion", admin);
  assert.equal(await getRegistryValue(device.id, "HKLM\\SOFTWARE\\MRTA", "ImageVersion"), null);
  await setRegistryValue(device.id, "HKLM\\SOFTWARE\\MRTA", "ImageVersion", "REG_SZ", "MRTA-W11-2026.09", admin);
  assert.match((await runCommand('Get-ItemProperty -Path "HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion" -Name ProductName', ctx)).output, /Windows 11 Enterprise/);
});

test("Print Spooler disabled: Start fails (1058) until the startup type changes; hints cover both steps", async () => {
  const t = await gen("spooler_disabled", 5);
  const device = await prisma.device.findUniqueOrThrow({ where: { id: t.affectedDeviceId! } });
  const ctx = ctxFor(device.hostname);
  assert.match((await runCommand("Start-Service Spooler", ctx)).output, /disabled/);
  const hints = await getTicketHints(t.id);
  assert.match(hints.powershell.join(" "), /Set-Service -Name Spooler -StartupType Automatic/);
  await runCommand("Set-Service -Name Spooler -StartupType Manual", ctx);
  assert.equal((await validateResolution(t.resolutionCheck!)).ok, false, "still stopped");
  await runCommand("Start-Service Spooler", ctx);
  assert.equal((await validateResolution(t.resolutionCheck!)).ok, true);
});

test("drivers are created lazily for devices that predate the model", async () => {
  const d = await prisma.device.findFirstOrThrow({ where: { retired: false, deviceType: "WINDOWS_DESKTOP" } });
  await prisma.deviceDriver.deleteMany({ where: { deviceId: d.id } });
  await ensureDrivers(d.id);
  const classes = (await listDrivers(d.id)).map((x) => x.deviceClass);
  assert.ok(classes.includes("Display") && classes.includes("Net"));
  assert.ok(!classes.includes("Camera"), "desktops have no webcam");
});
