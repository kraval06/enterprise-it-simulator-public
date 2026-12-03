/**
 * Staff account lifecycle: deleting a login hands its tickets back to the queue, staff
 * logins are real employees (AD, Entra, license, computer), admins reset other staff
 * passwords, the sign-in page's account list, the requester rule, and the license
 * inventory invariant. Runs against the throwaway test database (npm test).
 * Sorts just before zz-operations, which must stay last.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { PrismaClient, type Operator, type TicketStatus } from "@prisma/client";
import { createOperator, deleteOperator, deletionImpact, listOperators, resetOperatorPassword, setOperatorRole, signInAccounts, accountListEnabled, linkableEmployees } from "../src/server/services/operatorService";
import { ensureStaffIdentities } from "../src/server/services/staffProvisioningService";
import { createTicket, assignTicket } from "../src/server/services/ticketService";
import { listTicketQueue } from "../src/server/services/ticketQueueService";
import { excludedRequesterIds, employeeIdForOperator } from "../src/server/services/requesterPolicy";
import { ensureLicenseCapacity, licenseInventory, activeEmployeeCount } from "../src/server/services/licenseInventory";
import { assignLicense, removeLicense } from "../src/server/services/licenseService";
import { createEmployee, deleteEmployee } from "../src/server/services/employeeService";
import { verifyPassword } from "../src/lib/auth";
import { primaryAdmin } from "../src/server/services/administratorAccount";

const prisma = new PrismaClient();
let admin: Operator;
const created: string[] = [];
const tickets: string[] = [];

before(async () => {
  admin = await prisma.operator.findUniqueOrThrow({ where: { username: primaryAdmin().username } });
});
after(async () => {
  // Leave later suites a normal queue: the tickets made here are archived, never deleted.
  await prisma.ticket.updateMany({ where: { id: { in: tickets } }, data: { archived: true, archivedAt: new Date(), archiveReason: "Test ticket (staff account suite)" } });
  await prisma.$disconnect();
});

const uname = (p: string) => `${p}${randomBytes(3).toString("hex")}`;

async function newTech(first = "Avery", last = "Quinn", role: "ADMIN" | "TECHNICIAN" = "TECHNICIAN") {
  const op = await createOperator({ username: uname("t"), password: "Test123!", role, firstName: first, lastName: last }, admin);
  created.push(op.id);
  return prisma.operator.findUniqueOrThrow({ where: { id: op.id } });
}

async function ticketFor(tech: Operator, status: TicketStatus) {
  const requester = await prisma.employee.findFirstOrThrow({ where: { employmentStatus: "ACTIVE", department: { name: "Finance" } } });
  const t = await createTicket({ type: "INC", shortDescription: `Staff suite ${status}`, description: "test", category: "Hardware", priority: "P3", impact: "Low", urgency: "Low", requestingEmployeeId: requester.id, slaHours: 8 }, admin);
  tickets.push(t.id);
  await prisma.ticket.update({ where: { id: t.id }, data: { assignedTechnicianId: tech.id, status, ...(status === "RESOLVED" || status === "CLOSED" ? { resolvedAt: new Date() } : {}) } });
  await prisma.ticketComment.create({ data: { ticketId: t.id, authorType: "TECHNICIAN", authorName: tech.displayName, body: "work note" } });
  return t.id;
}

// ── Provisioning ─────────────────────────────────────────────────────────────

test("creating a technician provisions a real employee: AD, groups, Entra, license, enrolled computer", async () => {
  const assetsBefore = await prisma.asset.count();
  const tech = await newTech("Morgan", "Ellis");
  assert.ok(tech.staffEmployeeId, "linked by id");
  const e = await prisma.employee.findUniqueOrThrow({
    where: { id: tech.staffEmployeeId! },
    include: { department: true, organizationalUnit: true, groupMemberships: { include: { group: true } }, licenseAssignments: { include: { license: true } }, devices: true, assets: true },
  });
  assert.equal(e.username, tech.username);
  assert.equal(e.email, `${tech.username}@corp.mrta.test`);
  assert.equal(e.displayName, "Morgan Ellis");
  assert.equal(e.jobTitle, "IT Support Technician");
  assert.equal(e.department?.name, "Information Technology");
  assert.equal(e.organizationalUnit?.name, "Information Technology");
  assert.ok(e.adEnabled && e.entraSynced && e.entraEnabled && e.entraObjectId, "AD enabled and synced to Entra");
  const groups = e.groupMemberships.map((m) => m.group.name);
  for (const g of ["All-Employees", "VPN-Users", "IT-Helpdesk-L2"]) assert.ok(groups.includes(g), `member of ${g}`);
  assert.ok(!groups.includes("Domain Admins"), "a technician isn't a domain admin");
  assert.deepEqual(e.licenseAssignments.map((l) => l.license.skuName), ["Microsoft 365 E3"]);
  assert.equal(e.devices.length, 1);
  const device = e.devices[0];
  assert.match(device.hostname, /^MRTA-LT\d{4}$/);
  assert.ok(device.intuneEnrolled && device.domainJoined && !device.retired, "enrolled in Intune and domain-joined");
  const asset = e.assets.find((a) => a.deviceId === device.id);
  assert.ok(asset && asset.status === "IN_USE", "the laptop is in Asset Management, in use");
  assert.ok((await prisma.asset.count()) >= assetsBefore);
  assert.ok(await verifyPassword("Test123!", tech.passwordHash), "the sign-in works");
  const audits = await prisma.auditEvent.findMany({ where: { OR: [{ targetId: tech.id }, { relatedId: tech.id }] } });
  assert.ok(audits.some((a) => a.action === "PROVISION_STAFF_IDENTITY"));
  for (const a of audits) assert.doesNotMatch(a.details ?? "", /Test123!/);
  assert.ok((await listOperators()).find((o) => o.id === tech.id)?.employee?.computers.includes(device.hostname));
});

test("administrators get admin groups and an admin job title; demotion removes admin groups", async () => {
  const op = await newTech("Riley", "Stone", "ADMIN");
  const groups = async () => (await prisma.groupMembership.findMany({ where: { employeeId: op.staffEmployeeId! }, include: { group: true } })).map((m) => m.group.name);
  assert.ok((await groups()).includes("Domain Admins"));
  assert.ok((await groups()).includes("IT-SystemAdmins"));
  assert.equal((await prisma.employee.findUniqueOrThrow({ where: { id: op.staffEmployeeId! } })).jobTitle, "IT Administrator");
  await setOperatorRole(op.id, "TECHNICIAN", admin);
  assert.ok(!(await groups()).includes("Domain Admins"));
  assert.ok((await groups()).includes("IT-Helpdesk-L1"));
});

test("linking an existing employee reuses their record instead of creating a duplicate", async () => {
  const candidate = (await linkableEmployees()).find((e) => e.department?.name === "Customer Service")!;
  const count = await prisma.employee.count();
  const op = await createOperator({ username: uname("l"), password: "Test123!", role: "TECHNICIAN", linkEmployeeId: candidate.id }, admin);
  created.push(op.id);
  assert.equal(await prisma.employee.count(), count, "no new employee");
  assert.equal((await prisma.operator.findUniqueOrThrow({ where: { id: op.id } })).staffEmployeeId, candidate.id);
  assert.equal(op.displayName, candidate.displayName);
  // The same employee can't back two logins.
  await assert.rejects(createOperator({ username: uname("l"), password: "Test123!", role: "TECHNICIAN", linkEmployeeId: candidate.id }, admin), /already linked/);
  assert.ok(!(await linkableEmployees()).some((e) => e.id === candidate.id));
});

test("a failed provisioning step leaves nothing behind", async () => {
  const before = { ops: await prisma.operator.count(), emps: await prisma.employee.count(), devices: await prisma.device.count(), lic: await prisma.licenseAssignment.count() };
  // The address is taken by an existing employee, so the AD step fails mid-transaction.
  const taken = await prisma.employee.findFirstOrThrow({ where: { department: { name: "Finance" } } });
  await prisma.employee.update({ where: { id: taken.id }, data: { email: "collide.check@corp.mrta.test" } });
  try {
    await assert.rejects(createOperator({ username: "collide.check", password: "Test123!", role: "TECHNICIAN", firstName: "Col", lastName: "Lide" }, admin), /already in use/);
  } finally {
    await prisma.employee.update({ where: { id: taken.id }, data: { email: taken.email } });
  }
  assert.deepEqual({ ops: await prisma.operator.count(), emps: await prisma.employee.count(), devices: await prisma.device.count(), lic: await prisma.licenseAssignment.count() }, before);
  assert.equal(await prisma.operator.findUnique({ where: { username: "collide.check" } }), null);
});

test("the startup backfill is idempotent and every seeded staff login is a linked employee", async () => {
  await ensureStaffIdentities(admin);
  const second = await ensureStaffIdentities(admin);
  assert.deepEqual(second.filter((r) => r.steps.length || r.error), [], "nothing left to do on the second run");
  for (const o of await prisma.operator.findMany({ where: { isSystem: false, deletedAt: null, role: { in: ["ADMIN", "TECHNICIAN"] } } })) {
    assert.ok(o.staffEmployeeId, `${o.username} is linked`);
    assert.ok(await prisma.device.count({ where: { assignedEmployeeId: o.staffEmployeeId!, retired: false } }), `${o.username} has a computer`);
  }
  const seededAdmin = await prisma.operator.findUniqueOrThrow({ where: { username: primaryAdmin().username } });
  assert.equal((await prisma.employee.findUniqueOrThrow({ where: { id: seededAdmin.staffEmployeeId! } })).username, primaryAdmin().username, "the seeded administrator kept its existing employee record");
});

// ── Deleting a login ─────────────────────────────────────────────────────────

test("deleting a login returns active tickets to the queue and keeps history", async () => {
  const tech = await newTech("Jordan", "Vance");
  const ids = {
    assigned: await ticketFor(tech, "ASSIGNED"),
    progress: await ticketFor(tech, "IN_PROGRESS"),
    pending: await ticketFor(tech, "PENDING_USER"),
    resolved: await ticketFor(tech, "RESOLVED"),
    closed: await ticketFor(tech, "CLOSED"),
  };
  const impact = await deletionImpact(tech.id);
  assert.equal(impact.returnedTickets, 3);
  assert.equal(impact.pendingTickets, 1);
  assert.equal(impact.keptTickets, 2);
  await prisma.session.create({ data: { operatorId: tech.id, expiresAt: new Date(Date.now() + 3_600_000) } });
  const comments = await prisma.ticketComment.count({ where: { ticketId: { in: Object.values(ids) } } });

  const result = await deleteOperator(tech.id, admin);
  assert.equal(result.returnedTickets, 3);
  const get = (id: string) => prisma.ticket.findUniqueOrThrow({ where: { id } });
  assert.deepEqual([(await get(ids.assigned)).status, (await get(ids.assigned)).assignedTechnicianId], ["NEW", null]);
  assert.deepEqual([(await get(ids.progress)).status, (await get(ids.progress)).assignedTechnicianId], ["NEW", null]);
  assert.deepEqual([(await get(ids.pending)).status, (await get(ids.pending)).assignedTechnicianId], ["PENDING_USER", null], "pending keeps its status");
  assert.equal((await get(ids.resolved)).assignedTechnicianId, tech.id, "resolved keeps its technician");
  assert.equal((await get(ids.closed)).assignedTechnicianId, tech.id, "closed keeps its technician");
  assert.equal(await prisma.ticketComment.count({ where: { ticketId: { in: Object.values(ids) } } }), comments, "comments kept");

  const unassigned = await listTicketQueue({ assignedTechnicianId: "unassigned", status: "ALL", session: "all" });
  const inQueue = new Set(unassigned.map((t: { id: string }) => t.id));
  for (const id of [ids.assigned, ids.progress, ids.pending]) assert.ok(inQueue.has(id), "shows in the Unassigned queue");
  const archived = await prisma.operator.findUniqueOrThrow({ where: { id: tech.id } });
  assert.ok(archived.deletedAt);
  assert.equal(archived.deletedUsername, tech.username);
  assert.equal(await prisma.operator.findUnique({ where: { username: tech.username } }), null, "the username is free again");
  assert.equal(await prisma.session.count({ where: { operatorId: tech.id } }), 0, "signed out");
  assert.ok(await prisma.employee.findUnique({ where: { id: tech.staffEmployeeId! } }), "employee record kept");
  assert.ok(await prisma.device.count({ where: { assignedEmployeeId: tech.staffEmployeeId! } }), "devices kept");
  assert.ok(!(await listOperators()).some((o) => o.id === tech.id), "gone from the account list");
  assert.ok(!(await signInAccounts()).some((o) => o.username === tech.username), "gone from the sign-in list");
  assert.equal(await prisma.auditEvent.count({ where: { action: "TICKET_AUTO_UNASSIGNED", relatedId: tech.id } }), 3);
  assert.equal(await prisma.ticketActivity.count({ where: { ticketId: { in: [ids.assigned, ids.progress, ids.pending] }, action: "UNASSIGNED" } }), 3);
  await assert.rejects(assignTicket(ids.assigned, tech.id, admin), /active technician/);
});

test("deleting the last administrator, or yourself, is refused", async () => {
  await assert.rejects(deleteOperator(admin.id, admin), /your own/);
  const other = await newTech("Casey", "Admin", "ADMIN");
  await deleteOperator(other.id, admin);
  // Only the seeded administrator is left (test-made admins were demoted or deleted).
  const extra = await prisma.operator.findMany({ where: { role: "ADMIN", isSystem: false, deletedAt: null, id: { not: admin.id } } });
  await prisma.operator.updateMany({ where: { id: { in: extra.map((o) => o.id) } }, data: { role: "TECHNICIAN" } });
  try {
    const tech = await prisma.operator.findUniqueOrThrow({ where: { username: "tech" } });
    await assert.rejects(setOperatorRole(admin.id, "TECHNICIAN", tech), /last administrator/);
    await assert.rejects(deleteOperator(admin.id, tech), /last administrator/);
  } finally {
    await prisma.operator.updateMany({ where: { id: { in: extra.map((o) => o.id) } }, data: { role: "ADMIN" } });
  }
});

// ── Password reset ───────────────────────────────────────────────────────────

test("an admin resets another staff password: old fails, new works, sessions end, no secret in the audit", async () => {
  const tech = await newTech("Sam", "Reyes");
  await prisma.session.create({ data: { operatorId: tech.id, expiresAt: new Date(Date.now() + 3_600_000) } });
  await assert.rejects(resetOperatorPassword(tech.id, "short", admin), /at least 8 characters/);
  await assert.rejects(resetOperatorPassword(tech.id, "Newpass9!", tech), /Administrator privileges/);
  const before = await prisma.employee.findUniqueOrThrow({ where: { id: tech.staffEmployeeId! } });
  const r = await resetOperatorPassword(tech.id, "Newpass9!", admin);
  assert.equal(r.sessionsEnded, 1);
  const after = await prisma.operator.findUniqueOrThrow({ where: { id: tech.id } });
  assert.equal(await verifyPassword("Test123!", after.passwordHash), false, "old password fails");
  assert.equal(await verifyPassword("Newpass9!", after.passwordHash), true, "new password works");
  assert.equal(await prisma.session.count({ where: { operatorId: tech.id } }), 0);
  const e = await prisma.employee.findUniqueOrThrow({ where: { id: tech.staffEmployeeId! } });
  assert.ok(e.adPasswordLastSet && (!before.adPasswordLastSet || e.adPasswordLastSet >= before.adPasswordLastSet), "AD password-last-set updated");
  const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "OPERATOR_PASSWORD_RESET", targetId: tech.id } });
  assert.doesNotMatch(audit.details ?? "", /Newpass9!|\$2[aby]\$/, "no plaintext and no hash");
  await assert.rejects(resetOperatorPassword(admin.id, "Newpass9!", admin), /Start > Password/);
});

// ── Sign-in list ─────────────────────────────────────────────────────────────

test("the sign-in list shows active staff (name, username, role) and nothing secret", async () => {
  const list = await signInAccounts();
  assert.ok(list.some((a) => a.username === primaryAdmin().username && a.role === "Administrator"));
  assert.ok(list.some((a) => a.username === "tech" && a.role === "Technician"));
  assert.ok(!list.some((a) => a.username === "system.monitor"), "no system account");
  for (const a of list) assert.deepEqual(Object.keys(a).sort(), ["displayName", "role", "username"]);
  const prev = process.env.MRTA_SHOW_ACCOUNT_LIST;
  process.env.MRTA_SHOW_ACCOUNT_LIST = "false";
  assert.equal(accountListEnabled(), false);
  if (prev === undefined) delete process.env.MRTA_SHOW_ACCOUNT_LIST;
  else process.env.MRTA_SHOW_ACCOUNT_LIST = prev;
  assert.equal(accountListEnabled(), prev === undefined ? true : accountListEnabled());
});

// ── Requester rule ───────────────────────────────────────────────────────────

test("a new technician can be a requester until they sign in and work a session", async () => {
  const tech = await newTech("Drew", "Park");
  const me = (await employeeIdForOperator(tech))!;
  assert.equal(me, tech.staffEmployeeId);
  assert.equal((await excludedRequesterIds(null)).has(me), false, "an ordinary requester while signed out");
  const s = await prisma.session.create({ data: { operatorId: tech.id, expiresAt: new Date(Date.now() + 3_600_000) } });
  assert.ok((await excludedRequesterIds(null)).has(me), "excluded while signed in");
  await prisma.session.delete({ where: { id: s.id } });
  const sim = await prisma.simulationSession.create({ data: { code: uname("SIM-T-"), status: "ENDED", difficulty: "EASY", seed: 1, startedById: tech.id, startedByName: tech.displayName, technicianEmployeeId: me } });
  assert.ok((await excludedRequesterIds(sim.id)).has(me), "excluded from their own session");
  const adminEmployeeId = (await employeeIdForOperator(admin))!;
  assert.equal((await excludedRequesterIds(sim.id)).has(adminEmployeeId), false, "the administrator can raise tickets in someone else's session while signed out");
});

// ── Licenses ─────────────────────────────────────────────────────────────────

test("license inventory: capacity covers the organisation, never negative, never shrinks", async () => {
  await ensureLicenseCapacity();
  const active = await activeEmployeeCount();
  for (const l of await licenseInventory()) {
    assert.ok(l.totalSeats >= active, `${l.skuName} total ${l.totalSeats} >= ${active} employees`);
    assert.ok(l.available >= 0, `${l.skuName} available ${l.available}`);
    assert.equal(l.assignedSeats, await prisma.licenseAssignment.count({ where: { licenseId: l.id } }));
  }
  // Repair: an oversubscribed SKU (assigned > total) gets capacity, no assignment removed.
  const e5 = await prisma.license.findUniqueOrThrow({ where: { skuName: "Microsoft 365 E5" } });
  const assigned = await prisma.licenseAssignment.count({ where: { licenseId: e5.id } });
  await prisma.license.update({ where: { id: e5.id }, data: { totalSeats: Math.max(1, assigned - 20), assignedSeats: assigned + 3 } });
  await ensureLicenseCapacity();
  const fixed = (await licenseInventory()).find((l) => l.id === e5.id)!;
  assert.equal(fixed.assignedSeats, assigned, "no assignment removed");
  assert.ok(fixed.available >= 0);
  assert.equal((await prisma.license.findUniqueOrThrow({ where: { id: e5.id } })).assignedSeats, assigned, "mirror re-synced");
  // Never shrinks: a larger total stays.
  await prisma.license.update({ where: { id: e5.id }, data: { totalSeats: fixed.totalSeats + 50 } });
  await ensureLicenseCapacity();
  assert.equal((await prisma.license.findUniqueOrThrow({ where: { id: e5.id } })).totalSeats, fixed.totalSeats + 50);
});

test("growing the organisation grows capacity; duplicate assignments are refused", async () => {
  const dept = await prisma.department.findFirstOrThrow({ where: { name: "Finance" } });
  const totalsBefore = new Map((await licenseInventory()).map((l) => [l.id, l.totalSeats]));
  const tight = await prisma.license.findUniqueOrThrow({ where: { skuName: "Visio Plan 2" } });
  // Make the SKU exactly full for the current headcount.
  await prisma.license.update({ where: { id: tight.id }, data: { totalSeats: Math.max(await activeEmployeeCount(), await prisma.licenseAssignment.count({ where: { licenseId: tight.id } })) } });
  const e = (await createEmployee({ firstName: "Lic", lastName: uname("Grow"), jobTitle: "Analyst", departmentId: dept.id, officeLocation: "HQ", phoneExtension: "1234" }, admin))!;
  await assignLicense(e.id, tight.id, admin);
  await assert.rejects(assignLicense(e.id, tight.id, admin), /already has/);
  const visio = (await licenseInventory()).find((l) => l.id === tight.id)!;
  assert.ok(visio.totalSeats >= (await activeEmployeeCount()));
  assert.ok(visio.available >= 0);
  for (const l of await licenseInventory()) assert.ok(l.totalSeats >= (totalsBefore.get(l.id) ?? 0) || l.id === tight.id, `${l.skuName} never shrank`);
  await removeLicense(e.id, tight.id, admin);
  await deleteEmployee(e.id, admin);
});

test("an employee behind a staff login can't be deleted from the directory", async () => {
  const tech = await newTech("Kai", "Lowe");
  await assert.rejects(deleteEmployee(tech.staffEmployeeId!, admin), /staff login/);
});

test("asset tags continue the MRTA-AST sequence even when an odd-format tag sorts above it", async () => {
  const { nextAssetTag } = await import("../src/server/services/idGenerator");
  const now = new Date();
  const odd = await prisma.asset.create({ data: { assetTag: `ZZ-ODD-${Date.now()}`, serialNumber: `ODD${Date.now()}`, manufacturer: "Dell", model: "Latitude 7440", category: "LAPTOP", purchaseDate: now, warrantyExpiration: now, location: "Test", status: "IN_STORAGE" } });
  try {
    const tag = await nextAssetTag();
    assert.match(tag, /^MRTA-AST-\d{5,}$/);
    assert.equal(await prisma.asset.count({ where: { assetTag: tag } }), 0);
  } finally {
    await prisma.asset.delete({ where: { id: odd.id } });
  }
});
