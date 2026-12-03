import type { Employee, Operator, Prisma } from "@prisma/client";
import type { Rng } from "@/lib/rng";
import type { ScenarioTier } from "@/lib/workload";

export type Tx = Prisma.TransactionClient;
export type Priority = "P1" | "P2" | "P3" | "P4";

export interface ScenarioContext {
  tx: Tx;
  rng: Rng;
  /** Ids of employees/devices/printers/shares/assets already involved in an unresolved
   * ticket — never reused, so two open tickets never fight over the same resource. */
  busy: Set<string>;
  now: Date;
  actor: Operator;
}

export interface ScenarioTicket {
  type: "INC" | "REQ";
  shortDescription: string;
  description: string;
  category: string;
  subcategory: string;
  priority: Priority;
  impact: string;
  urgency: string;
  requestingEmployeeId: string;
  affectedDeviceId?: string;
  affectedAssetId?: string;
  source: string;
  employeeVoiceComment: string;
  monitoringNote?: string;
  resolutionCheck: string;
}

export interface BuiltScenario {
  /** The affected resource ids (employeeId, deviceId, appId, shareId, printerId, ...).
   * Stored on the ticket as scenarioDataJson; the resolutionCheck references the same ids. */
  data: Record<string, string>;
  ticket: ScenarioTicket;
}

/**
 * One supported ticket type. `create` runs inside the generation transaction: it picks
 * resources that are currently healthy (and not busy), applies the fault or confirms the
 * unmet request, and describes the ticket. Returning null means "no eligible resources
 * right now"; the engine then tries another scenario. The engine separately proves the
 * fault is real by running the resolution check inside the same transaction and
 * rolling everything back if it already passes.
 */
export interface ScenarioDefinition {
  id: string;
  title: string;
  category: string;
  tier: ScenarioTier;
  /** Needs more than one fix (or more than one console) to resolve. */
  multiStep: boolean;
  /** A quick fix (unlock, password reset, simple deploy) — kept common on every difficulty. */
  quick: boolean;
  weight: number;
  /** Consoles that can be used to diagnose and fix it. */
  consoles: string[];
  rootCause: string;
  /** Scenarios sharing a family report the same symptom from different root causes. */
  symptom?: string;
  /** Own three-level hints, built from the ticket's resources. Otherwise built per check kind. */
  guide?: (data: Record<string, string>) => Promise<ScenarioGuide> | ScenarioGuide;
  /** What the employee sees, for conversations. Otherwise built per check kind. */
  view?: (data: Record<string, string>) => Promise<ScenarioView> | ScenarioView;
  /** Every legitimate way to resolve it (all are accepted by the validator). */
  resolutionPaths: string[];
  /** How the ticket reads before placeholders are filled (the Knowledge Base uses it). */
  summary?: { short: string; description: string; subcategory: string };
  create(ctx: ScenarioContext): Promise<BuiltScenario | null>;
}

export interface ScenarioGuide {
  direction: string;
  rootCause: string;
  affected: { label: string; value: string }[];
  tool: { appId: string; name: string };
  diagnosis: string[];
  fix: string[];
  powershell: string[];
  verify: string[];
  kbTitle?: string;
  note?: string;
}

export interface ScenarioView {
  now: string;
  fixedLine: string;
  retryAction: string;
  error?: string | null;
  app?: string | null;
}

export type { Employee };
