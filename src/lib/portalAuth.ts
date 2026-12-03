import { prisma } from "@/lib/prisma";
import { AuthError, getCurrentSession } from "@/lib/auth";
import { portalSessionDenial } from "@/server/services/portalService";
import type { Employee, Operator, Session } from "@prisma/client";

/**
 * Portal routes: the signed-in account must be an EMPLOYEE login whose AD/Entra account
 * can still sign in and whose sessions weren't revoked after this session began —
 * otherwise the session is ended (401). Staff accounts get 403: they use the desktop.
 * Until a required password change is done, only the password route is allowed.
 */
export async function requireEmployee(opts: { allowPendingPasswordChange?: boolean } = {}): Promise<{ operator: Operator; employee: Employee; session: Session }> {
  const session = await getCurrentSession();
  if (!session) throw new AuthError("Not authenticated", 401);
  const { operator } = session;
  if (operator.role !== "EMPLOYEE" || !operator.employeeId) throw new AuthError("The self-service portal is for employee accounts; staff use the desktop.", 403);
  const employee = await prisma.employee.findUnique({ where: { id: operator.employeeId } });
  const denial = employee ? await portalSessionDenial(employee, session.createdAt) : "This account no longer exists.";
  if (!employee || denial) {
    await prisma.session.delete({ where: { id: session.id } }).catch(() => undefined);
    throw new AuthError(denial!, 401);
  }
  if (operator.mustChangePassword && !opts.allowPendingPasswordChange) throw new AuthError("You must change your password before continuing.", 403);
  return { operator, employee, session };
}
