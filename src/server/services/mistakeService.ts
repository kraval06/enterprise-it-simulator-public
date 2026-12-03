import { prisma } from "@/lib/prisma";
import { ScenarioRejected, writeScenarioTicket } from "@/server/scenarios/engine";
import { getScenario } from "@/server/scenarios/definitions";
import { SECONDARY_ID } from "@/server/scenarios/secondary";
import { excludedRequesterIds } from "@/server/services/requesterPolicy";
import { splitCheck, validateResolution } from "@/server/services/resolutionValidator";
import { riskOf } from "@/lib/adminRisk";
import { ensureSystemOperator } from "@/server/services/systemOperator";
import type { AuditEvent, Employee, Prisma, SimulationSession } from "@prisma/client";
import type { ScenarioGuide, ScenarioView } from "@/server/scenarios/types";
import { srv } from "@/lib/org";

type Severity = "MINOR" | "RECOVERABLE" | "SERIOUS";

/**
 * Consequences of a technician's own actions, worked out from what the audit log says
 * they did and what's now actually true, never from a score table. A change counts as
 * legitimate if it's connected to work in the queue; looking around changes nothing and
 * never gets here. If a change caused real harm to someone with no ticket about it, that
 * person now has a real problem and raises a real ticket, with its own validator.
 */

interface Finding {
  kind: string;
  severity: Severity;
  description: string;
  targetType: string;
  targetId: string;
  /** Passes once it's been put right. Absent when there's nothing left to put right. */
  check: string | null;
  /** Raises a ticket from this person. */
  ticket?: { employeeId: string; deviceId?: string; short: string; voice: string; subcategory: string; category: string; guide: Omit<ScenarioGuide, "affected">; view: ScenarioView; priority?: "P2" | "P3" };
  /** Minutes someone was without service, where it's a fixed fact rather than time to repair. */
  simulatedDowntimeMin?: number;
}

const toolRdp = { appId: "remote-desktop", name: "Remote Desktop Connection" };
const toolAduc = { appId: "active-directory", name: "Active Directory Users and Computers" };

/** Everything open tickets are about: a change to these is presumed to be part of the work. */
/**
 * Everything open tickets are about. A ticket resolved since `since` still counts: the
 * action being assessed may be the very fix that resolved it.
 */
async function workingSet(sessionId: string, since: Date = new Date()) {
  const tickets = await prisma.ticket.findMany({ where: { sessionId, archived: false }, select: { resolvedAt: true, requestingEmployeeId: true, affectedDeviceId: true, affectedAssetId: true, resolutionCheck: true, scenarioDataJson: true, status: true } });
  const ids = new Set<string>();
  for (const t of tickets) {
    if ((t.status === "CLOSED" || t.status === "RESOLVED") && !(t.resolvedAt && t.resolvedAt >= since)) continue;
    ids.add(t.requestingEmployeeId);
    if (t.affectedDeviceId) ids.add(t.affectedDeviceId);
    if (t.affectedAssetId) ids.add(t.affectedAssetId);
    if (t.resolutionCheck) for (const c of splitCheck(t.resolutionCheck)) c.args.forEach((a) => ids.add(a));
    if (t.scenarioDataJson) {
      try {
        Object.values(JSON.parse(t.scenarioDataJson) as Record<string, string>).forEach((v) => ids.add(String(v)));
      } catch {
        // malformed metadata is repaired by the integrity audit
      }
    }
  }
  return ids;
}

const AUDIT_NOTE = "Find what changed in the Audit Log. There's no universal undo: reverse it with the same tool that made the change.";

async function primaryUser(deviceId: string) {
  return (await prisma.device.findUnique({ where: { id: deviceId }, include: { assignedEmployee: true } }))?.assignedEmployee ?? null;
}

function people(e: Employee) {
  return `${e.displayName} (${e.username})`;
}

/** The rule for one audit event: null when it did no harm. */
async function assess(ev: AuditEvent, working: Set<string>): Promise<Finding | null> {
  const id = ev.targetId;
  if (!id) return null;
  const related = ev.relatedId ?? "";
  const known = (...ids: (string | null | undefined)[]) => ids.some((x) => !!x && working.has(x));

  switch (ev.action) {
    case "DISABLE_AD_ACCOUNT": {
      if (known(id)) return null;
      const e = await prisma.employee.findUnique({ where: { id } });
      if (!e || e.adEnabled || e.employmentStatus !== "ACTIVE") return null;
      return { kind: "WRONG_ACCOUNT_DISABLED", severity: "SERIOUS", description: `Disabled ${people(e)}, an active employee with no related ticket.`, targetType: "Employee", targetId: id, check: `account_unlocked:${id}`, ticket: { employeeId: id, short: "I got locked out of everything out of nowhere", voice: "It says my account has been disabled. I'm still employed here, right?", category: "Account Management", subcategory: "Disabled Account", priority: "P2", guide: { direction: "This started right after an admin action. Check the Audit Log for this person.", rootCause: `${e.displayName}'s account was disabled by mistake.`, tool: toolAduc, diagnosis: [`ADUC shows ${e.displayName} disabled.`, `The Audit Log shows DISABLE_AD_ACCOUNT by ${ev.actorName}.`], fix: [`Enable ${e.displayName}'s account in ADUC.`], powershell: [`Enable-ADAccount ${e.username}`], verify: ["ADUC shows the account enabled."], note: AUDIT_NOTE }, view: { now: "it still says my account's disabled", fixedLine: "I'm back in, thanks.", retryAction: "tried signing in", error: "Your account has been disabled. Please see your system administrator.", app: null } } };
    }
    case "RESET_PASSWORD": {
      if (known(id)) return null;
      const e = await prisma.employee.findUnique({ where: { id } });
      if (!e) return null;
      return { kind: "WRONG_PASSWORD_RESET", severity: "RECOVERABLE", description: `Reset the password of ${people(e)}, who didn't ask for it and has no ticket.`, targetType: "Employee", targetId: id, check: `password_reset:${id}:${ev.timestamp.getTime() + 1}`, ticket: { employeeId: id, short: "My password stopped working", voice: "My password stopped working this morning, and I didn't change it.", category: "Account Management", subcategory: "Password", guide: { direction: "The password changed with nobody asking. The Audit Log says who and when.", rootCause: `${e.displayName}'s password was reset by mistake.`, tool: toolAduc, diagnosis: [`The Audit Log shows RESET_PASSWORD by ${ev.actorName} with no ticket.`], fix: [`Reset ${e.displayName}'s password again and give them the temporary one directly.`], powershell: [], verify: ["ADUC shows a new password date."], note: AUDIT_NOTE }, view: { now: "my password still doesn't work", fixedLine: "The new password works.", retryAction: "tried signing in", error: "The user name or password is incorrect.", app: null } } };
    }
    case "REMOVE_GROUP_MEMBER": {
      if (known(related, id)) return null;
      const [e, g] = await Promise.all([prisma.employee.findUnique({ where: { id: related } }), prisma.securityGroup.findUnique({ where: { id } })]);
      if (!e || !g) return null;
      if (await prisma.groupMembership.findUnique({ where: { employeeId_groupId: { employeeId: e.id, groupId: g.id } } })) return null;
      return { kind: "REQUIRED_GROUP_REMOVED", severity: "RECOVERABLE", description: `Removed ${people(e)} from ${g.name} without a ticket asking for it.`, targetType: "Employee", targetId: e.id, check: `group_member:${e.id}:${g.id}`, ticket: { employeeId: e.id, short: "I suddenly don't have access to things", voice: "It says I don't have permission for things I used yesterday.", category: "Account Management", subcategory: "Group Membership", guide: { direction: "Access vanished for one person. Compare group membership and the Audit Log.", rootCause: `${e.displayName} was removed from ${g.name}.`, tool: toolAduc, diagnosis: [`The Audit Log shows REMOVE_GROUP_MEMBER: ${e.displayName} from ${g.name}.`], fix: [`Add ${e.displayName} back to ${g.name}.`], powershell: [`Add-ADGroupMember -Identity "${g.name}" -Members ${e.username}`], verify: [`${e.displayName} is in ${g.name}.`], note: AUDIT_NOTE }, view: { now: "it still says I don't have permission", fixedLine: "I can get in again.", retryAction: "tried again", error: "You don't have permission to access this resource.", app: null } } };
    }
    case "ADD_GROUP_MEMBER": {
      if (known(related, id)) return null;
      const [e, g] = await Promise.all([prisma.employee.findUnique({ where: { id: related } }), prisma.securityGroup.findUnique({ where: { id } })]);
      if (!e || !g) return null;
      if (!(await prisma.groupMembership.findUnique({ where: { employeeId_groupId: { employeeId: e.id, groupId: g.id } } }))) return null;
      // Too much access doesn't hurt the employee, so nobody complains: it's a finding, not a ticket.
      return { kind: "UNNECESSARY_ACCESS", severity: /admin/i.test(g.name) ? "SERIOUS" : "RECOVERABLE", description: `Added ${people(e)} to ${g.name} with no ticket asking for it.`, targetType: "Employee", targetId: e.id, check: `not_group_member:${e.id}:${g.id}` };
    }
    case "DEVICE_APP_DEPLOY": {
      if (known(id) || !ev.success) return null;
      const device = await prisma.device.findUnique({ where: { id }, select: { hostname: true } });
      if (!device || !related) return null;
      return { kind: "WRONG_DEVICE_DEPLOYMENT", severity: "MINOR", description: `Deployed ${related} to ${device.hostname} with no ticket asking for it.`, targetType: "Device", targetId: id, check: `software_removed:${id}:${related}` };
    }
    case "DEVICE_DRIVER_CHANGE": {
      const row = await prisma.deviceDriver.findUnique({ where: { id: related } });
      if (!row) return null;
      if (known(id, related)) {
        // Even on the right ticket, installing a bad driver is still a mistake: but the existing ticket covers it.
        const health = await validateResolution(`driver_ok:${row.id}`);
        if (health.ok || !/installed|updated/.test(ev.details ?? "")) return null;
        return { kind: "BAD_DRIVER_INSTALLED", severity: "RECOVERABLE", description: `Installed a driver that doesn't work on ${row.friendlyName}. ${health.reason}`, targetType: "Device", targetId: id, check: `driver_ok:${row.id}` };
      }
      const health = await validateResolution(`driver_ok:${row.id}`);
      if (health.ok) return null;
      const e = await primaryUser(id);
      const device = await prisma.device.findUnique({ where: { id }, select: { hostname: true } });
      if (!e) return null;
      return { kind: "BAD_DRIVER_INSTALLED", severity: "SERIOUS", description: `A driver change on ${device?.hostname} broke ${row.friendlyName}. ${health.reason}`, targetType: "Device", targetId: id, check: `driver_ok:${row.id}`, ticket: { employeeId: e.id, deviceId: id, short: `${row.deviceClass === "Net" ? "My network" : row.friendlyName} stopped working out of nowhere`, voice: `${row.deviceClass === "Net" ? "My network" : "It"} stopped working a few minutes ago. I didn't do anything.`, category: "Drivers", subcategory: row.deviceClass, guide: { direction: "It broke right after a driver change. Check the Audit Log, then Device Manager.", rootCause: `${row.friendlyName} on ${device?.hostname} is on a driver that doesn't work.`, tool: toolRdp, diagnosis: [`The Audit Log shows DEVICE_DRIVER_CHANGE on ${device?.hostname}.`, `Device Manager > ${row.friendlyName} > Properties shows the problem code.`, row.deviceClass === "Net" ? "If it's offline, use the out-of-band console." : "Connect with Remote Desktop."], fix: [`Device Manager > ${row.friendlyName} > Roll Back Driver, or use the action that reverses what was done.`], powershell: [], verify: [`${row.friendlyName} shows working.`], note: AUDIT_NOTE }, view: { now: "it's still not working", fixedLine: "It's working again.", retryAction: "tried it again", app: null }, priority: row.deviceClass === "Net" ? "P2" : "P3" } };
    }
    case "DEVICE_NETWORK_ADAPTER": {
      if (known(id)) return null;
      const device = await prisma.device.findUnique({ where: { id } });
      if (!device || device.onlineStatus === "ONLINE") return null;
      const e = await primaryUser(id);
      if (!e) return null;
      return { kind: "ADAPTER_DISABLED", severity: "SERIOUS", description: `Disabled the network adapters on ${device.hostname}, taking it offline.`, targetType: "Device", targetId: id, check: `device_online:${id}`, ticket: { employeeId: e.id, deviceId: id, short: "My computer just dropped off the network", voice: "I was in the middle of something and it just lost the network.", category: "Network", subcategory: "Adapter", priority: "P2", guide: { direction: "It went offline after an admin change. Remote Desktop can't reach it now.", rootCause: `The adapters on ${device.hostname} were disabled.`, tool: toolRdp, diagnosis: ["Connect with the out-of-band console.", "Network Connections shows the adapters disabled."], fix: ["Enable the adapters."], powershell: [], verify: [`${device.hostname} is online.`], note: AUDIT_NOTE }, view: { now: "there's still no network", fixedLine: "I'm back on the network.", retryAction: "checked the connection", app: null } } };
    }
    case "DEVICE_SERVICE_CHANGE": {
      if (known(id) || !related) return null;
      const svc = await prisma.deviceService.findUnique({ where: { deviceId_serviceName: { deviceId: id, serviceName: related } }, include: { device: { select: { hostname: true } } } });
      if (!svc || svc.status === "Running") return null;
      const e = await primaryUser(id);
      if (!e) return null;
      return { kind: "SERVICE_STOPPED", severity: "RECOVERABLE", description: `Stopped ${related} on ${svc.device.hostname} with no ticket asking for it.`, targetType: "Device", targetId: id, check: `service_running:${id}:${related}`, ticket: { employeeId: e.id, deviceId: id, short: "Something on my computer stopped working just now", voice: "Something stopped working a moment ago. I didn't touch anything.", category: "Windows", subcategory: "Windows Service", guide: { direction: "It changed just now, from outside. Check the Audit Log for this computer.", rootCause: `${related} on ${svc.device.hostname} was stopped.`, tool: toolRdp, diagnosis: [`The Audit Log shows DEVICE_SERVICE_CHANGE: ${related}.`, `Services on ${svc.device.hostname} shows ${related} stopped.`], fix: [`Start ${related}.`], powershell: [`Connect-Computer ${svc.device.hostname}`, `Start-Service ${related}`], verify: [`${related} shows Running.`], note: AUDIT_NOTE }, view: { now: "it still isn't working", fixedLine: "It's working again.", retryAction: "tried it again", app: null } } };
    }
    case "DEVICE_RESTART": {
      if (known(id)) return null;
      const device = await prisma.device.findUnique({ where: { id }, select: { hostname: true } });
      if (!device) return null;
      return { kind: "WRONG_DEVICE_RESTART", severity: "MINOR", description: `Restarted ${device.hostname} with no ticket on it. Its user was interrupted.`, targetType: "Device", targetId: id, check: null, simulatedDowntimeMin: 4 };
    }
    case "DEVICE_PRINTER_REMOVE": {
      if (known(id, related)) return null;
      const [printer, e] = await Promise.all([prisma.printer.findUnique({ where: { id: related } }), primaryUser(id)]);
      if (!printer || !e) return null;
      const check = `printer_connected:${id}:${related}`;
      if ((await validateResolution(check)).ok) return null;
      const device = await prisma.device.findUnique({ where: { id }, select: { hostname: true } });
      return { kind: "PRINTER_REMOVED", severity: "RECOVERABLE", description: `Removed ${printer.name} from ${device?.hostname} with no ticket asking for it.`, targetType: "Device", targetId: id, check, ticket: { employeeId: e.id, deviceId: id, short: "My usual printer disappeared", voice: `${printer.name} was in my list this morning, and now it's gone.`, category: "Printing", subcategory: "Client", guide: { direction: "It was removed from this computer. Check the Audit Log.", rootCause: `${printer.name} was removed from ${device?.hostname}.`, tool: toolRdp, diagnosis: [`The Audit Log shows DEVICE_PRINTER_REMOVE on ${device?.hostname}.`], fix: [`Settings > Printers & scanners: add ${printer.name}.`], powershell: [], verify: [`${printer.name} is listed.`], note: AUDIT_NOTE }, view: { now: "the printer still isn't in my list", fixedLine: "It's back in my list.", retryAction: "looked in the print dialog", app: null } } };
    }
    case "DEVICE_DNS_CHANGE": {
      if (known(id)) return null;
      const check = `dns_correct:${id}`;
      if ((await validateResolution(check)).ok) return null;
      const [e, device] = await Promise.all([primaryUser(id), prisma.device.findUnique({ where: { id }, select: { hostname: true } })]);
      if (!e) return null;
      return { kind: "DNS_CHANGED", severity: "RECOVERABLE", description: `Changed the DNS servers on ${device?.hostname} with no ticket asking for it.`, targetType: "Device", targetId: id, check, ticket: { employeeId: e.id, deviceId: id, short: "Websites and drives just stopped working", voice: "Things stopped opening a moment ago, and everyone else is fine.", category: "Network", subcategory: "DNS", guide: { direction: "It only hit this computer, just now. Check the Audit Log, then its DNS settings.", rootCause: `The DNS servers on ${device?.hostname} were changed.`, tool: toolRdp, diagnosis: [`ipconfig /all on ${device?.hostname} shows the wrong DNS servers.`], fix: ["Set DNS back to automatic (10.10.1.10, 10.10.1.11)."], powershell: [], verify: [`nslookup ${srv("FS01")} works.`], note: AUDIT_NOTE }, view: { now: "things still won't open", fixedLine: "Everything's opening again.", retryAction: "tried again", app: null } } };
    }
    case "LINK_GPO": {
      if (known(id, related)) return null;
      const check = `gpo_not_linked:${id}:${related}`;
      if ((await validateResolution(check)).ok) return null;
      const [gpo, ou] = await Promise.all([prisma.groupPolicyObject.findUnique({ where: { id } }), prisma.organizationalUnit.findUnique({ where: { id: related } })]);
      if (!gpo || !ou) return null;
      const member = await prisma.employee.findFirst({ where: { organizationalUnitId: ou.id, employmentStatus: "ACTIVE", adEnabled: true }, orderBy: { username: "asc" } });
      return { kind: "WRONG_GPO_LINK", severity: "SERIOUS", description: `Linked "${gpo.name}" to ${ou.path} with no ticket asking for it.`, targetType: "GroupPolicyObject", targetId: id, check, ticket: member ? { employeeId: member.id, short: "My desktop's suddenly locked down", voice: "Things I normally use are blocked, and my teammates say the same.", category: "Group Policy", subcategory: "Security Filtering", guide: { direction: "A whole OU changed at once. What policy changed?", rootCause: `"${gpo.name}" was linked to ${ou.path}.`, tool: toolAduc, diagnosis: [`The Audit Log shows LINK_GPO for "${gpo.name}".`], fix: [`Unlink "${gpo.name}" from ${ou.path}.`], powershell: [], verify: ["The link is gone."], note: AUDIT_NOTE }, view: { now: "it's still locked down", fixedLine: "It's back to normal.", retryAction: "tried again", app: null } } : undefined };
    }
    case "ASSET_TRANSFER": {
      if (known(id, related) || !related) return null;
      const check = `asset_holder:${id}:${related}`;
      if ((await validateResolution(check)).ok) return null;
      const [asset, e] = await Promise.all([prisma.asset.findUnique({ where: { id } }), prisma.employee.findUnique({ where: { id: related } })]);
      if (!asset || !e) return null;
      return { kind: "WRONG_ASSET_REASSIGN", severity: "RECOVERABLE", description: `Reassigned ${asset.assetTag} away from ${people(e)} with no ticket asking for it.`, targetType: "Asset", targetId: id, check, ticket: { employeeId: e.id, short: "The asset system says my laptop isn't mine", voice: `I got an email saying ${asset.assetTag} was transferred. It's still on my desk.`, category: "Hardware", subcategory: "Asset Record", guide: { direction: "The asset record changed. Check the asset's history.", rootCause: `${asset.assetTag} was reassigned by mistake.`, tool: { appId: "asset-management", name: "IT Asset Management" }, diagnosis: [`The asset's history shows the transfer.`], fix: [`Transfer ${asset.assetTag} back to ${e.displayName}.`], powershell: [], verify: ["The asset shows the right person."], note: AUDIT_NOTE }, view: { now: "the record's still wrong", fixedLine: "The record looks right now.", retryAction: "checked the email", app: null } } };
    }
    case "TICKET_STATUS_CHANGE": {
      if (!/-> PENDING_VENDOR$/.test(ev.details ?? "")) return null;
      const t = await prisma.ticket.findUnique({ where: { id }, select: { number: true, category: true, resolutionCheck: true, status: true, scenarioId: true } });
      if (!t?.resolutionCheck || t.status !== "PENDING_VENDOR") return null;
      return { kind: "UNNEEDED_ESCALATION", severity: "MINOR", description: `Parked ${t.number} with a vendor, though it can be fixed in-house.`, targetType: "Ticket", targetId: id, check: `ticket_not_escalated:${id}` };
    }
    default:
      return null;
  }
}

function riskFor(kind: string, action: string) {
  return kind === "WRONG_DEVICE_RESTART" ? "MEDIUM" : riskOf(action);
}

/** A secondary ticket, unless one for this same problem is already open. */
async function raiseSecondaryTicket(session: SimulationSession, f: Finding & { ticket: NonNullable<Finding["ticket"]> }, now: Date) {
  const excluded = await excludedRequesterIds(session.id);
  if (excluded.has(f.ticket.employeeId)) return null;
  const check = f.check!;
  const duplicate = await prisma.ticket.findFirst({ where: { resolutionCheck: { contains: check }, archived: false, status: { notIn: ["RESOLVED", "CLOSED"] } }, select: { id: true } });
  if (duplicate) return duplicate.id;
  const def = getScenario(SECONDARY_ID)!;
  const system = await ensureSystemOperator();
  const e = await prisma.employee.findUniqueOrThrow({ where: { id: f.ticket.employeeId } });
  const guide: ScenarioGuide = { ...f.ticket.guide, affected: [{ label: "Requester", value: people(e) }] };
  try {
    const ticket = await prisma.$transaction((tx) =>
      writeScenarioTicket(tx, {
        built: {
          data: { employeeId: e.id, name: e.displayName, ...(f.ticket.deviceId ? { deviceId: f.ticket.deviceId } : {}), guideJson: JSON.stringify(guide), viewJson: JSON.stringify(f.ticket.view) },
          ticket: { type: "INC", shortDescription: f.ticket.short, description: `${e.displayName} (${e.username}) reports: ${f.ticket.voice}`, category: f.ticket.category, subcategory: f.ticket.subcategory, priority: f.ticket.priority ?? "P3", impact: "Medium", urgency: "Medium", requestingEmployeeId: e.id, affectedDeviceId: f.ticket.deviceId, source: "PHONE", employeeVoiceComment: f.ticket.voice, resolutionCheck: check },
        },
        scenarioId: def.id,
        scenarioTitle: def.title,
        tier: "INTERMEDIATE",
        actor: system,
        sessionId: session.id,
        now,
      })
    );
    return ticket.id;
  } catch (err) {
    if (err instanceof ScenarioRejected) return null;
    throw err;
  }
}

/**
 * Reads the audit log since the last pass. Runs after every console action and on the
 * heartbeat. Each event is judged once; only technician actions in an active session count.
 */
export async function processAdminActions(now = new Date()) {
  const session = await prisma.simulationSession.findFirst({ where: { status: "ACTIVE" }, orderBy: { startedAt: "desc" } });
  if (!session) return [];
  const since = session.actionsAssessedAt ?? session.startedAt;
  const events = await prisma.auditEvent.findMany({ where: { timestamp: { gt: since, lte: now }, success: true, actor: { is: { isSystem: false } } }, orderBy: { timestamp: "asc" } });
  await prisma.simulationSession.update({ where: { id: session.id }, data: { actionsAssessedAt: now } });
  const out = [];
  const working = events.length ? await workingSet(session.id, since) : new Set<string>();
  for (const ev of events) {
    const f = await assess(ev, working);
    if (!f) continue;
    if (await prisma.technicianMistake.findUnique({ where: { auditEventId: ev.id } })) continue;
    const secondaryTicketId = f.ticket && f.check ? await raiseSecondaryTicket(session, { ...f, ticket: f.ticket }, now) : null;
    out.push(
      await prisma.technicianMistake.create({
        data: { sessionId: session.id, actorId: ev.actorId, actorName: ev.actorName, auditEventId: ev.id, kind: f.kind, risk: riskFor(f.kind, ev.action), severity: f.severity, description: f.description, targetType: f.targetType, targetId: f.targetId, check: f.check, secondaryTicketId, createdAt: ev.timestamp, correctedAt: f.check ? null : now, downtimeMs: (f.simulatedDowntimeMin ?? 0) * 60_000 },
      })
    );
  }
  await reconcileMistakes(now, session.id);
  return out;
}

/** A mistake is corrected when what it broke is true again, however that was done. */
export async function reconcileMistakes(now = new Date(), sessionId?: string) {
  const open = await prisma.technicianMistake.findMany({ where: { correctedAt: null, check: { not: null }, ...(sessionId ? { sessionId } : {}) } });
  for (const m of open) {
    if ((await validateResolution(m.check)).ok) await prisma.technicianMistake.update({ where: { id: m.id }, data: { correctedAt: now, downtimeMs: now.getTime() - m.createdAt.getTime() } });
  }
}

export async function listMistakes(sessionId: string) {
  return prisma.technicianMistake.findMany({ where: { sessionId }, orderBy: { createdAt: "desc" } });
}

export type { Prisma };


export interface RiskAssessment {
  risk: "LOW" | "MEDIUM" | "HIGH";
  /** The confirmation's text. Plainer on Easy, terse on Hard. */
  warning: string | null;
  connected: boolean;
}

/** Whether a change about to be made is connected to work in the queue. Doesn't reveal which ticket. */
export async function assessAction(action: string, targetIds: string[]): Promise<RiskAssessment> {
  const risk = riskOf(action);
  if (risk === "LOW") return { risk, warning: null, connected: true };
  const session = await prisma.simulationSession.findFirst({ where: { status: "ACTIVE" }, orderBy: { startedAt: "desc" } });
  const working = session ? await workingSet(session.id) : new Set<string>();
  const connected = !session || targetIds.some((id) => working.has(id));
  const difficulty = session?.difficulty ?? "MEDIUM";
  let warning: string;
  if (difficulty === "EASY" && !connected) warning = "No open ticket mentions this target. Check you've got the right one: if this is a mistake, it can take someone out of service and raise a new ticket.";
  else if (difficulty === "HARD") warning = "This change takes effect immediately.";
  else warning = "This change affects a live user or system and takes effect immediately. Check the target before you continue.";
  return { risk, warning, connected };
}
