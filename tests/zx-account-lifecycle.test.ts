/**
 * Account lifecycle: Disable / Reactivate, Remove Simulator Login, Permanently Delete
 * (login only, or login + identity). Tickets return to the Unassigned queue, history and
 * audit survive, licenses and computers are released, nothing is left dangling, and the
 * last usable administrator is protected. Runs against the throwaway test database.
 * Sorts after the suites that read seeded people, before zy/zz.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { PrismaClient, type Operator } from "@prisma/client";
import { primaryAdmin } from "../src/server/services/administratorAccount";
import { createOperator, deleteOperator, signInAccounts } from "../src/server/services/operatorService";
import { disableAccount, permanentDeletionImpact, permanentlyDeleteAccount, reactivateAccount } from "../src/server/services/accountLifecycleService";
import { assignTicket, changeStatus, createTicket } from "../src/server/services/ticketService";
import { createEmployee, deleteEmployee, searchEmployees, setAdEnabled } from "../src/server/services/employeeService";
import { createPortalAccount } from "../src/server/services/portalService";
import { loginRefused } from "../src/lib/loginPolicy";

const prisma = new PrismaClient();
let admin: Operator;
const made: string[] = [];

before(async () => {
  admin = await prisma.operator.findUniqueOrThrow({ where: { username: primaryAdmin().username } });
});
after(async () => {
  await prisma.ticket.updateMany({ where: { id: { in: made } }, data: { archived: true, archivedAt: new Date(), archiveReason: "Test ticket (account lifecycle suite)" } });
  await prisma.$disconnect();
});

const uname = (p: string) => `${p}${randomBytes(3).toString("hex")}`;
async function staff(role: "ADMIN" | "TECHNICIAN" = "TECHNICIAN", first = "Robin", last = "Hale") {
  const r = await createOperator({ username: uname("lc"), password: "Test123!", role, firstName: first, lastName: last }, admin);
  return prisma.operator.findUniqueOrThrow({ where: { id: r.id } });
}
async function ticket(requestingEmployeeId: string, extra: { assign?: string; status?: "RESOLVED" | "CLOSED" } = {}) {
  const t = await createTicket({ type: "INC", shortDescription: "Lifecycle test", description: "Test ticket", category: "Hardware", priority: "P3", impact: "Low", urgency: "Low", requestingEmployeeId, slaHours: 24 }, admin);
  made.push(t.id);
  if (extra.assign) await assignTicket(t.id, extra.assign, admin);
  if (extra.status) await changeStatus(t.id, extra.status, admin, "Cause: test fixture. Action: none needed. Verification: n/a (test).");
  return t;
}
async function fkViolations() {
  return prisma.$queryRawUnsafe<unknown[]>("PRAGMA foreign_key_check");
}
const loginRow = (id: string) => prisma.operator.findUniqueOrThrow({ where: { id }, include: { staffEmployee: { select: { employmentStatus: true } } } });

test("[lifecycle] disable blocks sign-in and ends sessions; reactivate restores exactly what disable changed", async () => {
  const op = await staff();
  await prisma.session.create({ data: { operatorId: op.id, expiresAt: new Date(Date.now() + 3600_000) } });
  const r = await disableAccount(op.id, admin);
  assert.equal(r.sessionsEnded, 1);
  assert.equal(r.adDisabled, true);
  assert.ok(loginRefused(await loginRow(op.id)));
  assert.ok(!(await signInAccounts()).some((a) => a.username === op.username));
  const e = await prisma.employee.findUniqueOrThrow({ where: { id: op.staffEmployeeId! } });
  assert.equal(e.adEnabled, false);
  assert.equal(e.entraEnabled, false, "Entra follows AD");
  assert.equal(e.deletedAt, null, "employee and directory record kept");
  await assert.rejects(assignTicket((await ticket(e.id)).id, op.id, admin), /active technician/);

  await reactivateAccount(op.id, admin);
  assert.ok(!loginRefused(await loginRow(op.id)));
  assert.equal((await prisma.employee.findUniqueOrThrow({ where: { id: e.id } })).adEnabled, true);

  // An AD account disabled for another reason stays disabled after reactivation.
  await setAdEnabled(e.id, false, admin);
  await disableAccount(op.id, admin);
  await reactivateAccount(op.id, admin);
  assert.equal((await prisma.employee.findUniqueOrThrow({ where: { id: e.id } })).adEnabled, false);
});

test("[lifecycle] remove simulator login keeps the employee; tickets go back to the queue", async () => {
  const op = await staff();
  const someone = await prisma.employee.findFirstOrThrow({ where: { employmentStatus: "ACTIVE", deletedAt: null } });
  const t = await ticket(someone.id, { assign: op.id });
  await deleteOperator(op.id, admin);
  const after = await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } });
  assert.equal(after.assignedTechnicianId, null);
  assert.equal(after.status, "NEW");
  const e = await prisma.employee.findUniqueOrThrow({ where: { id: op.staffEmployeeId! } });
  assert.equal(e.deletedAt, null);
  assert.ok(e.adEnabled, "only the login is removed");
  assert.ok(loginRefused(await loginRow(op.id)));
});

test("[lifecycle] permanent deletion with identity: tickets unassigned, history kept, licenses and computer released, no orphans", async () => {
  const op = await staff("TECHNICIAN", "Morgan", "Vale");
  const personId = op.staffEmployeeId!;
  const before = await prisma.employee.findUniqueOrThrow({ where: { id: personId }, include: { licenseAssignments: true, devices: true, assets: true } });
  assert.ok(before.licenseAssignments.length && before.devices.length && before.assets.length, "staff identity has a license and a computer");
  const someone = await prisma.employee.findFirstOrThrow({ where: { employmentStatus: "ACTIVE", deletedAt: null, id: { not: personId } } });

  const activeAssigned = await ticket(someone.id, { assign: op.id });
  const inProgress = await ticket(someone.id, { assign: op.id });
  await changeStatus(inProgress.id, "IN_PROGRESS", admin);
  const resolvedAssigned = await ticket(someone.id, { assign: op.id, status: "RESOLVED" });
  const requestedOpen = await ticket(personId);
  const requestedClosed = await ticket(personId, { status: "CLOSED" });
  await prisma.session.create({ data: { operatorId: op.id, expiresAt: new Date(Date.now() + 3600_000) } });

  const impact = await permanentDeletionImpact(op.id, admin, true);
  assert.equal(impact.unassignTickets, 2);
  assert.equal(impact.identity!.archiveRequestedTickets, 1);
  assert.equal(impact.identity!.licenses.length, before.licenseAssignments.length);
  assert.deepEqual(impact.identity!.devices, before.devices.map((d) => d.hostname));
  assert.equal(impact.identity!.tombstone, true);
  assert.match(impact.summary, /unassign 2 active tickets, release 1 asset/);

  await assert.rejects(permanentlyDeleteAccount(op.id, admin, { deleteIdentity: true, confirmUsername: "wrong" }), /Type the username/);
  const seatsBefore = await prisma.license.findMany({ where: { id: { in: before.licenseAssignments.map((l) => l.licenseId) } } });
  const result = await permanentlyDeleteAccount(op.id, admin, { deleteIdentity: true, confirmUsername: op.username });
  assert.equal(result.returnedTickets, 2);
  assert.equal(result.sessionsEnded, 1);

  // Assigned work → Unassigned queue; history keeps its technician.
  for (const id of [activeAssigned.id, inProgress.id]) {
    const t = await prisma.ticket.findUniqueOrThrow({ where: { id } });
    assert.equal(t.assignedTechnicianId, null);
    assert.equal(t.status, "NEW");
    assert.ok(!t.archived);
  }
  assert.equal((await prisma.ticket.findUniqueOrThrow({ where: { id: resolvedAssigned.id } })).assignedTechnicianId, op.id);
  // Requested: open → archived with a reason; closed untouched; requester still resolvable.
  const ro = await prisma.ticket.findUniqueOrThrow({ where: { id: requestedOpen.id }, include: { requestingEmployee: true } });
  assert.ok(ro.archived);
  assert.match(ro.archiveReason!, /permanently deleted/);
  assert.equal(ro.requestingEmployee.displayName, "Morgan Vale");
  const rc = await prisma.ticket.findUniqueOrThrow({ where: { id: requestedClosed.id } });
  assert.equal(rc.status, "CLOSED");
  assert.ok(!rc.archived);

  // Identity gone, record kept only as history.
  const e = await prisma.employee.findUniqueOrThrow({ where: { id: personId }, include: { licenseAssignments: true, groupMemberships: true, devices: true, assets: true } });
  assert.ok(e.deletedAt);
  assert.equal(e.deletedUsername, before.username);
  assert.notEqual(e.username, before.username, "username freed");
  assert.ok(!e.adEnabled && !e.entraEnabled && e.entraObjectId === null);
  assert.equal(e.licenseAssignments.length, 0);
  assert.equal(e.groupMemberships.length, 0);
  assert.equal(e.devices.length + e.assets.length, 0);
  assert.ok(!(await searchEmployees({ q: "Morgan Vale" })).some((x) => x.id === personId), "gone from directory lists");
  for (const l of seatsBefore) assert.equal((await prisma.license.findUniqueOrThrow({ where: { id: l.id } })).assignedSeats, l.assignedSeats - 1, `${l.skuName} seat released`);
  // Computer back in storage, device object kept and unassigned.
  const asset = await prisma.asset.findUniqueOrThrow({ where: { id: before.assets[0].id }, include: { maintenanceHistory: true } });
  assert.equal(asset.status, "IN_STORAGE");
  assert.equal(asset.assignedEmployeeId, null);
  assert.ok(asset.maintenanceHistory.some((m) => m.eventType === "Check-in" && /permanently deleted/.test(m.notes)));
  const device = await prisma.device.findUniqueOrThrow({ where: { id: before.devices[0].id } });
  assert.equal(device.assignedEmployeeId, null);
  // The login can't sign in; audit history is intact.
  assert.ok(loginRefused(await loginRow(op.id)));
  assert.equal(await prisma.session.count({ where: { operatorId: op.id } }), 0);
  assert.ok(await prisma.auditEvent.findFirst({ where: { action: "PERMANENTLY_DELETE_ACCOUNT", targetId: op.id } }));
  assert.ok(await prisma.auditEvent.findFirst({ where: { action: "CREATE_OPERATOR", targetId: op.id } }), "earlier audit history kept");
  assert.deepEqual(await fkViolations(), []);
});

test("[lifecycle] permanent deletion of someone with no history removes the employee row", async () => {
  const op = await staff("TECHNICIAN", "Casey", "Nolan");
  const personId = op.staffEmployeeId!;
  await prisma.signInLog.deleteMany({ where: { employeeId: personId } });
  const r = await permanentlyDeleteAccount(op.id, admin, { deleteIdentity: true, confirmUsername: op.username });
  assert.equal(r.identity!.tombstone, false);
  assert.equal(await prisma.employee.findUnique({ where: { id: personId } }), null);
  const archived = await prisma.operator.findUniqueOrThrow({ where: { id: op.id } });
  assert.ok(archived.deletedAt, "the archived login (and its audit trail) survives");
  assert.deepEqual(await fkViolations(), []);
});

test("[lifecycle] permanent deletion of the login only keeps the person", async () => {
  const op = await staff();
  await permanentlyDeleteAccount(op.id, admin, { deleteIdentity: false, confirmUsername: op.username });
  const e = await prisma.employee.findUniqueOrThrow({ where: { id: op.staffEmployeeId! } });
  assert.equal(e.deletedAt, null);
  assert.ok(e.adEnabled);
});

test("[lifecycle] a portal account can be permanently deleted with its employee", async () => {
  const e = await createEmployee({ firstName: "Portal", lastName: uname("User"), jobTitle: "Clerk", departmentId: null, managerId: null, organizationalUnitId: null, officeLocation: "HQ", phoneExtension: "" }, admin);
  const acct = await createPortalAccount(e!.id, "Portal123!", admin);
  await ticket(e!.id, { status: "CLOSED" });
  await permanentlyDeleteAccount(acct.id, admin, { deleteIdentity: true, confirmUsername: acct.username });
  assert.ok(loginRefused(await loginRow(acct.id)));
  assert.ok((await prisma.employee.findUniqueOrThrow({ where: { id: e!.id } })).deletedAt);
  assert.deepEqual(await fkViolations(), []);
});

test("[lifecycle] ADUC delete no longer fails on historical tickets: it keeps a history-only record", async () => {
  const e = await createEmployee({ firstName: "Hist", lastName: uname("Ory"), jobTitle: "Clerk", departmentId: null, managerId: null, organizationalUnitId: null, officeLocation: "HQ", phoneExtension: "" }, admin);
  await ticket(e!.id, { status: "CLOSED" });
  await deleteEmployee(e!.id, admin);
  const row = await prisma.employee.findUniqueOrThrow({ where: { id: e!.id } });
  assert.ok(row.deletedAt);
  await assert.rejects(setAdEnabled(e!.id, true, admin), /permanently deleted/);
  assert.deepEqual(await fkViolations(), []);
});

test("[lifecycle] self-protection and the last usable administrator", async () => {
  await assert.rejects(disableAccount(admin.id, admin), /your own/);
  await assert.rejects(permanentlyDeleteAccount(admin.id, admin, { deleteIdentity: false, confirmUsername: admin.username }), /your own/);
  const other = await staff("ADMIN", "Alex", "Second");
  // With `other` disabled, the seeded administrator is the only usable admin: nobody may disable or delete it.
  await disableAccount(other.id, admin);
  await assert.rejects(disableAccount(admin.id, other), /last administrator/);
  await assert.rejects(permanentlyDeleteAccount(admin.id, other, { deleteIdentity: false, confirmUsername: admin.username }), /last administrator/);
  assert.equal((await permanentDeletionImpact(admin.id, other, false)).lastAdmin, true);
  await reactivateAccount(other.id, admin);
  assert.equal((await permanentDeletionImpact(admin.id, other, false)).lastAdmin, false);
  await permanentlyDeleteAccount(other.id, admin, { deleteIdentity: false, confirmUsername: other.username });
});
