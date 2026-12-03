/**
 * The 17-step end-to-end demonstration, through the same service functions the portal,
 * Service Desk, File Server Manager and Network Monitoring routes call. Runs against the
 * throwaway test database (npm test).
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { PrismaClient, type Operator } from "@prisma/client";
import { primaryAdmin } from "../src/server/services/administratorAccount";
import { createPortalAccount, getOwnTicket } from "../src/server/services/portalService";
import { identityForEmployee, browse, thisPc, ExplorerError } from "../src/server/services/explorerService";
import { submitAccessRequest, decideAccessRequest, fulfillAccessRequest, pendingApprovalsFor, accessRequestForStaff } from "../src/server/services/accessRequestService";
import { listTicketQueue } from "../src/server/services/ticketQueueService";
import { runLifecycleSweep } from "../src/server/services/ticketLifecycleService";
import { effectiveShareAccess } from "../src/server/services/fileShareService";
import { signInUser } from "../src/server/services/driveMapService";
import { ensureReferenceData } from "../src/server/scenarios/referenceData";
import { ensureInfrastructure } from "../src/server/services/infrastructureService";
import { setNetworkResourceStatus } from "../src/server/services/networkService";
import { startServer } from "../src/server/services/fileServerAdminService";
import * as mon from "../src/server/services/monitoringService";
import { busyResourceIds } from "../src/server/scenarios/engine";

const prisma = new PrismaClient();
let admin: Operator;
let tech: Operator;
const made: string[] = [];
let clock = Date.now();
const poll = () => mon.pollMonitoring(new Date((clock += 61_000)), { force: true });

before(async () => {
  await ensureReferenceData();
  await ensureInfrastructure();
  admin = await prisma.operator.findUniqueOrThrow({ where: { username: primaryAdmin().username } });
  tech = await prisma.operator.findUniqueOrThrow({ where: { username: "tech" } });
  await mon.ensureMonitoring(undefined, { discoverAll: true });
  await poll();
});
after(async () => {
  await prisma.ticket.updateMany({ where: { id: { in: made } }, data: { archived: true, archivedAt: new Date(), archiveReason: "Test ticket (end-to-end suite)" } });
  await prisma.$disconnect();
});

test("[e2e] access request → approval → AD group → access → resolved; file server outage → monitoring, alerts, tickets → restore → recovered and resolved", async () => {
  const share = await prisma.fileShare.findFirstOrThrow({ where: { name: "Operations" } });
  const busy = await busyResourceIds();
  const staff = (await prisma.operator.findMany({ where: { staffEmployeeId: { not: null } }, select: { staffEmployeeId: true } })).map((o) => o.staffEmployeeId!);
  const people = await prisma.employee.findMany({
    where: { employmentStatus: "ACTIVE", adEnabled: true, deletedAt: null, portalAccount: null, id: { notIn: [...staff, share.ownerEmployeeId ?? ""] }, devices: { some: { retired: false, onlineStatus: "ONLINE", deviceType: { in: ["WINDOWS_LAPTOP", "WINDOWS_DESKTOP"] } } } },
    orderBy: { username: "asc" },
  });
  let employee = null;
  for (const p of people) if (!busy.has(p.id) && (await effectiveShareAccess(p.id, share.id)).level === "NONE" && !(await prisma.groupMembership.findFirst({ where: { employeeId: p.id, group: { name: "FS-Deny-Contractors" } } }))) {
    employee = p;
    break;
  }
  assert.ok(employee, "an employee without access to the Operations share");

  // 1. Sign in as the employee (portal login + Windows sign-in on their computer).
  const { id: opId } = await createPortalAccount(employee.id, "Portal123!", admin);
  const employeeOp = await prisma.operator.findUniqueOrThrow({ where: { id: opId } });
  await signInUser(employee.id);
  const me = await identityForEmployee(employee.id);
  assert.equal(me.employeeId, employee.id);

  // 2–3. Opening the restricted share is refused with Access Denied (Windows error 5).
  const denied = await browse(me, share.uncPath).then(() => null, (e: unknown) => e);
  assert.ok(denied instanceof ExplorerError, "browsing the share fails");
  assert.equal(denied.winCode, 5);
  assert.match(denied.message, /Access is denied/);

  // 4. Submit an access request from the portal.
  const r = await submitAccessRequest(employeeOp, employee, { shareId: share.id, level: "MODIFY", justification: "Joining the operations planning team next week." });
  const ticketId = r!.ticket.id;
  made.push(ticketId);
  const request = await prisma.accessRequest.findUniqueOrThrow({ where: { ticketId } });

  // 5. It's in the Service Desk queue, with its request panel.
  const queue = await listTicketQueue();
  assert.ok(JSON.stringify(queue).includes(ticketId), "visible in the Service Desk queue");
  const panel = await accessRequestForStaff(ticketId, tech);
  assert.equal(panel?.status, "PENDING_APPROVAL");
  assert.equal(panel?.canDecide, false, "a technician isn't the approver");

  // 6. The share owner approves it.
  const owner = await prisma.employee.findUniqueOrThrow({ where: { id: share.ownerEmployeeId! } });
  const ownerOp = (await prisma.operator.findFirst({ where: { OR: [{ employeeId: owner.id }, { staffEmployeeId: owner.id }], deletedAt: null } })) ?? (await prisma.operator.findUniqueOrThrow({ where: { id: (await createPortalAccount(owner.id, "Portal123!", admin)).id } }));
  assert.ok((await pendingApprovalsFor(ownerOp)).some((a) => a.id === request.id));
  await decideAccessRequest(request.id, "APPROVE", "Welcome to the team", ownerOp);

  // 7. Fulfilment updates the right AD group.
  const res = await fulfillAccessRequest(request.id, tech);
  assert.equal(res.group, "FS-Operations-Modify");
  const group = await prisma.securityGroup.findUniqueOrThrow({ where: { name: "FS-Operations-Modify" } });
  assert.ok(await prisma.groupMembership.findUnique({ where: { employeeId_groupId: { employeeId: employee.id, groupId: group.id } } }));

  // 8. The employee can open the share now.
  assert.equal((await effectiveShareAccess(employee.id, share.id)).level, "MODIFY");
  const listing = await browse(me, share.uncPath);
  assert.ok(listing);

  // 9. The ticket resolves with accurate notes.
  await runLifecycleSweep();
  const resolved = await prisma.ticket.findUniqueOrThrow({ where: { id: ticketId } });
  assert.equal(resolved.status, "RESOLVED");
  assert.match(resolved.resolutionNotes ?? "", /Modify access to .*Operations/);
  assert.match(resolved.resolutionNotes ?? "", new RegExp(`Approval: ${owner.displayName}`));
  assert.match(resolved.resolutionNotes ?? "", /AD group: FS-Operations-Modify/);
  assert.doesNotMatch(JSON.stringify(await getOwnTicket(employee.id, ticketId)), /AD group:/, "the employee's copy leaves out internal detail");

  // 10. The file server goes down.
  const fs = await prisma.networkResource.findUniqueOrThrow({ where: { name: share.server } });
  await setNetworkResourceStatus(fs.id, "Offline", admin);

  // 11. Monitoring reports it.
  await poll();
  const dash = await mon.monitoringDashboard(new Date(clock));
  assert.ok(dash.totals.down > 0);
  const ping = await prisma.monitorSensor.findFirstOrThrow({ where: { type: "PING", monitorDevice: { kind: "RESOURCE", targetId: fs.id } } });
  assert.equal(ping.status, "DOWN");
  const alert = dash.alerts.list.find((a) => a.targetId === fs.id && a.severity === "CRITICAL");
  assert.ok(alert, "a critical alert for the file server");

  // 12. The employee loses access to the share (and the drive shows unavailable).
  const offline = await browse(me, share.uncPath).then(() => null, (e: unknown) => e);
  assert.ok(offline instanceof ExplorerError);
  assert.notEqual(offline.winCode, 5, "it's a network error, not a permissions one");
  assert.ok((await thisPc(me, { technician: false })).drives.every((d) => !d.uncPath.startsWith(`\\\\${fs.name}\\`) || d.status !== "OK"));

  // 13. Alerts and tickets: the alert raises a ticket, and the related work lists it.
  const alertTicket = await mon.ticketFromAlert(alert!.id, tech);
  made.push(alertTicket.id);
  assert.equal((await prisma.ticket.findUniqueOrThrow({ where: { id: alertTicket.id } })).resolutionCheck, `network_resource_online:${fs.id}`);
  const related = await mon.relatedWork("RESOURCE", fs.id);
  assert.ok(related.tickets.some((t) => t.id === alertTicket.id));
  await runLifecycleSweep();
  assert.notEqual((await prisma.ticket.findUniqueOrThrow({ where: { id: alertTicket.id } })).status, "RESOLVED", "nothing resolves while the server is down");

  // 14. Restore the server.
  await startServer(fs.id, admin);

  // 15. Monitoring returns to healthy.
  await poll();
  assert.equal((await prisma.monitorSensor.findUniqueOrThrow({ where: { id: ping.id } })).status, "UP");
  assert.equal((await prisma.monitorAlert.findUniqueOrThrow({ where: { id: alert!.id } })).status, "RECOVERED");
  const fsSensors = await prisma.monitorSensor.findMany({ where: { monitorDevice: { kind: "RESOURCE", targetId: fs.id } } });
  assert.ok(fsSensors.every((s) => s.status === "UP" || s.status === "PAUSED"), fsSensors.filter((s) => s.status !== "UP").map((s) => `${s.name}: ${s.status} ${s.message}`).join("; "));

  // 16. Shared drive connectivity is back.
  assert.ok(await browse(me, share.uncPath));
  assert.ok((await thisPc(me, { technician: false })).drives.filter((d) => d.uncPath.startsWith(`\\\\${fs.name}\\`)).every((d) => d.status === "OK" || d.status === "DISCONNECTED"));

  // 17. The tickets resolve after validation (and the access request stays resolved).
  await runLifecycleSweep();
  assert.equal((await prisma.ticket.findUniqueOrThrow({ where: { id: alertTicket.id } })).status, "RESOLVED");
  assert.ok(["RESOLVED", "CLOSED"].includes((await prisma.ticket.findUniqueOrThrow({ where: { id: ticketId } })).status));
});
