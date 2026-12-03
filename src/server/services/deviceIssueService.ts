import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import { ISSUE_KINDS, MAINTENANCE_OPS, opFor } from "@/lib/deviceIssues";
import type { Operator, Prisma } from "@prisma/client";

type Db = Prisma.TransactionClient | typeof prisma;

/** Applies a software fault to a computer, with the evidence a technician would find. */
export async function applyIssue(db: Db, deviceId: string, kind: string, now = new Date(), detail?: string) {
  const def = ISSUE_KINDS[kind];
  if (!def) throw new Error(`Unknown device issue ${kind}`);
  await db.deviceIssue.create({ data: { deviceId, kind, detail } });
  await db.eventLogEntry.create({ data: { deviceId, timestamp: new Date(now.getTime() - 25 * 60_000), level: def.level, source: def.source, eventId: def.eventId, message: def.event } });
}

export async function activeIssues(deviceId: string, db: Db = prisma) {
  return db.deviceIssue.findMany({ where: { deviceId, clearedAt: null }, orderBy: { createdAt: "desc" } });
}

/** System Tools: symptoms the computer shows, and the maintenance available. */
export async function getSystemTools(deviceId: string) {
  const issues = await activeIssues(deviceId);
  return {
    problems: issues.map((i) => ({ id: i.id, kind: i.kind, symptom: ISSUE_KINDS[i.kind]?.symptom ?? i.kind, source: ISSUE_KINDS[i.kind]?.source ?? "", event: ISSUE_KINDS[i.kind]?.event ?? "", since: i.createdAt.toISOString() })),
    operations: MAINTENANCE_OPS.map(({ id, label, description, group }) => ({ id, label, description, group })),
  };
}

/** Runs one operation on the computer: it clears the issue it's meant for and nothing else. */
export async function runMaintenance(deviceId: string, opId: string, actor: Operator) {
  const op = opFor(opId);
  if (!op) throw new Error("Unknown maintenance operation.");
  const device = await prisma.device.findUniqueOrThrow({ where: { id: deviceId } });
  if (op.needsNetwork && device.onlineStatus !== "ONLINE") throw new Error(`${op.label} needs a network connection, and ${device.hostname} is offline.`);
  const kinds = Object.entries(ISSUE_KINDS).filter(([, v]) => v.op === opId).map(([k]) => k);
  const now = new Date();
  const { count } = await prisma.deviceIssue.updateMany({ where: { deviceId, clearedAt: null, kind: { in: kinds } }, data: { clearedAt: now, clearedBy: actor.displayName } });
  await prisma.eventLogEntry.create({ data: { deviceId, level: "Information", source: "Maintenance", eventId: 1000, message: `${op.label} ran on ${device.hostname} (${actor.displayName}). ${count ? "A problem was repaired." : "Nothing needed repairing."}` } });
  await logAudit({ actor, action: "DEVICE_MAINTENANCE", targetType: "Device", targetId: deviceId, details: `${device.hostname}: ${op.label} — ${count ? "repaired a fault" : "no change"}` });
  return { message: count ? `${op.label} completed on ${device.hostname}. The problem it targets is gone.` : `${op.label} completed on ${device.hostname}. It found nothing to repair, so this isn't what's wrong.`, repaired: count > 0 };
}

/** Terminal spelling of an operation (w32tm /resync, cleanmgr, ...), or null. */
export function maintenanceForCommand(line: string) {
  return MAINTENANCE_OPS.find((o) => o.command?.test(line.trim())) ?? null;
}

// ── Mailboxes ─────────────────────────────────────────────────────────────────────

export async function ensureMailbox(employeeId: string, db: Db = prisma) {
  const existing = await db.employeeMailbox.findUnique({ where: { employeeId } });
  if (existing) return existing;
  let h = 0;
  for (const c of employeeId) h = (h * 31 + c.charCodeAt(0)) % 997;
  return db.employeeMailbox.create({ data: { employeeId, usedGB: 8 + (h % 30), quotaGB: 50 } });
}

export async function getMailbox(employeeId: string) {
  const m = await ensureMailbox(employeeId);
  return { ...m, delegateList: m.delegates ? m.delegates.split(",") : [], percentUsed: Math.round((m.usedGB / m.quotaGB) * 100) };
}

async function mailboxAudit(actor: Operator, employeeId: string, details: string) {
  const e = await prisma.employee.findUniqueOrThrow({ where: { id: employeeId }, select: { username: true } });
  await logAudit({ actor, action: "MAILBOX_CHANGE", targetType: "Employee", targetId: employeeId, details: `${e.username}: ${details}` });
}

/** Moves older mail to the archive, which frees most of a full mailbox. */
export async function enableMailboxArchive(employeeId: string, actor: Operator) {
  const m = await ensureMailbox(employeeId);
  if (m.archiveEnabled) throw new Error("The archive is already enabled for this mailbox.");
  await prisma.employeeMailbox.update({ where: { employeeId }, data: { archiveEnabled: true, usedGB: Math.round(m.usedGB * 0.4 * 10) / 10 } });
  await mailboxAudit(actor, employeeId, "in-place archive enabled");
}

export async function removeMailboxForwarding(employeeId: string, actor: Operator) {
  const m = await ensureMailbox(employeeId);
  if (!m.forwardingAddress) throw new Error("This mailbox has no forwarding rule.");
  await prisma.employeeMailbox.update({ where: { employeeId }, data: { forwardingAddress: null } });
  await mailboxAudit(actor, employeeId, `forwarding to ${m.forwardingAddress} removed`);
}

export async function setMailboxDelegate(employeeId: string, delegateUsername: string, add: boolean, actor: Operator) {
  const delegate = await prisma.employee.findUnique({ where: { username: delegateUsername }, select: { username: true } });
  if (!delegate) throw new Error(`No employee with username ${delegateUsername}.`);
  const m = await ensureMailbox(employeeId);
  const list = new Set(m.delegates ? m.delegates.split(",") : []);
  if (add) list.add(delegate.username);
  else list.delete(delegate.username);
  await prisma.employeeMailbox.update({ where: { employeeId }, data: { delegates: [...list].join(",") } });
  await mailboxAudit(actor, employeeId, `${delegate.username} ${add ? "granted" : "removed from"} Full Access`);
}
