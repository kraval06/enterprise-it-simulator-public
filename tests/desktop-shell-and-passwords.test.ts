/**
 * Taskbar ordering, the shared icon registry, remote desktop shortcuts from each
 * computer's real inventory, desktop icon placement, and the simulator password policy.
 * Runs against the throwaway test database (npm test), never prisma/dev.db.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { PrismaClient, type Operator } from "@prisma/client";
import { checkPassword, passwordPolicyError, PASSWORD_MIN_LENGTH } from "../src/lib/passwordPolicy";
import { DEFAULT_PINNED, edgeScrollSpeed, moveItem, parsePrefs, shiftFor, slotAt, taskbarItems } from "../src/lib/taskbarOrder";
import { remoteAppsForDevice, SOFTWARE_SHORTCUTS, WINDOWS_SHORTCUTS } from "../src/lib/remoteApps";
import { REMOTE_APPS } from "../src/lib/remoteWindowManager";
import { arrangeIcons, moveIconTo } from "../src/components/desktop/desktopIconLayout";
import { APP_CATALOG } from "../src/components/desktop/appCatalog";
import { APP_ICONS } from "../src/components/icons/appIcons";
import { launchRemoteApp, listRemoteApps } from "../src/server/services/remoteAppService";
import { applyIssue, runMaintenance } from "../src/server/services/deviceIssueService";
import { createOperator, changeOwnPassword } from "../src/server/services/operatorService";
import { createPortalAccount, resetPortalPassword, changePortalPassword } from "../src/server/services/portalService";
import { resetAdPassword } from "../src/server/services/employeeService";
import { ensureDomainPasswordPolicy } from "../src/server/services/accountPolicyService";
import { verifyPassword } from "../src/lib/auth";
import { primaryAdmin } from "../src/server/services/administratorAccount";

const prisma = new PrismaClient();
let admin: Operator;

before(async () => {
  admin = await prisma.operator.findUniqueOrThrow({ where: { username: primaryAdmin().username } });
});
after(() => prisma.$disconnect());

// ── Password policy ───────────────────────────────────────────────────────────

test("password policy: exactly 8 compliant characters pass; each missing category fails", () => {
  assert.equal(PASSWORD_MIN_LENGTH, 8);
  assert.equal(checkPassword("Test123!").ok, true, "the example from the spec");
  assert.equal(checkPassword("Te12!ab").ok, false, "seven characters");
  assert.match(passwordPolicyError("Te12!ab")!, /at least 8 characters/);
  assert.match(passwordPolicyError("test123!")!, /one uppercase letter/);
  assert.match(passwordPolicyError("TEST123!")!, /one lowercase letter/);
  assert.match(passwordPolicyError("Testabc!")!, /one number/);
  assert.match(passwordPolicyError("Test1234")!, /one special character/);
  assert.equal(checkPassword("A much Longer passphrase #42").ok, true, "longer compliant passwords pass");
  assert.equal(passwordPolicyError("Test123!"), null);
  // Several failures are all reported.
  assert.deepEqual(checkPassword("abc").missing.map((m) => m.id), ["length", "upper", "number", "special"]);
});

test("password policy: operator creation and password change enforce it; 8 characters work end to end", async () => {
  const username = `pw.${randomBytes(3).toString("hex")}`;
  await assert.rejects(createOperator({ username, password: "Short1!", displayName: "Policy Test", role: "TECHNICIAN" }, admin), /at least 8 characters/);
  await assert.rejects(createOperator({ username, password: "nouppercase1!", displayName: "Policy Test", role: "TECHNICIAN" }, admin), /one uppercase letter/);
  const created = await createOperator({ username, password: "Test123!", displayName: "Policy Test", role: "TECHNICIAN" }, admin);
  const op = await prisma.operator.findUniqueOrThrow({ where: { id: created.id } });
  assert.equal(await verifyPassword("Test123!", op.passwordHash), true);
  await assert.rejects(changeOwnPassword(op, "Test123!", "Nospecial1", null), /one special character/);
  await changeOwnPassword(op, "Test123!", "Next456#", null);
  assert.equal(await verifyPassword("Next456#", (await prisma.operator.findUniqueOrThrow({ where: { id: op.id } })).passwordHash), true);
  const audits = await prisma.auditEvent.findMany({ where: { targetId: op.id } });
  for (const a of audits) assert.doesNotMatch(a.details ?? "", /Test123!|Next456#/, "no plaintext password in the audit log");
  await prisma.operator.delete({ where: { id: op.id } });
});

test("password policy: portal accounts and AD/Entra resets use the same rules; resets update the portal sign-in", async () => {
  const employee = await prisma.employee.findFirstOrThrow({ where: { employmentStatus: "ACTIVE", adEnabled: true, portalAccount: null, username: { not: primaryAdmin().username } }, orderBy: { username: "desc" } });
  await assert.rejects(createPortalAccount(employee.id, "Te12!ab", admin), /at least 8 characters/);
  const account = await createPortalAccount(employee.id, "Port123!", admin);
  const portalOp = await prisma.operator.findUniqueOrThrow({ where: { id: account.id } });
  await assert.rejects(resetPortalPassword(account.id, "weakpass", admin), /uppercase/);
  await changePortalPassword(portalOp, "Port123!", "Port456$", (await prisma.session.create({ data: { operatorId: portalOp.id, expiresAt: new Date(Date.now() + 60_000) } })).id);

  // ADUC / Entra reset: rejected without touching the account when weak.
  const before = (await prisma.employee.findUniqueOrThrow({ where: { id: employee.id } })).adPasswordLastSet;
  await assert.rejects(resetAdPassword(employee.id, admin, "abcdefgh"), /requirements/);
  assert.deepEqual((await prisma.employee.findUniqueOrThrow({ where: { id: employee.id } })).adPasswordLastSet, before, "a refused reset changes nothing");
  await resetAdPassword(employee.id, admin, "Reset12!");
  const after = await prisma.employee.findUniqueOrThrow({ where: { id: employee.id } });
  assert.ok(after.adPasswordLastSet > before, "password_reset checks still see the reset");
  const portal = await prisma.operator.findUniqueOrThrow({ where: { id: account.id } });
  assert.equal(await verifyPassword("Reset12!", portal.passwordHash), true, "the portal sign-in takes the new temporary password");
  assert.equal(portal.mustChangePassword, true);
  const audits = await prisma.auditEvent.findMany({ where: { OR: [{ targetId: employee.id }, { targetId: account.id }] } });
  for (const a of audits) assert.doesNotMatch(a.details ?? "", /Port123!|Port456\$|Reset12!/);
  // Ticket solvers and Set-ADUser -Reset still reset without a typed password.
  await resetAdPassword(employee.id, admin);
});

test("password policy: existing credentials keep working; the GPO shows the enforced policy without a reseed", async () => {
  const tech = await prisma.operator.findUniqueOrThrow({ where: { username: "tech" } });
  assert.equal(await verifyPassword("Tech123!", tech.passwordHash), true, "seeded credentials aren't invalidated");
  const gpo = await prisma.groupPolicyObject.findFirstOrThrow({ where: { name: "Default Domain Password Policy" } });
  const old = { ...JSON.parse(gpo.settingsJson), minLength: 12 };
  await prisma.groupPolicyObject.update({ where: { id: gpo.id }, data: { settingsJson: JSON.stringify(old) } });
  assert.equal(await ensureDomainPasswordPolicy(), true);
  const now = JSON.parse((await prisma.groupPolicyObject.findUniqueOrThrow({ where: { id: gpo.id } })).settingsJson);
  assert.equal(now.minLength, 8);
  assert.equal(now.maxAgeDays, old.maxAgeDays, "other settings are kept");
  assert.equal(now.lockoutThreshold, old.lockoutThreshold);
  assert.equal(await ensureDomainPasswordPolicy(), false, "idempotent");
});

// ── Taskbar ordering ──────────────────────────────────────────────────────────

test("taskbar: pinned and running apps in the saved order; new apps append; closed unpinned apps drop out", () => {
  const pinned = ["service-desk", "intune", "active-directory", "remote-desktop", "asset-management"];
  let order = [...pinned];
  // Drag Remote Desktop between Service Desk and Intune.
  order = moveItem(taskbarItems(order, pinned, []), 3, 1);
  assert.deepEqual(order, ["service-desk", "remote-desktop", "intune", "active-directory", "asset-management"]);
  // Opening an unpinned app adds it at the end; opening a pinned one doesn't move it.
  assert.deepEqual(taskbarItems(order, pinned, ["intune", "powershell"]), [...order, "powershell"]);
  // A running unpinned app can be reordered too, and the order holds while it runs.
  const withPs = moveItem(taskbarItems(order, pinned, ["powershell"]), 5, 0);
  assert.equal(taskbarItems(withPs, pinned, ["powershell"])[0], "powershell");
  // Closing it removes it; pinned apps stay put.
  assert.deepEqual(taskbarItems(withPs, pinned, []), order);
  assert.deepEqual([...DEFAULT_PINNED], pinned);
});

test("taskbar: drag geometry: slot under the pointer, neighbours shift towards the gap, edge auto-scroll", () => {
  assert.equal(slotAt(-30, 48, 5), 0);
  assert.equal(slotAt(48 * 2 + 10, 48, 5), 2);
  assert.equal(slotAt(9999, 48, 5), 4);
  // Moving item 3 to slot 1: items 1 and 2 shift right; item 0 and 4 stay.
  assert.deepEqual([0, 1, 2, 3, 4].map((i) => shiftFor(i, 3, 1)), [0, 1, 1, 0, 0]);
  assert.deepEqual([0, 1, 2, 3, 4].map((i) => shiftFor(i, 0, 2)), [0, -1, -1, 0, 0]);
  assert.ok(edgeScrollSpeed(105, 100, 500) < 0, "near the left edge scrolls left");
  assert.ok(edgeScrollSpeed(495, 100, 500) > 0, "near the right edge scrolls right");
  assert.equal(edgeScrollSpeed(300, 100, 500), 0);
});

test("taskbar: saved preferences tolerate junk and drop apps that no longer exist", () => {
  const known = APP_CATALOG.map((a) => a.id);
  assert.equal(parsePrefs(null, known), null);
  assert.equal(parsePrefs("{nope", known), null);
  assert.deepEqual(parsePrefs(JSON.stringify({ pinned: ["intune", "gone-app", 4, "intune"], order: "x" }), known), { pinned: ["intune"], order: [] });
});

// ── Icons ─────────────────────────────────────────────────────────────────────

test("icons: every app, remote tool and installed-software shortcut has an icon; unrelated apps don't share one", () => {
  const icons = APP_ICONS as Record<string, unknown>;
  for (const a of APP_CATALOG) assert.ok(icons[a.id], `${a.id} has an icon`);
  for (const a of REMOTE_APPS) assert.ok(icons[`remote:${a.id}`], `remote ${a.id} has an icon`);
  for (const s of [...WINDOWS_SHORTCUTS, ...Object.values(SOFTWARE_SHORTCUTS).flat()]) assert.ok(icons[s.iconKey], `${s.key} has an icon`);
  const mainIcons = APP_CATALOG.map((a) => icons[a.id]);
  assert.equal(new Set(mainIcons).size, mainIcons.length, "each desktop app has its own icon");
  const remoteIcons = REMOTE_APPS.map((a) => icons[`remote:${a.id}`]);
  assert.equal(new Set(remoteIcons).size, remoteIcons.length, "each remote tool has its own icon");
});

// ── Remote desktop shortcuts ──────────────────────────────────────────────────

test("remote desktop: shortcuts come from the computer's own inventory, not a fixed list", async () => {
  const withSlack = await prisma.device.findFirstOrThrow({ where: { retired: false, installedApps: { some: { appName: "Slack", status: "SUCCEEDED" } } }, include: { installedApps: true } });
  const withoutSlack = await prisma.device.findFirstOrThrow({ where: { retired: false, installedApps: { none: { appName: "Slack" } } }, include: { installedApps: true } });
  const a = await listRemoteApps(withSlack.id);
  const b = await listRemoteApps(withoutSlack.id);
  for (const tool of REMOTE_APPS) {
    assert.ok(a.some((x) => x.id === tool.id), `${tool.title} on every Windows computer`);
    assert.ok(b.some((x) => x.id === tool.id));
  }
  assert.ok(a.some((x) => x.id === "app:slack"));
  assert.ok(!b.some((x) => x.id === "app:slack"), "no Slack shortcut where Slack isn't installed");
  assert.equal(a.length, new Set(a.map((x) => x.id)).size, "no duplicate shortcuts");
  // Microsoft 365 Apps puts Outlook, Word, Excel and Teams on the desktop.
  const m365 = await prisma.device.findFirstOrThrow({ where: { retired: false, installedApps: { some: { appName: "Microsoft 365 Apps for Enterprise", status: "SUCCEEDED" } } } });
  const ids = (await listRemoteApps(m365.id)).map((x) => x.id);
  for (const k of ["app:outlook", "app:word", "app:excel", "app:teams", "app:onedrive"]) assert.ok(ids.includes(k as never), k);
  // A failed deployment isn't installed; a non-Windows device has no Windows tools.
  assert.ok(!remoteAppsForDevice({ operatingSystem: "Windows 11 Pro", installedApps: [{ appName: "Slack", status: "FAILED" }] }).some((x) => x.id === "app:slack"));
  assert.deepEqual(remoteAppsForDevice({ operatingSystem: "iOS 18", installedApps: [] }), []);
});

test("remote desktop: launching an installed app reflects the computer's real faults, and the fix", async () => {
  const device = await prisma.device.findFirstOrThrow({ where: { retired: false, onlineStatus: "ONLINE", installedApps: { some: { appName: "Microsoft 365 Apps for Enterprise", status: "SUCCEEDED" } }, issues: { none: { clearedAt: null } } }, orderBy: { hostname: "asc" } });
  assert.equal((await launchRemoteApp(device.id, "outlook")).state === "FAILED", false);
  await applyIssue(prisma, device.id, "OUTLOOK_PROFILE");
  const broken = await launchRemoteApp(device.id, "outlook");
  assert.equal(broken.state, "FAILED");
  assert.match(broken.messages.join(" "), /profile/);
  assert.notEqual((await launchRemoteApp(device.id, "excel")).state, "FAILED", "Excel isn't affected by an Outlook profile");
  await runMaintenance(device.id, "outlook-new-profile", admin);
  assert.notEqual((await launchRemoteApp(device.id, "outlook")).state, "FAILED");
  const noSlack = await prisma.device.findFirstOrThrow({ where: { retired: false, installedApps: { none: { appName: "Slack" } } } });
  await assert.rejects(launchRemoteApp(noSlack.id, "slack"), /isn't installed/);
});

test("remote desktop: icon grid fills columns top to bottom, keeps saved cells, never overlaps", () => {
  const ids = Array.from({ length: 11 }, (_, i) => `a${i}`);
  const fresh = arrangeIcons(ids, {}, 4);
  assert.deepEqual(fresh.a0, { col: 0, row: 0 });
  assert.deepEqual(fresh.a3, { col: 0, row: 3 });
  assert.deepEqual(fresh.a4, { col: 1, row: 0 });
  const cells = (l: Record<string, { col: number; row: number }>) => new Set(Object.values(l).map((c) => `${c.col}:${c.row}`)).size;
  assert.equal(cells(fresh), ids.length, "no two icons share a cell");
  // A saved position is kept; a saved row that no longer fits reflows instead of going below the taskbar.
  const saved = arrangeIcons(ids, { a5: { col: 5, row: 1 }, a6: { col: 0, row: 9 } }, 4);
  assert.deepEqual(saved.a5, { col: 5, row: 1 });
  assert.ok(saved.a6.row < 4);
  assert.equal(cells(saved), ids.length);
  // Dropping onto an occupied cell swaps.
  const moved = moveIconTo(fresh, "a0", { col: 1, row: 0 });
  assert.deepEqual(moved.a0, { col: 1, row: 0 });
  assert.deepEqual(moved.a4, { col: 0, row: 0 });
});
