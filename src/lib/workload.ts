/**
 * Workload difficulty settings and the adaptive arrival-rate rule. Pure (no database
 * access) so the scheduler, the Admin Control Panel, and the tests all share one
 * definition. Defaults follow the table in the help desk spec; an admin can override
 * any value per difficulty (persisted in TicketGeneratorState.workloadConfigJson).
 */
export type Difficulty = "EASY" | "MEDIUM" | "HARD";
export type ScenarioTier = "BASIC" | "INTERMEDIATE" | "ADVANCED";
export const DIFFICULTIES: Difficulty[] = ["EASY", "MEDIUM", "HARD"];

/** Statuses that count toward the actionable backlog. Resolved, Closed and the two
 * Pending statuses are waiting on someone else (or done) and don't. */
export const ACTIONABLE_STATUSES = ["NEW", "ASSIGNED", "REOPENED", "IN_PROGRESS"] as const;

export interface WorkloadSettings {
  initialTickets: number;
  /** Normal arrival interval, seconds [min, max]. */
  normalIntervalSec: [number, number];
  /** Arrival interval when there are no actionable tickets at all, seconds [min, max]. */
  emptyQueueIntervalSec: [number, number];
  /** The backlog the engine steers toward: below min it speeds up, above max it slows down. */
  targetBacklog: [number, number];
  /** Hard cap on actionable tickets — no arrivals at or above it (runaway protection). */
  maxActionable: number;
  /** Relative weight of each scenario tier when picking the next ticket. */
  tierWeights: Record<ScenarioTier, number>;
  /** How long a requester takes to answer a technician's message, seconds [min, max]. */
  replyDelaySec: [number, number];
}

export const DEFAULT_WORKLOAD: Record<Difficulty, WorkloadSettings> = {
  EASY: {
    initialTickets: 5,
    normalIntervalSec: [300, 480],
    emptyQueueIntervalSec: [60, 120],
    targetBacklog: [3, 6],
    maxActionable: 10,
    tierWeights: { BASIC: 80, INTERMEDIATE: 20, ADVANCED: 0 },
    replyDelaySec: [3, 10],
  },
  MEDIUM: {
    initialTickets: 8,
    normalIntervalSec: [120, 240],
    emptyQueueIntervalSec: [20, 45],
    targetBacklog: [6, 12],
    maxActionable: 18,
    tierWeights: { BASIC: 50, INTERMEDIATE: 38, ADVANCED: 12 },
    replyDelaySec: [5, 20],
  },
  HARD: {
    initialTickets: 12,
    normalIntervalSec: [30, 90],
    emptyQueueIntervalSec: [5, 15],
    targetBacklog: [12, 25],
    maxActionable: 32,
    // Quick fixes stay common even on Hard — a real desk is never all hard tickets.
    tierWeights: { BASIC: 40, INTERMEDIATE: 32, ADVANCED: 28 },
    replyDelaySec: [10, 45],
  },
};

export const DIFFICULTY_LABELS: Record<Difficulty, string> = { EASY: "Easy", MEDIUM: "Medium", HARD: "Hard" };

/** Absolute limits on admin-configured values, so a typo can't flood the database. */
export const WORKLOAD_LIMITS = { minIntervalSec: 5, maxIntervalSec: 3600, maxInitial: 25, maxActionable: 60, minReplySec: 1, maxReplySec: 600 };

function uniform([min, max]: [number, number], rand: () => number) {
  return min + rand() * Math.max(0, max - min);
}

/**
 * Seconds until the next ticket should arrive, given the current actionable backlog —
 * or null when the backlog is at the cap (the scheduler re-checks shortly).
 *   backlog 0               → the fast "empty queue" interval
 *   0 < backlog < target    → the normal interval scaled down (0.5×–1×)
 *   within the target band  → the normal interval
 *   above the target band   → the normal interval scaled up (1×–2.5×) toward the cap
 */
export function arrivalDelaySeconds(settings: WorkloadSettings, actionable: number, rand: () => number = Math.random): number | null {
  const [targetMin, targetMax] = settings.targetBacklog;
  if (actionable >= settings.maxActionable) return null;
  if (actionable <= 0) return uniform(settings.emptyQueueIntervalSec, rand);
  const normal = uniform(settings.normalIntervalSec, rand);
  if (actionable < targetMin) return normal * (0.5 + 0.5 * (actionable / targetMin));
  if (actionable <= targetMax) return normal;
  const span = Math.max(1, settings.maxActionable - targetMax);
  return normal * (1 + 1.5 * Math.min(1, (actionable - targetMax) / span));
}

function pair(v: unknown, fallback: [number, number]): [number, number] {
  if (!Array.isArray(v) || v.length !== 2) return fallback;
  const [a, b] = v.map(Number);
  return Number.isFinite(a) && Number.isFinite(b) ? [a, b] : fallback;
}

/** Merges stored overrides onto the defaults (unknown/malformed values fall back). */
export function resolveWorkloadConfig(json: string | null | undefined): Record<Difficulty, WorkloadSettings> {
  let stored: Partial<Record<Difficulty, Partial<WorkloadSettings>>> = {};
  try {
    stored = json ? JSON.parse(json) : {};
  } catch {
    stored = {};
  }
  const out = {} as Record<Difficulty, WorkloadSettings>;
  for (const d of DIFFICULTIES) {
    const base = DEFAULT_WORKLOAD[d];
    const o = stored[d] ?? {};
    out[d] = {
      initialTickets: Number.isFinite(Number(o.initialTickets)) ? Number(o.initialTickets) : base.initialTickets,
      normalIntervalSec: pair(o.normalIntervalSec, base.normalIntervalSec),
      emptyQueueIntervalSec: pair(o.emptyQueueIntervalSec, base.emptyQueueIntervalSec),
      targetBacklog: pair(o.targetBacklog, base.targetBacklog),
      maxActionable: Number.isFinite(Number(o.maxActionable)) ? Number(o.maxActionable) : base.maxActionable,
      tierWeights: { ...base.tierWeights, ...(o.tierWeights ?? {}) },
      replyDelaySec: pair(o.replyDelaySec, base.replyDelaySec),
    };
  }
  return out;
}

/** Returns an error message, or null when the settings are usable. */
export function validateWorkloadSettings(s: WorkloadSettings): string | null {
  const { minIntervalSec, maxIntervalSec, maxInitial, maxActionable } = WORKLOAD_LIMITS;
  for (const [name, [a, b]] of [
    ["Normal interval", s.normalIntervalSec],
    ["Empty-queue interval", s.emptyQueueIntervalSec],
  ] as const) {
    if (a < minIntervalSec || b > maxIntervalSec || a > b) return `${name} must be between ${minIntervalSec}s and ${maxIntervalSec}s, with min ≤ max.`;
  }
  const [ra, rb] = s.replyDelaySec;
  if (ra < WORKLOAD_LIMITS.minReplySec || rb > WORKLOAD_LIMITS.maxReplySec || ra > rb) return `Employee reply delay must be between ${WORKLOAD_LIMITS.minReplySec}s and ${WORKLOAD_LIMITS.maxReplySec}s, with min ≤ max.`;
  if (s.initialTickets < 0 || s.initialTickets > maxInitial) return `Initial tickets must be between 0 and ${maxInitial}.`;
  if (s.targetBacklog[0] < 0 || s.targetBacklog[0] > s.targetBacklog[1]) return "Target backlog min must be ≤ max.";
  if (s.maxActionable < 1 || s.maxActionable > maxActionable) return `Backlog cap must be between 1 and ${maxActionable}.`;
  if (s.maxActionable <= s.targetBacklog[1]) return "Backlog cap must be above the target backlog maximum.";
  const weights = Object.values(s.tierWeights);
  if (weights.some((w) => w < 0) || weights.every((w) => w === 0)) return "Tier weights must be non-negative and not all zero.";
  return null;
}
