import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import type { Operator } from "@prisma/client";

/** Admin fault-injection: toggles a network resource's status (e.g. simulate a switch or DC outage). */
export async function setNetworkResourceStatus(resourceId: string, status: "Online" | "Offline" | "Degraded", actor: Operator) {
  const resource = await prisma.networkResource.update({ where: { id: resourceId }, data: { status } });
  await logAudit({
    actor,
    action: "NETWORK_RESOURCE_STATUS_CHANGE",
    targetType: "NetworkResource",
    targetId: resourceId,
    details: `${resource.name} (${resource.type}) set to ${status}`,
  });
  return resource;
}

/** What a resource's status should be from its own services alone: no simulated outage. */
function statusFromServices(type: string, services: { status: string }[]): "Online" | "Offline" | "Degraded" {
  if (!services.some((s) => s.status !== "Running")) return "Online";
  return ["SWITCH", "ACCESS_POINT"].includes(type) ? "Offline" : "Degraded";
}

/**
 * Ends every simulated outage at once. Each resource goes back to what its own services
 * say (a server whose service is really stopped stays Degraded), so this never hides a
 * fault a ticket depends on. One audit entry lists what changed, and each resource that came
 * back online also gets the entry a single Restore writes, so tickets it fixed credit whoever
 * restored it (one only moved Offline→Degraded isn't fixed, so it gets none).
 */
export async function restoreAllNetworkResources(actor: Operator) {
  const down = await prisma.networkResource.findMany({ where: { status: { not: "Online" } }, include: { services: true }, orderBy: { name: "asc" } });
  const changed: { name: string; from: string; to: string }[] = [];
  for (const r of down) {
    const to = statusFromServices(r.type, r.services);
    if (to === r.status) continue;
    await prisma.networkResource.update({ where: { id: r.id }, data: { status: to } });
    changed.push({ name: r.name, from: r.status, to });
    if (to === "Online") {
      await logAudit({ actor, action: "NETWORK_RESOURCE_STATUS_CHANGE", targetType: "NetworkResource", targetId: r.id, details: `${r.name} (${r.type}) set to Online (Restore all)` });
    }
  }
  if (changed.length) {
    await logAudit({
      actor,
      action: "NETWORK_RESOURCES_RESTORE_ALL",
      targetType: "NetworkResource",
      targetId: "*",
      details: `Restored ${changed.length} resource(s): ${changed.map((c) => `${c.name} ${c.from}→${c.to}`).join(", ")}`,
    });
  }
  const stillDown = down.filter((r) => !changed.some((c) => c.name === r.name)).map((r) => r.name);
  return { restored: changed, stillDown };
}
