import { prisma } from "@/lib/prisma";
import { AUTOMATION_NAME } from "@/lib/automationIdentity";
import { ticketResourceIds } from "@/server/services/ticketResolutionService";
import { STATUS_LABELS } from "@/lib/ticketOrdering";
import type { Prisma, TicketEvent, TicketStatus } from "@prisma/client";
import { org } from "@/lib/org";

type Db = Prisma.TransactionClient | typeof prisma;

/**
 * Live Technician Activity — the persistent troubleshooting timeline of a ticket.
 *
 * Source of truth is the TicketEvent table, never browser state. Events arrive from:
 *  - the automation executor (automationService), which writes its own steps directly;
 *  - projection (projectTicketEvents), which turns what already happened into timeline
 *    entries: TicketActivity rows (created, assigned, status, auto-resolve/close/reopen),
 *    customer-visible technician comments, and AuditEvent rows whose target is one of the
 *    ticket's own resources (its check arguments, scenario data, affected device/asset,
 *    requester) — so a fix made in any console (Remote Desktop, Services, PowerShell,
 *    ADUC, Entra, Intune, Printers, Network, hardware repairs) shows up without per-console
 *    wiring, and unrelated administrative work never does.
 *
 * Every event has a dedupeKey, so projection can rerun (every request, every second,
 * after a restart) without duplicating anything. `id` is monotonic and is the stream
 * cursor. Employee-facing text is written here from a fixed vocabulary; raw audit details
 * (which name groups, hosts and policies) only ever go to the technician-facing `detail`.
 */

export { AUTOMATION_NAME, AUTOMATION_USERNAME } from "@/lib/automationIdentity";

export const EVENT_CATEGORY_LABELS: Record<string, string> = {
  TICKET_CREATED: "Ticket Created",
  TICKET_ASSIGNED: "Ticket Assigned",
  INVESTIGATION_STARTED: "Investigation Started",
  DIAGNOSTIC_PERFORMED: "Diagnostic Performed",
  ISSUE_IDENTIFIED: "Issue Identified",
  CORRECTIVE_ACTION_STARTED: "Corrective Action Started",
  CORRECTIVE_ACTION_COMPLETED: "Corrective Action Completed",
  VERIFICATION_STARTED: "Verification Started",
  VERIFICATION_PASSED: "Verification Passed",
  VERIFICATION_FAILED: "Verification Failed",
  TECHNICIAN_NOTE: "Technician Note Added",
  TICKET_RESOLVED: "Ticket Resolved",
  TICKET_CLOSED: "Ticket Closed",
  TICKET_REOPENED: "Ticket Reopened",
  AUTOMATION_STOPPED: "Automation Stopped",
  STATUS_CHANGED: "Status Changed",
};

export type ActorType = "TECHNICIAN" | "AUTOMATION" | "SYSTEM" | "EMPLOYEE";
export type Outcome = "SUCCESS" | "FAILED" | "INFO" | "IN_PROGRESS";

export interface EventInput {
  ticketId: string;
  at?: Date;
  category: keyof typeof EVENT_CATEGORY_LABELS;
  description: string;
  detail?: string | null;
  actorType: ActorType;
  actorName: string;
  onBehalfOf?: string | null;
  resource?: string | null;
  outcome?: Outcome;
  diagnostic?: string | null;
  visibility?: "CUSTOMER" | "INTERNAL";
  source: "ACTIVITY" | "COMMENT" | "AUDIT" | "AUTOMATION";
  dedupeKey: string;
}

/** Writes an event once (by dedupeKey). Returns false if it already existed. */
export async function recordEvent(e: EventInput, db: Db = prisma): Promise<boolean> {
  if (await db.ticketEvent.findUnique({ where: { dedupeKey: e.dedupeKey }, select: { id: true } })) return false;
  try {
    await db.ticketEvent.create({ data: { ...e, at: e.at ?? new Date(), outcome: e.outcome ?? "INFO", visibility: e.visibility ?? "CUSTOMER" } });
    return true;
  } catch (err) {
    if ((err as { code?: string }).code === "P2002") return false; // a concurrent writer won
    throw err;
  }
}

// ---- projection ----------------------------------------------------------------------

const SYSTEM_ACTORS = new Set(["Resolution Monitor", "Resolution Monitor (automatic validation)", "Portal Intake", "System Monitoring", "System"]);
const LOOKBACK_MS = 15_000;
const FIRST_RUN_WINDOW_MS = 10 * 60_000;

const globalForEvents = globalThis as unknown as { __mrtaEventChain?: Promise<unknown>; __mrtaEventCursor?: number };

/** Projects new activity, comments and audit events onto ticket timelines. Serialized. */
export function projectTicketEvents(): Promise<number> {
  const previous = globalForEvents.__mrtaEventChain ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(() => project());
  globalForEvents.__mrtaEventChain = next.catch(() => undefined);
  return next;
}

async function project() {
  const started = Date.now();
  const since = new Date((globalForEvents.__mrtaEventCursor ?? started - FIRST_RUN_WINDOW_MS) - LOOKBACK_MS);
  const written = (await projectActivities(since)) + (await projectComments(since)) + (await projectAudits(since));
  globalForEvents.__mrtaEventCursor = started;
  return written;
}

function actorTypeOf(name: string, requesterName: string): ActorType {
  if (name === AUTOMATION_NAME) return "AUTOMATION";
  if (SYSTEM_ACTORS.has(name)) return "SYSTEM";
  if (name === requesterName) return "EMPLOYEE";
  return "TECHNICIAN";
}

const statusLabel = (s: string) => STATUS_LABELS[s as TicketStatus] ?? s.replaceAll("_", " ").toLowerCase();

/** TicketActivity → timeline. Returns null for activity that isn't timeline material. */
export function eventFromActivity(a: { id: string; action: string; actor: string; details: string | null; timestamp: Date; ticketId: string }, requesterName: string): Omit<EventInput, "dedupeKey" | "source" | "ticketId"> | null {
  const actorType = actorTypeOf(a.actor, requesterName);
  const base = { at: a.timestamp, actorType, actorName: a.actor, detail: a.details };
  const who = actorType === "TECHNICIAN" ? a.actor : actorType === "SYSTEM" ? org().serviceDeskName : actorType === "EMPLOYEE" ? "You" : a.actor;
  switch (a.action) {
    case "CREATED":
      return { ...base, category: "TICKET_CREATED", description: `Your ticket was received by the ${org().serviceDeskName}.`, outcome: "SUCCESS" };
    case "ASSIGNED": {
      const to = a.details?.match(/^Assigned to (.+)$/)?.[1];
      return to
        ? { ...base, category: "TICKET_ASSIGNED", description: `${to} was assigned to your ticket.`, outcome: "INFO" }
        : { ...base, category: "TICKET_ASSIGNED", description: `Your ticket went back to the ${org().serviceDeskName} queue for the next available technician.`, outcome: "INFO" };
    }
    case "STATUS_CHANGED": {
      const to = a.details?.match(/->\s*([A-Z_]+)/)?.[1];
      if (to === "IN_PROGRESS") return { ...base, category: "INVESTIGATION_STARTED", description: `${who} started working on your ticket.`, outcome: "IN_PROGRESS" };
      if (to === "RESOLVED") return { ...base, category: "TICKET_RESOLVED", description: `${who} resolved your ticket.`, outcome: "SUCCESS" };
      if (to === "CLOSED") return { ...base, category: "TICKET_CLOSED", description: `${who} closed your ticket.`, outcome: "SUCCESS" };
      if (to === "REOPENED") return { ...base, category: "TICKET_REOPENED", description: `${who} reopened your ticket.`, outcome: "INFO" };
      if (to === "PENDING_USER") return { ...base, category: "STATUS_CHANGED", description: "The technician needs information from you — see the conversation below.", outcome: "INFO" };
      if (to) return { ...base, category: "STATUS_CHANGED", description: `Ticket status changed to ${statusLabel(to)}.`, outcome: "INFO" };
      if (/In Progress/.test(a.details ?? "")) return { ...base, category: "STATUS_CHANGED", description: "Your reply moved the ticket back to In Progress.", outcome: "INFO" };
      return null;
    }
    case "RESOLUTION_VERIFIED":
      return { ...base, category: "VERIFICATION_PASSED", description: "IT's automated checks confirmed the fix.", outcome: "SUCCESS" };
    case "AUTO_RESOLVED":
      return { ...base, actorType: "SYSTEM", category: "TICKET_RESOLVED", description: "Your issue has been resolved — IT's automated checks confirmed the fix. The ticket closes in 60 seconds if the fix holds.", outcome: "SUCCESS" };
    case "AUTO_REOPENED":
      return { ...base, actorType: "SYSTEM", category: "TICKET_REOPENED", description: "The problem came back before the ticket closed, so it was reopened.", outcome: "FAILED" };
    case "AUTO_CLOSED":
      return { ...base, actorType: "SYSTEM", category: "TICKET_CLOSED", description: "Your ticket was closed — the fix held.", outcome: "SUCCESS" };
    case "REOPENED_BY_REQUESTER":
      return { ...base, actorType: "EMPLOYEE", category: "TICKET_REOPENED", description: "You reopened the ticket because the problem isn't fixed.", outcome: "INFO" };
    case "ACCESS_REQUEST_SUBMITTED":
      return { ...base, actorType: "EMPLOYEE", category: "STATUS_CHANGED", description: "You submitted a shared drive access request.", outcome: "SUCCESS" };
    case "AWAITING_APPROVAL":
      return { ...base, actorType: "SYSTEM", category: "STATUS_CHANGED", description: "Your request is waiting for approval from the shared drive's owner.", outcome: "IN_PROGRESS" };
    case "AWAITING_ADMIN_REVIEW":
      return { ...base, actorType: "SYSTEM", category: "STATUS_CHANGED", description: "Your request is waiting for review by IT administrators.", outcome: "IN_PROGRESS" };
    case "ACCESS_REQUEST_APPROVED":
      return { ...base, category: "STATUS_CHANGED", description: `${a.actor} approved your request.`, outcome: "SUCCESS" };
    case "ACCESS_REQUEST_DENIED":
      return { ...base, category: "TICKET_CLOSED", description: `${a.actor} denied your request${a.details?.includes(": ") ? ` — ${a.details.slice(a.details.indexOf(": ") + 2)}` : ""}. No access was granted.`, outcome: "FAILED" };
    case "ACCESS_REQUEST_FULFILLING":
      return { ...base, category: "CORRECTIVE_ACTION_STARTED", description: `${who} is updating your access permissions in Active Directory.`, outcome: "IN_PROGRESS" };
    case "ACCESS_REQUEST_VERIFIED":
      return { ...base, category: "VERIFICATION_PASSED", description: "IT verified that you can open the shared drive with the access you asked for.", outcome: "SUCCESS" };
    case "ACCESS_REQUEST_VERIFY_FAILED":
      return { ...base, category: "VERIFICATION_FAILED", description: "IT couldn't confirm your access yet. A technician will review it.", outcome: "FAILED" };
    case "AWAITING_REQUESTER":
      return { ...base, category: "STATUS_CHANGED", description: "The technician is waiting for your reply.", outcome: "INFO" };
    default:
      // Work notes, attachments, withdrawn notes, related reports: technicians only.
      return { ...base, category: "STATUS_CHANGED", description: a.action.replaceAll("_", " ").toLowerCase(), visibility: "INTERNAL", outcome: "INFO" };
  }
}

async function projectActivities(since: Date) {
  const rows = await prisma.ticketActivity.findMany({
    where: { timestamp: { gte: since }, action: { not: "COMMENT_ADDED" } },
    include: { ticket: { select: { requestingEmployee: { select: { displayName: true } } } } },
    orderBy: { timestamp: "asc" },
    take: 2000,
  });
  let n = 0;
  for (const a of rows) {
    if (a.actor === AUTOMATION_NAME) continue; // the executor records its own steps
    const e = eventFromActivity(a, a.ticket.requestingEmployee.displayName);
    if (e && (await recordEvent({ ...e, ticketId: a.ticketId, source: "ACTIVITY", dedupeKey: `act:${a.id}` }))) n++;
  }
  return n;
}

async function projectComments(since: Date) {
  const rows = await prisma.ticketComment.findMany({ where: { createdAt: { gte: since }, visibility: "CUSTOMER", authorType: { in: ["TECHNICIAN", "SYSTEM"] } }, orderBy: { createdAt: "asc" }, take: 1000 });
  let n = 0;
  for (const c of rows) {
    const actorType: ActorType = c.authorName === AUTOMATION_NAME ? "AUTOMATION" : c.authorType === "SYSTEM" ? "SYSTEM" : "TECHNICIAN";
    if (await recordEvent({ ticketId: c.ticketId, at: c.createdAt, category: "TECHNICIAN_NOTE", description: c.body, actorType, actorName: c.authorName, outcome: "INFO", source: "COMMENT", dedupeKey: `comment:${c.id}` })) n++;
  }
  return n;
}

/** Audit actions that are about tickets, sessions or the app itself — never troubleshooting. */
const NOT_TROUBLESHOOTING = /^(TICKET_|CREATE_TICKET|PORTAL_|HINT_|SIMULATION_|TRAINING_|KB_|LINK_KB|UNLINK_KB|CREATE_KB|UPDATE_KB|DELETE_KB|CONVERT_TICKET|SCENARIO_|ARCHIVED|LICENSE_CAPACITY|PERMISSION_DENIED|OPERATOR_|CREATE_OPERATOR|DELETE_OPERATOR|CHANGE_OPERATOR|RESERVE_COMPUTER|RELEASE_COMPUTER|MAJOR_INCIDENT_|EMPLOYEE_REPLIED|EMPLOYEE_ACTION|CREATE_PORTAL|DELETE_PORTAL|RESET_PORTAL|PROVISION_STAFF|STATUS_CHANGED|UNASSIGNED|CREATED|ACCESS_REQUEST_|MONITOR_)/;

const SERVICE_NAMES: Record<string, string> = {
  Spooler: "printing service (Print Spooler)",
  wuauserv: "Windows Update service",
  Dnscache: "DNS Client service",
  Dhcp: "DHCP Client service",
  WinDefend: "Microsoft Defender Antivirus service",
  MpsSvc: "Windows Firewall service",
  WlanSvc: "Wi-Fi service (WLAN AutoConfig)",
  LanmanWorkstation: "network drive service (Workstation)",
  AudioSrv: "Windows Audio service",
  BITS: "Background Intelligent Transfer service",
  bthserv: "Bluetooth Support service",
};
export const friendlyService = (name: string, displayName?: string | null) => SERVICE_NAMES[name] ?? (displayName ? `${displayName} service` : `${name} service`);

/** Employee-facing wording for an audited action on one of the ticket's resources. */
export function describeAudit(a: { action: string; details: string | null; success: boolean; relatedId: string | null }, where: string): { category: EventInput["category"]; text: string } | null {
  const d = a.details ?? "";
  const verbs: Record<string, [EventInput["category"], string]> = {
    REMOTE_SESSION_CONNECT: ["DIAGNOSTIC_PERFORMED", `connected to ${where} remotely to investigate`],
    REMOTE_SESSION_DENIED: ["DIAGNOSTIC_PERFORMED", `tried to connect to ${where} remotely`],
    REMOTE_SESSION_DISCONNECT: ["DIAGNOSTIC_PERFORMED", `ended the remote session to ${where}`],
    HARDWARE_DIAGNOSTICS: ["DIAGNOSTIC_PERFORMED", `ran hardware diagnostics on ${where}`],
    DEVICE_HARDWARE_SCAN: ["DIAGNOSTIC_PERFORMED", `scanned ${where} for hardware changes`],
    WINDOWS_UPDATE_SCAN: ["DIAGNOSTIC_PERFORMED", `checked ${where} for Windows updates`],
    WINDOWS_UPDATE_INSTALL: ["CORRECTIVE_ACTION_COMPLETED", `installed Windows updates on ${where}`],
    DEVICE_NETWORK_ADAPTER: ["CORRECTIVE_ACTION_COMPLETED", /Ethernet enabled/.test(d) && !/Ethernet disabled/.test(d) ? `re-enabled the network adapter on ${where}` : `changed the network adapter settings on ${where}`],
    DEVICE_DNS_CHANGE: ["CORRECTIVE_ACTION_COMPLETED", `updated the DNS (name lookup) settings on ${where}`],
    DEVICE_IP_CONFIG: ["CORRECTIVE_ACTION_COMPLETED", `updated the IP address settings on ${where}`],
    DEVICE_SERVICE_STARTTYPE: ["CORRECTIVE_ACTION_COMPLETED", `changed the startup setting of the ${friendlyService(a.relatedId ?? "", d.match(/: (.+?) startup/)?.[1])} on ${where}`],
    DEVICE_RESTART: ["CORRECTIVE_ACTION_COMPLETED", `restarted ${where}`],
    DEVICE_SYNC: ["CORRECTIVE_ACTION_COMPLETED", `synced ${where} with Intune (device management)`],
    DEVICE_INTUNE_ENROLL: ["CORRECTIVE_ACTION_COMPLETED", `enrolled ${where} in Intune (device management)`],
    DEVICE_DRIVER_CHANGE: ["CORRECTIVE_ACTION_COMPLETED", `updated a device driver on ${where}`],
    DEVICE_DRIVER_INSTALL_FAILED: ["CORRECTIVE_ACTION_COMPLETED", `tried to install a device driver on ${where}`],
    DEVICE_SFC: ["CORRECTIVE_ACTION_COMPLETED", `ran a Windows system file check on ${where}`],
    DEVICE_DISM: ["CORRECTIVE_ACTION_COMPLETED", `repaired the Windows component store on ${where}`],
    DEVICE_APP_DEPLOY: ["CORRECTIVE_ACTION_COMPLETED", `installed software on ${where}`],
    DEVICE_APP_UNINSTALL: ["CORRECTIVE_ACTION_COMPLETED", `removed software from ${where}`],
    DEVICE_MAINTENANCE: ["CORRECTIVE_ACTION_COMPLETED", `ran a repair on ${where}`],
    DEVICE_BITLOCKER_ENABLE: ["CORRECTIVE_ACTION_COMPLETED", `turned on drive encryption on ${where}`],
    DEVICE_REMOTE_DESKTOP: ["CORRECTIVE_ACTION_COMPLETED", `changed remote access settings on ${where}`],
    DEVICE_PRIMARY_USER: ["CORRECTIVE_ACTION_COMPLETED", `updated who ${where} is registered to`],
    DEVICE_END_PROCESS: ["CORRECTIVE_ACTION_COMPLETED", `closed an unresponsive program on ${where}`],
    REGISTRY_SET: ["CORRECTIVE_ACTION_COMPLETED", `changed a system setting on ${where}`],
    REGISTRY_DELETE: ["CORRECTIVE_ACTION_COMPLETED", `removed a system setting on ${where}`],
    UNLOCK_AD_ACCOUNT: ["CORRECTIVE_ACTION_COMPLETED", "unlocked your account"],
    ENABLE_AD_ACCOUNT: ["CORRECTIVE_ACTION_COMPLETED", "restored access to your account"],
    DISABLE_AD_ACCOUNT: ["CORRECTIVE_ACTION_COMPLETED", "disabled your account"],
    RESET_PASSWORD: ["CORRECTIVE_ACTION_COMPLETED", "reset your password — you'll be given the new one separately"],
    SET_ACCOUNT_EXPIRATION: ["CORRECTIVE_ACTION_COMPLETED", "updated your account's expiry date"],
    SET_PASSWORD_NEVER_EXPIRES: ["CORRECTIVE_ACTION_COMPLETED", "updated your account's password settings"],
    ENTRA_MANUAL_SYNC: ["CORRECTIVE_ACTION_COMPLETED", "synced your account to Microsoft Entra ID"],
    ENTRA_REVOKE_SESSIONS: ["CORRECTIVE_ACTION_COMPLETED", "signed your account out of all sessions"],
    MOVE_OU: ["CORRECTIVE_ACTION_COMPLETED", "updated your account's directory settings"],
    UPDATE_EMPLOYEE: ["CORRECTIVE_ACTION_COMPLETED", "updated your account details"],
    ADD_GROUP_MEMBER: ["CORRECTIVE_ACTION_COMPLETED", "updated your access permissions"],
    REMOVE_GROUP_MEMBER: ["CORRECTIVE_ACTION_COMPLETED", "updated your access permissions"],
    LICENSE_ASSIGN: ["CORRECTIVE_ACTION_COMPLETED", "assigned a software license to your account"],
    LICENSE_REMOVE: ["CORRECTIVE_ACTION_COMPLETED", "removed a software license from your account"],
    ENTRA_APP_ASSIGN: ["CORRECTIVE_ACTION_COMPLETED", "gave your account access to an application"],
    ENTRA_ROLE_ASSIGN: ["CORRECTIVE_ACTION_COMPLETED", "updated your account's administrative roles"],
    MAILBOX_CHANGE: ["CORRECTIVE_ACTION_COMPLETED", "updated your mailbox settings"],
    PRINTER_RESTART_SPOOLER: ["CORRECTIVE_ACTION_COMPLETED", `restarted the print queue on ${where}`],
    PRINTER_STATUS_CHANGE: ["CORRECTIVE_ACTION_COMPLETED", /Online/.test(d) ? `brought ${where} back online` : `changed the status of ${where}`],
    PRINTER_CLEAR_QUEUE: ["CORRECTIVE_ACTION_COMPLETED", `cleared stuck print jobs on ${where}`],
    PRINTER_REINSTALL_DRIVER: ["CORRECTIVE_ACTION_COMPLETED", `reinstalled the driver for ${where}`],
    PRINTER_SUPPLY: ["CORRECTIVE_ACTION_COMPLETED", `replaced a supply in ${where}`],
    WORK_ORDER_CREATED: ["ISSUE_IDENTIFIED", `opened a hardware repair order for ${where}`],
    REPAIR_WORK_ORDER: ["CORRECTIVE_ACTION_COMPLETED", `worked on the hardware repair for ${where}`],
    PART_ORDERED: ["CORRECTIVE_ACTION_STARTED", `ordered a replacement part for ${where}`],
    ONSITE_CABLE_RECONNECT: ["CORRECTIVE_ACTION_COMPLETED", `reconnected the network cable on ${where}`],
    REPAIR_VERIFIED: ["VERIFICATION_PASSED", `verified the hardware repair on ${where}`],
    ASSET_CHECK_OUT: ["CORRECTIVE_ACTION_COMPLETED", "assigned equipment to you"],
    DRIVE_MAP: ["CORRECTIVE_ACTION_COMPLETED", "mapped a network drive for you"],
    DRIVE_UNMAP: ["CORRECTIVE_ACTION_COMPLETED", "removed an old network drive mapping"],
    DRIVE_RECONNECT: ["CORRECTIVE_ACTION_COMPLETED", "reconnected your network drive"],
    GPUPDATE: ["CORRECTIVE_ACTION_COMPLETED", `refreshed Group Policy on ${where}`],
    ADD_NESTED_GROUP: ["CORRECTIVE_ACTION_COMPLETED", "updated group permissions for your team"],
    FILE_SHARE_PERMISSION: ["CORRECTIVE_ACTION_COMPLETED", "updated permissions on the shared drive"],
    FILE_SHARE_NTFS: ["CORRECTIVE_ACTION_COMPLETED", "updated permissions on the shared drive"],
    FILE_SHARE_FOLDER_ACL: ["CORRECTIVE_ACTION_COMPLETED", "updated folder permissions on the shared drive"],
    FILE_SHARE_UPDATE: ["CORRECTIVE_ACTION_COMPLETED", "updated the shared drive's settings"],
    FILE_SERVER_STORAGE: ["CORRECTIVE_ACTION_COMPLETED", "freed up space on the file server"],
    GPO_DRIVE_MAPS: ["CORRECTIVE_ACTION_COMPLETED", "updated the drive mapping policy"],
    DNS_RECORD_CHANGE: ["CORRECTIVE_ACTION_COMPLETED", "corrected the file server's name record"],
    INFRA_SERVICE_START: ["CORRECTIVE_ACTION_COMPLETED", "restarted a service on the file server"],
    NETWORK_RESOURCE_STATUS_CHANGE: ["CORRECTIVE_ACTION_COMPLETED", "brought network equipment back online"],
    ASSIGN_COMPUTER: ["CORRECTIVE_ACTION_COMPLETED", "assigned a computer to you"],
  };
  if (a.action === "DEVICE_SERVICE_CHANGE") {
    const status = d.match(/set to (\w+)/)?.[1];
    const svc = friendlyService(a.relatedId ?? "", d.match(/: (.+) set to/)?.[1]);
    return { category: "CORRECTIVE_ACTION_COMPLETED", text: status === "Running" ? `started the ${svc} on ${where}` : `stopped the ${svc} on ${where}` };
  }
  const hit = verbs[a.action];
  if (hit) return { category: hit[0], text: hit[1] };
  if (NOT_TROUBLESHOOTING.test(a.action)) return null;
  return { category: "CORRECTIVE_ACTION_COMPLETED", text: `made a change related to ${where}` };
}

async function projectAudits(since: Date) {
  const audits = await prisma.auditEvent.findMany({
    where: { timestamp: { gte: since }, actor: { is: { isSystem: false } } },
    orderBy: { timestamp: "asc" },
    take: 2000,
  });
  const relevant = audits.filter((a) => !NOT_TROUBLESHOOTING.test(a.action) && (a.targetId || a.relatedId));
  if (!relevant.length) return 0;
  // Tickets still being worked (or within their closure window).
  const tickets = await prisma.ticket.findMany({
    where: { archived: false, status: { not: "CLOSED" } },
    select: { id: true, createdAt: true, requestingEmployeeId: true, resolutionCheck: true, scenarioDataJson: true, affectedDeviceId: true, affectedAssetId: true },
  });
  const byResource = new Map<string, { id: string; createdAt: Date; requester: string }[]>();
  for (const t of tickets) {
    for (const r of new Set([...ticketResourceIds(t), t.requestingEmployeeId])) {
      const list = byResource.get(r) ?? [];
      list.push({ id: t.id, createdAt: t.createdAt, requester: t.requestingEmployeeId });
      byResource.set(r, list);
    }
  }
  const targetIds = [...new Set(relevant.flatMap((a) => [a.targetId, a.relatedId].filter((x): x is string => !!x)))];
  const [devices, printers] = await Promise.all([
    prisma.device.findMany({ where: { id: { in: targetIds } }, select: { id: true, hostname: true, assignedEmployeeId: true } }),
    prisma.printer.findMany({ where: { id: { in: targetIds } }, select: { id: true, name: true } }),
  ]);
  const deviceById = new Map(devices.map((d) => [d.id, d]));
  const printerById = new Map(printers.map((p) => [p.id, p]));

  let n = 0;
  for (const a of relevant) {
    const matches = new Map<string, { id: string; createdAt: Date; requester: string }>();
    for (const key of [a.targetId, a.relatedId]) for (const t of (key && byResource.get(key)) || []) if (t.createdAt <= a.timestamp) matches.set(t.id, t);
    for (const t of matches.values()) {
      const device = a.targetId ? deviceById.get(a.targetId) : undefined;
      const printer = a.targetId ? printerById.get(a.targetId) : undefined;
      const where = device ? (device.assignedEmployeeId === t.requester ? `your computer (${device.hostname})` : `the computer ${device.hostname}`) : printer ? `the printer ${printer.name}` : a.targetType === "Employee" ? "your account" : "a system related to your ticket";
      const said = describeAudit(a, where);
      if (!said) continue;
      const text = a.success
        ? `The technician ${said.text}.`
        : said.text.startsWith("tried")
          ? `The technician ${said.text}, but it didn't succeed.`
          : `The technician tried to ${said.category === "DIAGNOSTIC_PERFORMED" ? "investigate" : "fix something on"} ${where}, but that attempt didn't succeed.`;
      if (
        await recordEvent({
          ticketId: t.id,
          at: a.timestamp,
          category: said.category,
          description: text,
          detail: `${a.action}: ${a.details ?? ""}`.trim(),
          actorType: "TECHNICIAN",
          actorName: a.actorName,
          resource: device?.hostname ?? printer?.name ?? null,
          outcome: a.success ? (said.category === "DIAGNOSTIC_PERFORMED" ? "INFO" : "SUCCESS") : "FAILED",
          source: "AUDIT",
          dedupeKey: `audit:${a.id}:${t.id}`,
        })
      )
        n++;
    }
  }
  return n;
}

// ---- stage and read models -----------------------------------------------------------

export type Stage = "WAITING" | "INVESTIGATING" | "DIAGNOSING" | "APPLYING_FIX" | "VERIFYING" | "RESOLVED" | "CLOSED";
export const STAGE_LABELS: Record<Stage, string> = {
  WAITING: "Waiting for Technician",
  INVESTIGATING: "Investigating",
  DIAGNOSING: "Diagnosing",
  APPLYING_FIX: "Applying Fix",
  VERIFYING: "Verifying Resolution",
  RESOLVED: "Resolved",
  CLOSED: "Closed",
};
export const STAGE_ORDER: Stage[] = ["WAITING", "INVESTIGATING", "DIAGNOSING", "APPLYING_FIX", "VERIFYING", "RESOLVED", "CLOSED"];

/** The current stage, from the ticket's status and what has actually happened since the last reopen. */
export function stageFor(ticket: { status: TicketStatus | string; assignedTechnicianId: string | null }, events: Pick<TicketEvent, "category">[]): Stage {
  if (ticket.status === "CLOSED") return "CLOSED";
  if (ticket.status === "RESOLVED") return "RESOLVED";
  let lastReopen = -1;
  events.forEach((e, i) => e.category === "TICKET_REOPENED" && (lastReopen = i));
  const current = events.slice(lastReopen + 1);
  for (let i = current.length - 1; i >= 0; i--) {
    switch (current[i].category) {
      case "VERIFICATION_STARTED":
        return "VERIFYING";
      case "CORRECTIVE_ACTION_STARTED":
      case "CORRECTIVE_ACTION_COMPLETED":
        return "APPLYING_FIX";
      case "ISSUE_IDENTIFIED":
      case "DIAGNOSTIC_PERFORMED":
      case "VERIFICATION_FAILED":
        return "DIAGNOSING";
      case "INVESTIGATION_STARTED":
        return "INVESTIGATING";
      case "AUTOMATION_STOPPED":
        return ticket.assignedTechnicianId ? "INVESTIGATING" : "WAITING";
    }
  }
  return ticket.status === "IN_PROGRESS" ? "INVESTIGATING" : "WAITING";
}

export interface TimelineEventView {
  id: number;
  at: string;
  category: string;
  categoryLabel: string;
  description: string;
  actorType: string;
  actorName: string;
  onBehalfOf: string | null;
  resource: string | null;
  outcome: string;
  diagnostic: string | null;
  detail?: string | null;
  visibility?: string;
}

const view = (e: TicketEvent, staff: boolean): TimelineEventView => ({
  id: e.id,
  at: e.at.toISOString(),
  category: e.category,
  categoryLabel: EVENT_CATEGORY_LABELS[e.category] ?? e.category,
  description: e.description,
  actorType: e.actorType,
  actorName: e.actorName,
  onBehalfOf: e.onBehalfOf,
  resource: e.resource,
  outcome: e.outcome,
  diagnostic: e.diagnostic,
  ...(staff ? { detail: e.detail, visibility: e.visibility } : {}),
});

const automationView = (run: { status: string; failureReason: string | null; takenOverByName: string | null } | null): { state: string; label: string; reason?: string | null } | null => {
  if (!run) return null;
  switch (run.status) {
    case "QUEUED":
    case "RUNNING":
      return { state: "RUNNING", label: `${AUTOMATION_NAME} is working on this now.` };
    case "SUCCEEDED":
      return { state: "SUCCEEDED", label: `${AUTOMATION_NAME} fixed this issue and IT's checks verified it.` };
    case "TAKEN_OVER":
      return { state: "TAKEN_OVER", label: `${run.takenOverByName ?? "A technician"} took over from ${AUTOMATION_NAME}.` };
    default:
      return { state: "FAILED", label: `${AUTOMATION_NAME} couldn't fix this automatically. Your ticket is waiting for a technician to review it.`, reason: run.failureReason };
  }
};

/**
 * The timeline and live state of one ticket. `audience: "employee"` returns only
 * customer-visible events; ownership is checked by the caller (portal service/route).
 */
export async function ticketTimeline(ticketId: string, audience: "employee" | "staff", afterId = 0) {
  const ticket = await prisma.ticket.findUnique({
    where: { id: ticketId },
    select: { id: true, status: true, assignedTechnicianId: true, assignedTechnician: { select: { displayName: true, isSystem: true } }, updatedAt: true, automationRun: { select: { status: true, failureReason: true, takenOverByName: true } } },
  });
  if (!ticket) return null;
  const visibility = audience === "employee" ? { visibility: "CUSTOMER" } : {};
  const all = await prisma.ticketEvent.findMany({ where: { ticketId, ...visibility }, orderBy: [{ at: "asc" }, { id: "asc" }] });
  const stage = stageFor(ticket, all);
  const auto = automationView(ticket.automationRun);
  return {
    ticket: {
      id: ticket.id,
      status: ticket.status,
      statusLabel: statusLabel(ticket.status),
      stage,
      stageLabel: STAGE_LABELS[stage],
      assignedTo: ticket.assignedTechnician?.displayName ?? null,
      assignedToAutomation: !!ticket.assignedTechnician?.isSystem,
      // The failure reason is technician-facing; employees get the plain-language label.
      automation: auto && (audience === "staff" ? auto : { state: auto.state, label: auto.label }),
      updatedAt: ticket.updatedAt.toISOString(),
    },
    events: all.filter((e) => e.id > afterId).map((e) => view(e, audience === "staff")),
    lastId: all.reduce((m, e) => Math.max(m, e.id), 0),
  };
}
