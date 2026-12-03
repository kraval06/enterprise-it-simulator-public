import { prisma } from "@/lib/prisma";
import { getScenario } from "@/server/scenarios/definitions";
import { getSessionResults } from "@/server/services/simulationService";
import { NON_ACTION_AUDITS, type SessionStats, type TicketOutcome } from "@/server/services/sessionStatsService";

/**
 * The End Session "detailed results" view: the frozen session statistics plus, for every
 * ticket in the session, its full recorded history (activity, work notes, resolution
 * attempts, hint reveals) and every administrative action the technician took while the
 * session ran. History is clipped at the session's end time so later edits to a ticket
 * can't change a finished session's record.
 */

export interface TimelineEvent {
  at: string;
  kind: "activity" | "note" | "attempt" | "hint";
  actor: string;
  title: string;
  detail: string | null;
  tone: "neutral" | "good" | "bad" | "info";
}

export interface TicketDetailResult extends TicketOutcome {
  category: string;
  requester: string;
  device: string | null;
  slaDeadline: string;
  closedAt: string | null;
  archived: boolean;
  resolutionCheck: string | null;
  automaticResolutions: number;
  timeline: TimelineEvent[];
}

export interface AdminActionResult {
  id: string;
  at: string;
  actor: string;
  action: string;
  targetType: string;
  details: string | null;
  success: boolean;
}

export interface SessionDetails {
  stats: SessionStats;
  tickets: TicketDetailResult[];
  adminActions: AdminActionResult[];
  actionCounts: { action: string; count: number; failed: number }[];
  slaByPriority: { priority: string; met: number; breached: number; pending: number }[];
}

const TONE: Record<string, TimelineEvent["tone"]> = {
  AUTO_RESOLVED: "good",
  AUTO_CLOSED: "good",
  RESOLUTION_VERIFIED: "good",
  AUTO_REOPENED: "bad",
  HINT_REVEALED: "info",
};

export async function getSessionDetails(sessionId: string): Promise<SessionDetails> {
  const stats = await getSessionResults(sessionId);
  const session = await prisma.simulationSession.findUniqueOrThrow({ where: { id: sessionId } });
  const end = session.endedAt ?? new Date();
  const until = { lte: end };

  const tickets = await prisma.ticket.findMany({
    where: { sessionId },
    orderBy: { createdAt: "asc" },
    include: {
      requestingEmployee: { select: { displayName: true } },
      affectedDevice: { select: { hostname: true } },
      activity: { where: { timestamp: until }, orderBy: { timestamp: "asc" } },
      comments: { where: { createdAt: until }, orderBy: { createdAt: "asc" } },
      resolutionAttempts: { where: { createdAt: until }, orderBy: { createdAt: "asc" } },
      hintReveals: { where: { revealedAt: until }, orderBy: { revealedAt: "asc" } },
    },
  });
  const outcomeById = new Map(stats.tickets.map((t) => [t.id, t]));

  const details: TicketDetailResult[] = tickets.map((t) => {
    const outcome: TicketOutcome = outcomeById.get(t.id) ?? {
      id: t.id,
      number: t.number,
      shortDescription: t.shortDescription,
      scenario: getScenario(t.scenarioId)?.title ?? t.category,
      tier: t.difficulty,
      priority: t.priority,
      status: t.status,
      createdAt: t.createdAt.toISOString(),
      resolvedAt: null,
      resolutionMs: null,
      firstResponseMs: null,
      hintLevels: t.hintReveals.map((h) => h.level),
      failedAttempts: t.resolutionAttempts.filter((a) => !a.success && !a.automatic).length,
      reopenCount: t.reopenCount,
      sla: "pending",
    };
    const timeline: TimelineEvent[] = [
      // Hint reveals and resolution attempts have their own richer rows below.
      ...t.activity
        .filter((a) => a.action !== "HINT_REVEALED" && a.action !== "RESOLUTION_VERIFIED")
        .map((a) => ({ at: a.timestamp.toISOString(), kind: "activity" as const, actor: a.actor, title: a.action.replaceAll("_", " ").toLowerCase(), detail: a.details, tone: TONE[a.action] ?? "neutral" })),
      ...t.comments.map((c) => ({
        at: c.createdAt.toISOString(),
        kind: "note" as const,
        actor: c.authorName,
        title: c.authorType === "EMPLOYEE" ? "employee message" : c.authorType === "SYSTEM" ? "system work note" : "work note",
        detail: c.body,
        tone: "neutral" as const,
      })),
      ...t.resolutionAttempts.map((r) => ({
        at: r.createdAt.toISOString(),
        kind: "attempt" as const,
        actor: r.actorName,
        title: `${r.automatic ? "automatic" : "manual"} resolution ${r.success ? "verified" : "rejected"}`,
        detail: r.reason,
        tone: r.success ? ("good" as const) : ("bad" as const),
      })),
      ...t.hintReveals.map((h) => ({ at: h.revealedAt.toISOString(), kind: "hint" as const, actor: h.operatorName, title: `hint level ${h.level} revealed`, detail: null, tone: "info" as const })),
    ].sort((a, b) => a.at.localeCompare(b.at));

    return {
      ...outcome,
      category: t.category,
      requester: t.requestingEmployee.displayName,
      device: t.affectedDevice?.hostname ?? null,
      slaDeadline: t.slaDeadline.toISOString(),
      closedAt: t.closedAt && t.closedAt <= end ? t.closedAt.toISOString() : null,
      archived: t.archived,
      resolutionCheck: t.resolutionCheck,
      automaticResolutions: t.resolutionAttempts.filter((a) => a.automatic && a.success).length,
      timeline,
    };
  });

  const system = await prisma.operator.findMany({ where: { isSystem: true }, select: { id: true } });
  const audits = await prisma.auditEvent.findMany({
    where: { timestamp: { gte: session.startedAt, lte: end }, actorId: { notIn: system.map((s) => s.id) } },
    orderBy: { timestamp: "asc" },
  });
  const adminActions = audits
    .filter((a) => !NON_ACTION_AUDITS.has(a.action))
    .map((a) => ({ id: a.id, at: a.timestamp.toISOString(), actor: a.actorName, action: a.action, targetType: a.targetType, details: a.details, success: a.success }));
  const counts = new Map<string, { count: number; failed: number }>();
  for (const a of adminActions) {
    const c = counts.get(a.action) ?? { count: 0, failed: 0 };
    c.count++;
    if (!a.success) c.failed++;
    counts.set(a.action, c);
  }
  const actionCounts = [...counts.entries()].map(([action, c]) => ({ action, ...c })).sort((a, b) => b.count - a.count);

  const slaByPriority = ["P1", "P2", "P3", "P4"].map((priority) => {
    const rows = stats.tickets.filter((t) => t.priority === priority);
    return { priority, met: rows.filter((t) => t.sla === "met").length, breached: rows.filter((t) => t.sla === "breached").length, pending: rows.filter((t) => t.sla === "pending").length };
  });

  return { stats, tickets: details, adminActions, actionCounts, slaByPriority };
}
