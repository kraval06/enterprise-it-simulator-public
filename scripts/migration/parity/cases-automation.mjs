/**
 * The automation suite (run-parity.mjs --suite automation): Automated Support running for real on both sides
 * (MRTA_AUTOMATION_ENABLED=true, MRTA_AUTOMATION_STEP_MS=3000; the harness checks the backend container has the same).
 *
 * Approved shared drive requests are the deterministic way into a run (access_request_fulfilled playbook):
 *  1. the share owner approves → start, inspect, identify, fix (fulfil), verify → SUCCEEDED and the ticket resolves;
 *  2. an administrator override → the run is taken over through POST /tickets/{id}/automation;
 *  3. another override → a technician is assigned while the run works (assignTicket's takeover);
 *  4. another → the ticket is unassigned (returned to the queue).
 * Runs go one at a time: a second run on the same requester would be BUSY.
 */
import { maskEventIds } from "./cases.mjs";

const TEMP = "Portal-Start1!";
const NEW = "Portal-Mine2#";
const ACTIVE = ["QUEUED", "RUNNING"];

/** Times of day and ISO instants inside text (resolution notes, handoff notes). */
const maskText = (j) =>
  j == null ? j : JSON.parse(JSON.stringify(j).replace(/\b\d\d:\d\d:\d\d UTC\b/g, "<hh:mm:ss> UTC").replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, "<iso>"));

export function cases(ctx) {
  const v = ctx.vars;
  const login = (username, password) => ({ group: "auth", method: "POST", path: "/auth/login", body: () => ({ username: username(), password: password() }) });
  const logout = { group: "auth", method: "POST", path: "/auth/logout", body: {} };
  const admin = login(() => "admin", () => ctx.adminPassword);
  /** Both sides run in real time: give the 1-second projection and sweep time to catch up. */
  const settle = (ms) => ({ group: "wait", method: "GET", path: "/operators", until: () => false, timeoutMs: ms, ignore: () => null });
  const finished = (ticket) => ({ group: "automation", method: "GET", path: () => `/tickets/${v[ticket]}/automation`, until: (j) => j?.automation && !ACTIVE.includes(j.automation.status),
    timeoutMs: 90_000, ignore: maskText });
  /** Right after the start step: assigned to Automated Support, waiting 3 s before the next one. */
  const working = (ticket) => ({ group: "automation", method: "GET", path: () => `/tickets/${v[ticket]}/automation`,
    until: (j) => j?.automation?.status === "RUNNING" && j.automation.step >= 2, timeoutMs: 30_000 });
  const request = (share, key) => ({ group: "portal", method: "POST", path: "/portal/access-requests",
    body: () => ({ shareId: v[share], level: "READ", justification: `Needed for the ${share} reporting work` }), capture: (c, j) => {
      // Without the request the rest of the suite compares two identical errors: stop instead.
      if (!j?.ticketId) throw new Error(`access request for ${share} wasn't created: ${JSON.stringify(j)}`);
      c.vars[key] = j.ticketId;
    } });
  // The run's first step is due at once, so the automation tick may start it (ticket → In Progress) before the response
  // reads the ticket, on either side: the status in this response is a race; the working() poll compares what follows.
  const override = (key) => ({ group: "access", method: "POST", path: () => `/tickets/${v[key]}/access-request`, body: { action: "approve", note: "Urgent: approved by IT on the owner's behalf" },
    ignore: (j) => (j?.request?.ticket && ["NEW", "IN_PROGRESS"].includes(j.request.ticket.status) ? { ...j, request: { ...j.request, ticket: { ...j.request.ticket, status: "<NEW|IN_PROGRESS>" } } } : j) });
  const ticketViews = (key) => [
    { group: "automation", method: "GET", path: () => `/tickets/${v[key]}`, ignore: maskText },
    { group: "automation", method: "GET", path: () => `/tickets/${v[key]}/activity`, ignore: (j) => maskEventIds(maskText(j)) },
  ];

  return [
    admin,
    { group: "setup", method: "GET", path: "/file-shares", ignore: () => null, capture: (c, j) => {
      const l = j?.shares ?? [];
      for (const n of ["Finance", "Operations", "Procurement", "HumanResources"]) c.vars[n] = l.find((s) => s.name === n)?.id ?? "none";
    } },
    { group: "setup", method: "GET", path: "/employees", ignore: () => null, capture: (c, j) => {
      const l = j?.employees ?? [];
      // As the portal suite: an ordinary employee (staff and admins already have Full Control on every share).
      const ok = (e) => e.adEnabled && !e.adLockedOut && e.entraEnabled && !e.entraSignInBlocked && e.employmentStatus === "ACTIVE" && e.department?.name !== "IT"
        && !/Finance|Operations|Human|Procurement|Information/.test(e.department?.name ?? "") && !["akihn", "jbins", "kromaguera", "abergstrom", "dschaden"].includes(e.username)
        && !(e.groupMemberships ?? []).some((m) => /Admin|IT-/.test(m.group?.name ?? ""));
      const emp = l.find(ok);
      c.vars.emp = emp?.id ?? "none";
      c.vars.empUser = emp?.username ?? "none";
      c.vars.owner = l.find((e) => e.username === "akihn")?.id ?? "none";
    } },
    { group: "setup", method: "GET", path: "/operators", ignore: () => null, capture: (c, j) => (c.vars.techOp = (j?.operators ?? []).find((o) => o.username === "tech")?.id ?? "none") },
    { group: "setup", method: "POST", path: "/admin/portal-accounts", body: () => ({ employeeId: v.emp, password: TEMP }) },
    { group: "setup", method: "POST", path: "/admin/portal-accounts", body: () => ({ employeeId: v.owner, password: TEMP }) },
    { group: "automation", method: "GET", path: "/tickets/does-not-exist/automation" },
    logout,

    // ── the requester asks for four shares (each waits for approval) ──
    login(() => v.empUser, () => TEMP),
    { group: "portal", method: "POST", path: "/portal/password", body: { currentPassword: TEMP, newPassword: NEW } },
    request("Finance", "t1"),
    request("Operations", "t2"),
    request("Procurement", "t3"),
    request("HumanResources", "t4"),
    logout,

    // ── 1. the owner approves: a full run ──
    login(() => "akihn", () => TEMP),
    { group: "portal", method: "POST", path: "/portal/password", body: { currentPassword: TEMP, newPassword: NEW } },
    { group: "portal", method: "GET", path: "/portal/approvals", capture: (c, j) => (c.vars.approval = (j?.approvals ?? [])[0]?.id ?? "none") },
    { group: "portal", method: "POST", path: "/portal/approvals", body: () => ({ requestId: v.approval, decision: "APPROVE" }) },
    logout,
    admin,
    { group: "automation", method: "GET", path: () => `/tickets/${v.t2}/automation` },
    finished("t1"),
    settle(2500),
    ...ticketViews("t1"),
    { group: "automation", method: "GET", path: () => `/tickets/${v.t1}/access-request` },
    { group: "automation", method: "POST", path: () => `/tickets/${v.t1}/automation`, body: { action: "take-over" } },
    { group: "automation", method: "POST", path: () => `/tickets/${v.t1}/automation`, body: { action: "stop" } },
    { group: "automation", method: "POST", path: () => `/tickets/${v.t2}/automation`, body: { action: "take-over" } },

    // ── 2. an administrator override, taken over from the ticket's Automated Support panel ──
    override("t2"),
    working("t2"),
    { group: "automation", method: "POST", path: () => `/tickets/${v.t2}/automation`, body: { action: "take-over" }, ignore: maskText },
    settle(4500),
    { group: "automation", method: "GET", path: () => `/tickets/${v.t2}/automation`, ignore: maskText },
    ...ticketViews("t2"),

    // ── 3. a technician is assigned while the run works ──
    override("t3"),
    working("t3"),
    { group: "automation", method: "PATCH", path: () => `/tickets/${v.t3}`, body: () => ({ assignedTechnicianId: v.techOp }), ignore: maskText },
    settle(4500),
    { group: "automation", method: "GET", path: () => `/tickets/${v.t3}/automation`, ignore: maskText },
    ...ticketViews("t3"),

    // ── 4. the ticket goes back to the queue ──
    override("t4"),
    working("t4"),
    { group: "automation", method: "PATCH", path: () => `/tickets/${v.t4}`, body: { assignedTechnicianId: null }, ignore: maskText },
    settle(4500),
    { group: "automation", method: "GET", path: () => `/tickets/${v.t4}/automation`, ignore: maskText },
    ...ticketViews("t4"),

    // ── the requester's side ──
    logout,
    login(() => v.empUser, () => NEW),
    { group: "portal", method: "GET", path: () => `/portal/tickets/${v.t1}/activity`, ignore: (j) => maskEventIds(maskText(j)) },
    { group: "portal", method: "GET", path: () => `/portal/tickets/${v.t2}/activity`, ignore: (j) => maskEventIds(maskText(j)) },
    { group: "portal", method: "GET", path: "/portal/access-requests" },
    logout,
    admin,
    { group: "automation", method: "GET", path: "/audit", ignore: maskText },
  ];
}
