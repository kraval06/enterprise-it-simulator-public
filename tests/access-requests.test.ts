/**
 * Shared drive access requests: portal submission, the approval rules (owner, no
 * self-approval, administrative review, audited override, no status-edit bypass), separate
 * fulfilment with verification, resolution notes, and temporary access expiry. Runs against
 * the throwaway test database (npm test).
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { PrismaClient, type Employee, type Operator } from "@prisma/client";
import { primaryAdmin } from "../src/server/services/administratorAccount";
import { createPortalAccount, getOwnTicket } from "../src/server/services/portalService";
import { decideAccessRequest, expireTemporaryAccess, fulfillAccessRequest, pendingApprovalsFor, submitAccessRequest } from "../src/server/services/accessRequestService";
import { changeStatus, validateResolution } from "../src/server/services/ticketService";
import { runLifecycleSweep } from "../src/server/services/ticketLifecycleService";
import { effectiveShareAccess } from "../src/server/services/fileShareService";
import { setNetworkAdapter } from "../src/server/services/deviceService";
import { ensureReferenceData } from "../src/server/scenarios/referenceData";
import { ensureInfrastructure } from "../src/server/services/infrastructureService";
import { busyResourceIds } from "../src/server/scenarios/engine";

const prisma = new PrismaClient();
let admin: Operator;
let tech: Operator;
const tickets: string[] = [];

before(async () => {
  await ensureReferenceData();
  await ensureInfrastructure();
  admin = await prisma.operator.findUniqueOrThrow({ where: { username: primaryAdmin().username } });
  tech = await prisma.operator.findUniqueOrThrow({ where: { username: "tech" } });
});
after(async () => {
  await prisma.ticket.updateMany({ where: { id: { in: tickets } }, data: { archived: true, archivedAt: new Date(), archiveReason: "Test ticket (access requests suite)" } });
  await prisma.$disconnect();
});

async function portalLogin(e: Employee) {
  const existing = await prisma.operator.findFirst({ where: { employeeId: e.id, deletedAt: null } });
  if (existing) return existing;
  const { id } = await createPortalAccount(e.id, "Portal123!", admin);
  return prisma.operator.findUniqueOrThrow({ where: { id } });
}

/** Someone with no access to `share`, an online computer, and no open ticket. */
async function requesterFor(shareName: string, skip: string[] = []) {
  const share = await prisma.fileShare.findFirstOrThrow({ where: { name: shareName } });
  const busy = await busyResourceIds();
  const staff = (await prisma.operator.findMany({ where: { staffEmployeeId: { not: null } }, select: { staffEmployeeId: true } })).map((o) => o.staffEmployeeId!);
  const rows = await prisma.employee.findMany({
    where: { employmentStatus: "ACTIVE", adEnabled: true, deletedAt: null, id: { notIn: [...staff, ...skip, ...(share.ownerEmployeeId ? [share.ownerEmployeeId] : [])] }, devices: { some: { retired: false, onlineStatus: "ONLINE", deviceType: { in: ["WINDOWS_LAPTOP", "WINDOWS_DESKTOP"] } } } },
    orderBy: { username: "asc" },
  });
  for (const e of rows) {
    if (busy.has(e.id)) continue;
    if ((await effectiveShareAccess(e.id, share.id)).level !== "NONE") continue;
    if (await prisma.groupMembership.findFirst({ where: { employeeId: e.id, group: { name: "FS-Deny-Contractors" } } })) continue;
    return { e, share };
  }
  throw new Error(`no requester without access to ${shareName}`);
}

async function submit(e: Employee, input: Record<string, unknown>) {
  const op = await portalLogin(e);
  const r = await submitAccessRequest(op, e, input as Parameters<typeof submitAccessRequest>[2]);
  tickets.push(r!.ticket.id);
  return { op, ticket: await prisma.ticket.findUniqueOrThrow({ where: { id: r!.ticket.id } }), request: await prisma.accessRequest.findUniqueOrThrow({ where: { ticketId: r!.ticket.id } }) };
}

test("[access] Full Control can't be requested, and a justification is required", async () => {
  const { e, share } = await requesterFor("Transportation");
  const op = await portalLogin(e);
  await assert.rejects(submitAccessRequest(op, e, { shareId: share.id, level: "FULL_CONTROL", justification: "I need to manage the folder permissions." }), /Full Control can't be requested/);
  await assert.rejects(submitAccessRequest(op, e, { shareId: share.id, level: "FULL", justification: "I need to manage the folder permissions." }), /Full Control/);
  await assert.rejects(submitAccessRequest(op, e, { shareId: share.id, level: "READ", justification: "need it" }), /justification/);
  assert.equal(await prisma.accessRequest.count({ where: { employeeId: e.id, shareId: share.id } }), 0, "nothing was created");
});

test("[access] request → owner approval → separate fulfilment → verified → resolved with notes; no bypasses along the way", async () => {
  const { e, share } = await requesterFor("Transportation");
  assert.ok(share.ownerEmployeeId, "the share has an owner");
  const { op: requesterOp, ticket, request } = await submit(e, { shareId: share.id, level: "READ", justification: "I review the published delivery schedules every week.", comments: "Read is enough." });

  // A real ticket, waiting for approval, with a check that only real access satisfies.
  assert.equal(ticket.status, "PENDING_APPROVAL");
  assert.equal(ticket.type, "REQ");
  assert.equal(ticket.subcategory, "Access Request");
  assert.equal(ticket.resolutionCheck, `access_request_fulfilled:${request.id}`);
  assert.equal(request.status, "PENDING_APPROVAL");
  assert.equal(request.approverEmployeeId, share.ownerEmployeeId);
  assert.equal((await validateResolution(ticket.resolutionCheck)).ok, false);
  await assert.rejects(submit(e, { shareId: share.id, level: "READ", justification: "Second request for the same share." }), /already have an open request/);

  // A technician can't approve it by editing the status, and the attempt is audited.
  await assert.rejects(changeStatus(ticket.id, "IN_PROGRESS", tech), /approv/i);
  await assert.rejects(changeStatus(ticket.id, "RESOLVED", tech, "done"), /approv/i);
  assert.equal((await prisma.ticket.findUniqueOrThrow({ where: { id: ticket.id } })).status, "PENDING_APPROVAL");
  assert.ok(await prisma.auditEvent.findFirst({ where: { actorId: tech.id, success: false, targetId: ticket.id } }), "the bypass attempt is audited");

  // Nobody approves their own request; a technician isn't the approver either.
  await assert.rejects(decideAccessRequest(request.id, "APPROVE", null, requesterOp), /your own access request/);
  await assert.rejects(decideAccessRequest(request.id, "APPROVE", null, tech), /share owner/);
  assert.ok(await prisma.auditEvent.findFirst({ where: { action: "ACCESS_REQUEST_DECISION_REFUSED", targetId: request.id, success: false } }));

  // Granting before approval is refused and changes nothing.
  await assert.rejects(fulfillAccessRequest(request.id, tech), /must be approved first/);
  assert.equal((await effectiveShareAccess(e.id, share.id)).level, "NONE");

  // The owner sees it in their approvals and approves. Approval alone grants nothing.
  const owner = await prisma.employee.findUniqueOrThrow({ where: { id: share.ownerEmployeeId! } });
  const ownerOp = (await prisma.operator.findFirst({ where: { OR: [{ employeeId: owner.id }, { staffEmployeeId: owner.id }], deletedAt: null } })) ?? (await portalLogin(owner));
  assert.ok((await pendingApprovalsFor(ownerOp)).some((a) => a.id === request.id));
  await decideAccessRequest(request.id, "APPROVE", "Approved for timetable review", ownerOp);
  const approved = await prisma.accessRequest.findUniqueOrThrow({ where: { id: request.id } });
  assert.equal(approved.status, "APPROVED");
  assert.equal(approved.override, false);
  assert.equal((await prisma.ticket.findUniqueOrThrow({ where: { id: ticket.id } })).status, "NEW");
  assert.equal((await effectiveShareAccess(e.id, share.id)).level, "NONE", "approval doesn't grant access");
  await assert.rejects(decideAccessRequest(request.id, "DENY", "changed my mind", ownerOp), /already been approved/);

  // Fulfilment adds the approved group and verifies exactly the requested level.
  const res = await fulfillAccessRequest(request.id, tech);
  assert.equal(res.group, "FS-Transportation-Read");
  assert.equal(res.verification.ok, true, res.verification.text);
  assert.equal((await effectiveShareAccess(e.id, share.id)).level, "READ");
  assert.equal((await prisma.accessRequest.findUniqueOrThrow({ where: { id: request.id } })).status, "FULFILLED");

  // The lifecycle sweep resolves it with notes that state what happened.
  await runLifecycleSweep();
  const resolved = await prisma.ticket.findUniqueOrThrow({ where: { id: ticket.id } });
  assert.equal(resolved.status, "RESOLVED");
  assert.match(resolved.resolutionNotes ?? "", /Approval: .*Approved for timetable review/);
  assert.match(resolved.resolutionNotes ?? "", /AD group: FS-Transportation-Read/);
  assert.match(resolved.resolutionNotes ?? "", /Verification: .*Read access and the share opens/);
  // The employee's view leaves out internal detail.
  const own = await getOwnTicket(e.id, ticket.id);
  assert.doesNotMatch(JSON.stringify(own), /AD group:|Verification detail:/);

  // The timeline only shows what really happened, in order.
  const kinds = (await prisma.ticketActivity.findMany({ where: { ticketId: ticket.id }, orderBy: { timestamp: "asc" } })).map((a) => a.action);
  for (const k of ["ACCESS_REQUEST_SUBMITTED", "AWAITING_APPROVAL", "ACCESS_REQUEST_APPROVED", "ACCESS_REQUEST_FULFILLING", "ACCESS_REQUEST_VERIFIED"]) assert.ok(kinds.includes(k), `${k} recorded`);
  assert.ok(kinds.indexOf("ACCESS_REQUEST_APPROVED") < kinds.indexOf("ACCESS_REQUEST_FULFILLING"));
});

test("[access] administrator override needs a reason and is audited; a denial closes the request with nothing granted", async () => {
  const { e, share } = await requesterFor("Procurement");
  const { request } = await submit(e, { shareId: share.id, level: "MODIFY", justification: "Covering purchase orders while a colleague is on leave." });
  await assert.rejects(decideAccessRequest(request.id, "APPROVE", null, admin), /reason/);
  await decideAccessRequest(request.id, "APPROVE", "Owner is on leave; approved by IT manager by phone", admin);
  const r = await prisma.accessRequest.findUniqueOrThrow({ where: { id: request.id } });
  assert.equal(r.override, true);
  assert.ok(await prisma.auditEvent.findFirst({ where: { action: "ACCESS_REQUEST_OVERRIDE_APPROVE", targetId: request.id, actorId: admin.id } }));

  const second = await requesterFor("Finance", [e.id]);
  const { ticket: t2, request: r2 } = await submit(second.e, { shareId: second.share.id, level: "READ", justification: "Looking at last year's budgets out of curiosity." });
  const owner = await prisma.employee.findUniqueOrThrow({ where: { id: second.share.ownerEmployeeId! } });
  const ownerOp = (await prisma.operator.findFirst({ where: { OR: [{ employeeId: owner.id }, { staffEmployeeId: owner.id }], deletedAt: null } })) ?? (await portalLogin(owner));
  await assert.rejects(decideAccessRequest(r2.id, "DENY", null, ownerOp), /reason/);
  await decideAccessRequest(r2.id, "DENY", "Not needed for this role", ownerOp);
  assert.equal((await prisma.accessRequest.findUniqueOrThrow({ where: { id: r2.id } })).status, "DENIED");
  const closed = await prisma.ticket.findUniqueOrThrow({ where: { id: t2.id } });
  assert.equal(closed.status, "CLOSED");
  assert.equal(closed.resolutionCheck, null);
  assert.equal((await effectiveShareAccess(second.e.id, second.share.id)).level, "NONE");
  await assert.rejects(fulfillAccessRequest(r2.id, tech), /denied/);
});

test("[access] a share with no owner goes to administrative review — never approved automatically", async () => {
  const noOwner = await prisma.fileShare.findFirst({ where: { ownerEmployeeId: null, enabled: true, name: { not: "Public" } } });
  const share = noOwner ?? (await prisma.fileShare.update({ where: { name: "Legal" }, data: { ownerEmployeeId: null } }));
  const { e } = await requesterFor(share.name);
  const { request, ticket } = await submit(e, { shareId: share.id, level: "READ", justification: "Need to read the signed vendor contracts." });
  assert.equal(request.status, "PENDING_ADMIN_REVIEW");
  assert.equal(request.approverEmployeeId, null);
  assert.equal((await prisma.ticket.findUniqueOrThrow({ where: { id: ticket.id } })).status, "PENDING_APPROVAL");
  await runLifecycleSweep();
  assert.equal((await prisma.accessRequest.findUniqueOrThrow({ where: { id: request.id } })).status, "PENDING_ADMIN_REVIEW", "nothing approves it on its own");
  await assert.rejects(decideAccessRequest(request.id, "APPROVE", null, tech), /administrative review/);
  await assert.rejects(decideAccessRequest(request.id, "APPROVE", "", admin), /reason/);
  await decideAccessRequest(request.id, "DENY", "Contracts are restricted to Legal", admin);
  assert.ok(await prisma.auditEvent.findFirst({ where: { action: "ACCESS_REQUEST_DENY", targetId: request.id } }));
});

test("[access] verification failure keeps the ticket open; temporary access is removed when it expires", async () => {
  const { e, share } = await requesterFor("Operations");
  const { ticket, request } = await submit(e, { shareId: share.id, level: "READ", justification: "Need the weekly operations report for a project.", durationDays: 3 });
  await decideAccessRequest(request.id, "APPROVE", "Approved for 3 days", admin);

  // The requester's computer is offline: the grant happens but verification fails.
  const device = await prisma.device.findFirstOrThrow({ where: { assignedEmployeeId: e.id, retired: false, onlineStatus: "ONLINE", deviceType: { in: ["WINDOWS_LAPTOP", "WINDOWS_DESKTOP"] } }, orderBy: { hostname: "asc" } });
  await setNetworkAdapter(device.id, { ethernetEnabled: false, wifiEnabled: false }, admin);
  const failed = await fulfillAccessRequest(request.id, tech);
  assert.equal(failed.verification.ok, false);
  assert.equal((await prisma.accessRequest.findUniqueOrThrow({ where: { id: request.id } })).status, "APPROVED");
  await runLifecycleSweep();
  assert.notEqual((await prisma.ticket.findUniqueOrThrow({ where: { id: ticket.id } })).status, "RESOLVED", "an unverified grant doesn't resolve the ticket");
  assert.ok(await prisma.ticketActivity.findFirst({ where: { ticketId: ticket.id, action: "ACCESS_REQUEST_VERIFY_FAILED" } }));

  await setNetworkAdapter(device.id, { ethernetEnabled: true, wifiEnabled: true }, admin);
  const ok = await fulfillAccessRequest(request.id, tech);
  assert.equal(ok.verification.ok, true, ok.verification.text);
  const r = await prisma.accessRequest.findUniqueOrThrow({ where: { id: request.id } });
  assert.ok(r.accessExpiresAt && r.accessExpiresAt.getTime() > Date.now() + 2 * 86_400_000);

  assert.equal(await expireTemporaryAccess(new Date()), 0, "not yet");
  assert.equal(await expireTemporaryAccess(new Date(Date.now() + 4 * 86_400_000)), 1);
  assert.equal((await prisma.accessRequest.findUniqueOrThrow({ where: { id: request.id } })).status, "EXPIRED");
  assert.equal((await effectiveShareAccess(e.id, share.id)).level, "NONE");
  assert.ok(await prisma.auditEvent.findFirst({ where: { action: "ACCESS_REQUEST_EXPIRED", targetId: request.id } }));
});
