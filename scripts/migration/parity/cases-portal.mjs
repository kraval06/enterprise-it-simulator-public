/**
 * The portal suite (run-parity.mjs --suite portal): the employee persona end to end. An administrator creates portal
 * accounts; an employee signs in (bad passwords count toward AD lockout), must change the temporary password, reads
 * their overview, submits tickets (manual triage and a fault on their own computer), replies, asks for shared drive
 * access; the share owner approves from the portal; a technician fulfils it from the Service Desk. Both sides run with
 * Automated Support off (legacy MRTA_AUTOMATION_ENABLED=false), so queued tickets record why they wait.
 */
import { maskEventIds, maskMs } from "./cases.mjs";

const TEMP = "Portal-Start1!";
const NEW = "Portal-Mine2#";

/** Wall-clock text: sign-in times and "N minutes ago" style values aren't compared. */
const maskClock = (j) => JSON.parse(JSON.stringify(j).replace(/\b\d\d:\d\d:\d\d UTC\b/g, "<hh:mm:ss> UTC"));

export function cases(ctx) {
  const v = ctx.vars;
  const login = (username, password) => ({ group: "auth", method: "POST", path: "/auth/login", body: () => ({ username: username(), password: password() }) });
  const logout = { group: "auth", method: "POST", path: "/auth/logout", body: {} };
  const admin = login(() => "admin", () => ctx.adminPassword);
  const asEmployee = (pw) => login(() => v.empUser, () => pw);
  const asOwner = (pw) => login(() => v.ownerUser, () => pw);

  return [
    admin,
    // ── who: a requester with a computer, the Finance share's owner ──
    { group: "portal", method: "GET", path: "/devices", ignore: () => null, capture: (c, j) => {
      c.vars.deviceOwners = new Map((j?.devices ?? []).filter((d) => d.assignedEmployee && !d.retired && /WINDOWS_(LAPTOP|DESKTOP)/.test(d.deviceType)).map((d) => [d.assignedEmployee.id, d.id]));
      c.vars.anyDevice = (j?.devices ?? [])[0]?.id ?? "none";
    } },
    { group: "portal", method: "GET", path: "/file-shares", ignore: () => null, capture: (c, j) => {
      const l = j?.shares ?? [];
      c.vars.finance = l.find((s) => s.name === "Finance")?.id ?? "none";
      c.vars.legal = l.find((s) => s.name === "Legal")?.id ?? "none";
    } },
    { group: "portal", method: "GET", path: "/employees", ignore: () => null, capture: (c, j) => {
      const l = j?.employees ?? [];
      const ok = (e) => e.adEnabled && !e.adLockedOut && e.entraEnabled && !e.entraSignInBlocked && e.employmentStatus === "ACTIVE" && e.department?.name !== "IT";
      const emp = l.find((e) => ok(e) && c.vars.deviceOwners.has(e.id) && e.department?.name !== "Finance" && e.username !== "akihn");
      const owner = l.find((e) => e.username === "akihn");
      c.vars.emp = emp?.id ?? "none";
      c.vars.empUser = emp?.username ?? "none";
      c.vars.empDevice = c.vars.deviceOwners.get(emp?.id) ?? "none";
      c.vars.owner = owner?.id ?? "none";
      c.vars.ownerUser = owner?.username ?? "none";
      c.vars.otherDevice = [...c.vars.deviceOwners.entries()].find(([e]) => e !== emp?.id)?.[1] ?? "none";
    } },

    // ── admin: portal accounts ──
    { group: "portal-admin", method: "GET", path: "/admin/portal-accounts" },
    { group: "portal-admin", method: "POST", path: "/admin/portal-accounts", body: () => ({ employeeId: v.emp, password: "short" }) },
    { group: "portal-admin", method: "POST", path: "/admin/portal-accounts", body: { employeeId: "does-not-exist", password: TEMP } },
    { group: "portal-admin", method: "POST", path: "/admin/portal-accounts", body: () => ({ employeeId: v.emp, password: TEMP }), capture: (c, j) => (c.vars.empAccount = j?.account?.id ?? "none") },
    { group: "portal-admin", method: "POST", path: "/admin/portal-accounts", body: () => ({ employeeId: v.emp, password: TEMP }) },
    { group: "portal-admin", method: "POST", path: "/admin/portal-accounts", body: () => ({ employeeId: v.owner, password: TEMP }), capture: (c, j) => (c.vars.ownerAccount = j?.account?.id ?? "none") },
    { group: "portal-admin", method: "PATCH", path: "/admin/portal-accounts/does-not-exist", body: { password: TEMP } },
    { group: "portal-admin", method: "GET", path: "/admin/portal-accounts" },
    logout,

    // ── the employee signs in ──
    asEmployee("Wrong-Passw0rd!"),
    asEmployee("Wrong-Passw0rd!"),
    asEmployee(TEMP),
    { group: "portal", method: "GET", path: "/portal/me" },
    { group: "portal", method: "GET", path: "/portal/tickets" },
    { group: "portal", method: "GET", path: "/tickets" },
    { group: "portal", method: "POST", path: "/portal/password", body: { currentPassword: "nope", newPassword: NEW } },
    { group: "portal", method: "POST", path: "/portal/password", body: { currentPassword: TEMP, newPassword: "weak" } },
    { group: "portal", method: "POST", path: "/portal/password", body: { currentPassword: TEMP, newPassword: TEMP } },
    { group: "portal", method: "POST", path: "/portal/password", body: { currentPassword: TEMP, newPassword: NEW } },
    { group: "portal", method: "GET", path: "/portal/me", ignore: maskClock },

    // ── tickets ──
    ...[
      { category: "Printing", shortDescription: "Help", description: "" },
      { category: "Other", shortDescription: "My printer says nothing prints", description: "" },
      { category: "Network", shortDescription: "Something odd", description: "It just happens" },
      { category: "Other", shortDescription: "Locked out", description: "I'm locked out of my account" },
      {},
    ].map((body) => ({ group: "portal", method: "POST", path: "/portal/tickets/classify", body })),
    { group: "portal", method: "POST", path: "/portal/tickets", body: { shortDescription: "Hi", description: "short", category: "Other" } },
    { group: "portal", method: "POST", path: "/portal/tickets", body: { shortDescription: "A new monitor stand", description: "My monitor wobbles on the desk", category: "Furniture" } },
    { group: "portal", method: "POST", path: "/portal/tickets", body: () => ({ shortDescription: "A new monitor stand", description: "My monitor wobbles on the desk", category: "Hardware", deviceId: v.otherDevice }) },
    // First (one simulated fault per person, and any open ticket makes the requester busy): a report that matches a
    // supported topic with one candidate (USB storage: deterministic on both sides): a real
    // fault on the employee's own computer, then a second report of the same problem links to it.
    { group: "portal", method: "POST", path: "/portal/tickets", body: () => ({ shortDescription: "USB stick not recognised", description: "My USB flash drive doesn't show up on my computer",
      category: "Hardware", urgency: "High", deviceId: v.empDevice }), capture: (c, j) => (c.vars.fault = j?.ticket?.id ?? "none") },
    { group: "portal", method: "POST", path: "/portal/tickets", body: () => ({ shortDescription: "USB still blocked", description: "The USB stick still doesn't work", category: "Hardware" }) },
    { group: "portal", method: "POST", path: "/portal/tickets", body: { type: "REQ", shortDescription: "A new monitor stand", description: "My monitor wobbles on the desk", category: "Hardware", urgency: "Low" },
      capture: (c, j) => (c.vars.manual = j?.ticket?.id ?? "none") },
    { group: "portal", method: "POST", path: "/portal/tickets", body: { shortDescription: "Outlook keeps asking", description: "Outlook asks for my password", category: "Email", confirmTopic: false } },
    { group: "portal", method: "POST", path: "/portal/tickets", body: () => ({ shortDescription: "My printer: nothing prints", description: "I send a job and nothing comes out of the printer",
      category: "Printing", deviceId: v.empDevice }) },
    { group: "portal", method: "GET", path: "/portal/tickets" },
    { group: "portal", method: "GET", path: () => `/portal/tickets/${v.fault}` },
    { group: "portal", method: "GET", path: () => `/portal/tickets/${v.manual}` },
    { group: "portal", method: "GET", path: "/portal/tickets/does-not-exist" },
    { group: "portal", method: "POST", path: () => `/portal/tickets/${v.manual}/comments`, body: { body: "   " } },
    { group: "portal", method: "POST", path: () => `/portal/tickets/${v.manual}/comments`, body: { body: "It's the one by the window." } },
    { group: "portal", method: "POST", path: () => `/portal/tickets/${v.manual}/reopen`, body: { reason: "x" } },
    { group: "portal", method: "POST", path: () => `/portal/tickets/${v.manual}/reopen`, body: { reason: "Still wobbling" } },
    { group: "portal", method: "GET", path: () => `/portal/tickets/${v.manual}/activity`, ignore: maskEventIds },
    { group: "portal", method: "GET", path: "/portal/tickets/does-not-exist/activity" },

    // ── shared drive access ──
    { group: "portal", method: "GET", path: "/portal/access-requests" },
    { group: "portal", method: "POST", path: "/portal/access-requests", body: () => ({ shareId: v.finance, level: "full_control", justification: "I need everything there" }) },
    { group: "portal", method: "POST", path: "/portal/access-requests", body: () => ({ shareId: v.finance, level: "READ", justification: "short" }) },
    { group: "portal", method: "POST", path: "/portal/access-requests", body: () => ({ shareId: v.finance, level: "READ", justification: "Quarterly budget review", durationDays: 400 }) },
    { group: "portal", method: "POST", path: "/portal/access-requests", body: { shareId: "nope", level: "READ", justification: "Quarterly budget review" } },
    { group: "portal", method: "POST", path: "/portal/access-requests", body: () => ({ shareId: v.finance, level: "read", justification: "Quarterly budget review", comments: "  Thanks  ", durationDays: "30" }),
      capture: (c, j) => (c.vars.financeTicket = j?.ticketId ?? "none") },
    { group: "portal", method: "POST", path: "/portal/access-requests", body: () => ({ shareId: v.finance, level: "MODIFY", justification: "Quarterly budget review" }) },
    { group: "portal", method: "POST", path: "/portal/access-requests", body: () => ({ shareId: v.legal, level: "MODIFY", justification: "Contract review for my team" }),
      capture: (c, j) => (c.vars.legalTicket = j?.ticketId ?? "none") },
    { group: "portal", method: "GET", path: "/portal/access-requests" },
    { group: "portal", method: "GET", path: "/portal/approvals" },
    { group: "portal", method: "POST", path: "/portal/approvals", body: { decision: "MAYBE" } },
    { group: "portal", method: "GET", path: "/portal/notifications" },
    { group: "portal", method: "POST", path: "/portal/notifications", body: { id: "nope" } },
    { group: "portal", method: "GET", path: "/portal/files" },
    { group: "portal", method: "POST", path: "/portal/files", body: { op: "format" } },
    logout,

    // ── the share owner decides ──
    asOwner(TEMP),
    { group: "portal", method: "POST", path: "/portal/password", body: { currentPassword: TEMP, newPassword: NEW } },
    { group: "portal", method: "GET", path: "/portal/approvals", capture: (c, j) => (c.vars.approval = (j?.approvals ?? [])[0]?.id ?? "none") },
    { group: "portal", method: "POST", path: "/portal/approvals", body: () => ({ requestId: v.approval, decision: "DENY", note: "no" }) },
    { group: "portal", method: "POST", path: "/portal/approvals", body: () => ({ requestId: v.approval, decision: "APPROVE" }) },
    { group: "portal", method: "POST", path: "/portal/approvals", body: () => ({ requestId: v.approval, decision: "APPROVE" }) },
    logout,

    // ── the Service Desk fulfils it ──
    admin,
    { group: "access", method: "GET", path: () => `/tickets/${v.financeTicket}/access-request` },
    { group: "access", method: "GET", path: () => `/tickets/${v.manual}/access-request` },
    { group: "access", method: "POST", path: () => `/tickets/${v.manual}/access-request`, body: { action: "fulfill" } },
    { group: "access", method: "POST", path: () => `/tickets/${v.financeTicket}/access-request`, body: { action: "explode" } },
    { group: "access", method: "POST", path: () => `/tickets/${v.legalTicket}/access-request`, body: { action: "fulfill" } },
    { group: "access", method: "POST", path: () => `/tickets/${v.legalTicket}/access-request`, body: { action: "approve" } },
    { group: "access", method: "POST", path: () => `/tickets/${v.legalTicket}/access-request`, body: { action: "deny", note: "Not your team's contracts" } },
    { group: "access", method: "POST", path: () => `/tickets/${v.financeTicket}/access-request`, body: { action: "fulfill" } },
    { group: "access", method: "GET", path: () => `/tickets/${v.financeTicket}/access-request` },
    { group: "access", method: "GET", path: () => `/tickets/${v.financeTicket}/activity`, ignore: (j) => maskEventIds(maskClock(j)) },
    { group: "portal-admin", method: "GET", path: "/admin/portal-accounts" },
    { group: "portal-admin", method: "PATCH", path: () => `/admin/portal-accounts/${v.ownerAccount}`, body: { password: TEMP } },
    { group: "portal-admin", method: "DELETE", path: () => `/admin/portal-accounts/${v.ownerAccount}` },
    { group: "portal-admin", method: "DELETE", path: () => `/admin/portal-accounts/${v.ownerAccount}` },
    logout,

    // ── the requester sees the outcome ──
    asEmployee(NEW),
    { group: "portal", method: "GET", path: () => `/portal/tickets/${v.financeTicket}`, ignore: maskClock },
    { group: "portal", method: "GET", path: () => `/portal/tickets/${v.legalTicket}`, ignore: maskClock },
    { group: "portal", method: "GET", path: () => `/portal/tickets/${v.financeTicket}/activity`, ignore: (j) => maskEventIds(maskMs(maskClock(j))) },
    { group: "portal", method: "GET", path: "/portal/access-requests" },
    { group: "portal", method: "GET", path: "/portal/tickets" },
    logout,
    asOwner(NEW),
    logout,
    admin,
    { group: "portal-admin", method: "GET", path: "/tickets?status=ALL&session=all", ignore: maskClock },
    { group: "portal-admin", method: "GET", path: () => `/employees/${v.emp}`, ignore: maskClock },
    { group: "portal-admin", method: "GET", path: "/audit" },
  ];
}
