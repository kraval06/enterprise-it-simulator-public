import { prisma } from "@/lib/prisma";
import { createRng, type Rng } from "@/lib/rng";
import { DEFAULT_WORKLOAD, type ScenarioTier } from "@/lib/workload";
import { nextTicketNumber } from "@/server/services/idGenerator";
import { validateResolution, isSupportedCheck, splitCheck } from "@/server/services/resolutionValidator";
import { SCENARIOS, SLA_HOURS } from "@/server/scenarios/definitions";
import { excludedRequesterIds } from "@/server/services/requesterPolicy";
import type { BuiltScenario, ScenarioDefinition, Tx } from "@/server/scenarios/types";
import type { Operator, Ticket } from "@prisma/client";

/**
 * Ticket generation. One call = at most one ticket, created atomically with its fault:
 *
 *   $transaction:
 *     scenario.create()        pick healthy, non-busy resources; inject the fault
 *     validateResolution(tx)   prove the fault is real — if the check already passes,
 *                              throw and roll everything back (no impossible tickets)
 *     ticket + first comment + activity + audit
 *
 * So the fault and its ticket are created together or not at all. Scenarios whose
 * preconditions can't be met right now (no eligible resources, no free license seats,
 * no spare laptops) return null and the next candidate is tried.
 */

export class ScenarioRejected extends Error {}

export const ACTIVE_TICKET_WHERE = { archived: false, status: { not: "CLOSED" as const } };

/** Every resource id referenced by an unresolved ticket (status not Closed). New
 * tickets never reuse them, so the same resource/fault is never ticketed twice. */
export async function busyResourceIds(): Promise<Set<string>> {
  const tickets = await prisma.ticket.findMany({
    where: ACTIVE_TICKET_WHERE,
    select: { requestingEmployeeId: true, affectedDeviceId: true, affectedAssetId: true, resolutionCheck: true, scenarioDataJson: true },
  });
  const ids = new Set<string>();
  for (const t of tickets) {
    ids.add(t.requestingEmployeeId);
    if (t.affectedDeviceId) ids.add(t.affectedDeviceId);
    if (t.affectedAssetId) ids.add(t.affectedAssetId);
    if (t.resolutionCheck) for (const c of splitCheck(t.resolutionCheck)) c.args.forEach((a) => ids.add(a));
    if (t.scenarioDataJson) {
      try {
        Object.values(JSON.parse(t.scenarioDataJson) as Record<string, string>).forEach((v) => ids.add(String(v)));
      } catch {
        // malformed metadata is repaired by the integrity audit
      }
    }
  }
  return ids;
}

export interface ScenarioHistory {
  /** Scenario ids in this session, newest first. */
  scenarioIds: string[];
  /** Categories in this session, newest first. */
  categories: string[];
}

/**
 * How much recent use dampens a scenario's chance: heavily if it's just been seen, less so
 * further back, with a smaller nudge away from the category the queue has been stuck on.
 * Nothing is ever excluded outright, and root causes with the same symptom aren't penalized.
 */
export function diversityFactor(scenario: Pick<ScenarioDefinition, "id" | "category">, history?: ScenarioHistory): number {
  if (!history) return 1;
  const seen = history.scenarioIds.indexOf(scenario.id);
  let factor = seen === -1 ? 1 : seen < 4 ? 0.05 : seen < 10 ? 0.25 : seen < 25 ? 0.6 : 0.85;
  const recentCategory = history.categories.slice(0, 4).filter((c) => c === scenario.category).length;
  factor *= 1 / (1 + recentCategory * 0.6);
  return factor;
}

/** Scenario candidates in the order to try them: tiers weighted per difficulty, then
 * scenario weight within the tier, damped by recent use — deterministic for a given rng and history. */
export function orderScenarios(rng: Rng, tierWeights: Record<ScenarioTier, number>, pool: ScenarioDefinition[] = SCENARIOS, history?: ScenarioHistory): ScenarioDefinition[] {
  const remaining = pool.filter((s) => (tierWeights[s.tier] ?? 0) > 0);
  const ordered: ScenarioDefinition[] = [];
  while (remaining.length) {
    const weights = remaining.map((s) => {
      const inTier = remaining.filter((x) => x.tier === s.tier).reduce((a, x) => a + x.weight, 0);
      return ((tierWeights[s.tier] * s.weight) / inTier) * diversityFactor(s, history);
    });
    let r = rng.next() * weights.reduce((a, b) => a + b, 0);
    let i = 0;
    while (i < weights.length - 1 && r >= weights[i]) r -= weights[i++];
    ordered.push(remaining.splice(i, 1)[0]);
  }
  return ordered;
}

/** What this session has generated so far, from its own tickets. */
export async function sessionScenarioHistory(sessionId: string | null): Promise<ScenarioHistory | undefined> {
  if (!sessionId) return undefined;
  const rows = await prisma.ticket.findMany({ where: { sessionId, scenarioId: { not: null } }, orderBy: { createdAt: "desc" }, take: 60, select: { scenarioId: true, category: true } });
  return { scenarioIds: rows.map((r) => r.scenarioId!), categories: rows.map((r) => r.category) };
}

/** The ticket row and its first records, shared by every way a scenario ticket gets created. */
export async function writeScenarioTicket(tx: Tx, input: { built: BuiltScenario; scenarioId: string; scenarioTitle: string; tier: string; actor: Operator; sessionId: string | null; majorIncidentId?: string | null; now?: Date }) {
  const t = input.built.ticket;
  const now = input.now ?? new Date();
  if (!isSupportedCheck(t.resolutionCheck)) throw new ScenarioRejected(`${input.scenarioId}: unsupported resolution check`);
  const check = await validateResolution(t.resolutionCheck, tx);
  if (check.ok) throw new ScenarioRejected(`${input.scenarioId}: the fault did not take effect (${check.reason})`);
  const excluded = await excludedRequesterIds(input.sessionId, tx);
  if (excluded.has(t.requestingEmployeeId)) throw new ScenarioRejected(`${input.scenarioId}: requester is the technician or IT staff`);

  const number = await nextTicketNumber(t.type, tx);
  const created = await tx.ticket.create({
    data: {
      number,
      type: t.type,
      shortDescription: t.shortDescription,
      description: t.description,
      category: t.category,
      subcategory: t.subcategory,
      priority: t.priority,
      impact: t.impact,
      urgency: t.urgency,
      requestingEmployeeId: t.requestingEmployeeId,
      affectedDeviceId: t.affectedDeviceId,
      affectedAssetId: t.affectedAssetId,
      resolutionCheck: t.resolutionCheck,
      slaDeadline: new Date(now.getTime() + SLA_HOURS[t.priority] * 3600_000),
      source: t.source,
      sessionId: input.sessionId,
      scenarioId: input.scenarioId,
      scenarioDataJson: JSON.stringify(input.built.data),
      difficulty: input.tier,
      majorIncidentId: input.majorIncidentId ?? null,
    },
  });
  const requester = await tx.employee.findUniqueOrThrow({ where: { id: t.requestingEmployeeId } });
  await tx.ticketActivity.create({ data: { ticketId: created.id, actor: input.actor.displayName, action: "CREATED", details: `Ticket ${number} created (scenario: ${input.scenarioTitle})` } });
  await tx.ticketComment.create({ data: { ticketId: created.id, authorType: "EMPLOYEE", authorName: requester.displayName, body: t.employeeVoiceComment, visibility: "CUSTOMER" } });
  if (t.monitoringNote) await tx.ticketActivity.create({ data: { ticketId: created.id, actor: "System Monitoring", action: "AUTO_DETECTED", details: t.monitoringNote } });
  await tx.auditEvent.create({ data: { actorId: input.actor.id, actorName: input.actor.displayName, action: "CREATE_TICKET", targetType: "Ticket", targetId: created.id, details: `${number} (${input.scenarioId})` } });
  return created;
}

export interface GenerateOptions {
  actor: Operator;
  sessionId: string | null;
  rng?: Rng;
  tierWeights?: Record<ScenarioTier, number>;
  /** Restrict to specific scenario ids (tests, and batches that cover every type). */
  scenarioIds?: string[];
  /** With scenarioIds: still weight by tier (default: every listed scenario is eligible). */
  respectTiers?: boolean;
}

export async function generateScenarioTicket(opts: GenerateOptions): Promise<Ticket | null> {
  const rng = opts.rng ?? createRng(Math.floor(Math.random() * 2 ** 31));
  const tierWeights = opts.tierWeights ?? DEFAULT_WORKLOAD.MEDIUM.tierWeights;
  const pool = opts.scenarioIds ? SCENARIOS.filter((s) => opts.scenarioIds!.includes(s.id)) : SCENARIOS;
  const busy = await busyResourceIds();
  // Excluded people are simply never eligible: pickers skip anything in `busy`.
  (await excludedRequesterIds(opts.sessionId)).forEach((id) => busy.add(id));
  const history = opts.scenarioIds && !opts.respectTiers ? undefined : await sessionScenarioHistory(opts.sessionId);
  const candidates = orderScenarios(rng, opts.scenarioIds && !opts.respectTiers ? { BASIC: 1, INTERMEDIATE: 1, ADVANCED: 1 } : tierWeights, pool, history);

  for (const scenario of candidates) {
    try {
      const ticket = await prisma.$transaction(
        async (tx) => {
          const now = new Date();
          const built = await scenario.create({ tx, rng, busy, now, actor: opts.actor });
          if (!built) return null;
          const created = await writeScenarioTicket(tx, { built, scenarioId: scenario.id, scenarioTitle: scenario.title, tier: scenario.tier, actor: opts.actor, sessionId: opts.sessionId, now });
          return created;
        },
        { maxWait: 10_000, timeout: 30_000 }
      );
      if (ticket) {
        Object.values(JSON.parse(ticket.scenarioDataJson!) as Record<string, string>).forEach((v) => busy.add(v));
        busy.add(ticket.requestingEmployeeId);
        return ticket;
      }
    } catch (err) {
      if (!(err instanceof ScenarioRejected)) throw err;
      console.warn(`[scenarios] ${err.message} — rolled back, trying another scenario`);
    }
  }
  return null;
}
