import { prisma } from "@/lib/prisma";
import type { Operator, Prisma } from "@prisma/client";

type Db = Prisma.TransactionClient | typeof prisma;

/**
 * Who must never be picked as the requester of a generated ticket: the technician working
 * the session (and anyone else signed in to the staff console right now). Everyone else in
 * the organisation can raise a ticket, IT staff and administrators included — they are
 * real employees with their own AD account, licenses and computer. The excluded technician
 * stays fully functional in AD, Entra and the directory, and can still be affected by an
 * outage; they just never raise a ticket to themselves.
 *
 * Every generation path (initial batch, arrivals, incidents, hardware, mistakes, chats)
 * goes through excludedRequesterIds().
 */

/**
 * The Employee record behind a staff login, by stable id: the staff link, then (portal
 * logins) employeeId, then the shared username for accounts created before the link.
 */
export async function employeeIdForOperator(operator: Pick<Operator, "employeeId" | "username"> & { staffEmployeeId?: string | null }, db: Db = prisma): Promise<string | null> {
  if (operator.staffEmployeeId) return operator.staffEmployeeId;
  if (operator.employeeId) return operator.employeeId;
  const match = await db.employee.findUnique({ where: { username: operator.username }, select: { id: true } });
  return match?.id ?? null;
}

async function operatorsWithEmployees(db: Db, where: Prisma.OperatorWhereInput) {
  const operators = await db.operator.findMany({ where: { isSystem: false, deletedAt: null, role: { in: ["ADMIN", "TECHNICIAN"] }, ...where }, select: { employeeId: true, staffEmployeeId: true, username: true } });
  const ids = await Promise.all(operators.map((o) => employeeIdForOperator(o, db)));
  return ids.filter((id): id is string => !!id);
}

export async function excludedRequesterIds(sessionId: string | null, db: Db = prisma, now = new Date()): Promise<Set<string>> {
  const excluded = new Set<string>();
  if (sessionId) {
    const session = await db.simulationSession.findUnique({ where: { id: sessionId }, select: { technicianEmployeeId: true, startedById: true } });
    if (session?.technicianEmployeeId) excluded.add(session.technicianEmployeeId);
    // Sessions started before this field existed.
    else if (session?.startedById) (await operatorsWithEmployees(db, { id: session.startedById })).forEach((id) => excluded.add(id));
  }
  // Anyone signed in to the staff console right now, in case several technicians share the org.
  (await operatorsWithEmployees(db, { sessions: { some: { expiresAt: { gt: now } } } })).forEach((id) => excluded.add(id));
  return excluded;
}

export const REQUESTER_RULE =
  "Any active employee can be a requester, IT staff and administrators included. The technician working the session, and anyone signed in to the staff console, never is.";

export async function getRequesterPolicy() {
  return { rule: REQUESTER_RULE };
}
