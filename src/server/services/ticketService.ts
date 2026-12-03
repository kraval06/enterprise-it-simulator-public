import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { nextTicketNumber } from "@/server/services/idGenerator";
import { validateResolution } from "@/server/services/resolutionValidator";
import { automaticResolutionNote, CLEARED_RESOLUTION, composeManualNotes, correctiveActionsFor, ResolutionNotesError, SYSTEM_RESOLVER, workStartedAt, type ManualResolution } from "@/server/services/ticketResolutionService";
import type { Operator, Prisma, TicketStatus } from "@prisma/client";

export { ResolutionNotesError } from "@/server/services/ticketResolutionService";

export { validateResolution } from "@/server/services/resolutionValidator";

export async function addActivity(ticketId: string, actor: string, action: string, details?: string) {
  return prisma.ticketActivity.create({
    data: { ticketId, actor, action, details },
  });
}

export async function createTicket(
  input: {
    type: "INC" | "REQ";
    shortDescription: string;
    description: string;
    category: string;
    subcategory?: string;
    priority: "P1" | "P2" | "P3" | "P4";
    impact: string;
    urgency: string;
    requestingEmployeeId: string;
    affectedDeviceId?: string;
    affectedAssetId?: string;
    location?: string;
    resolutionCheck?: string;
    slaHours: number;
    source?: string;
    sessionId?: string | null;
  },
  actor: Operator
) {
  const number = await nextTicketNumber(input.type);
  const ticket = await prisma.ticket.create({
    data: {
      number,
      type: input.type,
      shortDescription: input.shortDescription,
      description: input.description,
      category: input.category,
      subcategory: input.subcategory,
      priority: input.priority,
      impact: input.impact,
      urgency: input.urgency,
      requestingEmployeeId: input.requestingEmployeeId,
      affectedDeviceId: input.affectedDeviceId,
      affectedAssetId: input.affectedAssetId,
      location: input.location,
      resolutionCheck: input.resolutionCheck,
      slaDeadline: new Date(Date.now() + input.slaHours * 60 * 60 * 1000),
      source: input.source ?? "MANUAL",
      sessionId: input.sessionId ?? null,
    },
  });
  await addActivity(ticket.id, actor.displayName, "CREATED", `Ticket ${number} created`);
  await logAudit({ actor, action: "CREATE_TICKET", targetType: "Ticket", targetId: ticket.id, details: number });
  return ticket;
}

export async function assignTicket(id: string, technicianId: string | null, actor: Operator) {
  if (technicianId) {
    const tech = await prisma.operator.findUnique({ where: { id: technicianId } });
    if (!tech || tech.role === "EMPLOYEE" || tech.isSystem || tech.deletedAt || tech.disabledAt) throw new Error("Tickets can only be assigned to an active technician or administrator.");
  }
  const ticket = await prisma.ticket.update({
    where: { id },
    data: {
      assignedTechnicianId: technicianId,
      status: technicianId ? "ASSIGNED" : "NEW",
    },
    include: { assignedTechnician: { select: { id: true, displayName: true } } },
  });
  await addActivity(
    id,
    actor.displayName,
    "ASSIGNED",
    technicianId ? `Assigned to ${ticket.assignedTechnician?.displayName}` : "Unassigned"
  );
  // A person assigning (or unassigning) a ticket Automated Support is working is a
  // takeover: the run stops before its next change and hands over its findings.
  const run = await prisma.automationRun.findUnique({ where: { ticketId: id }, select: { status: true } });
  if (run && (run.status === "QUEUED" || run.status === "RUNNING") && !actor.isSystem) {
    const { takeOverAutomation } = await import("@/server/services/automationService");
    const assignee = technicianId ? await prisma.operator.findUniqueOrThrow({ where: { id: technicianId } }) : actor;
    await takeOverAutomation(id, actor, { assignTo: assignee, alreadyAssigned: true, returnedToQueue: !technicianId }).catch(() => undefined);
  }
  return ticket;
}

export async function addComment(
  id: string,
  input: { authorType: "TECHNICIAN" | "EMPLOYEE" | "SYSTEM"; authorName: string; body: string; visibility: "INTERNAL" | "CUSTOMER" },
  actor: Operator
) {
  const comment = await prisma.ticketComment.create({
    data: { ticketId: id, ...input },
  });
  await addActivity(id, actor.displayName, "COMMENT_ADDED", input.visibility === "INTERNAL" ? "Work note added" : "Customer comment added");
  return comment;
}

/**
 * Manual status change. Resolving runs the same validator the automatic lifecycle uses
 * and records the attempt (failed attempts count against session accuracy); Closing an
 * automated ticket also requires its check to pass — a ticket can never be closed over a
 * fault that still exists. A RESOLVED ticket gets the same 60-second automatic closure
 * whether it was resolved by hand or automatically; moving it anywhere else cancels it.
 *
 * Resolution notes: a manually triaged ticket (no validator) can't be Resolved or Closed
 * without the technician's notes (cause — or "unknown" — action, verification). A
 * validator-backed ticket resolved by hand takes the technician's notes, or, if none are
 * given, the factual validator note (ticketResolutionService). Attribution records who
 * changed the status and, from the audit log, who actually performed the fix.
 */
export async function changeStatus(id: string, status: TicketStatus, actor: Operator, resolution?: string | ManualResolution) {
  const ticket = await prisma.ticket.findUniqueOrThrow({ where: { id } });
  if (ticket.archived) throw new Error("Archived tickets are read-only.");
  // Approval is a decision by the share owner (or an administrator's recorded override),
  // never a status edit: a ticket can't be moved into or out of Pending Approval by hand.
  if (status === "PENDING_APPROVAL" && ticket.status !== "PENDING_APPROVAL") throw new Error("Pending Approval is set by the access request workflow, not by hand.");
  if (ticket.status === "PENDING_APPROVAL" && status !== "PENDING_APPROVAL") {
    await logAudit({ actor, action: "TICKET_STATUS_CHANGE", targetType: "Ticket", targetId: id, success: false, details: `${ticket.number}: refused PENDING_APPROVAL -> ${status} (approval required)` });
    throw new Error("This request is waiting for approval. The share owner (or an administrator, with a reason) must approve or deny it in the Access Request panel; changing the status doesn't approve it.");
  }
  const manualNotes = composeManualNotes(resolution);
  const resolving = status === "RESOLVED" && ticket.status !== "RESOLVED";
  const closingWithoutNotes = status === "CLOSED" && !ticket.resolutionNotes;
  if ((resolving || closingWithoutNotes) && !ticket.resolutionCheck && !manualNotes) {
    throw new ResolutionNotesError(`Cannot ${status === "RESOLVED" ? "resolve" : "close"} ticket: this ticket is manually triaged, so resolution notes are required — record the cause (or that it is unknown), the action performed, and how the fix was verified.`);
  }

  let satisfied: string[] = [];
  if (status === "RESOLVED" || (status === "CLOSED" && ticket.resolutionCheck)) {
    const check = await validateResolution(ticket.resolutionCheck);
    if (status === "RESOLVED") {
      await prisma.resolutionAttempt.create({
        data: { ticketId: id, sessionId: ticket.sessionId, success: check.ok, automatic: false, reason: check.reason, actorName: actor.displayName },
      });
    }
    if (!check.ok) {
      throw new Error(`Cannot ${status === "RESOLVED" ? "resolve" : "close"} ticket: ${check.reason}`);
    }
    satisfied = check.conditions.map((c) => c.reason);
    if (status === "RESOLVED") await addActivity(id, actor.displayName, "RESOLUTION_VERIFIED", check.reason);
  }

  const now = new Date();
  let attribution: Prisma.TicketUpdateInput = {};
  if (resolving || (closingWithoutNotes && status === "CLOSED")) {
    const actions = await correctiveActionsFor(ticket, await workStartedAt(id, ticket.createdAt), now);
    const fixer = actions[0] ?? null;
    const notes = manualNotes ?? automaticResolutionNote({ scenarioId: ticket.scenarioId, satisfied, actions, at: now });
    attribution = {
      resolutionNotes: notes,
      resolutionNotesBy: manualNotes ? actor.displayName : `${SYSTEM_RESOLVER}, on ${actor.displayName}'s resolve`,
      resolvedByType: "TECHNICIAN",
      resolvedByName: actor.displayName,
      resolvedByOperatorId: actor.id,
      correctiveActionByName: fixer?.actorName ?? null,
      correctiveActionById: fixer?.actorId ?? null,
      autoResolveSuspended: false,
    };
  } else if (status === "RESOLVED" && manualNotes) {
    attribution = { resolutionNotes: manualNotes, resolutionNotesBy: actor.displayName };
  } else if (status !== "RESOLVED" && status !== "CLOSED" && ticket.status === "RESOLVED") {
    attribution = CLEARED_RESOLUTION;
    if (ticket.resolutionNotes) await addActivity(id, actor.displayName, "RESOLUTION_WITHDRAWN", `Previous resolution notes (no longer valid):\n${ticket.resolutionNotes}`);
  }

  const updated = await prisma.ticket.update({
    where: { id },
    data: {
      status,
      resolutionVerified: status === "RESOLVED" ? true : status === "REOPENED" ? false : ticket.resolutionVerified,
      resolvedAt: status === "RESOLVED" ? now : status === "REOPENED" ? null : ticket.resolvedAt,
      closedAt: status === "CLOSED" ? now : ticket.closedAt,
      autoCloseAt: status === "RESOLVED" ? new Date(now.getTime() + 60_000) : null,
      reopenCount: status === "REOPENED" && ticket.status !== "REOPENED" ? { increment: 1 } : undefined,
      ...attribution,
    },
  });

  await addActivity(id, actor.displayName, "STATUS_CHANGED", `Status -> ${status}${attribution.resolutionNotes && manualNotes ? " (resolution notes recorded)" : ""}`);
  await logAudit({ actor, action: "TICKET_STATUS_CHANGE", targetType: "Ticket", targetId: id, details: `${ticket.status} -> ${status}` });
  return updated;
}
