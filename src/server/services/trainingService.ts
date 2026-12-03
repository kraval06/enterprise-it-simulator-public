import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { validateResolution } from "@/server/services/ticketService";
import type { Operator } from "@prisma/client";

export async function startAttempt(scenarioId: string, actor: Operator) {
  const scenario = await prisma.trainingScenario.findUniqueOrThrow({ where: { id: scenarioId } });
  const attempt = await prisma.trainingAttempt.create({
    data: { scenarioId, operatorId: actor.id, ticketId: scenario.relatedTicketId },
  });
  await logAudit({ actor, action: "TRAINING_ATTEMPT_STARTED", targetType: "TrainingScenario", targetId: scenarioId, details: `${actor.displayName} started "${scenario.title}"` });
  return attempt;
}

interface RubricCheck {
  label: string;
  passed: boolean;
  weight: number;
  detail: string;
}

/**
 * Simple checklist-based scoring, deliberately not a complex heuristic/ML system
 * (per the project's own guidance): did the technician actually fix the real root
 * cause (reuses the exact same validateResolution() the Service Desk itself enforces
 * — not a separate judgment), did they document work notes, did they avoid leaving the
 * ticket reopened. No artificial restriction on *how* they got there — any legitimate
 * fix that satisfies the ticket's resolutionCheck counts.
 */
export async function completeAttempt(attemptId: string, actor: Operator) {
  const attempt = await prisma.trainingAttempt.findUniqueOrThrow({ where: { id: attemptId }, include: { scenario: true } });
  if (attempt.operatorId !== actor.id && actor.role !== "ADMIN") {
    throw new Error("You can only complete your own training attempts.");
  }
  if (attempt.completedAt) {
    throw new Error("This attempt has already been completed.");
  }

  const checks: RubricCheck[] = [];

  if (!attempt.ticketId) {
    checks.push({ label: "Root cause resolved", passed: false, weight: 100, detail: "No ticket is linked to this scenario; cannot evaluate automatically." });
  } else {
    const ticket = await prisma.ticket.findUnique({ where: { id: attempt.ticketId }, include: { comments: true } });
    if (!ticket) {
      checks.push({ label: "Root cause resolved", passed: false, weight: 100, detail: "The linked ticket no longer exists." });
    } else {
      const resolution = await validateResolution(ticket.resolutionCheck);
      const rootCauseResolved = ticket.resolutionVerified && resolution.ok;
      checks.push({
        label: "Resolved the real root cause",
        passed: rootCauseResolved,
        weight: 50,
        detail: rootCauseResolved ? "Ticket's resolution check passed and the ticket was marked Resolved." : `Not yet resolved: ${resolution.reason}`,
      });

      const hasWorkNotes = ticket.comments.length > 0;
      checks.push({
        label: "Documented work notes",
        passed: hasWorkNotes,
        weight: 30,
        detail: hasWorkNotes ? `${ticket.comments.length} work note(s) recorded.` : "No work notes were added to the ticket.",
      });

      const notReopened = ticket.status !== "REOPENED";
      checks.push({
        label: "Did not leave the ticket reopened",
        passed: notReopened,
        weight: 20,
        detail: notReopened ? "Ticket was not reopened." : "Ticket is currently in a Reopened state.",
      });
    }
  }

  const score = checks.reduce((sum, c) => sum + (c.passed ? c.weight : 0), 0);
  const passed = score >= 70;

  const completed = await prisma.trainingAttempt.update({
    where: { id: attemptId },
    data: { completedAt: new Date(), score, passed, rubricNotes: JSON.stringify(checks) },
  });

  await logAudit({
    actor,
    action: "TRAINING_ATTEMPT_COMPLETED",
    targetType: "TrainingScenario",
    targetId: attempt.scenarioId,
    details: `${actor.displayName} scored ${score}/100 on "${attempt.scenario.title}" (${passed ? "passed" : "did not pass"})`,
  });

  return { attempt: completed, checks };
}
