import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { AUTOMATION_NAME } from "@/lib/automationIdentity";
import { splitCheck, validateResolution } from "@/server/services/resolutionValidator";
import { connectRemoteSession } from "@/server/services/remoteAccessService";
import { ensureAutomationOperator } from "@/server/services/systemOperator";
import { recordEvent, type EventInput } from "@/server/services/ticketEventService";
import { correctiveActionsFor, ticketResourceIds } from "@/server/services/ticketResolutionService";
import { resolveAfterAutomation } from "@/server/services/ticketLifecycleService";
import { FIX_ORDER, NothingToChange, playbookFor, topicOf } from "@/server/automation/playbooks";
import type { AutomationRun, Operator, Ticket } from "@prisma/client";

/**
 * Automated Support — a server-side virtual technician for portal tickets.
 *
 * A run is a persisted plan of steps (start → connect → inspect each condition → identify
 * → fix each failing condition → verify). The executor (runAutomation, every second from
 * the scheduler; tests call it with a clock) performs at most ONE step per run per tick:
 *
 *  - claim: a conditional update on (id, stepIndex, unlocked) sets a lock token, so a step
 *    is only ever executed by one worker; a crash leaves the lock to expire (LOCK_MS) and
 *    the step is retried — every step is idempotent (events have dedupe keys, fixes
 *    re-check their condition first);
 *  - retries are bounded (MAX_STEP_ATTEMPTS), then the run fails to a human;
 *  - before any change, the run re-checks that it still owns the ticket (a technician may
 *    have taken over) and that the ticket is still open;
 *  - fixes go through the same services a technician uses (playbooks.ts), as the
 *    "Automated Support" identity, so every change is audited and attributable;
 *  - the existing validator decides success; resolution goes through the lifecycle
 *    service's own transition (resolveAfterAutomation) — no second resolution engine.
 *
 * Steps are spaced by MRTA_AUTOMATION_STEP_MS (default 2.5 s) so the employee can follow
 * along; a fix's start and completion happen in the same step (no padding around real
 * work). Nothing runs while the server is stopped; runs resume where they left off.
 */

export const MAX_STEP_ATTEMPTS = 3;
const LOCK_MS = 60_000;
const RETRY_MS = 5_000;
const ACTIVE = ["QUEUED", "RUNNING"];
const OPEN = ["NEW", "ASSIGNED", "IN_PROGRESS", "REOPENED", "PENDING_USER", "PENDING_VENDOR", "PENDING_APPROVAL"];

export const automationEnabled = () => process.env.MRTA_AUTOMATION_ENABLED !== "false";
export function stepDelayMs() {
  const v = Number(process.env.MRTA_AUTOMATION_STEP_MS);
  return process.env.MRTA_AUTOMATION_STEP_MS !== undefined && Number.isFinite(v) && v >= 0 ? v : 2500;
}

export class AutomationError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

type Condition = { kind: string; args: string[] };
type Step = { type: "start" } | { type: "connect"; deviceId: string } | { type: "inspect"; c: number } | { type: "identify" } | { type: "fix"; c: number } | { type: "verify" };
export interface Plan {
  conditions: Condition[];
  steps: Step[];
}
interface Finding {
  at: string;
  condition: number;
  text: string;
  internal: string;
  diagnostic?: string | null;
}
interface Action {
  at: string;
  text: string;
  ok: boolean;
  internal?: string;
}

const condString = (c: Condition) => `${c.kind}:${c.args.join(":")}`;

export type Eligibility = { ok: true; plan: Plan; workflow: string } | { ok: false; code: "DISABLED" | "NOT_PORTAL" | "MANUAL" | "LINKED" | "SUSPENDED" | "UNSUPPORTED" | "UNAUTHORIZED" | "BUSY"; reason: string };

/** Whether Automated Support may work this ticket, and the plan if so. Read-only. */
export async function automationEligibility(t: Ticket): Promise<Eligibility> {
  if (!automationEnabled()) return { ok: false, code: "DISABLED", reason: "Automated Support is turned off (MRTA_AUTOMATION_ENABLED=false)." };
  if (t.source !== "PORTAL") return { ok: false, code: "NOT_PORTAL", reason: "Only employee portal tickets are handled automatically." };
  if (!t.resolutionCheck) return { ok: false, code: "MANUAL", reason: "Manual triage: no simulated fault or validator is attached." };
  if (t.intakeMatch === "EXISTING_FAULT") return { ok: false, code: "LINKED", reason: "Linked to a fault that is already on another open ticket; it resolves when that one is fixed." };
  if (t.autoResolveSuspended) return { ok: false, code: "SUSPENDED", reason: "The requester reopened this ticket although the check passes." };
  const conditions = splitCheck(t.resolutionCheck);
  const unsupported = [...new Set(conditions.filter((c) => !playbookFor(c.kind)).map((c) => c.kind))];
  if (unsupported.length) return { ok: false, code: "UNSUPPORTED", reason: `No automated workflow for: ${unsupported.join(", ")}.` };
  for (const c of conditions) {
    const why = await playbookFor(c.kind)!.authorize?.(c.args);
    if (why) return { ok: false, code: "UNAUTHORIZED", reason: `Not automated because ${why}.` };
  }
  // One automated repair per resource at a time.
  const mine = new Set(ticketResourceIds(t));
  const others = await prisma.automationRun.findMany({ where: { status: { in: ACTIVE }, ticketId: { not: t.id } }, include: { ticket: true } });
  if (others.some((r) => ticketResourceIds(r.ticket).some((id) => mine.has(id)))) return { ok: false, code: "BUSY", reason: "Another automated repair is already working on the same computer or account." };

  const devices: string[] = [];
  for (const c of conditions) {
    const d = await playbookFor(c.kind)!.device(c.args);
    if (d && !devices.includes(d)) devices.push(d);
  }
  const fixOrder = conditions.map((_, i) => i).sort((a, b) => FIX_ORDER(conditions[a].kind) - FIX_ORDER(conditions[b].kind));
  const steps: Step[] = [{ type: "start" }, ...devices.map((deviceId) => ({ type: "connect" as const, deviceId })), ...conditions.map((_, c) => ({ type: "inspect" as const, c })), { type: "identify" }, ...fixOrder.map((c) => ({ type: "fix" as const, c })), { type: "verify" }];
  const workflow = [...new Set(conditions.map((c) => topicOf(c.kind, c.args)))].join(" / ");
  return { ok: true, plan: { conditions, steps }, workflow };
}

/**
 * Called after a portal ticket is created. Starts a run when the ticket qualifies;
 * otherwise records (once) why it waits for a technician. Never creates a second run for
 * a ticket (AutomationRun.ticketId is unique).
 */
export async function queueAutomation(ticketId: string, now: Date = new Date()) {
  const t = await prisma.ticket.findUniqueOrThrow({ where: { id: ticketId } });
  const existing = await prisma.automationRun.findUnique({ where: { ticketId } });
  if (existing) return existing;
  const e = await automationEligibility(t);
  if (!e.ok) {
    if (e.code !== "NOT_PORTAL") {
      await recordEvent({
        ticketId,
        at: now,
        category: "STATUS_CHANGED",
        description: e.code === "LINKED" ? "IT is already working on this same problem. Your ticket will update automatically when it's fixed." : "This issue needs a technician to review it. Your ticket is waiting in the Service Desk queue.",
        detail: `Not automated — ${e.reason}`,
        actorType: "SYSTEM",
        actorName: "Service Desk",
        outcome: "INFO",
        source: "AUTOMATION",
        dedupeKey: `noauto:${ticketId}`,
      });
    }
    return null;
  }
  const op = await ensureAutomationOperator();
  let run: AutomationRun;
  try {
    run = await prisma.automationRun.create({ data: { ticketId, workflow: e.workflow, planJson: JSON.stringify(e.plan), nextStepAt: now } });
  } catch (err) {
    if ((err as { code?: string }).code === "P2002") return prisma.automationRun.findUnique({ where: { ticketId } });
    throw err;
  }
  await recordEvent({ ticketId, at: now, category: "STATUS_CHANGED", description: `Your issue matches a ${e.workflow} problem IT can troubleshoot automatically. ${AUTOMATION_NAME} will start shortly.`, detail: `Automation queued: ${e.plan.steps.length} steps (${e.plan.conditions.map((c) => c.kind).join(", ")})`, actorType: "AUTOMATION", actorName: AUTOMATION_NAME, outcome: "INFO", source: "AUTOMATION", dedupeKey: `run:${run.id}:queued` });
  await logAudit({ actor: op, action: "AUTOMATION_QUEUED", targetType: "Ticket", targetId: ticketId, details: `${t.number}: ${e.workflow} workflow queued` });
  return run;
}

// ---- executor -------------------------------------------------------------------------

const globalForAutomation = globalThis as unknown as { __mrtaAutomationChain?: Promise<unknown> };

/** Executes every due step (one per run). Serialized within the process; locks across processes. */
export function runAutomation(now: () => Date = () => new Date()): Promise<number> {
  const previous = globalForAutomation.__mrtaAutomationChain ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(() => tick(now()));
  globalForAutomation.__mrtaAutomationChain = next.catch(() => undefined);
  return next;
}

async function tick(now: Date) {
  const due = await prisma.automationRun.findMany({
    where: { status: { in: ACTIVE }, nextStepAt: { lte: now }, OR: [{ lockedUntil: null }, { lockedUntil: { lt: now } }] },
    orderBy: { nextStepAt: "asc" },
    take: 10,
  });
  let n = 0;
  for (const run of due) if (await advance(run, now)) n++;
  return n;
}

class StopRun extends Error {}

class RunContext {
  findings: Finding[];
  actions: Action[];
  plan: Plan;
  private n = 0;
  constructor(
    public run: AutomationRun,
    public token: string,
    public now: Date,
    public op: Operator
  ) {
    this.plan = JSON.parse(run.planJson);
    this.findings = JSON.parse(run.findingsJson);
    this.actions = JSON.parse(run.actionsJson);
  }
  /** An automation event for this step (idempotent across retries of the same step). */
  event(e: Omit<EventInput, "ticketId" | "source" | "dedupeKey" | "actorType" | "actorName">) {
    return recordEvent({ ...e, at: e.at ?? this.now, ticketId: this.run.ticketId, actorType: "AUTOMATION", actorName: AUTOMATION_NAME, source: "AUTOMATION", dedupeKey: `run:${this.run.id}:s${this.run.stepIndex}:${this.n++}` });
  }
  get progress() {
    return { findingsJson: JSON.stringify(this.findings), actionsJson: JSON.stringify(this.actions) };
  }
}

async function advance(run: AutomationRun, now: Date) {
  const token = randomUUID();
  const { count } = await prisma.automationRun.updateMany({
    where: { id: run.id, stepIndex: run.stepIndex, status: { in: ACTIVE }, OR: [{ lockedUntil: null }, { lockedUntil: { lt: now } }] },
    data: { lockToken: token, lockedUntil: new Date(now.getTime() + LOCK_MS), attempts: { increment: 1 }, status: "RUNNING", startedAt: run.startedAt ?? now },
  });
  if (!count) return false; // another worker has it
  const ctx = new RunContext({ ...run, status: "RUNNING", attempts: run.attempts + 1 }, token, now, await ensureAutomationOperator());
  const step = ctx.plan.steps[run.stepIndex];
  if (!step) {
    await failRun(ctx, "The workflow ran out of steps without verifying the fix.");
    return true;
  }
  if (run.attempts + 1 > MAX_STEP_ATTEMPTS) {
    await failRun(ctx, `Step ${run.stepIndex + 1} (${step.type}) failed ${MAX_STEP_ATTEMPTS} times${run.failureReason ? `: ${run.failureReason}` : ""}.`);
    return true;
  }
  try {
    const result = await executeStep(ctx, step);
    if (result === "next") {
      await prisma.automationRun.updateMany({
        where: { id: run.id, lockToken: token },
        data: { stepIndex: { increment: 1 }, attempts: 0, lockToken: null, lockedUntil: null, failureReason: null, nextStepAt: new Date(now.getTime() + stepDelayMs()), ...ctx.progress },
      });
    }
  } catch (err) {
    if (err instanceof StopRun) return true;
    // Unexpected error: release the lock and retry later (bounded by MAX_STEP_ATTEMPTS).
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[automation] ${run.id} step ${run.stepIndex} failed:`, message);
    await prisma.automationRun.updateMany({ where: { id: run.id, lockToken: token }, data: { lockToken: null, lockedUntil: null, failureReason: message, nextStepAt: new Date(now.getTime() + RETRY_MS), ...ctx.progress } });
  }
  return true;
}

/** Stops unless this run still owns an open ticket. Ends the run accordingly if not. */
async function assertStillOurs(ctx: RunContext) {
  const [run, t] = await Promise.all([
    prisma.automationRun.findUnique({ where: { id: ctx.run.id }, select: { status: true, lockToken: true } }),
    prisma.ticket.findUnique({ where: { id: ctx.run.ticketId }, select: { status: true, archived: true, assignedTechnicianId: true, assignedTechnician: { select: { displayName: true } } } }),
  ]);
  if (!run || run.status !== "RUNNING" || run.lockToken !== ctx.token) throw new StopRun();
  if (!t || t.archived || !OPEN.includes(t.status)) {
    await endRun(ctx, "CANCELLED", "The ticket was resolved, closed or archived outside the automated workflow.");
    throw new StopRun();
  }
  if (t.assignedTechnicianId && t.assignedTechnicianId !== ctx.op.id) {
    await endRun(ctx, "TAKEN_OVER", `Reassigned to ${t.assignedTechnician?.displayName}.`, t.assignedTechnician?.displayName ?? null, t.assignedTechnicianId);
    throw new StopRun();
  }
}

async function executeStep(ctx: RunContext, step: Step): Promise<"next" | "done"> {
  const ticket = await prisma.ticket.findUniqueOrThrow({ where: { id: ctx.run.ticketId } });
  switch (step.type) {
    case "start": {
      if (ticket.assignedTechnicianId && ticket.assignedTechnicianId !== ctx.op.id) {
        const who = await prisma.operator.findUnique({ where: { id: ticket.assignedTechnicianId }, select: { displayName: true } });
        await endRun(ctx, "TAKEN_OVER", `A technician (${who?.displayName}) already had the ticket.`, who?.displayName ?? null, ticket.assignedTechnicianId);
        return "done";
      }
      if (!OPEN.includes(ticket.status) || ticket.archived) {
        await endRun(ctx, "CANCELLED", "The ticket was no longer open.");
        return "done";
      }
      await prisma.$transaction(async (tx) => {
        const { count } = await tx.ticket.updateMany({ where: { id: ticket.id, OR: [{ assignedTechnicianId: null }, { assignedTechnicianId: ctx.op.id }], status: { in: OPEN as never } }, data: { assignedTechnicianId: ctx.op.id, status: "IN_PROGRESS" } });
        if (!count) throw new Error("The ticket changed before Automated Support could pick it up.");
        if (ticket.assignedTechnicianId !== ctx.op.id) {
          await tx.ticketActivity.create({ data: { ticketId: ticket.id, actor: AUTOMATION_NAME, action: "ASSIGNED", details: `Assigned to ${AUTOMATION_NAME} (automated workflow)`, timestamp: ctx.now } });
          await tx.ticketActivity.create({ data: { ticketId: ticket.id, actor: AUTOMATION_NAME, action: "STATUS_CHANGED", details: "Status -> IN_PROGRESS", timestamp: ctx.now } });
        }
      });
      await logAudit({ actor: ctx.op, action: "AUTOMATION_STARTED", targetType: "Ticket", targetId: ticket.id, details: `${ticket.number}: ${ctx.run.workflow} workflow started` });
      await ctx.event({ category: "TICKET_ASSIGNED", description: `${AUTOMATION_NAME} picked up your ticket.`, outcome: "INFO" });
      await ctx.event({ category: "INVESTIGATION_STARTED", description: `${AUTOMATION_NAME} has started investigating your ${ctx.run.workflow} issue.`, outcome: "IN_PROGRESS" });
      return "next";
    }
    case "connect": {
      await assertStillOurs(ctx);
      let r = await connectRemoteSession(step.deviceId, ctx.op, "rdp");
      if (!r.ok && r.outOfBandAvailable) r = await connectRemoteSession(step.deviceId, ctx.op, "oob");
      const host = r.hostname ?? "your computer";
      if (!r.ok) {
        await ctx.event({ category: "DIAGNOSTIC_PERFORMED", description: `${AUTOMATION_NAME} couldn't connect to your computer (${host}).`, detail: r.message, resource: host, outcome: "FAILED" });
        await failRun(ctx, `Couldn't reach ${host}: ${r.message}`);
        return "done";
      }
      ctx.findings.push({ at: ctx.now.toISOString(), condition: -1, text: r.mode === "oob" ? `Connected to ${host} through the out-of-band console (Remote Desktop unavailable).` : `Connected to ${host} remotely.`, internal: r.message });
      await ctx.event({
        category: "DIAGNOSTIC_PERFORMED",
        description: r.mode === "oob" ? `Your computer (${host}) isn't reachable over the network, so ${AUTOMATION_NAME} connected through its out-of-band management console.` : `Connected to your computer (${host}) remotely.`,
        detail: `${r.mode} session: ${r.message}`,
        resource: host,
        outcome: "SUCCESS",
      });
      return "next";
    }
    case "inspect": {
      await assertStillOurs(ctx);
      const c = ctx.plan.conditions[step.c];
      const ins = await playbookFor(c.kind)!.inspect(c.args);
      await ctx.event({ category: "DIAGNOSTIC_PERFORMED", description: ins.employee, diagnostic: ins.diagnostic, detail: ins.internal, resource: ins.resource, outcome: "INFO" });
      return "next";
    }
    case "identify": {
      await assertStillOurs(ctx);
      let failing = 0;
      for (const [i, c] of ctx.plan.conditions.entries()) {
        const v = await validateResolution(condString(c));
        if (v.ok) continue;
        failing++;
        const text = await playbookFor(c.kind)!.issue(c.args);
        if (!ctx.findings.some((f) => f.condition === i)) ctx.findings.push({ at: ctx.now.toISOString(), condition: i, text, internal: v.reason });
        await ctx.event({ category: "ISSUE_IDENTIFIED", description: text, detail: v.reason, outcome: "INFO" });
      }
      if (!failing) await ctx.event({ category: "DIAGNOSTIC_PERFORMED", description: "No fault is present any more — the problem appears to have been fixed already.", outcome: "INFO" });
      return "next";
    }
    case "fix": {
      const c = ctx.plan.conditions[step.c];
      if ((await validateResolution(condString(c))).ok) return "next"; // nothing to do (or fixed meanwhile)
      await assertStillOurs(ctx);
      const pb = playbookFor(c.kind)!;
      await ctx.event({ category: "CORRECTIVE_ACTION_STARTED", description: await pb.fixing(c.args), outcome: "IN_PROGRESS" });
      try {
        const done = await pb.fix(c.args, ctx.op);
        ctx.actions.push({ at: new Date().toISOString(), text: done, ok: true, internal: c.kind });
        await ctx.event({ category: "CORRECTIVE_ACTION_COMPLETED", description: done, outcome: "SUCCESS" });
        return "next";
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        ctx.actions.push({ at: new Date().toISOString(), text: `Attempted ${c.kind}`, ok: false, internal: message });
        await ctx.event({ category: "CORRECTIVE_ACTION_COMPLETED", description: err instanceof NothingToChange ? "The usual fix doesn't apply here — the cause is something else." : "The change couldn't be completed.", detail: message, outcome: "FAILED" });
        await failRun(ctx, `${c.kind}: ${message}`);
        return "done";
      }
    }
    case "verify": {
      await assertStillOurs(ctx);
      const labels = [...new Set(ctx.plan.conditions.map((c) => playbookFor(c.kind)!.verify))];
      await ctx.event({ category: "VERIFICATION_STARTED", description: `Running a final check: ${labels.join("; ").toLowerCase()}.`, outcome: "IN_PROGRESS" });
      const v = await validateResolution(ticket.resolutionCheck);
      if (!v.ok) {
        await ctx.event({ category: "VERIFICATION_FAILED", description: "The final check didn't pass — the problem isn't fully fixed yet.", detail: v.reason, outcome: "FAILED" });
        await failRun(ctx, `Verification failed: ${v.reason}`);
        return "done";
      }
      await ctx.event({ category: "VERIFICATION_PASSED", description: "The final check passed — the problem is fixed.", detail: v.conditions.map((x) => x.reason).join(" "), outcome: "SUCCESS" });
      const notes = await automationNotes(ctx, ticket, v.conditions.map((x) => x.reason));
      const resolved = await resolveAfterAutomation(ticket.id, notes, ctx.now);
      const after = await prisma.ticket.findUniqueOrThrow({ where: { id: ticket.id }, select: { status: true } });
      if (!resolved && !["RESOLVED", "CLOSED"].includes(after.status)) {
        await failRun(ctx, "The ticket changed while it was being resolved.");
        return "done";
      }
      await prisma.automationRun.updateMany({ where: { id: ctx.run.id, lockToken: ctx.token }, data: { status: "SUCCEEDED", finishedAt: ctx.now, lockToken: null, lockedUntil: null, stepIndex: { increment: 1 }, ...ctx.progress } });
      await logAudit({ actor: ctx.op, action: "AUTOMATION_SUCCEEDED", targetType: "Ticket", targetId: ticket.id, details: `${ticket.number}: verified and resolved` });
      return "done";
    }
  }
}

/** Factual notes: what was found, what was done (and by whom), the validator's result. */
async function automationNotes(ctx: RunContext, ticket: Ticket, satisfied: string[]) {
  const [requester, device] = await Promise.all([
    prisma.employee.findUnique({ where: { id: ticket.requestingEmployeeId }, select: { displayName: true } }),
    ticket.affectedDeviceId ? prisma.device.findUnique({ where: { id: ticket.affectedDeviceId }, select: { hostname: true } }) : null,
  ]);
  const time = (d: Date | string) => new Date(d).toISOString().slice(11, 19);
  const others = (await correctiveActionsFor(ticket, ctx.run.startedAt ?? ctx.run.createdAt, ctx.now)).filter((a) => a.actorName !== AUTOMATION_NAME);
  const done = ctx.actions.filter((a) => a.ok);
  const issues = ctx.findings.filter((f) => f.condition >= 0);
  return [
    `Investigated: ${ctx.run.workflow} issue reported by ${requester?.displayName ?? "the requester"}${device ? ` on ${device.hostname}` : ""}.`,
    `Found: ${issues.length ? issues.map((f) => f.text).join(" ") : "no fault was present when checked."}`,
    `Action taken: ${done.length ? done.map((a) => `${a.text} (${time(a.at)} UTC)`).join(" ") : `none by ${AUTOMATION_NAME}.`}${others.length ? ` Also recorded on this ticket's resources: ${others.map((a) => `${a.actorName} — ${a.action.replaceAll("_", " ").toLowerCase()} (${time(a.at)} UTC)`).join("; ")}.` : ""}`,
    `Verification: automated validation passed at ${time(ctx.now)} UTC — ${satisfied.join(" ")}`,
    `Resolved by: ${AUTOMATION_NAME} (automated workflow; no technician performed these steps) at ${ctx.now.toISOString()}.`,
  ].join("\n");
}

function handoff(ctx: { findings: Finding[]; actions: Action[] }) {
  const f = ctx.findings.map((x) => `• ${x.text}${x.internal ? ` [${x.internal}]` : ""}`).join("\n") || "• (none recorded)";
  const a = ctx.actions.map((x) => `• ${x.ok ? "" : "FAILED: "}${x.text}${x.internal ? ` [${x.internal}]` : ""}`).join("\n") || "• (no changes made)";
  return `Findings:\n${f}\nActions:\n${a}`;
}

/** Ends a run without success and hands the ticket to the Unassigned queue. */
async function failRun(ctx: RunContext, reason: string) {
  const { count } = await prisma.automationRun.updateMany({ where: { id: ctx.run.id, status: { in: ACTIVE } }, data: { status: "FAILED", failureReason: reason, finishedAt: ctx.now, lockToken: null, lockedUntil: null, ...ctx.progress } });
  if (!count) return;
  const t = await prisma.ticket.findUniqueOrThrow({ where: { id: ctx.run.ticketId } });
  await prisma.$transaction(async (tx) => {
    const { count: returned } = await tx.ticket.updateMany({ where: { id: t.id, assignedTechnicianId: ctx.op.id, status: { in: OPEN as never } }, data: { assignedTechnicianId: null, status: "NEW" } });
    if (returned) await tx.ticketActivity.create({ data: { ticketId: t.id, actor: AUTOMATION_NAME, action: "ASSIGNED", details: "Unassigned — returned to the queue for a technician", timestamp: ctx.now } });
    await tx.ticketComment.create({ data: { ticketId: t.id, authorType: "SYSTEM", authorName: AUTOMATION_NAME, visibility: "INTERNAL", body: `${AUTOMATION_NAME} stopped without resolving this ticket: ${reason}\nThe ticket is back in the Unassigned queue for a technician.\n${handoff(ctx)}`, createdAt: ctx.now } });
  });
  await ctx.event({ category: "AUTOMATION_STOPPED", description: `${AUTOMATION_NAME} couldn't fix this automatically, so your ticket has been passed to the Service Desk team. A technician will review it.`, detail: reason, outcome: "FAILED" });
  await logAudit({ actor: ctx.op, action: "AUTOMATION_FAILED", targetType: "Ticket", targetId: t.id, details: `${t.number}: ${reason}`, success: false });
}

/** Ends a run because a person has the ticket (TAKEN_OVER) or it closed elsewhere (CANCELLED). */
async function endRun(ctx: RunContext, status: "TAKEN_OVER" | "CANCELLED", reason: string, byName: string | null = null, byId: string | null = null) {
  const { count } = await prisma.automationRun.updateMany({ where: { id: ctx.run.id, status: { in: ACTIVE } }, data: { status, failureReason: reason, takenOverById: byId, takenOverByName: byName, finishedAt: ctx.now, lockToken: null, lockedUntil: null, ...ctx.progress } });
  if (!count) return;
  await ctx.event({ category: "AUTOMATION_STOPPED", description: status === "TAKEN_OVER" ? `${byName ?? "A technician"} is now handling your ticket instead of ${AUTOMATION_NAME}.` : `${AUTOMATION_NAME} stopped because your ticket was already updated by the Service Desk.`, detail: reason, outcome: "INFO" });
}

/**
 * A technician takes the ticket over from Automated Support: the run stops at once (any
 * in-flight step re-checks ownership before changing anything), the ticket is assigned to
 * `assignTo`, and the run's findings are handed over as a work note.
 * `alreadyAssigned`: called from assignTicket, which has done the assignment itself.
 */
export async function takeOverAutomation(ticketId: string, actor: Operator, opts: { assignTo?: Operator; alreadyAssigned?: boolean; returnedToQueue?: boolean } = {}) {
  if (actor.role === "EMPLOYEE" || actor.isSystem) throw new AutomationError("Only a technician or administrator can take over a ticket.", 403);
  const assignee = opts.assignTo ?? actor;
  const run = await prisma.automationRun.findUnique({ where: { ticketId } });
  if (!run || !ACTIVE.includes(run.status)) throw new AutomationError("Automated Support isn't working on this ticket.", 409);
  const now = new Date();
  const { count } = await prisma.automationRun.updateMany({ where: { id: run.id, status: { in: ACTIVE } }, data: { status: "TAKEN_OVER", takenOverById: assignee.id, takenOverByName: assignee.displayName, failureReason: `Taken over by ${assignee.displayName}`, finishedAt: now, lockToken: null, lockedUntil: null } });
  if (!count) throw new AutomationError("Automated Support finished with this ticket a moment ago — refresh.", 409);
  const ticket = await prisma.ticket.findUniqueOrThrow({ where: { id: ticketId } });
  await prisma.$transaction(async (tx) => {
    if (!opts.alreadyAssigned) {
      await tx.ticket.update({ where: { id: ticketId }, data: { assignedTechnicianId: assignee.id, status: OPEN.includes(ticket.status) ? "IN_PROGRESS" : ticket.status } });
      await tx.ticketActivity.create({ data: { ticketId, actor: actor.displayName, action: "ASSIGNED", details: `Assigned to ${assignee.displayName}`, timestamp: now } });
    }
    await tx.ticketComment.create({ data: { ticketId, authorType: "SYSTEM", authorName: AUTOMATION_NAME, visibility: "INTERNAL", body: `${assignee.displayName} took over from ${AUTOMATION_NAME} at step ${run.stepIndex + 1}. Nothing further will be changed automatically.\n${handoff({ findings: JSON.parse(run.findingsJson), actions: JSON.parse(run.actionsJson) })}`, createdAt: now } });
  });
  await recordEvent({ ticketId, at: now, category: "AUTOMATION_STOPPED", description: opts.returnedToQueue ? `${AUTOMATION_NAME} stopped: your ticket was moved to the Service Desk queue for a technician.` : `${assignee.displayName} took over your ticket from ${AUTOMATION_NAME} and will continue troubleshooting.`, detail: `Takeover by ${actor.displayName}`, actorType: "TECHNICIAN", actorName: actor.displayName, outcome: "INFO", source: "AUTOMATION", dedupeKey: `run:${run.id}:takeover` });
  await logAudit({ actor, action: "AUTOMATION_TAKEN_OVER", targetType: "Ticket", targetId: ticketId, details: `${ticket.number}: taken over from ${AUTOMATION_NAME} by ${assignee.displayName}` });
  return prisma.automationRun.findUniqueOrThrow({ where: { id: run.id } });
}

/** For the Service Desk: the run behind a ticket, if any. */
export async function automationStatus(ticketId: string) {
  const run = await prisma.automationRun.findUnique({ where: { ticketId } });
  if (!run) return null;
  const plan: Plan = JSON.parse(run.planJson);
  return {
    id: run.id,
    status: run.status,
    workflow: run.workflow,
    step: Math.min(run.stepIndex + 1, plan.steps.length),
    totalSteps: plan.steps.length,
    currentStep: plan.steps[run.stepIndex]?.type ?? null,
    failureReason: run.failureReason,
    takenOverByName: run.takenOverByName,
    attempts: run.attempts,
    nextStepAt: run.nextStepAt.toISOString(),
    startedAt: run.startedAt?.toISOString() ?? null,
    finishedAt: run.finishedAt?.toISOString() ?? null,
    findings: JSON.parse(run.findingsJson) as Finding[],
    actions: JSON.parse(run.actionsJson) as Action[],
    canTakeOver: ACTIVE.includes(run.status),
  };
}
