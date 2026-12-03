import { prisma } from "@/lib/prisma";
import { bucketOffsets, formatTimelineOffset, TIMELINE_BUCKETS, timelineSpanMs, type TimelineBucket } from "@/lib/sessionTimeline";
import { getScenario } from "@/server/scenarios/definitions";
import { CORRECTED_FACTOR, MAX_MISTAKE_PENALTY, MISTAKE_POINTS } from "@/lib/adminRisk";
import type { Difficulty } from "@/lib/workload";

/**
 * Session performance statistics, computed only from recorded events — tickets and
 * their timestamps, ResolutionAttempt rows (manual and automatic), HintReveal rows,
 * ticket activity, and the audit log — never estimated. Frozen into
 * SimulationSession.summaryJson when the session ends; computed live before that.
 *
 * Scoring is fair to heavy workloads: throughput is measured against what one
 * technician can reasonably clear in the session's active time at that difficulty
 * (CAPACITY_PER_HOUR), not against everything Hard mode throws at them.
 */

const CAPACITY_PER_HOUR: Record<Difficulty, number> = { EASY: 6, MEDIUM: 8, HARD: 10 };
const TARGET_AVG_MINUTES: Record<Difficulty, number> = { EASY: 15, MEDIUM: 12, HARD: 10 };
/** Sessions shorter than this aren't scored — too little evidence for a fair grade. */
export const MIN_SCORED_MINUTES = 10;
const DIFFICULTY_BONUS: Record<Difficulty, number> = { EASY: 0, MEDIUM: 2, HARD: 5 };
const SYSTEM_ACTORS = new Set(["System Monitoring", "Resolution Monitor", "System"]);
export const NON_ACTION_AUDITS = new Set(["LOGIN", "LOGOUT", "LOGIN_FAILED", "SIMULATION_START", "SIMULATION_END", "SIMULATION_PAUSE", "SIMULATION_RESUME", "SIMULATION_RESTART", "HINT_REVEALED"]);

export interface TicketOutcome {
  id: string;
  number: string;
  shortDescription: string;
  scenario: string;
  tier: string | null;
  priority: string;
  status: string;
  createdAt: string;
  resolvedAt: string | null;
  resolutionMs: number | null;
  firstResponseMs: number | null;
  hintLevels: number[];
  failedAttempts: number;
  reopenCount: number;
  sla: "met" | "breached" | "pending";
}

export interface SessionOperations {
  incidents: { handled: number; restored: number; employeesAffected: number; avgRestorationMs: number | null; list: { number: string; title: string; status: string }[] };
  repairs: { completed: number; opened: number; accuracy: number | null; misdiagnosed: number; partsUsed: number };
  mistakes: { totalAdminActions: number; incorrectActions: number; highRisk: number; secondaryTickets: number; corrected: number; avgRecoveryMs: number | null; preventableDowntimeMs: number; unnecessaryGrants: number; firstAttemptFixes: number; scorePenalty: number; list: { kind: string; severity: string; risk: string; description: string; corrected: boolean }[] };
}

export interface SessionStats {
  /** Missing on sessions that ended before these were tracked. */
  operations?: SessionOperations;
  session: { id: string; code: string; difficulty: Difficulty; status: string; startedAt: string; endedAt: string | null; activeMs: number; startedByName: string };
  productivity: { received: number; resolved: number; closed: number; reopened: number; unresolved: number; resolutionRate: number | null };
  time: {
    avgResolutionMs: number | null;
    medianResolutionMs: number | null;
    fastest: { number: string; ms: number } | null;
    slowest: { number: string; ms: number } | null;
    avgFirstResponseMs: number | null;
  };
  troubleshooting: {
    hintsUsed: number;
    hintsByLevel: { 1: number; 2: number; 3: number };
    resolvedWithoutHints: number;
    failedAttempts: number;
    firstAttemptResolutions: number;
    adminActions: number;
  };
  quality: {
    correctResolutions: number;
    rejectedAdminActions: number;
    slaMet: number;
    slaBreached: number;
    slaCompliance: number | null;
    escalations: number;
    reopenRate: number | null;
  };
  performance: {
    score: number | null;
    grade: string | null;
    /** Why there's no score (too short, nothing resolved), when score is null. */
    unscoredReason: string | null;
    components: { name: string; weight: number; value: number | null; detail: string }[];
    resolvedPerHour: number | null;
    capacity: number;
    difficultyBonus: number;
  };
  byTier: { tier: string; received: number; resolved: number }[];
  timeline: TimelineBucket[];
  achievements: { id: string; title: string; description: string }[];
  previous: { id: string; code: string; difficulty: string; endedAt: string | null; score: number | null; grade: string | null; resolved: number }[];
  tickets: TicketOutcome[];
}

function median(values: number[]) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

const avg = (values: number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : null);

export function gradeFor(score: number) {
  return score >= 90 ? "A" : score >= 80 ? "B" : score >= 70 ? "C" : score >= 60 ? "D" : "F";
}

export async function computeSessionStats(sessionId: string, now: Date = new Date()): Promise<SessionStats> {
  const session = await prisma.simulationSession.findUniqueOrThrow({ where: { id: sessionId } });
  const end = session.endedAt ?? now;
  const pausedNow = session.pausedAt ? end.getTime() - session.pausedAt.getTime() : 0;
  const activeMs = Math.max(0, end.getTime() - session.startedAt.getTime() - session.pausedMs - pausedNow);
  const difficulty = session.difficulty as Difficulty;

  const tickets = await prisma.ticket.findMany({
    where: { sessionId },
    include: {
      activity: { orderBy: { timestamp: "asc" } },
      hintReveals: true,
      resolutionAttempts: { orderBy: { createdAt: "asc" } },
    },
    orderBy: { createdAt: "asc" },
  });

  const outcomes: TicketOutcome[] = tickets.map((t) => {
    const firstSuccess = t.resolutionAttempts.find((a) => a.success);
    const resolvedAt = firstSuccess?.createdAt ?? (["RESOLVED", "CLOSED"].includes(t.status) ? t.resolvedAt ?? t.closedAt : null);
    const firstHuman = t.activity.find((a) => !SYSTEM_ACTORS.has(a.actor) && a.action !== "CREATED" && a.action !== "HINT_REVEALED");
    const responseAt = [firstHuman?.timestamp, resolvedAt].filter((d): d is Date => !!d).sort((a, b) => a.getTime() - b.getTime())[0];
    const slaRef = resolvedAt ?? end;
    const sla: TicketOutcome["sla"] = resolvedAt ? (resolvedAt <= t.slaDeadline ? "met" : "breached") : t.slaDeadline < end ? "breached" : "pending";
    return {
      id: t.id,
      number: t.number,
      shortDescription: t.shortDescription,
      scenario: getScenario(t.scenarioId)?.title ?? t.category,
      tier: t.difficulty,
      priority: t.priority,
      status: t.status,
      createdAt: t.createdAt.toISOString(),
      resolvedAt: resolvedAt?.toISOString() ?? null,
      resolutionMs: resolvedAt ? resolvedAt.getTime() - t.createdAt.getTime() : null,
      firstResponseMs: responseAt ? responseAt.getTime() - t.createdAt.getTime() : null,
      hintLevels: t.hintReveals.map((h) => h.level).sort(),
      failedAttempts: t.resolutionAttempts.filter((a) => !a.success && !a.automatic).length,
      reopenCount: t.reopenCount,
      sla: slaRef ? sla : "pending",
    };
  });

  const resolved = outcomes.filter((o) => o.resolutionMs !== null);
  const resolvedNow = tickets.filter((t) => ["RESOLVED", "CLOSED"].includes(t.status));
  const reopened = outcomes.filter((o) => o.reopenCount > 0).length;
  const failedAttempts = outcomes.reduce((a, o) => a + o.failedAttempts, 0);
  const durations = resolved.map((o) => o.resolutionMs!);
  const fastest = resolved.length ? resolved.reduce((a, b) => (b.resolutionMs! < a.resolutionMs! ? b : a)) : null;
  const slowest = resolved.length ? resolved.reduce((a, b) => (b.resolutionMs! > a.resolutionMs! ? b : a)) : null;
  const allHints = tickets.flatMap((t) => t.hintReveals);
  const firstAttempt = resolved.filter((o) => o.failedAttempts === 0 && o.reopenCount === 0).length;
  const slaMet = outcomes.filter((o) => o.sla === "met").length;
  const slaBreached = outcomes.filter((o) => o.sla === "breached").length;

  const system = await prisma.operator.findMany({ where: { isSystem: true }, select: { id: true } });
  const audits = await prisma.auditEvent.findMany({
    where: { timestamp: { gte: session.startedAt, lte: end }, actorId: { notIn: system.map((s) => s.id) } },
    select: { action: true, success: true },
  });
  const actionAudits = audits.filter((a) => !NON_ACTION_AUDITS.has(a.action));

  // ── Score ──────────────────────────────────────────────────────────────────────
  const hours = activeMs / 3_600_000;
  const capacity = Math.max(1, Math.round(hours * CAPACITY_PER_HOUR[difficulty]));
  // "Reasonably achievable": the difficulty's hourly capacity for the time worked — and
  // never less than what was resolved plus every ticket left waiting longer than the
  // target resolution time (an untouched backlog counts against throughput).
  const neglected = outcomes.filter((o) => !o.resolvedAt && end.getTime() - new Date(o.createdAt).getTime() > TARGET_AVG_MINUTES[difficulty] * 60_000).length;
  const expected = Math.min(outcomes.length, Math.max(capacity, resolved.length + neglected));
  const hintPoints = resolved.reduce((a, o) => a + o.hintLevels.reduce((x, l) => x + l, 0), 0);
  const avgMinutes = durations.length ? avg(durations)! / 60_000 : null;
  const components: SessionStats["performance"]["components"] = [
    { name: "Throughput", weight: 30, value: outcomes.length ? Math.min(1, resolved.length / Math.max(1, expected)) : null, detail: `${resolved.length} resolved of ${expected} reasonably achievable (capacity ${capacity} for ${hours.toFixed(1)}h on ${difficulty.toLowerCase()})` },
    { name: "Accuracy", weight: 25, value: resolved.length ? resolved.length / (resolved.length + failedAttempts + reopened) : null, detail: `${failedAttempts} failed resolve attempt(s), ${reopened} reopened ticket(s)` },
    { name: "SLA", weight: 15, value: slaMet + slaBreached ? slaMet / (slaMet + slaBreached) : null, detail: `${slaMet} met, ${slaBreached} breached` },
    { name: "Independence", weight: 15, value: resolved.length ? Math.max(0, 1 - hintPoints / (resolved.length * 6)) : null, detail: `${allHints.length} hint level(s) revealed` },
    { name: "Speed", weight: 15, value: avgMinutes !== null ? Math.min(1, TARGET_AVG_MINUTES[difficulty] / Math.max(avgMinutes, 0.01)) : null, detail: `average ${avgMinutes?.toFixed(1) ?? "—"} min vs ${TARGET_AVG_MINUTES[difficulty]} min target` },
  ];
  const scored = components.filter((c) => c.value !== null);
  const weightSum = scored.reduce((a, c) => a + c.weight, 0);
  const tooShort = activeMs < MIN_SCORED_MINUTES * 60_000;
  const unscoredReason = tooShort
    ? `Sessions shorter than ${MIN_SCORED_MINUTES} active minutes aren't scored — not enough evidence for a fair grade.`
    : !resolved.length
      ? "No tickets were resolved, so there's nothing to score."
      : null;
  const base = !unscoredReason && weightSum ? (scored.reduce((a, c) => a + c.weight * c.value!, 0) / weightSum) * 100 : null;
  const bonus = base !== null ? DIFFICULTY_BONUS[difficulty] : 0;
  const operations = await computeOperations(sessionId, difficulty, end);
  const score = base !== null ? Math.max(0, Math.min(100, Math.round(base + bonus - operations.mistakes.scorePenalty))) : null;
  const resolvedPerHour = hours > 0 ? resolved.length / hours : null;

  // ── Breakdown ─────────────────────────────────────────────────────────────────
  const byTier = ["BASIC", "INTERMEDIATE", "ADVANCED"].map((tier) => ({
    tier,
    received: outcomes.filter((o) => o.tier === tier).length,
    resolved: resolved.filter((o) => o.tier === tier).length,
  }));
  const span = timelineSpanMs(session.startedAt, end);
  const timeline: TimelineBucket[] = bucketOffsets(span).map((offset, i) => {
    const from = session.startedAt.getTime() + offset;
    const to = session.startedAt.getTime() + (span * (i + 1)) / TIMELINE_BUCKETS;
    const last = i === TIMELINE_BUCKETS - 1;
    const inBucket = (iso: string | null) => !!iso && new Date(iso).getTime() >= from && (new Date(iso).getTime() < to || (last && new Date(iso).getTime() <= to));
    return {
      startOffsetMs: offset,
      label: formatTimelineOffset(offset, span),
      received: outcomes.filter((o) => inBucket(o.createdAt)).length,
      resolved: outcomes.filter((o) => inBucket(o.resolvedAt)).length,
    };
  });

  const achievements: SessionStats["achievements"] = [];
  const med = median(durations);
  const slaCompliance = slaMet + slaBreached ? slaMet / (slaMet + slaBreached) : null;
  if (resolved.length >= 3 && allHints.length === 0) achievements.push({ id: "no-hints", title: "No Hints Needed", description: `Resolved ${resolved.length} tickets without revealing a single hint.` });
  if (resolved.length >= 3 && med !== null && med <= 5 * 60_000) achievements.push({ id: "fast", title: "Fast Resolver", description: `Median resolution time of ${(med / 60_000).toFixed(1)} minutes.` });
  if (resolved.length >= 3 && failedAttempts === 0 && reopened === 0) achievements.push({ id: "accuracy", title: "Perfect Accuracy", description: "Every resolution was correct the first time — no failed attempts, nothing reopened." });
  if (resolved.length >= 10 || (resolved.length >= 5 && (resolvedPerHour ?? 0) >= 10)) achievements.push({ id: "volume", title: "High Volume Technician", description: `${resolved.length} tickets resolved (${resolvedPerHour?.toFixed(1)} per hour).` });
  if (resolved.length >= 5 && slaCompliance === 1) achievements.push({ id: "sla", title: "SLA Specialist", description: "100% SLA compliance across the session." });

  const previousRows = await prisma.simulationSession.findMany({
    where: { status: "ENDED", id: { not: sessionId }, summaryJson: { not: null } },
    orderBy: { endedAt: "desc" },
    take: 8,
  });
  const previous = previousRows.map((p) => {
    const s = JSON.parse(p.summaryJson!) as Pick<SessionStats, "performance" | "productivity">;
    return { id: p.id, code: p.code, difficulty: p.difficulty, endedAt: p.endedAt?.toISOString() ?? null, score: s.performance.score, grade: s.performance.grade, resolved: s.productivity.resolved };
  });

  return {
    session: { id: session.id, code: session.code, difficulty, status: session.status, startedAt: session.startedAt.toISOString(), endedAt: session.endedAt?.toISOString() ?? null, activeMs, startedByName: session.startedByName },
    productivity: {
      received: outcomes.length,
      resolved: resolved.length,
      closed: tickets.filter((t) => t.status === "CLOSED").length,
      reopened,
      unresolved: outcomes.length - resolvedNow.length,
      resolutionRate: outcomes.length ? resolved.length / outcomes.length : null,
    },
    time: {
      avgResolutionMs: avg(durations),
      medianResolutionMs: med,
      fastest: fastest ? { number: fastest.number, ms: fastest.resolutionMs! } : null,
      slowest: slowest ? { number: slowest.number, ms: slowest.resolutionMs! } : null,
      avgFirstResponseMs: avg(outcomes.map((o) => o.firstResponseMs).filter((v): v is number => v !== null)),
    },
    troubleshooting: {
      hintsUsed: allHints.length,
      hintsByLevel: { 1: allHints.filter((h) => h.level === 1).length, 2: allHints.filter((h) => h.level === 2).length, 3: allHints.filter((h) => h.level === 3).length },
      resolvedWithoutHints: resolved.filter((o) => o.hintLevels.length === 0).length,
      failedAttempts,
      firstAttemptResolutions: firstAttempt,
      adminActions: actionAudits.length,
    },
    quality: {
      correctResolutions: resolved.filter((o) => o.reopenCount === 0).length,
      rejectedAdminActions: actionAudits.filter((a) => !a.success).length,
      slaMet,
      slaBreached,
      slaCompliance,
      escalations: tickets.filter((t) => t.activity.some((a) => a.action === "STATUS_CHANGED" && a.details === "Status -> PENDING_VENDOR")).length,
      reopenRate: resolved.length ? reopened / resolved.length : null,
    },
    performance: { score, grade: score !== null ? gradeFor(score) : null, unscoredReason: score === null ? unscoredReason : null, components, resolvedPerHour, capacity, difficultyBonus: bonus },
    operations,
    byTier,
    timeline,
    achievements,
    previous,
    tickets: outcomes,
  };
}

/** Major incidents, repairs and mistakes for a session, all from recorded events. */
async function computeOperations(sessionId: string, difficulty: Difficulty, end: Date): Promise<SessionOperations> {
  const [incidents, orders, mistakes, parts, actions, firstAttempts] = await Promise.all([
    prisma.majorIncident.findMany({ where: { sessionId }, select: { number: true, title: true, status: true, startedAt: true, restoredAt: true, affectedEmployees: true } }),
    prisma.repairWorkOrder.findMany({ where: { sessionId }, select: { status: true, misdiagnosed: true, verificationPassed: true, reservations: { where: { status: "CONSUMED" }, select: { id: true } } } }),
    prisma.technicianMistake.findMany({ where: { sessionId } }),
    prisma.partReservation.count({ where: { status: "CONSUMED", workOrder: { sessionId } } }),
    prisma.auditEvent.count({ where: { timestamp: { gte: (await prisma.simulationSession.findUniqueOrThrow({ where: { id: sessionId } })).startedAt, lte: end }, action: { notIn: [...NON_ACTION_AUDITS] }, actor: { is: { isSystem: false } } } }),
    prisma.ticket.count({ where: { sessionId, status: { in: ["RESOLVED", "CLOSED"] }, reopenCount: 0, resolutionAttempts: { none: { success: false } } } }),
  ]);
  const restored = incidents.filter((i) => i.restoredAt);
  const restorations = restored.map((i) => i.restoredAt!.getTime() - i.startedAt.getTime());
  const completed = orders.filter((o) => o.status === "COMPLETED");
  const incorrectRepairs = orders.filter((o) => o.misdiagnosed).length;
  const correctedList = mistakes.filter((m) => m.correctedAt);
  const recoveryTimes = correctedList.filter((m) => m.check).map((m) => m.correctedAt!.getTime() - m.createdAt.getTime());
  const openDowntime = mistakes.filter((m) => !m.correctedAt).reduce((a, m) => a + (end.getTime() - m.createdAt.getTime()), 0);
  const scorePenalty = Math.min(MAX_MISTAKE_PENALTY, mistakes.reduce((a, m) => a + MISTAKE_POINTS[difficulty][m.severity as keyof (typeof MISTAKE_POINTS)["EASY"]] * (m.correctedAt ? CORRECTED_FACTOR : 1), 0));
  return {
    incidents: { handled: incidents.length, restored: restored.length, employeesAffected: incidents.reduce((a, i) => a + i.affectedEmployees, 0), avgRestorationMs: restorations.length ? Math.round(restorations.reduce((a, b) => a + b, 0) / restorations.length) : null, list: incidents.map((i) => ({ number: i.number, title: i.title, status: i.status })) },
    repairs: { completed: completed.length, opened: orders.length, accuracy: completed.length + incorrectRepairs ? completed.filter((o) => !o.misdiagnosed).length / (completed.length + incorrectRepairs) : null, misdiagnosed: incorrectRepairs, partsUsed: parts },
    mistakes: {
      totalAdminActions: actions,
      incorrectActions: mistakes.length,
      highRisk: mistakes.filter((m) => m.risk === "HIGH").length,
      secondaryTickets: mistakes.filter((m) => m.secondaryTicketId).length,
      corrected: correctedList.length,
      avgRecoveryMs: recoveryTimes.length ? Math.round(recoveryTimes.reduce((a, b) => a + b, 0) / recoveryTimes.length) : null,
      preventableDowntimeMs: mistakes.reduce((a, m) => a + m.downtimeMs, 0) + openDowntime,
      unnecessaryGrants: mistakes.filter((m) => m.kind === "UNNECESSARY_ACCESS").length,
      firstAttemptFixes: firstAttempts,
      scorePenalty: Math.round(scorePenalty * 10) / 10,
      list: mistakes.map((m) => ({ kind: m.kind, severity: m.severity, risk: m.risk, description: m.description, corrected: !!m.correctedAt })),
    },
  };
}
