import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { syncToEntra } from "@/server/services/employeeService";
import { syncAssignedSeats } from "@/server/services/licenseInventory";
import { archiveLogin, assertAnotherAdmin } from "@/server/services/operatorService";
import type { Operator, Prisma, TicketStatus } from "@prisma/client";

type Tx = Prisma.TransactionClient;

/**
 * Account lifecycle in the Admin Control Panel. Three actions with different effects:
 *
 *  Disable Account           the login can't sign in (sessions end) and the linked AD
 *                            account is disabled (Entra follows). Everything else is kept;
 *                            Reactivate undoes exactly what Disable did.
 *  Remove Simulator Login    operatorService.deleteOperator: the login is archived, its
 *                            active tickets return to the Unassigned queue; the employee
 *                            record and all history stay.
 *  Permanently Delete        everything Remove Login does, and — when the administrator
 *                            chooses full deletion — the person's identity too (below).
 *
 * Identity deletion (`deleteIdentityInTx`). AD/Entra account, group memberships, Entra
 * roles, enterprise-app assignments, licenses (seat counts re-synced), mailbox, portal
 * notifications and OU placement are removed; computers and other assets are checked
 * back into storage (the Device record stays, unassigned — devices are never deleted);
 * direct reports move to the person's own manager. Tickets they requested that are still
 * open are archived with a reason (never deleted); resolved/closed history is untouched.
 *
 * The Employee row is only physically deleted when nothing historical names the person.
 * Otherwise it stays as a tombstone: `deletedAt` set, TERMINATED, no AD/Entra state,
 * username/email freed (originals in deletedUsername/deletedEmail), display name kept so
 * tickets, work orders, sign-in logs and sessions keep a valid, readable requester. Every
 * directory list filters `deletedAt: null`; generators only pick ACTIVE employees.
 *
 * Everything runs in one transaction: a failure leaves nothing half-deleted.
 */

const OPEN_TICKET: TicketStatus[] = ["NEW", "ASSIGNED", "IN_PROGRESS", "PENDING_USER", "PENDING_VENDOR", "PENDING_APPROVAL", "REOPENED"];

export class AccountLifecycleError extends Error {}

async function loadAccount(operatorId: string, db: Tx | typeof prisma = prisma) {
  const target = await db.operator.findUnique({ where: { id: operatorId } });
  if (!target || target.deletedAt) throw new AccountLifecycleError("That account no longer exists.");
  if (target.isSystem) throw new AccountLifecycleError("The System Monitoring account is not a real login and cannot be managed here.");
  return target;
}

/** The person behind a login: the staff employee, or the portal employee. */
const personOf = (op: Operator) => op.staffEmployeeId ?? op.employeeId ?? null;

function guardSelf(operatorId: string, actor: Operator, verb: string) {
  if (operatorId === actor.id) throw new AccountLifecycleError(`You cannot ${verb} your own currently-signed-in account.`);
}

// ── Disable / reactivate ────────────────────────────────────────────────────────

export async function disableAccount(operatorId: string, actor: Operator) {
  guardSelf(operatorId, actor, "disable");
  const target = await loadAccount(operatorId);
  if (target.disabledAt) throw new AccountLifecycleError(`${target.username} is already disabled.`);
  if (target.role === "ADMIN") await assertAnotherAdmin(operatorId, "disable");
  const personId = personOf(target);
  const result = await prisma.$transaction(async (tx) => {
    const person = personId ? await tx.employee.findUnique({ where: { id: personId } }) : null;
    const disableAd = !!person && person.adEnabled;
    await tx.operator.update({ where: { id: operatorId }, data: { disabledAt: new Date(), disabledAdAccount: disableAd } });
    const sessions = await tx.session.deleteMany({ where: { operatorId } });
    if (disableAd) {
      await tx.employee.update({ where: { id: person!.id }, data: { adEnabled: false } });
      await syncToEntra(person!.id, tx);
    }
    await logAudit({ actor, action: "DISABLE_ACCOUNT", targetType: "Operator", targetId: operatorId, relatedId: personId ?? undefined, details: `${target.username} disabled: sign-in blocked, ${sessions.count} session(s) ended${disableAd ? `, AD account ${person!.username} disabled (Entra synced)` : ""}. Records and history kept.` }, tx);
    return { sessionsEnded: sessions.count, adDisabled: disableAd };
  });
  return result;
}

export async function reactivateAccount(operatorId: string, actor: Operator) {
  const target = await loadAccount(operatorId);
  if (!target.disabledAt) throw new AccountLifecycleError(`${target.username} isn't disabled.`);
  const personId = personOf(target);
  return prisma.$transaction(async (tx) => {
    await tx.operator.update({ where: { id: operatorId }, data: { disabledAt: null, disabledAdAccount: false } });
    // Only undo what Disable did: an AD account disabled for another reason stays disabled.
    if (target.disabledAdAccount && personId) {
      await tx.employee.update({ where: { id: personId }, data: { adEnabled: true } });
      await syncToEntra(personId, tx);
    }
    await logAudit({ actor, action: "REACTIVATE_ACCOUNT", targetType: "Operator", targetId: operatorId, relatedId: personId ?? undefined, details: `${target.username} reactivated${target.disabledAdAccount ? "; AD account re-enabled (Entra synced)" : ""}` }, tx);
    return { adEnabled: target.disabledAdAccount };
  });
}

// ── Permanent deletion ──────────────────────────────────────────────────────────

const ACTIVE_ASSIGNED: TicketStatus[] = OPEN_TICKET;

/** Whether anything historical still names this employee (then the row stays as a tombstone). */
async function historicalReferences(employeeId: string, db: Tx | typeof prisma) {
  const [requested, mentioned, workOrders, signIns, incidents, sessions] = await Promise.all([
    db.ticket.count({ where: { requestingEmployeeId: employeeId } }),
    db.ticket.count({ where: { OR: [{ resolutionCheck: { contains: employeeId } }, { scenarioDataJson: { contains: employeeId } }] } }),
    db.repairWorkOrder.count({ where: { employeeId } }),
    db.signInLog.count({ where: { employeeId } }),
    db.majorIncidentAffected.count({ where: { employeeId } }),
    db.simulationSession.count({ where: { technicianEmployeeId: employeeId } }),
  ]);
  return { requested, mentioned, workOrders, signIns, incidents, sessions, any: requested + mentioned + workOrders + signIns + incidents + sessions > 0 };
}

export interface DeletionImpact {
  username: string;
  displayName: string;
  role: string;
  isSelf: boolean;
  lastAdmin: boolean;
  /** Active tickets assigned to the login → Unassigned queue. */
  unassignTickets: number;
  keptAssignedHistory: number;
  incidents: number;
  identity: null | {
    employeeId: string;
    employeeNumber: string;
    /** Open tickets this person requested → archived with a reason. */
    archiveRequestedTickets: number;
    keptRequestedHistory: number;
    devices: string[];
    assets: number;
    licenses: string[];
    groups: number;
    entraRoles: number;
    appAssignments: number;
    directReports: number;
    tombstone: boolean;
  };
  summary: string;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What permanent deletion would do, for the confirmation dialog. Writes nothing. */
export async function permanentDeletionImpact(operatorId: string, actor: Operator, deleteIdentity: boolean): Promise<DeletionImpact> {
  const target = await loadAccount(operatorId);
  const assigned = await prisma.ticket.groupBy({ by: ["status"], where: { assignedTechnicianId: operatorId, archived: false }, _count: true });
  const count = (statuses: TicketStatus[]) => assigned.filter((t) => statuses.includes(t.status)).reduce((n, t) => n + t._count, 0);
  const incidents = await prisma.majorIncident.count({ where: { ownerId: operatorId, status: { notIn: ["RESOLVED", "CLOSED"] } } });
  let lastAdmin = false;
  if (target.role === "ADMIN") await assertAnotherAdmin(operatorId, "delete").catch(() => (lastAdmin = true));
  const personId = personOf(target);
  let identity: DeletionImpact["identity"] = null;
  if (deleteIdentity && personId) {
    const e = await prisma.employee.findUniqueOrThrow({
      where: { id: personId },
      include: { devices: { where: { retired: false }, select: { hostname: true } }, assets: { select: { id: true } }, licenseAssignments: { include: { license: { select: { skuName: true } } } }, _count: { select: { groupMemberships: true, entraRoles: true, appAssignments: true, reports: true } } },
    });
    const requestedOpen = await prisma.ticket.count({ where: { requestingEmployeeId: personId, archived: false, status: { in: OPEN_TICKET } } });
    const requestedAll = await prisma.ticket.count({ where: { requestingEmployeeId: personId } });
    identity = {
      employeeId: e.id,
      employeeNumber: e.employeeNumber,
      archiveRequestedTickets: requestedOpen,
      keptRequestedHistory: requestedAll - requestedOpen,
      devices: e.devices.map((d) => d.hostname),
      assets: e.assets.length,
      licenses: e.licenseAssignments.map((l) => l.license.skuName),
      groups: e._count.groupMemberships,
      entraRoles: e._count.entraRoles,
      appAssignments: e._count.appAssignments,
      directReports: e._count.reports,
      tombstone: (await historicalReferences(personId, prisma)).any,
    };
  }
  const unassign = count(ACTIVE_ASSIGNED);
  const parts = [`unassign ${plural(unassign, "active ticket")}`];
  if (identity) {
    parts.push(`release ${plural(identity.assets, "asset")}${identity.devices.length ? ` (${identity.devices.join(", ")})` : ""}`);
    parts.push(`remove ${plural(identity.licenses.length, "license assignment")}`);
    parts.push(`remove ${plural(identity.groups, "group membership", "group memberships")}`);
    if (identity.archiveRequestedTickets) parts.push(`archive ${plural(identity.archiveRequestedTickets, "open ticket")} they requested`);
  }
  if (incidents) parts.push(`leave ${plural(incidents, "major incident")} without an owner`);
  const summary = `Deleting this account will ${parts.join(", ")}, and ${identity?.tombstone || !identity ? "archive historical references" : "remove the employee record (nothing historical refers to it)"}. Resolved and closed tickets keep their attribution.`;
  return {
    username: target.username,
    displayName: target.displayName,
    role: target.role,
    isSelf: target.id === actor.id,
    lastAdmin,
    unassignTickets: unassign,
    keptAssignedHistory: count(["RESOLVED", "CLOSED"]),
    incidents,
    identity,
    summary,
  };
}

/**
 * Removes a person's identity inside the caller's transaction (see the file comment).
 * Returns what it did. Also used by ADUC's Delete via employeeService.deleteEmployee.
 */
export async function deleteIdentityInTx(tx: Tx, employeeId: string, actor: Operator, now = new Date()) {
  const e = await tx.employee.findUniqueOrThrow({ where: { id: employeeId }, include: { licenseAssignments: true, assets: true, devices: true } });
  if (e.deletedAt) throw new AccountLifecycleError(`${e.displayName}'s identity was already deleted.`);
  const done: string[] = [];

  // Open tickets they requested: archived with a reason, never deleted. Pending
  // requester replies are cancelled — there is no one left to reply.
  const open = await tx.ticket.findMany({ where: { requestingEmployeeId: employeeId, archived: false, status: { in: OPEN_TICKET } }, select: { id: true, number: true } });
  for (const t of open) {
    const reason = `Requester ${e.displayName} (${e.employeeNumber}) was permanently deleted by ${actor.displayName}; the request can no longer be completed.`;
    await tx.ticket.update({ where: { id: t.id }, data: { archived: true, archivedAt: now, archiveReason: reason, autoCloseAt: null } });
    await tx.ticketActivity.create({ data: { ticketId: t.id, actor: actor.displayName, action: "ARCHIVED", details: reason, timestamp: now } });
    await tx.employeeReply.updateMany({ where: { ticketId: t.id, status: "PENDING" }, data: { status: "CANCELLED", pendingKey: null, cancelReason: "Requester deleted" } });
    await logAudit({ actor, action: "TICKET_ARCHIVED_REQUESTER_DELETED", targetType: "Ticket", targetId: t.id, relatedId: employeeId, details: `${t.number}: ${reason}` }, tx);
  }
  if (open.length) done.push(`${open.length} open requested ticket(s) archived`);

  // Licenses → seats released.
  for (const la of e.licenseAssignments) {
    await tx.licenseAssignment.delete({ where: { id: la.id } });
    await syncAssignedSeats(la.licenseId, tx);
  }
  if (e.licenseAssignments.length) done.push(`${e.licenseAssignments.length} license assignment(s) released`);

  // Computers and other hardware → back to storage; device objects stay, unassigned.
  for (const d of e.devices) await tx.device.update({ where: { id: d.id }, data: { assignedEmployeeId: null } });
  for (const a of e.assets) {
    await tx.asset.update({ where: { id: a.id }, data: { assignedEmployeeId: null, status: a.status === "IN_USE" ? "IN_STORAGE" : a.status } });
    await tx.assetMaintenanceEvent.create({ data: { assetId: a.id, eventType: "Check-in", notes: `Returned to ${a.status === "IN_USE" ? "storage" : a.status.toLowerCase().replace("_", " ")}: ${e.displayName}'s account was permanently deleted.`, performedBy: actor.displayName } });
  }
  if (e.assets.length || e.devices.length) done.push(`${e.assets.length} asset(s) checked in, ${e.devices.length} device(s) unassigned`);

  // Access.
  const groups = await tx.groupMembership.deleteMany({ where: { employeeId } });
  const roles = await tx.entraRoleAssignment.deleteMany({ where: { employeeId } });
  const apps = await tx.enterpriseAppAssignment.deleteMany({ where: { employeeId } });
  await tx.employeeMailbox.deleteMany({ where: { employeeId } });
  await tx.employeeNotification.deleteMany({ where: { employeeId } });
  done.push(`${groups.count} group membership(s), ${roles.count} Entra role(s), ${apps.count} app assignment(s) and the mailbox removed`);

  // Org chart: reports move up to this person's manager.
  const reports = await tx.employee.updateMany({ where: { managerId: employeeId }, data: { managerId: e.managerId } });
  if (reports.count) done.push(`${reports.count} direct report(s) moved to the next manager`);

  // A portal login for this person can't outlive them: archive it (keeps its audit trail).
  const portal = await tx.operator.findFirst({ where: { employeeId, deletedAt: null } });
  if (portal) {
    await tx.session.deleteMany({ where: { operatorId: portal.id } });
    await tx.operator.update({ where: { id: portal.id }, data: { deletedAt: now, deletedUsername: portal.username, username: `deleted~${portal.id}`, passwordHash: "!" } });
    done.push(`portal login ${portal.username} removed`);
  }

  const history = await historicalReferences(employeeId, tx);
  if (history.any) {
    await tx.employee.update({
      where: { id: employeeId },
      data: {
        deletedAt: now,
        deletedUsername: e.username,
        deletedEmail: e.email,
        username: `deleted~${e.id}`,
        email: `deleted~${e.id}@deleted.invalid`,
        employmentStatus: "TERMINATED",
        adEnabled: false,
        adLockedOut: false,
        adDistinguishedName: null,
        entraSynced: false,
        entraEnabled: false,
        entraObjectId: null,
        entraSignInBlocked: true,
        entraSessionsRevokedAt: now,
        organizationalUnitId: null,
        managerId: null,
      },
    });
    done.push("identity removed; record kept only as history for tickets, work orders and sign-in logs");
  } else {
    // Detach archived logins first so they (and their audit trail) survive.
    await tx.operator.updateMany({ where: { employeeId }, data: { employeeId: null } });
    await tx.operator.updateMany({ where: { staffEmployeeId: employeeId }, data: { staffEmployeeId: null } });
    await tx.employee.delete({ where: { id: employeeId } });
    done.push("employee record deleted (nothing historical referred to it)");
  }
  await logAudit({ actor, action: "DELETE_EMPLOYEE_IDENTITY", targetType: "Employee", targetId: employeeId, details: `${e.displayName} (${e.employeeNumber}, ${e.username}) permanently deleted: ${done.join("; ")}` }, tx);
  return { tombstone: history.any, steps: done, archivedTickets: open.length, licensesReleased: e.licenseAssignments.length, assetsReturned: e.assets.length, devicesUnassigned: e.devices.length };
}

/**
 * Permanently deletes a login (staff or portal) and, with `deleteIdentity`, the person.
 * `confirmUsername` must equal the account's username. Refuses the caller's own account
 * and the last usable administrator.
 */
export async function permanentlyDeleteAccount(operatorId: string, actor: Operator, opts: { deleteIdentity: boolean; confirmUsername: string }) {
  guardSelf(operatorId, actor, "delete");
  const target = await loadAccount(operatorId);
  if (opts.confirmUsername?.trim() !== target.username) throw new AccountLifecycleError(`Type the username "${target.username}" to confirm permanent deletion.`);
  if (target.role === "ADMIN") await assertAnotherAdmin(operatorId, "delete");
  const personId = personOf(target);
  const now = new Date();
  return prisma.$transaction(
    async (tx) => {
      const login = await archiveLogin(tx, target, actor, now, "account was permanently deleted");
      const identity = opts.deleteIdentity && personId ? await deleteIdentityInTx(tx, personId, actor, now) : null;
      await logAudit(
        {
          actor,
          action: "PERMANENTLY_DELETE_ACCOUNT",
          targetType: "Operator",
          targetId: operatorId,
          relatedId: personId ?? undefined,
          details: `${target.username} (${target.displayName}) permanently deleted; ${login.returnedTickets} ticket(s) returned to the Unassigned queue, ${login.incidents} incident(s) unowned, ${login.sessionsEnded} session(s) ended${identity ? `; identity: ${identity.steps.join("; ")}` : "; employee record kept"}.`,
        },
        tx
      );
      return { ...login, identity };
    },
    { timeout: 60_000 }
  );
}
