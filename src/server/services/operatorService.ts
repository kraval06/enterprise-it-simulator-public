import { prisma } from "@/lib/prisma";
import { assertPasswordPolicy } from "@/lib/passwordPolicy";
import { hashPassword, verifyPassword } from "@/lib/auth";
import { logAudit } from "@/lib/audit";
import { ensureStaffIdentity, evaluateProvisionedDevice, applyRoleGroups, STAFF_JOB_TITLES } from "@/server/services/staffProvisioningService";
import type { Operator, OperatorRole, Prisma, TicketStatus } from "@prisma/client";

type Db = Prisma.TransactionClient | typeof prisma;
type StaffRole = Exclude<OperatorRole, "EMPLOYEE">;

/**
 * Staff logins (ADMIN / TECHNICIAN). The account lifecycle keeps four things apart:
 *  - remove access / deactivate: the employee's AD account (ADUC, Entra), unchanged here;
 *  - delete login (`deleteOperator`): archives this login. It can't sign in, its username
 *    is free again, its tickets go back to the queue, and all history stays attributed;
 *  - offboard: the employee's HR record (Employee Directory), never touched by a login delete.
 * Devices and asset history are never deleted by any of these.
 */

const USERNAME = /^[a-z][a-z0-9.-]{1,31}$/;

/** Statuses that are still work in progress, so a deleted assignee hands them back. */
const ACTIVE_STATUSES: TicketStatus[] = ["NEW", "ASSIGNED", "IN_PROGRESS", "PENDING_USER", "PENDING_VENDOR", "PENDING_APPROVAL", "REOPENED"];
/** Status a ticket takes when it loses its assignee: someone was working it, now nobody is. */
const UNASSIGNED_STATUS: Partial<Record<TicketStatus, TicketStatus>> = { ASSIGNED: "NEW", IN_PROGRESS: "NEW" };

export const activeStaffWhere: Prisma.OperatorWhereInput = { isSystem: false, deletedAt: null, role: { in: ["ADMIN", "TECHNICIAN"] } };
/** Staff logins that can actually sign in right now (not disabled, employee not terminated). */
export const usableStaffWhere: Prisma.OperatorWhereInput = { ...activeStaffWhere, disabledAt: null, OR: [{ staffEmployeeId: null }, { staffEmployee: { employmentStatus: { not: "TERMINATED" } } }] };

export async function listOperators() {
  const rows = await prisma.operator.findMany({
    where: activeStaffWhere,
    orderBy: { username: "asc" },
    select: {
      id: true, username: true, displayName: true, role: true, createdAt: true, disabledAt: true,
      staffEmployee: { select: { id: true, employeeNumber: true, jobTitle: true, adEnabled: true, devices: { where: { retired: false }, select: { hostname: true } } } },
    },
  });
  return rows.map(({ staffEmployee, ...o }) => ({
    ...o,
    employee: staffEmployee ? { id: staffEmployee.id, employeeNumber: staffEmployee.employeeNumber, jobTitle: staffEmployee.jobTitle, adEnabled: staffEmployee.adEnabled, computers: staffEmployee.devices.map((d) => d.hostname) } : null,
  }));
}

/** The sign-in page's "Available Accounts": names, usernames and roles only, never secrets. */
export async function signInAccounts() {
  const rows = await prisma.operator.findMany({
    where: usableStaffWhere,
    select: { username: true, displayName: true, role: true },
    orderBy: [{ role: "asc" }, { displayName: "asc" }],
  });
  return rows.map((r) => ({ username: r.username, displayName: r.displayName, role: r.role === "ADMIN" ? ("Administrator" as const) : ("Technician" as const) }));
}

/** Whether the sign-in page lists accounts. On unless MRTA_SHOW_ACCOUNT_LIST is false/0/off. */
export function accountListEnabled() {
  return !/^(false|0|off|no)$/i.test(process.env.MRTA_SHOW_ACCOUNT_LIST ?? "");
}

/** Employees that can be linked to a new staff login (active, not already staff). */
export async function linkableEmployees() {
  return prisma.employee.findMany({
    where: { employmentStatus: { not: "TERMINATED" }, deletedAt: null, staffAccount: null },
    select: { id: true, displayName: true, username: true, employeeNumber: true, jobTitle: true, department: { select: { name: true } } },
    orderBy: { displayName: "asc" },
  });
}

export interface CreateOperatorInput {
  username: string;
  password: string;
  role: StaffRole;
  /** Either a name (a new employee is created)… */
  firstName?: string;
  lastName?: string;
  /** …or an existing employee to link. */
  linkEmployeeId?: string | null;
  jobTitle?: string;
  /** Legacy callers: used when no first/last name is given. */
  displayName?: string;
}

/**
 * Creates the login and its whole identity in one transaction: employee, AD account, OU and
 * groups, Entra sync, license and an enrolled computer. If any step fails, nothing is kept.
 */
export async function createOperator(input: CreateOperatorInput, actor: Operator) {
  const username = input.username.trim().toLowerCase();
  if (!USERNAME.test(username)) throw new Error("Username must be 2–32 characters: lowercase letters, digits, dots or hyphens, starting with a letter.");
  if (await prisma.operator.findUnique({ where: { username } })) throw new Error(`An operator with username "${username}" already exists.`);
  assertPasswordPolicy(input.password);
  const role: StaffRole = input.role === "ADMIN" ? "ADMIN" : "TECHNICIAN";
  if (input.jobTitle && !STAFF_JOB_TITLES[role].includes(input.jobTitle)) throw new Error(`Job title must be one of: ${STAFF_JOB_TITLES[role].join(", ")}.`);
  const link = input.linkEmployeeId ? await prisma.employee.findUnique({ where: { id: input.linkEmployeeId } }) : null;
  if (input.linkEmployeeId && !link) throw new Error("The employee to link no longer exists.");
  const firstName = input.firstName?.trim();
  const lastName = input.lastName?.trim() ?? "";
  if (!link && !firstName && !input.displayName?.trim()) throw new Error("Enter the person's first and last name, or choose an existing employee to link.");
  const displayName = link ? link.displayName : firstName ? [firstName, lastName].filter(Boolean).join(" ") : input.displayName!.trim();

  const passwordHash = await hashPassword(input.password);
  const { operator, identity } = await prisma.$transaction(
    async (tx) => {
      const operator = await tx.operator.create({ data: { username, passwordHash, displayName, role } });
      const identity = await ensureStaffIdentity(operator.id, { firstName, lastName, jobTitle: input.jobTitle, linkEmployeeId: link?.id ?? null }, tx);
      return { operator, identity };
    },
    { timeout: 30_000 }
  );
  await evaluateProvisionedDevice(identity.deviceId);
  await logAudit({ actor, action: "CREATE_OPERATOR", targetType: "Operator", targetId: operator.id, relatedId: identity.employee.id, details: `${operator.username} created with role ${operator.role}` });
  await logAudit({ actor, action: "PROVISION_STAFF_IDENTITY", targetType: "Employee", targetId: identity.employee.id, relatedId: operator.id, details: `${operator.username}: ${identity.steps.join("; ")}` });
  if (identity.capacityChanges) await logAudit({ actor, action: "LICENSE_CAPACITY_ADJUST", targetType: "License", targetId: "*", details: identity.capacityChanges });
  return { id: operator.id, username: operator.username, displayName: operator.displayName, role: operator.role, createdAt: operator.createdAt, employeeId: identity.employee.id, steps: identity.steps };
}

export async function loadManagedStaff(operatorId: string, db: Db = prisma) {
  const target = await db.operator.findUnique({ where: { id: operatorId } });
  if (!target || target.deletedAt) throw new Error("That account no longer exists.");
  if (target.isSystem) throw new Error("The System Monitoring account is not a real login and cannot be managed here.");
  if (target.role === "EMPLOYEE") throw new Error("Employee portal accounts are managed under Admin Control Panel > Portal Accounts.");
  return target;
}

/** Throws if removing `operatorId` as an administrator would leave none who can sign in. */
export async function assertAnotherAdmin(operatorId: string, verb: string, db: Db = prisma) {
  const others = await db.operator.count({ where: { ...usableStaffWhere, role: "ADMIN", id: { not: operatorId } } });
  if (others === 0) throw new Error(`Cannot ${verb} the last administrator account — create or promote another administrator first.`);
}

export async function setOperatorRole(operatorId: string, role: OperatorRole, actor: Operator) {
  if (operatorId === actor.id && role !== "ADMIN") throw new Error("You cannot demote your own currently-signed-in account.");
  const target = await loadManagedStaff(operatorId);
  if (role === "EMPLOYEE") throw new Error("Employee portal accounts are managed under Admin Control Panel > Portal Accounts.");
  if (target.role === "ADMIN" && role !== "ADMIN") await assertAnotherAdmin(operatorId, "demote");
  const { operator, groups } = await prisma.$transaction(async (tx) => {
    const operator = await tx.operator.update({ where: { id: operatorId }, data: { role } });
    return { operator, groups: await applyRoleGroups(operatorId, role, tx) };
  });
  await logAudit({ actor, action: "CHANGE_OPERATOR_ROLE", targetType: "Operator", targetId: operatorId, details: `${operator.username} role set to ${role}${groups.length ? ` (groups: ${groups.join(", ")})` : ""}` });
  return { id: operator.id, username: operator.username, displayName: operator.displayName, role: operator.role };
}

/** What deleting a login would do, for the confirmation dialog. */
export async function deletionImpact(operatorId: string) {
  const target = await loadManagedStaff(operatorId);
  const tickets = await prisma.ticket.groupBy({ by: ["status"], where: { assignedTechnicianId: operatorId, archived: false }, _count: true });
  const count = (statuses: TicketStatus[]) => tickets.filter((t) => statuses.includes(t.status)).reduce((n, t) => n + t._count, 0);
  const incidents = await prisma.majorIncident.count({ where: { ownerId: operatorId, status: { notIn: ["RESOLVED", "CLOSED"] } } });
  return {
    username: target.username,
    displayName: target.displayName,
    returnedTickets: count(ACTIVE_STATUSES),
    pendingTickets: count(["PENDING_USER", "PENDING_VENDOR", "PENDING_APPROVAL"]),
    keptTickets: count(["RESOLVED", "CLOSED"]),
    incidents,
    hasEmployee: !!target.staffEmployeeId,
  };
}

/**
 * "Delete" a staff login: archives it in one transaction. Active tickets lose the assignee
 * and return to the Unassigned queue (Assigned/In Progress go back to New; pending and
 * reopened tickets keep their status); Resolved/Closed keep their technician. Open major
 * incidents lose their owner. Sign-in sessions end. Tickets, comments, attachments,
 * session statistics, the employee record, devices and audit history are all kept.
 */
export async function deleteOperator(operatorId: string, actor: Operator) {
  if (operatorId === actor.id) throw new Error("You cannot delete your own currently-signed-in account.");
  const target = await loadManagedStaff(operatorId);
  if (target.role === "ADMIN") await assertAnotherAdmin(operatorId, "delete");
  const now = new Date();

  const result = await prisma.$transaction(
    async (tx) => {
      const r = await archiveLogin(tx, target, actor, now, "account was deleted");
      await logAudit({ actor, action: "DELETE_OPERATOR", targetType: "Operator", targetId: operatorId, relatedId: target.staffEmployeeId ?? undefined, details: `${target.username} (${target.displayName}) login deleted; ${r.returnedTickets} ticket(s) returned to the Unassigned queue, ${r.incidents} incident(s) unowned, ${r.sessionsEnded} session(s) ended. Employee record and history kept.` }, tx);
      return r;
    },
    { timeout: 30_000 }
  );
  return result;
}

/**
 * The shared core of "Remove Simulator Login" and "Permanently Delete Account", run inside
 * the caller's transaction: active assigned tickets lose the assignee and return to the
 * Unassigned queue (Assigned/In Progress → New; pending and reopened keep their status),
 * Resolved/Closed keep their technician, open major incidents lose their owner, sign-in
 * sessions end, and the login is archived (username freed, original kept for history).
 */
export async function archiveLogin(tx: Prisma.TransactionClient, target: Operator, actor: Operator, now: Date, why: string) {
  const operatorId = target.id;
  const tickets = await tx.ticket.findMany({ where: { assignedTechnicianId: operatorId, archived: false, status: { in: ACTIVE_STATUSES } }, select: { id: true, number: true, status: true } });
  let returned = 0;
  for (const t of tickets) {
    const status = UNASSIGNED_STATUS[t.status] ?? t.status;
    // Conditional on the assignee, so a concurrent reassignment is never overwritten.
    const moved = await tx.ticket.updateMany({ where: { id: t.id, assignedTechnicianId: operatorId }, data: { assignedTechnicianId: null, status } });
    if (!moved.count) continue;
    returned++;
    const details = `Returned to the Unassigned queue: ${target.displayName} (${target.username})'s ${why}${status !== t.status ? `; status ${t.status} → ${status}` : ""}.`;
    await tx.ticketActivity.create({ data: { ticketId: t.id, actor: actor.displayName, action: "UNASSIGNED", details } });
    await logAudit({ actor, action: "TICKET_AUTO_UNASSIGNED", targetType: "Ticket", targetId: t.id, relatedId: operatorId, details: `${t.number}: ${details}` }, tx);
  }
  const incidents = await tx.majorIncident.findMany({ where: { ownerId: operatorId, status: { notIn: ["RESOLVED", "CLOSED"] } }, select: { id: true, number: true } });
  for (const inc of incidents) {
    await tx.majorIncident.update({ where: { id: inc.id }, data: { ownerId: null, ownerName: null } });
    await tx.majorIncidentUpdate.create({ data: { incidentId: inc.id, kind: "SYSTEM", body: `${target.displayName}'s ${why}; the incident has no owner until someone takes ownership.`, authorName: "System" } });
  }
  const sessions = await tx.session.deleteMany({ where: { operatorId } });
  await tx.operator.update({
    where: { id: operatorId },
    // The username is freed for reuse; the original is kept for history and audit.
    data: { deletedAt: now, deletedUsername: target.username, username: `deleted~${operatorId}`, passwordHash: "!", mustChangePassword: false },
  });
  return { returnedTickets: returned, incidents: incidents.length, sessionsEnded: sessions.count };
}

/**
 * Admin Control Panel: an administrator sets a new password for another staff login.
 * Policy: the reset ends every sign-in session of that account (they sign in again with
 * the new password); the linked AD/Entra identity records the password change. The
 * audit entry never contains the password or its hash.
 */
export async function resetOperatorPassword(operatorId: string, newPassword: string, actor: Operator) {
  if (actor.role !== "ADMIN") throw new Error("Administrator privileges required");
  if (operatorId === actor.id) throw new Error("Change your own password from Start > Password, which asks for your current one.");
  const target = await loadManagedStaff(operatorId);
  assertPasswordPolicy(newPassword);
  const passwordHash = await hashPassword(newPassword);
  const now = new Date();
  const { sessions, employee } = await prisma.$transaction(async (tx) => {
    await tx.operator.update({ where: { id: operatorId }, data: { passwordHash } });
    const sessions = await tx.session.deleteMany({ where: { operatorId } });
    let employee: string | null = null;
    if (target.staffEmployeeId) {
      const e = await tx.employee.update({ where: { id: target.staffEmployeeId }, data: { adPasswordLastSet: now, adBadPasswordCount: 0, adLockedOut: false } });
      if (e.entraSynced) await tx.employee.update({ where: { id: e.id }, data: { entraLastSync: now } });
      employee = e.username;
    }
    return { sessions: sessions.count, employee };
  });
  await logAudit({ actor, action: "OPERATOR_PASSWORD_RESET", targetType: "Operator", targetId: operatorId, relatedId: target.staffEmployeeId ?? undefined, details: `Password reset for ${target.username} by ${actor.username}; ${sessions} sign-in session(s) ended${employee ? `; AD password last set updated for ${employee} and synced to Entra` : ""}` });
  return { sessionsEnded: sessions };
}

/** Start menu > Password: an operator changes their own password. Other
 * sign-in sessions for the account are ended; the current one is kept. */
export async function changeOwnPassword(actor: Operator, currentPassword: string, newPassword: string, keepSessionId: string | null) {
  const me = await prisma.operator.findUniqueOrThrow({ where: { id: actor.id } });
  if (!(await verifyPassword(currentPassword, me.passwordHash))) {
    await logAudit({ actor, action: "OPERATOR_PASSWORD_CHANGE", targetType: "Operator", targetId: me.id, details: "Rejected: current password incorrect", success: false });
    throw new Error("Your current password is incorrect.");
  }
  assertPasswordPolicy(newPassword);
  if (newPassword === currentPassword) throw new Error("The new password must be different from the current one.");
  await prisma.operator.update({ where: { id: me.id }, data: { passwordHash: await hashPassword(newPassword) } });
  if (me.staffEmployeeId) await prisma.employee.update({ where: { id: me.staffEmployeeId }, data: { adPasswordLastSet: new Date() } });
  const ended = await prisma.session.deleteMany({ where: { operatorId: me.id, ...(keepSessionId ? { id: { not: keepSessionId } } : {}) } });
  await logAudit({ actor, action: "OPERATOR_PASSWORD_CHANGE", targetType: "Operator", targetId: me.id, details: `Password changed; ${ended.count} other sign-in session(s) ended` });
}
