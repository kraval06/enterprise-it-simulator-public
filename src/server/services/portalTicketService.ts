import { prisma } from "@/lib/prisma";
import { createRng } from "@/lib/rng";
import { nextTicketNumber } from "@/server/services/idGenerator";
import { isSupportedCheck, validateResolution } from "@/server/services/resolutionValidator";
import { busyResourceIds, ScenarioRejected } from "@/server/scenarios/engine";
import { SCENARIOS, getScenario } from "@/server/scenarios/definitions";
import { excludedRequesterIds } from "@/server/services/requesterPolicy";
import { ticketResourceIds } from "@/server/services/ticketResolutionService";
import type { ScenarioDefinition } from "@/server/scenarios/types";
import type { Employee, Operator, Prisma, Ticket } from "@prisma/client";

/**
 * Employee portal intake: a portal report becomes a real Service Desk ticket in the one
 * Ticket table, and — where the simulator can honestly model it — is tied to a real fault
 * and its validator, so it resolves itself when the fault is fixed.
 *
 *  1. Topic. Free text (+ the chosen category) is matched against topics built from the
 *     scenario registry's symptom families (cant_print, no_network, signin_fails, …).
 *  2. EXISTING_FAULT. An open, still-failing ticket for a scenario in that topic that is
 *     about this employee — their account, one of their computers, or a printer mapped on
 *     one — gets the new report linked to it: same resolution check, scenario data and
 *     linkedTicketId. No second fault is created; both resolve together.
 *  3. SIMULATED_FAULT. Otherwise, if the employee confirmed the topic, a supported
 *     scenario from that topic is applied to the employee's OWN resources: the scenario
 *     pickers skip anything in `busy`, so every other employee and every computer they
 *     don't own is marked busy. The result is verified (requester and device are theirs,
 *     the check is supported and fails right now) inside the same transaction as the
 *     ticket — or rolled back, exactly like the generator's ScenarioRejected rule.
 *  4. MANUAL_TRIAGE. Anything else becomes an ordinary ticket with no validator; a
 *     technician investigates and documents the resolution. Nothing is ever marked fixed
 *     because it was submitted.
 */

export type IntakeMatch = "EXISTING_FAULT" | "SIMULATED_FAULT" | "MANUAL_TRIAGE";

interface Topic {
  id: string;
  label: string;
  keywords: RegExp;
  /** Portal category that implies this topic when no keyword matches. */
  portalCategory?: string;
  symptoms: string[];
  scenarioIds?: string[];
}

export const PORTAL_TOPICS: Topic[] = [
  { id: "printing", label: "printing", keywords: /\b(print\w*|toner|spooler|paper jam)\b/i, portalCategory: "Printing", symptoms: ["cant_print"], scenarioIds: ["print_spooler_stopped", "printer_offline", "spooler_disabled"] },
  { id: "wifi", label: "Wi-Fi", keywords: /\b(wi-?fi|wireless)\b/i, symptoms: ["wifi_broken"] },
  { id: "network", label: "network connection", keywords: /\b(internet|network|ethernet|offline|no connection|can'?t connect|cannot connect|disconnected|websites?|dns)\b/i, portalCategory: "Network", symptoms: ["no_network"], scenarioIds: ["device_offline", "dns_misconfigured", "network_multi_fault"] },
  { id: "vpn", label: "VPN", keywords: /\bvpn\b/i, symptoms: ["vpn_fails"] },
  { id: "signin", label: "signing in", keywords: /\b(sign[- ]?in|log ?in|logon|log on|locked out|lockout|password|account (is )?(locked|disabled|expired))\b/i, portalCategory: "Account Access", symptoms: ["signin_fails"], scenarioIds: ["account_lockout", "password_reset", "account_disabled_return", "account_expired", "entra_signin_blocked", "lockout_and_password_reset"] },
  { id: "email", label: "Outlook and email", keywords: /\b(outlook|e-?mails?|mailbox|inbox)\b/i, portalCategory: "Email", symptoms: ["outlook_broken", "outlook_prompts", "mail_stuck"] },
  { id: "teams", label: "Microsoft Teams", keywords: /\bteams\b/i, symptoms: ["teams_broken"] },
  { id: "slow", label: "a slow computer", keywords: /\b(slow|sluggish|freez\w*|hangs?|lag\w*|takes forever)\b/i, symptoms: ["slow_computer"] },
  { id: "drive", label: "a shared or mapped drive", keywords: /\b(shared drive|network drive|mapped drive|[a-z]: ?drive|file share|shared folder)\b/i, symptoms: ["drive_missing"] },
  { id: "audio", label: "sound", keywords: /\b(sound|audio|speakers?|no volume)\b/i, symptoms: ["no_audio"] },
  { id: "camera", label: "the camera", keywords: /\b(camera|webcam)\b/i, symptoms: ["camera_broken"], scenarioIds: ["webcam_code10"] },
  { id: "bluetooth", label: "Bluetooth or a headset", keywords: /\b(bluetooth|headset|headphones|earbuds)\b/i, symptoms: ["headset_broken"] },
  { id: "touchpad", label: "the touchpad", keywords: /\b(touch ?pad|trackpad|cursor)\b/i, symptoms: ["touchpad_broken"] },
  { id: "updates", label: "Windows Update", keywords: /\b(windows update|updates?)\b/i, symptoms: ["updates_fail"], scenarioIds: ["windows_update_stalled"] },
  { id: "display", label: "the display", keywords: /\b(screen|display|resolution|yellow|colou?rs?|night light)\b/i, symptoms: ["display_color"], scenarioIds: ["display_resolution_wrong"] },
  { id: "office", label: "Microsoft Office", keywords: /\b(office|word|excel|powerpoint|activat\w*|unlicensed)\b/i, symptoms: ["office_unlicensed"], scenarioIds: ["office_quick_repair"] },
  { id: "usb", label: "USB storage", keywords: /\b(usb|flash drive|thumb drive)\b/i, symptoms: [], scenarioIds: ["usb_storage_blocked"] },
];

/**
 * Within a topic, scenarios whose fault matches the employee's own words are tried first
 * ("locked out" → a lockout, not a password reset); the rest of the topic follows in a
 * random order.
 */
const PREFER: Record<string, RegExp> = {
  account_lockout: /\block(ed)?\b|lockout|locked out/i,
  account_disabled_return: /\bdisabled\b|back from leave|returned from/i,
  password_reset: /forgot|reset my password|new password/i,
  account_expired: /expired? account|account (has )?expired/i,
  entra_signin_blocked: /blocked|microsoft 365|office\.com|portal\.office/i,
  print_spooler_stopped: /nothing (comes out|prints|happens)|spool|stuck|not printing|won'?t print/i,
  printer_offline: /\boffline\b|printer (is )?(down|not responding)/i,
  spooler_disabled: /keeps stopping|disabled/i,
  device_offline: /no (network|internet|connection)|can'?t connect|cannot connect|not connected|disconnected|cable|ethernet/i,
  dns_misconfigured: /websites?|intranet|dns|can'?t find|names?/i,
};

export function preferredOrder<T extends { id: string }>(scenarios: T[], text: string, shuffle: (items: T[]) => T[]) {
  const preferred = scenarios.filter((s) => PREFER[s.id]?.test(text));
  return [...preferred, ...shuffle(scenarios.filter((s) => !preferred.includes(s)))];
}

/** Scenarios that would never be a sensible answer to an employee's own report. */
const NEVER_FROM_PORTAL = new Set(["new_hire_onboarding"]);

export function topicScenarios(topic: Topic): ScenarioDefinition[] {
  return SCENARIOS.filter((s) => !NEVER_FROM_PORTAL.has(s.id) && ((s.symptom && topic.symptoms.includes(s.symptom)) || topic.scenarioIds?.includes(s.id)));
}

/** Which supported topic a report is about (keywords first, then the category), or null. */
export function classifyReport(input: { category?: string | null; shortDescription?: string | null; description?: string | null }): Topic | null {
  const text = `${input.shortDescription ?? ""} ${input.description ?? ""}`;
  return PORTAL_TOPICS.find((t) => t.keywords.test(text)) ?? PORTAL_TOPICS.find((t) => t.portalCategory && t.portalCategory === input.category) ?? null;
}

/** For the portal form: what the report looks like it's about, in the employee's words. */
export function describeClassification(input: Parameters<typeof classifyReport>[0]) {
  const topic = classifyReport(input);
  return topic ? { topic: topic.id, label: topic.label, message: `This sounds like a problem with ${topic.label}. If that's right, IT can check it against your account and computer automatically.` } : { topic: null, label: null, message: "We couldn't match this to a problem IT can check automatically. A technician will review it." };
}

/** Ids that belong to this employee: their own id, their computers, printers mapped on them. */
async function ownResourceIds(employeeId: string, db: Prisma.TransactionClient | typeof prisma) {
  const devices = await db.device.findMany({ where: { assignedEmployeeId: employeeId, retired: false }, select: { id: true, printers: { select: { printerId: true } } } });
  return { deviceIds: devices.map((d) => d.id), all: new Set([employeeId, ...devices.map((d) => d.id), ...devices.flatMap((d) => d.printers.map((p) => p.printerId))]) };
}

/** An open ticket whose fault (still failing) is in this topic and about this employee. */
export async function findExistingFault(employeeId: string, topic: Topic, preferDeviceId: string | null, db: Prisma.TransactionClient | typeof prisma = prisma) {
  const scenarioIds = topicScenarios(topic).map((s) => s.id);
  const own = await ownResourceIds(employeeId, db);
  const open = await db.ticket.findMany({
    where: { archived: false, status: { notIn: ["RESOLVED", "CLOSED"] }, resolutionCheck: { not: null }, scenarioId: { in: scenarioIds } },
    orderBy: { createdAt: "desc" },
  });
  const mine = open.filter((t) => t.requestingEmployeeId === employeeId || ticketResourceIds(t).some((id) => own.all.has(id)));
  // The original report first (not another linked portal copy), then the chosen device.
  mine.sort((a, b) => Number(!!a.linkedTicketId) - Number(!!b.linkedTicketId) || Number(b.affectedDeviceId === preferDeviceId) - Number(a.affectedDeviceId === preferDeviceId));
  for (const t of mine) if (!(await validateResolution(t.resolutionCheck, db)).ok) return t;
  return null;
}

export interface PortalReport {
  type: "INC" | "REQ";
  shortDescription: string;
  description: string;
  category: string;
  priority: "P2" | "P3" | "P4";
  urgency: string;
  slaHours: number;
  affectedDeviceId: string | null;
  /** The employee confirmed the detected topic describes their problem. */
  confirmTopic: boolean;
}

async function writeTicket(tx: Prisma.TransactionClient, employee: Employee, actor: Operator, report: PortalReport, sessionId: string | null, link: { match: IntakeMatch; resolutionCheck?: string | null; scenarioId?: string | null; scenarioDataJson?: string | null; difficulty?: string | null; linkedTicketId?: string | null; affectedDeviceId?: string | null; affectedAssetId?: string | null }) {
  const now = new Date();
  const number = await nextTicketNumber(report.type, tx);
  const ticket = await tx.ticket.create({
    data: {
      number,
      type: report.type,
      shortDescription: report.shortDescription,
      description: report.description,
      category: report.category,
      priority: report.priority,
      impact: "Individual",
      urgency: report.urgency,
      requestingEmployeeId: employee.id,
      affectedDeviceId: link.affectedDeviceId ?? report.affectedDeviceId,
      affectedAssetId: link.affectedAssetId ?? null,
      location: employee.officeLocation,
      slaDeadline: new Date(now.getTime() + report.slaHours * 3600_000),
      source: "PORTAL",
      sessionId,
      resolutionCheck: link.resolutionCheck ?? null,
      scenarioId: link.scenarioId ?? null,
      scenarioDataJson: link.scenarioDataJson ?? null,
      difficulty: link.difficulty ?? null,
      intakeMatch: link.match,
      linkedTicketId: link.linkedTicketId ?? null,
    },
  });
  await tx.ticketActivity.create({ data: { ticketId: ticket.id, actor: employee.displayName, action: "CREATED", details: `Ticket ${number} submitted through the employee portal` } });
  await tx.auditEvent.create({ data: { actorId: actor.id, actorName: actor.displayName, action: "CREATE_TICKET", targetType: "Ticket", targetId: ticket.id, relatedId: employee.id, details: `${number} (portal, ${link.match.toLowerCase().replace("_", " ")})` } });
  return ticket;
}

const note = (tx: Prisma.TransactionClient, ticketId: string, body: string) => tx.ticketComment.create({ data: { ticketId, authorType: "SYSTEM", authorName: "Portal Intake", visibility: "INTERNAL", body } });

/**
 * Creates the ticket for a portal report (see the file comment for the three outcomes).
 * Returns the ticket and how it was matched.
 */
export async function intakePortalReport(employee: Employee, actor: Operator, report: PortalReport): Promise<{ ticket: Ticket; match: IntakeMatch }> {
  const session = await prisma.simulationSession.findFirst({ where: { status: { in: ["ACTIVE", "PAUSED"] } } });
  const sessionId = session?.id ?? null;
  const topic = report.confirmTopic ? classifyReport(report) : null;

  if (topic) {
    // 2. The fault already exists: link to it.
    const existing = await findExistingFault(employee.id, topic, report.affectedDeviceId);
    if (existing) {
      const ticket = await prisma.$transaction(async (tx) => {
        const t = await writeTicket(tx, employee, actor, report, sessionId, { match: "EXISTING_FAULT", resolutionCheck: existing.resolutionCheck, scenarioId: existing.scenarioId, scenarioDataJson: existing.scenarioDataJson, difficulty: existing.difficulty, linkedTicketId: existing.id, affectedDeviceId: report.affectedDeviceId ?? existing.affectedDeviceId, affectedAssetId: existing.affectedAssetId });
        await note(tx, t.id, `Automatically validated. This report is about the same underlying issue as ${existing.number}, which is still open, so no second fault was created. Both tickets resolve automatically once the issue is fixed.`);
        await tx.ticketActivity.create({ data: { ticketId: existing.id, actor: "Portal Intake", action: "RELATED_REPORT", details: `${employee.displayName} reported the same issue through the portal: ${t.number}` } });
        return t;
      });
      return { ticket, match: "EXISTING_FAULT" };
    }

    // 3. Apply a supported scenario to the employee's own resources, if one fits safely.
    const created = await instantiateForEmployee(employee, actor, report, topic, sessionId);
    if (created) return { ticket: created, match: "SIMULATED_FAULT" };
  }

  // 4. Manual triage.
  const ticket = await prisma.$transaction(async (tx) => {
    const t = await writeTicket(tx, employee, actor, report, sessionId, { match: "MANUAL_TRIAGE" });
    await note(
      tx,
      t.id,
      `Manual triage. ${topic ? `The report sounds like ${topic.label}, but no matching fault exists on the requester's account or computers and none could be applied safely right now.` : report.confirmTopic ? "The report didn't match a problem the simulator can validate automatically." : "The requester said the suggested topic didn't describe their problem."} No automated validator is attached: investigate, then resolve with notes (cause, action, verification).`
    );
    return t;
  });
  return { ticket, match: "MANUAL_TRIAGE" };
}

async function instantiateForEmployee(employee: Employee, actor: Operator, report: PortalReport, topic: Topic, sessionId: string | null): Promise<Ticket | null> {
  if ((await excludedRequesterIds(sessionId)).has(employee.id)) return null;
  const busy = await busyResourceIds();
  if (busy.has(employee.id)) return null; // one active simulated fault per person (engine rule)
  const own = await ownResourceIds(employee.id, prisma);
  // Everyone else and every computer they don't own is off limits to the pickers.
  for (const e of await prisma.employee.findMany({ where: { id: { not: employee.id } }, select: { id: true } })) busy.add(e.id);
  for (const d of await prisma.device.findMany({ where: { id: { notIn: own.deviceIds } }, select: { id: true } })) busy.add(d.id);
  const rng = createRng(Math.floor(Math.random() * 2 ** 31));
  const candidates = preferredOrder(topicScenarios(topic), `${report.shortDescription} ${report.description}`, (x) => rng.shuffle(x));
  for (const scenario of candidates) {
    try {
      const ticket = await prisma.$transaction(
        async (tx) => {
          const built = await scenario.create({ tx, rng, busy, now: new Date(), actor });
          if (!built) return null;
          const t = built.ticket;
          if (t.requestingEmployeeId !== employee.id) throw new ScenarioRejected(`${scenario.id}: picked someone other than the reporter`);
          if (t.affectedDeviceId && !own.deviceIds.includes(t.affectedDeviceId)) throw new ScenarioRejected(`${scenario.id}: picked a computer the reporter doesn't own`);
          if (report.affectedDeviceId && t.affectedDeviceId && t.affectedDeviceId !== report.affectedDeviceId) throw new ScenarioRejected(`${scenario.id}: landed on a different computer than the one reported`);
          // Every person, computer and printer the scenario touched must be the reporter's own.
          const touched = Object.values(built.data).filter((v): v is string => typeof v === "string");
          const [people, computers, printers] = await Promise.all([
            tx.employee.findMany({ where: { id: { in: touched, not: employee.id } }, select: { id: true } }),
            tx.device.findMany({ where: { id: { in: touched, notIn: own.deviceIds } }, select: { id: true } }),
            tx.printer.findMany({ where: { id: { in: touched } }, select: { id: true } }),
          ]);
          if (people.length || computers.length || printers.some((p) => !own.all.has(p.id))) throw new ScenarioRejected(`${scenario.id}: touched resources that aren't the reporter's`);
          if (!isSupportedCheck(t.resolutionCheck)) throw new ScenarioRejected(`${scenario.id}: unsupported resolution check`);
          if ((await validateResolution(t.resolutionCheck, tx)).ok) throw new ScenarioRejected(`${scenario.id}: the fault did not take effect`);
          const written = await writeTicket(tx, employee, actor, report, sessionId, { match: "SIMULATED_FAULT", resolutionCheck: t.resolutionCheck, scenarioId: scenario.id, scenarioDataJson: JSON.stringify(built.data), difficulty: scenario.tier, affectedDeviceId: t.affectedDeviceId ?? report.affectedDeviceId, affectedAssetId: t.affectedAssetId ?? null });
          await note(tx, written.id, `Automatically validated. The report matched a supported ${topic.label} problem, and a simulated fault for it is now active on the requester's own ${t.affectedDeviceId ? "computer" : "account"}. Diagnose it with the usual tools; the ticket resolves automatically once the underlying issue is fixed.`);
          return written;
        },
        { maxWait: 10_000, timeout: 30_000 }
      );
      if (ticket) return ticket;
    } catch (err) {
      if (!(err instanceof ScenarioRejected)) throw err;
    }
  }
  return null;
}

/** Plain-language status for the portal: how the ticket is being tracked. */
export function trackingFor(t: { intakeMatch: string | null; resolutionCheck: string | null; autoResolveSuspended: boolean; scenarioId: string | null }) {
  if (t.resolutionCheck && !t.autoResolveSuspended) return { mode: "AUTOMATIC" as const, label: "IT can confirm the fix automatically — this ticket resolves as soon as the problem is fixed." };
  return { mode: "MANUAL" as const, label: "A technician is reviewing this and will document the resolution." };
}

export { getScenario };
