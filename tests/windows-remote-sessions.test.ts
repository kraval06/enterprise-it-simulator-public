/**
 * Remote Desktop sessions and per-computer Windows Settings: the connection check enforces
 * real device state and permissions, settings stay separate per computer, changes are
 * visible to the other consoles, and remote fixes resolve tickets.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PrismaClient, type Device, type Operator } from "@prisma/client";
import { connectRemoteSession, disconnectRemoteSession, evaluateRemoteAccess } from "../src/server/services/remoteAccessService";
import { applyDeviceSetting, getDeviceSettings } from "../src/server/services/deviceSettingsService";
import { setDnsServers, setNetworkAdapter, setServiceStatus } from "../src/server/services/deviceService";
import { setRegistryValue, getRegistryValue } from "../src/server/services/registryService";
import { setNetworkResourceStatus } from "../src/server/services/networkService";
import { generateScenarioTicket } from "../src/server/scenarios/engine";
import { runLifecycleSweep } from "../src/server/services/ticketLifecycleService";
import { getTicketHints } from "../src/server/services/ticketHintService";
import { startSession } from "../src/server/services/simulationService";
import { ensureSystemOperator } from "../src/lib/ticketGeneratorScheduler";
import { createRng } from "../src/lib/rng";
import { remoteDesktopSupport } from "../src/lib/remoteSupport";
import { activeRemoteWindow, INITIAL_REMOTE_DESKTOP, REMOTE_APPS, remoteDesktopReducer as reduce } from "../src/lib/remoteWindowManager";
import { decideConnectRequest, useRemoteDesktopStore } from "../src/store/remoteDesktopStore";
import { APP_CATALOG } from "../src/components/desktop/appCatalog";
import { primaryAdmin } from "../src/server/services/administratorAccount";

const prisma = new PrismaClient();
let admin: Operator;
let tech: Operator;
let system: Operator;
let sessionId: string;

before(async () => {
  admin = await prisma.operator.findUniqueOrThrow({ where: { username: primaryAdmin().username } });
  tech = await prisma.operator.findUniqueOrThrow({ where: { username: "tech" } });
  system = await ensureSystemOperator();
  sessionId = (await startSession(admin, { difficulty: "MEDIUM", seed: 4242, initialTickets: 0 })).session.id;
});
after(() => prisma.$disconnect());

const used = new Set<string>();
/** A healthy device no other test has touched, whose primary user isn't an IT admin. */
async function freshDevice(type: "WINDOWS_LAPTOP" | "WINDOWS_DESKTOP" = "WINDOWS_LAPTOP"): Promise<Device> {
  const busy = await prisma.ticket.findMany({ where: { archived: false, status: { notIn: ["RESOLVED", "CLOSED"] }, affectedDeviceId: { not: null } }, select: { affectedDeviceId: true } });
  const devices = await prisma.device.findMany({
    where: { retired: false, onlineStatus: "ONLINE", deviceType: type, assignedEmployee: { groupMemberships: { none: { group: { name: { in: ["Domain Admins", "IT-SystemAdmins"] } } } } } },
    orderBy: { hostname: "asc" },
  });
  const device = devices.find((d) => !used.has(d.id) && !busy.some((t) => t.affectedDeviceId === d.id))!;
  used.add(device.id);
  return device;
}

test("a healthy computer connects, and connecting and disconnecting are both audited", async () => {
  const device = await freshDevice();
  const result = await connectRemoteSession(device.id, tech);
  assert.equal(result.ok, true);
  assert.equal(result.hostname, device.hostname);
  await disconnectRemoteSession(device.id, tech);
  const audit = await prisma.auditEvent.findMany({ where: { targetId: device.id, action: { startsWith: "REMOTE_SESSION" } }, orderBy: { timestamp: "asc" } });
  assert.deepEqual(audit.map((a) => [a.action, a.success, a.actorId]), [["REMOTE_SESSION_CONNECT", true, tech.id], ["REMOTE_SESSION_DISCONNECT", true, tech.id]]);
});

test("offline: Remote Desktop is refused and audited; the out-of-band console reaches a device with disabled adapters", async () => {
  const device = await freshDevice();
  await setNetworkAdapter(device.id, { ethernetEnabled: false, wifiEnabled: false }, admin);
  const refused = await connectRemoteSession(device.id, tech);
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "OFFLINE");
  assert.match(refused.message, /both its Ethernet and Wi-Fi adapters are disabled/);
  assert.equal(refused.outOfBandAvailable, true);
  const denied = await prisma.auditEvent.findFirstOrThrow({ where: { targetId: device.id, action: "REMOTE_SESSION_DENIED" } });
  assert.equal(denied.success, false);
  assert.equal((await connectRemoteSession(device.id, tech, "oob")).ok, true);
  await setNetworkAdapter(device.id, { ethernetEnabled: true, wifiEnabled: true }, admin);
  assert.equal((await evaluateRemoteAccess(device.id, tech)).ok, true);
});

test("offline with working adapters means powered off, so the out-of-band console can't help", async () => {
  const device = await freshDevice();
  await prisma.device.update({ where: { id: device.id }, data: { onlineStatus: "OFFLINE" } });
  const refused = await evaluateRemoteAccess(device.id, tech);
  assert.equal(refused.code, "OFFLINE");
  assert.equal(refused.outOfBandAvailable, false);
  assert.equal((await evaluateRemoteAccess(device.id, tech, "oob")).ok, false, "the console can't skip the check");
  await prisma.device.update({ where: { id: device.id }, data: { onlineStatus: "ONLINE" } });
});

test("Remote Desktop turned off: refused until re-enabled, and Settings, the registry and the check all agree", async () => {
  const device = await freshDevice();
  await applyDeviceSetting(device.id, { action: "remote-desktop", enabled: false }, tech);
  const refused = await evaluateRemoteAccess(device.id, tech);
  assert.equal(refused.code, "RDP_DISABLED");
  assert.match(refused.message, /Remote Desktop is turned off/);
  const key = "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server";
  assert.equal(await getRegistryValue(device.id, key, "fDenyTSConnections"), "1");
  await setRegistryValue(device.id, key, "fDenyTSConnections", "REG_DWORD", "0", tech);
  assert.equal((await prisma.device.findUniqueOrThrow({ where: { id: device.id } })).remoteDesktopEnabled, true);
  assert.equal((await evaluateRemoteAccess(device.id, tech)).ok, true);
});

test("a firewall rule blocking port 3389 refuses Remote Desktop", async () => {
  const device = await freshDevice();
  const rule = await prisma.firewallRule.create({ data: { deviceId: device.id, name: "Block RDP", direction: "Inbound", action: "Block", protocol: "TCP", localPort: "3389", enabled: true } });
  assert.equal((await evaluateRemoteAccess(device.id, tech)).code, "FIREWALL_BLOCKED");
  await prisma.firewallRule.delete({ where: { id: rule.id } });
  assert.equal((await evaluateRemoteAccess(device.id, tech)).ok, true);
});

test("network path: an outage refuses even the console; a degraded path connects with a warning", async () => {
  const device = await freshDevice();
  const core = await prisma.networkResource.findFirstOrThrow({ where: { name: "HQ-CORE-SW01" } });
  await setNetworkResourceStatus(core.id, "Offline", admin);
  try {
    const refused = await evaluateRemoteAccess(device.id, tech);
    assert.equal(refused.code, "NETWORK_PATH");
    assert.match(refused.message, /HQ-CORE-SW01/);
    assert.equal(refused.outOfBandAvailable, false);
    assert.equal((await evaluateRemoteAccess(device.id, tech, "oob")).ok, false);
    await setNetworkResourceStatus(core.id, "Degraded", admin);
    const slow = await evaluateRemoteAccess(device.id, tech);
    assert.equal(slow.ok, true);
    assert.match(slow.warnings.join(), /degraded/);
  } finally {
    await setNetworkResourceStatus(core.id, "Online", admin);
  }
});

test("wrong DNS still connects, and the session warns about it", async () => {
  const device = await freshDevice();
  await setDnsServers(device.id, "8.8.8.8", admin);
  const result = await evaluateRemoteAccess(device.id, tech);
  assert.equal(result.ok, true);
  assert.match(result.warnings.join(), /non-corporate DNS/);
  await setDnsServers(device.id, "10.10.1.10,10.10.1.11", admin);
});

test("permissions: technicians need an open ticket for an IT admin's workstation, and can't reach servers; admins can", async () => {
  const privileged = await prisma.device.findFirstOrThrow({ where: { retired: false, onlineStatus: "ONLINE", assignedEmployee: { groupMemberships: { some: { group: { name: "IT-SystemAdmins" } } } } } });
  const refused = await connectRemoteSession(privileged.id, tech);
  assert.equal(refused.code, "UNAUTHORIZED");
  assert.equal(refused.outOfBandAvailable, false);
  assert.equal((await evaluateRemoteAccess(privileged.id, tech, "oob")).ok, false, "the console can't skip permissions");
  assert.equal((await evaluateRemoteAccess(privileged.id, admin)).ok, true);

  const ticket = await prisma.ticket.create({
    data: { number: `INCTEST${Date.now()}`, shortDescription: "Support on an admin workstation", description: "Test", requestingEmployeeId: privileged.assignedEmployeeId!, affectedDeviceId: privileged.id, sessionId, category: "Hardware", slaDeadline: new Date(Date.now() + 3600_000) },
  });
  assert.equal((await evaluateRemoteAccess(privileged.id, tech)).ok, true, "an open ticket for this computer is the reason on record");
  await prisma.ticket.update({ where: { id: ticket.id }, data: { status: "CLOSED" } });
  assert.equal((await evaluateRemoteAccess(privileged.id, tech)).code, "UNAUTHORIZED");
  await prisma.ticket.delete({ where: { id: ticket.id } });

  const server = await prisma.device.create({ data: { hostname: `MRTA-SRVT${Date.now() % 100000}`, deviceType: "WINDOWS_SERVER" } });
  assert.equal((await evaluateRemoteAccess(server.id, tech)).code, "UNAUTHORIZED");
  assert.equal((await evaluateRemoteAccess(server.id, admin)).ok, true);
  await prisma.device.delete({ where: { id: server.id } });
});

test("unsupported and retired devices are refused with a reason, and Intune's button uses the same rule", async () => {
  assert.equal(remoteDesktopSupport({ deviceType: "WINDOWS_LAPTOP", retired: false }).supported, true);
  assert.equal(remoteDesktopSupport({ deviceType: "WINDOWS_DESKTOP", retired: false }).supported, true);
  assert.match(remoteDesktopSupport({ deviceType: "TABLET", retired: false }).reason!, /no compatible remote desktop/);
  assert.match(remoteDesktopSupport({ deviceType: "WINDOWS_LAPTOP", retired: true }).reason!, /retired/);
  const tablet = await prisma.device.create({ data: { hostname: `MRTA-TABT${Date.now() % 100000}`, deviceType: "TABLET" } });
  assert.equal((await evaluateRemoteAccess(tablet.id, admin)).code, "UNSUPPORTED");
  assert.equal((await evaluateRemoteAccess(tablet.id, admin, "oob")).ok, false);
  await prisma.device.delete({ where: { id: tablet.id } });
  assert.equal((await evaluateRemoteAccess("no-such-device", admin)).code, "NOT_FOUND");
});

test("settings are per computer: changing one never changes another", async () => {
  const a = await freshDevice();
  const b = await freshDevice();
  const bBefore = await getDeviceSettings(b.id);

  await applyDeviceSetting(a.id, { action: "display", resolution: "2560 x 1440", scale: 150, nightLight: true }, tech);
  await applyDeviceSetting(a.id, { action: "bluetooth", enabled: false }, tech);
  const aPrinters = await getDeviceSettings(a.id);
  await applyDeviceSetting(a.id, { action: "printer-add", printerId: aPrinters.otherPrinters[0].id }, tech);
  await applyDeviceSetting(a.id, { action: "printer-default", printerId: aPrinters.otherPrinters[0].id }, tech);
  await applyDeviceSetting(a.id, { action: "peripheral-remove", peripheralId: aPrinters.peripherals[0].id }, tech);

  const aAfter = await getDeviceSettings(a.id);
  assert.equal(aAfter.display.resolution, "2560 x 1440");
  assert.equal(aAfter.display.scale, 150);
  assert.equal(aAfter.display.nightLight, true);
  assert.equal(aAfter.bluetooth.enabled, false);
  assert.ok(aAfter.peripherals.every((p) => p.connection !== "Bluetooth" || !p.connected), "Bluetooth off disconnects Bluetooth devices");
  assert.equal(aAfter.printers.find((p) => p.isDefault)!.id, aPrinters.otherPrinters[0].id);
  assert.equal(aAfter.printers.filter((p) => p.isDefault).length, 1);
  assert.equal(aAfter.peripherals.length, aPrinters.peripherals.length - 1);

  assert.deepEqual(await getDeviceSettings(b.id), bBefore, "the other computer is untouched");
  const audit = await prisma.auditEvent.count({ where: { targetId: a.id, action: "DEVICE_SETTING_CHANGE" } });
  assert.ok(audit >= 5, "every change is audited");
});

test("settings validate input and refuse another computer's rows", async () => {
  const a = await freshDevice();
  const b = await freshDevice();
  const bPeripheral = (await getDeviceSettings(b.id)).peripherals[0];
  await assert.rejects(applyDeviceSetting(a.id, { action: "display", resolution: "9 x 9" }, tech), /resolution must be one of/);
  await assert.rejects(applyDeviceSetting(a.id, { action: "display", scale: 999 }, tech), /scale must be one of/);
  await assert.rejects(applyDeviceSetting(a.id, { action: "peripheral-remove", peripheralId: bPeripheral.id }, tech), /isn't attached to this computer/);
  await assert.rejects(applyDeviceSetting(a.id, { action: "peripheral-pair", name: "Not a device" }, tech), /pairing range/);
  await assert.rejects(applyDeviceSetting(a.id, { action: "printer-default", printerId: "nope" }, tech), /isn't installed/);
  await applyDeviceSetting(a.id, { action: "bluetooth", enabled: false }, tech);
  const unpaired = (await getDeviceSettings(a.id)).bluetooth.pairable[0];
  await assert.rejects(applyDeviceSetting(a.id, { action: "peripheral-pair", name: unpaired.name }, tech), /Turn Bluetooth on first/);
  await applyDeviceSetting(a.id, { action: "bluetooth", enabled: true }, tech);
});

test("desktops have no Bluetooth adapter; storage, peripherals and printers come from the device's own record", async () => {
  const desktop = await freshDevice("WINDOWS_DESKTOP");
  const settings = await getDeviceSettings(desktop.id);
  assert.equal(settings.bluetooth.supported, false);
  assert.deepEqual(settings.bluetooth.pairable, []);
  await assert.rejects(applyDeviceSetting(desktop.id, { action: "bluetooth", enabled: true }, tech), /doesn't have a Bluetooth adapter/);
  assert.equal(settings.storage.disk.sizeGB, desktop.storageGB);
  assert.ok(settings.peripherals.length > 0);
  assert.ok(settings.printers.length > 0, "defaults come from the primary user's site");
  assert.equal(settings.printers.filter((p) => p.isDefault).length, 1);
  // Defaults are created once: removing one doesn't bring it back on the next read.
  await applyDeviceSetting(desktop.id, { action: "peripheral-remove", peripheralId: settings.peripherals[0].id }, tech);
  assert.equal((await getDeviceSettings(desktop.id)).peripherals.length, settings.peripherals.length - 1);
});

test("a fix made in a session is on the same device record Intune reads, and resolves its ticket", async () => {
  const ticket = await generateScenarioTicket({ actor: system, sessionId, scenarioIds: ["device_offline"], rng: createRng(31) });
  assert.ok(ticket);
  const deviceId = ticket!.affectedDeviceId!;
  assert.equal((await evaluateRemoteAccess(deviceId, tech)).code, "OFFLINE");
  assert.equal((await connectRemoteSession(deviceId, tech, "oob")).ok, true, "the ticket stays solvable remotely");
  const hints = await getTicketHints(ticket!.id);
  assert.equal(hints.tool.appId, "remote-desktop");
  assert.match(hints.diagnosis.join(" "), /out-of-band console/);

  // Settings > Network & internet calls the same service.
  await setNetworkAdapter(deviceId, { ethernetEnabled: true }, tech);
  await runLifecycleSweep();
  assert.equal((await prisma.ticket.findUniqueOrThrow({ where: { id: ticket!.id } })).status, "RESOLVED");
  assert.equal((await prisma.device.findUniqueOrThrow({ where: { id: deviceId } })).onlineStatus, "ONLINE");
  assert.equal((await evaluateRemoteAccess(deviceId, tech)).ok, true, "Remote Desktop works again");
});

test("a stopped service fixed in a session resolves its ticket automatically", async () => {
  const ticket = await generateScenarioTicket({ actor: system, sessionId, scenarioIds: ["windows_update_stalled"], rng: createRng(32) });
  assert.ok(ticket);
  const deviceId = ticket!.affectedDeviceId!;
  assert.equal((await evaluateRemoteAccess(deviceId, tech)).ok, true);
  await setServiceStatus(deviceId, "wuauserv", "Running", tech);
  await runLifecycleSweep();
  assert.notEqual((await prisma.ticket.findUniqueOrThrow({ where: { id: ticket!.id } })).status, "RESOLVED", "a partial fix doesn't resolve it");
  const { checkForUpdates, installUpdates } = await import("../src/server/services/windowsUpdateService");
  const { restartDevice } = await import("../src/server/services/deviceService");
  await checkForUpdates(deviceId, tech);
  await installUpdates(deviceId, "all", tech);
  await restartDevice(deviceId, tech);
  await runLifecycleSweep();
  assert.equal((await prisma.ticket.findUniqueOrThrow({ where: { id: ticket!.id } })).status, "RESOLVED");
});

test("the remote window manager: open, switch, minimize, maximize and close keep each window's state", () => {
  let s = reduce(INITIAL_REMOTE_DESKTOP, { type: "setStart", open: true });
  s = reduce(s, { type: "open", appId: "settings" });
  assert.equal(s.startOpen, false, "opening closes the Start menu");
  assert.equal(s.windows[0].maximized, true, "opens maximized");
  s = reduce(s, { type: "open", appId: "services" });
  assert.equal(activeRemoteWindow(s)!.appId, "services");

  s = reduce(s, { type: "focus", appId: "settings" });
  assert.equal(activeRemoteWindow(s)!.appId, "settings", "one click on the taskbar switches");
  s = reduce(s, { type: "focus", appId: "settings" });
  assert.equal(s.windows.find((w) => w.appId === "settings")!.minimized, false, "clicking the active window never minimizes it");

  s = reduce(s, { type: "minimize", appId: "settings" });
  assert.equal(s.windows.length, 2, "a minimized window stays open");
  assert.equal(activeRemoteWindow(s)!.appId, "services");
  s = reduce(s, { type: "open", appId: "settings" });
  assert.equal(s.windows.filter((w) => w.appId === "settings").length, 1, "single instance");
  assert.equal(activeRemoteWindow(s)!.appId, "settings");

  s = reduce(s, { type: "toggleMaximize", appId: "settings" });
  s = reduce(s, { type: "move", appId: "settings", x: 5, y: 6 });
  s = reduce(s, { type: "resize", appId: "settings", width: 10, height: 10 });
  const w = s.windows.find((x) => x.appId === "settings")!;
  assert.deepEqual([w.maximized, w.x, w.y, w.width, w.height], [false, 5, 6, 360, 240]);

  s = reduce(s, { type: "close", appId: "settings" });
  s = reduce(s, { type: "close", appId: "services" });
  assert.equal(activeRemoteWindow(s), null);
  assert.ok(REMOTE_APPS.some((a) => a.id === "settings"));
});

test("connect requests: new session, same computer, or a confirmed switch; never a silent replacement", () => {
  assert.equal(decideConnectRequest(null, "a"), "connect");
  assert.equal(decideConnectRequest("a", "a"), "already-connected");
  assert.equal(decideConnectRequest("a", "b"), "confirm-switch");
  const store = useRemoteDesktopStore.getState();
  store.requestConnection("a", "HOST-A");
  const first = useRemoteDesktopStore.getState().request!;
  store.requestConnection("b", "HOST-B");
  const second = useRemoteDesktopStore.getState().request!;
  assert.deepEqual([second.deviceId, second.hostname], ["b", "HOST-B"]);
  store.clearRequest(first.nonce);
  assert.ok(useRemoteDesktopStore.getState().request, "clearing an old request leaves the newer one");
  store.clearRequest(second.nonce);
  assert.equal(useRemoteDesktopStore.getState().request, null);
});

test("Settings is gone from the main desktop, and the source shows it lives in the remote session", () => {
  assert.ok(!APP_CATALOG.some((a) => (a.id as string) === "settings"), "no main-desktop app");
  const session = readFileSync("src/components/apps/remote-desktop/RemoteSession.tsx", "utf8");
  assert.match(session, /<SettingsApp deviceId=\{deviceId\}/, "scoped to the session's device");
  const detail = readFileSync("src/components/apps/intune/DeviceDetail.tsx", "utf8");
  assert.match(detail, /requestConnection\(device\.id, device\.hostname\)/, "Intune targets its own device record");
  const tray = readFileSync("src/components/desktop/TrayFlyouts.tsx", "utf8");
  assert.doesNotMatch(tray, /launchApp\("settings"\)/);
});

test("the test runner keeps tests away from the real database", () => {
  assert.match(process.env.DATABASE_URL ?? "", /mrta-test-db-/, "npm test must set a throwaway DATABASE_URL");
});
