/**
 * Two-way ticket conversations: simulated requesters answer from the live database in
 * their own style, replies are scheduled server-side and never duplicated, statuses stay
 * in step, and nothing an employee says can resolve a ticket — only the validator can.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { PrismaClient, type Operator, type Ticket } from "@prisma/client";
import { generateScenarioTicket } from "../src/server/scenarios/engine";
import { validateResolution } from "../src/server/services/resolutionValidator";
import { startSession, endSession, pauseSession, resumeSession } from "../src/server/services/simulationService";
import { ensureSystemOperator, setWorkloadSettings, resetWorkloadSettings } from "../src/lib/ticketGeneratorScheduler";
import { createRng } from "../src/lib/rng";
import { DEFAULT_WORKLOAD } from "../src/lib/workload";
import { primaryAdmin } from "../src/server/services/administratorAccount";
import { runLifecycleSweep } from "../src/server/services/ticketLifecycleService";
import { assignTicket } from "../src/server/services/ticketService";
import { sendMessageToRequester, processEmployeeReplies, pendingReplies } from "../src/server/services/employeeConversationService";
import { buildSituation } from "../src/server/services/employeeChat/situation";
import { personaFor } from "../src/server/services/employeeChat/persona";
import { detectIntents } from "../src/server/services/employeeChat/intents";
import { validateReply } from "../src/server/services/employeeChat/generator";
import { solveTicket } from "./helpers/solveTicket";
import { approvedGroupFor } from "../src/server/services/fileShareService";

const prisma = new PrismaClient();
let admin: Operator;
let system: Operator;
let sessionId: string;
const allReplies: string[] = [];
const later = (sec = 3600) => () => new Date(Date.now() + sec * 1000);
const tick = () => new Promise((r) => setTimeout(r, 4));

before(async () => {
  admin = await prisma.operator.findUniqueOrThrow({ where: { username: primaryAdmin().username } });
  system = await ensureSystemOperator();
  sessionId = (await startSession(admin, { difficulty: "MEDIUM", seed: 777, initialTickets: 0 })).session.id;
});
after(async () => {
  await resetWorkloadSettings(admin);
  await prisma.$disconnect();
});

async function gen(id: string, seed: number): Promise<Ticket> {
  const t = await generateScenarioTicket({ actor: system, sessionId, scenarioIds: [id], rng: createRng(seed) });
  assert.ok(t, `${id} generated`);
  return t!;
}

/** Technician sends a message; the due reply is processed; returns the employee's reply. */
async function ask(ticket: Ticket, text: string, opts: { awaitReply?: boolean } = {}): Promise<string> {
  await tick();
  await sendMessageToRequester(ticket.id, text, admin, { awaitReply: opts.awaitReply });
  await tick();
  await processEmployeeReplies(later());
  const last = await prisma.ticketComment.findFirstOrThrow({ where: { ticketId: ticket.id, authorType: "EMPLOYEE" }, orderBy: [{ createdAt: "desc" }, { id: "desc" }] });
  allReplies.push(last.body);
  return last.body;
}

test("account lockout: describes the sign-in error (not AD state), answers when it started, confirms only after the unlock", async () => {
  const t = await gen("account_lockout", 1);
  const r1 = await ask(t, "Hi! What error do you see when you sign in? And when did this start?");
  assert.match(r1, /locked out and may not be logged on to/);
  assert.match(r1, /this morning|this afternoon|yesterday/);
  assert.doesNotMatch(r1, /Active Directory|AD account/);
  const r2 = await ask(t, "Can you try signing in again?");
  assert.match(r2, /locked out/, "still locked — the employee can't wish it fixed");
  assert.notEqual(r1, r2);
  await solveTicket(t, admin);
  const r3 = await ask(t, "I've unlocked your account — please try again now.");
  assert.match(r3, /able to sign in/);
  assert.notEqual((await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } })).status, "RESOLVED", "a 'it works' reply doesn't resolve the ticket");
  await runLifecycleSweep();
  assert.equal((await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } })).status, "RESOLVED", "the validator resolves it");
  const r4 = await ask(t, "Great — is everything still working?");
  assert.match(r4, /able to sign in/);
  assert.equal((await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } })).status, "RESOLVED", "an employee reply never resets a resolved ticket");
});

test("password reset: the visible error until the reset, then the temporary-password experience", async () => {
  const t = await gen("password_reset", 2);
  assert.match(await ask(t, "What does the screen say when you try your password?"), /user name or password is incorrect/);
  assert.match(await ask(t, "Can you try the temporary password and set a new password?"), /still says/);
  await solveTicket(t, admin);
  assert.match(await ask(t, "I've reset it. Can you try the temporary password and set a new password?"), /made me choose a new password|pick a new one/);
});

test("software request: names the exact app and the actual device; confirms after deployment", async () => {
  const t = await gen("software_install", 3);
  const { appId, deviceId } = JSON.parse(t.scenarioDataJson!) as { appId: string; deviceId: string };
  const app = await prisma.softwareCatalogApp.findUniqueOrThrow({ where: { id: appId } });
  const device = await prisma.device.findUniqueOrThrow({ where: { id: deviceId } });
  const r = await ask(t, "Which application do you need installed, and what computer are you using?");
  assert.ok(r.includes(app.name), r);
  assert.ok(r.includes(device.hostname), r);
  assert.match(await ask(t, "Can you check whether it's there now?"), new RegExp(`don't see ${app.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  await solveTicket(t, admin);
  assert.match(await ask(t, "It should be installed now — can you check?"), /installed|Start menu/);
});

test("shared drive: answers from current effective permissions", async () => {
  const t = await gen("share_access_read", 4);
  const { shareId } = JSON.parse(t.scenarioDataJson!) as { shareId: string };
  const share = await prisma.fileShare.findUniqueOrThrow({ where: { id: shareId } });
  const r1 = await ask(t, "Can you access the shared drive at the moment?");
  assert.ok(r1.includes(share.uncPath) && /Access is denied/.test(r1), r1);
  await solveTicket(t, admin);
  assert.match(await ask(t, "Please try opening the folder again."), /read the files/);
});

test("Outlook (Entra sign-in blocked): reports what Outlook shows, then that it connects", async () => {
  const t = await gen("entra_signin_blocked", 5);
  const r = await ask(t, "Can you try opening Outlook again?");
  assert.match(r, /sign-in was blocked/);
  await solveTicket(t, admin);
  assert.match(await ask(t, "Can you try again now?"), /Outlook connected and my email is loading/);
});

test("printer: others affected; the printer's real status", async () => {
  const t = await gen("printer_offline", 6);
  const r = await ask(t, "Is anyone else having the same problem? Can you print anything?");
  assert.match(r, /everyone near me/i);
  assert.match(r, /Offline/);
  await solveTicket(t, admin);
  assert.match(await ask(t, "Can you send a test page?"), /printing again/);
});

test("network: a requested restart is a real restart that can't fix disabled adapters; follow-up reports the truth", async () => {
  const t = await gen("device_offline", 7);
  const { deviceId } = JSON.parse(t.scenarioDataJson!) as { deviceId: string };
  const r1 = await ask(t, "Could you restart your laptop for me?");
  assert.match(r1, /[Rr]estarting/);
  assert.equal((await pendingReplies(t.id)).filter((p) => p.kind === "FOLLOW_UP").length, 1, "follow-up scheduled");
  assert.ok(await prisma.auditEvent.findFirst({ where: { action: "DEVICE_RESTART", targetId: deviceId } }), "restart went through restartDevice()");
  await processEmployeeReplies(later(7200));
  const follow = await prisma.ticketComment.findFirstOrThrow({ where: { ticketId: t.id, authorType: "EMPLOYEE" }, orderBy: [{ createdAt: "desc" }, { id: "desc" }] });
  assert.match(follow.body, /no internet/i);
  assert.equal((await validateResolution(t.resolutionCheck)).ok, false, "conversation can't repair the backend");
  assert.match(await ask(t, "What does the network icon show?"), /No internet/);
});

test("hardware (webcam): what Teams says; jargon confuses nontechnical people only", async () => {
  const t = await gen("webcam_code10", 8);
  assert.match(await ask(t, "What error does Teams show when you try your camera?"), /(couldn't|can't) find (a|my) camera/);
});

test("multiple questions in one message are all answered; unclear messages get a clarifying question; admin info isn't known", async () => {
  const t = await gen("dns_misconfigured", 9);
  const sit = await buildSituation(t.id);
  const emp = await prisma.employee.findUniqueOrThrow({ where: { id: t.requestingEmployeeId } });
  const r = await ask(t, "What computer are you on, when did it start, and what's your phone extension?");
  assert.ok(r.includes(sit.device!.hostname) && r.includes(emp.phoneExtension) && /this morning|this afternoon|yesterday/.test(r), r);
  assert.match(await ask(t, "blorp zzz"), /not sure what you mean|not sure what you're asking|not sure I understand|what do you mean|clarify|What do you need|not quite following|explain what you'd like|not very technical/i);
  const admin1 = await ask(t, "Which security groups are you in, and is your device enrolled in Intune?");
  assert.match(admin1, /not sure|don't have a way|can't see|don't know|not something I can see/);
  assert.doesNotMatch(admin1, /FS-|Domain Users|Enrolled: /);
});

test("personas: distinct styles across employees, stable per employee, different wording for the same question", async () => {
  const emps = await prisma.employee.findMany({ take: 40, include: { department: true } });
  const styles = new Set(emps.map((e) => personaFor(e).style));
  assert.ok(styles.size >= 4, `styles: ${[...styles]}`);
  assert.deepEqual(personaFor(emps[0]), personaFor(emps[0]));
  const a = await gen("account_lockout", 21);
  const b = await gen("account_lockout", 22);
  const [pa, pb] = await Promise.all([a, b].map(async (t) => personaFor(await prisma.employee.findUniqueOrThrow({ where: { id: t.requestingEmployeeId }, include: { department: true } }))));
  const ra = await ask(a, "What error do you get?");
  const rb = await ask(b, "What error do you get?");
  if (pa.style !== pb.style) assert.notEqual(ra, rb);
  assert.deepEqual(detectIntents("When did it start? Also what does the error say?"), ["ask_when", "ask_error"]);
});

test("timing: delays follow the difficulty settings (configurable); nothing is sent before it's due; no duplicates", async () => {
  const t = await gen("account_expired", 10);
  const now = new Date();
  await sendMessageToRequester(t.id, "Hi, what does it say?", admin, { now, rand: () => 0 });
  await sendMessageToRequester(t.id, "And when did it start?", admin, { now, rand: () => 1 });
  const pending = await pendingReplies(t.id);
  assert.equal(pending.length, 1, "two quick messages → one pending reply");
  const [min, max] = DEFAULT_WORKLOAD.MEDIUM.replyDelaySec;
  const delay = (pending[0].dueAt.getTime() - now.getTime()) / 1000;
  assert.ok(delay >= min && delay <= max, `delay ${delay}s within [${min}, ${max}]`);
  assert.equal(await processEmployeeReplies(() => now), 0, "not due yet");
  const sent = await Promise.all([processEmployeeReplies(later()), processEmployeeReplies(later()), processEmployeeReplies(later())]);
  assert.equal(sent.reduce((a, b) => a + b, 0), 1, "concurrent processing sends it once");
  const replies = await prisma.ticketComment.findMany({ where: { ticketId: t.id, authorType: "EMPLOYEE" } });
  assert.equal(replies.length, 2, "the scenario's first message + exactly one reply");
  assert.match(replies.at(-1)!.body, /expired/);
  assert.match(replies.at(-1)!.body, /this morning|this afternoon|yesterday/, "answers both messages");

  await setWorkloadSettings("MEDIUM", { ...DEFAULT_WORKLOAD.MEDIUM, replyDelaySec: [30, 30] }, admin);
  await sendMessageToRequester(t.id, "Thanks — one more question: which computer?", admin, { now });
  assert.equal(((await pendingReplies(t.id))[0].dueAt.getTime() - now.getTime()) / 1000, 30);
  await assert.rejects(setWorkloadSettings("MEDIUM", { ...DEFAULT_WORKLOAD.MEDIUM, replyDelaySec: [20, 5] }, admin), /reply delay/);
  await processEmployeeReplies(later());
});

test("status: Pending User while waiting, back to In Progress on reply; a fix the employee confirms still needs the validator", async () => {
  const t = await gen("share_access_read", 11);
  await assignTicket(t.id, admin.id, admin);
  await ask(t, "Can you tell me exactly what happens when you open it?", { awaitReply: false });
  await tick();
  await sendMessageToRequester(t.id, "Could you try once more and tell me the message?", admin, { awaitReply: true });
  assert.equal((await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } })).status, "PENDING_USER");
  await tick();
  await processEmployeeReplies(later());
  assert.equal((await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } })).status, "IN_PROGRESS");
  const acts = await prisma.ticketActivity.findMany({ where: { ticketId: t.id, action: { in: ["EMPLOYEE_REPLIED", "AWAITING_REQUESTER"] } } });
  assert.ok(acts.some((a) => a.action === "EMPLOYEE_REPLIED") && acts.some((a) => a.action === "AWAITING_REQUESTER"));

  // Grant MORE than requested: the employee can open it (and says so), but the exact-access check fails.
  const { shareId, employeeId } = JSON.parse(t.scenarioDataJson!) as { shareId: string; employeeId: string };
  const modifyGroup = (await approvedGroupFor(shareId, "MODIFY"))!;
  await prisma.groupMembership.create({ data: { employeeId, groupId: modifyGroup.id } });
  const r = await ask(t, "Can you open it now?");
  assert.match(r, /more than I asked for/);
  await runLifecycleSweep();
  assert.notEqual((await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } })).status, "RESOLVED", "excess access never resolves, whatever the employee says");
  await prisma.groupMembership.deleteMany({ where: { employeeId, groupId: modifyGroup.id } });
});

test("the 60-second automatic closure still works, and closed tickets get no replies", async () => {
  const t = await gen("software_install", 12);
  await solveTicket(t, admin);
  const now = Date.now();
  await runLifecycleSweep(() => new Date(now));
  assert.equal((await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } })).status, "RESOLVED");
  await runLifecycleSweep(() => new Date(now + 61_000));
  assert.equal((await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } })).status, "CLOSED");
  const res = await sendMessageToRequester(t.id, "Just checking in — all good?", admin);
  assert.equal(res.reply, null);
  assert.match(res.noReplyReason!, /closed/);
});

test("validator: replies naming unknown devices or unsupported actions are rejected", async () => {
  const t = await gen("domain_trust_failure", 13);
  const s = await buildSituation(t.id);
  assert.deepEqual(validateReply({ text: `It's ${s.device!.hostname}.`, actions: [], intents: [] }, s), []);
  assert.ok(validateReply({ text: "It's MRTA-LT9999.", actions: [], intents: [] }, s).length);
  assert.ok(validateReply({ text: "ok", actions: [{ type: "restart_device", deviceId: "someone-elses" }], intents: [] }, s).length);
});

test("no root-cause or admin data leaks into any employee reply", () => {
  assert.ok(allReplies.length > 20);
  for (const r of allReplies) assert.doesNotMatch(r, /Active Directory|adLockedOut|security group membership|Intune|ResolutionCheck|scenario/i, r);
});

test("paused sessions hold replies; ending the session cancels them and nothing more is sent", async () => {
  const t = await gen("account_lockout", 14);
  await sendMessageToRequester(t.id, "What does it say?", admin);
  await pauseSession(admin);
  assert.equal(await processEmployeeReplies(later()), 0, "held while paused");
  assert.equal((await pendingReplies(t.id)).length, 1);
  await resumeSession(admin);
  await processEmployeeReplies(later());
  assert.equal((await pendingReplies(t.id)).length, 0);
  await tick();
  await sendMessageToRequester(t.id, "Anything else?", admin);
  await endSession(admin, sessionId);
  const r = await prisma.employeeReply.findFirstOrThrow({ where: { ticketId: t.id }, orderBy: { createdAt: "desc" } });
  assert.equal(r.status, "CANCELLED");
  const before = await prisma.ticketComment.count({ where: { ticketId: t.id, authorType: "EMPLOYEE" } });
  await processEmployeeReplies(later());
  assert.equal(await prisma.ticketComment.count({ where: { ticketId: t.id, authorType: "EMPLOYEE" } }), before);
  assert.equal((await sendMessageToRequester(t.id, "Hello?", admin)).reply, null, "no new replies after the session ended");
});
