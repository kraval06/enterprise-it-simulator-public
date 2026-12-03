import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { nextTicketNumber } from "@/server/services/idGenerator";
import { employeeIdForOperator } from "@/server/services/requesterPolicy";
import { ACCESS_LABEL, ACCESS_RANK, approvedGroupFor, effectiveShareAccess, type AccessLevel } from "@/server/services/fileShareService";
import { addGroupMember } from "@/server/services/groupService";
import { primaryDeviceFor, probePath } from "@/server/services/driveMapService";
import type { AccessRequest, Employee, Operator, Prisma } from "@prisma/client";

type Db = Prisma.TransactionClient | typeof prisma;

/**
 * Shared drive access requests: Employee Portal → Service Desk ticket → approval →
 * fulfillment → verification.
 *
 *  - Only Read or Modify can be requested here; Full Control is never on the form.
 *  - The share owner (FileShare.ownerEmployeeId) is the designated approver. With no valid
 *    owner (none set, gone, or the requester themself) the request goes to administrative
 *    review instead of being approved automatically.
 *  - Nobody approves their own request. A technician can't approve unless they are the
 *    owner; moving the ticket's status doesn't approve anything (changeStatus refuses to
 *    leave Pending Approval). An administrator may decide anyway, with a reason, recorded
 *    as an override.
 *  - The ticket's check is access_request_fulfilled:<id>: it passes only for an approved
 *    request whose requester has exactly the requested access, so granting access without
 *    approval never resolves the ticket.
 *  - Fulfillment adds the requester to the share's approved group through groupService
 *    (the same call ADUC makes), then verifies effective access and that the share opens
 *    from the requester's computer. A failed verification leaves the ticket open.
 *
 * Workflow steps are written as TicketActivity rows (projected to the live timeline by
 * ticketEventService) — each one is a real state change, never a progress message.
 */

export const REQUESTABLE_LEVELS = ["READ", "MODIFY"] as const;
export type RequestLevel = (typeof REQUESTABLE_LEVELS)[number];
const OPEN_REQUEST = ["PENDING_APPROVAL", "PENDING_ADMIN_REVIEW", "APPROVED"];

export class AccessRequestError extends Error {
  constructor(
    message: string,
    public status = 400
  ) {
    super(message);
  }
}

const activity = (db: Db, ticketId: string, actor: string, action: string, details: string, at = new Date()) => db.ticketActivity.create({ data: { ticketId, actor, action, details, timestamp: at } });

/** Shares the employee can ask for, with their current access and any open request. */
export async function requestableShares(employeeId: string) {
  const shares = await prisma.fileShare.findMany({ where: { enabled: true }, orderBy: { name: "asc" }, include: { owner: { select: { displayName: true } } } });
  const open = await prisma.accessRequest.findMany({ where: { employeeId, status: { in: OPEN_REQUEST } }, select: { shareId: true, level: true, status: true, ticket: { select: { number: true } } } });
  const out = [];
  for (const s of shares) {
    const a = await effectiveShareAccess(employeeId, s.id);
    const pending = open.find((o) => o.shareId === s.id);
    out.push({ id: s.id, name: s.name, uncPath: s.uncPath, description: s.description, owner: s.owner?.displayName ?? null, access: a.level, accessLabel: ACCESS_LABEL[a.level], pending: pending ? { level: pending.level, status: pending.status, ticket: pending.ticket.number } : null });
  }
  return out;
}

async function designatedApprover(shareOwnerId: string | null, requesterId: string, db: Db) {
  if (!shareOwnerId || shareOwnerId === requesterId) return null;
  const owner = await db.employee.findUnique({ where: { id: shareOwnerId } });
  if (!owner || owner.deletedAt || !owner.adEnabled || owner.employmentStatus !== "ACTIVE") return null;
  return owner;
}

export async function submitAccessRequest(actor: Operator, employee: Employee, input: { shareId?: string; level?: string; justification?: string; comments?: string; durationDays?: number | null }) {
  const level = (input.level ?? "").toUpperCase();
  if (level === "FULL_CONTROL" || level === "FULL") throw new AccessRequestError("Full Control can't be requested through the portal. Ask the Service Desk if you believe you need administrative rights.");
  if (!(REQUESTABLE_LEVELS as readonly string[]).includes(level)) throw new AccessRequestError("Choose Read or Modify access.");
  const justification = input.justification?.trim() ?? "";
  if (justification.length < 10) throw new AccessRequestError("Give a business justification (at least 10 characters).");
  if (justification.length > 1000) throw new AccessRequestError("Keep the justification under 1000 characters.");
  const comments = input.comments?.trim() || null;
  const durationDays = input.durationDays == null || input.durationDays === 0 ? null : Math.floor(Number(input.durationDays));
  if (durationDays != null && (!Number.isFinite(durationDays) || durationDays < 1 || durationDays > 365)) throw new AccessRequestError("Temporary access must be between 1 and 365 days.");
  const share = input.shareId ? await prisma.fileShare.findUnique({ where: { id: input.shareId } }) : null;
  if (!share || !share.enabled) throw new AccessRequestError("Choose a shared drive from the list.");
  const current = await effectiveShareAccess(employee.id, share.id);
  if (ACCESS_RANK[current.level] >= ACCESS_RANK[level as AccessLevel]) throw new AccessRequestError(`You already have ${ACCESS_LABEL[current.level]} access to ${share.name}.`);
  if (await prisma.accessRequest.findFirst({ where: { employeeId: employee.id, shareId: share.id, status: { in: OPEN_REQUEST } } })) throw new AccessRequestError(`You already have an open request for ${share.name}.`);

  const approver = await designatedApprover(share.ownerEmployeeId, employee.id, prisma);
  const status = approver ? "PENDING_APPROVAL" : "PENDING_ADMIN_REVIEW";
  const session = await prisma.simulationSession.findFirst({ where: { status: { in: ["ACTIVE", "PAUSED"] } }, select: { id: true } });
  const now = new Date();
  const ticket = await prisma.$transaction(async (tx) => {
    const number = await nextTicketNumber("REQ", tx);
    const t = await tx.ticket.create({
      data: {
        number,
        type: "REQ",
        shortDescription: `Shared drive access: ${ACCESS_LABEL[level as AccessLevel]} on ${share.name}`,
        description: `${employee.displayName} (${employee.username}) requests ${ACCESS_LABEL[level as AccessLevel]} access to ${share.uncPath}${durationDays ? ` for ${durationDays} day(s)` : ""}.\n\nBusiness justification: ${justification}${comments ? `\n\nComments: ${comments}` : ""}`,
        category: "File Shares",
        subcategory: "Access Request",
        priority: "P4",
        impact: "Individual",
        urgency: "Low",
        status: "PENDING_APPROVAL",
        requestingEmployeeId: employee.id,
        location: employee.officeLocation,
        slaDeadline: new Date(now.getTime() + 72 * 3600_000),
        source: "PORTAL",
        sessionId: session?.id ?? null,
        scenarioId: "share_access_request",
        scenarioDataJson: JSON.stringify({ employeeId: employee.id, shareId: share.id }),
      },
    });
    const req = await tx.accessRequest.create({ data: { ticketId: t.id, employeeId: employee.id, shareId: share.id, level, justification, comments, status, approverEmployeeId: approver?.id ?? null, durationDays } });
    await tx.ticket.update({ where: { id: t.id }, data: { resolutionCheck: `access_request_fulfilled:${req.id}` } });
    await activity(tx, t.id, employee.displayName, "CREATED", `Ticket ${number} submitted through the employee portal`, now);
    await activity(tx, t.id, employee.displayName, "ACCESS_REQUEST_SUBMITTED", `${ACCESS_LABEL[level as AccessLevel]} on ${share.uncPath}`, now);
    await activity(tx, t.id, "Service Desk", approver ? "AWAITING_APPROVAL" : "AWAITING_ADMIN_REVIEW", approver ? `Waiting for ${approver.displayName} (share owner) to approve` : "No share owner can approve this request; waiting for administrative review", now);
    await tx.auditEvent.create({ data: { actorId: actor.id, actorName: actor.displayName, action: "ACCESS_REQUEST_SUBMIT", targetType: "AccessRequest", targetId: req.id, relatedId: employee.id, details: `${number}: ${employee.username} requests ${level} on ${share.uncPath}; ${approver ? `approver ${approver.username}` : "administrative review"}` } });
    return t;
  });
  return getAccessRequestByTicket(ticket.id);
}

export async function getAccessRequestByTicket(ticketId: string) {
  return prisma.accessRequest.findUnique({ where: { ticketId }, include: { share: { select: { id: true, name: true, uncPath: true } }, employee: { select: { id: true, displayName: true, username: true } }, approver: { select: { id: true, displayName: true, username: true } }, ticket: { select: { id: true, number: true, status: true } } } });
}

export type DecisionMode = "OWNER" | "ADMIN_REVIEW" | "OVERRIDE";

/** Whether this login may decide the request, and in what capacity. */
export async function decisionRights(operator: Operator, req: Pick<AccessRequest, "employeeId" | "approverEmployeeId" | "status">): Promise<{ ok: true; mode: DecisionMode } | { ok: false; reason: string }> {
  if (!["PENDING_APPROVAL", "PENDING_ADMIN_REVIEW"].includes(req.status)) return { ok: false, reason: `This request has already been ${req.status.replaceAll("_", " ").toLowerCase()}.` };
  const me = await employeeIdForOperator(operator);
  if (me && me === req.employeeId) return { ok: false, reason: "You can't approve or deny your own access request." };
  if (req.status === "PENDING_APPROVAL" && me && me === req.approverEmployeeId) return { ok: true, mode: "OWNER" };
  if (operator.role === "ADMIN") return { ok: true, mode: req.status === "PENDING_ADMIN_REVIEW" ? "ADMIN_REVIEW" : "OVERRIDE" };
  return { ok: false, reason: req.status === "PENDING_ADMIN_REVIEW" ? "This request is waiting for administrative review." : "Only the share owner can approve this request." };
}

/** Requests waiting for this login's decision (the share owner, or admin review for admins). */
export async function pendingApprovalsFor(operator: Operator) {
  const me = await employeeIdForOperator(operator);
  const or: Prisma.AccessRequestWhereInput[] = [];
  if (me) or.push({ status: "PENDING_APPROVAL", approverEmployeeId: me });
  if (operator.role === "ADMIN") or.push({ status: "PENDING_ADMIN_REVIEW" });
  if (!or.length) return [];
  const rows = await prisma.accessRequest.findMany({ where: { OR: or, employeeId: me ? { not: me } : undefined }, orderBy: { createdAt: "asc" }, include: { share: { select: { name: true, uncPath: true } }, employee: { select: { displayName: true, username: true, jobTitle: true } }, ticket: { select: { number: true } } } });
  return rows.map((r) => ({ id: r.id, ticket: r.ticket.number, share: r.share.name, uncPath: r.share.uncPath, level: r.level, levelLabel: ACCESS_LABEL[r.level as AccessLevel], requester: r.employee.displayName, requesterTitle: r.employee.jobTitle, justification: r.justification, comments: r.comments, durationDays: r.durationDays, status: r.status, createdAt: r.createdAt.toISOString() }));
}

/**
 * Approve or deny. The decision is a conditional update on the pending status, so two
 * approvers can't both decide. Override/admin review needs a reason.
 */
export async function decideAccessRequest(requestId: string, decision: "APPROVE" | "DENY", note: string | null | undefined, actor: Operator) {
  const req = await prisma.accessRequest.findUnique({ where: { id: requestId }, include: { share: true, employee: true, ticket: true } });
  if (!req) throw new AccessRequestError("Access request not found.", 404);
  const rights = await decisionRights(actor, req);
  if (!rights.ok) {
    await logAudit({ actor, action: "ACCESS_REQUEST_DECISION_REFUSED", targetType: "AccessRequest", targetId: req.id, relatedId: req.employeeId, success: false, details: `${req.ticket.number}: ${rights.reason}` });
    throw new AccessRequestError(rights.reason, 403);
  }
  const reason = note?.trim() ?? "";
  if (rights.mode !== "OWNER" && reason.length < 5) throw new AccessRequestError(rights.mode === "OVERRIDE" ? "An administrator override needs a reason (at least 5 characters)." : "Administrative review needs a reason (at least 5 characters).");
  if (decision === "DENY" && reason.length < 5) throw new AccessRequestError("Give the requester a reason for the denial (at least 5 characters).");
  const group = decision === "APPROVE" ? await approvedGroupFor(req.shareId, req.level as AccessLevel) : null;
  if (decision === "APPROVE" && !group) throw new AccessRequestError(`${req.share.name} has no approved ${ACCESS_LABEL[req.level as AccessLevel]} group (FS-${req.share.key ?? req.share.name}-…) to fulfil this with. Fix the share's permissions first.`, 409);
  const now = new Date();
  const label = rights.mode === "OWNER" ? "share owner" : rights.mode === "ADMIN_REVIEW" ? "administrative review" : "administrator override";
  const ok = await prisma.$transaction(async (tx) => {
    const { count } = await tx.accessRequest.updateMany({
      where: { id: req.id, status: req.status },
      data: { status: decision === "APPROVE" ? "APPROVED" : "DENIED", decidedById: actor.id, decidedByName: actor.displayName, decidedAt: now, decisionNote: reason || null, override: rights.mode === "OVERRIDE", groupId: group?.id ?? null, groupName: group?.name ?? null },
    });
    if (!count) return false;
    if (decision === "APPROVE") {
      await tx.ticket.updateMany({ where: { id: req.ticketId, status: "PENDING_APPROVAL" }, data: { status: "NEW" } });
      await activity(tx, req.ticketId, actor.displayName, "ACCESS_REQUEST_APPROVED", `Approved by ${actor.displayName} (${label})${reason ? `: ${reason}` : ""}`, now);
    } else {
      await tx.ticket.update({
        where: { id: req.ticketId },
        data: {
          status: "CLOSED",
          closedAt: now,
          resolvedAt: now,
          resolutionCheck: null,
          resolutionNotes: `Request denied by ${actor.displayName} (${label}).\nReason: ${reason}\nNo access was granted.`,
          resolutionNotesBy: actor.displayName,
          resolvedByType: "TECHNICIAN",
          resolvedByName: actor.displayName,
          resolvedByOperatorId: actor.id,
        },
      });
      await activity(tx, req.ticketId, actor.displayName, "ACCESS_REQUEST_DENIED", `Denied by ${actor.displayName} (${label}): ${reason}`, now);
    }
    await tx.auditEvent.create({ data: { actorId: actor.id, actorName: actor.displayName, action: decision === "APPROVE" ? (rights.mode === "OVERRIDE" ? "ACCESS_REQUEST_OVERRIDE_APPROVE" : "ACCESS_REQUEST_APPROVE") : rights.mode === "OVERRIDE" ? "ACCESS_REQUEST_OVERRIDE_DENY" : "ACCESS_REQUEST_DENY", targetType: "AccessRequest", targetId: req.id, relatedId: req.employeeId, details: `${req.ticket.number}: ${decision === "APPROVE" ? "approved" : "denied"} ${req.level} on ${req.share.uncPath} for ${req.employee.username} (${label})${reason ? ` — ${reason}` : ""}` } });
    return true;
  });
  if (!ok) throw new AccessRequestError("Someone else decided this request first. Refresh to see the decision.", 409);
  if (decision === "APPROVE") {
    // Automated Support fulfils it if enabled; otherwise it waits in the queue for a technician.
    const { queueAutomation } = await import("@/server/services/automationService");
    await queueAutomation(req.ticketId);
  }
  return getAccessRequestByTicket(req.ticketId);
}

/** Effective access and reachability as the requester, from their computer. Read-only. */
export async function verifyAccessRequest(requestId: string, db: Db = prisma) {
  const req = await db.accessRequest.findUniqueOrThrow({ where: { id: requestId }, include: { share: true } });
  const a = await effectiveShareAccess(req.employeeId, req.shareId, db);
  const device = await primaryDeviceFor(req.employeeId, db);
  const reach = await probePath(req.share.uncPath, req.employeeId, device?.id ?? null, db);
  const exact = a.level === req.level;
  return {
    ok: exact && reach.ok,
    accessOk: exact,
    level: a.level,
    text: `Effective access is ${ACCESS_LABEL[a.level]} (share ${ACCESS_LABEL[a.shareLevel]}, NTFS ${ACCESS_LABEL[a.ntfsLevel]}${a.grantedVia.length ? `, via ${a.grantedVia.join(", ")}` : ""}); ${req.share.uncPath} ${reach.ok ? "opens" : `does not open (${reach.error}${reach.detail ? ` — ${reach.detail}` : ""})`} from ${device?.hostname ?? "the data center (no primary computer)"}.`,
  };
}

/**
 * Adds the requester to the approved group (technician button or Automated Support).
 * Refuses unless the request is approved. Verification decides FULFILLED; a failure is
 * recorded and the ticket stays open.
 */
export async function fulfillAccessRequest(requestId: string, actor: Operator) {
  const req = await prisma.accessRequest.findUnique({ where: { id: requestId }, include: { share: true, employee: true, ticket: true } });
  if (!req) throw new AccessRequestError("Access request not found.", 404);
  if (req.status !== "APPROVED" && req.status !== "FULFILLED") throw new AccessRequestError(`Access can't be granted: the request is ${req.status.replaceAll("_", " ").toLowerCase()}. It must be approved first.`, 409);
  const group = req.groupId ? await prisma.securityGroup.findUnique({ where: { id: req.groupId } }) : await approvedGroupFor(req.shareId, req.level as AccessLevel);
  if (!group) throw new AccessRequestError("The approved access group no longer exists.", 409);
  const already = await prisma.groupMembership.findUnique({ where: { employeeId_groupId: { employeeId: req.employeeId, groupId: group.id } } });
  await activity(prisma, req.ticketId, actor.displayName, "ACCESS_REQUEST_FULFILLING", `Updating Active Directory group membership (${group.name})`);
  if (!already) await addGroupMember(group.id, req.employeeId, actor);
  const v = await verifyAccessRequest(req.id);
  const now = new Date();
  await prisma.accessRequest.update({ where: { id: req.id }, data: { groupId: group.id, groupName: group.name, verification: v.text, ...(v.ok ? { status: "FULFILLED", fulfilledAt: now, fulfilledByName: actor.displayName, accessExpiresAt: req.durationDays ? new Date(now.getTime() + req.durationDays * 86_400_000) : null } : {}) } });
  await activity(prisma, req.ticketId, actor.displayName, v.ok ? "ACCESS_REQUEST_VERIFIED" : "ACCESS_REQUEST_VERIFY_FAILED", v.text);
  await logAudit({ actor, action: v.ok ? "ACCESS_REQUEST_FULFILL" : "ACCESS_REQUEST_FULFILL_FAILED", targetType: "AccessRequest", targetId: req.id, relatedId: req.employeeId, success: v.ok, details: `${req.ticket.number}: ${already ? "already in" : "added to"} ${group.name}. ${v.text}` });
  return { group: group.name, added: !already, verification: v };
}

/** Facts for the resolution notes. The "AD group" and "Verification detail" lines are for IT only. */
export async function accessRequestNotes(ticketId: string, resolverName: string, db: Db = prisma) {
  const req = await db.accessRequest.findUnique({ where: { ticketId }, include: { share: true, employee: true } });
  if (!req) return null;
  const v = await verifyAccessRequest(req.id, db);
  return [
    `Request: ${ACCESS_LABEL[req.level as AccessLevel]} access to ${req.share.uncPath} for ${req.employee.displayName} (${req.employee.username})${req.durationDays ? `, temporary for ${req.durationDays} day(s)` : ""}.`,
    `Approval: ${req.decidedByName ?? "not recorded"}${req.override ? " (administrator override)" : ""}${req.decidedAt ? ` at ${req.decidedAt.toISOString().slice(11, 19)} UTC` : ""}${req.decisionNote ? ` — "${req.decisionNote}"` : ""}.`,
    `Fulfillment: added to the share's ${ACCESS_LABEL[req.level as AccessLevel]} access group by ${req.fulfilledByName ?? resolverName}.`,
    `AD group: ${req.groupName ?? "(not recorded)"}`,
    `Verification: ${v.ok ? `${req.employee.displayName} now has ${ACCESS_LABEL[v.level]} access and the share opens.` : "verification did not pass."}`,
    `Verification detail: ${v.text}`,
    `Completed by: ${resolverName}.`,
  ].join("\n");
}

/** The notes as the requester sees them (no group names or technical detail). */
export const employeeSafeNotes = (notes: string | null) => (notes ? notes.split("\n").filter((l) => !/^(AD group|Verification detail):/.test(l)).join("\n") : notes);

/** Temporary access whose time is up: the membership is removed (heartbeat). */
export async function expireTemporaryAccess(now = new Date()) {
  const due = await prisma.accessRequest.findMany({ where: { status: "FULFILLED", accessExpiresAt: { lte: now } }, include: { share: true, employee: true } });
  if (!due.length) return 0;
  const { ensureSystemOperator } = await import("@/server/services/systemOperator");
  const system = await ensureSystemOperator();
  for (const r of due) {
    const { count } = await prisma.accessRequest.updateMany({ where: { id: r.id, status: "FULFILLED" }, data: { status: "EXPIRED" } });
    if (!count || !r.groupId) continue;
    const m = await prisma.groupMembership.findUnique({ where: { employeeId_groupId: { employeeId: r.employeeId, groupId: r.groupId } } });
    if (m) await prisma.groupMembership.delete({ where: { id: m.id } });
    await logAudit({ actor: system, action: "ACCESS_REQUEST_EXPIRED", targetType: "AccessRequest", targetId: r.id, relatedId: r.employeeId, details: `Temporary ${r.level} access to ${r.share.uncPath} for ${r.employee.username} expired; removed from ${r.groupName}` });
  }
  return due.length;
}

/** Service Desk side panel. */
export async function accessRequestForStaff(ticketId: string, operator: Operator) {
  const req = await getAccessRequestByTicket(ticketId);
  if (!req) return null;
  const rights = await decisionRights(operator, req);
  const current = await effectiveShareAccess(req.employeeId, req.shareId);
  return {
    ...req,
    levelLabel: ACCESS_LABEL[req.level as AccessLevel],
    currentAccess: ACCESS_LABEL[current.level],
    canDecide: rights.ok,
    decideMode: rights.ok ? rights.mode : null,
    decideBlockedReason: rights.ok ? null : rights.reason,
    canFulfill: ["APPROVED"].includes(req.status) && operator.role !== "EMPLOYEE",
  };
}
