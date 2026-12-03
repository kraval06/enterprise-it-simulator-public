import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { createRng, type Rng } from "@/lib/rng";
import { ACTIVE_TICKET_WHERE, busyResourceIds, ScenarioRejected, writeScenarioTicket } from "@/server/scenarios/engine";
import { incidentTemplates, templateFor, type IncidentTemplate, type RootPart, type Scope } from "@/server/scenarios/incidents";
import { applyIssue } from "@/server/services/deviceIssueService";
import { ensureInfrastructure, recordInfraEvent, syncResourceStatus } from "@/server/services/infrastructureService";
import { excludedRequesterIds } from "@/server/services/requesterPolicy";
import { validateResolution } from "@/server/services/resolutionValidator";
import { ISSUE_KINDS, opFor } from "@/lib/deviceIssues";
import { siteAliases } from "@/lib/org";
import type { Difficulty } from "@/lib/workload";
import type { Employee, Operator, Prisma } from "@prisma/client";

type Tx = Prisma.TransactionClient;

export const INCIDENT_STATUSES = ["INVESTIGATING", "IDENTIFIED", "MITIGATING", "MONITORING", "RESOLVED", "CLOSED"] as const;
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];
const OPEN = ["INVESTIGATING", "IDENTIFIED", "MITIGATING", "MONITORING"];

/** How much incidents shape a session, by difficulty. They should never dominate one. */
export const INCIDENT_POLICY: Record<Difficulty, { chance: number; perSession: number; tickets: [number, number]; blockerChance: number; independentChance: number; maxSeverity: number; orgWide: boolean }> = {
  EASY: { chance: 0.03, perSession: 1, tickets: [2, 3], blockerChance: 0, independentChance: 0, maxSeverity: 2, orgWide: false },
  MEDIUM: { chance: 0.07, perSession: 2, tickets: [3, 5], blockerChance: 0.5, independentChance: 0, maxSeverity: 1, orgWide: true },
  HARD: { chance: 0.12, perSession: 3, tickets: [5, 8], blockerChance: 1, independentChance: 0.35, maxSeverity: 1, orgWide: true },
};

const SEVERITY_RANK = { SEV1: 1, SEV2: 2, SEV3: 3 };

function eligibleTemplates(difficulty: Difficulty) {
  const p = INCIDENT_POLICY[difficulty];
  return incidentTemplates().filter((t) => SEVERITY_RANK[t.severity] >= p.maxSeverity && (p.orgWide || t.scope.kind !== "ORG" || t.severity === "SEV3"));
}

function employeeWhere(scope: Scope): Prisma.EmployeeWhereInput {
  const base: Prisma.EmployeeWhereInput = { employmentStatus: "ACTIVE", adEnabled: true };
  if (scope.kind === "SITE") return { ...base, officeLocation: { in: siteAliases(scope.site) } };
  if (scope.kind === "DEPARTMENT") return { ...base, department: { name: { in: scope.departments } } };
  if (scope.kind === "VPN_USERS") return { ...base, groupMemberships: { some: { group: { name: { in: ["VPN-Users", "VPN-FieldTechs"] } } } } };
  return base;
}

function rootCheck(parts: { resourceId: string; part: RootPart }[]) {
  return parts.map(({ resourceId, part }) => ("service" in part ? `infra_service_running:${resourceId}:${part.service}` : `infra_cert_valid:${resourceId}:${part.certificate}`)).join("&&");
}

async function applyRoot(tx: Tx, t: IncidentTemplate, useBlocker: boolean, now: Date) {
  const out: { resourceId: string; part: RootPart }[] = [];
  for (const part of t.root) {
    const r = await tx.networkResource.findUnique({ where: { name: part.resource }, include: { services: true, certificates: true } });
    if (!r) return null;
    if ("service" in part) {
      const svc = r.services.find((s) => s.name === part.service);
      if (!svc || svc.status !== "Running" || svc.blocker) return null;
      const blocker = useBlocker ? part.blocker : undefined;
      await tx.infraService.update({ where: { id: svc.id }, data: { status: "Stopped", blocker: blocker?.text ?? null, blockerFix: blocker?.fix ?? null, failsAt: null } });
      await recordInfraEvent(tx, r.id, "Error", "Service Control Manager", 7034, `The ${svc.displayName} service terminated unexpectedly.${blocker ? ` ${blocker.text}` : ""}`, new Date(now.getTime() - 4 * 60_000));
      await syncResourceStatus(r.id, tx);
    } else {
      const cert = r.certificates.find((c) => c.name === part.certificate);
      if (!cert || cert.expiresAt <= now) return null;
      await tx.infraCertificate.update({ where: { id: cert.id }, data: { expiresAt: new Date(now.getTime() - 3_600_000) } });
      await recordInfraEvent(tx, r.id, "Warning", "CertificateServicesClient", 64, `Certificate ${cert.subject} has expired.`, new Date(now.getTime() - 60 * 60_000));
    }
    out.push({ resourceId: r.id, part });
  }
  return out;
}

async function nextNumber(db: Tx) {
  const last = await db.majorIncident.findFirst({ orderBy: { number: "desc" }, select: { number: true } });
  return `MI${String((last ? parseInt(last.number.slice(2), 10) : 1000) + 1).padStart(7, "0")}`;
}

/** Recomputes the blast radius and who's actually reporting it. */
async function recomputeImpact(tx: Tx, incidentId: string, scope: Scope) {
  const employees = await tx.employee.findMany({ where: employeeWhere(scope), select: { id: true, department: { select: { name: true } }, devices: { where: { retired: false }, select: { id: true } } } });
  const departments = [...new Set(employees.map((e) => e.department?.name).filter((d): d is string => !!d))].sort();
  await tx.majorIncident.update({ where: { id: incidentId }, data: { affectedEmployees: employees.length, affectedDevices: employees.reduce((a, e) => a + e.devices.length, 0), departmentsJson: JSON.stringify(departments) } });
  return employees;
}

const scenarioTicketFor = (t: IncidentTemplate, e: Employee, device: { id: string; hostname: string } | null, incidentNumber: string, rng: Rng, check: string, extra: Record<string, string>) => ({
  data: { employeeId: e.id, name: e.displayName, first: e.firstName, username: e.username, incidentNumber, ...(device ? { deviceId: device.id, host: device.hostname } : {}), ...extra },
  ticket: {
    type: "INC" as const,
    shortDescription: rng.pick(t.short),
    description: `${e.displayName} (${e.username}, ${e.officeLocation}) reports: ${rng.pick(t.voice)}`,
    category: t.category,
    subcategory: t.subcategory,
    priority: t.severity === "SEV1" ? ("P1" as const) : t.severity === "SEV2" ? ("P2" as const) : ("P3" as const),
    impact: t.severity === "SEV3" ? "Medium" : "High",
    urgency: t.severity === "SEV3" ? "Medium" : "High",
    requestingEmployeeId: e.id,
    affectedDeviceId: device?.id,
    source: "PHONE",
    employeeVoiceComment: rng.pick(t.voice),
    resolutionCheck: check,
  },
});

/** A separate fault on a reporter's computer: stays open after the outage is fixed. */
const INDEPENDENT_ISSUES = ["TEAMS_CACHE", "ONEDRIVE_SYNC", "SEARCH_INDEX", "DISK_FULL"];

async function addTickets(tx: Tx, incident: { id: string; number: string; rootCheck: string; sessionId: string | null }, t: IncidentTemplate, count: number, rng: Rng, actor: Operator, independentChance: number, now: Date) {
  const excluded = await excludedRequesterIds(incident.sessionId, tx);
  const busy = await busyResourceIds();
  const existing = await tx.ticket.findMany({ where: { majorIncidentId: incident.id }, select: { requestingEmployeeId: true } });
  const taken = new Set(existing.map((x) => x.requestingEmployeeId));
  const pool = (await tx.employee.findMany({ where: employeeWhere(t.scope), orderBy: { id: "asc" } })).filter((e) => !excluded.has(e.id) && !busy.has(e.id) && !taken.has(e.id));
  const created = [];
  for (const e of rng.shuffle(pool).slice(0, count)) {
    const device = await tx.device.findFirst({ where: { assignedEmployeeId: e.id, retired: false, deviceType: { in: ["WINDOWS_LAPTOP", "WINDOWS_DESKTOP"] } }, orderBy: { hostname: "asc" }, select: { id: true, hostname: true } });
    let check = incident.rootCheck;
    const extra: Record<string, string> = {};
    if (device && rng.next() < independentChance && !busy.has(device.id)) {
      const kind = rng.pick(INDEPENDENT_ISSUES);
      await applyIssue(tx, device.id, kind, now);
      check += `&&issue_cleared:${device.id}:${kind}`;
      extra.extraFix = `${ISSUE_KINDS[kind].symptom}. In System Tools run "${opFor(ISSUE_KINDS[kind].op)!.label}".`;
    }
    const built = scenarioTicketFor(t, e, device, incident.number, rng, check, extra);
    created.push(await writeScenarioTicket(tx, { built, scenarioId: t.id, scenarioTitle: t.identifiedTitle, tier: t.severity === "SEV1" ? "ADVANCED" : "INTERMEDIATE", actor, sessionId: incident.sessionId, majorIncidentId: incident.id, now }));
    if (device) await tx.majorIncidentAffected.create({ data: { incidentId: incident.id, employeeId: e.id, deviceId: device.id } });
  }
  return created;
}

export interface StartIncidentOptions {
  sessionId: string | null;
  actor: Operator;
  templateId?: string;
  seed?: number;
  difficulty?: Difficulty;
  ticketCount?: number;
  now?: Date;
  /** Force: true / false instead of the difficulty's odds. */
  blocker?: boolean;
  independentChance?: number;
}

/** Starts one incident. The fault, the incident and every ticket commit together or not at all. */
export async function startMajorIncident(opts: StartIncidentOptions) {
  await ensureInfrastructure();
  const now = opts.now ?? new Date();
  const difficulty: Difficulty = opts.difficulty ?? "MEDIUM";
  const policy = INCIDENT_POLICY[difficulty];
  const rng = createRng(opts.seed ?? Math.floor(Math.random() * 2 ** 31));
  const open = await prisma.majorIncident.findFirst({ where: { status: { in: OPEN } }, select: { id: true } });
  if (open) return null;
  const templates = opts.templateId ? [templateFor(opts.templateId)!].filter(Boolean) : rng.shuffle(eligibleTemplates(difficulty));
  for (const t of templates) {
    try {
      const created = await prisma.$transaction(
        async (tx) => {
          const root = await applyRoot(tx, t, opts.blocker ?? rng.next() < policy.blockerChance, now);
          if (!root) throw new ScenarioRejected(`${t.id}: infrastructure isn't healthy enough to fail`);
          const check = rootCheck(root);
          if ((await validateResolution(check, tx)).ok) throw new ScenarioRejected(`${t.id}: fault did not take effect`);
          const incident = await tx.majorIncident.create({ data: { number: await nextNumber(tx), title: t.title, severity: t.severity, status: "INVESTIGATING", scenarioId: t.id, sessionId: opts.sessionId, rootCheck: check, rootCauseSummary: t.rootCause, servicesJson: JSON.stringify(t.services), startedAt: now } });
          await recomputeImpact(tx, incident.id, t.scope);
          const [lo, hi] = policy.tickets;
          const count = opts.ticketCount ?? lo + Math.floor(rng.next() * (hi - lo + 1));
          const tickets = await addTickets(tx, incident, t, count, rng, opts.actor, opts.independentChance ?? policy.independentChance, now);
          if (!tickets.length) throw new ScenarioRejected(`${t.id}: nobody eligible to report it`);
          await tx.majorIncidentUpdate.create({ data: { incidentId: incident.id, kind: "SYSTEM", authorName: "Service Desk", body: `Correlated ${tickets.length} report(s) with similar symptoms into ${incident.number}.`, createdAt: now } });
          await tx.auditEvent.create({ data: { actorId: opts.actor.id, actorName: opts.actor.displayName, action: "MAJOR_INCIDENT_START", targetType: "MajorIncident", targetId: incident.id, details: `${incident.number} (${t.id})` } });
          return incident;
        },
        { timeout: 60_000, maxWait: 20_000 }
      );
      return created;
    } catch (err) {
      if (err instanceof ScenarioRejected) continue;
      throw err;
    }
  }
  return null;
}

/** Called after each normal arrival: maybe an outage starts, within the session's budget. */
export async function maybeStartMajorIncident(actor: Operator, rand: () => number = Math.random) {
  const session = await prisma.simulationSession.findFirst({ where: { status: "ACTIVE" }, orderBy: { startedAt: "desc" } });
  if (!session) return null;
  const policy = INCIDENT_POLICY[session.difficulty as Difficulty];
  if (!policy || session.generatedCount < 3) return null;
  const used = await prisma.majorIncident.count({ where: { sessionId: session.id } });
  if (used >= policy.perSession || rand() >= policy.chance) return null;
  return startMajorIncident({ sessionId: session.id, actor, difficulty: session.difficulty as Difficulty, seed: Math.floor(rand() * 2 ** 31) });
}

async function logUpdate(incidentId: string, kind: string, body: string, authorName: string, recipients = 0) {
  return prisma.majorIncidentUpdate.create({ data: { incidentId, kind, body, authorName, recipients } });
}

/** Sweep: what the live state says about each open incident, plus late-arriving reports. */
export async function syncMajorIncidents(now = new Date()) {
  const open = await prisma.majorIncident.findMany({ where: { status: { in: OPEN } }, include: { tickets: { select: { id: true } } } });
  for (const inc of open) {
    const t = templateFor(inc.scenarioId);
    const restored = (await validateResolution(inc.rootCheck)).ok;
    if (restored && !inc.restoredAt) {
      await prisma.majorIncident.update({ where: { id: inc.id }, data: { status: "MONITORING", restoredAt: now } });
      await logUpdate(inc.id, "SYSTEM", "Service checks are passing. Moved to Monitoring: resolve it when you're satisfied it's stable.", "Service Desk");
    } else if (!restored && inc.restoredAt) {
      await prisma.majorIncident.update({ where: { id: inc.id }, data: { status: inc.identifiedAt ? "IDENTIFIED" : "INVESTIGATING", restoredAt: null, recurrences: { increment: 1 } } });
      await logUpdate(inc.id, "SYSTEM", "Service checks are failing again: the problem has come back.", "Service Desk");
    }
    // More people notice while it's still down, up to a stable per-incident limit.
    if (!restored && t && inc.sessionId && now.getTime() - inc.startedAt.getTime() > 90_000) {
      const session = await prisma.simulationSession.findUnique({ where: { id: inc.sessionId }, select: { difficulty: true } });
      const policy = session && INCIDENT_POLICY[session.difficulty as Difficulty];
      const lastUpdate = await prisma.majorIncidentUpdate.findFirst({ where: { incidentId: inc.id, kind: "SYSTEM" }, orderBy: { createdAt: "desc" } });
      if (policy && inc.tickets.length < policy.tickets[1] && (!lastUpdate || now.getTime() - lastUpdate.createdAt.getTime() > 90_000)) {
        const actor = await prisma.operator.findFirst({ where: { isSystem: true } });
        if (actor) {
          const rng = createRng((inc.number.length * 7919 + inc.tickets.length * 104729) >>> 0);
          const added = await prisma.$transaction((tx) => addTickets(tx, inc, t, 1, rng, actor, 0, now));
          if (added.length) await logUpdate(inc.id, "SYSTEM", `${added[0].number} added: another report with the same symptoms.`, "Service Desk");
        }
      }
    }
  }
  // Departments/people at each site can change; recompute only when a ticket lands.
  return open.length;
}

function shape<T extends { status: string; identifiedAt: Date | null; rootCauseSummary: string; rootCheck: string; startedAt: Date; restoredAt: Date | null; resolvedAt: Date | null; departmentsJson: string; servicesJson: string }>(inc: T, now: Date) {
  const { rootCauseSummary, rootCheck: _hidden, departmentsJson, servicesJson, ...rest } = inc;
  void _hidden;
  const end = inc.resolvedAt ?? now;
  return {
    ...rest,
    departments: JSON.parse(departmentsJson) as string[],
    services: JSON.parse(servicesJson) as string[],
    // Hidden until the technician has actually identified it.
    rootCause: inc.identifiedAt ? rootCauseSummary : null,
    durationMs: end.getTime() - inc.startedAt.getTime(),
  };
}

export async function listMajorIncidents(filter: { open?: boolean; sessionId?: string } = {}) {
  const rows = await prisma.majorIncident.findMany({
    where: { ...(filter.open ? { status: { in: OPEN } } : {}), ...(filter.sessionId ? { sessionId: filter.sessionId } : {}) },
    orderBy: { startedAt: "desc" },
    take: 100,
    include: { _count: { select: { tickets: true } } },
  });
  const now = new Date();
  return rows.map((r) => ({ ...shape(r, now), ticketCount: r._count.tickets }));
}

export async function getMajorIncident(id: string) {
  const inc = await prisma.majorIncident.findUniqueOrThrow({
    where: { id },
    include: {
      updates: { orderBy: { createdAt: "asc" } },
      tickets: { orderBy: { createdAt: "asc" }, select: { id: true, number: true, status: true, shortDescription: true, resolutionCheck: true, requestingEmployee: { select: { id: true, displayName: true, department: { select: { name: true } } } }, affectedDevice: { select: { id: true, hostname: true } } } },
    },
  });
  const restored = (await validateResolution(inc.rootCheck)).ok;
  const tickets = await Promise.all(inc.tickets.map(async ({ resolutionCheck, ...t }) => ({ ...t, checkPassing: (await validateResolution(resolutionCheck)).ok })));
  const open = tickets.filter((t) => !["RESOLVED", "CLOSED"].includes(t.status)).length;
  // Open tickets whose shared-service part passes but that still have their own fault.
  const independent = inc.tickets.filter((t, i) => !["RESOLVED", "CLOSED"].includes(t.status) && restored && !tickets[i].checkPassing).length;
  const closure = await closureRequirements(inc);
  return {
    ...shape(inc, new Date()),
    updates: inc.updates,
    tickets,
    restored,
    progress: { total: tickets.length, open, resolved: tickets.length - open, independent },
    closure: { restored: closure.restored, rootCauseDocumented: closure.rootCauseDocumented, canResolve: closure.canResolve, missing: closure.missing },
    allowedTransitions: INCIDENT_TRANSITIONS[inc.status as IncidentStatus] ?? [],
  };
}

export async function takeOwnership(id: string, actor: Operator) {
  const inc = await prisma.majorIncident.update({ where: { id }, data: { ownerId: actor.id, ownerName: actor.displayName } });
  await logUpdate(id, "STATUS", `${actor.displayName} took ownership.`, actor.displayName);
  await logAudit({ actor, action: "MAJOR_INCIDENT_OWNER", targetType: "MajorIncident", targetId: id, details: inc.number });
  return inc;
}

export async function addInvestigationNote(id: string, body: string, actor: Operator) {
  const text = body.trim();
  if (!text) throw new Error("Write a note first.");
  await logUpdate(id, "NOTE", text, actor.displayName);
  await logAudit({ actor, action: "MAJOR_INCIDENT_NOTE", targetType: "MajorIncident", targetId: id, details: text.slice(0, 200) });
}

/**
 * Where an incident can go by hand from each status. Every open status reaches Resolved
 * (once restored and documented), and documentation itself is never gated on status:
 * see identifyRootCause(). Monitoring is entered by the sweep, or by hand once restored.
 */
export const INCIDENT_TRANSITIONS: Record<IncidentStatus, IncidentStatus[]> = {
  INVESTIGATING: ["MITIGATING", "MONITORING", "RESOLVED"],
  IDENTIFIED: ["MITIGATING", "MONITORING", "RESOLVED"],
  MITIGATING: ["MONITORING", "RESOLVED"],
  MONITORING: ["MITIGATING", "RESOLVED"],
  RESOLVED: ["CLOSED"],
  CLOSED: [],
};

/**
 * What still stands between this incident and Resolved. Technical restoration (the
 * infrastructure checks) and the administrative record (the root cause) are separate:
 * either can be done first. Related tickets never block it, they resolve on their own.
 */
export async function closureRequirements(inc: { status: string; rootCheck: string; identifiedAt: Date | null }) {
  const check = await validateResolution(inc.rootCheck);
  const missing: string[] = [];
  // Generic on purpose: the validator's reason names the failing server, which is the answer.
  if (!check.ok) missing.push("Service restoration: the affected services are still failing their checks.");
  if (!inc.identifiedAt) missing.push("Root cause: record it in the Root cause section. You can do this at any stage, including Monitoring.");
  return { restored: check.ok, rootCauseDocumented: !!inc.identifiedAt, missing, canResolve: !["RESOLVED", "CLOSED"].includes(inc.status) && missing.length === 0 };
}

/**
 * Records (or corrects) what the technician concluded. Allowed at every stage, because the
 * cause is often only written up after the fix: Investigating moves to Identified, any
 * later status is kept as it is. A resolved or closed incident with no record (from before
 * this rule) can still be documented; its history and timestamps are preserved. A wrong
 * claim is logged as a note and never replaces a correct record.
 */
export async function identifyRootCause(id: string, input: { resourceId: string; component: string; explanation?: string }, actor: Operator) {
  const inc = await prisma.majorIncident.findUniqueOrThrow({ where: { id } });
  if (!input.resourceId || !input.component) throw new Error("Choose the failed resource and component.");
  const resource = await prisma.networkResource.findUnique({ where: { id: input.resourceId } });
  if (!resource) throw new Error("That resource doesn't exist.");
  const correct = inc.rootCheck.split("&&").some((c) => {
    const [kind, res, component] = c.split(":");
    if (res !== input.resourceId) return false;
    // A device that is down altogether (monitoring-correlated outages) is identified by its physical link.
    if (kind === "network_resource_online") return input.component === "Uplink";
    return component === input.component && kind.startsWith("infra_");
  });
  const claim = `${resource.name} / ${input.component}${input.explanation?.trim() ? `: ${input.explanation.trim()}` : ""}`;
  await logAudit({ actor, action: "MAJOR_INCIDENT_IDENTIFY", targetType: "MajorIncident", targetId: id, details: `${inc.number}: ${claim}`, success: correct });
  if (!correct) {
    await logUpdate(id, "NOTE", `Suspected ${claim}. The evidence doesn't support it: that component isn't why this is failing.`, actor.displayName);
    return { correct: false, message: `${resource.name} / ${input.component} isn't the cause of this incident. Keep investigating.` };
  }
  const t = templateFor(inc.scenarioId);
  const status = inc.status === "INVESTIGATING" ? "IDENTIFIED" : inc.status;
  const late = ["RESOLVED", "CLOSED"].includes(inc.status);
  const verb = inc.identifiedAt ? "updated" : "identified";
  await prisma.majorIncident.update({ where: { id }, data: { status, identifiedAt: inc.identifiedAt ?? new Date(), identifiedCause: claim, identifiedById: actor.id, title: t?.identifiedTitle ?? inc.title, ownerId: inc.ownerId ?? actor.id, ownerName: inc.ownerName ?? actor.displayName } });
  await logUpdate(id, "STATUS", `Root cause ${verb}${late ? ` after ${inc.status.toLowerCase()}` : ""}: ${claim}${inc.identifiedCause && inc.identifiedCause !== claim ? ` (was: ${inc.identifiedCause})` : ""}`, actor.displayName);
  await logAudit({ actor, action: inc.identifiedAt ? "MAJOR_INCIDENT_ROOT_CAUSE_EDIT" : "MAJOR_INCIDENT_ROOT_CAUSE", targetType: "MajorIncident", targetId: id, details: `${inc.number} [${inc.status}]: ${inc.identifiedCause ?? "(none)"} → ${claim}` });
  return { correct: true, message: inc.identifiedAt ? "Root cause updated." : "Root cause recorded." };
}

/** A hand-made status change. Refusals say exactly what's missing and what to do next. */
export async function setIncidentStatus(id: string, status: IncidentStatus, actor: Operator) {
  const inc = await prisma.majorIncident.findUniqueOrThrow({ where: { id } });
  const now = new Date();
  if (!INCIDENT_STATUSES.includes(status)) throw new Error(`Unknown incident status: ${status}.`);
  if (status === inc.status) throw new Error(`The incident is already ${status.toLowerCase()}.`);
  if (status === "CLOSED" && inc.status !== "RESOLVED") throw new Error("Resolve the incident before closing it.");
  if (!(INCIDENT_TRANSITIONS[inc.status as IncidentStatus] ?? []).includes(status)) {
    const allowed = INCIDENT_TRANSITIONS[inc.status as IncidentStatus] ?? [];
    throw new Error(`An incident can't move from ${inc.status.toLowerCase()} to ${status.toLowerCase()} by hand.${allowed.length ? ` From here it can go to: ${allowed.map((s) => s.toLowerCase()).join(", ")}.` : ""}`);
  }
  const data: Prisma.MajorIncidentUpdateInput = { status };
  if (status === "MITIGATING") {
    if (!inc.identifiedAt) throw new Error("Identify the root cause first.");
  } else if (status === "MONITORING") {
    if (!(await validateResolution(inc.rootCheck)).ok) throw new Error("The services aren't back yet, so there's nothing to monitor.");
    data.restoredAt = inc.restoredAt ?? now;
  } else if (status === "RESOLVED") {
    const req = await closureRequirements(inc);
    if (!req.restored) throw new Error(`It can't be resolved yet: ${(await validateResolution(inc.rootCheck)).reason}`);
    if (!req.rootCauseDocumented) throw new Error("Record the root cause before resolving, so the incident has an accurate record. The Root cause section accepts it at any stage, including Monitoring.");
    data.resolvedAt = now;
    data.restoredAt = inc.restoredAt ?? now;
  } else if (status === "CLOSED") {
    data.closedAt = now;
  }
  // Conditional on the status read above, so a concurrent sweep can't be overwritten.
  const moved = await prisma.majorIncident.updateMany({ where: { id, status: inc.status }, data: data as Prisma.MajorIncidentUpdateManyMutationInput });
  if (!moved.count) throw new Error("The incident changed while you were working on it. Refresh and try again.");
  await logUpdate(id, "STATUS", `Status changed to ${status}.`, actor.displayName);
  await logAudit({ actor, action: "MAJOR_INCIDENT_STATUS", targetType: "MajorIncident", targetId: id, details: `${inc.number} → ${status}` });
  if (status === "RESOLVED") {
    // Revalidate now. Passing tickets resolve then close in 60 s; tickets with a separate fault stay open.
    const { runLifecycleSweep } = await import("@/server/services/ticketLifecycleService");
    await runLifecycleSweep();
    const stillOpen = await prisma.ticket.count({ where: { majorIncidentId: id, status: { notIn: ["RESOLVED", "CLOSED"] }, archived: false } });
    if (stillOpen) await logUpdate(id, "SYSTEM", `${stillOpen} related ticket(s) stay open: each still has its own unresolved problem.`, "Service Desk");
  }
}

/** Tells everyone affected, and comments on every related ticket. */
export async function publishCommunication(id: string, body: string, actor: Operator) {
  const text = body.trim();
  if (!text) throw new Error("Write the update first.");
  const inc = await prisma.majorIncident.findUniqueOrThrow({ where: { id }, include: { tickets: { where: { archived: false }, select: { id: true, requestingEmployeeId: true } } } });
  const t = templateFor(inc.scenarioId);
  const everyone = await prisma.employee.findMany({ where: employeeWhere(t?.scope ?? { kind: "ORG" }), select: { id: true } });
  const title = `${inc.number}: ${inc.identifiedAt && t ? t.identifiedTitle : inc.title}`;
  await prisma.$transaction(async (tx) => {
    await tx.employeeNotification.createMany({ data: everyone.map((e) => ({ employeeId: e.id, incidentId: id, title, body: text })) });
    await tx.ticketComment.createMany({ data: inc.tickets.map((x) => ({ ticketId: x.id, authorType: "TECHNICIAN", authorName: actor.displayName, body: `[${inc.number} update] ${text}`, visibility: "CUSTOMER" })) });
    await tx.majorIncidentUpdate.create({ data: { incidentId: id, kind: "COMMUNICATION", body: text, authorName: actor.displayName, recipients: everyone.length } });
  });
  await logAudit({ actor, action: "MAJOR_INCIDENT_COMMUNICATION", targetType: "MajorIncident", targetId: id, details: `${inc.number}: sent to ${everyone.length} employee(s)` });
  return { recipients: everyone.length };
}

export async function notificationsFor(employeeId: string) {
  return prisma.employeeNotification.findMany({ where: { employeeId }, orderBy: { createdAt: "desc" }, take: 30 });
}

export async function markNotificationRead(id: string, employeeId: string) {
  await prisma.employeeNotification.updateMany({ where: { id, employeeId, readAt: null }, data: { readAt: new Date() } });
}

/** What a reporter knows about the outage, for conversations. */
export async function incidentForTicket(ticketId: string) {
  const t = await prisma.ticket.findUnique({ where: { id: ticketId }, select: { majorIncident: { select: { number: true, status: true, updates: { where: { kind: "COMMUNICATION" }, orderBy: { createdAt: "desc" }, take: 1, select: { body: true } } } } } });
  if (!t?.majorIncident) return null;
  return { number: t.majorIncident.number, status: t.majorIncident.status, lastUpdate: t.majorIncident.updates[0]?.body ?? null };
}

/** A new session starts clean: leftovers close and their faults are put right. */
export async function closeLeftoverIncidents(tx: Tx, now: Date) {
  return (await tx.majorIncident.updateMany({ where: { status: { notIn: ["RESOLVED", "CLOSED"] } }, data: { status: "CLOSED", closedAt: now } })).count;
}

export { ACTIVE_TICKET_WHERE };


/**
 * Network Monitoring found one failing resource behind several open tickets from different
 * people (monitoringService.correlateAlerts). Opens an incident whose root check is that
 * resource's real failure and links the tickets to it — or links them to the incident that
 * already covers that resource. Returns null when nothing qualifies. Never applies a fault:
 * the outage already exists.
 */
export async function createMonitoringIncident(input: { resourceId: string; rootCheck: string; title: string; summary: string; services: string[]; ticketIds: string[]; actor: Operator; now?: Date }) {
  const now = input.now ?? new Date();
  if ((await validateResolution(input.rootCheck)).ok) return null;
  const existing = await prisma.majorIncident.findFirst({ where: { status: { in: OPEN }, rootCheck: { contains: input.resourceId } } });
  return prisma.$transaction(async (tx) => {
    const inc =
      existing ??
      (await tx.majorIncident.create({
        data: { number: await nextNumber(tx), title: input.title, severity: "SEV2", status: "INVESTIGATING", scenarioId: "monitoring_correlated", sessionId: (await tx.simulationSession.findFirst({ where: { status: { in: ["ACTIVE", "PAUSED"] } }, select: { id: true } }))?.id ?? null, rootCheck: input.rootCheck, rootCauseSummary: input.summary, servicesJson: JSON.stringify(input.services), startedAt: now },
      }));
    const tickets = await tx.ticket.findMany({ where: { id: { in: input.ticketIds }, majorIncidentId: null }, select: { id: true, number: true, requestingEmployeeId: true, affectedDeviceId: true } });
    for (const t of tickets) {
      await tx.ticket.update({ where: { id: t.id }, data: { majorIncidentId: inc.id } });
      await tx.ticketActivity.create({ data: { ticketId: t.id, actor: "Network Monitoring", action: "LINKED_TO_MAJOR_INCIDENT", details: `Correlated with ${inc.number}: ${input.title}` } });
      if (t.affectedDeviceId) await tx.majorIncidentAffected.create({ data: { incidentId: inc.id, employeeId: t.requestingEmployeeId, deviceId: t.affectedDeviceId } });
    }
    const people = new Set((await tx.ticket.findMany({ where: { majorIncidentId: inc.id }, select: { requestingEmployeeId: true } })).map((t) => t.requestingEmployeeId));
    await tx.majorIncident.update({ where: { id: inc.id }, data: { affectedEmployees: Math.max(inc.affectedEmployees, people.size) } });
    if (tickets.length) await tx.majorIncidentUpdate.create({ data: { incidentId: inc.id, kind: "SYSTEM", authorName: "Network Monitoring", body: `${existing ? "Linked" : "Opened from monitoring alerts. Correlated"} ${tickets.length} report(s) (${tickets.map((t) => t.number).join(", ")}) with the failing resource.`, createdAt: now } });
    await tx.auditEvent.create({ data: { actorId: input.actor.id, actorName: input.actor.displayName, action: existing ? "MAJOR_INCIDENT_LINK" : "MAJOR_INCIDENT_START", targetType: "MajorIncident", targetId: inc.id, details: `${inc.number} (monitoring): ${tickets.length} ticket(s)` } });
    return inc;
  });
}
