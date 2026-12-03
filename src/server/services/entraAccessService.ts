import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { entraRole, ENTRA_ROLES } from "@/lib/entraRoles";
import { effectiveGroupIds } from "@/server/services/fileShareService";
import type { Operator, Prisma } from "@prisma/client";
import { org } from "@/lib/org";

type Db = Prisma.TransactionClient | typeof prisma;

/**
 * Entra ID admin features beyond users: directory roles, enterprise applications,
 * session revocation, device objects, and a "What If" sign-in evaluator that combines
 * all of them with the account's own state. Cloud sign-in deliberately ignores AD's
 * accountExpires and lockout — Entra Connect doesn't sync them (see syncToEntra).
 */

// ── Directory roles ────────────────────────────────────────────────────────────

export async function listRoles() {
  const assignments = await prisma.entraRoleAssignment.findMany({ include: { employee: { select: { id: true, displayName: true, username: true, entraMfaRegistered: true, entraEnabled: true } } }, orderBy: { assignedAt: "asc" } });
  return ENTRA_ROLES.map((r) => ({ ...r, assignments: assignments.filter((a) => a.roleName === r.name) }));
}

export async function assignRole(employeeId: string, roleName: string, actor: Operator) {
  const role = entraRole(roleName);
  if (!role) throw new Error(`Unknown role "${roleName}".`);
  if (actor.role !== "ADMIN") throw new Error("Only simulator administrators can assign Entra directory roles.");
  const e = await prisma.employee.findUniqueOrThrow({ where: { id: employeeId } });
  if (!e.entraEnabled) throw new Error(`${e.displayName}'s Entra account is disabled — role assignment refused.`);
  if (role.privileged && !e.entraMfaRegistered) throw new Error(`${role.name} is a privileged role: ${e.displayName} must register MFA first (${org().shortName} admin-account policy).`);
  const existing = await prisma.entraRoleAssignment.findUnique({ where: { employeeId_roleName: { employeeId, roleName } } });
  if (existing) throw new Error(`${e.displayName} already holds ${roleName}.`);
  const a = await prisma.entraRoleAssignment.create({ data: { employeeId, roleName, assignedBy: actor.displayName } });
  await logAudit({ actor, action: "ENTRA_ROLE_ASSIGN", targetType: "Employee", targetId: employeeId, details: `${roleName} assigned to ${e.username}` });
  return a;
}

export async function removeRole(assignmentId: string, actor: Operator) {
  if (actor.role !== "ADMIN") throw new Error("Only simulator administrators can remove Entra directory roles.");
  const a = await prisma.entraRoleAssignment.findUniqueOrThrow({ where: { id: assignmentId }, include: { employee: true } });
  if (a.roleName === "Global Administrator" && (await prisma.entraRoleAssignment.count({ where: { roleName: "Global Administrator" } })) <= 1) {
    throw new Error("Can't remove the last Global Administrator — the tenant would be left without one.");
  }
  await prisma.entraRoleAssignment.delete({ where: { id: assignmentId } });
  await logAudit({ actor, action: "ENTRA_ROLE_REMOVE", targetType: "Employee", targetId: a.employeeId, details: `${a.roleName} removed from ${a.employee.username}` });
}

// ── Sessions ───────────────────────────────────────────────────────────────────

/** "Revoke sessions": invalidates every refresh token issued before now. */
export async function revokeSessions(employeeId: string, actor: Operator) {
  const e = await prisma.employee.update({ where: { id: employeeId }, data: { entraSessionsRevokedAt: new Date() } });
  await logAudit({ actor, action: "ENTRA_REVOKE_SESSIONS", targetType: "Employee", targetId: employeeId, details: `All sign-in sessions revoked for ${e.username}; the user must sign in again everywhere` });
  return e;
}

// ── Enterprise applications ────────────────────────────────────────────────────

export async function listEnterpriseApps() {
  return prisma.enterpriseApp.findMany({
    orderBy: { name: "asc" },
    include: { assignments: { include: { employee: { select: { id: true, displayName: true, username: true } }, group: { select: { id: true, name: true } } } } },
  });
}

export async function assignApp(appId: string, target: { employeeId?: string; groupId?: string }, actor: Operator) {
  if (!!target.employeeId === !!target.groupId) throw new Error("Assign exactly one user or one group.");
  const app = await prisma.enterpriseApp.findUniqueOrThrow({ where: { id: appId } });
  const dup = await prisma.enterpriseAppAssignment.findFirst({ where: { appId, employeeId: target.employeeId ?? null, groupId: target.groupId ?? null } });
  if (dup) throw new Error("That user or group is already assigned.");
  const a = await prisma.enterpriseAppAssignment.create({ data: { appId, employeeId: target.employeeId ?? null, groupId: target.groupId ?? null }, include: { employee: true, group: true } });
  await logAudit({ actor, action: "ENTRA_APP_ASSIGN", targetType: "EnterpriseApp", targetId: appId, details: `${a.employee?.username ?? `group ${a.group?.name}`} assigned to ${app.name}` });
  return a;
}

export async function unassignApp(assignmentId: string, actor: Operator) {
  const a = await prisma.enterpriseAppAssignment.findUniqueOrThrow({ where: { id: assignmentId }, include: { app: true, employee: true, group: true } });
  await prisma.enterpriseAppAssignment.delete({ where: { id: assignmentId } });
  await logAudit({ actor, action: "ENTRA_APP_UNASSIGN", targetType: "EnterpriseApp", targetId: a.appId, details: `${a.employee?.username ?? `group ${a.group?.name}`} removed from ${a.app.name}` });
}

export async function updateEnterpriseApp(appId: string, input: { assignmentRequired?: boolean; requireCompliantDevice?: boolean; enabled?: boolean }, actor: Operator) {
  const app = await prisma.enterpriseApp.update({ where: { id: appId }, data: input });
  await logAudit({ actor, action: "ENTRA_APP_UPDATE", targetType: "EnterpriseApp", targetId: appId, details: `${app.name}: ${Object.entries(input).map(([k, v]) => `${k}=${v}`).join(", ")}` });
  return app;
}

/** Whether a user is assigned to an app, directly or via (nested) group membership. */
export async function appAccess(appId: string, employeeId: string, db: Db = prisma): Promise<{ allowed: boolean; via: string | null }> {
  const app = await db.enterpriseApp.findUniqueOrThrow({ where: { id: appId }, include: { assignments: { include: { group: true } } } });
  if (!app.assignmentRequired) return { allowed: true, via: "assignment not required" };
  if (app.assignments.some((a) => a.employeeId === employeeId)) return { allowed: true, via: "direct assignment" };
  const groups = await effectiveGroupIds(employeeId, db as Parameters<typeof effectiveGroupIds>[1]);
  const viaGroup = app.assignments.find((a) => a.groupId && groups.has(a.groupId));
  return viaGroup ? { allowed: true, via: `group ${viaGroup.group!.name}` } : { allowed: false, via: null };
}

// ── Devices ────────────────────────────────────────────────────────────────────

export async function setEntraDeviceEnabled(deviceId: string, enabled: boolean, actor: Operator) {
  const d = await prisma.device.update({ where: { id: deviceId }, data: { entraDeviceEnabled: enabled } });
  await logAudit({ actor, action: enabled ? "ENTRA_DEVICE_ENABLE" : "ENTRA_DEVICE_DISABLE", targetType: "Device", targetId: deviceId, details: `${d.hostname} device object ${enabled ? "enabled" : "disabled"} in Entra ID` });
  return d;
}

// ── What If ────────────────────────────────────────────────────────────────────

export interface SignInEvaluation {
  result: "Success" | "Failure";
  checks: { name: string; ok: boolean; detail: string }[];
}

/** Evaluates a cloud sign-in for (user, app, device?) against current state, without logging one. */
export async function evaluateSignIn(employeeId: string, appId: string, deviceId: string | null, db: Db = prisma): Promise<SignInEvaluation> {
  const e = await db.employee.findUniqueOrThrow({ where: { id: employeeId } });
  const app = await db.enterpriseApp.findUniqueOrThrow({ where: { id: appId } });
  const device = deviceId ? await db.device.findUnique({ where: { id: deviceId } }) : null;
  const access = await appAccess(appId, employeeId, db);
  const checks: SignInEvaluation["checks"] = [
    { name: "Account enabled in Entra ID", ok: e.entraEnabled, detail: e.entraEnabled ? "Enabled" : "Disabled (mirrors the on-premises AD account)" },
    { name: "Conditional Access: sign-in not blocked", ok: !e.entraSignInBlocked, detail: e.entraSignInBlocked ? "Blocked by a Conditional Access policy" : "No block policy applies" },
    { name: "MFA registered", ok: e.entraMfaRegistered, detail: e.entraMfaRegistered ? "Registered" : "Not registered — the user is sent to MFA registration and can't complete sign-in" },
    { name: "Application enabled", ok: app.enabled, detail: app.enabled ? `${app.name} is enabled for sign-in` : `${app.name} is disabled for all users` },
    { name: "Application assignment", ok: access.allowed, detail: access.allowed ? `Allowed (${access.via})` : `${e.displayName} isn't assigned to ${app.name} (AADSTS50105)` },
  ];
  if (app.requireCompliantDevice) {
    const ok = !!device && device.entraDeviceEnabled && device.complianceStatus === "COMPLIANT" && device.intuneEnrolled;
    checks.push({
      name: "Conditional Access: compliant device required",
      ok,
      detail: !device ? "No device supplied — this app requires a compliant, registered device" : !device.entraDeviceEnabled ? `${device.hostname}'s Entra device object is disabled` : device.complianceStatus !== "COMPLIANT" ? `${device.hostname} is ${device.complianceStatus.toLowerCase()} in Intune` : `${device.hostname} is compliant`,
    });
  }
  checks.push({ name: "On-premises account expiry / lockout", ok: true, detail: "Not evaluated: Entra Connect doesn't sync accountExpires or lockout to the cloud" });
  return { result: checks.every((c) => c.ok) ? "Success" : "Failure", checks };
}
