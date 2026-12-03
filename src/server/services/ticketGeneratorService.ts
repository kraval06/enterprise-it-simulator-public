import { prisma } from "@/lib/prisma";
import { createRng, seedFor } from "@/lib/rng";
import { resolveWorkloadConfig, type Difficulty } from "@/lib/workload";
import { generateScenarioTicket } from "@/server/scenarios/engine";
import { SCENARIOS } from "@/server/scenarios/definitions";
import type { Operator, Ticket } from "@prisma/client";

/**
 * Situational ticket generation for the running simulation session. Every ticket comes
 * from a scenario definition (src/server/scenarios/definitions.ts) and is created in
 * the same transaction as the real fault behind it — see src/server/scenarios/engine.ts.
 * The adaptive arrival schedule that decides *when* to call this lives in
 * src/lib/ticketGeneratorScheduler.ts.
 */

export const SCENARIO_COUNT = SCENARIOS.length;

export async function getWorkloadConfig() {
  const state = await prisma.ticketGeneratorState.findFirst();
  return resolveWorkloadConfig(state?.workloadConfigJson);
}

/** The session new tickets belong to: the current ACTIVE or PAUSED one. */
async function currentSession() {
  return prisma.simulationSession.findFirst({ where: { status: { in: ["ACTIVE", "PAUSED"] } }, orderBy: { startedAt: "desc" } });
}

/**
 * Generates one ticket for the current session, using its difficulty's tier weights
 * and its deterministic seed (ticket N of a session always uses seedFor(seed, N)).
 * Returns null when no scenario is currently applicable.
 */
export async function generateRandomTicket(
  actor: Operator,
  opts: { excludeScenarioIds?: string[]; difficulty?: Difficulty } = {}
): Promise<Ticket | null> {
  const session = await currentSession();
  const config = await getWorkloadConfig();
  const difficulty = opts.difficulty ?? session?.difficulty ?? "MEDIUM";
  const rng = session ? createRng(seedFor(session.seed, session.generatedCount)) : undefined;
  const scenarioIds = opts.excludeScenarioIds?.length ? SCENARIOS.filter((s) => !opts.excludeScenarioIds!.includes(s.id)).map((s) => s.id) : undefined;
  const ticket = await generateScenarioTicket({
    actor,
    sessionId: session?.id ?? null,
    rng,
    tierWeights: config[difficulty].tierWeights,
    scenarioIds: scenarioIds && scenarioIds.length ? scenarioIds : undefined,
    respectTiers: true,
  });
  if (ticket && session) {
    await prisma.simulationSession.update({ where: { id: session.id }, data: { generatedCount: { increment: 1 }, ticketCount: { increment: 1 } } });
  }
  return ticket;
}

/**
 * A batch of `count` tickets (a session's initial workload). Avoids repeating a
 * scenario type within the batch while other eligible types remain, so the opening
 * queue is varied; tier weights still follow the session's difficulty.
 */
export async function generateTicketBatch(count: number, actor: Operator): Promise<Ticket[]> {
  const tickets: Ticket[] = [];
  const used: string[] = [];
  let misses = 0;
  while (tickets.length < count && misses < 3) {
    const ticket = (await generateRandomTicket(actor, { excludeScenarioIds: used })) ?? (used.length ? await generateRandomTicket(actor) : null);
    if (!ticket) {
      misses++;
      continue;
    }
    tickets.push(ticket);
    if (ticket.scenarioId) used.push(ticket.scenarioId);
  }
  return tickets;
}
