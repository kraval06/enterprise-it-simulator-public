/**
 * The limited "employee" persona: EMPLOYEE logins never pass a staff guard, every staff
 * route is guarded, portal access follows the employee's real AD/Entra state, and an
 * employee only ever sees their own tickets (public comments), devices and account.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { PrismaClient, type Employee, type Operator } from "@prisma/client";
import { staffAccessDenial } from "../src/lib/auth";
import { primaryAdmin } from "../src/server/services/administratorAccount";
import {
  authenticatePortalLogin,
  portalSessionDenial,
  createPortalAccount,
  resetPortalPassword,
  deletePortalAccount,
  listPortalAccounts,
  portalOverview,
  createPortalTicket,
  getOwnTicket,
  addPortalComment,
  changePortalPassword,
  PORTAL_LOCKOUT_THRESHOLD,
} from "../src/server/services/portalService";
import { listOperators, setOperatorRole } from "../src/server/services/operatorService";
import { assignTicket, addComment, changeStatus } from "../src/server/services/ticketService";
import { unlockAdAccount, setAdEnabled } from "../src/server/services/employeeService";
import { revokeSessions } from "../src/server/services/entraAccessService";

const prisma = new PrismaClient();
// Random per run: no plaintext password lives in the test source.
const pw = () => `Aa1!${randomBytes(9).toString("base64url")}`;
let admin: Operator;
let employee: Employee;
let other: Employee;
let account: Operator;
let password: string;

before(async () => {
  admin = await prisma.operator.findUniqueOrThrow({ where: { username: primaryAdmin().username } });
  // Never someone behind a staff login: the portal refuses those (tested below), and which names sort first is luck.
  const staffUsernames = (await prisma.operator.findMany({ where: { role: { in: ["ADMIN", "TECHNICIAN"] } }, select: { username: true } })).map((o) => o.username);
  const notStaff = { staffAccount: null, username: { notIn: staffUsernames } };
  const candidates = await prisma.employee.findMany({
    where: { ...notStaff, employmentStatus: "ACTIVE", adEnabled: true, adLockedOut: false, entraSignInBlocked: false, entraEnabled: true, adAccountExpires: null, adPasswordNeverExpires: true, portalAccount: null, devices: { some: { retired: false } } },
    orderBy: { username: "asc" },
    take: 2,
  });
  if (candidates.length < 2) {
    // Fall back to any active employees with devices; make their passwords current.
    const any = await prisma.employee.findMany({ where: { ...notStaff, employmentStatus: "ACTIVE", portalAccount: null, devices: { some: { retired: false } } }, take: 2, orderBy: { username: "asc" } });
    candidates.splice(0, 2, ...any);
  }
  [employee, other] = await Promise.all(
    candidates.map((e) => prisma.employee.update({ where: { id: e.id }, data: { adEnabled: true, adLockedOut: false, adBadPasswordCount: 0, entraEnabled: true, entraSignInBlocked: false, adAccountExpires: null, adPasswordLastSet: new Date() } }))
  );
  password = pw();
  const created = await createPortalAccount(employee.id, password, admin);
  account = await prisma.operator.findUniqueOrThrow({ where: { id: created.id } });
});
after(() => prisma.$disconnect());

test("an EMPLOYEE login never passes a staff guard; technicians still can't reach admin routes", () => {
  assert.ok(staffAccessDenial({ role: "EMPLOYEE", username: "x" }));
  assert.ok(staffAccessDenial({ role: "EMPLOYEE", username: "x" }, "ADMIN"));
  assert.match(staffAccessDenial({ role: "EMPLOYEE", username: "x" })!.message, /self-service portal/);
  assert.ok(staffAccessDenial({ role: "TECHNICIAN", username: "t" }, "ADMIN"));
  assert.equal(staffAccessDenial({ role: "TECHNICIAN", username: "t" }), null);
  assert.equal(staffAccessDenial({ role: "ADMIN", username: "a" }, "ADMIN"), null);
});

test("every staff API route calls requireOperator; every portal route calls requireEmployee and nothing else", () => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (f === "route.ts") files.push(p);
    }
  };
  walk(join(__dirname, "..", "src", "app", "api"));
  assert.ok(files.length > 50);
  for (const f of files) {
    const src = readFileSync(f, "utf8");
    const rel = f.split(join("src", "app", "api"))[1];
    if (/[/\\]auth[/\\]/.test(rel)) continue; // login/logout/me
    if (/^[/\\]portal[/\\]/.test(rel)) {
      assert.match(src, /requireEmployee\(/, `${rel} guards with requireEmployee`);
      assert.doesNotMatch(src, /requireOperator\(/, `${rel} is portal-only`);
    } else {
      assert.match(src, /requireOperator\(/, `${rel} guards with requireOperator`);
      assert.doesNotMatch(src, /requireEmployee\(/, `${rel} is staff-only`);
    }
  }
});

test("portal accounts: admin-created with a temporary password; duplicates, weak passwords and staff usernames refused", async () => {
  assert.equal(account.role, "EMPLOYEE");
  assert.equal(account.mustChangePassword, true);
  assert.equal(account.username, employee.username);
  assert.notEqual(account.passwordHash, password, "stored hashed");
  await assert.rejects(createPortalAccount(employee.id, pw(), admin), /already has a portal account/);
  await assert.rejects(createPortalAccount(other.id, "Sh0rt!a", admin), /at least 8 characters/);
  await assert.rejects(createPortalAccount(other.id, "alllowercase123!", admin), /one uppercase letter/);
  const adminEmployee = await prisma.employee.findFirst({ where: { username: primaryAdmin().username } });
  if (adminEmployee) await assert.rejects(createPortalAccount(adminEmployee.id, pw(), admin), /already used by a staff login/);
  assert.ok((await listPortalAccounts()).some((a) => a.id === account.id));
  assert.ok(!(await listOperators()).some((o) => o.id === account.id), "not listed as an operator");
  await assert.rejects(setOperatorRole(account.id, "ADMIN", admin), /Portal Accounts/);
  const t = await prisma.ticket.findFirstOrThrow({ where: { archived: false } });
  await assert.rejects(assignTicket(t.id, account.id, admin), /technician or administrator/);
});

test("sign-in follows AD: bad passwords count toward lockout, a locked/disabled/blocked account is refused, unlock restores it", async () => {
  assert.deepEqual(await authenticatePortalLogin(account, password), { ok: true });
  let e = await prisma.employee.findUniqueOrThrow({ where: { id: employee.id } });
  assert.ok(e.adLastLogon && Date.now() - e.adLastLogon.getTime() < 60_000);
  for (let i = 1; i <= PORTAL_LOCKOUT_THRESHOLD; i++) {
    const r = await authenticatePortalLogin(account, "wrong-password");
    assert.equal(r.ok, false);
  }
  e = await prisma.employee.findUniqueOrThrow({ where: { id: employee.id } });
  assert.equal(e.adLockedOut, true, "locked at the domain threshold");
  const locked = await authenticatePortalLogin(account, password);
  assert.ok(!locked.ok && locked.status === 403 && /locked out/.test(locked.error));
  assert.ok((await prisma.signInLog.count({ where: { employeeId: employee.id, application: "MRTA Self-Service Portal", result: "Failure" } })) >= PORTAL_LOCKOUT_THRESHOLD);
  await unlockAdAccount(employee.id, admin);
  assert.deepEqual(await authenticatePortalLogin(account, password), { ok: true });

  await setAdEnabled(employee.id, false, admin);
  const disabled = await authenticatePortalLogin(account, password);
  assert.ok(!disabled.ok && /disabled/.test(disabled.error));
  await setAdEnabled(employee.id, true, admin);
  await prisma.employee.update({ where: { id: employee.id }, data: { entraSignInBlocked: true } });
  const blocked = await authenticatePortalLogin(account, password);
  assert.ok(!blocked.ok && /Conditional Access/.test(blocked.error));
  await prisma.employee.update({ where: { id: employee.id }, data: { entraSignInBlocked: false } });
});

test("an existing portal session ends when IT revokes sessions or the account stops being able to sign in", async () => {
  const sessionStart = new Date(Date.now() - 1000);
  let e = await prisma.employee.findUniqueOrThrow({ where: { id: employee.id } });
  assert.equal(await portalSessionDenial(e, sessionStart), null);
  await revokeSessions(employee.id, admin);
  e = await prisma.employee.findUniqueOrThrow({ where: { id: employee.id } });
  assert.match((await portalSessionDenial(e, sessionStart))!, /revoked/);
  assert.equal(await portalSessionDenial(e, new Date(Date.now() + 1000)), null, "a session started after the revoke is fine");
  await prisma.employee.update({ where: { id: employee.id }, data: { adLockedOut: true } });
  e = await prisma.employee.findUniqueOrThrow({ where: { id: employee.id } });
  assert.match((await portalSessionDenial(e, new Date(Date.now() + 1000)))!, /locked out/);
  await unlockAdAccount(employee.id, admin);
});

test("password change: wrong current refused; success clears the requirement, sets AD password-last-set, ends other sessions", async () => {
  const keep = await prisma.session.create({ data: { operatorId: account.id, expiresAt: new Date(Date.now() + 3600_000) } });
  const otherSession = await prisma.session.create({ data: { operatorId: account.id, expiresAt: new Date(Date.now() + 3600_000) } });
  await assert.rejects(changePortalPassword(account, "nope", pw(), keep.id), /current password is incorrect/);
  await assert.rejects(changePortalPassword(account, password, password, keep.id), /different/);
  const before = Date.now();
  const next = pw();
  await changePortalPassword(account, password, next, keep.id);
  password = next;
  account = await prisma.operator.findUniqueOrThrow({ where: { id: account.id } });
  assert.equal(account.mustChangePassword, false);
  assert.ok((await prisma.employee.findUniqueOrThrow({ where: { id: employee.id } })).adPasswordLastSet.getTime() >= before - 5);
  assert.ok(await prisma.session.findUnique({ where: { id: keep.id } }));
  assert.equal(await prisma.session.findUnique({ where: { id: otherSession.id } }), null);
  assert.deepEqual(await authenticatePortalLogin(account, password), { ok: true });

  await resetPortalPassword(account.id, pw(), admin);
  assert.equal((await prisma.operator.findUniqueOrThrow({ where: { id: account.id } })).mustChangePassword, true);
  assert.equal(await prisma.session.count({ where: { operatorId: account.id } }), 0, "admin reset ends all sessions");
});

test("tickets: an employee files requests, sees only their own tickets and public comments, and replies", async () => {
  const overview = await portalOverview(employee.id);
  assert.ok(overview.devices.length > 0);
  assert.equal(overview.profile.username, employee.username);
  const otherDevice = await prisma.device.findFirstOrThrow({ where: { assignedEmployeeId: other.id } });
  await assert.rejects(createPortalTicket(account, employee, { shortDescription: "Laptop", description: "x", category: "Hardware" }), /at least 10/);
  await assert.rejects(createPortalTicket(account, employee, { shortDescription: "Laptop fan noise", description: "The fan is very loud since Monday.", category: "Toasters" }), /Category/);
  await assert.rejects(createPortalTicket(account, employee, { shortDescription: "Laptop fan noise", description: "The fan is very loud since Monday.", category: "Hardware", deviceId: otherDevice.id }), /your own devices/);

  const created = await createPortalTicket(account, employee, { shortDescription: "Laptop fan noise", description: "The fan is very loud since Monday.", category: "Hardware", urgency: "High", deviceId: overview.devices[0].id });
  const row = await prisma.ticket.findUniqueOrThrow({ where: { id: created.id } });
  assert.equal(row.source, "PORTAL");
  assert.equal(row.requestingEmployeeId, employee.id);
  assert.equal(row.priority, "P2");
  assert.equal(row.resolutionCheck, null, "a portal request is a manual ticket");
  assert.ok((await portalOverview(employee.id)).tickets.some((t) => t.id === created.id));
  await assert.rejects(getOwnTicket(other.id, created.id), /not found/);
  const othersTicket = await prisma.ticket.findFirst({ where: { requestingEmployeeId: { not: employee.id } } });
  if (othersTicket) {
    await assert.rejects(getOwnTicket(employee.id, othersTicket.id), /not found/);
    await assert.rejects(addPortalComment(account, employee, othersTicket.id, "hi"), /not found/);
  }

  await addComment(created.id, { authorType: "TECHNICIAN", authorName: admin.displayName, body: "INTERNAL: probably a dust clog", visibility: "INTERNAL" }, admin);
  await addComment(created.id, { authorType: "TECHNICIAN", authorName: admin.displayName, body: "Can you bring it to the IT desk tomorrow?", visibility: "CUSTOMER" }, admin);
  await changeStatus(created.id, "PENDING_USER", admin);
  let view = await getOwnTicket(employee.id, created.id);
  assert.deepEqual(view.comments.map((c) => c.body), ["Can you bring it to the IT desk tomorrow?"], "internal notes never reach the portal");
  assert.ok(!("resolutionCheck" in view) && !("scenarioDataJson" in view));
  view = await addPortalComment(account, employee, created.id, "Yes, I'll bring it at 9.");
  assert.equal(view.status, "IN_PROGRESS", "a reply hands a Pending User ticket back to IT");
  assert.equal(view.comments.at(-1)!.authorType, "EMPLOYEE");
  await prisma.ticket.update({ where: { id: created.id }, data: { status: "CLOSED" } });
  await assert.rejects(addPortalComment(account, employee, created.id, "one more thing"), /closed/);
});

test("deleting a portal account leaves the employee record intact", async () => {
  const extra = await createPortalAccount(other.id, pw(), admin);
  await deletePortalAccount(extra.id, admin);
  assert.equal(await prisma.operator.findUnique({ where: { id: extra.id } }), null);
  assert.ok(await prisma.employee.findUnique({ where: { id: other.id } }));
  await assert.rejects(deletePortalAccount(admin.id, admin), /not found/, "can't delete staff through the portal API");
});
