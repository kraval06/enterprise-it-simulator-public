import { prisma } from "@/lib/prisma";
import { validateResolution } from "@/server/services/resolutionValidator";
import { ensureSystemOperator } from "@/server/services/systemOperator";
import { automaticResolutionNote, CLEARED_RESOLUTION, correctiveActionsFor, SYSTEM_RESOLVER, workStartedAt } from "@/server/services/ticketResolutionService";
import type { Operator, TicketStatus } from "@prisma/client";

/**
 * Automatic ticket transitions, driven entirely by each ticket's resolution check over
 * live state:
 *
 *   open-ish  ──check passes──▶  RESOLVED (autoCloseAt = now + 60s, work note lists the
 *                                satisfied conditions)
 *   RESOLVED  ──check fails───▶  REOPENED (closure cancelled, reason recorded)
 *   RESOLVED  ──autoCloseAt passed AND check still passes──▶  CLOSED
 *
 * When it runs: after every mutating API request (src/lib/api.ts — so a fix made in
 * ADUC, Intune, PowerShell, etc. resolves its ticket before the response returns), and
 * on the scheduler heartbeat every few seconds (closure timers, restarts). Timers are
 * persisted timestamps, so they survive refreshes and server restarts.
 *
 * Safety: sweeps are serialized by a process-wide promise chain, and every transition
 * is a conditional update on the status it was decided from (`updateMany where status
 * = <seen>`), so a transition happens — and writes its activity/work note/audit
 * entries — exactly once even if two sweeps race.
 *
 * Tickets that belong to an ENDED session are frozen (their session's results are
 * final); archived tickets are ignored.
 */

export const AUTO_CLOSE_DELAY_MS = 60_000;
export const AUTO_ACTOR = "Resolution Monitor";
const OPEN_STATUSES: TicketStatus[] = ["NEW", "ASSIGNED", "IN_PROGRESS", "REOPENED", "PENDING_USER", "PENDING_VENDOR", "PENDING_APPROVAL"];

export interface SweepResult {
  resolved: string[];
  reopened: string[];
  closed: string[];
}

const globalForLifecycle = globalThis as unknown as { __mrtaLifecycleChain?: Promise<unknown> };

/** Runs one sweep, queued behind any sweep already in progress. */
export function runLifecycleSweep(now: () => Date = () => new Date()): Promise<SweepResult> {
  const previous = globalForLifecycle.__mrtaLifecycleChain ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(() => sweep(now()));
  globalForLifecycle.__mrtaLifecycleChain = next.catch(() => undefined);
  return next;
}

async function sweep(now: Date): Promise<SweepResult> {
  const result: SweepResult = { resolved: [], reopened: [], closed: [] };
  // Outages and part deliveries move first, so tickets are judged on the latest state.
  const [{ syncInfrastructure }, { syncMajorIncidents }, { receiveDueParts }] = await Promise.all([import("@/server/services/infrastructureService"), import("@/server/services/majorIncidentService"), import("@/server/services/hardwareService")]);
  await syncInfrastructure(now);
  await syncMajorIncidents(now);
  await receiveDueParts(now);
  const tickets = await prisma.ticket.findMany({
    where: {
      archived: false,
      status: { in: [...OPEN_STATUSES, "RESOLVED"] },
      OR: [{ sessionId: null }, { session: { status: { not: "ENDED" } } }],
    },
    select: { id: true, number: true, status: true, resolutionCheck: true, autoCloseAt: true, sessionId: true, createdAt: true, scenarioId: true, scenarioDataJson: true, affectedDeviceId: true, affectedAssetId: true, autoResolveSuspended: true, resolutionNotes: true, automationRun: { select: { status: true } } },
    orderBy: { createdAt: "asc" },
  });
  if (!tickets.length) return result;
  const system = await ensureSystemOperator();

  for (const t of tickets) {
    if (t.status === "RESOLVED") {
      if (t.resolutionCheck) {
        const check = await validateResolution(t.resolutionCheck);
        if (!check.ok) {
          if (await autoReopen(t, check.reason, system, now)) result.reopened.push(t.number);
          continue;
        }
      }
      if (!t.autoCloseAt) {
        // Resolved before automatic closure existed — start its countdown now.
        await prisma.ticket.updateMany({ where: { id: t.id, status: "RESOLVED", autoCloseAt: null }, data: { autoCloseAt: new Date(now.getTime() + AUTO_CLOSE_DELAY_MS) } });
      } else if (t.autoCloseAt <= now) {
        if (await autoClose(t, system, now)) result.closed.push(t.number);
      }
    } else if (t.automationRun && ACTIVE_RUN.has(t.automationRun.status)) {
      // Automated Support is working this ticket: its verification step resolves it
      // through autoResolve below (resolveAfterAutomation), with notes from its own run.
      continue;
    } else if (t.resolutionCheck && !t.autoResolveSuspended) {
      // (Suspended: the requester reopened it saying the problem persists although the
      // validator passes — a technician investigates and documents the resolution.)
      const check = await validateResolution(t.resolutionCheck);
      if (check.ok && (await autoResolve(t, check.conditions.map((c) => c.reason), system, now))) result.resolved.push(t.number);
    }
  }
  return result;
}

type SweepTicket = {
  id: string; number: string; status: TicketStatus; sessionId: string | null; resolutionCheck: string | null; createdAt: Date;
  scenarioId: string | null; scenarioDataJson: string | null; affectedDeviceId: string | null; affectedAssetId: string | null; resolutionNotes: string | null;
};

/** Only a run that has started holds off the sweep. A queued run whose fault someone
 * fixes first is resolved normally; the run then cancels itself at its first step. */
const ACTIVE_RUN = new Set(["RUNNING"]);

export interface ResolutionOverride {
  notes: string;
  resolvedByType: "AUTOMATION";
  resolvedByName: string;
  notesBy: string;
}

/**
 * Automated Support's verification passed: resolve through the same transition the sweep
 * uses (conditional update, activity, attempt, audit, 60-second closure), with the run's
 * own factual notes and AUTOMATION attribution. Re-validates first; never resolves on a
 * failing check.
 */
export async function resolveAfterAutomation(ticketId: string, notes: string, now: Date = new Date()) {
  const t = await prisma.ticket.findUnique({ where: { id: ticketId }, select: { id: true, number: true, status: true, resolutionCheck: true, sessionId: true, createdAt: true, scenarioId: true, scenarioDataJson: true, affectedDeviceId: true, affectedAssetId: true, resolutionNotes: true } });
  if (!t || !OPEN_STATUSES.includes(t.status) || !t.resolutionCheck) return false;
  const check = await validateResolution(t.resolutionCheck);
  if (!check.ok) return false;
  const { AUTOMATION_NAME } = await import("@/lib/automationIdentity");
  return autoResolve(t, check.conditions.map((c) => c.reason), await ensureSystemOperator(), now, { notes, resolvedByType: "AUTOMATION", resolvedByName: AUTOMATION_NAME, notesBy: AUTOMATION_NAME });
}

async function autoResolve(t: SweepTicket, satisfied: string[], system: Operator, now: Date, override?: ResolutionOverride) {
  return prisma.$transaction(async (tx) => {
    // Notes from what actually happened: the validated state and the audited actions on
    // this ticket's resources since work on it (re)started. Nobody is invented.
    const actions = await correctiveActionsFor(t, await workStartedAt(t.id, t.createdAt, tx), now, tx);
    const fixer = actions[0] ?? null;
    // A shared drive access request records who approved, which group changed and how
    // it was verified (and the request is marked fulfilled if a technician did it by hand).
    const { accessRequestNotes } = await import("@/server/services/accessRequestService");
    const req = await tx.accessRequest.findUnique({ where: { ticketId: t.id }, select: { id: true, status: true } });
    if (req?.status === "APPROVED") await tx.accessRequest.update({ where: { id: req.id }, data: { status: "FULFILLED", fulfilledAt: now, fulfilledByName: fixer?.actorName ?? override?.resolvedByName ?? AUTO_ACTOR } });
    const accessNotes = req ? await accessRequestNotes(t.id, override?.resolvedByName ?? fixer?.actorName ?? SYSTEM_RESOLVER, tx) : null;
    const notes = accessNotes ?? override?.notes ?? automaticResolutionNote({ scenarioId: t.scenarioId, satisfied, actions, at: now });
    const { count } = await tx.ticket.updateMany({
      where: { id: t.id, status: t.status },
      data: {
        status: "RESOLVED",
        resolvedAt: now,
        resolutionVerified: true,
        autoCloseAt: new Date(now.getTime() + AUTO_CLOSE_DELAY_MS),
        resolutionNotes: notes,
        resolutionNotesBy: override?.notesBy ?? AUTO_ACTOR,
        resolvedByType: override?.resolvedByType ?? "SYSTEM",
        resolvedByName: override?.resolvedByName ?? SYSTEM_RESOLVER,
        resolvedByOperatorId: null,
        correctiveActionByName: fixer?.actorName ?? null,
        correctiveActionById: fixer?.actorId ?? null,
      },
    });
    if (count === 0) return false;
    await tx.ticketActivity.create({ data: { ticketId: t.id, actor: AUTO_ACTOR, action: "AUTO_RESOLVED", details: `Resolution check passed — ${satisfied.join(" ")}`, timestamp: now } });
    await tx.ticketComment.create({
      data: {
        ticketId: t.id,
        authorType: "SYSTEM",
        authorName: AUTO_ACTOR,
        visibility: "INTERNAL",
        body: `Automatically resolved — the underlying issue is fixed:\n${satisfied.map((s) => `• ${s}`).join("\n")}\nThe ticket will close automatically in 60 seconds if the fix holds.`,
        createdAt: now,
      },
    });
    await tx.resolutionAttempt.create({ data: { ticketId: t.id, sessionId: t.sessionId, success: true, automatic: true, reason: satisfied.join(" "), actorName: AUTO_ACTOR, createdAt: now } });
    await tx.auditEvent.create({ data: { actorId: system.id, actorName: system.displayName, action: "TICKET_AUTO_RESOLVED", targetType: "Ticket", targetId: t.id, details: `${t.number}: ${t.status} -> RESOLVED` } });
    return true;
  });
}

async function autoReopen(t: SweepTicket, reason: string, system: Operator, now: Date) {
  return prisma.$transaction(async (tx) => {
    const { count } = await tx.ticket.updateMany({
      where: { id: t.id, status: "RESOLVED" },
      data: { status: "REOPENED", autoCloseAt: null, resolvedAt: null, resolutionVerified: false, reopenCount: { increment: 1 }, ...CLEARED_RESOLUTION },
    });
    if (count === 0) return false;
    if (t.resolutionNotes) await tx.ticketActivity.create({ data: { ticketId: t.id, actor: AUTO_ACTOR, action: "RESOLUTION_WITHDRAWN", details: `Previous resolution notes (no longer valid):\n${t.resolutionNotes}`, timestamp: now } });
    await tx.ticketActivity.create({ data: { ticketId: t.id, actor: AUTO_ACTOR, action: "AUTO_REOPENED", details: `Issue recurred before closure — ${reason}`, timestamp: now } });
    await tx.ticketComment.create({
      data: { ticketId: t.id, authorType: "SYSTEM", authorName: AUTO_ACTOR, visibility: "INTERNAL", body: `Automatically reopened — the issue came back before the ticket closed: ${reason} The pending automatic closure was cancelled.`, createdAt: now },
    });
    await tx.auditEvent.create({ data: { actorId: system.id, actorName: system.displayName, action: "TICKET_AUTO_REOPENED", targetType: "Ticket", targetId: t.id, details: `${t.number}: RESOLVED -> REOPENED (${reason})` } });
    return true;
  });
}

async function autoClose(t: SweepTicket, system: Operator, now: Date) {
  return prisma.$transaction(async (tx) => {
    // Never close unless the conditions still pass at the moment of closing.
    if (t.resolutionCheck && !(await validateResolution(t.resolutionCheck, tx)).ok) return false;
    const { count } = await tx.ticket.updateMany({
      where: { id: t.id, status: "RESOLVED", autoCloseAt: { lte: now } },
      data: { status: "CLOSED", closedAt: now, autoCloseAt: null },
    });
    if (count === 0) return false;
    await tx.ticketActivity.create({ data: { ticketId: t.id, actor: AUTO_ACTOR, action: "AUTO_CLOSED", details: "Closed automatically 60 seconds after resolution — the fix held.", timestamp: now } });
    await tx.auditEvent.create({ data: { actorId: system.id, actorName: system.displayName, action: "TICKET_AUTO_CLOSED", targetType: "Ticket", targetId: t.id, details: `${t.number}: RESOLVED -> CLOSED` } });
    return true;
  });
}

/** Recent automatic transitions, for the desktop's notification poller. */
export async function recentLifecycleEvents(since: Date) {
  return prisma.ticketActivity.findMany({
    where: { action: { in: ["AUTO_RESOLVED", "AUTO_REOPENED", "AUTO_CLOSED", "EMPLOYEE_REPLIED"] }, timestamp: { gt: since } },
    include: { ticket: { select: { id: true, number: true, shortDescription: true } } },
    orderBy: { timestamp: "asc" },
    take: 50,
  });
}
