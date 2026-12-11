import { prisma } from "@/lib/prisma";
import { splitCheck } from "@/server/services/resolutionValidator";
import { getScenario } from "@/server/scenarios/definitions";
import { AUTOMATION_USERNAME } from "@/lib/automationIdentity";
import type { Prisma } from "@prisma/client";

type Db = Prisma.TransactionClient | typeof prisma;

/**
 * Resolution notes and attribution. Every Resolved ticket carries notes:
 *  - automatic resolution: a factual note built ONLY from what was recorded — the
 *    conditions the validator saw pass, the audited actions that touched the ticket's
 *    resources (who did what, when), and the scenario's root cause where one exists.
 *    If no corrective action was audited, the note says so instead of inventing one;
 *  - manual resolution: the technician's own cause / action / verification.
 * Attribution keeps four people apart: the assignee (Ticket.assignedTechnicianId), who
 * performed the fix (correctiveAction*, from the audit log; null when unknown), who wrote
 * the notes (resolutionNotesBy), and who changed the status (resolvedBy*; SYSTEM for the
 * validator, AUTOMATION for the Automated Support workflow — never a made-up human).
 * The automation identity's audited operations count as corrective actions (it really
 * performed them); other system actors (generator, monitor) never do.
 */

export const SYSTEM_RESOLVER = "Resolution Monitor (automatic validation)";

/** Audit actions that look at or connect to something without changing it. */
const NON_CORRECTIVE = new Set([
  "REMOTE_SESSION_CONNECT", "REMOTE_SESSION_DISCONNECT", "REMOTE_SESSION_DENIED", "HINT_REVEALED", "PERMISSION_DENIED",
  "HARDWARE_DIAGNOSTICS", "DEVICE_HARDWARE_SCAN", "WINDOWS_UPDATE_SCAN", "CREATE_TICKET", "PORTAL_COMMENT", "PORTAL_TICKET_INTAKE",
  "TICKET_STATUS_CHANGE", "AUTOMATION_STARTED", "AUTOMATION_FAILED", "AUTOMATION_TAKEN_OVER", "AUTOMATION_SUCCEEDED", "TICKET_AUTO_RESOLVED", "TICKET_AUTO_REOPENED", "TICKET_AUTO_CLOSED", "TICKET_AUTO_UNASSIGNED", "TICKET_REOPENED_BY_REQUESTER",
]);

export interface CorrectiveAction {
  at: Date;
  actorId: string | null;
  actorName: string;
  action: string;
  details: string | null;
}

/** Ids of everything the ticket is about: check arguments, scenario data, device and asset. */
export function ticketResourceIds(t: { resolutionCheck: string | null; scenarioDataJson: string | null; affectedDeviceId: string | null; affectedAssetId: string | null }) {
  const ids = new Set<string>();
  if (t.resolutionCheck) for (const c of splitCheck(t.resolutionCheck)) c.args.forEach((a) => a.length >= 20 && ids.add(a));
  if (t.scenarioDataJson) {
    try {
      Object.values(JSON.parse(t.scenarioDataJson) as Record<string, unknown>).forEach((v) => typeof v === "string" && v.length >= 20 && ids.add(v));
    } catch {
      // malformed metadata: no ids from it
    }
  }
  if (t.affectedDeviceId) ids.add(t.affectedDeviceId);
  if (t.affectedAssetId) ids.add(t.affectedAssetId);
  return [...ids];
}

/**
 * Successful, state-changing audited actions by real operators on the ticket's resources
 * between `since` and `until`, newest first. System actors (the generator applying the
 * fault, the lifecycle monitor) are excluded.
 */
export async function correctiveActionsFor(t: Parameters<typeof ticketResourceIds>[0], since: Date, until: Date, db: Db = prisma): Promise<CorrectiveAction[]> {
  const ids = ticketResourceIds(t);
  if (!ids.length) return [];
  const rows = await db.auditEvent.findMany({
    // Look-only actions are left out in the query, before the limit: any number of them after
    // the fix must not push the fix itself out of the newest 25.
    where: { success: true, action: { notIn: [...NON_CORRECTIVE] }, timestamp: { gte: since, lte: until }, OR: [{ targetId: { in: ids } }, { relatedId: { in: ids } }], actor: { is: { OR: [{ isSystem: false }, { username: AUTOMATION_USERNAME }] } } },
    orderBy: { timestamp: "desc" },
    take: 25,
    select: { timestamp: true, actorId: true, actorName: true, action: true, details: true },
  });
  return rows.map((r) => ({ at: r.timestamp, actorId: r.actorId, actorName: r.actorName, action: r.action, details: r.details }));
}

const human = (action: string) => action.replaceAll("_", " ").toLowerCase();

/** The factual note for an automatic resolution. */
export function automaticResolutionNote(input: { scenarioId: string | null; satisfied: string[]; actions: CorrectiveAction[]; at: Date }) {
  const scenario = input.scenarioId ? getScenario(input.scenarioId) : undefined;
  const lines: string[] = [];
  lines.push(`Cause: ${scenario ? scenario.rootCause : "not recorded for this ticket (no scenario metadata)."}`);
  if (input.actions.length) {
    const shown = input.actions.slice(0, 3).reverse();
    lines.push(`Action taken: ${shown.map((a) => `${a.actorName} — ${human(a.action)}${a.details ? ` (${a.details})` : ""} at ${a.at.toISOString().slice(11, 19)} UTC`).join("; ")}.`);
  } else {
    lines.push("Action taken: no corrective action was recorded in the audit log for this ticket's resources; the fixed state was observed by the validator.");
  }
  lines.push(`Verification: automated validation passed at ${input.at.toISOString().slice(11, 19)} UTC — ${input.satisfied.join(" ")}`);
  return lines.join("\n");
}

export interface ManualResolution {
  cause?: string | null;
  causeUnknown?: boolean;
  action?: string | null;
  verification?: string | null;
}

export class ResolutionNotesError extends Error {}

/**
 * Builds a technician's notes from structured parts (or validates free text). Requires a
 * real action and verification; the cause may be marked unknown, which is recorded as such.
 */
export function composeManualNotes(input: ManualResolution | string | null | undefined): string | null {
  if (input === null || input === undefined) return null;
  if (typeof input === "string") {
    const text = input.trim();
    if (!text) return null;
    if (text.length < 20) throw new ResolutionNotesError("Resolution notes are too short — say what was done and how the fix was verified.");
    return text;
  }
  const action = input.action?.trim() ?? "";
  const verification = input.verification?.trim() ?? "";
  const cause = input.causeUnknown ? "" : input.cause?.trim() ?? "";
  if (!action && !verification && !cause) return null;
  if (action.length < 10) throw new ResolutionNotesError("Describe the action performed (at least 10 characters).");
  if (verification.length < 5) throw new ResolutionNotesError("Describe how the fix was verified (at least 5 characters).");
  if (!input.causeUnknown && cause.length < 3) throw new ResolutionNotesError("Enter the cause, or mark it as unknown.");
  return `Cause: ${input.causeUnknown ? "Unknown — root cause not determined." : cause}\nAction taken: ${action}\nVerification: ${verification}`;
}

/** When the current attempt started: creation, or the latest reopen. */
export async function workStartedAt(ticketId: string, createdAt: Date, db: Db = prisma) {
  const reopened = await db.ticketActivity.findFirst({ where: { ticketId, action: { in: ["AUTO_REOPENED", "REOPENED_BY_REQUESTER"] } }, orderBy: { timestamp: "desc" }, select: { timestamp: true } });
  return reopened?.timestamp ?? createdAt;
}

/** Ticket fields to clear when a resolution no longer stands (the old notes go to the activity log). */
export const CLEARED_RESOLUTION = {
  resolutionNotes: null,
  resolvedByType: null,
  resolvedByName: null,
  resolvedByOperatorId: null,
  correctiveActionByName: null,
  correctiveActionById: null,
  resolutionNotesBy: null,
} satisfies Prisma.TicketUpdateInput;
