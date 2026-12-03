import { prisma } from "@/lib/prisma";
import { excludedRequesterIds } from "@/server/services/requesterPolicy";
import { logAudit } from "@/lib/audit";
import { resolveWorkloadConfig, type Difficulty } from "@/lib/workload";
import { addActivity, addComment, changeStatus } from "@/server/services/ticketService";
import { restartDevice } from "@/server/services/deviceService";
import { ensureSystemOperator } from "@/server/services/systemOperator";
import { generateEmployeeReply } from "@/server/services/employeeChat/generator";
import { personaFor } from "@/server/services/employeeChat/persona";
import type { Operator, TicketStatus } from "@prisma/client";

/**
 * Two-way ticket conversations with simulated requesters.
 *
 * A technician's public message schedules an EmployeeReply row (server-side, with a
 * persisted due time) instead of answering inline, so replies survive app switches,
 * refreshes and server restarts. processEmployeeReplies() — run by the scheduler
 * heartbeat — claims due rows with a conditional update and posts the reply. The row's
 * unique pendingKey means a ticket can never have two pending replies of the same kind,
 * and a technician who sends several messages before the reply gets one answer to all of
 * them. Replies only report state; the lifecycle sweep and resolution validator still
 * decide Resolved/Closed — "it works, thanks" never resolves a ticket by itself.
 */

const OPEN_STATUSES: TicketStatus[] = ["NEW", "ASSIGNED", "IN_PROGRESS", "REOPENED"];

export class ConversationError extends Error {}

/** Why this ticket's requester won't answer automatically (null = they will). */
async function noReplyReason(ticketId: string): Promise<string | null> {
  const t = await prisma.ticket.findUniqueOrThrow({ where: { id: ticketId }, include: { session: true, requestingEmployee: { include: { portalAccount: true } } } });
  if (t.archived) return "the ticket is archived";
  if (t.status === "CLOSED") return "the ticket is closed";
  if (t.session?.status === "ENDED") return "the simulation session has ended";
  // A requester with a self-service portal login is played by a real person.
  if (t.requestingEmployee.portalAccount) return "the requester answers through the self-service portal";
  // The technician never holds a conversation with themselves.
  if ((await excludedRequesterIds(t.sessionId)).has(t.requestingEmployeeId)) return "the requester is the technician working this session";
  return null;
}

async function delaySecondsFor(ticketId: string, rand: () => number): Promise<number> {
  const t = await prisma.ticket.findUniqueOrThrow({ where: { id: ticketId }, include: { session: true, requestingEmployee: { include: { department: true } } } });
  const state = await prisma.ticketGeneratorState.findFirst();
  const difficulty = (t.session?.difficulty ?? t.difficulty ?? "MEDIUM") as Difficulty;
  const [min, max] = resolveWorkloadConfig(state?.workloadConfigJson)[difficulty]?.replyDelaySec ?? [5, 20];
  const persona = personaFor(t.requestingEmployee);
  const raw = (min + rand() * (max - min)) * persona.speedFactor;
  return Math.min(max, Math.max(min, raw));
}

async function schedule(ticketId: string, kind: "ANSWER" | "FOLLOW_UP", dueAt: Date, contextJson?: string) {
  // The unique pendingKey makes this idempotent: an existing pending reply simply stays.
  const pendingKey = `${ticketId}:${kind}`;
  const existing = await prisma.employeeReply.findUnique({ where: { pendingKey } });
  if (existing) return existing;
  try {
    return await prisma.employeeReply.create({ data: { ticketId, kind, pendingKey, dueAt, contextJson } });
  } catch {
    return prisma.employeeReply.findUniqueOrThrow({ where: { pendingKey } });
  }
}

/**
 * The technician writes to the requester (customer-visible). Schedules the requester's
 * reply; with awaitReply, an actionable ticket moves to Pending User while waiting.
 */
export async function sendMessageToRequester(ticketId: string, body: string, actor: Operator, opts: { awaitReply?: boolean; now?: Date; rand?: () => number } = {}) {
  const text = body.trim();
  if (!text) throw new ConversationError("Write a message first.");
  if (text.length > 4000) throw new ConversationError("Messages are limited to 4000 characters.");
  const ticket = await prisma.ticket.findUniqueOrThrow({ where: { id: ticketId } });
  if (ticket.archived) throw new ConversationError("Archived tickets are read-only.");
  const comment = await addComment(ticketId, { authorType: "TECHNICIAN", authorName: actor.displayName, body: text, visibility: "CUSTOMER" }, actor);
  const reason = await noReplyReason(ticketId);
  let reply = null;
  if (!reason) {
    const now = opts.now ?? new Date();
    const delay = await delaySecondsFor(ticketId, opts.rand ?? Math.random);
    reply = await schedule(ticketId, "ANSWER", new Date(now.getTime() + delay * 1000));
    if (opts.awaitReply && OPEN_STATUSES.includes(ticket.status)) {
      await changeStatus(ticketId, "PENDING_USER", actor);
      await addActivity(ticketId, actor.displayName, "AWAITING_REQUESTER", "Waiting for the requester's reply");
    }
  }
  return { comment, reply, noReplyReason: reason };
}

/** Pending replies for a ticket (drives the "typing" indicator). */
export async function pendingReplies(ticketId: string) {
  return prisma.employeeReply.findMany({ where: { ticketId, status: { in: ["PENDING", "SENDING"] } }, select: { id: true, kind: true, dueAt: true }, orderBy: { dueAt: "asc" } });
}

const g = globalThis as unknown as { __mrtaReplyChain?: Promise<unknown> };

/** Posts every due reply. Serialized; each row is claimed conditionally, so a reply is sent at most once. */
export function processEmployeeReplies(now: () => Date = () => new Date(), rand: () => number = Math.random): Promise<number> {
  const run = (g.__mrtaReplyChain ?? Promise.resolve()).catch(() => undefined).then(() => processDue(now(), rand));
  g.__mrtaReplyChain = run;
  return run;
}

async function processDue(now: Date, rand: () => number): Promise<number> {
  const due = await prisma.employeeReply.findMany({ where: { status: "PENDING", dueAt: { lte: now } }, orderBy: { dueAt: "asc" }, take: 25, include: { ticket: { include: { session: true } } } });
  let sent = 0;
  for (const r of due) {
    const reason = await noReplyReason(r.ticketId);
    if (reason) {
      await prisma.employeeReply.updateMany({ where: { id: r.id, status: "PENDING" }, data: { status: "CANCELLED", pendingKey: null, cancelReason: reason } });
      continue;
    }
    // A paused simulation holds replies until it resumes.
    if (r.ticket.session?.status === "PAUSED") continue;
    const claimed = await prisma.employeeReply.updateMany({ where: { id: r.id, status: "PENDING" }, data: { status: "SENDING" } });
    if (claimed.count === 0) continue;
    try {
      await deliver(r.id, r.ticketId, r.kind as "ANSWER" | "FOLLOW_UP", now, rand);
      sent++;
    } catch (err) {
      // Put it back so the next heartbeat retries rather than losing the reply.
      await prisma.employeeReply.updateMany({ where: { id: r.id, status: "SENDING" }, data: { status: "PENDING" } });
      console.error("[employeeConversation] reply failed:", err);
    }
  }
  return sent;
}

async function deliver(replyId: string, ticketId: string, kind: "ANSWER" | "FOLLOW_UP", now: Date, rand: () => number) {
  const { reply, situation } = await generateEmployeeReply(ticketId, kind);
  const system = await ensureSystemOperator();

  // Actions the employee performs go through the real services (a restart runs the
  // device's normal restart logic — it can't repair anything a restart wouldn't).
  for (const a of reply.actions) {
    if (a.type === "restart_device") {
      await restartDevice(a.deviceId, system);
      await logAudit({ actor: system, action: "EMPLOYEE_ACTION", targetType: "Device", targetId: a.deviceId, details: `${situation.employee.displayName} restarted ${situation.device?.hostname} at the technician's request (${situation.ticketNumber})` });
    }
  }

  await prisma.$transaction(async (tx) => {
    const ticket = await tx.ticket.findUniqueOrThrow({ where: { id: ticketId } });
    const comment = await tx.ticketComment.create({ data: { ticketId, authorType: "EMPLOYEE", authorName: situation.employee.displayName, body: reply.text, visibility: "CUSTOMER" } });
    await tx.ticketActivity.create({ data: { ticketId, actor: situation.employee.displayName, action: "EMPLOYEE_REPLIED", details: `${situation.employee.displayName} replied` } });
    // Waiting on the user → back to the technician. Resolved/Closed are never touched.
    if (ticket.status === "PENDING_USER") {
      const next: TicketStatus = ticket.assignedTechnicianId ? "IN_PROGRESS" : "NEW";
      const moved = await tx.ticket.updateMany({ where: { id: ticketId, status: "PENDING_USER" }, data: { status: next } });
      if (moved.count) await tx.ticketActivity.create({ data: { ticketId, actor: situation.employee.displayName, action: "STATUS_CHANGED", details: `Pending User → ${next === "IN_PROGRESS" ? "In Progress" : "New"} (requester replied)` } });
    }
    await tx.employeeReply.update({ where: { id: replyId }, data: { status: "SENT", pendingKey: null, sentCommentId: comment.id } });
  });

  if (reply.followUp) {
    const delay = Math.min(120, Math.max(15, (await delaySecondsFor(ticketId, rand)) * 2));
    await schedule(ticketId, "FOLLOW_UP", new Date(now.getTime() + delay * 1000), JSON.stringify(reply.followUp));
  }
}

/** Ending a session cancels its outstanding replies (processing would also refuse them). */
export async function cancelRepliesForSession(sessionId: string, reason = "the simulation session has ended") {
  const rows = await prisma.employeeReply.findMany({ where: { status: "PENDING", ticket: { sessionId } }, select: { id: true } });
  if (!rows.length) return 0;
  const res = await prisma.employeeReply.updateMany({ where: { id: { in: rows.map((r) => r.id) }, status: "PENDING" }, data: { status: "CANCELLED", pendingKey: null, cancelReason: reason } });
  return res.count;
}
