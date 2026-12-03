import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { PASSWORD_MIN_LENGTH } from "@/lib/passwordPolicy";
import type { Employee, Operator, Prisma } from "@prisma/client";

type Db = Prisma.TransactionClient | typeof prisma;

/**
 * Whether an AD account can authenticate right now, computed from its real state:
 * enabled, lockout, account expiration (accountExpires), and password age against the
 * maximum password age of the Group Policy linked to the user's OU (or the nearest
 * parent OU that has one). Used by the Employee Directory/ADUC view, `net user`,
 * Get-ADUser, and the account_not_expired ticket check.
 */
export interface AccountStatus {
  canSignIn: boolean;
  reasons: string[];
  accountExpired: boolean;
  passwordExpires: string | null; // null = never
  passwordExpired: boolean;
  maxPasswordAgeDays: number | null;
  passwordPolicy: string | null;
}

export async function effectivePasswordPolicy(organizationalUnitId: string | null, db: Db = prisma): Promise<{ name: string; maxAgeDays: number } | null> {
  let ouId = organizationalUnitId;
  for (let depth = 0; ouId && depth < 10; depth++) {
    const ou = await db.organizationalUnit.findUnique({ where: { id: ouId }, include: { gpoLinks: { include: { gpo: true } } } });
    if (!ou) break;
    for (const link of ou.gpoLinks) {
      const settings = JSON.parse(link.gpo.settingsJson || "{}") as { maxAgeDays?: number };
      if (typeof settings.maxAgeDays === "number" && settings.maxAgeDays > 0) return { name: link.gpo.name, maxAgeDays: settings.maxAgeDays };
    }
    ouId = ou.parentId;
  }
  return null;
}

export async function accountStatus(employee: Employee, db: Db = prisma, now = new Date()): Promise<AccountStatus> {
  const policy = employee.adPasswordNeverExpires ? null : await effectivePasswordPolicy(employee.organizationalUnitId, db);
  const passwordExpires = policy ? new Date(employee.adPasswordLastSet.getTime() + policy.maxAgeDays * 86_400_000) : null;
  const accountExpired = !!employee.adAccountExpires && employee.adAccountExpires <= now;
  const passwordExpired = !!passwordExpires && passwordExpires <= now;
  const reasons = [
    !employee.adEnabled && "the account is disabled",
    employee.adLockedOut && "the account is locked out",
    accountExpired && `the account expired on ${employee.adAccountExpires!.toLocaleDateString()}`,
    passwordExpired && `the password expired on ${passwordExpires!.toLocaleDateString()} (must be changed)`,
  ].filter((r): r is string => !!r);
  return {
    canSignIn: reasons.length === 0,
    reasons,
    accountExpired,
    passwordExpires: passwordExpires?.toISOString() ?? null,
    passwordExpired,
    maxPasswordAgeDays: policy?.maxAgeDays ?? null,
    passwordPolicy: policy?.name ?? null,
  };
}

/** ADUC Account tab "Account expires": a date (end of that day) or null for Never. */
export async function setAccountExpiration(employeeId: string, expires: Date | null, actor: Operator) {
  const employee = await prisma.employee.update({ where: { id: employeeId }, data: { adAccountExpires: expires } });
  await logAudit({
    actor,
    action: "SET_ACCOUNT_EXPIRATION",
    targetType: "Employee",
    targetId: employeeId,
    details: `${employee.username}: account ${expires ? `expires ${expires.toLocaleDateString()}` : "never expires"}`,
  });
  return employee;
}

export async function setPasswordNeverExpires(employeeId: string, value: boolean, actor: Operator) {
  const employee = await prisma.employee.update({ where: { id: employeeId }, data: { adPasswordNeverExpires: value } });
  await logAudit({ actor, action: "SET_PASSWORD_NEVER_EXPIRES", targetType: "Employee", targetId: employeeId, details: `${employee.username}: password never expires = ${value}` });
  return employee;
}

/**
 * Keeps the simulated "Default Domain Password Policy" GPO showing the policy the
 * simulator actually enforces (src/lib/passwordPolicy.ts). Idempotent and
 * non-destructive: only `minLength`/`complexity` change, every other setting and the
 * GPO's links are kept. Runs on server start, so an existing database needs no reseed.
 */
export async function ensureDomainPasswordPolicy(db: Db = prisma) {
  const gpo = await db.groupPolicyObject.findFirst({ where: { name: "Default Domain Password Policy" } });
  if (!gpo) return false;
  let settings: Record<string, unknown> = {};
  try {
    settings = JSON.parse(gpo.settingsJson);
  } catch {
    settings = {};
  }
  if (settings.minLength === PASSWORD_MIN_LENGTH && settings.complexity === true) return false;
  await db.groupPolicyObject.update({ where: { id: gpo.id }, data: { settingsJson: JSON.stringify({ ...settings, minLength: PASSWORD_MIN_LENGTH, complexity: true }) } });
  return true;
}
