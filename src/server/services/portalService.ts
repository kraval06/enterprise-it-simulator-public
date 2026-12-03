import { employeeSafeNotes } from "@/server/services/accessRequestService";
import { prisma } from "@/lib/prisma";
import { passwordPolicyError } from "@/lib/passwordPolicy";
import { AuthError, hashPassword, verifyPassword } from "@/lib/auth";
import { logAudit } from "@/lib/audit";
import { accountStatus } from "@/server/services/accountPolicyService";
import { syncToEntra } from "@/server/services/employeeService";
import { addActivity, validateResolution } from "@/server/services/ticketService";
import { intakePortalReport, trackingFor } from "@/server/services/portalTicketService";
import { CLEARED_RESOLUTION } from "@/server/services/ticketResolutionService";
import type { Employee, Operator } from "@prisma/client";
import { org } from "@/lib/org";

/**
 * The limited "employee" persona: a self-service portal login (Operator role EMPLOYEE,
 * linked to one fictional Employee). The account's real AD/Entra state gates every
 * request — disabled, locked out, expired, blocked by Conditional Access, or sessions
 * revoked all end portal access exactly as they would for that person's Microsoft 365
 * sign-in. An employee sees only their own tickets (customer-visible comments only),
 * their own devices and their own account status; nothing else is reachable.
 */

/** Shown to the caller as-is with its HTTP status (withApiErrors handles AuthError). */
export class PortalError extends AuthError {}

/** Default Domain Password Policy lockoutThreshold (prisma/seed.ts). */
export const PORTAL_LOCKOUT_THRESHOLD = 5;

/** Why this employee can't sign in right now (AD + Entra), or null. */
export async function portalSignInDenial(employee: Employee): Promise<string | null> {
  if (employee.employmentStatus === "TERMINATED") return "This account is no longer active.";
  const ad = await accountStatus(employee);
  if (!ad.canSignIn) return `Sign-in failed: ${ad.reasons.join("; ")}. Contact the IT Service Desk.`;
  if (!employee.entraEnabled) return "Sign-in failed: your Microsoft Entra account is disabled. Contact the IT Service Desk.";
  if (employee.entraSignInBlocked) return "Sign-in blocked by a Conditional Access policy. Contact the IT Service Desk.";
  return null;
}

async function signInLog(employeeId: string, result: "Success" | "Failure", failureReason?: string) {
  await prisma.signInLog.create({
    data: { employeeId, application: `${org().shortName} Self-Service Portal`, ipAddress: "10.20.0.15", location: `${org().shortName} network`, result, failureReason, mfaUsed: false },
  });
}

/**
 * Portal sign-in for an EMPLOYEE operator. A wrong password counts against the AD
 * account (lockout at the domain threshold), like any domain logon; success records an
 * Entra sign-in and resets the bad-password count.
 */
export async function authenticatePortalLogin(operator: Operator, password: string): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const employee = await prisma.employee.findUnique({ where: { id: operator.employeeId ?? "" } });
  if (!employee) return { ok: false, status: 401, error: "Invalid credentials" };
  if (!(await verifyPassword(password, operator.passwordHash))) {
    if (!employee.adLockedOut) {
      const count = employee.adBadPasswordCount + 1;
      const locked = count >= PORTAL_LOCKOUT_THRESHOLD;
      await prisma.employee.update({ where: { id: employee.id }, data: { adBadPasswordCount: count, adLockedOut: locked } });
      await logAudit({ actor: operator, action: "PORTAL_SIGNIN_FAILED", targetType: "Employee", targetId: employee.id, details: `Bad password for ${employee.username} (${count}/${PORTAL_LOCKOUT_THRESHOLD})${locked ? " — account locked out" : ""}`, success: false });
    }
    await signInLog(employee.id, "Failure", "Invalid username or password");
    return { ok: false, status: 401, error: "Invalid credentials" };
  }
  const denial = await portalSignInDenial(employee);
  if (denial) {
    await signInLog(employee.id, "Failure", denial);
    await logAudit({ actor: operator, action: "PORTAL_SIGNIN_FAILED", targetType: "Employee", targetId: employee.id, details: `${employee.username}: ${denial}`, success: false });
    return { ok: false, status: 403, error: denial };
  }
  await prisma.employee.update({ where: { id: employee.id }, data: { adBadPasswordCount: 0, adLastLogon: new Date() } });
  await signInLog(employee.id, "Success");
  return { ok: true };
}

/** Whether an existing portal session is still valid for this employee (null = valid). */
export async function portalSessionDenial(employee: Employee, sessionCreatedAt: Date): Promise<string | null> {
  if (employee.entraSessionsRevokedAt && employee.entraSessionsRevokedAt > sessionCreatedAt) return "Your sign-in sessions were revoked by IT. Sign in again.";
  return portalSignInDenial(employee);
}

/** The shared simulator policy (src/lib/passwordPolicy.ts), as a portal error. */
function checkPasswordRules(password: string) {
  const error = passwordPolicyError(password);
  if (error) throw new PortalError(error, 400);
}

// ── Employee-facing ──

export async function portalOverview(employeeId: string) {
  const e = await prisma.employee.findUniqueOrThrow({
    where: { id: employeeId },
    include: {
      department: true,
      manager: { select: { displayName: true } },
      devices: { where: { retired: false }, orderBy: { hostname: "asc" } },
      licenseAssignments: { include: { license: true } },
    },
  });
  const ad = await accountStatus(e);
  return {
    profile: { displayName: e.displayName, jobTitle: e.jobTitle, department: e.department?.name ?? null, email: e.email, username: e.username, officeLocation: e.officeLocation, phoneExtension: e.phoneExtension, manager: e.manager?.displayName ?? null },
    account: {
      passwordLastSet: e.adPasswordLastSet.toISOString(),
      passwordExpires: ad.passwordExpires,
      passwordExpired: ad.passwordExpired,
      mfaRegistered: e.entraMfaRegistered,
      licenses: e.licenseAssignments.map((a) => a.license.skuName),
    },
    devices: e.devices.map((d) => ({ id: d.id, hostname: d.hostname, deviceType: d.deviceType, osVersion: d.osVersion, onlineStatus: d.onlineStatus, complianceStatus: d.complianceStatus, lastCheckIn: d.lastCheckIn?.toISOString() ?? null })),
    tickets: await listOwnTickets(employeeId),
  };
}

export async function listOwnTickets(employeeId: string) {
  const rows = await prisma.ticket.findMany({ where: { requestingEmployeeId: employeeId }, orderBy: { createdAt: "desc" }, take: 100 });
  return rows.map((t) => ({ id: t.id, number: t.number, type: t.type, shortDescription: t.shortDescription, status: t.status, priority: t.priority, tracking: trackingFor(t).mode, createdAt: t.createdAt.toISOString(), updatedAt: t.updatedAt.toISOString() }));
}

/** One of the employee's own tickets — public comments only; no internal notes, checks or scenario data. */
export async function getOwnTicket(employeeId: string, ticketId: string) {
  const t = await prisma.ticket.findUnique({
    where: { id: ticketId },
    include: { comments: { where: { visibility: "CUSTOMER" }, orderBy: { createdAt: "asc" } }, assignedTechnician: { select: { displayName: true } }, affectedDevice: { select: { hostname: true } } },
  });
  if (!t || t.requestingEmployeeId !== employeeId) throw new PortalError("Ticket not found.", 404);
  return {
    id: t.id,
    number: t.number,
    type: t.type,
    shortDescription: t.shortDescription,
    description: t.description,
    status: t.status,
    priority: t.priority,
    category: t.category,
    device: t.affectedDevice?.hostname ?? null,
    assignedTo: t.assignedTechnician?.displayName ?? null,
    createdAt: t.createdAt.toISOString(),
    resolvedAt: t.resolvedAt?.toISOString() ?? null,
    closedAt: t.closedAt?.toISOString() ?? null,
    autoCloseAt: t.autoCloseAt?.toISOString() ?? null,
    archived: t.archived,
    tracking: trackingFor(t),
    // Resolution notes are written for the requester to read (no internal work notes).
    resolutionNotes: ["RESOLVED", "CLOSED"].includes(t.status) ? (t.subcategory === "Access Request" ? employeeSafeNotes(t.resolutionNotes) : t.resolutionNotes) : null,
    resolvedBy: !["RESOLVED", "CLOSED"].includes(t.status) ? null : t.resolvedByType === "SYSTEM" ? "Resolved automatically when IT's checks confirmed the fix" : t.resolvedByType === "AUTOMATION" ? `Resolved by ${t.resolvedByName} (automated workflow) after IT's checks verified the fix` : t.resolvedByName ? `Resolved by ${t.resolvedByName}` : null,
    fixedBy: ["RESOLVED", "CLOSED"].includes(t.status) ? t.correctiveActionByName : null,
    canReopen: t.status === "RESOLVED" && !t.archived,
    reopenCount: t.reopenCount,
    comments: t.comments.map((c) => ({ id: c.id, authorName: c.authorName, authorType: c.authorType, body: c.body, createdAt: c.createdAt.toISOString() })),
  };
}

export const PORTAL_CATEGORIES = ["Hardware", "Software", "Account Access", "Network", "Printing", "Email", "Other"] as const;
const URGENCY_PRIORITY = { Low: "P4", Medium: "P3", High: "P2" } as const;

export async function createPortalTicket(
  actor: Operator,
  employee: Employee,
  input: { type?: string; shortDescription?: string; description?: string; category?: string; urgency?: string; deviceId?: string | null; confirmTopic?: boolean }
) {
  const shortDescription = input.shortDescription?.trim() ?? "";
  const description = input.description?.trim() ?? "";
  if (shortDescription.length < 5 || shortDescription.length > 160) throw new PortalError("Give the request a short summary (5–160 characters).", 400);
  if (description.length < 10) throw new PortalError("Describe the problem or request (at least 10 characters).", 400);
  const category = PORTAL_CATEGORIES.find((c) => c === input.category);
  if (!category) throw new PortalError(`Category must be one of: ${PORTAL_CATEGORIES.join(", ")}.`, 400);
  const urgency = (Object.keys(URGENCY_PRIORITY) as (keyof typeof URGENCY_PRIORITY)[]).find((u) => u === input.urgency) ?? "Medium";
  let affectedDeviceId: string | undefined;
  if (input.deviceId) {
    const d = await prisma.device.findUnique({ where: { id: input.deviceId } });
    if (!d || d.assignedEmployeeId !== employee.id) throw new PortalError("You can only choose one of your own devices.", 400);
    affectedDeviceId = d.id;
  }
  const priority = URGENCY_PRIORITY[urgency];
  // One ticket table: the report enters the main Service Desk queue (Unassigned), tied to
  // a real fault and validator where one honestly fits (portalTicketService).
  const { ticket, match } = await intakePortalReport(employee, actor, {
    type: input.type === "REQ" ? "REQ" : "INC",
    shortDescription,
    description,
    category,
    priority,
    urgency,
    slaHours: { P2: 8, P3: 24, P4: 72 }[priority],
    affectedDeviceId: affectedDeviceId ?? null,
    confirmTopic: input.confirmTopic !== false,
  });
  // Automated Support picks up tickets it can safely work; others wait for a technician.
  const { queueAutomation } = await import("@/server/services/automationService");
  await queueAutomation(ticket.id);
  await logAudit({ actor, action: "PORTAL_TICKET_INTAKE", targetType: "Ticket", targetId: ticket.id, relatedId: employee.id, details: `${ticket.number} submitted by ${employee.username}: ${match}` });
  return getOwnTicket(employee.id, ticket.id);
}

/** A public reply from the requester. Replying to a Pending User ticket hands it back to IT. */
export async function addPortalComment(actor: Operator, employee: Employee, ticketId: string, body: string) {
  const text = body?.trim() ?? "";
  if (!text) throw new PortalError("Write a reply first.", 400);
  if (text.length > 4000) throw new PortalError("Replies are limited to 4000 characters.", 400);
  const t = await prisma.ticket.findUnique({ where: { id: ticketId } });
  if (!t || t.requestingEmployeeId !== employee.id) throw new PortalError("Ticket not found.", 404);
  if (t.status === "CLOSED" || t.archived) throw new PortalError("This ticket is closed. Submit a new request if you still need help.", 409);
  await prisma.ticketComment.create({ data: { ticketId, authorType: "EMPLOYEE", authorName: employee.displayName, body: text, visibility: "CUSTOMER" } });
  await addActivity(ticketId, employee.displayName, "COMMENT_ADDED", "Requester replied via the portal");
  if (t.status === "PENDING_USER") {
    await prisma.ticket.updateMany({ where: { id: ticketId, status: "PENDING_USER" }, data: { status: "IN_PROGRESS" } });
    await addActivity(ticketId, employee.displayName, "STATUS_CHANGED", "Pending User → In Progress (requester replied)");
  }
  await logAudit({ actor, action: "PORTAL_COMMENT", targetType: "Ticket", targetId: ticketId, details: `${t.number}: reply from ${employee.username}` });
  return getOwnTicket(employee.id, ticketId);
}

/**
 * Live Technician Activity for the employee's OWN ticket (customer-visible events only).
 * Ownership is enforced here, so every caller (JSON route, SSE stream) gets the same rule;
 * another employee's ticket id is "not found".
 */
export async function ownTicketTimeline(employeeId: string, ticketId: string, afterId = 0) {
  const t = await prisma.ticket.findUnique({ where: { id: ticketId }, select: { requestingEmployeeId: true } });
  if (!t || t.requestingEmployeeId !== employeeId) throw new PortalError("Ticket not found.", 404);
  const { ticketTimeline } = await import("@/server/services/ticketEventService");
  return (await ticketTimeline(ticketId, "employee", afterId))!;
}

/**
 * The requester says the problem isn't fixed. Allowed while the ticket is Resolved (its
 * 60-second closure window); a Closed ticket needs a new request (existing rule). The
 * closure is cancelled and the previous resolution moves to the activity log. If the
 * validator still sees the fault as fixed, automatic resolution is paused for this ticket
 * so it can't bounce straight back to Resolved: a technician investigates and documents.
 */
export async function reopenPortalTicket(actor: Operator, employee: Employee, ticketId: string, reason: string) {
  const text = reason?.trim() ?? "";
  if (text.length < 5) throw new PortalError("Tell IT what is still wrong (at least 5 characters).", 400);
  const t = await prisma.ticket.findUnique({ where: { id: ticketId } });
  if (!t || t.requestingEmployeeId !== employee.id) throw new PortalError("Ticket not found.", 404);
  if (t.archived || t.status === "CLOSED") throw new PortalError("This ticket is closed. Submit a new request if you still need help.", 409);
  if (t.status !== "RESOLVED") throw new PortalError("Only a resolved ticket can be reopened — this one is still open.", 409);
  const stillFixed = t.resolutionCheck ? (await validateResolution(t.resolutionCheck)).ok : false;
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.ticket.updateMany({
      where: { id: ticketId, status: "RESOLVED" },
      data: { status: "REOPENED", autoCloseAt: null, resolvedAt: null, resolutionVerified: false, reopenCount: { increment: 1 }, autoResolveSuspended: stillFixed, ...CLEARED_RESOLUTION },
    });
    if (!count) throw new PortalError("The ticket changed while you were reopening it — refresh and try again.", 409);
    await tx.ticketComment.create({ data: { ticketId, authorType: "EMPLOYEE", authorName: employee.displayName, body: text, visibility: "CUSTOMER" } });
    await tx.ticketActivity.create({ data: { ticketId, actor: employee.displayName, action: "REOPENED_BY_REQUESTER", details: `Requester reopened the ticket from the portal: ${text}`, timestamp: now } });
    if (t.resolutionNotes) await tx.ticketActivity.create({ data: { ticketId, actor: employee.displayName, action: "RESOLUTION_WITHDRAWN", details: `Previous resolution notes (no longer valid):\n${t.resolutionNotes}`, timestamp: now } });
    if (stillFixed) await tx.ticketComment.create({ data: { ticketId, authorType: "SYSTEM", authorName: "Portal Intake", visibility: "INTERNAL", body: "The requester says the problem persists, but the automated check still passes. Automatic resolution is paused for this ticket: investigate with the requester, then resolve it manually with notes." } });
    await logAudit({ actor, action: "TICKET_REOPENED_BY_REQUESTER", targetType: "Ticket", targetId: ticketId, relatedId: employee.id, details: `${t.number}: reopened from the portal${stillFixed ? " (automatic resolution paused: check still passes)" : ""}` }, tx);
  });
  return getOwnTicket(employee.id, ticketId);
}

/**
 * The employee changes their own password. The portal password is their domain
 * password, so this sets AD "password last set" (clearing an expired password), syncs
 * to Entra, and ends their other portal sessions.
 */
export async function changePortalPassword(actor: Operator, currentPassword: string, newPassword: string, keepSessionId: string) {
  const me = await prisma.operator.findUniqueOrThrow({ where: { id: actor.id } });
  if (!(await verifyPassword(currentPassword ?? "", me.passwordHash))) {
    await logAudit({ actor, action: "PORTAL_PASSWORD_CHANGE", targetType: "Operator", targetId: me.id, details: "Rejected: current password incorrect", success: false });
    throw new PortalError("Your current password is incorrect.", 400);
  }
  checkPasswordRules(newPassword ?? "");
  if (newPassword === currentPassword) throw new PortalError("The new password must be different from the current one.", 400);
  await prisma.operator.update({ where: { id: me.id }, data: { passwordHash: await hashPassword(newPassword), mustChangePassword: false } });
  await prisma.employee.update({ where: { id: me.employeeId! }, data: { adPasswordLastSet: new Date(), adBadPasswordCount: 0 } });
  await syncToEntra(me.employeeId!);
  const ended = await prisma.session.deleteMany({ where: { operatorId: me.id, id: { not: keepSessionId } } });
  await logAudit({ actor, action: "PORTAL_PASSWORD_CHANGE", targetType: "Employee", targetId: me.employeeId!, details: `Password changed via the portal; ${ended.count} other session(s) ended` });
}

// ── Admin: portal account management ──

export async function listPortalAccounts() {
  const rows = await prisma.operator.findMany({ where: { role: "EMPLOYEE", deletedAt: null }, orderBy: { username: "asc" }, include: { employee: { select: { id: true, displayName: true, jobTitle: true, adEnabled: true, adLockedOut: true } } } });
  return rows.map((o) => ({ id: o.id, username: o.username, displayName: o.displayName, mustChangePassword: o.mustChangePassword, disabledAt: o.disabledAt?.toISOString() ?? null, createdAt: o.createdAt.toISOString(), employee: o.employee }));
}

/** Creates a portal login for an employee with an initial password they must change at first sign-in. */
export async function createPortalAccount(employeeId: string, initialPassword: string, actor: Operator) {
  const employee = await prisma.employee.findUnique({ where: { id: employeeId }, include: { portalAccount: true } });
  if (!employee) throw new PortalError("Employee not found.", 404);
  if (employee.portalAccount) throw new PortalError(`${employee.displayName} already has a portal account.`, 409);
  if (employee.employmentStatus === "TERMINATED") throw new PortalError("Terminated employees can't be given a portal account.", 400);
  if (await prisma.operator.findUnique({ where: { username: employee.username } })) throw new PortalError(`The username "${employee.username}" is already used by a staff login.`, 409);
  checkPasswordRules(initialPassword ?? "");
  const op = await prisma.operator.create({
    data: { username: employee.username, displayName: employee.displayName, role: "EMPLOYEE", employeeId: employee.id, passwordHash: await hashPassword(initialPassword), mustChangePassword: true },
  });
  await logAudit({ actor, action: "CREATE_PORTAL_ACCOUNT", targetType: "Employee", targetId: employee.id, details: `Portal account ${op.username} created (must change password at first sign-in)` });
  return { id: op.id, username: op.username };
}

/** Sets a new temporary password; the employee must change it, and existing sessions end. */
export async function resetPortalPassword(operatorId: string, newPassword: string, actor: Operator) {
  const op = await prisma.operator.findUnique({ where: { id: operatorId } });
  if (!op || op.role !== "EMPLOYEE") throw new PortalError("Portal account not found.", 404);
  checkPasswordRules(newPassword ?? "");
  await prisma.operator.update({ where: { id: op.id }, data: { passwordHash: await hashPassword(newPassword), mustChangePassword: true } });
  await prisma.session.deleteMany({ where: { operatorId: op.id } });
  await logAudit({ actor, action: "RESET_PORTAL_PASSWORD", targetType: "Employee", targetId: op.employeeId ?? undefined, details: `Temporary password set for ${op.username}; must change at next sign-in` });
}

export async function deletePortalAccount(operatorId: string, actor: Operator) {
  const op = await prisma.operator.findUnique({ where: { id: operatorId } });
  if (!op || op.role !== "EMPLOYEE") throw new PortalError("Portal account not found.", 404);
  await prisma.operator.delete({ where: { id: op.id } });
  await logAudit({ actor, action: "DELETE_PORTAL_ACCOUNT", targetType: "Employee", targetId: op.employeeId ?? undefined, details: `Portal account ${op.username} deleted` });
}
