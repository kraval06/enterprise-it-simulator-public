/**
 * Parity cases, run in order against both backends (see run-parity.mjs). Paths are the
 * legacy ones without the /api prefix. `capture` stores values from the legacy response
 * (ids from the baseline are identical on both sides, so they can be reused in later paths).
 */
const first = (arr, pred = () => true) => (Array.isArray(arr) ? arr.find(pred) : undefined);

/** Events written in one request can share a legacy millisecond, so their relative order is timing noise: compare as a set. */
/** Wall-clock times inside text ("at 17:09:34 UTC") differ between the two runs. */
// Legacy leaks Prisma's "Invalid `prisma.x.findUnique()`…" text for a missing record; Spring answers "No X found" (deliberate, same status).
const missingRecord = (j) => (typeof j?.error === "string" && (/^\s*Invalid `/.test(j.error) || /^No \w+ found$/.test(j.error)) ? { ...j, error: "<missing record>" } : j);
// Legacy fails a unique constraint with Prisma's raw text; Spring checks first and says why (same 400).
const prismaUnique = (j) => (typeof j?.error === "string" && (/^\s*Invalid `/.test(j.error) || /still linked to the deleted staff login/.test(j.error)) ? { ...j, error: "<unique violation>" } : j);
// Reservation tokens are random UUIDs on both sides.
const maskToken = (j) => (j?.reservation?.token ? { ...j, reservation: { ...j.reservation, token: "<token>" } } : j);
// A failed step: legacy shows Prisma's unique-violation text, Spring "An account named x already exists." (same failure).
const stepLeak = (j) => (Array.isArray(j?.steps) ? { ...j, steps: j.steps.map((st) => (!st.ok && (/^\s*Invalid `/.test(st.detail) || /^An account named \S+ already exists\.$/.test(st.detail)) ? { ...st, detail: "<duplicate account>" } : st)) } : j);
const maskClock = (j) => JSON.parse(JSON.stringify(j).replace(/\b\d\d:\d\d:\d\d UTC\b/g, "<hh:mm:ss> UTC"));
const unordered = (key) => (j) => {
  const pick = (o) => (key.includes(".") ? key.split(".").reduce((x, k) => x?.[k], o) : o?.[key]);
  const list = pick(j);
  if (!Array.isArray(list)) return j;
  // Sort on content that is the same on both sides: no ids, no timestamps.
  const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
  const sortKey = (x) => JSON.stringify(canon(x)).replace(/c[a-z0-9]{24}/g, "").replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "");
  const sorted = [...list].sort((a, b) => (sortKey(a) < sortKey(b) ? -1 : sortKey(a) > sortKey(b) ? 1 : 0));
  const copy = structuredClone(j);
  if (key.includes(".")) { const [a, b] = key.split("."); copy[a][b] = sorted; } else copy[key] = sorted;
  return copy;
};

/** Live session statistics carry wall-clock durations (activeMs, resolution and response times): mask every *Ms number and the hours in details. */
const maskMs = (j) =>
  JSON.parse(JSON.stringify(j, (k, v) => (typeof v === "number" && /Ms$/.test(k) ? "<ms>" : v)).replace(/for \d+\.\dh on/g, "for <h>h on"));

/** Times of day in terminal output (h:mm:ss AM/PM). */
const maskTermClock = (j) => (j == null ? j : JSON.parse(JSON.stringify(j).replace(/\b\d{1,2}:\d\d:\d\d [AP]M\b/g, "<h:mm:ss>")));

/** Timeline event ids are identity values: compare everything else (order included). */
// Events at the same instant are listed in write order, and a request's own event and the background projector's can be
// written in either order (on both sides): compare those in a fixed order.
const sameInstant = (a, b) => {
  const [x, y] = [Date.parse(a.at), Date.parse(b.at)];
  if (Number.isFinite(x) && Number.isFinite(y) && x !== y) return x - y;
  return String(a.category).localeCompare(String(b.category)) || String(a.description).localeCompare(String(b.description));
};
const maskEventIds = (j) =>
  j && typeof j === "object"
    ? { ...j, lastId: typeof j.lastId === "number" ? "<n>" : j.lastId, events: Array.isArray(j.events) ? j.events.map((e) => ({ ...e, id: "<n>" })).sort(sameInstant) : j.events }
    : j;

/** Wall-clock times in messages ("Expected at 9:15:02 PM"). */
// Terminal output where legacy leaks a raw Prisma error and Spring says what was wrong.
const outputLeak = (spring) => (j) => (typeof j?.output === "string" && (/^\s*Invalid `/.test(j.output) || spring.test(j.output)) ? { ...j, output: "<record not found>" } : j);
// Certificates are stamped relative to when each server started.
const maskCertExpiry = (j) => (typeof j?.output === "string" ? { ...j, output: j.output.replace(/NotAfter: \S+/g, "NotAfter: <expiry>") } : j);
const maskWallTime = (j) => JSON.parse(JSON.stringify(j).replace(/\b\d{1,2}:\d\d:\d\d [AP]M\b/g, "<time>"));

/** A pending reply's due time is random (the configured delay range). */
const maskDue = (j) => (j && Array.isArray(j.pendingReplies) ? { ...j, pendingReplies: j.pendingReplies.map((r) => ({ ...r, dueAt: "<due>" })) } : j);

export { first, missingRecord, unordered, maskMs, maskEventIds };

export function cases(ctx) { // ctx: one side's context (see run-parity.mjs)
  const P = ctx.prefix; // the organization's hostname prefix, read from the baseline by run-parity.mjs
  return [
    // ── session ──
    { group: "auth", method: "POST", path: "/auth/login", body: { username: "admin", password: "wrong" } },
    { group: "auth", method: "POST", path: "/auth/login", body: { username: "admin" } },
    { group: "auth", method: "POST", path: "/auth/login", body: () => ({ username: "admin", password: ctx.adminPassword }) },
    { group: "auth", method: "GET", path: "/auth/me" },

    // ── directory (read) ──
    { group: "directory", method: "GET", path: "/departments", capture: (c, j) => (c.vars.dept = first(j?.departments)?.id) },
    { group: "directory", method: "GET", path: "/ous" },
    { group: "directory", method: "GET", path: "/software-catalog" },
    { group: "directory", method: "GET", path: "/sign-in-logs" },
    { group: "directory", method: "GET", path: "/sign-in-logs?result=FAILURE" },
    { group: "directory", method: "GET", path: "/sign-in-logs?q=outlook" },
    {
      group: "directory",
      method: "GET",
      path: "/groups",
      capture: (c, j) => {
        c.vars.group = first(j?.groups, (g) => g._count?.members > 0)?.id;
        c.vars.group2 = first(j?.groups, (g) => g.type === "SECURITY" && g.id !== c.vars.group)?.id;
      },
    },
    { group: "directory", method: "GET", path: () => `/groups/${ctx.vars.group}`, capture: (c, j) => (c.vars.member = j?.group?.members?.[0]?.employeeId) },
    { group: "directory", method: "GET", path: "/groups/does-not-exist" },

    // ── groups (write) ──
    { group: "groups", method: "POST", path: "/groups", body: {} },
    { group: "groups", method: "POST", path: "/groups", body: { name: "Parity Test Group", type: "SECURITY", description: "made by the parity run" }, capture: (c, j) => (c.vars.newGroup = j?.group?.id) },
    { group: "groups", method: "POST", path: () => `/groups/${ctx.vars.group}/members`, body: () => ({ employeeId: ctx.vars.member }) },
    { group: "groups", method: "DELETE", path: () => `/groups/${ctx.vars.group}/members`, body: () => ({ employeeId: ctx.vars.member }) },
    { group: "groups", method: "POST", path: () => `/groups/${ctx.vars.group}/members`, body: () => ({ employeeId: ctx.vars.member }) },
    { group: "groups", method: "POST", path: () => `/groups/${ctx.vars.group}/nested`, body: () => ({ childGroupId: ctx.vars.group }) },
    { group: "groups", method: "POST", path: () => `/groups/${ctx.vars.group}/nested`, body: () => ({ childGroupId: ctx.vars.group2 }) },
    { group: "groups", method: "POST", path: () => `/groups/${ctx.vars.group2}/nested`, body: () => ({ childGroupId: ctx.vars.group }) },
    { group: "groups", method: "GET", path: () => `/groups/${ctx.vars.group}` },
    { group: "groups", method: "POST", path: () => `/groups/${ctx.vars.group}/nested`, body: () => ({ childGroupId: ctx.vars.group2, action: "remove" }) },
    { group: "groups", method: "GET", path: "/groups" },
    // ── employees ──
    { group: "employees", method: "GET", path: "/employees", capture: (c, j) => {
      const list = j?.employees ?? [];
      c.vars.emp = list.find((e) => e._count?.devices > 0 && e._count?.ticketsRequested > 0)?.id ?? list[0]?.id;
      c.vars.emp2 = list.find((e) => e.id !== c.vars.emp && e._count?.ticketsRequested === 0)?.id;
      c.vars.empUser = list.find((e) => e.id !== c.vars.emp)?.username;
      c.vars.dept = list[0]?.departmentId;
      c.vars.ou = list.find((e) => e.organizationalUnitId && e.organizationalUnitId !== list[0]?.organizationalUnitId)?.organizationalUnitId;
    } },
    { group: "employees", method: "GET", path: "/employees?q=an" },
    { group: "employees", method: "GET", path: "/employees?q=finance%20an" },
    { group: "employees", method: "GET", path: () => `/employees?departmentId=${ctx.vars.dept}&status=ACTIVE` },
    { group: "employees", method: "GET", path: () => `/employees/${ctx.vars.emp}` },
    { group: "employees", method: "GET", path: "/employees/nope" },
    { group: "employees", method: "GET", path: "/licenses", capture: (c, j) => (c.vars.license = j?.licenses?.[0]?.id) },
    { group: "employees", method: "POST", path: () => `/employees/${ctx.vars.emp}/actions`, body: { action: "explode" } },
    ...["disable", "enable", "unlock", "revoke-sessions", "require-mfa-reregistration", "mark-mfa-registered", "block-signin", "unblock-signin"].map((action) => ({
      group: "employees", method: "POST", path: () => `/employees/${ctx.vars.emp}/actions`, body: { action },
    })),
    { group: "employees", method: "POST", path: () => `/employees/${ctx.vars.emp}/actions`, body: { action: "reset-password", password: "weak" } },
    { group: "employees", method: "POST", path: () => `/employees/${ctx.vars.emp}/actions`, body: { action: "reset-password" } },
    { group: "employees", method: "POST", path: () => `/employees/${ctx.vars.emp}/actions`, body: { action: "reset-password", password: "Better-Passw0rd!" } },
    { group: "employees", method: "POST", path: () => `/employees/${ctx.vars.emp}/actions`, body: { action: "set-account-expiration", expires: "2030-02-30x" } },
    { group: "employees", method: "POST", path: () => `/employees/${ctx.vars.emp}/actions`, body: { action: "set-account-expiration", expires: "2030-06-15" } },
    { group: "employees", method: "POST", path: () => `/employees/${ctx.vars.emp}/actions`, body: { action: "set-account-expiration", expires: "2020-06-15" } },
    { group: "employees", method: "GET", path: () => `/employees/${ctx.vars.emp}` },
    { group: "employees", method: "POST", path: () => `/employees/${ctx.vars.emp}/actions`, body: { action: "set-account-expiration", expires: null } },
    { group: "employees", method: "POST", path: () => `/employees/${ctx.vars.emp}/actions`, body: { action: "set-password-never-expires", value: "yes" } },
    { group: "employees", method: "POST", path: () => `/employees/${ctx.vars.emp}/actions`, body: { action: "set-password-never-expires", value: true } },
    { group: "employees", method: "PATCH", path: () => `/employees/${ctx.vars.emp}`, body: { jobTitle: "Parity Analyst", phoneExtension: "4242" } },
    { group: "employees", method: "PATCH", path: () => `/employees/${ctx.vars.emp}`, body: () => ({ organizationalUnitId: ctx.vars.ou }) },
    { group: "employees", method: "POST", path: () => `/employees/${ctx.vars.emp}/licenses`, body: {} },
    { group: "employees", method: "POST", path: () => `/employees/${ctx.vars.emp}/licenses`, body: () => ({ licenseId: ctx.vars.license }) },
    { group: "employees", method: "DELETE", path: () => `/employees/${ctx.vars.emp}/licenses`, body: () => ({ licenseId: ctx.vars.license }) },
    { group: "employees", method: "DELETE", path: () => `/employees/${ctx.vars.emp}/licenses`, body: () => ({ licenseId: ctx.vars.license }) },
    { group: "employees", method: "POST", path: () => `/employees/${ctx.vars.emp}/licenses`, body: () => ({ licenseId: ctx.vars.license }) },
    { group: "employees", method: "GET", path: "/licenses" },
    { group: "employees", method: "GET", path: () => `/employees/${ctx.vars.emp}/mailbox` },
    { group: "employees", method: "POST", path: () => `/employees/${ctx.vars.emp}/mailbox`, body: { action: "nope" } },
    { group: "employees", method: "POST", path: () => `/employees/${ctx.vars.emp}/mailbox`, body: () => ({ action: "add-delegate", username: ctx.vars.empUser }) },
    { group: "employees", method: "POST", path: () => `/employees/${ctx.vars.emp}/mailbox`, body: { action: "add-delegate", username: "ghost" } },
    { group: "employees", method: "POST", path: () => `/employees/${ctx.vars.emp}/mailbox`, body: { action: "enable-archive" } },
    { group: "employees", method: "POST", path: () => `/employees/${ctx.vars.emp}/mailbox`, body: { action: "enable-archive" } },
    { group: "employees", method: "POST", path: () => `/employees/${ctx.vars.emp}/mailbox`, body: { action: "remove-forwarding" } },
    { group: "employees", method: "POST", path: "/employees", body: { firstName: "Parity" } },
    { group: "employees", method: "POST", path: "/employees", body: { firstName: "Paríty", lastName: "O'Tester", jobTitle: "Analyst", officeLocation: "HQ" }, capture: (c, j) => (c.vars.newEmp = j?.employee?.id) },
    { group: "employees", method: "GET", path: () => `/employees/${ctx.vars.newEmp}` },
    { group: "employees", method: "DELETE", path: () => `/employees/${ctx.vars.emp}` },
    { group: "employees", method: "DELETE", path: () => `/employees/${ctx.vars.newEmp}` },
    { group: "employees", method: "GET", path: () => `/employees/${ctx.vars.newEmp}` },
    { group: "employees", method: "DELETE", path: () => `/employees/${ctx.vars.emp2}` },
    { group: "employees", method: "GET", path: () => `/employees/${ctx.vars.emp2}` },
    // ── infrastructure ──
    { group: "infra", method: "GET", path: "/infrastructure", capture: (c, j) => {
      const rs = j?.resources ?? [];
      const dns = rs.find((r) => r.services?.some((s) => s.name === "DNS"));
      c.vars.dnsRes = dns?.id;
      c.vars.dnsSvc = dns?.services.find((s) => s.name === "DNS")?.id;
      c.vars.cert = rs.find((r) => r.certificates?.length)?.certificates[0].id;
      c.vars.sw = rs.find((r) => r.type === "SWITCH" && r.name === "HQ-CORE-SW01")?.id;
    } },
    { group: "infra", method: "POST", path: "/infrastructure", body: { action: "explode" } },
    { group: "infra", method: "POST", path: "/infrastructure", body: () => ({ action: "stop", serviceId: ctx.vars.dnsSvc }) },
    { group: "infra", method: "POST", path: "/infrastructure", body: () => ({ action: "start", serviceId: ctx.vars.dnsSvc }) },
    { group: "infra", method: "POST", path: "/infrastructure", body: () => ({ action: "maintain", resourceId: ctx.vars.dnsRes, fixId: "nope" }) },
    { group: "infra", method: "POST", path: "/infrastructure", body: () => ({ action: "maintain", resourceId: ctx.vars.dnsRes, fixId: "restore-zone-file" }) },
    { group: "infra", method: "POST", path: "/infrastructure", body: () => ({ action: "renew", certificateId: ctx.vars.cert }) },
    { group: "infra", method: "GET", path: "/network-resources" },
    { group: "infra", method: "PATCH", path: () => `/network-resources/${ctx.vars.sw}`, body: { status: "Sideways" } },
    { group: "infra", method: "PATCH", path: () => `/network-resources/${ctx.vars.sw}`, body: { status: "Offline" } },
    { group: "infra", method: "GET", path: "/infrastructure" },
    { group: "infra", method: "POST", path: "/network-resources/restore-all" },
    { group: "infra", method: "POST", path: "/network-resources/restore-all" },
    // ── entra ──
    { group: "entra", method: "GET", path: "/entra/roles", capture: (c, j) => {
      c.vars.gaAssign = j?.roles?.find((r) => r.name === "Global Administrator")?.assignments?.[0]?.id;
    } },
    { group: "entra", method: "GET", path: "/employees?q=a", capture: (c, j) => {
      const l = j?.employees ?? [];
      c.vars.mfaEmp = l.find((e) => e.entraEnabled && e.entraMfaRegistered && e.employmentStatus === "ACTIVE")?.id;
      c.vars.noMfaEmp = l.find((e) => e.entraEnabled && !e.entraMfaRegistered)?.id;
    } },
    { group: "entra", method: "POST", path: "/entra/roles", body: { roleName: "Galactic Emperor" } },
    { group: "entra", method: "POST", path: "/entra/roles", body: () => ({ employeeId: ctx.vars.noMfaEmp, roleName: "User Administrator" }) },
    { group: "entra", method: "POST", path: "/entra/roles", body: () => ({ employeeId: ctx.vars.mfaEmp, roleName: "Security Reader" }), capture: (c, j) => (c.vars.newRole = j?.assignment?.id) },
    { group: "entra", method: "POST", path: "/entra/roles", body: () => ({ employeeId: ctx.vars.mfaEmp, roleName: "Security Reader" }) },
    { group: "entra", method: "DELETE", path: () => `/entra/roles/${ctx.vars.newRole}` },
    { group: "entra", method: "GET", path: "/entra/apps", capture: (c, j) => {
      const apps = j?.apps ?? [];
      c.vars.app = apps.find((a) => a.requireCompliantDevice)?.id;
      c.vars.app2 = apps.find((a) => a.assignmentRequired && !a.requireCompliantDevice)?.id;
      c.vars.appAssign = apps.find((a) => a.assignments?.length)?.assignments[0].id;
    } },
    { group: "entra", method: "PATCH", path: () => `/entra/apps/${ctx.vars.app2}`, body: {} },
    { group: "entra", method: "PATCH", path: () => `/entra/apps/${ctx.vars.app2}`, body: { enabled: false, assignmentRequired: true } },
    { group: "entra", method: "POST", path: () => `/entra/apps/${ctx.vars.app2}/assignments`, body: {} },
    { group: "entra", method: "POST", path: () => `/entra/apps/${ctx.vars.app2}/assignments`, body: () => ({ employeeId: ctx.vars.mfaEmp }), capture: (c, j) => (c.vars.newAppAssign = j?.assignment?.id) },
    { group: "entra", method: "POST", path: () => `/entra/apps/${ctx.vars.app2}/assignments`, body: () => ({ employeeId: ctx.vars.mfaEmp }) },
    { group: "entra", method: "POST", path: "/entra/what-if", body: {} },
    { group: "entra", method: "POST", path: "/entra/what-if", body: () => ({ employeeId: ctx.vars.mfaEmp, appId: ctx.vars.app2 }) },
    { group: "entra", method: "POST", path: "/entra/what-if", body: () => ({ employeeId: ctx.vars.noMfaEmp, appId: ctx.vars.app }) },
    { group: "entra", method: "DELETE", path: () => `/entra/app-assignments/${ctx.vars.newAppAssign}` },
    { group: "entra", method: "PATCH", path: () => `/entra/apps/${ctx.vars.app2}`, body: { enabled: true } },
    { group: "entra", method: "GET", path: "/entra/apps" },
    { group: "entra", method: "GET", path: "/file-shares", capture: (c, j) => (c.vars.share = j?.shares?.find((s) => s.name === "Finance")?.id) },
    { group: "entra", method: "GET", path: () => `/file-shares/${ctx.vars.share}/effective-access` },
    { group: "entra", method: "GET", path: () => `/file-shares/${ctx.vars.share}/effective-access?employeeId=${ctx.vars.mfaEmp}` },
    { group: "entra", method: "GET", path: () => `/file-shares/${ctx.vars.share}/effective-access?employeeId=${ctx.vars.noMfaEmp}` },
    // ── devices ──
    { group: "devices", method: "GET", path: "/devices", capture: (c, j) => {
      const l = j?.devices ?? [];
      c.vars.laptop = l.find((d) => d.deviceType === "WINDOWS_LAPTOP" && d.onlineStatus === "ONLINE")?.id;
      c.vars.laptopHost = l.find((d) => d.id === c.vars.laptop)?.hostname;
    } },
    { group: "devices", method: "GET", path: "/devices?q=dt00" },
    { group: "devices", method: "GET", path: "/devices?complianceStatus=NONCOMPLIANT&includeRetired=true" },
    { group: "devices", method: "GET", path: () => `/devices/${ctx.vars.laptop}` },
    { group: "devices", method: "GET", path: "/devices/does-not-exist" },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.laptop}/actions`, body: {} },
    { group: "devices", method: "POST", path: "/devices", body: {} },
    { group: "devices", method: "POST", path: "/devices", body: { hostname: `${P}-PARITY01`, deviceType: "WINDOWS_LAPTOP" }, capture: (c, j) => (c.vars.dev = j?.device?.id) },
    { group: "devices", method: "POST", path: "/devices", body: { hostname: `${P}-PARITY01`, deviceType: "WINDOWS_LAPTOP" } },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.dev}/actions`, body: { action: "rename", hostname: `${P}-PARITY02` } },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.dev}/actions`, body: () => ({ action: "rename", hostname: ctx.vars.laptopHost }) },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.dev}/network`, body: { dnsServers: "8.8.8.8" } },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.dev}/network`, body: { ipMode: "static", ipAddress: "192.168.1.5" } },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.dev}/network`, body: { ipMode: "static", ipAddress: "10.20.300.1" } },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.dev}/network`, body: { ipMode: "static", ipAddress: "10.20.9.9" } },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.dev}/network`, body: { ipMode: "dhcp" } },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.dev}/network`, body: {} },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.dev}/network`, body: { ethernetEnabled: false, wifiEnabled: false } },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.dev}/network`, body: { ethernetEnabled: true } },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.dev}/services/Spooler`, body: { status: "Stopped" } },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.dev}/services/Spooler`, body: { startType: "Disabled" } },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.dev}/services/Spooler`, body: { status: "Running" } },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.dev}/services/Spooler`, body: { status: "Bogus" } },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.dev}/services/Spooler`, body: { startType: "Automatic", status: "Running" } },
    { group: "devices", method: "GET", path: () => `/devices/${ctx.vars.dev}/updates` },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.dev}/updates`, body: { action: "bogus" } },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.dev}/updates`, body: { action: "install" } },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.dev}/updates`, body: { action: "check" } },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.dev}/updates`, body: { action: "install" } },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.dev}/updates`, body: { action: "pause", days: 3 } },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.dev}/updates`, body: { action: "pause", days: 7 } },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.dev}/updates`, body: { action: "check" } },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.dev}/updates`, body: { action: "resume" } },
    { group: "devices", method: "GET", path: () => `/devices/${ctx.vars.dev}/drivers`, capture: (c, j) => {
      const l = j?.drivers ?? [];
      c.vars.drvPrev = l.find((d) => d.id && d.previousVersion)?.id;
      c.vars.drvUpd = l.find((d) => d.id && d.canUpdate)?.id;
      c.vars.drvPlain = l.find((d) => d.id && d.deviceClass === "Camera")?.id ?? l.find((d) => d.id && d.deviceClass === "HID")?.id;
      c.vars.drvNet = l.find((d) => d.id && d.deviceClass === "Net")?.id;
    } },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.dev}/drivers`, body: { action: "rollback" } },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.dev}/drivers`, body: { action: "rollback", driverId: "nope" } },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.dev}/drivers`, body: () => ({ action: "rollback", driverId: ctx.vars.drvPrev }) },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.dev}/drivers`, body: () => ({ action: "update", driverId: ctx.vars.drvUpd }) },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.dev}/drivers`, body: () => ({ action: "disable", driverId: ctx.vars.drvPlain }) },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.dev}/drivers`, body: () => ({ action: "restart-device", driverId: ctx.vars.drvPlain }) },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.dev}/drivers`, body: () => ({ action: "enable", driverId: ctx.vars.drvPlain }) },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.dev}/drivers`, body: () => ({ action: "uninstall", driverId: ctx.vars.drvNet }) },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.dev}/drivers`, body: () => ({ action: "disable", driverId: ctx.vars.drvNet }) },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.dev}/drivers`, body: () => ({ action: "enable", driverId: ctx.vars.drvNet }) },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.dev}/drivers`, body: () => ({ action: "uninstall", driverId: ctx.vars.drvPlain, removeDriver: true }) },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.dev}/drivers`, body: { action: "scan" } },
    { group: "devices", method: "GET", path: () => `/devices/${ctx.vars.dev}/drivers?packagesFor=${ctx.vars.drvUpd}`, capture: (c, j) => {
      const l = j?.packages ?? [];
      c.vars.pkgBad = l.find((p) => !p.compatible)?.id;
      c.vars.pkgKnown = l.find((p) => p.compatible && p.known)?.id;
    } },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.dev}/drivers`, body: () => ({ action: "install", driverId: ctx.vars.drvUpd, packageId: ctx.vars.pkgBad ?? "x|y" }) },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.dev}/drivers`, body: () => ({ action: "install", driverId: ctx.vars.drvUpd, packageId: ctx.vars.pkgKnown ?? "x|y" }) },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.dev}/drivers`, body: { action: "bogus", driverId: "x" } },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.dev}/actions`, body: { action: "restart" } },
    { group: "devices", method: "GET", path: () => `/devices/${ctx.vars.dev}/registry` },
    { group: "devices", method: "GET", path: () => `/devices/${ctx.vars.dev}/registry?path=${encodeURIComponent("hkey_local_machine/system/currentcontrolset/services/")}` },
    { group: "devices", method: "GET", path: () => `/devices/${ctx.vars.dev}/registry?path=HKCU%5CSoftware` },
    { group: "devices", method: "GET", path: () => `/devices/${ctx.vars.dev}/registry?path=HKLM%5CNOPE` },
    { group: "devices", method: "PUT", path: () => `/devices/${ctx.vars.dev}/registry`, body: { path: "HKLM\\SYSTEM\\CurrentControlSet\\Services\\USBSTOR", name: "Start", type: "REG_DWORD", data: "4" } },
    { group: "devices", method: "PUT", path: () => `/devices/${ctx.vars.dev}/registry`, body: { path: "HKLM:\\SOFTWARE\\Contoso\\App", name: "Level", type: "REG_DWORD", data: "0x10" } },
    { group: "devices", method: "PUT", path: () => `/devices/${ctx.vars.dev}/registry`, body: { path: "HKLM\\SOFTWARE\\Contoso\\App", name: "Mode", type: "REG_SZ", data: "Kiosk" } },
    { group: "devices", method: "PUT", path: () => `/devices/${ctx.vars.dev}/registry`, body: { path: "HKLM\\SOFTWARE\\Contoso\\App", name: "Bad", type: "REG_DWORD", data: "-1" } },
    { group: "devices", method: "PUT", path: () => `/devices/${ctx.vars.dev}/registry`, body: { path: "HKLM\\SOFTWARE\\Contoso\\App", name: "Bad", type: "REG_BINARY", data: "1" } },
    { group: "devices", method: "PUT", path: () => `/devices/${ctx.vars.dev}/registry`, body: { path: "HKLM\\SYSTEM\\Nope", name: "X", type: "REG_SZ", data: "1" } },
    { group: "devices", method: "PUT", path: () => `/devices/${ctx.vars.dev}/registry`, body: { path: "HKLM\\SYSTEM\\CurrentControlSet\\Control\\ComputerName\\ComputerName", name: "ComputerName", type: "REG_SZ", data: "X" } },
    { group: "devices", method: "PUT", path: () => `/devices/${ctx.vars.dev}/registry`, body: { path: "HKLM\\SYSTEM\\CurrentControlSet\\Services\\Spooler", name: "start", type: "REG_DWORD", data: "1" } },
    { group: "devices", method: "PUT", path: () => `/devices/${ctx.vars.dev}/registry`, body: { path: "HKLM\\SYSTEM\\CurrentControlSet\\Services\\Spooler", name: "Start", type: "REG_DWORD", data: "3" } },
    { group: "devices", method: "PUT", path: () => `/devices/${ctx.vars.dev}/registry`, body: { path: "HKLM\\SYSTEM\\CurrentControlSet\\Services\\Tcpip\\Parameters", name: "NameServer", type: "REG_SZ", data: "10.10.1.10 10.10.1.11" } },
    { group: "devices", method: "PUT", path: () => `/devices/${ctx.vars.dev}/registry`, body: { path: "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server", name: "fDenyTSConnections", type: "REG_DWORD", data: "1" } },
    { group: "devices", method: "GET", path: () => `/devices/${ctx.vars.dev}/registry?path=HKLM%5CSOFTWARE` },
    { group: "devices", method: "DELETE", path: () => `/devices/${ctx.vars.dev}/registry`, body: { path: "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System", name: "EnableLUA" } },
    { group: "devices", method: "DELETE", path: () => `/devices/${ctx.vars.dev}/registry`, body: { path: "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System", name: "EnableLUA" } },
    { group: "devices", method: "DELETE", path: () => `/devices/${ctx.vars.dev}/registry`, body: { path: "HKLM\\SOFTWARE\\Contoso\\App", name: "Level" } },
    { group: "devices", method: "DELETE", path: () => `/devices/${ctx.vars.dev}/registry`, body: { path: "HKLM\\SOFTWARE\\Contoso\\App", name: "Mode" } },
    { group: "devices", method: "DELETE", path: () => `/devices/${ctx.vars.dev}/registry`, body: { path: "HKLM\\SYSTEM\\CurrentControlSet\\Services\\Tcpip\\Parameters", name: "NameServer" } },
    { group: "devices", method: "GET", path: () => `/devices/${ctx.vars.dev}/drivers` },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.dev}/actions`, body: { action: "enable-bitlocker" } },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.dev}/actions`, body: { action: "remove-domain" } },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.dev}/actions`, body: { action: "join-domain" } },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.dev}/actions`, body: { action: "enable-remote-desktop" } },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.dev}/actions`, body: { action: "set-primary-user", employeeId: null } },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.dev}/actions`, body: { action: "wipe" }, ignore: (j) => (j?.device ? { ...j, device: { ...j.device, bitlockerRecoveryKey: "<random>" } } : j) },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.dev}/actions`, body: { action: "reset-passcode" }, ignore: (j) => (j?.newPasscode ? { newPasscode: "<random>" } : j) },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.dev}/actions`, body: { action: "retire" }, ignore: (j) => (j?.device ? { ...j, device: { ...j.device, bitlockerRecoveryKey: "<random>" } } : j) },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.dev}/actions`, body: { action: "enroll" }, ignore: (j) => (j?.device ? { ...j, device: { ...j.device, bitlockerRecoveryKey: "<random>" } } : j) },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.dev}/software`, body: { appName: "Not A Real App" } },
    { group: "devices", method: "GET", path: () => `/devices/${ctx.vars.dev}`, // Over 50 events: same-millisecond ties on the legacy side decide which fall inside the take-50 window, so compare the count.
      ignore: (j) => (j?.device ? { ...j, device: { ...j.device, bitlockerRecoveryKey: "<random>", eventLogs: j.device.eventLogs?.length } } : j) },
    { group: "devices", method: "DELETE", path: () => `/devices/${ctx.vars.dev}` },
    { group: "devices", method: "GET", path: () => `/devices/${ctx.vars.laptop}/drivers` },
    { group: "devices", method: "GET", path: () => `/devices/${ctx.vars.laptop}/updates` },
    // ── workstation / settings ──
    { group: "devices", method: "GET", path: () => `/devices/${ctx.vars.laptop}/settings`, capture: (c, j) => {
      const st = j?.settings;
      c.vars.periph = st?.peripherals?.[0]?.id;
      c.vars.btPeriph = st?.peripherals?.find((p) => p.connection === "Bluetooth")?.id;
      c.vars.pairable = st?.bluetooth?.pairable?.[0]?.name;
      c.vars.printerConn = st?.printers?.find((p) => p.isDefault)?.id;
      c.vars.otherPrinter = st?.otherPrinters?.[0]?.id;
    } },
    { group: "devices", method: "GET", path: () => `/devices/${ctx.vars.laptop}/settings` },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.laptop}/settings`, body: { action: "display", resolution: "800 x 600" } },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.laptop}/settings`, body: { action: "display", scale: "125" } },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.laptop}/settings`, body: { action: "display", resolution: "2560 x 1440", scale: 150, nightLight: true } },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.laptop}/settings`, body: { action: "bluetooth", enabled: false } },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.laptop}/settings`, body: () => ({ action: "peripheral-connection", peripheralId: ctx.vars.btPeriph ?? "none", connected: true }) },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.laptop}/settings`, body: () => ({ action: "peripheral-pair", name: ctx.vars.pairable ?? "Nope" }) },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.laptop}/settings`, body: { action: "bluetooth", enabled: true } },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.laptop}/settings`, body: () => ({ action: "peripheral-pair", name: ctx.vars.pairable ?? "Nope" }) },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.laptop}/settings`, body: { action: "peripheral-pair", name: "Toaster" } },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.laptop}/settings`, body: () => ({ action: "peripheral-connection", peripheralId: ctx.vars.periph, connected: false }) },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.laptop}/settings`, body: () => ({ action: "peripheral-remove", peripheralId: ctx.vars.periph }) },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.laptop}/settings`, body: () => ({ action: "peripheral-remove", peripheralId: ctx.vars.periph }) },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.laptop}/settings`, body: () => ({ action: "printer-add", printerId: ctx.vars.otherPrinter }) },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.laptop}/settings`, body: { action: "printer-add", printerId: "nope" } },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.laptop}/settings`, body: () => ({ action: "printer-default", printerId: ctx.vars.otherPrinter }) },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.laptop}/settings`, body: () => ({ action: "printer-remove", printerId: ctx.vars.otherPrinter }) },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.laptop}/settings`, body: () => ({ action: "printer-remove", printerId: ctx.vars.otherPrinter }) },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.laptop}/settings`, body: { action: "remote-desktop", enabled: false } },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.laptop}/settings`, body: { action: "remote-desktop", enabled: true } },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.laptop}/settings`, body: { action: "teleport" } },
    { group: "devices", method: "GET", path: () => `/devices/${ctx.vars.laptop}/processes`, capture: (c, j) => {
      const l = j?.processes ?? [];
      c.vars.pidExplorer = l.find((p) => p.name === "explorer.exe")?.pid;
      c.vars.pidSpooler = l.find((p) => p.service === "Spooler")?.pid;
    } },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.laptop}/processes`, body: {} },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.laptop}/processes`, body: { pid: 4 } },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.laptop}/processes`, body: { pid: 99999 } },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.laptop}/processes`, body: () => ({ pid: ctx.vars.pidExplorer }) },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.laptop}/processes`, body: () => ({ pid: ctx.vars.pidSpooler }) },
    { group: "devices", method: "GET", path: () => `/devices/${ctx.vars.laptop}/processes` },
    { group: "devices", method: "GET", path: () => `/devices/${ctx.vars.laptop}/volumes` },
    { group: "devices", method: "GET", path: () => `/devices/${ctx.vars.laptop}/explorer` },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.laptop}/actions`, body: { action: "restart" } },
    { group: "devices", method: "GET", path: () => `/devices/${ctx.vars.laptop}/explorer` },
    // ── device tools ──
    { group: "devices", method: "GET", path: () => `/devices/${ctx.vars.laptop}`, capture: (c, j) => {
      c.vars.fwRule = j?.device?.firewallRules?.[0]?.id;
      c.vars.localUser = j?.device?.localUsers?.[0]?.username;
    }, ignore: unordered("device.eventLogs") },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.laptop}/firewall-rules/${ctx.vars.fwRule}`, body: {} },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.laptop}/firewall-rules/nope`, body: { enabled: false } },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.laptop}/firewall-rules/${ctx.vars.fwRule}`, body: { enabled: false } },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.laptop}/firewall-rules/${ctx.vars.fwRule}`, body: { enabled: true } },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.laptop}/local-users`, body: { username: "x" } },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.laptop}/local-users`, body: { username: "nobody", enabled: false } },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.laptop}/local-users`, body: () => ({ username: ctx.vars.localUser, enabled: false, isLocalAdmin: true }) },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.laptop}/local-users`, body: () => ({ username: ctx.vars.localUser, enabled: true, isLocalAdmin: false }) },
    { group: "devices", method: "GET", path: () => `/devices/${ctx.vars.laptop}/system-tools` },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.laptop}/system-tools`, body: { op: "bogus" } },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.laptop}/system-tools`, body: { op: "teams-clear-cache" } },
    { group: "devices", method: "GET", path: () => `/devices/${ctx.vars.laptop}/remote-session` },
    { group: "devices", method: "GET", path: () => `/devices/${ctx.vars.laptop}/remote-session?mode=oob` },
    { group: "devices", method: "GET", path: "/devices/nope/remote-session" },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.laptop}/remote-session`, body: { action: "connect" } },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.laptop}/remote-session`, body: { action: "disconnect", mode: "oob" } },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.laptop}/remote-session`, body: { action: "dance" } },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.laptop}/network`, body: { ethernetEnabled: false, wifiEnabled: false } },
    { group: "devices", method: "GET", path: () => `/devices/${ctx.vars.laptop}/remote-session` },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.laptop}/remote-session`, body: { action: "connect", mode: "oob" } },
    { group: "devices", method: "GET", path: () => `/devices/${ctx.vars.laptop}/apps?launch=outlook` },
    { group: "devices", method: "PATCH", path: () => `/devices/${ctx.vars.laptop}/network`, body: { ethernetEnabled: true, wifiEnabled: true } },
    { group: "devices", method: "GET", path: () => `/devices/${ctx.vars.laptop}/apps`, capture: (c, j) => (c.vars.appKey = j?.apps?.find((a) => a.kind === "software" && a.product !== "Windows")?.id?.slice(4)) },
    { group: "devices", method: "GET", path: () => `/devices/${ctx.vars.laptop}/apps?launch=${ctx.vars.appKey}` },
    { group: "devices", method: "GET", path: () => `/devices/${ctx.vars.laptop}/apps?launch=onedrive` },
    { group: "devices", method: "GET", path: () => `/devices/${ctx.vars.laptop}/apps?launch=not-installed` },
    // ── hardware / onsite ──
    { group: "devices", method: "GET", path: () => `/devices/${ctx.vars.laptop}/hardware` },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.laptop}/hardware`, body: {} },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.laptop}/onsite`, body: { action: "kick" } },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.laptop}/onsite`, body: { action: "reconnect-cable" } },
    // ── device File Explorer ──
    { group: "devices", method: "GET", path: "/devices/nope/files" },
    { group: "devices", method: "GET", path: () => `/devices/${ctx.vars.laptop}/files`, capture: (c, j) => {
      const ok = j?.drives?.find((d) => d.status === "OK");
      c.vars.drive = ok?.letter;
      c.vars.share = ok?.uncPath;
    } },
    { group: "devices", method: "GET", path: () => `/devices/${ctx.vars.laptop}/files?path=${encodeURIComponent(`${ctx.vars.drive}\\`)}`, capture: (c, j) => (c.vars.fileName = j?.listing?.entries?.find((e) => !e.isFolder)?.name) },
    { group: "devices", method: "GET", path: () => `/devices/${ctx.vars.laptop}/files?path=${encodeURIComponent(ctx.vars.share ?? "")}` },
    { group: "devices", method: "GET", path: () => `/devices/${ctx.vars.laptop}/files?path=${encodeURIComponent("\\\\NOSUCH-SRV\\x")}` },
    { group: "devices", method: "GET", path: () => `/devices/${ctx.vars.laptop}/files?file=${encodeURIComponent(`${ctx.vars.drive}\\${ctx.vars.fileName}`)}` },
    { group: "devices", method: "GET", path: () => `/devices/${ctx.vars.laptop}/files?file=${encodeURIComponent(`${ctx.vars.drive}\\missing.txt`)}` },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.laptop}/files`, body: { op: "dance" } },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.laptop}/files`, body: () => ({ op: "create", folder: `${ctx.vars.drive}\\`, name: "parity.txt", isFolder: false, content: "hello" }) },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.laptop}/files`, body: () => ({ op: "create", folder: `${ctx.vars.drive}\\`, name: "parity.txt", isFolder: false }) },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.laptop}/files`, body: () => ({ op: "create", folder: `${ctx.vars.drive}\\`, name: "bad|name", isFolder: true }) },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.laptop}/files`, body: () => ({ op: "create", folder: `${ctx.vars.drive}\\`, name: "ParityDir", isFolder: true }) },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.laptop}/files`, body: () => ({ op: "write", path: `${ctx.vars.drive}\\parity.txt`, content: "hello again" }) },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.laptop}/files`, body: () => ({ op: "rename", path: `${ctx.vars.drive}\\parity.txt`, name: "parity2.txt" }) },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.laptop}/files`, body: () => ({ op: "copy", path: `${ctx.vars.drive}\\parity2.txt`, destination: `${ctx.vars.drive}\\ParityDir` }) },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.laptop}/files`, body: () => ({ op: "move", path: `${ctx.vars.drive}\\parity2.txt`, destination: `${ctx.vars.drive}\\ParityDir` }) },
    { group: "devices", method: "GET", path: () => `/devices/${ctx.vars.laptop}/files?path=${encodeURIComponent(`${ctx.vars.drive}\\ParityDir`)}` },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.laptop}/files`, body: () => ({ op: "delete", path: `${ctx.vars.drive}\\ParityDir` }) },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.laptop}/files`, body: { op: "map", letter: "Q", uncPath: "\\\\NOSUCH-SRV\\x" } },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.laptop}/files`, body: () => ({ op: "map", letter: "Q", uncPath: ctx.vars.share, persistent: false }) },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.laptop}/files`, body: () => ({ op: "map", letter: "R", uncPath: ctx.vars.share, username: "nobody.here" }) },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.laptop}/files`, body: { op: "reconnect", letter: "Q" } },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.laptop}/files`, body: { op: "unmap", letter: "Q" } },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.laptop}/files`, body: { op: "unmap", letter: "Q" } },
    { group: "devices", method: "POST", path: () => `/devices/${ctx.vars.laptop}/files`, body: { op: "gpupdate" } },
    // ── tickets ──
    { group: "tickets", method: "GET", path: "/tickets", capture: (c, j) => {
      const t = j?.tickets ?? [];
      c.vars.openTicket = t[0]?.id;
      c.vars.tech = t.find((x) => x.assignedTechnician)?.assignedTechnician?.id;
      c.vars.requester = t[0]?.requestingEmployee?.id;
    } },
    { group: "tickets", method: "GET", path: "/tickets?status=ALL" },
    { group: "tickets", method: "GET", path: "/tickets?status=CLOSED&session=all" },
    { group: "tickets", method: "GET", path: "/tickets?status=ARCHIVED" },
    { group: "tickets", method: "GET", path: "/tickets?q=PRINT" },
    { group: "tickets", method: "GET", path: "/tickets?priority=P1&status=ALL" },
    { group: "tickets", method: "GET", path: "/tickets?assignedTechnicianId=unassigned" },
    { group: "tickets", method: "GET", path: () => `/tickets/${ctx.vars.openTicket}` },
    { group: "tickets", method: "GET", path: "/tickets/nope" },
    { group: "tickets", method: "POST", path: "/tickets", body: { type: "INC" } },
    { group: "tickets", method: "POST", path: "/tickets", body: () => ({ type: "INC", shortDescription: "s", description: "d", category: "Hardware", priority: "P3", impact: "Low", urgency: "Low", requestingEmployeeId: ctx.vars.requester, resolutionCheck: "made_up:1" }) },
    { group: "tickets", method: "POST", path: "/tickets", body: () => ({ type: "REQ", shortDescription: "Parity manual request", description: "Needs a monitor arm", category: "Hardware", priority: "P4", impact: "Low", urgency: "Low", requestingEmployeeId: ctx.vars.requester, slaHours: 48 }), capture: (c, j) => (c.vars.manual = j?.ticket?.id) },
    { group: "tickets", method: "PATCH", path: () => `/tickets/${ctx.vars.manual}`, body: {} },
    { group: "tickets", method: "PATCH", path: () => `/tickets/${ctx.vars.manual}`, body: { assignedTechnicianId: "nope" } },
    { group: "tickets", method: "PATCH", path: () => `/tickets/${ctx.vars.manual}`, body: () => ({ assignedTechnicianId: ctx.vars.tech }) },
    { group: "tickets", method: "PATCH", path: () => `/tickets/${ctx.vars.manual}`, body: { assignedTechnicianId: null } },
    { group: "tickets", method: "PATCH", path: () => `/tickets/${ctx.vars.manual}`, body: { status: "PENDING_APPROVAL" } },
    { group: "tickets", method: "PATCH", path: () => `/tickets/${ctx.vars.manual}`, body: { status: "RESOLVED" } },
    { group: "tickets", method: "PATCH", path: () => `/tickets/${ctx.vars.manual}`, body: { status: "RESOLVED", resolutionNotes: "too short" } },
    { group: "tickets", method: "PATCH", path: () => `/tickets/${ctx.vars.manual}`, body: { status: "RESOLVED", resolution: { cause: "x", action: "Fitted the monitor arm", verification: "User confirmed" } } },
    { group: "tickets", method: "PATCH", path: () => `/tickets/${ctx.vars.manual}`, body: { status: "RESOLVED", resolution: { causeUnknown: true, action: "Fitted the monitor arm", verification: "User confirmed" } } },
    { group: "tickets", method: "PATCH", path: () => `/tickets/${ctx.vars.manual}`, body: { status: "REOPENED" } },
    { group: "tickets", method: "PATCH", path: () => `/tickets/${ctx.vars.manual}`, body: { status: "CLOSED", resolutionNotes: "Closed after confirming the arm was fitted and works." } },
    { group: "tickets", method: "GET", path: () => `/tickets/${ctx.vars.manual}` },
    // A fault fixed in another console: the sweep resolves it (same notes, same attribution).
    { group: "tickets", method: "PATCH", path: () => `/devices/${ctx.vars.laptop}/settings`, body: { action: "bluetooth", enabled: false } },
    { group: "tickets", method: "POST", path: "/tickets", body: () => ({ type: "INC", shortDescription: "Bluetooth headset won't connect", description: "Bluetooth is off", category: "Hardware", priority: "P3", impact: "Low", urgency: "Medium", requestingEmployeeId: ctx.vars.requester, affectedDeviceId: ctx.vars.laptop, resolutionCheck: `bluetooth_on:${ctx.vars.laptop}` }), capture: (c, j) => (c.vars.bt = j?.ticket?.id) },
    { group: "tickets", method: "GET", path: () => `/tickets/${ctx.vars.bt}` },
    { group: "tickets", method: "PATCH", path: () => `/tickets/${ctx.vars.bt}`, body: { status: "RESOLVED" }, ignore: maskClock },
    { group: "tickets", method: "PATCH", path: () => `/tickets/${ctx.vars.bt}`, body: { status: "IN_PROGRESS" }, ignore: maskClock },
    { group: "tickets", method: "PATCH", path: () => `/devices/${ctx.vars.laptop}/settings`, body: { action: "bluetooth", enabled: true } },
    { group: "tickets", method: "GET", path: () => `/tickets/${ctx.vars.bt}`, ignore: maskClock },
    { group: "tickets", method: "PATCH", path: () => `/devices/${ctx.vars.laptop}/settings`, body: { action: "bluetooth", enabled: false } },
    { group: "tickets", method: "GET", path: () => `/tickets/${ctx.vars.bt}`, ignore: maskClock },
    { group: "tickets", method: "PATCH", path: () => `/devices/${ctx.vars.laptop}/settings`, body: { action: "bluetooth", enabled: true } },
    { group: "tickets", method: "PATCH", path: () => `/tickets/${ctx.vars.bt}`, body: { status: "CLOSED" }, ignore: maskClock },
    { group: "tickets", method: "GET", path: () => `/tickets/${ctx.vars.bt}`, ignore: maskClock },
    { group: "tickets", method: "GET", path: "/tickets?status=ALL", ignore: maskClock },
    // ── ticket notes, KB links, draft articles, events ──
    { group: "tickets", method: "GET", path: "/articles", capture: (c, j) => (c.vars.article = (j?.articles ?? [])[0]?.id) },
    { group: "tickets", method: "POST", path: () => `/tickets/${ctx.vars.manual}/comments`, body: {} },
    { group: "tickets", method: "POST", path: () => `/tickets/${ctx.vars.manual}/comments`, body: { body: "Checked the desk; arm is fitted.", visibility: "INTERNAL" } },
    { group: "tickets", method: "POST", path: () => `/tickets/${ctx.vars.openTicket}/kb-links`, body: {} },
    { group: "tickets", method: "POST", path: () => `/tickets/${ctx.vars.openTicket}/kb-links`, body: () => ({ articleId: ctx.vars.article }) },
    { group: "tickets", method: "POST", path: () => `/tickets/${ctx.vars.openTicket}/kb-links`, body: () => ({ articleId: ctx.vars.article }) },
    { group: "tickets", method: "GET", path: () => `/tickets/${ctx.vars.openTicket}` },
    { group: "tickets", method: "DELETE", path: () => `/tickets/${ctx.vars.openTicket}/kb-links`, body: () => ({ articleId: ctx.vars.article }) },
    { group: "tickets", method: "POST", path: () => `/tickets/${ctx.vars.openTicket}/convert-to-article` },
    { group: "tickets", method: "POST", path: () => `/tickets/${ctx.vars.manual}/convert-to-article` },
    { group: "tickets", method: "GET", path: () => `/tickets/${ctx.vars.manual}` },
    { group: "tickets", method: "GET", path: "/tickets/events?since=garbage" },
    { group: "tickets", method: "GET", path: "/tickets/events?since=2000-01-01T00:00:00.000Z" },
    // ── ticket hints (reveal tracking; hints built from the ticket's guide or check) ──
    // ── training: scenarios, attempts, rubric scoring ──
    { group: "training", method: "GET", path: "/training/scenarios", capture: (c, j) => {
      const l = j?.scenarios ?? [];
      c.vars.training = l.map((s) => s.id);
      c.vars.trainingTicket = l[1]?.relatedTicketId ?? "none";
    } },
    { group: "training", method: "POST", path: () => `/training/scenarios/${ctx.vars.training?.[0] ?? "none"}/start`, capture: (c, j) => (c.vars.attempt1 = j?.attempt?.id ?? "none") },
    { group: "training", method: "POST", path: () => `/training/attempts/${ctx.vars.attempt1}/complete` },
    { group: "training", method: "POST", path: () => `/training/attempts/${ctx.vars.attempt1}/complete` },
    { group: "training", method: "POST", path: "/training/attempts/does-not-exist/complete", ignore: (j) => ({ error: typeof j?.error }) }, // legacy leaks Prisma internals
    { group: "training", method: "POST", path: () => `/tickets/${ctx.vars.trainingTicket}/comments`, body: { body: "Checked the DNS settings on the laptop.", visibility: "INTERNAL" } },
    { group: "training", method: "POST", path: () => `/training/scenarios/${ctx.vars.training?.[1] ?? "none"}/start`, capture: (c, j) => (c.vars.attempt2 = j?.attempt?.id ?? "none") },
    { group: "training", method: "POST", path: () => `/training/attempts/${ctx.vars.attempt2}/complete` },
    { group: "training", method: "POST", path: () => `/training/scenarios/${ctx.vars.training?.[2] ?? "none"}/start` },
    { group: "training", method: "GET", path: "/training/scenarios" },
    { group: "hints", method: "GET", path: "/tickets/does-not-exist/hints" },
    { group: "hints", method: "GET", path: () => `/tickets/${ctx.vars.openTicket}/hints` },
    { group: "hints", method: "POST", path: () => `/tickets/${ctx.vars.openTicket}/hints`, body: { level: 2 } },
    { group: "hints", method: "POST", path: () => `/tickets/${ctx.vars.openTicket}/hints`, body: { level: "x" } },
    ...[1, 2, 3, 3].map((level) => ({ group: "hints", method: "POST", path: () => `/tickets/${ctx.vars.openTicket}/hints`, body: { level } })),
    ...[1, 2, 3].map((level) => ({ group: "hints", method: "POST", path: () => `/tickets/${ctx.vars.manual}/hints`, body: { level } })),
    ...[1, 2, 3].map((level) => ({ group: "hints", method: "POST", path: () => `/tickets/${ctx.vars.bt}/hints`, body: { level } })),
    {
      group: "hints",
      method: "GET",
      path: "/tickets?status=ALL",
      ignore: () => null,
      capture: (c, j) => (c.vars.hintTickets = (j?.tickets ?? []).filter((t) => !t.archived).map((t) => t.id).slice(0, 40)),
    },
    ...Array.from({ length: 40 }, (_, i) => ({ group: "hints", method: "POST", path: () => `/tickets/${ctx.vars.hintTickets?.[i] ?? "none"}/hints`, body: { level: 1 } })),
    ...Array.from({ length: 40 }, (_, i) => ({ group: "hints", method: "POST", path: () => `/tickets/${ctx.vars.hintTickets?.[i] ?? "none"}/hints`, body: { level: 2 } })),
    ...Array.from({ length: 40 }, (_, i) => ({ group: "hints", method: "POST", path: () => `/tickets/${ctx.vars.hintTickets?.[i] ?? "none"}/hints`, body: { level: 3 } })),
    // ── attachments (multipart; type from the extension, 2 MB cap, downloads never inline) ──
    { group: "attachments", method: "GET", path: () => `/tickets/${ctx.vars.manual}/attachments` },
    { group: "attachments", method: "POST", path: () => `/tickets/${ctx.vars.manual}/attachments`, body: { __form: { other: "x" } } },
    { group: "attachments", method: "POST", path: () => `/tickets/${ctx.vars.manual}/attachments`, body: { __form: { file: { name: "empty.txt", content: "" } } } },
    { group: "attachments", method: "POST", path: () => `/tickets/${ctx.vars.manual}/attachments`, body: { __form: { file: { name: "big.log", size: 2 * 1024 * 1024 + 5000 } } } },
    { group: "attachments", method: "POST", path: () => `/tickets/${ctx.vars.manual}/attachments`, body: { __form: { file: { name: "run.exe", content: "MZ" } } } },
    { group: "attachments", method: "POST", path: () => `/tickets/${ctx.vars.manual}/attachments`, body: { __form: { file: { name: "README", content: "no extension" } } } },
    // Upload to a missing ticket: legacy answers 400 with a raw Prisma error string; Spring answers 400 "No Ticket found" (deliberate).
    {
      group: "attachments",
      method: "POST",
      path: () => `/tickets/${ctx.vars.manual}/attachments`,
      body: { __form: { file: { name: "C:\\Users\\x\\ipconfig <all>?.TXT", content: "Windows IP Configuration\n" } } },
      capture: (c, j) => (c.vars.attachment = j?.attachment?.id),
    },
    { group: "attachments", method: "POST", path: () => `/tickets/${ctx.vars.manual}/attachments`, body: { __form: { file: { name: "screen.png", size: 3000 } } } },
    { group: "attachments", method: "GET", path: () => `/tickets/${ctx.vars.manual}/attachments` },
    { group: "attachments", method: "GET", path: () => `/tickets/${ctx.vars.manual}/attachments/${ctx.vars.attachment}` },
    { group: "attachments", method: "GET", path: () => `/tickets/${ctx.vars.bt}/attachments/${ctx.vars.attachment}` },
    { group: "attachments", method: "DELETE", path: () => `/tickets/${ctx.vars.bt}/attachments/${ctx.vars.attachment}` },
    { group: "attachments", method: "DELETE", path: () => `/tickets/${ctx.vars.manual}/attachments/${ctx.vars.attachment}` },
    { group: "attachments", method: "DELETE", path: () => `/tickets/${ctx.vars.manual}/attachments/${ctx.vars.attachment}` },
    { group: "attachments", method: "GET", path: () => `/tickets/${ctx.vars.manual}/attachments` },
    // ── activity timeline (projected after every mutating request) ──
    // Event details quote wall-clock times ("at 00:35:13 UTC"); each case reaches legacy a few ms before Spring.
    { group: "timeline", method: "GET", path: "/tickets/does-not-exist/activity" },
    { group: "timeline", method: "GET", path: () => `/tickets/${ctx.vars.openTicket}/activity`, ignore: (j) => maskClock(maskEventIds(j)) },
    { group: "timeline", method: "GET", path: () => `/tickets/${ctx.vars.manual}/activity`, ignore: (j) => maskClock(maskEventIds(j)) },
    { group: "timeline", method: "GET", path: () => `/tickets/${ctx.vars.bt}/activity`, ignore: (j) => maskClock(maskEventIds(j)) },
    { group: "timeline", method: "GET", path: () => `/tickets/${ctx.vars.bt}/activity?after=garbage`, ignore: (j) => maskClock(maskEventIds(j)) },
    { group: "timeline", method: "GET", path: () => `/tickets/${ctx.vars.bt}/activity?after=999999999`, ignore: (j) => maskClock(maskEventIds(j)) },
    ...Array.from({ length: 40 }, (_, i) => ({ group: "timeline", method: "GET", path: () => `/tickets/${ctx.vars.hintTickets?.[i] ?? "none"}/activity`, ignore: (j) => maskClock(maskEventIds(j)) })),
    // ── requester conversations (delivery is timed and random: only the scheduling response and the pending row) ──
    { group: "conversations", method: "POST", path: () => `/tickets/${ctx.vars.manual}/comments`, body: { body: "   ", visibility: "CUSTOMER" } },
    { group: "conversations", method: "POST", path: () => `/tickets/${ctx.vars.manual}/comments`, body: { body: "x".repeat(4001), visibility: "CUSTOMER" } },
    { group: "conversations", method: "POST", path: () => `/tickets/${ctx.vars.manual}/comments`, body: { body: "Hi, when did this start?", visibility: "CUSTOMER", awaitReply: true } },
    { group: "conversations", method: "POST", path: () => `/tickets/${ctx.vars.manual}/comments`, body: { body: "And what does the screen say?", visibility: "CUSTOMER" } },
    { group: "conversations", method: "GET", path: () => `/tickets/${ctx.vars.manual}`, ignore: maskDue },
    ...Array.from({ length: 10 }, (_, i) => ({ group: "conversations", method: "POST", path: () => `/tickets/${ctx.vars.hintTickets?.[i] ?? "none"}/comments`, body: { body: "Could you try again and tell me what you see?", visibility: "CUSTOMER", awaitReply: i % 2 === 0 } })),
    ...Array.from({ length: 10 }, (_, i) => ({ group: "conversations", method: "GET", path: () => `/tickets/${ctx.vars.hintTickets?.[i] ?? "none"}`, ignore: (j) => maskDue(maskClock(j)) })),
    // ── simulation sessions and the incoming-ticket generator (no random starts here: see scenario-parity --session) ──
    { group: "simulation", method: "GET", path: "/simulation", ignore: maskMs, capture: (c, j) => (c.vars.simSession = j?.session?.id ?? null) },
    { group: "simulation", method: "GET", path: "/simulation/sessions", capture: (c, j) => (c.vars.anySession = (j?.sessions ?? [])[0]?.id ?? "none") },
    { group: "simulation", method: "GET", path: () => `/simulation/sessions/${ctx.vars.anySession}`, ignore: maskMs },
    { group: "simulation", method: "GET", path: "/simulation/sessions/does-not-exist" },
    { group: "simulation", method: "GET", path: () => `/simulation/sessions/${ctx.vars.anySession}/details`, ignore: maskMs },
    { group: "simulation", method: "GET", path: "/simulation/sessions/does-not-exist/details" },
    { group: "simulation", method: "POST", path: "/simulation/start", body: {} },
    { group: "simulation", method: "POST", path: "/simulation/start", body: { difficulty: "INSANE" } },
    { group: "simulation", method: "POST", path: "/simulation/end", body: {} },
    { group: "simulation", method: "POST", path: "/simulation/end", body: { confirm: "yes" } },
    { group: "simulation", method: "POST", path: "/simulation/restart", body: {} },
    { group: "simulation", method: "POST", path: "/simulation/restart", body: { confirm: true, ticketCount: 2 } },
    { group: "simulation", method: "POST", path: "/simulation/restart", body: { confirm: true, ticketCount: "many" } },
    { group: "simulation", method: "POST", path: "/simulation/pause" },
    { group: "simulation", method: "POST", path: "/simulation/pause" },
    { group: "simulation", method: "POST", path: "/simulation/resume" },
    { group: "simulation", method: "POST", path: "/simulation/resume" },
    // The confirmation dialog with no session: every target counts as connected (mistakes suite: with one).
    { group: "simulation", method: "POST", path: "/risk", body: {} },
    { group: "simulation", method: "POST", path: "/risk", body: { action: "DISABLE_AD_ACCOUNT", targetIds: ["anyone"] } },
    { group: "simulation", method: "POST", path: "/risk", body: { action: "DEVICE_RESTART" } },
    { group: "simulation", method: "GET", path: "/admin/ticket-generator" },
    { group: "simulation", method: "PATCH", path: "/admin/ticket-generator", body: { enabled: false } },
    { group: "simulation", method: "PATCH", path: "/admin/ticket-generator", body: { difficulty: "EASY", settings: { initialTickets: 4, normalIntervalSec: [200, 100], emptyQueueIntervalSec: [60, 120], targetBacklog: [3, 6], maxActionable: 10, tierWeights: { BASIC: 80, INTERMEDIATE: 20, ADVANCED: 0 }, replyDelaySec: [3, 10] } } },
    { group: "simulation", method: "PATCH", path: "/admin/ticket-generator", body: { difficulty: "EASY", settings: { initialTickets: 4, normalIntervalSec: [200, 400], emptyQueueIntervalSec: [60, 120], targetBacklog: [3, 6], maxActionable: 6, tierWeights: { BASIC: 80, INTERMEDIATE: 20, ADVANCED: 0 }, replyDelaySec: [3, 10] } } },
    { group: "simulation", method: "PATCH", path: "/admin/ticket-generator", body: { difficulty: "EASY", settings: { initialTickets: 4, normalIntervalSec: [200, 400], emptyQueueIntervalSec: [60, 120], targetBacklog: [3, 6], maxActionable: 10, tierWeights: { BASIC: 0, INTERMEDIATE: 0, ADVANCED: 0 }, replyDelaySec: [3, 10] } } },
    { group: "simulation", method: "PATCH", path: "/admin/ticket-generator", body: { difficulty: "HARD", settings: { initialTickets: 9, normalIntervalSec: [40, 80], emptyQueueIntervalSec: [5, 15], targetBacklog: [10, 20], maxActionable: 30, tierWeights: { BASIC: 30, INTERMEDIATE: 40, ADVANCED: 30 }, replyDelaySec: [10, 45] } } },
    { group: "simulation", method: "GET", path: "/simulation", ignore: maskMs },
    { group: "simulation", method: "PATCH", path: "/admin/ticket-generator", body: { resetWorkload: true, enabled: true } },
    { group: "simulation", method: "GET", path: "/admin/ticket-generator" },
    // ── printers ──
    { group: "printers", method: "GET", path: "/printers", capture: (c, j) => {
      const list = j?.printers ?? [];
      c.vars.printer = list[0]?.id ?? "none";
      c.vars.tonerPrinter = list.find((p) => p.consumablesStatus === "Low Toner")?.id ?? list[1]?.id ?? "none";
      c.vars.fuserPrinter = list.find((p) => p.consumablesStatus === "Needs Maintenance")?.id ?? list[2]?.id ?? "none";
    } },
    { group: "printers", method: "POST", path: () => `/printers/${ctx.vars.printer}/actions`, body: {} },
    { group: "printers", method: "POST", path: () => `/printers/${ctx.vars.printer}/actions`, body: { action: "explode" } },
    ...["clear-queue", "set-offline", "set-online", "restart-spooler", "reinstall-driver", "replace-toner", "replace-fuser"].map((action) => ({ group: "printers", method: "POST", path: () => `/printers/${ctx.vars.printer}/actions`, body: { action } })),
    { group: "printers", method: "POST", path: () => `/printers/${ctx.vars.tonerPrinter}/actions`, body: { action: "replace-toner" } },
    { group: "printers", method: "POST", path: () => `/printers/${ctx.vars.tonerPrinter}/actions`, body: { action: "replace-toner" } },
    { group: "printers", method: "POST", path: () => `/printers/${ctx.vars.fuserPrinter}/actions`, body: { action: "replace-fuser" } },
    { group: "printers", method: "GET", path: "/printers" },
    // ── hardware work orders and spare parts (a misdiagnosed replacement, a service call, a cancel) ──
    { group: "repairs", method: "GET", path: "/parts", capture: (c, j) => (c.vars.anyPart = (j?.parts ?? []).find((p) => !p.expectedAt)?.id ?? "none") },
    { group: "repairs", method: "POST", path: "/parts", body: () => ({ partId: ctx.vars.anyPart }), ignore: maskWallTime },
    { group: "repairs", method: "POST", path: "/parts", body: () => ({ partId: ctx.vars.anyPart }), ignore: maskWallTime },
    { group: "repairs", method: "GET", path: "/repairs" },
    { group: "repairs", method: "GET", path: "/repairs?scope=all" },
    { group: "repairs", method: "POST", path: "/repairs", body: () => ({ deviceId: ctx.vars.laptop, componentKind: "BATTERY", faultDescription: "   " }) },
    { group: "repairs", method: "POST", path: "/repairs", body: () => ({ deviceId: ctx.vars.laptop, componentKind: "WARP_DRIVE", faultDescription: "Won't engage" }) },
    { group: "repairs", method: "POST", path: "/repairs", body: () => ({ deviceId: ctx.vars.laptop, componentKind: "KEYBOARD", faultDescription: "Keys stick", ticketId: ctx.vars.manual }), capture: (c, j) => (c.vars.wo = j?.workOrder?.id ?? "none") },
    { group: "repairs", method: "POST", path: "/repairs", body: () => ({ deviceId: ctx.vars.laptop, componentKind: "KEYBOARD", faultDescription: "Again" }) },
    { group: "repairs", method: "GET", path: () => `/repairs/${ctx.vars.wo}`, capture: (c, j) => {
      const parts = j?.parts ?? [];
      c.vars.fitPart = parts.find((p) => p.fits && p.available > 0)?.id ?? "none";
      c.vars.badPart = parts.find((p) => !p.fits)?.id ?? "none";
    } },
    { group: "repairs", method: "POST", path: () => `/repairs/${ctx.vars.wo}`, body: { action: "teleport" } },
    { group: "repairs", method: "POST", path: () => `/repairs/${ctx.vars.wo}`, body: { action: "repair" } },
    { group: "repairs", method: "POST", path: () => `/repairs/${ctx.vars.wo}`, body: { action: "diagnostics" } },
    { group: "repairs", method: "POST", path: () => `/repairs/${ctx.vars.wo}`, body: { action: "diagnose", findings: "Battery health looks low" } },
    { group: "repairs", method: "POST", path: () => `/repairs/${ctx.vars.wo}`, body: { action: "diagnose", findings: "Again" } },
    { group: "repairs", method: "POST", path: () => `/repairs/${ctx.vars.wo}`, body: () => ({ action: "reserve", partId: ctx.vars.badPart }) },
    { group: "repairs", method: "POST", path: () => `/repairs/${ctx.vars.wo}`, body: () => ({ action: "reserve", partId: ctx.vars.fitPart }) },
    { group: "repairs", method: "POST", path: () => `/repairs/${ctx.vars.wo}`, body: () => ({ action: "reserve", partId: ctx.vars.fitPart }) },
    { group: "repairs", method: "POST", path: () => `/repairs/${ctx.vars.wo}`, body: { action: "cancel" } },
    { group: "repairs", method: "POST", path: "/repairs", body: () => ({ deviceId: ctx.vars.laptop, componentKind: "KEYBOARD", faultDescription: "Keys stick" }), capture: (c, j) => (c.vars.wo2 = j?.workOrder?.id ?? "none") },
    { group: "repairs", method: "POST", path: () => `/repairs/${ctx.vars.wo2}`, body: { action: "diagnose", findings: "" } },
    { group: "repairs", method: "POST", path: () => `/repairs/${ctx.vars.wo2}`, body: () => ({ action: "reserve", partId: ctx.vars.fitPart }) },
    { group: "repairs", method: "POST", path: () => `/repairs/${ctx.vars.wo2}`, body: { action: "verify" } },
    { group: "repairs", method: "POST", path: () => `/repairs/${ctx.vars.wo2}`, body: { action: "repair" } },
    { group: "repairs", method: "POST", path: () => `/repairs/${ctx.vars.wo2}`, body: { action: "cancel" } },
    { group: "repairs", method: "POST", path: () => `/repairs/${ctx.vars.wo2}`, body: { action: "verify" } },
    { group: "repairs", method: "POST", path: "/repairs", body: () => ({ deviceId: ctx.vars.laptop, componentKind: "FAN", repairType: "SERVICE", faultDescription: "Loud fan" }), capture: (c, j) => (c.vars.wo3 = j?.workOrder?.id ?? "none") },
    { group: "repairs", method: "POST", path: () => `/repairs/${ctx.vars.wo3}`, body: { action: "diagnose", findings: "Dusty" } },
    { group: "repairs", method: "POST", path: () => `/repairs/${ctx.vars.wo3}`, body: { action: "repair" } },
    { group: "repairs", method: "POST", path: () => `/repairs/${ctx.vars.wo3}`, body: { action: "verify" } },
    { group: "repairs", method: "GET", path: () => `/repairs?deviceId=${ctx.vars.laptop}` },
    { group: "repairs", method: "GET", path: () => `/repairs?ticketId=${ctx.vars.manual}` },
    { group: "repairs", method: "GET", path: "/parts" },
    // ── Group Policy and Intune configuration policies ──
    { group: "policies", method: "GET", path: "/gpos", capture: (c, j) => {
      const l = j?.gpos ?? [];
      c.vars.gpo = l.find((g) => g.links?.length)?.id ?? l[0]?.id ?? "none";
      c.vars.gpoOu = l.find((g) => g.id === c.vars.gpo)?.links?.[0]?.ouId ?? "none";
    } },
    { group: "policies", method: "POST", path: "/gpos", body: {} },
    { group: "policies", method: "POST", path: "/gpos", body: { name: "Parity GPO", settings: "{not json" } },
    { group: "policies", method: "POST", path: "/gpos", body: { name: "Parity GPO", description: "made by parity", settings: "{\"screenLockMinutes\":10,\"nested\":{\"a\":[1,2]}}" }, capture: (c, j) => (c.vars.newGpo = j?.gpo?.id ?? "none") },
    { group: "policies", method: "POST", path: "/gpos", body: { name: "Parity GPO 2" } },
    { group: "policies", method: "POST", path: () => `/gpos/${ctx.vars.newGpo}/links`, body: {} },
    { group: "policies", method: "POST", path: () => `/gpos/${ctx.vars.newGpo}/links`, body: () => ({ ouId: ctx.vars.gpoOu }) },
    { group: "policies", method: "POST", path: () => `/gpos/${ctx.vars.newGpo}/links`, body: () => ({ ouId: ctx.vars.gpoOu }) },
    { group: "policies", method: "POST", path: () => `/ous/${ctx.vars.gpoOu}/gpupdate` },
    { group: "policies", method: "GET", path: () => `/gpos/${ctx.vars.newGpo}/drives` },
    { group: "policies", method: "PUT", path: () => `/gpos/${ctx.vars.newGpo}/drives`, body: {} },
    { group: "policies", method: "PUT", path: () => `/gpos/${ctx.vars.newGpo}/drives`, body: { drives: [{ letter: "C", path: "\\\\FS01\\x" }] } },
    { group: "policies", method: "PUT", path: () => `/gpos/${ctx.vars.newGpo}/drives`, body: { drives: [{ path: "\\\\FS01\\x" }] } },
    { group: "policies", method: "PUT", path: () => `/gpos/${ctx.vars.newGpo}/drives`, body: { drives: [{ letter: "q:", path: "\\\\FS01\\x" }, { letter: "Q", path: "\\\\FS01\\y" }] } },
    { group: "policies", method: "PUT", path: () => `/gpos/${ctx.vars.newGpo}/drives`, body: { drives: [{ letter: "Q", path: "FS01\\x" }] } },
    { group: "policies", method: "PUT", path: () => `/gpos/${ctx.vars.newGpo}/drives`, body: { drives: [{ letter: "Q", path: "\\\\FS01\\x", group: "No Such Group" }] } },
    { group: "policies", method: "PUT", path: () => `/gpos/${ctx.vars.newGpo}/drives`, body: { drives: [{ letter: "q", path: " \\\\FS01\\Projects ", group: " " }, { letter: "R:", path: "\\\\FS02\\Records" }] } },
    { group: "policies", method: "PUT", path: () => `/gpos/${ctx.vars.newGpo}/drives`, body: { drives: [{ letter: "R:", path: "\\\\FS02\\Records" }, { letter: "S", path: "\\\\FS02\\Scans" }] } },
    { group: "policies", method: "GET", path: () => `/gpos/${ctx.vars.newGpo}/drives` },
    { group: "policies", method: "GET", path: () => `/gpos/${ctx.vars.gpo}/drives` },
    { group: "policies", method: "POST", path: () => `/ous/${ctx.vars.gpoOu}/gpupdate` },
    { group: "policies", method: "DELETE", path: () => `/gpos/${ctx.vars.newGpo}/links`, body: {} },
    { group: "policies", method: "DELETE", path: () => `/gpos/${ctx.vars.newGpo}/links`, body: () => ({ ouId: ctx.vars.gpoOu }) },
    { group: "policies", method: "GET", path: "/gpos" },
    { group: "policies", method: "GET", path: "/configuration-policies", capture: (c, j) => (c.vars.policy = (j?.policies ?? [])[0]?.id ?? "none") },
    { group: "policies", method: "POST", path: "/configuration-policies", body: { name: "Parity policy" } },
    { group: "policies", method: "POST", path: "/configuration-policies", body: { name: "Parity policy", type: "DEFENDER", settings: "nope" } },
    { group: "policies", method: "POST", path: "/configuration-policies", body: { name: "Parity policy", type: "DEFENDER", description: "parity", settings: "{\"realtime\":true}", assignedGroup: "All-Employees" }, capture: (c, j) => (c.vars.newPolicy = j?.policy?.id ?? "none") },
    { group: "policies", method: "PATCH", path: () => `/configuration-policies/${ctx.vars.newPolicy}`, body: { settings: "{bad" } },
    { group: "policies", method: "PATCH", path: () => `/configuration-policies/${ctx.vars.newPolicy}`, body: { settings: { realtime: false, scanDay: "Friday" } } },
    { group: "policies", method: "PATCH", path: () => `/configuration-policies/${ctx.vars.newPolicy}`, body: { settings: "{\"realtime\":true}" } },
    { group: "policies", method: "PATCH", path: () => `/configuration-policies/${ctx.vars.newPolicy}`, body: {} },
    { group: "policies", method: "GET", path: "/configuration-policies" },
    { group: "policies", method: "DELETE", path: () => `/configuration-policies/${ctx.vars.newPolicy}` },
    { group: "policies", method: "GET", path: "/configuration-policies" },
    // ── assets ──
    { group: "assets", method: "GET", path: "/assets", capture: (c, j) => {
      const l = j?.assets ?? [];
      c.vars.storageAsset = l.find((a) => a.status === "IN_STORAGE" && a.category === "MONITOR")?.id ?? l.find((a) => a.status === "IN_STORAGE")?.id ?? "none";
      c.vars.laptopAsset = l.find((a) => a.deviceId === c.vars.laptop)?.id ?? "none";
    } },
    { group: "assets", method: "GET", path: "/assets?q=probook" },
    { group: "assets", method: "GET", path: "/assets?q=%20%20lt0" },
    { group: "assets", method: "GET", path: () => `/assets?q=${encodeURIComponent(ctx.vars.laptopHost ?? "x")}` },
    { group: "assets", method: "GET", path: "/assets?category=MONITOR" },
    { group: "assets", method: "GET", path: "/assets?status=IN_STORAGE&category=LAPTOP" },
    { group: "assets", method: "GET", path: "/assets?q=zzzz-nothing" },
    { group: "assets", method: "GET", path: () => `/assets/${ctx.vars.laptopAsset}` },
    { group: "assets", method: "GET", path: "/assets/does-not-exist" },
    { group: "assets", method: "GET", path: () => `/assets/${ctx.vars.laptopAsset}/lifecycle` },
    { group: "assets", method: "POST", path: () => `/assets/${ctx.vars.storageAsset}/actions`, body: {} },
    { group: "assets", method: "POST", path: () => `/assets/${ctx.vars.storageAsset}/actions`, body: { action: "check-out" }, ignore: missingRecord },
    { group: "assets", method: "POST", path: () => `/assets/${ctx.vars.storageAsset}/actions`, body: () => ({ action: "check-out", employeeId: ctx.vars.emp }) },
    { group: "assets", method: "POST", path: () => `/assets/${ctx.vars.storageAsset}/actions`, body: () => ({ action: "transfer", employeeId: ctx.vars.emp2, notes: "Desk move" }), ignore: missingRecord },
    { group: "assets", method: "POST", path: () => `/assets/${ctx.vars.storageAsset}/actions`, body: { action: "transfer" }, ignore: missingRecord },
    { group: "assets", method: "POST", path: () => `/assets/${ctx.vars.storageAsset}/actions`, body: { action: "check-in" } },
    { group: "assets", method: "POST", path: () => `/assets/${ctx.vars.storageAsset}/actions`, body: { action: "repair" } },
    { group: "assets", method: "POST", path: () => `/assets/${ctx.vars.storageAsset}/actions`, body: { action: "repair", notes: "Dead pixels" } },
    { group: "assets", method: "POST", path: () => `/assets/${ctx.vars.storageAsset}/actions`, body: { action: "repair-complete" } },
    { group: "assets", method: "POST", path: () => `/assets/${ctx.vars.storageAsset}/actions`, body: { action: "retire", notes: "" } },
    { group: "assets", method: "POST", path: () => `/assets/${ctx.vars.storageAsset}/actions`, body: () => ({ action: "check-out", employeeId: ctx.vars.emp }) },
    { group: "assets", method: "POST", path: () => `/assets/${ctx.vars.storageAsset}/actions`, body: () => ({ action: "transfer", employeeId: ctx.vars.emp }) },
    { group: "assets", method: "GET", path: () => `/assets/${ctx.vars.storageAsset}` },
    { group: "assets", method: "GET", path: () => `/assets/${ctx.vars.storageAsset}/lifecycle` },
    // ── operators (staff logins, provisioning, lifecycle, passwords) ──
    { group: "operators", method: "GET", path: "/operators", capture: (c, j) => {
      const l = j?.operators ?? [];
      c.vars.adminOp = l.find((o) => o.username === "admin")?.id;
      c.vars.techOp = l.find((o) => o.username === "tech")?.id;
    } },
    { group: "operators", method: "GET", path: "/operators/linkable-employees", capture: (c, j) => (c.vars.linkEmp = j?.employees?.[7]?.id) },
    { group: "operators", method: "POST", path: "/operators", body: {} },
    { group: "operators", method: "POST", path: "/operators", body: { username: "Bad Name!", password: "x" } },
    { group: "operators", method: "POST", path: "/operators", body: { username: "tech", password: "Str0ng!Pass1" } },
    { group: "operators", method: "POST", path: "/operators", body: { username: "newtech", password: "weak" } },
    { group: "operators", method: "POST", path: "/operators", body: { username: "newtech", password: "Str0ng!Pass1", jobTitle: "CEO" } },
    { group: "operators", method: "POST", path: "/operators", body: { username: "newtech", password: "Str0ng!Pass1" } },
    { group: "operators", method: "POST", path: "/operators", body: { username: "newtech", password: "Str0ng!Pass1", linkEmployeeId: "nope" } },
    { group: "operators", method: "POST", path: "/operators", body: { username: "Parity.Tech", password: "Str0ng!Pass1", firstName: " Parity ", lastName: "Tech", jobTitle: "IT Support Technician" }, capture: (c, j) => (c.vars.newOp = j?.operator?.id) },
    { group: "operators", method: "POST", path: "/operators", body: () => ({ username: "parity.admin", password: "Str0ng!Pass1", role: "ADMIN", linkEmployeeId: ctx.vars.linkEmp }), capture: (c, j) => (c.vars.newAdmin = j?.operator?.id) },
    { group: "operators", method: "POST", path: "/operators", body: { username: "parity.third", password: "Str0ng!Pass1", displayName: "Third Person (Contractor)" }, capture: (c, j) => (c.vars.thirdOp = j?.operator?.id) },
    { group: "operators", method: "GET", path: "/operators" },
    { group: "operators", method: "GET", path: "/assets?q=parity" },
    { group: "operators", method: "PATCH", path: () => `/operators/${ctx.vars.newOp}`, body: { role: "BOSS" } },
    { group: "operators", method: "PATCH", path: () => `/operators/${ctx.vars.newOp}`, body: { role: "ADMIN" } },
    { group: "operators", method: "PATCH", path: () => `/operators/${ctx.vars.newOp}`, body: { role: "TECHNICIAN" } },
    { group: "operators", method: "PATCH", path: () => `/operators/${ctx.vars.adminOp}`, body: { role: "TECHNICIAN" } },
    { group: "operators", method: "PATCH", path: "/operators/nope", body: { role: "ADMIN" } },
    { group: "operators", method: "POST", path: "/tickets", body: () => ({ type: "REQ", shortDescription: "Parity operator ticket", description: "Assigned to a login that gets deleted", category: "Hardware", priority: "P4", impact: "Low", urgency: "Low", requestingEmployeeId: ctx.vars.requester, slaHours: 48 }), capture: (c, j) => (c.vars.opTicket = j?.ticket?.id) },
    { group: "operators", method: "PATCH", path: () => `/tickets/${ctx.vars.opTicket}`, body: () => ({ assignedTechnicianId: ctx.vars.newOp }) },
    { group: "operators", method: "PATCH", path: () => `/tickets/${ctx.vars.opTicket}`, body: { status: "IN_PROGRESS" } },
    { group: "operators", method: "GET", path: () => `/operators/${ctx.vars.newOp}/impact` },
    { group: "operators", method: "GET", path: "/operators/nope/impact" },
    { group: "operators", method: "GET", path: () => `/operators/${ctx.vars.newAdmin}/lifecycle?deleteIdentity=1` },
    { group: "operators", method: "GET", path: () => `/operators/${ctx.vars.techOp}/lifecycle` },
    { group: "operators", method: "GET", path: () => `/operators/${ctx.vars.adminOp}/lifecycle?deleteIdentity=1` },
    { group: "operators", method: "GET", path: "/operators/nope/lifecycle" },
    { group: "operators", method: "POST", path: () => `/operators/${ctx.vars.newOp}/lifecycle`, body: { action: "bogus" } },
    { group: "operators", method: "POST", path: () => `/operators/${ctx.vars.newOp}/lifecycle`, body: { action: "disable" } },
    { group: "operators", method: "POST", path: () => `/operators/${ctx.vars.newOp}/lifecycle`, body: { action: "disable" } },
    { group: "operators", method: "GET", path: "/operators" },
    { group: "operators", method: "POST", path: () => `/operators/${ctx.vars.newOp}/lifecycle`, body: { action: "reactivate" } },
    { group: "operators", method: "POST", path: () => `/operators/${ctx.vars.newOp}/lifecycle`, body: { action: "reactivate" } },
    { group: "operators", method: "POST", path: () => `/operators/${ctx.vars.adminOp}/lifecycle`, body: { action: "disable" } },
    { group: "operators", method: "POST", path: () => `/operators/${ctx.vars.newOp}/password`, body: {} },
    { group: "operators", method: "POST", path: () => `/operators/${ctx.vars.newOp}/password`, body: { password: "weak" } },
    { group: "operators", method: "POST", path: () => `/operators/${ctx.vars.newOp}/password`, body: { password: "An0ther!Pass" } },
    { group: "operators", method: "POST", path: () => `/operators/${ctx.vars.adminOp}/password`, body: { password: "An0ther!Pass" } },
    { group: "operators", method: "POST", path: "/operators/nope/password", body: { password: "An0ther!Pass" } },
    { group: "operators", method: "DELETE", path: () => `/operators/${ctx.vars.adminOp}` },
    { group: "operators", method: "DELETE", path: () => `/operators/${ctx.vars.newOp}` },
    { group: "operators", method: "DELETE", path: () => `/operators/${ctx.vars.newOp}` },
    { group: "operators", method: "GET", path: () => `/tickets/${ctx.vars.opTicket}` },
    { group: "operators", method: "POST", path: () => `/operators/${ctx.vars.newAdmin}/lifecycle`, body: { action: "permanent-delete", deleteIdentity: true, confirmUsername: "wrong" } },
    { group: "operators", method: "POST", path: () => `/operators/${ctx.vars.newAdmin}/lifecycle`, body: { action: "permanent-delete", deleteIdentity: true, confirmUsername: " parity.admin " } },
    { group: "operators", method: "POST", path: () => `/operators/${ctx.vars.thirdOp}/lifecycle`, body: { action: "permanent-delete", confirmUsername: "parity.third" } },
    { group: "operators", method: "GET", path: "/operators" },
    { group: "operators", method: "GET", path: () => `/employees/${ctx.vars.linkEmp}` },
    { group: "operators", method: "GET", path: "/operators/linkable-employees" },
    { group: "operators", method: "POST", path: "/operators", body: { username: "Parity.Tech", password: "Str0ng!Pass1", firstName: "Second", lastName: "Parity" }, ignore: prismaUnique },
    { group: "operators", method: "GET", path: "/licenses" },
    // own password: wrong current, policy, same, then change and change back (the session stays signed in)
    { group: "operators", method: "POST", path: "/auth/password", body: {} },
    { group: "operators", method: "POST", path: "/auth/password", body: { currentPassword: "not-it", newPassword: "Whatever!1A" } },
    { group: "operators", method: "POST", path: "/auth/password", body: () => ({ currentPassword: ctx.adminPassword, newPassword: "weak" }) },
    { group: "operators", method: "POST", path: "/auth/password", body: () => ({ currentPassword: ctx.adminPassword, newPassword: ctx.adminPassword }) },
    { group: "operators", method: "POST", path: "/auth/password", body: () => ({ currentPassword: ctx.adminPassword, newPassword: "Parity-Changed1!" }) },
    { group: "operators", method: "GET", path: "/operators" },
    { group: "operators", method: "POST", path: "/auth/password", body: () => ({ currentPassword: "Parity-Changed1!", newPassword: ctx.adminPassword }) },
    { group: "operators", method: "GET", path: "/auth/me" },
    // ── onboarding (wizard options, computer reservations, the guided flow) ──
    { group: "onboarding", method: "GET", path: "/onboarding", capture: (c, j) => {
      c.vars.obDept = j?.departments?.find((d) => d.group)?.id;
      c.vars.obDeptNoGroup = j?.departments?.find((d) => !d.group)?.id;
      c.vars.obLicense = j?.licenses?.find((l) => /365/.test(l.skuName))?.id;
      c.vars.obLaptop = j?.laptops?.[1]?.id;
      c.vars.obManager = j?.departments?.find((d) => d.managers?.length)?.managers?.[0]?.id;
    } },
    { group: "onboarding", method: "GET", path: "/onboarding/computers" },
    { group: "onboarding", method: "POST", path: "/onboarding/computers", body: {} },
    { group: "onboarding", method: "POST", path: "/onboarding/computers", body: { action: "auto-assign" } , ignore: maskToken },
    { group: "onboarding", method: "POST", path: "/onboarding/computers", body: { action: "auto-assign", kind: "LAPTOP" }, capture: (c, j) => { c.vars.obTok1 = j?.reservation?.token; c.vars.obAsset1 = j?.reservation?.assetId; } , ignore: maskToken },
    { group: "onboarding", method: "POST", path: "/onboarding/computers", body: () => ({ action: "autofill-name", kind: "LAPTOP", token: ctx.vars.obTok1 }) },
    { group: "onboarding", method: "POST", path: "/onboarding/computers", body: { action: "autofill-name", kind: "DESKTOP" } },
    { group: "onboarding", method: "POST", path: "/onboarding/computers", body: { action: "autofill-name", kind: "TABLET" } },
    { group: "onboarding", method: "POST", path: "/onboarding/computers", body: { action: "reserve" } , ignore: maskToken },
    { group: "onboarding", method: "POST", path: "/onboarding/computers", body: { action: "reserve", assetId: "nope" } , ignore: maskToken },
    { group: "onboarding", method: "POST", path: "/onboarding/computers", body: () => ({ action: "reserve", assetId: ctx.vars.obAsset1 }) , ignore: maskToken },
    { group: "onboarding", method: "POST", path: "/onboarding/computers", body: () => ({ action: "auto-assign", kind: "DESKTOP", releaseToken: ctx.vars.obTok1 }), capture: (c, j) => (c.vars.obTok2 = j?.reservation?.token) , ignore: maskToken },
    { group: "onboarding", method: "GET", path: "/onboarding/computers" },
    { group: "onboarding", method: "POST", path: "/onboarding/computers", body: () => ({ action: "release", token: ctx.vars.obTok2 }) },
    { group: "onboarding", method: "POST", path: "/onboarding/computers", body: () => ({ action: "release", token: ctx.vars.obTok2 }) },
    { group: "onboarding", method: "POST", path: "/onboarding/computers", body: { action: "release" } },
    { group: "onboarding", method: "POST", path: "/onboarding", body: {} },
    { group: "onboarding", method: "POST", path: "/onboarding", body: () => ({ firstName: "Avery", lastName: "Parity", jobTitle: "Analyst", departmentId: ctx.vars.obDept, licenseId: ctx.vars.obLicense, laptopAssetId: ctx.vars.obLaptop, hostname: "x" }) },
    { group: "onboarding", method: "POST", path: "/onboarding", body: () => ({ firstName: "Avery", lastName: "Parity", jobTitle: "Analyst", departmentId: "nope", licenseId: ctx.vars.obLicense, computerAssetId: ctx.vars.obLaptop, hostname: "PARITY-LT01" }), ignore: missingRecord },
    { group: "onboarding", method: "POST", path: "/onboarding", body: () => ({ firstName: " Avery ", lastName: "Parity", jobTitle: "Analyst", departmentId: ctx.vars.obDept, managerId: ctx.vars.obManager, licenseId: ctx.vars.obLicense, computerAssetId: ctx.vars.obLaptop, hostname: "parity-lt01", phoneExtension: "4242" }) },
    { group: "onboarding", method: "POST", path: "/onboarding/computers", body: { action: "auto-assign", kind: "DESKTOP" }, capture: (c, j) => { c.vars.obTok3 = j?.reservation?.token; c.vars.obAsset3 = j?.reservation?.assetId; } , ignore: maskToken },
    { group: "onboarding", method: "POST", path: "/onboarding/computers", body: () => ({ action: "autofill-name", kind: "DESKTOP", token: ctx.vars.obTok3 }), capture: (c, j) => (c.vars.obHost3 = j?.hostname) },
    { group: "onboarding", method: "POST", path: "/onboarding", body: () => ({ firstName: "Blake", lastName: "Parity", jobTitle: "Clerk", departmentId: ctx.vars.obDeptNoGroup, licenseId: ctx.vars.obLicense, computerAssetId: ctx.vars.obAsset3, reservationToken: ctx.vars.obTok3, hostname: ctx.vars.obHost3 ?? "x" }) },
    { group: "onboarding", method: "POST", path: "/onboarding/computers", body: { action: "auto-assign", kind: "LAPTOP" }, capture: (c, j) => { c.vars.obTok4 = j?.reservation?.token; c.vars.obAsset4 = j?.reservation?.assetId; } , ignore: maskToken },
    { group: "onboarding", method: "POST", path: "/onboarding", body: () => ({ firstName: "Avery", lastName: "Parity", jobTitle: "Analyst", departmentId: ctx.vars.obDept, licenseId: ctx.vars.obLicense, computerAssetId: ctx.vars.obAsset4, reservationToken: ctx.vars.obTok4, hostname: "PARITY-LT02" }), ignore: stepLeak },
    { group: "onboarding", method: "GET", path: "/onboarding/computers" },
    { group: "onboarding", method: "GET", path: "/employees?q=parity" },
    { group: "onboarding", method: "GET", path: "/assets?q=parity" },
    // ── file servers (File Server Manager) ──
    { group: "fileservers", method: "GET", path: "/groups", capture: (c, j) => (c.vars.distGroup = j?.groups?.find((g) => g.type === "DISTRIBUTION")?.id) },
    { group: "fileservers", method: "GET", path: "/file-servers", capture: (c, j) => {
      c.vars.fsGroup = j?.groups?.find((g) => /^FS-/.test(g.name))?.id;
      c.vars.fsIp = j?.servers?.[0]?.ipAddress;
    } },
    { group: "fileservers", method: "GET", path: `/file-servers/${P}-FS01` },
    { group: "fileservers", method: "GET", path: `/file-servers/${P}-DC01` },
    { group: "fileservers", method: "GET", path: "/file-servers/NOPE" },
    { group: "fileservers", method: "GET", path: "/file-shares", capture: (c, j) => {
      c.vars.fShare = j?.shares?.find((x) => x.name === "Finance")?.id;
    } },
    { group: "fileservers", method: "GET", path: () => `/file-shares/${ctx.vars.fShare}`, capture: (c, j) => {
      c.vars.fFolder = j?.folders?.find((f) => !f.parentId)?.id;
      c.vars.fChild = j?.folders?.find((f) => f.parentId)?.id ?? j?.folders?.[1]?.id;
    } },
    { group: "fileservers", method: "GET", path: "/file-shares/nope" },
    { group: "fileservers", method: "PATCH", path: () => `/file-shares/${ctx.vars.fShare}`, body: {} },
    ...[{ action: "rename", name: "!!" }, { action: "rename", name: "Finance" }, { action: "rename", name: "operations" }, { action: "rename", name: " Finance2 " }, { action: "rename", name: "Finance" },
      { action: "update" }, { action: "update", localPath: "Shares" }, { action: "update", localPath: "E:\\Data\\Finance" }, { action: "update", quotaMB: 0 }, { action: "update", quotaMB: "500" },
      { action: "update", quotaMB: "" }, { action: "update", ownerEmployeeId: "nope" }, { action: "update", ownerEmployeeId: "" }, { action: "update", enabled: false }, { action: "update", enabled: true },
      { action: "update", description: " New description " }].map((body) => ({ group: "fileservers", method: "PATCH", path: () => `/file-shares/${ctx.vars.fShare}`, body })),
    { group: "fileservers", method: "PATCH", path: () => `/file-shares/${ctx.vars.fShare}`, body: () => ({ action: "update", ownerEmployeeId: ctx.vars.emp, quotaMB: 750 }) },
    { group: "fileservers", method: "PATCH", path: "/file-shares/nope", body: { action: "update", quotaMB: 5 } },
    ...[{ groupId: "nope", access: "READ" }, { distGroup: true, access: "READ" }, { access: "BOGUS" }, { access: "READ" }, { access: "FULL" }, { access: null }, { access: "" }].map((b) => ({
      group: "fileservers", method: "PATCH", path: () => `/file-shares/${ctx.vars.fShare}`, body: () => ({ action: "share-permission", groupId: b.groupId ?? (b.distGroup ? ctx.vars.distGroup : ctx.vars.fsGroup), access: b.access }),
    })),
    ...[{ access: "FULL" }, { access: "MODIFY", type: "DENY" }, { access: "READ", type: "DENY" }, { access: null, type: "DENY" }, { access: null, type: "DENY" }, { access: "FULL_CONTROL" }].map((b) => ({
      group: "fileservers", method: "PATCH", path: () => `/file-shares/${ctx.vars.fShare}`, body: () => ({ action: "ntfs-permission", groupId: ctx.vars.fsGroup, ...b }),
    })),
    { group: "fileservers", method: "PATCH", path: () => `/file-shares/${ctx.vars.fShare}`, body: () => ({ action: "folder-permission", itemId: "nope", groupId: ctx.vars.fsGroup, access: "READ" }) },
    ...[{ access: "READ" }, { access: "MODIFY", type: "DENY" }, { access: null }, { access: null }].map((b) => ({
      group: "fileservers", method: "PATCH", path: () => `/file-shares/${ctx.vars.fShare}`, body: () => ({ action: "folder-permission", itemId: ctx.vars.fChild, groupId: ctx.vars.fsGroup, ...b }),
    })),
    ...[{ inherit: true }, { inherit: false }, { inherit: 1 }, { inherit: false, copy: false }, { inherit: "yes" }].map((b) => ({
      group: "fileservers", method: "PATCH", path: () => `/file-shares/${ctx.vars.fShare}`, body: () => ({ action: "inheritance", itemId: ctx.vars.fChild, ...b }),
    })),
    { group: "fileservers", method: "PATCH", path: () => `/file-shares/${ctx.vars.fShare}`, body: { action: "inheritance", itemId: "nope", inherit: false } },
    ...[{}, { action: "capacity" }, { action: "capacity", capacityGB: "abc" }, { action: "capacity", capacityGB: 1 }, { action: "capacity", capacityGB: 99999 }, { action: "capacity", capacityGB: "2000" },
      { action: "cleanup" }, { action: "dns", ip: "999.1.1.1" }, { action: "dns" }, { action: "dns", ip: "10.10.5.99" }, { action: "power-on" }].map((body) => ({
      group: "fileservers", method: "POST", path: `/file-servers/${P}-FS01`, body,
    })),
    { group: "fileservers", method: "GET", path: "/file-servers" },
    { group: "fileservers", method: "POST", path: `/file-servers/${P}-FS01`, body: () => ({ action: "dns", ip: ctx.vars.fsIp }) },
    { group: "fileservers", method: "POST", path: "/file-servers/NOPE", body: { action: "dns", ip: "10.1.1.1" } },
    { group: "fileservers", method: "POST", path: "/file-servers/NOPE", body: { action: "capacity", capacityGB: 10 } },
    { group: "fileservers", method: "POST", path: "/file-servers/NOPE", body: { action: "cleanup" } },
    { group: "fileservers", method: "POST", path: "/file-shares", body: {} },
    { group: "fileservers", method: "POST", path: "/file-shares", body: { server: `${P}-FS01`, name: "finance" } },
    { group: "fileservers", method: "POST", path: "/file-shares", body: { server: `${P}-FS01`, name: "Parity Share", quotaMB: "0" } },
    { group: "fileservers", method: "POST", path: "/file-shares", body: () => ({ server: `${P}-FS01`, name: "ParityShare$", description: " made by parity ", ownerEmployeeId: ctx.vars.emp, quotaMB: 250 }), capture: (c, j) => (c.vars.newShare = j?.share?.id) },
    { group: "fileservers", method: "POST", path: "/file-shares", body: { server: `${P}-FS02`, name: "ParityShare" } },
    { group: "fileservers", method: "GET", path: () => `/file-shares/${ctx.vars.newShare}` },
    { group: "fileservers", method: "GET", path: `/file-servers/${P}-FS01` },
    { group: "fileservers", method: "GET", path: () => `/file-shares/${ctx.vars.fShare}` },
    // ── terminal ──
    { group: "terminal", method: "GET", path: "/devices", capture: (c, j) => {
      const l = (j?.devices ?? []).filter((d) => !d.retired);
      const pick = l.find((d) => d.deviceType === "WINDOWS_LAPTOP" && d.onlineStatus === "ONLINE" && d.assignedEmployeeId && d.domainJoined && d.organizationalUnitId);
      c.vars.tHost = pick?.hostname;
      c.vars.tHost2 = l.find((d) => d.id !== pick?.id && d.deviceType === "WINDOWS_DESKTOP" && d.onlineStatus === "ONLINE")?.hostname;
      c.vars.tNoUser = l.find((d) => !d.assignedEmployeeId)?.hostname;
    } },
    { group: "terminal", method: "GET", path: "/employees", capture: (c, j) => {
      const l = (j?.employees ?? []).filter((e) => e.adEnabled && e.employmentStatus === "ACTIVE");
      c.vars.tUser = l[3]?.username;
      c.vars.tUser2 = l[5]?.username;
    } },
    { group: "terminal", method: "POST", path: "/terminal/run", body: {} },
    { group: "terminal", method: "POST", path: "/terminal/run", body: { input: 5 } },
    ...[
      ["", null], ["   ", null], ["whoami", null], ["hostname", null], ["hostname", "tHost"], ["Disconnect-Computer", "tHost"], ["Connect-Computer", null], ["Connect-Computer NOPE-PC", null],
      [(v) => `connect-computer ${v.tHost}`, null], ["devmgmt.msc", null], ["frobnicate now", null], ["Get-InfraService", null], [`Get-InfraService ${P}-DC01`, null],
      [`Get-InfraService ${P}-FS01`, null], [`get-infraevent ${P}-FS01`, null], [`Get-InfraCertificate ${P}-APP01`, null, maskCertExpiry], [`Get-InfraCertificate ${P}-VPN01`, null, maskCertExpiry], ["Get-InfraService NOPE", null],
      [(v) => `net user ${v.tUser}`, null], ["net user nobody", null], ["net user", null], ["net bogus", null], ["net localgroup users", "tHost"], ["net localgroup administrators", null],
      ["net localgroup administrators", "tHost"], ["net localgroup administrators nobody /add", "tHost"], ["net localgroup administrators Guest", "tHost"],
      ["net localgroup administrators Guest /add", "tHost"], ["net localgroup administrators", "tHost"], ["net localgroup administrators Guest /delete", "tHost"],
      ["ipconfig", null], ["ipconfig", "tHost"], ["ipconfig /all", "tHost"], ["ipconfig /flushdns", "tHost"], ["ipconfig /release", "tHost"], ["ipconfig /renew", "tHost"],
      ["ipconfig -ComputerName NOPE", null], [(v) => `ipconfig /all -ComputerName ${v.tHost2}`, null],
      ["ping", null], [`ping ${P}-DC01`, null], ["ping 10.1.2.3", null], ["ping nowhere", null], [(v) => `ping ${v.tHost}`, null], [`tracert ${P}-DC01`, null], ["tracert 10.9.9.9", null],
      [`Test-NetConnection ${P}-DC01 -Port 445`, null], [`Test-NetConnection ${P}-FS01 -Port 445`, null], [`Test-NetConnection ${P}-DC01 -Port 9999`, null], [`Test-NetConnection ${P}-DC01 -Port abc`, null],
      [`Test-Connection -ComputerName ${P}-FS01`, null], [(v) => `Test-NetConnection -ComputerName ${v.tHost}`, null],
      ["nslookup", null], [`nslookup ${P}-FS01`, null], [`nslookup ${P}-FS01`, "tHost"], ["nslookup example.com", null], ["nslookup nowhere", "tHost"], [(v) => `nslookup ${v.tHost}`, null],
      ["nslookup mrta-fs01.corp.mrta.test", null],
      ["systeminfo", null], ["systeminfo", "tHost"], ["Get-ComputerInfo", "tHost"], ["netstat", "tHost"], ["tasklist", "tHost"], ["Get-Process", "tHost"], ["Get-Process -Name explorer", "tHost"],
      ["Get-Process EXPLORER.EXE", "tHost"], ["Get-Process nothing", "tHost"], ["taskkill", "tHost"], ["Stop-Process", "tHost"], ["taskkill /PID abc /F", "tHost"], ["taskkill /PID 4 /F", "tHost"],
      ["taskkill /PID 2.5 /F", "tHost"], ["taskkill /IM nothing /F", "tHost"], ["Stop-Process -Name OneDrive", "tHost"], ["Stop-Process -Name System", "tHost"], ["tasklist", "tHost"],
      ["sfc", "tHost"], ["sfc /verifyonly", "tHost"], ["DISM /Online /Cleanup-Image /CheckHealth", "tHost"], ["dism /online", "tHost"],
      ["Set-Service", "tHost"], ["Set-Service -Name Spooler -StartupType Sideways", "tHost"], ["Set-Service -Name Nope -StartupType Manual", "tHost"], ["Set-Service -Name Spooler -StartupType manual", "tHost"],
      ["Get-PnpDevice", "tHost"], ["Get-PnpDevice -Class Net", "tHost"], ["Get-PnpDevice -Status Error", "tHost"], ["Get-PnpDevice -Status OK -Class Display", "tHost"], ['Get-PnpDevice -FriendlyName "*intel*"', "tHost"],
      ["Get-PnpDevice -Class Nope", "tHost"], ["Enable-PnpDevice", "tHost"], ["Disable-PnpDevice -InstanceId nope", "tHost"], ["pnputil", "tHost"], ["pnputil /enum-devices", "tHost"],
      ["pnputil /enum-devices /problem", "tHost"], ["pnputil /scan-devices", "tHost"], ["pnputil /remove-device", "tHost"], ['pnputil /remove-device "nope"', "tHost"],
      ["reg", "tHost"], ["reg query", "tHost"], ['reg query "HKLM\\SYSTEM\\CurrentControlSet\\Services\\USBSTOR"', "tHost"], ['reg query "HKLM\\SYSTEM\\CurrentControlSet\\Services\\USBSTOR" /v start', "tHost"],
      ['reg query "HKLM\\SYSTEM\\CurrentControlSet\\Services\\USBSTOR" /v Nope', "tHost"], ['reg query "HKLM\\SOFTWARE\\Nope"', "tHost"], ['reg query "HKLM\\SOFTWARE"', "tHost"],
      ['reg add "HKLM\\SOFTWARE\\Parity" /v Level /t REG_DWORD /d 26 /f', "tHost"], ['reg query "HKLM\\SOFTWARE\\Parity"', "tHost"], ['reg add "HKLM\\SOFTWARE\\Parity" /t REG_SZ', "tHost"],
      ['reg delete "HKLM\\SOFTWARE\\Parity" /v Level /f', "tHost"], ['reg delete "HKLM\\SOFTWARE\\Parity" /v Level /f', "tHost"],
      ["Get-ItemProperty", "tHost"], ['Get-ItemProperty -Path "HKLM:\\SYSTEM\\CurrentControlSet\\Services\\USBSTOR"', "tHost"], ['Get-ItemProperty -Path "HKLM:\\SYSTEM\\CurrentControlSet\\Services\\USBSTOR" -Name Nope', "tHost"],
      ['Set-ItemProperty -Path "HKLM:\\SOFTWARE\\Parity"', "tHost"], ['Set-ItemProperty -Path "HKLM:\\SOFTWARE\\Parity" -Name Mode', "tHost"], ['Set-ItemProperty -Path "HKLM:\\SOFTWARE\\Parity" -Name Mode -Value fast', "tHost"],
      ['New-ItemProperty -Path "HKLM:\\SOFTWARE\\Parity" -Name Count -Value 7 -PropertyType DWord', "tHost"], ['Get-ItemProperty "HKLM:\\SOFTWARE\\Parity"', "tHost"],
      ['Remove-ItemProperty -Path "HKLM:\\SOFTWARE\\Parity" -Name Mode', "tHost"], ['Remove-ItemProperty -Path "HKLM:\\SOFTWARE\\Parity" -Name Mode', "tHost"],
      ["Get-Service", "tHost"], ["Get-Service SPOOL", "tHost"], ["Get-Service -Name nothing", "tHost"], ["Stop-Service", "tHost"], ["Stop-Service -Name Spooler", "tHost"], ["Start-Service Spooler", "tHost"],
      ["Restart-Service -Name Nope", "tHost", outputLeak(/^Device service not found$/)], ["Set-Service -Name Spooler -StartupType Disabled", "tHost"], ["Start-Service Spooler", "tHost"], ["Set-Service -Name Spooler -StartupType Automatic", "tHost"],
      ["Get-NetAdapter", "tHost"], ["Get-NetIPConfiguration", "tHost"], ["Get-EventLog -LogName System", "tHost"], ["Get-WinEvent", "tHost"],
      [(v) => `Get-ADUser ${v.tUser}`, null], [(v) => `Get-ADUser -Identity corp\\${v.tUser} -Properties *`, null], [(v) => `Get-ADUser ${v.tUser} -Properties LockedOut,PasswordExpired`, null],
      ["Get-ADUser nobody", null], ["Get-ADUser", null], [(v) => `Set-ADUser ${v.tUser}`, null], [(v) => `Set-ADUser ${v.tUser} -Enabled $false`, null], [(v) => `net user ${v.tUser}`, null],
      [(v) => `Enable-ADAccount ${v.tUser}`, null], [(v) => `Disable-ADAccount -Identity ${v.tUser}`, null], [(v) => `Set-ADUser -Identity ${v.tUser} -Enabled $true`, null],
      [(v) => `Unlock-ADAccount ${v.tUser}`, null], ["Unlock-ADAccount nobody", null], [(v) => `Set-ADUser ${v.tUser} -Reset`, null],
      [(v) => `Set-ADAccountExpiration ${v.tUser}`, null], [(v) => `Set-ADAccountExpiration ${v.tUser} -DateTime nonsense`, null], [(v) => `Set-ADAccountExpiration ${v.tUser} -DateTime 2030-06-30`, null],
      [(v) => `Set-ADAccountExpiration ${v.tUser} -DateTime "2030-07-01T17:30:00"`, null], [(v) => `Get-ADUser ${v.tUser} -Properties AccountExpirationDate`, null],
      [(v) => `Clear-ADAccountExpiration ${v.tUser}`, null], ["Clear-ADAccountExpiration nobody", null],
      ['Get-ADGroup "Domain Admins"', null], ["Get-ADGroup nope", null], ['Get-ADGroupMember -Identity "Domain Admins"', null], ["Get-ADGroupMember nope", null],
      [(v) => `Add-ADGroupMember -Identity "Dept-Finance" -Members ${v.tUser2}`, null], [(v) => `Add-ADGroupMember -Identity "Dept-Finance" -Members ${v.tUser2}`, null],
      [(v) => `Remove-ADGroupMember -Identity "Dept-Finance" -Members ${v.tUser2}`, null], [(v) => `Remove-ADGroupMember -Identity "Dept-Finance" -Members ${v.tUser2}`, null, outputLeak(/ isn't a member of /)],
      ["Add-ADGroupMember -Identity FS-Finance-Modify -Members Dept-Finance", null], ["Add-ADGroupMember -Identity FS-Finance-Modify -Members Dept-Finance", null],
      ["Remove-ADGroupMember -Identity FS-Finance-Modify -Members Dept-Finance", null], ["Add-ADGroupMember -Identity Dept-Finance -Members nobody", null], ["Add-ADGroupMember -Identity nope -Members x", null],
      [(v) => `Get-MgUser ${v.tUser}`, null], ["Get-MgUser nobody", null], [(v) => `Get-MgDevice ${v.tHost}`, null], ["Get-MgDevice", "tHost"], ["Get-MgDevice nope", null],
      ["Get-LocalUser", "tHost"], ["Get-LocalUser Administrator", "tHost"], ["Get-LocalUser -Name nobody", "tHost"], ["Enable-LocalUser", "tHost"], ["Enable-LocalUser -Name nobody", "tHost"],
      ["Enable-LocalUser -Name Guest", "tHost"], ["Disable-LocalUser Guest", "tHost"],
      ["Get-NetFirewallRule", "tHost"], ['Get-NetFirewallRule -DisplayName "Remote Desktop - User Mode (TCP-In)"', "tHost"], ["Get-NetFirewallRule nope", "tHost"],
      ["New-NetFirewallRule -DisplayName Parity", "tHost"], ["New-NetFirewallRule -DisplayName Parity -Direction Sideways -Action Allow", "tHost"],
      ["New-NetFirewallRule -DisplayName Parity -Direction Inbound -Action Maybe", "tHost"], ["New-NetFirewallRule -DisplayName Parity -Direction Inbound -Action Allow -Protocol ICMP", "tHost"],
      ['New-NetFirewallRule -DisplayName "Parity App" -Direction Inbound -Action Allow -Protocol TCP -LocalPort 8080', "tHost"],
      ['New-NetFirewallRule -DisplayName "Parity App" -Direction Inbound -Action Allow -Protocol TCP -LocalPort 8080', "tHost"], ["netstat", "tHost"],
      ['Disable-NetFirewallRule -DisplayName "Parity App"', "tHost"], ['Enable-NetFirewallRule -DisplayName "Nope"', "tHost"], ["Enable-NetFirewallRule", "tHost"], ["Get-NetFirewallRule", "tHost"],
      ["Get-Printer", null], ["Get-PrintJob", null], ["Get-PrintJob -PrinterName nope", null], ["Get-PrintJob nope", null],
      ["Get-BitLockerVolume", "tHost"], ["Enable-BitLocker", "tHost"], ["Get-BitLockerVolume", "tHost"],
      ["Get-WindowsUpdate", "tHost"], ["Install-WindowsUpdate", "tHost"], ["Install-WindowsUpdate -KBArticleID 9999999", "tHost"], ["Install-WindowsUpdate -AcceptAll", "tHost"], ["Get-HotFix", "tHost"],
      ["w32tm /resync", null], ["w32tm /resync", "tHost"], ["cleanmgr /sagerun:1", "tHost"], ["w32tm /resync", "tNoUser"],
      ["net use", null], ["net use", "tHost"], ["net use", "tNoUser"], [`net use S: \\\\${P}-FS01\\Finance`, "tHost"], ["net use S:", "tHost"], ["net use Q:", "tHost"], ["net use", "tHost"],
      [`net use \\\\${P}-FS01\\Finance`, "tHost"], [`net use \\\\${P}-FS01\\Nope`, "tHost"], ["net use R: \\\\nowhere\\x", "tHost"], ["net use R: notapath", "tHost"], ["net use /delete", "tHost"],
      ["net use S: /delete", "tHost"], ["net use S: /delete", "tHost"], ["net use * /delete", "tHost"], [`net use Z: \\\\${P}-FS01\\Finance /persistent:no /user:someone`, "tHost"],
      ["Get-SmbMapping", "tHost"], ["Get-SmbMapping", null], ["New-SmbMapping", "tHost"], [`New-SmbMapping -LocalPath T: -RemotePath \\\\${P}-FS01\\Finance -Persistent $false`, "tHost"],
      ["Get-SmbMapping", "tHost"], ["Remove-SmbMapping", "tHost"], ["Remove-SmbMapping -LocalPath T: -Force", "tHost"], ["Remove-SmbMapping -LocalPath T:", "tHost"], ["net use * /delete", "tHost"],
      ["Get-SmbShare", null], ["Get-SmbShare -Name Finance", null], ["Get-SmbShare Finance", null], ["Get-SmbShare -Name nope", null], ["Get-SmbShareAccess", null], ["Get-SmbShareAccess -Name Finance", null],
      ["Get-SmbShare -CimSession NOPE", null], [`Get-SmbShare -CimSession ${P}-DC01`, null],
      ["Test-Path", "tHost"], [`Test-Path \\\\${P}-FS01\\Finance`, "tHost"], [`Test-Path \\\\${P}-FS01\\Nope`, "tHost"], ["Test-Path C:\\Windows", "tHost"], ["Test-Path Q:\\", "tHost"], [`Test-Path \\\\${P}-FS01\\Finance`, null],
      [`Get-Acl \\\\${P}-FS01\\Finance`, "tHost"], [`Get-Acl -Path \\\\${P}-FS01\\Nope`, "tHost"], [`Get-Acl \\\\${P}-FS01\\Finance`, null],
      [`dir \\\\${P}-FS01\\Finance`, "tHost"], [`Get-ChildItem -Path \\\\${P}-FS01\\Finance`, null], [`gci \\\\${P}-FS01\\Nope`, "tHost"], ["dir C:\\", "tHost"], ["ls", "tHost"], ["dir Q:\\", "tHost"],
      [`type \\\\${P}-FS01\\Finance\\nope.txt`, "tHost"], ["Get-Content", "tHost"],
      ["gpupdate", null], ["gpupdate /force", "tHost"], ["gpupdate", "tNoUser"], ["gpupdate -ComputerName NOPE", null], ["gpresult /r", "tHost"], ["gpresult", null], ["gpresult", "tNoUser"],
      ["Get-DnsServerResourceRecord", null], ["Get-DnsServerResourceRecord -Name mrta-fs01", null], ["Get-DnsServerResourceRecord -Name nope", null], ["Set-DnsServerResourceRecordA", null],
      ["Add-DnsServerResourceRecordA -Name x", null], ["Set-DnsServerResourceRecordA -Name NOPE -IPv4Address 1.2.3.4", null], [`Set-DnsServerResourceRecordA -Name ${P}-FS01 -IPv4Address 999.1.1.1`, null],
      ["Restart-Computer", null], ["Restart-Computer", "tHost2"],
    ].map(([input, host, ignore]) => ({
      // Event times print to the second: an entry written a few ms later can land in the next second.
      group: "terminal", method: "POST", path: "/terminal/run", ignore: (j) => maskTermClock(ignore ? ignore(j) : j),
      body: () => ({ input: typeof input === "function" ? input(ctx.vars) : input, currentHostname: host ? ctx.vars[host] ?? null : null }),
    })),
    // The conversation cases above asked some requesters for a reply (random delay): incident tickets list their status,
    // so wait until both sides have delivered those replies before comparing.
    ...Array.from({ length: 5 }, (_, k) => ({ group: "wait", method: "GET", path: () => `/tickets/${ctx.vars.hintTickets?.[k * 2] ?? "none"}`,
      until: (j) => j?.ticket?.status !== "PENDING_USER", timeoutMs: 180_000, ignore: () => null })),
    // ── major incidents (fixture-legacy.ts opens MI0001001: WSUS on APP02 stopped, no blocker, two reporters) ──
    { group: "incidents", method: "GET", path: "/infrastructure", capture: (c, j) => {
      const rs = j?.resources ?? [];
      const app02 = rs.find((r) => /-APP02$/.test(r.name));
      c.vars.app02 = app02?.id;
      c.vars.wsusSvc = app02?.services?.find((x) => x.name === "WsusService")?.id;
      c.vars.dc01 = rs.find((r) => /-DC01$/.test(r.name))?.id;
    } },
    { group: "incidents", method: "GET", path: "/major-incidents", ignore: maskMs },
    { group: "incidents", method: "GET", path: "/major-incidents?scope=all", ignore: maskMs, capture: (c, j) => (c.vars.mi = j?.incidents?.[0]?.id) },
    { group: "incidents", method: "GET", path: () => `/major-incidents/${ctx.vars.mi}`, ignore: maskMs },
    ...[
      { action: "bogus" }, {}, { action: "own" }, { action: "note" }, { action: "note", body: "   " }, { action: "note", body: "  Checked the WSUS console; sync errors since 09:00.  " }, { action: "note", body: 42 },
      { action: "status" }, { action: "status", status: "monitoring" }, { action: "status", status: 5 }, { action: "status", status: "INVESTIGATING" }, { action: "status", status: "CLOSED" },
      { action: "status", status: "MITIGATING" }, { action: "status", status: "MONITORING" }, { action: "status", status: "RESOLVED" }, { action: "status", status: "IDENTIFIED" },
      { action: "identify" }, { action: "identify", resourceId: "nope", component: "WsusService" },
      (v) => ({ action: "identify", resourceId: v.dc01, component: "WsusService" }),
      (v) => ({ action: "identify", resourceId: v.app02, component: "Spooler", explanation: "spooler crashed" }),
      (v) => ({ action: "identify", resourceId: v.app02, component: "WsusService", explanation: 7 }),
      (v) => ({ action: "identify", resourceId: v.app02, component: "WsusService", explanation: "  WSUS service stopped on the app server  " }),
      (v) => ({ action: "identify", resourceId: v.app02, component: "WsusService" }),
      { action: "status", status: "IDENTIFIED" }, { action: "status", status: "MITIGATING" }, { action: "status", status: "MONITORING" }, { action: "status", status: "RESOLVED" },
      { action: "communicate" }, { action: "communicate", body: " We've found the cause and are fixing it. " },
    ].map((body) => ({ group: "incidents", method: "POST", path: () => `/major-incidents/${ctx.vars.mi}`, ignore: maskMs, body: () => (typeof body === "function" ? body(ctx.vars) : body) })),
    // The fix: the sweep after this request sees the checks pass and moves the incident to Monitoring.
    { group: "incidents", method: "POST", path: "/infrastructure", body: () => ({ action: "start", serviceId: ctx.vars.wsusSvc }) },
    { group: "incidents", method: "GET", path: () => `/major-incidents/${ctx.vars.mi}`, ignore: maskMs },
    { group: "incidents", method: "GET", path: "/major-incidents?scope=all", ignore: maskMs },
    ...[
      { action: "status", status: "MONITORING" }, { action: "status", status: "MITIGATING" }, { action: "status", status: "MONITORING" }, { action: "status", status: "CLOSED" },
      { action: "status", status: "RESOLVED" }, { action: "status", status: "RESOLVED" }, { action: "status", status: "MONITORING" },
      (v) => ({ action: "identify", resourceId: v.app02, component: "WsusService", explanation: "documented after resolving" }),
      { action: "status", status: "CLOSED" }, { action: "status", status: "RESOLVED" }, { action: "note", body: "Post-incident review booked." }, { action: "own" },
      { action: "communicate", body: "All clear." },
    ].map((body) => ({ group: "incidents", method: "POST", path: () => `/major-incidents/${ctx.vars.mi}`, ignore: maskMs, body: () => (typeof body === "function" ? body(ctx.vars) : body) })),
    ...[{ action: "own" }, { action: "note", body: "x" }, { action: "note", body: "" }, { action: "status", status: "RESOLVED" }, { action: "identify", resourceId: "a", component: "b" },
      { action: "identify", resourceId: "a", component: "b", explanation: 3 }, { action: "communicate", body: "x" }, { action: "communicate", body: "" }, { action: "bogus" }].map((body) => ({
      group: "incidents", method: "POST", path: "/major-incidents/does-not-exist", body, ignore: missingRecord,
    })),
    { group: "incidents", method: "GET", path: "/major-incidents", ignore: maskMs },
    { group: "incidents", method: "GET", path: "/tickets?status=ALL&session=all", ignore: maskMs },
    // ── admin: the requester rule, and what a technician may not do (denied before anything happens: never a reset) ──
    { group: "admin", method: "GET", path: "/admin/requester-policy" },
    { group: "auth", method: "POST", path: "/auth/logout", body: {} },
    { group: "auth", method: "POST", path: "/auth/login", body: { username: "tech", password: "Tech123!" } },
    { group: "admin", method: "GET", path: "/admin/requester-policy" },
    { group: "admin", method: "POST", path: "/admin/reset-organization", body: {} },
    { group: "auth", method: "POST", path: "/auth/logout", body: {} },
    { group: "auth", method: "POST", path: "/auth/login", body: () => ({ username: "admin", password: ctx.adminPassword }) },
    { group: "directory", method: "GET", path: "/audit", ignore: unordered("events") },
  ];
}
