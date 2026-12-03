import { prisma } from "@/lib/prisma";
import { assertPasswordPolicy } from "@/lib/passwordPolicy";
import { hashPassword } from "@/lib/auth";
import { logAudit } from "@/lib/audit";
import { nextEmployeeNumber } from "@/server/services/idGenerator";
import type { Operator, Prisma } from "@prisma/client";
import { distinguishedName, emailFor } from "@/lib/org";

type Db = Prisma.TransactionClient | typeof prisma;

/**
 * Simulated Entra Connect sync rule:
 *  - On-prem AD is the source of authority for enabled/disabled state. A disable/enable
 *    in AD propagates to Entra's `entraEnabled` flag on sync.
 *  - AD account lockout does NOT propagate to Entra (matches real hybrid-identity behavior
 *    where lockout is evaluated against the on-prem DC unless using Pass-Through Auth with
 *    smart lockout). This is intentional — not every attribute syncs bidirectionally.
 *  - Password changes bump `adPasswordLastSet`; the password hash itself is considered
 *    synced to Entra on the next cycle (we just bump entraLastSync).
 */
/** Permanently deleted people are history only: no directory change may touch them. */
async function assertNotDeleted(employeeId: string, db: Db = prisma) {
  const e = await db.employee.findUnique({ where: { id: employeeId }, select: { deletedAt: true, displayName: true } });
  if (e?.deletedAt) throw new Error(`${e.displayName} was permanently deleted; the record is kept only as history and can't be changed.`);
}

export async function syncToEntra(employeeId: string, db: Db = prisma) {
  const employee = await db.employee.findUniqueOrThrow({ where: { id: employeeId } });
  if (employee.deletedAt) throw new Error(`${employee.displayName} was permanently deleted; the record is kept only as history and can't be changed.`);
  return db.employee.update({
    where: { id: employeeId },
    data: {
      entraSynced: true,
      entraObjectId: employee.entraObjectId ?? `entra-${employee.id}`,
      entraEnabled: employee.adEnabled, // AD is source of authority for enabled state
      entraLastSync: new Date(),
    },
  });
}

/**
 * Directory search used by the Employee Directory and ADUC. Case-insensitive (SQLite
 * LIKE is ASCII case-insensitive, which Prisma `contains` compiles to) partial match
 * across first/last/full name, username, email, employee ID, job title, department,
 * and organizational unit (name or full path). A multi-word query like "jane doe"
 * matches when every word matches some field, so full names work in either order.
 */
export function employeeSearchWhere(q: string | undefined | null): Prisma.EmployeeWhereInput {
  const words = (q ?? "").trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return {};
  return {
    AND: words.map((w) => ({
      OR: [
        { firstName: { contains: w } },
        { lastName: { contains: w } },
        { displayName: { contains: w } },
        { username: { contains: w } },
        { email: { contains: w } },
        { employeeNumber: { contains: w } },
        { jobTitle: { contains: w } },
        { department: { is: { name: { contains: w } } } },
        { organizationalUnit: { is: { name: { contains: w } } } },
        { organizationalUnit: { is: { path: { contains: w } } } },
      ],
    })),
  };
}

export async function searchEmployees(filters: {
  q?: string | null;
  departmentId?: string;
  organizationalUnitId?: string;
  status?: "ACTIVE" | "ON_LEAVE" | "TERMINATED";
}) {
  return prisma.employee.findMany({
    where: {
      AND: [
        // Permanently deleted people are history only (accountLifecycleService).
        { deletedAt: null },
        employeeSearchWhere(filters.q),
        filters.departmentId ? { departmentId: filters.departmentId } : {},
        filters.organizationalUnitId ? { organizationalUnitId: filters.organizationalUnitId } : {},
        filters.status ? { employmentStatus: filters.status } : {},
      ],
    },
    include: {
      department: true,
      manager: { select: { id: true, displayName: true } },
      organizationalUnit: true,
      _count: { select: { devices: true, assets: true, ticketsRequested: true } },
    },
    orderBy: { lastName: "asc" },
    take: 500,
  });
}

/** Manual "Sync now" action — explicitly triggers the same AD->Entra sync rule on demand. */
export async function manualEntraSync(employeeId: string, actor: Operator) {
  const employee = await syncToEntra(employeeId);
  await logAudit({
    actor,
    action: "ENTRA_MANUAL_SYNC",
    targetType: "Employee",
    targetId: employeeId,
    details: `Manual Entra Connect sync run for ${employee.username}; entraEnabled set to ${employee.entraEnabled} from AD`,
  });
  return employee;
}

/** Entra ID: moving an employee between organizational units (ADUC "move to OU"). */
export async function moveToOU(employeeId: string, organizationalUnitId: string, actor: Operator) {
  await assertNotDeleted(employeeId);
  const before = await prisma.employee.findUniqueOrThrow({
    where: { id: employeeId },
    include: { organizationalUnit: true },
  });
  const target = await prisma.organizationalUnit.findUniqueOrThrow({ where: { id: organizationalUnitId } });
  const employee = await prisma.employee.update({
    where: { id: employeeId },
    data: { organizationalUnitId },
  });
  await logAudit({
    actor,
    action: "MOVE_OU",
    targetType: "Employee",
    targetId: employeeId,
    details: `Moved from "${before.organizationalUnit?.path ?? "(none)"}" to "${target.path}"`,
  });
  return employee;
}

/**
 * Entra ID: toggles MFA registration state. Setting this to false simulates an admin
 * requiring the employee to re-register their authentication method (e.g. after a
 * suspected compromise or device loss) — the employee must register again before their
 * next successful sign-in with MFA.
 */
export async function setMfaRegistered(employeeId: string, registered: boolean, actor: Operator) {
  const employee = await prisma.employee.update({
    where: { id: employeeId },
    data: { entraMfaRegistered: registered },
  });
  await logAudit({
    actor,
    action: registered ? "MFA_REGISTERED" : "MFA_REGISTRATION_REQUIRED",
    targetType: "Employee",
    targetId: employeeId,
    details: registered
      ? `${employee.username} MFA marked as registered`
      : `${employee.username} required to re-register MFA before next sign-in`,
  });
  return employee;
}

/** Entra ID: Conditional Access simulation — blocks or unblocks interactive sign-in. */
export async function setSignInBlocked(employeeId: string, blocked: boolean, actor: Operator) {
  const employee = await prisma.employee.update({
    where: { id: employeeId },
    data: { entraSignInBlocked: blocked },
  });
  await logAudit({
    actor,
    action: blocked ? "CONDITIONAL_ACCESS_BLOCK" : "CONDITIONAL_ACCESS_UNBLOCK",
    targetType: "Employee",
    targetId: employeeId,
    details: `${employee.username} sign-in ${blocked ? "blocked" : "unblocked"} by Conditional Access policy`,
  });
  return employee;
}

export async function createEmployee(
  input: {
    firstName: string;
    lastName: string;
    jobTitle: string;
    departmentId?: string | null;
    managerId?: string | null;
    organizationalUnitId?: string | null;
    officeLocation: string;
    phoneExtension: string;
  },
  actor: Operator
) {
  const employeeNumber = await nextEmployeeNumber();
  const username = `${input.firstName[0]}${input.lastName}`.toLowerCase().replace(/[^a-z0-9]/g, "");
  const email = emailFor(username);

  // Creating the AD account and syncing it to Entra must succeed or fail together --
  // a crash between the two steps must never leave a half-provisioned employee.
  const employee = await prisma.$transaction(async (tx) => {
    const created = await tx.employee.create({
      data: {
        employeeNumber,
        firstName: input.firstName,
        lastName: input.lastName,
        displayName: `${input.firstName} ${input.lastName}`,
        jobTitle: input.jobTitle,
        email,
        username,
        officeLocation: input.officeLocation,
        phoneExtension: input.phoneExtension,
        departmentId: input.departmentId ?? null,
        managerId: input.managerId ?? null,
        organizationalUnitId: input.organizationalUnitId ?? null,
        adDistinguishedName: distinguishedName(`${input.firstName} ${input.lastName}`, "Users"),
      },
    });
    await syncToEntra(created.id, tx);
    return created;
  });

  await logAudit({
    actor,
    action: "CREATE_EMPLOYEE",
    targetType: "Employee",
    targetId: employee.id,
    details: `Created AD account ${username} (${employeeNumber})`,
  });

  return prisma.employee.findUnique({ where: { id: employee.id } });
}

export async function updateEmployee(
  id: string,
  input: Partial<{
    jobTitle: string;
    departmentId: string | null;
    managerId: string | null;
    organizationalUnitId: string | null;
    officeLocation: string;
    phoneExtension: string;
    employmentStatus: "ACTIVE" | "ON_LEAVE" | "TERMINATED";
  }>,
  actor: Operator
) {
  await assertNotDeleted(id);
  const employee = await prisma.employee.update({ where: { id }, data: input });
  await logAudit({
    actor,
    action: "UPDATE_EMPLOYEE",
    targetType: "Employee",
    targetId: id,
    details: `Updated attributes: ${Object.keys(input).join(", ")}`,
  });
  return employee;
}

export async function setAdEnabled(id: string, enabled: boolean, actor: Operator) {
  // AD is the source of authority for this flag and Entra must mirror it in the same
  // transaction -- the two must never disagree, even if the process crashes mid-way.
  const employee = await prisma.$transaction(async (tx) => {
    const updated = await tx.employee.update({ where: { id }, data: { adEnabled: enabled } });
    await syncToEntra(id, tx);
    return updated;
  });
  await logAudit({
    actor,
    action: enabled ? "ENABLE_AD_ACCOUNT" : "DISABLE_AD_ACCOUNT",
    targetType: "Employee",
    targetId: id,
    details: `AD account ${employee.username} ${enabled ? "enabled" : "disabled"}; synced to Entra ID`,
  });
  return prisma.employee.findUnique({ where: { id } });
}

export async function unlockAdAccount(id: string, actor: Operator) {
  const employee = await prisma.employee.update({
    where: { id },
    data: { adLockedOut: false, adBadPasswordCount: 0 },
  });
  await logAudit({
    actor,
    action: "UNLOCK_AD_ACCOUNT",
    targetType: "Employee",
    targetId: id,
    details: `AD account ${employee.username} unlocked`,
  });
  return employee;
}

/**
 * AD password reset (also what Entra shows, after sync). When a new password is given it
 * must meet the simulator policy (src/lib/passwordPolicy.ts). The simulated directory
 * doesn't store employee password hashes; the one place an employee password actually
 * authenticates is their self-service portal login, so if they have one it takes the
 * new password as a temporary one (must change at next sign-in, other sessions end).
 * The password itself is never logged.
 */
export async function resetAdPassword(id: string, actor: Operator, newPassword?: string) {
  if (newPassword !== undefined) assertPasswordPolicy(newPassword);
  const portalHash = newPassword !== undefined ? await hashPassword(newPassword) : null;
  const { employee, portalUpdated } = await prisma.$transaction(async (tx) => {
    const employee = await tx.employee.update({
      where: { id },
      data: { adPasswordLastSet: new Date(), adBadPasswordCount: 0 },
    });
    await syncToEntra(id, tx);
    let portalUpdated = false;
    if (portalHash) {
      const portal = await tx.operator.findFirst({ where: { employeeId: id, role: "EMPLOYEE" } });
      if (portal) {
        await tx.operator.update({ where: { id: portal.id }, data: { passwordHash: portalHash, mustChangePassword: true } });
        await tx.session.deleteMany({ where: { operatorId: portal.id } });
        portalUpdated = true;
      }
    }
    return { employee, portalUpdated };
  });
  await logAudit({
    actor,
    action: "RESET_PASSWORD",
    targetType: "Employee",
    targetId: id,
    details: `Password reset for ${employee.username}; employee must change at next logon${portalUpdated ? " (portal sign-in updated)" : ""}`,
  });
  return employee;
}

export async function deleteEmployee(id: string, actor: Operator) {
  const staff = await prisma.operator.findFirst({ where: { staffEmployeeId: id, deletedAt: null } });
  if (staff) throw new Error(`Cannot delete: this employee is the staff login "${staff.username}". Delete that login in Admin Control Panel > Operators first, or disable the AD account instead.`);
  const openTickets = await prisma.ticket.count({
    where: { requestingEmployeeId: id, status: { notIn: ["RESOLVED", "CLOSED"] } },
  });
  if (openTickets > 0) {
    throw new Error(
      `Cannot delete: employee has ${openTickets} open ticket(s). Resolve or reassign them first, or disable the account instead.`
    );
  }
  // Resolved/closed tickets, sign-in logs and work orders still name this person, so the
  // shared deletion keeps a tombstone in that case instead of failing on the foreign key.
  const { deleteIdentityInTx } = await import("@/server/services/accountLifecycleService");
  const result = await prisma.$transaction((tx) => deleteIdentityInTx(tx, id, actor), { timeout: 60_000 });
  await logAudit({
    actor,
    action: "DELETE_EMPLOYEE",
    targetType: "Employee",
    targetId: id,
    details: `Employee permanently deleted from AD/Entra/HR directory${result.tombstone ? " (kept as history for existing tickets/logs)" : ""}`,
  });
}
