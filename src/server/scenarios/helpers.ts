import type { Employee } from "@prisma/client";
import type { Priority, ScenarioContext, Tx } from "@/server/scenarios/types";

/** Resource pickers and small fault helpers shared by every scenario file. */

const VIP_TITLE_PATTERN = /\b(Chief|President|Officer|VP|Vice President|Director|Head of)\b/i;
export const SOURCES = ["PHONE", "SELF_SERVICE_PORTAL", "EMAIL", "WALK_IN"] as const;
export const SLA_HOURS: Record<Priority, number> = { P1: 4, P2: 8, P3: 24, P4: 72 };
export const FIREWALL_BLOCK_RULE = "Block - Legacy Billing Port 8080";
export const BAD_DNS = "8.8.8.8,1.1.1.1";

export function escalate(employee: Employee, priority: Priority, impact: string, urgency: string) {
  if (!VIP_TITLE_PATTERN.test(employee.jobTitle)) return { priority, impact, urgency };
  const bumped: Record<Priority, Priority> = { P4: "P3", P3: "P2", P2: "P1", P1: "P1" };
  return { priority: bumped[priority], impact: "High", urgency: "High" };
}

export async function audit(ctx: ScenarioContext, action: string, targetType: string, targetId: string, details: string) {
  await ctx.tx.auditEvent.create({ data: { actorId: ctx.actor.id, actorName: ctx.actor.displayName, action, targetType, targetId, details } });
}

export async function pickEmployee(ctx: ScenarioContext, where: Record<string, unknown> = {}) {
  const all = await ctx.tx.employee.findMany({ where: { employmentStatus: "ACTIVE", ...where }, orderBy: { id: "asc" } });
  const free = all.filter((e) => !ctx.busy.has(e.id));
  return free.length ? ctx.rng.pick(free) : null;
}

/** A healthy, assigned, non-busy Windows device (and its primary user). */
export async function pickDevice(ctx: ScenarioContext, where: Record<string, unknown> = {}) {
  const all = await ctx.tx.device.findMany({
    where: {
      retired: false,
      assignedEmployeeId: { not: null },
      deviceType: { in: ["WINDOWS_LAPTOP", "WINDOWS_DESKTOP"] },
      onlineStatus: "ONLINE",
      assignedEmployee: { employmentStatus: "ACTIVE" },
      ...where,
    },
    include: { assignedEmployee: true },
    orderBy: { hostname: "asc" },
  });
  const free = all.filter((d) => !ctx.busy.has(d.id) && d.assignedEmployee && !ctx.busy.has(d.assignedEmployee.id));
  if (!free.length) return null;
  const device = ctx.rng.pick(free);
  return { device, employee: device.assignedEmployee! };
}

export function kind(device: { deviceType: string }) {
  return device.deviceType === "WINDOWS_DESKTOP" ? "desktop" : "laptop";
}

export async function setCompliance(tx: Tx, deviceId: string) {
  await tx.device.update({ where: { id: deviceId }, data: { complianceStatus: "NONCOMPLIANT", lastCheckIn: new Date() } });
}

export async function stopService(ctx: ScenarioContext, deviceId: string, serviceName: string) {
  const svc = await ctx.tx.deviceService.findUnique({ where: { deviceId_serviceName: { deviceId, serviceName } } });
  if (!svc || svc.status !== "Running") return false;
  await ctx.tx.deviceService.update({ where: { id: svc.id }, data: { status: "Stopped" } });
  return true;
}

