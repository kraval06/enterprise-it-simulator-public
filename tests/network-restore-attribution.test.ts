/**
 * Network Administration's Restore all ends simulated outages, and a ticket it fixed must credit
 * whoever clicked it, as a single Restore does. Only resources that really came back online are
 * credited: one whose own service is stopped stays down, and so do the tickets about it.
 * Mirrors the Spring test NetworkRestoreAttributionIT. Uses its own resources, removed afterwards.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { PrismaClient, type Operator, type NetworkResourceType } from "@prisma/client";
import { restoreAllNetworkResources, setNetworkResourceStatus } from "../src/server/services/networkService";
import { createTicket } from "../src/server/services/ticketService";
import { runLifecycleSweep } from "../src/server/services/ticketLifecycleService";
import { ensureSystemOperator } from "../src/lib/ticketGeneratorScheduler";
import { primaryAdmin } from "../src/server/services/administratorAccount";

const prisma = new PrismaClient();
let admin: Operator;
let system: Operator;
let requesterId: string;
const resourceIds: string[] = [];
const ticketIds: string[] = [];

before(async () => {
  admin = await prisma.operator.findUniqueOrThrow({ where: { username: primaryAdmin().username } });
  system = await ensureSystemOperator();
  requesterId = (await prisma.employee.findFirstOrThrow({ where: { employmentStatus: "ACTIVE", deletedAt: null }, orderBy: { id: "asc" } })).id;
});

after(async () => {
  // Leave nothing open or running that other suites could pick up.
  await prisma.ticket.updateMany({ where: { id: { in: ticketIds } }, data: { status: "CLOSED", archived: true } });
  await prisma.infraService.deleteMany({ where: { resourceId: { in: resourceIds } } });
  await prisma.networkResource.deleteMany({ where: { id: { in: resourceIds } } });
  await prisma.$disconnect();
});

async function resource(type: NetworkResourceType, name: string, ip: string, stoppedService = false) {
  const r = await prisma.networkResource.create({
    data: { type, name, ipAddress: ip, subnet: "10.91.0.0/24", status: "Online", ...(stoppedService ? { services: { create: [{ name: "LanmanServer", displayName: "Server", status: "Stopped" }] } } : {}) },
  });
  resourceIds.push(r.id);
  return r;
}

async function ticketAbout(resourceId: string, what: string) {
  const t = await createTicket(
    { type: "INC", shortDescription: `${what} is unreachable`, description: "Restore attribution test.", category: "Network", priority: "P3", impact: "Medium", urgency: "Medium", requestingEmployeeId: requesterId, resolutionCheck: `network_resource_online:${resourceId}`, slaHours: 8 },
    system
  );
  ticketIds.push(t.id);
  return t;
}

const credited = async (ticketId: string) => prisma.ticket.findUniqueOrThrow({ where: { id: ticketId }, select: { status: true, correctiveActionByName: true, resolutionNotes: true } });

test("Restore all credits the administrator on the tickets it fixed, and only for resources that came back online", async () => {
  const stamp = Date.now();
  const sw = await resource("SWITCH", `TEST-SW-RAA-${stamp}`, "10.91.0.2");
  const srv = await resource("FILE_SERVER", `TEST-FS-RAA-${stamp}`, "10.91.0.3", true);
  const swTicket = await ticketAbout(sw.id, sw.name);
  const srvTicket = await ticketAbout(srv.id, srv.name);
  // The outage is injected by someone else (the system), so only the restore can be credited.
  await setNetworkResourceStatus(sw.id, "Offline", system);
  await setNetworkResourceStatus(srv.id, "Offline", system);

  const since = new Date();
  const result = await restoreAllNetworkResources(admin);
  assert.ok(result.restored.some((r) => r.name === sw.name && r.to === "Online"));
  assert.ok(result.restored.some((r) => r.name === srv.name && r.to === "Degraded"), "a really stopped service keeps the server down");

  // The summary entry is kept; each resource back online also gets a single Restore's entry, and nothing else does
  // (by actor: the system's own outage entries can share a millisecond with `since`).
  const summary = await prisma.auditEvent.findFirstOrThrow({ where: { action: "NETWORK_RESOURCES_RESTORE_ALL", timestamp: { gte: since } }, orderBy: { timestamp: "desc" } });
  assert.equal(summary.targetId, "*");
  assert.match(summary.details ?? "", new RegExp(`${sw.name} Offline→Online`));
  assert.match(summary.details ?? "", new RegExp(`${srv.name} Offline→Degraded`));
  const perResource = await prisma.auditEvent.findMany({ where: { action: "NETWORK_RESOURCE_STATUS_CHANGE", actorId: admin.id, timestamp: { gte: since }, targetId: { in: [sw.id, srv.id] } } });
  assert.deepEqual(perResource.map((a) => [a.targetId, a.actorName]), [[sw.id, admin.displayName]]);

  await runLifecycleSweep();
  const fixed = await credited(swTicket.id);
  assert.equal(fixed.status, "RESOLVED");
  assert.equal(fixed.correctiveActionByName, admin.displayName, "credited to whoever clicked Restore all");
  assert.doesNotMatch(fixed.resolutionNotes ?? "", /no corrective action was recorded/);
  const stillDown = await credited(srvTicket.id);
  assert.notEqual(stillDown.status, "RESOLVED", "the server is still down: its ticket stays open");
  assert.equal(stillDown.correctiveActionByName, null);
});

test("a single Restore still credits the administrator", async () => {
  const sw = await resource("SWITCH", `TEST-SW-RS-${Date.now()}`, "10.91.0.4");
  const t = await ticketAbout(sw.id, sw.name);
  await setNetworkResourceStatus(sw.id, "Offline", system);
  await setNetworkResourceStatus(sw.id, "Online", admin);
  await runLifecycleSweep();
  const r = await credited(t.id);
  assert.equal(r.status, "RESOLVED");
  assert.equal(r.correctiveActionByName, admin.displayName);
});

test("Restore all again: a resource that stays down gets no new entry", async () => {
  const srv = await resource("FILE_SERVER", `TEST-FS-RA2-${Date.now()}`, "10.91.0.5", true);
  await setNetworkResourceStatus(srv.id, "Degraded", system);
  const since = new Date();
  const result = await restoreAllNetworkResources(admin);
  assert.ok(!result.restored.some((r) => r.name === srv.name), "already what its services say: unchanged");
  assert.ok(result.stillDown.includes(srv.name));
  assert.equal(await prisma.auditEvent.count({ where: { action: "NETWORK_RESOURCE_STATUS_CHANGE", actorId: admin.id, targetId: srv.id, timestamp: { gte: since } } }), 0);
});
