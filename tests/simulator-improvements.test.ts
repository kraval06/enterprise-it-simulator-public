/**
 * Tests for the desktop-shell, ADUC, Service Desk restart/hints, and administrator
 * account changes. Like admin-workflows.test.ts these run against the real seeded
 * SQLite database through the real service functions — no mocks.
 *
 * Run with: npm test   (prerequisite: npm run db:seed, with MRTA_ADMIN_PASSWORD in .env)
 *
 * Test order matters within this file (node:test runs a file's tests sequentially):
 * hint tests run against the seeded tickets first, then the simulation restart
 * replaces them and later tests exercise the freshly generated batch.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import bcrypt from "bcryptjs";
import { PrismaClient, type Operator } from "@prisma/client";
import { APP_CATALOG } from "../src/components/desktop/appCatalog";
import { searchApps } from "../src/components/desktop/appSearch";
import { layoutDesktopIcons, iconsPerColumn, DESKTOP_ICON_METRICS } from "../src/components/desktop/desktopIconLayout";
import { useWindowStore, defaultRestoreBounds, TASKBAR_HEIGHT } from "../src/store/windowStore";
import { sortUsers, nextSort } from "../src/components/apps/active-directory/userSort";
import { searchEmployees } from "../src/server/services/employeeService";
import {
  ensurePrimaryAdministrator,
  requireAdminPasswordFromEnv,
  primaryAdmin,
  LEGACY_ADMIN_USERNAME,
} from "../src/server/services/administratorAccount";
import { restartSimulation, getActiveSimulationSession, DEFAULT_RESTART_TICKET_COUNT } from "../src/server/services/simulationService";
import { getTicketHints } from "../src/server/services/ticketHintService";
import { validateResolution } from "../src/server/services/ticketService";
import { runCommand } from "../src/server/services/commandService";
import { enableBitlocker } from "../src/server/services/deviceService";

try {
  process.loadEnvFile(".env");
} catch {
  // rely on the inherited environment
}

const prisma = new PrismaClient();
let admin: Operator;
let tech: Operator;

before(async () => {
  admin = await prisma.operator.findUniqueOrThrow({ where: { username: primaryAdmin().username } });
  tech = await prisma.operator.findFirstOrThrow({ where: { role: "TECHNICIAN", isSystem: false } });
});

after(async () => {
  await prisma.$disconnect();
});

// ── 1. Desktop icon wrapping ────────────────────────────────────────────────────

test("desktop icons fill top-to-bottom and wrap into new columns at multiple screen heights", () => {
  const m = DESKTOP_ICON_METRICS;
  for (const viewportHeight of [1080, 900, 768, 600, 480, 360]) {
    const available = viewportHeight - TASKBAR_HEIGHT;
    const placements = layoutDesktopIcons(14, available);
    const rows = iconsPerColumn(available);
    assert.equal(placements.length, 14);
    for (const [i, p] of placements.entries()) {
      // Every icon stays fully above the taskbar (no vertical overflow).
      assert.ok(p.top + m.cellHeight <= available - m.padding + 0.001 || rows === 1, `icon ${i} overflows at ${viewportHeight}px`);
      // Column-major order: fills a column before starting the next one to the right.
      assert.equal(p.column, Math.floor(i / rows));
      assert.equal(p.row, i % rows);
    }
    const positions = new Set(placements.map((p) => `${p.left},${p.top}`));
    assert.equal(positions.size, 14, "no two icons overlap");
  }
  assert.equal(new Set(layoutDesktopIcons(14, 1080 - TASKBAR_HEIGHT).map((p) => p.column)).size, 2);
  assert.equal(new Set(layoutDesktopIcons(14, 480 - TASKBAR_HEIGHT).map((p) => p.column)).size, 4);
  // A tiny viewport still places every icon (one per column) rather than dropping any.
  assert.equal(iconsPerColumn(40), 1);
});

// ── 2. Start menu search ────────────────────────────────────────────────────────

test("Start menu search: case-insensitive, partial, and alias matching over the shared catalog", () => {
  const top = (q: string) => searchApps(APP_CATALOG, q)[0]?.id;
  assert.equal(top("aduc"), "active-directory");
  assert.equal(top("tickets"), "service-desk");
  assert.equal(top("devices"), "intune");
  assert.equal(top("SERVICE"), "service-desk");
  assert.equal(top("activ"), "active-directory");
  assert.deepEqual(searchApps(APP_CATALOG, "dire").map((a) => a.id).slice(0, 2), ["employee-directory", "active-directory"]);
  assert.equal(top("kb"), "knowledge-base");
  assert.equal(top("rdp"), "remote-desktop");
  assert.equal(top("powershell"), "powershell");
  assert.equal(top("  intune  "), "intune");
  assert.deepEqual(searchApps(APP_CATALOG, "no-such-app-xyz"), []);
  assert.deepEqual(searchApps(APP_CATALOG, "   "), []);
  // Every app in the catalog is findable by its own full title.
  for (const app of APP_CATALOG) {
    assert.ok(searchApps(APP_CATALOG, app.title.toLowerCase()).some((a) => a.id === app.id), app.title);
  }
});

// ── 3. Window manager: maximized by default, single instance, restore ───────────

test("windows open maximized above the taskbar, are single-instance, and restore to sensible bounds", () => {
  const store = useWindowStore;
  store.setState({ windows: [], nextZ: 10, startMenuOpen: true });

  for (const app of APP_CATALOG) {
    store.getState().openApp(app.id, app.title, { width: app.width, height: app.height });
  }
  const { windows } = store.getState();
  assert.equal(windows.length, APP_CATALOG.length, "every catalog app opens");
  assert.equal(store.getState().startMenuOpen, false, "launching closes the Start menu");
  for (const w of windows) {
    assert.equal(w.maximized, true);
    assert.equal(w.height, 800 - TASKBAR_HEIGHT, "fills the usable area, taskbar stays visible");
    assert.ok(w.prevBounds && w.prevBounds.width <= 1280 && w.prevBounds.height <= 800 - TASKBAR_HEIGHT);
  }
  const last = windows[windows.length - 1];
  assert.equal(Math.max(...windows.map((w) => w.zIndex)), last.zIndex, "newest window is in front");

  // Minimize, then relaunch from another entry point: same window comes back, no duplicate.
  const sd = windows.find((w) => w.appId === "service-desk")!;
  store.getState().minimizeWindow(sd.id);
  store.getState().openApp("service-desk", "Service Desk");
  const after = store.getState().windows;
  assert.equal(after.filter((w) => w.appId === "service-desk").length, 1);
  const sdAfter = after.find((w) => w.id === sd.id)!;
  assert.equal(sdAfter.minimized, false);
  assert.equal(sdAfter.zIndex, Math.max(...after.map((w) => w.zIndex)), "brought to the foreground");

  // Restore → prevBounds; maximize again → full.
  store.getState().toggleMaximize(sd.id);
  const restored = store.getState().windows.find((w) => w.id === sd.id)!;
  assert.equal(restored.maximized, false);
  assert.deepEqual({ x: restored.x, y: restored.y, width: restored.width, height: restored.height }, sd.prevBounds);
  store.getState().toggleMaximize(sd.id);
  assert.equal(store.getState().windows.find((w) => w.id === sd.id)!.maximized, true);

  // Restore bounds always fit a small viewport.
  const small = defaultRestoreBounds({ width: 1150, height: 680 }, 3, { width: 800, height: 600 });
  assert.ok(small.x >= 0 && small.y >= 0 && small.x + small.width <= 800 && small.y + small.height <= 600 - TASKBAR_HEIGHT);
  store.setState({ windows: [] });
});

// ── 4. ADUC search & sort ───────────────────────────────────────────────────────

test("ADUC search matches first/last/full name, username, email, employee ID, and OU, case-insensitively", async () => {
  const e = await prisma.employee.findFirstOrThrow({ where: { employmentStatus: "ACTIVE", organizationalUnitId: { not: null } }, include: { organizationalUnit: true } });
  const has = async (q: string) => (await searchEmployees({ q })).some((r) => r.id === e.id);

  assert.ok(await has(e.firstName.toUpperCase()), "first name, upper-cased");
  assert.ok(await has(e.lastName.toLowerCase()), "last name, lower-cased");
  assert.ok(await has(`${e.firstName} ${e.lastName}`), "full name");
  assert.ok(await has(`${e.lastName} ${e.firstName}`), "full name, reversed");
  assert.ok(await has(e.username.slice(0, 4)), "partial username");
  assert.ok(await has(e.email.toUpperCase()), "email");
  assert.ok(await has(e.employeeNumber), "employee ID");
  const ouHits = await searchEmployees({ q: e.organizationalUnit!.name });
  assert.ok(ouHits.some((r) => r.id === e.id), "OU name");
  assert.equal((await searchEmployees({ q: "zzqx-no-such-user" })).length, 0, "no results → empty");
  const scoped = await searchEmployees({ q: e.lastName, organizationalUnitId: e.organizationalUnitId! });
  assert.ok(scoped.every((r) => r.organizationalUnitId === e.organizationalUnitId), "OU-scoped search stays in the OU");
  // The administrator is in the directory too.
  assert.ok((await searchEmployees({ q: primaryAdmin().displayName.toLowerCase() })).some((r) => r.username === primaryAdmin().username));
});

test("ADUC sorting: A–Z by display name by default, reversible, and by other columns", async () => {
  const users = await searchEmployees({});
  const byName = sortUsers(users, "displayName", "asc").map((u) => u.displayName);
  const collator = new Intl.Collator("en", { sensitivity: "base", numeric: true });
  assert.deepEqual(byName, [...byName].sort(collator.compare));
  assert.deepEqual(sortUsers(users, "displayName", "desc").map((u) => u.displayName), [...byName].sort((a, b) => collator.compare(b, a)));
  const byDept = sortUsers(users, "department", "asc").map((u) => u.department?.name ?? "");
  assert.deepEqual(byDept, [...byDept].sort(collator.compare));
  const byUser = sortUsers(users, "username", "desc").map((u) => u.username);
  assert.deepEqual(byUser, [...byUser].sort((a, b) => collator.compare(b, a)));
  assert.deepEqual(nextSort({ key: "displayName", direction: "asc" }, "displayName"), { key: "displayName", direction: "desc" });
  assert.deepEqual(nextSort({ key: "displayName", direction: "desc" }, "username"), { key: "username", direction: "asc" });
});

// ── 5. Administrator account ────────────────────────────────────────────────────

test("administrator: the configured primary administrator signs in with MRTA_ADMIN_PASSWORD; there is exactly one", async () => {
  const password = requireAdminPasswordFromEnv();
  const op = await prisma.operator.findUniqueOrThrow({ where: { username: primaryAdmin().username } });
  assert.equal(op.displayName, primaryAdmin().displayName);
  assert.equal(op.role, "ADMIN");
  assert.ok(op.passwordHash.startsWith("$2"), "stored as a bcrypt hash, never plaintext");
  assert.notEqual(op.passwordHash, password);
  assert.equal(await bcrypt.compare(password, op.passwordHash), true);
  assert.equal(await bcrypt.compare("Admin123!", op.passwordHash), false, "old password rejected");
  assert.equal(await prisma.operator.count({ where: { role: "ADMIN", isSystem: false } }), 1, "no duplicate admin");
  const emp = await prisma.employee.findUniqueOrThrow({ where: { username: primaryAdmin().username }, include: { groupMemberships: { include: { group: true } } } });
  assert.equal(emp.displayName, primaryAdmin().displayName);
  assert.ok(emp.groupMemberships.some((m) => m.group.name === "Domain Admins"));
});

test("administrator identity: generic by default, configurable through MRTA_ADMIN_* in .env", () => {
  const saved = { u: process.env.MRTA_ADMIN_USERNAME, f: process.env.MRTA_ADMIN_FIRST_NAME, l: process.env.MRTA_ADMIN_LAST_NAME };
  try {
    process.env.MRTA_ADMIN_USERNAME = "";
    process.env.MRTA_ADMIN_FIRST_NAME = " ";
    delete process.env.MRTA_ADMIN_LAST_NAME;
    assert.deepEqual(primaryAdmin(), { username: "admin", firstName: "IT", lastName: "Administrator", displayName: "IT Administrator" });
    process.env.MRTA_ADMIN_USERNAME = " jlee ";
    process.env.MRTA_ADMIN_FIRST_NAME = "Jordan";
    process.env.MRTA_ADMIN_LAST_NAME = "Lee";
    assert.deepEqual(primaryAdmin(), { username: "jlee", firstName: "Jordan", lastName: "Lee", displayName: "Jordan Lee" });
  } finally {
    const put = (k: string, v: string | undefined) => (v === undefined ? delete process.env[k] : (process.env[k] = v));
    put("MRTA_ADMIN_USERNAME", saved.u);
    put("MRTA_ADMIN_FIRST_NAME", saved.f);
    put("MRTA_ADMIN_LAST_NAME", saved.l);
  }
});

test("administrator at startup: never a second administrator, never a silent rename", async () => {
  const before = await prisma.operator.count();
  const employees = await prisma.employee.count();
  const other = { username: "someone.else", firstName: "Someone", lastName: "Else", displayName: "Someone Else" };
  // An existing database whose .env doesn't name its administrator: left exactly as it is.
  assert.equal(await ensurePrimaryAdministrator({ password: requireAdminPasswordFromEnv() }, prisma, other), "kept-existing");
  assert.equal(await prisma.operator.count(), before);
  assert.equal(await prisma.employee.count(), employees);
  // Same username, another display name: startup doesn't rename the account or rewrite history.
  const current = await prisma.operator.findUniqueOrThrow({ where: { username: primaryAdmin().username } });
  const renamed = { ...primaryAdmin(), firstName: "Not", lastName: "Renamed", displayName: "Not Renamed" };
  assert.equal(await ensurePrimaryAdministrator({ password: null }, prisma, renamed), "unchanged");
  assert.equal((await prisma.operator.findUniqueOrThrow({ where: { id: current.id } })).displayName, current.displayName);
});

test("administrator migration: with another username configured, a legacy `admin` row is renamed in place, keeping its id, tickets and audit history", async () => {
  const password = requireAdminPasswordFromEnv();
  const target = { username: "it.lead", firstName: "Jordan", lastName: "Lee", displayName: "Jordan Lee" };
  const original = await prisma.operator.findUniqueOrThrow({ where: { username: primaryAdmin().username } });
  // Recreate the pre-migration state on the same row.
  await prisma.operator.update({
    where: { id: original.id },
    data: { username: LEGACY_ADMIN_USERNAME, displayName: "Alex Rivera (Administrator)", passwordHash: await bcrypt.hash("Admin123!", 10) },
  });
  const ticket = await prisma.ticket.findFirstOrThrow();
  const priorAssignee = ticket.assignedTechnicianId;
  await prisma.ticket.update({ where: { id: ticket.id }, data: { assignedTechnicianId: original.id } });
  const audit = await prisma.auditEvent.create({ data: { actorId: original.id, actorName: "Alex Rivera (Administrator)", action: "TEST_LEGACY_EVENT", targetType: "Test" } });
  await prisma.session.create({ data: { operatorId: original.id, expiresAt: new Date(Date.now() + 60_000) } });

  try {
    const result = await ensurePrimaryAdministrator({ password, syncPassword: true }, prisma, target);
    assert.equal(result, "migrated");
    const migrated = await prisma.operator.findUniqueOrThrow({ where: { id: original.id } });
    assert.equal(migrated.username, target.username);
    assert.equal(migrated.displayName, target.displayName);
    assert.equal(migrated.role, "ADMIN");
    assert.equal(await bcrypt.compare(password, migrated.passwordHash), true);
    assert.equal(await bcrypt.compare("Admin123!", migrated.passwordHash), false);
    assert.equal((await prisma.ticket.findUniqueOrThrow({ where: { id: ticket.id } })).assignedTechnicianId, original.id);
    assert.equal((await prisma.auditEvent.findUniqueOrThrow({ where: { id: audit.id } })).actorName, target.displayName);
    assert.equal(await prisma.session.count({ where: { operatorId: original.id } }), 0, "old sessions signed out");
    assert.equal(await prisma.operator.findUnique({ where: { username: LEGACY_ADMIN_USERNAME } }), null);
    assert.equal(await ensurePrimaryAdministrator({ password }, prisma, target), "unchanged", "idempotent");
  } finally {
    // Put the seeded administrator back exactly as it was.
    await prisma.operator.update({ where: { id: original.id }, data: { username: original.username, displayName: original.displayName, passwordHash: original.passwordHash } });
    await prisma.auditEvent.updateMany({ where: { actorId: original.id }, data: { actorName: original.displayName } });
    await prisma.ticket.update({ where: { id: ticket.id }, data: { assignedTechnicianId: priorAssignee } });
    await prisma.auditEvent.delete({ where: { id: audit.id } });
    const made = await prisma.employee.findUnique({ where: { username: target.username } });
    if (made) {
      await prisma.groupMembership.deleteMany({ where: { employeeId: made.id } });
      await prisma.employee.delete({ where: { id: made.id } });
    }
  }
});

// ── 6. Ticket hints ─────────────────────────────────────────────────────────────

/** Runs a hint's PowerShell lines through the real terminal, carrying Connect-Computer
 * context the way the Terminal app does. Fails if any line is an unsupported command. */
async function runHintPowershell(lines: string[], actor: Operator) {
  let currentHostname: string | null = null;
  for (const line of lines) {
    if (line.startsWith("#") || line.includes("<")) continue;
    const outcome = await runCommand(line, { actor, currentHostname });
    assert.doesNotMatch(outcome.output, /is not recognized as a supported command/, `hint references an unsupported command: ${line}`);
    if (outcome.currentHostname !== undefined) currentHostname = outcome.currentHostname;
  }
}

const APP_IDS = new Set(APP_CATALOG.map((a) => a.id));

async function assertHintsWellFormed(ticketId: string) {
  const hints = await getTicketHints(ticketId);
  assert.ok(hints.direction.length > 20, "level 1 present");
  assert.ok(hints.rootCause.length > 10 && hints.diagnosis.length > 0, "level 2 present");
  assert.ok(hints.fix.length > 0 && hints.verify.length > 0, "level 3 present");
  assert.ok(APP_IDS.has(hints.tool.appId), `tool ${hints.tool.appId} is a real app`);
  assert.ok(hints.affected.length > 0);
  return hints;
}

test("hints for every seeded ticket name a real tool and only reference supported commands", async () => {
  const tickets = await prisma.ticket.findMany({ where: { status: { notIn: ["RESOLVED", "CLOSED"] } } });
  assert.ok(tickets.length > 5);
  const kinds = new Set<string>();
  for (const t of tickets) {
    const hints = await assertHintsWellFormed(t.id);
    kinds.add(t.resolutionCheck?.split(":")[0] ?? `judgment:${t.category}`);
    // Only read-only diagnostic lines here, so the seeded faults stay intact for later tests.
    await runHintPowershell(hints.powershell.filter((l) => /^(Get-|Connect-Computer|nslookup|net )/i.test(l)), admin);
  }
  assert.ok(kinds.size >= 8, `covers many categories (${[...kinds].join(", ")})`);
});

test("lockout hint is ticket-specific: names the user, ADUC, Unlock Account, Unlock-ADAccount, and its KB article — and following it fixes the ticket", async () => {
  const ticket = await prisma.ticket.findFirstOrThrow({ where: { resolutionCheck: { startsWith: "account_unlocked:" }, subcategory: "Lockout", status: { notIn: ["RESOLVED", "CLOSED"] } } });
  const employee = await prisma.employee.findUniqueOrThrow({ where: { id: ticket.resolutionCheck!.split(":")[1] } });
  const hints = await assertHintsWellFormed(ticket.id);
  assert.equal(hints.tool.appId, "active-directory");
  assert.match(hints.diagnosis.join(" "), new RegExp(employee.username));
  assert.match(hints.fix.join(" "), /Unlock Account/);
  assert.ok(hints.powershell.includes(`Unlock-ADAccount -Identity ${employee.username}`));
  assert.match(hints.kbArticle?.title ?? "", /Unlocking an Active Directory account/);
  assert.equal(hints.checkSatisfied, false);

  // Follow the hint's own PowerShell end-to-end: the real resolution check now passes.
  await runHintPowershell(hints.powershell, admin);
  assert.equal((await validateResolution(ticket.resolutionCheck)).ok, true);
  assert.equal((await getTicketHints(ticket.id)).checkSatisfied, true);
});

test("hint PowerShell alone fixes local-account, firewall-rule, and stopped-service tickets", async () => {
  for (const prefix of ["local_user_enabled:", "firewall_rule_disabled:", "service_running:"]) {
    const ticket = await prisma.ticket.findFirst({ where: { resolutionCheck: { startsWith: prefix } } });
    if (!ticket) continue;
    const hints = await getTicketHints(ticket.id);
    await runHintPowershell(hints.powershell, admin);
    assert.equal((await validateResolution(ticket.resolutionCheck)).ok, true, `${prefix} fixed by following the hint`);
  }
});

test("compliance hint tracks the device's real failure, and Enable BitLocker + Sync fixes an encryption fault", async () => {
  const ticket = await prisma.ticket.findFirstOrThrow({ where: { resolutionCheck: { startsWith: "device_compliant:" } } });
  const deviceId = ticket.resolutionCheck!.split(":")[1];
  const device = await prisma.device.findUniqueOrThrow({ where: { id: deviceId } });
  const hints = await getTicketHints(ticket.id);
  if (!device.encryptionEnabled) {
    assert.match(hints.fix.join(" "), /Enable BitLocker/);
    await enableBitlocker(deviceId, admin);
    await assert.rejects(() => enableBitlocker(deviceId, admin), /already enabled/);
  }
  await runHintPowershell(hints.powershell, admin);
  const { syncDevice } = await import("../src/server/services/deviceService");
  await syncDevice(deviceId, admin);
  assert.equal((await validateResolution(ticket.resolutionCheck)).ok, true);
});

// ── 7. Restart simulation ───────────────────────────────────────────────────────

async function orgSnapshot() {
  const ids = async (rows: Promise<{ id: string }[]>) => (await rows).map((r) => r.id).sort();
  return {
    employees: await ids(prisma.employee.findMany({ select: { id: true } })),
    devices: await ids(prisma.device.findMany({ select: { id: true } })),
    assets: await ids(prisma.asset.findMany({ select: { id: true } })),
    printers: await ids(prisma.printer.findMany({ select: { id: true } })),
    groups: await ids(prisma.securityGroup.findMany({ select: { id: true } })),
    memberships: await prisma.groupMembership.count(),
    ous: await ids(prisma.organizationalUnit.findMany({ select: { id: true } })),
    articles: await ids(prisma.knowledgeArticle.findMany({ select: { id: true } })),
    operators: await ids(prisma.operator.findMany({ select: { id: true } })),
    policies: await ids(prisma.configurationPolicy.findMany({ select: { id: true } })),
    gpos: await ids(prisma.groupPolicyObject.findMany({ select: { id: true } })),
    networkResources: await ids(prisma.networkResource.findMany({ select: { id: true } })),
    trainingScenarios: await ids(prisma.trainingScenario.findMany({ select: { id: true } })),
  };
}

test("restart simulation is admin-only and requires a sane ticket count", async () => {
  await assert.rejects(() => restartSimulation(tech), /Only administrators/);
  await assert.rejects(() => restartSimulation(admin, { ticketCount: 0 }), /between/);
  await assert.rejects(() => restartSimulation(admin, { ticketCount: 500 }), /between/);
});

test("restart simulation archives (never deletes) unresolved tickets, repairs old faults, preserves the org, and deals a new batch", async () => {
  const before = await orgSnapshot();
  const oldTickets = await prisma.ticket.findMany({ where: { archived: false } });
  const oldOpen = oldTickets.filter((t) => t.status !== "CLOSED");
  const oldSession = await getActiveSimulationSession();
  const commentCount = await prisma.ticketComment.count();
  const oldFailing: string[] = [];
  for (const t of oldOpen) {
    if (t.resolutionCheck && !(await validateResolution(t.resolutionCheck)).ok) oldFailing.push(t.resolutionCheck);
  }
  assert.ok(oldFailing.length > 0, "precondition: the old simulation has unresolved faults");

  const summary = await restartSimulation(admin, { ticketCount: 10 });

  // History is kept: every old ticket still exists; unresolved ones are archived with a reason.
  assert.equal(summary.archived.tickets, oldOpen.length);
  assert.equal(await prisma.ticket.count({ where: { id: { in: oldTickets.map((t) => t.id) } } }), oldTickets.length);
  for (const t of await prisma.ticket.findMany({ where: { id: { in: oldOpen.map((x) => x.id) } } })) {
    assert.equal(t.archived, true);
    assert.match(t.archiveReason ?? "", /new session/);
  }
  assert.ok((await prisma.ticketComment.count()) >= commentCount, "work notes are never deleted");

  // Core organizational data untouched (apart from deny-group memberships the old faults added).
  const after = await orgSnapshot();
  assert.deepEqual({ ...after, memberships: 0 }, { ...before, memberships: 0 });

  // New batch: right size, in the new session, each with an employee comment, each fault real.
  assert.equal(summary.generated.count, 10);
  const newTickets = await prisma.ticket.findMany({ where: { sessionId: summary.session.id }, include: { comments: true } });
  assert.equal(newTickets.length, 10);
  const newTargets = new Set(newTickets.flatMap((t) => (t.resolutionCheck ? t.resolutionCheck.split(":").slice(1, 2) : [])));
  for (const t of newTickets) {
    assert.ok(t.comments.length >= 1, `${t.number} has the requester's description`);
    assert.ok(t.slaDeadline.getTime() > Date.now(), "fresh SLA clock");
    assert.ok(t.scenarioId, `${t.number} records its scenario`);
    assert.equal((await validateResolution(t.resolutionCheck)).ok, false, `${t.number} is backed by a real fault`);
  }
  assert.ok(new Set(newTickets.map((t) => t.category)).size >= 4, "batch spans several issue categories");

  // Every old fault not re-used by the new batch is repaired (requests such as a software
  // install are not "faults" and stay unmet, which is correct).
  for (const check of oldFailing) {
    const target = check.split(":")[1];
    if (newTargets.has(target) || /^(software_installed|share_access|password_reset|bitlocker_key_rotated|asset_assigned):/.test(check)) continue;
    const result = await validateResolution(check);
    assert.equal(result.ok, true, `old fault still present: ${check} — ${result.reason}`);
  }

  // New session; old session ended with results preserved.
  const session = (await getActiveSimulationSession())!;
  assert.equal(session.id, summary.session.id);
  assert.match(session.code, /^SIM-\d{8}-[0-9A-F]{6}$/);
  if (oldSession) {
    assert.notEqual(session.code, oldSession.code);
    const ended = await prisma.simulationSession.findUniqueOrThrow({ where: { id: oldSession.id } });
    assert.equal(ended.status, "ENDED");
    assert.ok(ended.endedAt && ended.summaryJson);
  }
  assert.ok(await prisma.auditEvent.findFirst({ where: { action: "SIMULATION_RESTART", targetId: session.id, actorId: admin.id } }));

  // Training scenarios are re-linked to equivalent tickets in the new batch where one exists.
  const newIds = newTickets.map((t) => t.id);
  const linked = await prisma.trainingScenario.findMany({ where: { relatedTicketId: { not: null } } });
  assert.ok(linked.some((s) => newIds.includes(s.relatedTicketId!)) || linked.length === 0);
});

test("hints work for every ticket in a freshly generated batch, and restart twice yields distinct session ids", async () => {
  const current = (await getActiveSimulationSession())!;
  for (const t of await prisma.ticket.findMany({ where: { sessionId: current.id } })) {
    const hints = await assertHintsWellFormed(t.id);
    await runHintPowershell(hints.powershell.filter((l) => /^(Get-|Connect-Computer|nslookup|net )/i.test(l)), admin);
  }
  const first = current.code;
  // Default-size batch (one of every scenario type) — also leaves the database in a
  // state where this suite can be re-run without reseeding.
  const summary = await restartSimulation(admin);
  assert.notEqual(summary.session.code, first);
  assert.equal(await prisma.ticket.count({ where: { sessionId: summary.session.id } }), DEFAULT_RESTART_TICKET_COUNT);
  assert.equal(await prisma.simulationSession.count({ where: { status: { in: ["ACTIVE", "PAUSED"] } } }), 1, "exactly one active session");
});
