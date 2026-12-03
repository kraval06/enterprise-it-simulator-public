import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { arrivalDelaySeconds, ACTIONABLE_STATUSES, resolveWorkloadConfig, validateWorkloadSettings, DIFFICULTIES, type Difficulty, type WorkloadSettings } from "@/lib/workload";
import { createRng, seedFor } from "@/lib/rng";
import { generateRandomTicket } from "@/server/services/ticketGeneratorService";
import { runLifecycleSweep } from "@/server/services/ticketLifecycleService";
import { loadOrganization } from "@/server/services/organizationService";
import { processEmployeeReplies } from "@/server/services/employeeConversationService";
import { ensureAutomationOperator, ensureSystemOperator } from "@/server/services/systemOperator";
import { runAutomation } from "@/server/services/automationService";
import { projectTicketEvents } from "@/server/services/ticketEventService";
import { maybeStartMajorIncident } from "@/server/services/majorIncidentService";
import { processAdminActions } from "@/server/services/mistakeService";
import { pollMonitoring } from "@/server/services/monitoringService";
import { expireTemporaryAccess } from "@/server/services/accessRequestService";
import { isSimulationRestartInProgress } from "@/lib/simulationLock";
import type { Operator, SimulationSession } from "@prisma/client";

export { ensureSystemOperator };

/**
 * The server-side heartbeat that keeps the help desk running. Every HEARTBEAT_MS it:
 *   1. runs the ticket lifecycle sweep (automatic resolve / reopen / 60s closure), and
 *   2. if a session is ACTIVE (not paused or ended) and the generator is enabled, checks
 *      the session's persisted `nextArrivalAt`; when it's due, claims it, generates one
 *      ticket, and persists the next arrival time from the adaptive rule in
 *      src/lib/workload.ts (faster when the actionable backlog is low or empty, slower
 *      above the target band, nothing at the cap).
 *
 * Because the schedule lives in the database (SimulationSession.nextArrivalAt), a
 * browser refresh or a server restart neither resets nor duplicates arrivals: after a
 * restart the next due arrival simply fires on the first heartbeat. The arrival slot is
 * claimed with a conditional update, so two heartbeats can never both generate for it.
 */

const HEARTBEAT_MS = 5_000;
// Employee replies are checked more often so short (Easy) reply delays feel right.
const REPLY_TICK_MS = 1_000;
const CAP_RECHECK_SECONDS = 15;

const globalForScheduler = globalThis as unknown as {
  __mrtaTicketGenStarted?: boolean;
  __mrtaTicketGenTimer?: ReturnType<typeof setInterval>;
  __mrtaTickRunning?: boolean;
  __mrtaReplyTimer?: ReturnType<typeof setInterval>;
  __mrtaAutomationTimer?: ReturnType<typeof setInterval>;
  __mrtaAutomationBusy?: boolean;
};

async function getOrCreateState() {
  const existing = await prisma.ticketGeneratorState.findFirst();
  if (existing) return existing;
  return prisma.ticketGeneratorState.create({ data: {} });
}

export async function getGeneratorStatus() {
  const state = await getOrCreateState();
  return { ...state, workload: resolveWorkloadConfig(state.workloadConfigJson) };
}

export async function setGeneratorEnabled(enabled: boolean, actor: Operator) {
  const state = await getOrCreateState();
  const updated = await prisma.ticketGeneratorState.update({ where: { id: state.id }, data: { enabled } });
  await logAudit({
    actor,
    action: "TICKET_GENERATOR_TOGGLE",
    targetType: "TicketGeneratorState",
    targetId: updated.id,
    details: enabled ? "Automatic incoming tickets enabled" : "Automatic incoming tickets disabled",
  });
  return updated;
}

/** Saves one difficulty's workload settings (validated against WORKLOAD_LIMITS). */
export async function setWorkloadSettings(difficulty: Difficulty, settings: WorkloadSettings, actor: Operator) {
  if (!DIFFICULTIES.includes(difficulty)) throw new Error("Unknown difficulty.");
  const problem = validateWorkloadSettings(settings);
  if (problem) throw new Error(problem);
  const state = await getOrCreateState();
  const config = resolveWorkloadConfig(state.workloadConfigJson);
  config[difficulty] = settings;
  const updated = await prisma.ticketGeneratorState.update({ where: { id: state.id }, data: { workloadConfigJson: JSON.stringify(config) } });
  await logAudit({ actor, action: "WORKLOAD_SETTINGS_CHANGE", targetType: "TicketGeneratorState", targetId: updated.id, details: `${difficulty} workload settings updated` });
  return resolveWorkloadConfig(updated.workloadConfigJson);
}

export async function resetWorkloadSettings(actor: Operator) {
  const state = await getOrCreateState();
  await prisma.ticketGeneratorState.update({ where: { id: state.id }, data: { workloadConfigJson: null } });
  await logAudit({ actor, action: "WORKLOAD_SETTINGS_CHANGE", targetType: "TicketGeneratorState", targetId: state.id, details: "Workload settings reset to defaults" });
}

export async function countActionable(sessionId: string | null) {
  return prisma.ticket.count({ where: { archived: false, status: { in: [...ACTIONABLE_STATUSES] }, ...(sessionId ? { sessionId } : {}) } });
}

/** When the next ticket should arrive for this session's current backlog. Uses a
 * deterministic draw per (session, ticket ordinal) so schedules are reproducible. */
export function nextArrivalFrom(session: Pick<SimulationSession, "seed" | "generatedCount">, settings: WorkloadSettings, actionable: number, now: Date): Date {
  const rng = createRng(seedFor(session.seed ^ 0x5bd1e995, session.generatedCount));
  const delay = arrivalDelaySeconds(settings, actionable, rng.next);
  return new Date(now.getTime() + (delay ?? CAP_RECHECK_SECONDS) * 1000);
}

/** Admin "Generate ticket now" — one ticket immediately, outside the schedule. */
export async function generateNow(actor: Operator) {
  const system = await ensureSystemOperator();
  const ticket = await generateRandomTicket(system);
  await logAudit({
    actor,
    action: "TICKET_GENERATOR_MANUAL_TRIGGER",
    targetType: "Ticket",
    targetId: ticket?.id,
    details: ticket ? `Manually triggered ticket ${ticket.number}` : "Manually triggered, but no eligible scenario was available",
  });
  if (ticket) await bumpStats();
  return ticket;
}

async function bumpStats() {
  const state = await getOrCreateState();
  await prisma.ticketGeneratorState.update({ where: { id: state.id }, data: { lastGeneratedAt: new Date(), totalGenerated: { increment: 1 } } });
}

/**
 * One arrival-schedule step for the active session. Exported for tests (they drive it
 * with an explicit clock instead of waiting on real timers). Returns what happened.
 */
export async function processArrivals(now: Date = new Date()): Promise<"no-session" | "disabled" | "scheduled" | "waiting" | "at-cap" | "generated" | "none-eligible"> {
  const state = await getOrCreateState();
  if (!state.enabled) return "disabled";
  if (isSimulationRestartInProgress()) return "waiting";
  const session = await prisma.simulationSession.findFirst({ where: { status: "ACTIVE" }, orderBy: { startedAt: "desc" } });
  if (!session) return "no-session";
  const settings = resolveWorkloadConfig(state.workloadConfigJson)[session.difficulty];
  const actionable = await countActionable(session.id);

  if (!session.nextArrivalAt) {
    await prisma.simulationSession.update({ where: { id: session.id }, data: { nextArrivalAt: nextArrivalFrom(session, settings, actionable, now) } });
    return "scheduled";
  }

  if (session.nextArrivalAt > now) {
    // The queue emptied while waiting on a long interval — pull the arrival in so an
    // idle technician isn't left waiting the full normal interval.
    if (actionable === 0 && session.nextArrivalAt.getTime() - now.getTime() > settings.emptyQueueIntervalSec[1] * 1000) {
      await prisma.simulationSession.updateMany({
        where: { id: session.id, nextArrivalAt: session.nextArrivalAt },
        data: { nextArrivalAt: nextArrivalFrom(session, settings, 0, now) },
      });
      return "scheduled";
    }
    return "waiting";
  }

  if (actionable >= settings.maxActionable) {
    await prisma.simulationSession.updateMany({ where: { id: session.id, nextArrivalAt: session.nextArrivalAt }, data: { nextArrivalAt: new Date(now.getTime() + CAP_RECHECK_SECONDS * 1000) } });
    return "at-cap";
  }

  // Claim this arrival slot (conditional on it being unchanged) before generating.
  const claimed = await prisma.simulationSession.updateMany({ where: { id: session.id, status: "ACTIVE", nextArrivalAt: session.nextArrivalAt }, data: { nextArrivalAt: null } });
  if (claimed.count === 0) return "waiting";

  const system = await ensureSystemOperator();
  const ticket = await generateRandomTicket(system);
  if (ticket) await bumpStats();
  const fresh = await prisma.simulationSession.findUniqueOrThrow({ where: { id: session.id } });
  const after = await countActionable(session.id);
  if (fresh.status === "ACTIVE") {
    await prisma.simulationSession.update({ where: { id: session.id }, data: { nextArrivalAt: nextArrivalFrom(fresh, settings, after, now) } });
  }
  return ticket ? "generated" : "none-eligible";
}

async function heartbeat() {
  if (globalForScheduler.__mrtaTickRunning) return;
  globalForScheduler.__mrtaTickRunning = true;
  try {
    // Pick up the stored organization identity (cheap; keeps the cache honest).
    await loadOrganization();
    await processAdminActions();
    await runLifecycleSweep();
    const arrival = await processArrivals();
    // Outages arrive alongside normal work, at the session's difficulty, never instead of it.
    if (arrival === "generated") await maybeStartMajorIncident(await ensureSystemOperator());
    await processEmployeeReplies();
    // Network Monitoring reads live state; temporary share access ends on time.
    await expireTemporaryAccess();
    await pollMonitoring().catch((err) => console.error("[ticketGeneratorScheduler] monitoring poll failed:", err));
  } catch (err) {
    console.error("[ticketGeneratorScheduler] heartbeat failed:", err);
  } finally {
    globalForScheduler.__mrtaTickRunning = false;
  }
}

/** Called once from instrumentation.ts when the server process starts. Never started
 * by the test suite, which drives processArrivals()/runLifecycleSweep() directly. */
export async function startTicketGeneratorScheduler() {
  if (globalForScheduler.__mrtaTicketGenStarted) return;
  globalForScheduler.__mrtaTicketGenStarted = true;
  await ensureSystemOperator();
  await getOrCreateState();
  globalForScheduler.__mrtaTicketGenTimer = setInterval(heartbeat, HEARTBEAT_MS);
  globalForScheduler.__mrtaReplyTimer = setInterval(() => {
    processEmployeeReplies().catch((err) => console.error("[ticketGeneratorScheduler] employee replies failed:", err));
  }, REPLY_TICK_MS);
  // Automated Support steps and the Live Technician Activity projection: every second,
  // so portal timelines follow real changes closely. Skips a tick if one is still running.
  await ensureAutomationOperator();
  globalForScheduler.__mrtaAutomationTimer = setInterval(async () => {
    if (globalForScheduler.__mrtaAutomationBusy) return;
    globalForScheduler.__mrtaAutomationBusy = true;
    try {
      if ((await runAutomation()) > 0) await runLifecycleSweep();
      await projectTicketEvents();
    } catch (err) {
      console.error("[ticketGeneratorScheduler] automation/activity tick failed:", err);
    } finally {
      globalForScheduler.__mrtaAutomationBusy = false;
    }
  }, 1000);
}
