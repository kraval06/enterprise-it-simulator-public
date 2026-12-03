/**
 * The mistakes suite (run-parity.mjs --suite mistakes): the fixture's ACTIVE session owns the open tickets, so the
 * mistake engine judges every technician change. Risky changes to people and computers no open ticket is about must
 * produce the same TechnicianMistake rows and secondary tickets on both sides; the same changes to ticket targets must
 * produce none; putting a mistake right must mark it corrected. Visible through /simulation (session stats), /tickets,
 * /audit and /risk.
 *
 * Not covered here: software deployment (legacy fails a random 12% of deployments, so the sides can't be compared).
 */
import { maskMs, unordered } from "./cases.mjs";

const PASSWORD = "Better-Passw0rd!";

/** password_reset checks embed the reset's epoch ms (wall clock). */
const maskEpoch = (j) => JSON.parse(JSON.stringify(j).replace(/(password_reset:[a-z0-9]+:)\d{13}/g, "$1<epoch>"));
/** Resolution notes print wall-clock times to the second; a sweep a few ms later can land in the next second. */
const maskClock = (j) => JSON.parse(JSON.stringify(j).replace(/\b\d\d:\d\d:\d\d UTC\b/g, "<hh:mm:ss> UTC"));
/** Session statistics measured in wall-clock time: speed, per-hour rates and fastest/slowest times. */
/**
 * The results timeline buckets tickets by wall-clock minute: a ticket created a few ms later on one side can land in
 * the next bucket. Keep the bucket count and the totals, not each bucket's split.
 */
const maskTimeline = (j) => {
  const t = j?.stats?.timeline;
  if (!Array.isArray(t)) return j;
  const sum = (k) => t.reduce((n, b) => n + (typeof b[k] === "number" ? b[k] : 0), 0);
  const keys = [...new Set(t.flatMap((b) => Object.keys(b).filter((k) => typeof b[k] === "number")))];
  return { ...j, stats: { ...j.stats, timeline: { buckets: t.length, totals: Object.fromEntries(keys.map((k) => [k, sum(k)])) } } };
};

const maskRates = (j) =>
  maskMs(
    JSON.parse(
      JSON.stringify(j, (k, val) => (k === "resolvedPerHour" || k === "ms" ? "<rate>" : val && val.name === "Speed" && "value" in val ? { ...val, value: "<rate>", detail: "<speed>" } : val))
        .replace(/\([\d.]+ per hour\)/g, "(<rate> per hour)"),
    ),
  );

export function cases(ctx) {
  const v = ctx.vars;
  // Targets no open ticket names (requester or computer), with distinct people behind each computer.
  const pick = (c) => {
    const busy = new Set([...(c.vars.busyPeople ?? []), ...(c.vars.busyDevices ?? [])]);
    const freePeople = (c.vars.people ?? []).filter((e) => !busy.has(e.id) && e._count?.ticketsRequested === 0 && e.adEnabled && e.employmentStatus === "ACTIVE");
    c.vars.free = freePeople.map((e) => e.id);
    c.vars.freeOu = freePeople.find((e) => e.organizationalUnitId)?.organizationalUnitId ?? "none";
    const free = new Set(c.vars.free);
    c.vars.freeDevices = (c.vars.devices ?? [])
      .filter((d) => !busy.has(d.id) && d.onlineStatus === "ONLINE" && d.assignedEmployee && free.has(d.assignedEmployee.id) && /WINDOWS_(LAPTOP|DESKTOP)/.test(d.deviceType))
      .map((d) => d.id);
  };
  const dev = (i) => () => v.freeDevices?.[i] ?? "none";
  const emp = (i) => () => v.free?.[i] ?? "none";
  const sessionStats = { group: "mistakes", method: "GET", path: "/simulation", ignore: maskRates, capture: (c, j) => (c.vars.session = j?.session?.id ?? "none") };
  const allTickets = { group: "mistakes", method: "GET", path: "/tickets?status=ALL&session=all", ignore: (j) => unordered("tickets")(maskClock(maskEpoch(j))) };

  return [
    { group: "auth", method: "POST", path: "/auth/login", body: () => ({ username: "admin", password: ctx.adminPassword }) },

    // ── who and what the open tickets are about ──
    { group: "mistakes", method: "GET", path: "/tickets?status=ALL", capture: (c, j) => {
      const open = (j?.tickets ?? []).filter((t) => !["RESOLVED", "CLOSED"].includes(t.status));
      c.vars.busyPeople = open.map((t) => t.requestingEmployee?.id).filter(Boolean);
      c.vars.busyDevices = open.map((t) => t.affectedDevice?.id).filter(Boolean);
      c.vars.ticketRequester = open[0]?.requestingEmployee?.id ?? "none";
      c.vars.vendorTicket = (open.find((t) => t.scenarioId && !t.majorIncidentId) ?? open[0])?.id ?? "none";
    } },
    { group: "mistakes", method: "GET", path: "/employees", ignore: () => null, capture: (c, j) => (c.vars.people = j?.employees ?? []) },
    { group: "mistakes", method: "GET", path: "/devices", ignore: () => null, capture: (c, j) => { c.vars.devices = j?.devices ?? []; pick(c); } },
    { group: "mistakes", method: "GET", path: "/groups", ignore: () => null, capture: (c, j) => {
      const l = j?.groups ?? [];
      c.vars.adminGroup = l.find((g) => /admin/i.test(g.name))?.id ?? "none";
      c.vars.memberGroups = l.filter((g) => g._count?.members > 0 && !/admin/i.test(g.name)).map((g) => g.id);
    } },
    ...Array.from({ length: 6 }, (_, i) => ({
      group: "mistakes", method: "GET", path: () => `/groups/${v.memberGroups?.[i] ?? "none"}`, ignore: () => null, capture: (c, j) => {
        if (c.vars.removal) return;
        const free = new Set(c.vars.free ?? []);
        const m = (j?.group?.members ?? []).find((x) => free.has(x.employeeId) && x.employeeId !== c.vars.free?.[0] && x.employeeId !== c.vars.free?.[1]);
        if (m) c.vars.removal = { groupId: j.group.id, employeeId: m.employeeId };
      },
    })),
    { group: "mistakes", method: "GET", path: () => `/devices/${dev(5)()}/drivers`, ignore: () => null, capture: (c, j) => (c.vars.netDriver = (j?.drivers ?? []).find((d) => d.id && d.deviceClass === "Net")?.id ?? "none") },
    { group: "mistakes", method: "GET", path: () => `/devices/${dev(4)()}/settings`, ignore: () => null, capture: (c, j) => (c.vars.attachedPrinter = j?.settings?.printers?.[0]?.id ?? "none") },
    { group: "mistakes", method: "GET", path: "/assets", ignore: () => null, capture: (c, j) => {
      const free = new Set(c.vars.free ?? []);
      const a = (j?.assets ?? []).find((x) => x.assignedEmployeeId && free.has(x.assignedEmployeeId) && !c.vars.freeDevices?.includes(x.deviceId) && x.assignedEmployeeId !== c.vars.free?.[0]);
      c.vars.asset = a?.id ?? "none";
      c.vars.assetTo = (c.vars.free ?? []).find((id) => id !== a?.assignedEmployeeId && id !== c.vars.free?.[0]) ?? "none";
    } },

    // ── the confirmation dialog, before anything changed ──
    { group: "risk", method: "POST", path: "/risk", body: {} },
    { group: "risk", method: "POST", path: "/risk", body: { action: "DEVICE_RESTART" } },
    { group: "risk", method: "POST", path: "/risk", body: { action: "VIEW_TICKET", targetIds: ["x"] } },
    { group: "risk", method: "POST", path: "/risk", body: () => ({ action: "DISABLE_AD_ACCOUNT", targetIds: [emp(0)()] }) },
    { group: "risk", method: "POST", path: "/risk", body: () => ({ action: "DISABLE_AD_ACCOUNT", targetIds: ["nope", v.ticketRequester] }) },
    { group: "risk", method: "POST", path: "/risk", body: { action: ["DEVICE_WIPE"], targetIds: "not-a-list" } },
    { group: "risk", method: "POST", path: "/risk", body: { action: 7, targetIds: [1, null, true] } },
    sessionStats,

    // ── changes nobody asked for ──
    { group: "mistakes", method: "POST", path: () => `/employees/${emp(0)()}/actions`, body: { action: "disable" } },
    { group: "mistakes", method: "POST", path: () => `/employees/${emp(1)()}/actions`, body: { action: "reset-password", password: PASSWORD } },
    { group: "mistakes", method: "DELETE", path: () => `/groups/${v.removal?.groupId ?? "none"}/members`, body: () => ({ employeeId: v.removal?.employeeId ?? "none" }) },
    { group: "mistakes", method: "POST", path: () => `/groups/${v.adminGroup}/members`, body: () => ({ employeeId: emp(2)() }) },
    { group: "mistakes", method: "POST", path: () => `/devices/${dev(0)()}/actions`, body: { action: "restart" } },
    { group: "mistakes", method: "PATCH", path: () => `/devices/${dev(1)()}/services/Spooler`, body: { status: "Stopped" } },
    { group: "mistakes", method: "PATCH", path: () => `/devices/${dev(2)()}/network`, body: { dnsServers: "8.8.8.8" } },
    { group: "mistakes", method: "PATCH", path: () => `/devices/${dev(3)()}/network`, body: { ethernetEnabled: false, wifiEnabled: false } },
    { group: "mistakes", method: "PATCH", path: () => `/devices/${dev(4)()}/settings`, body: () => ({ action: "printer-remove", printerId: v.attachedPrinter }) },
    { group: "mistakes", method: "POST", path: () => `/devices/${dev(5)()}/drivers`, body: () => ({ action: "disable", driverId: v.netDriver }) },
    { group: "mistakes", method: "POST", path: "/gpos", body: { name: "Parity Lockdown", description: "made by the mistakes suite", settings: "{\"screenLockMinutes\":1}" }, capture: (c, j) => (c.vars.gpo = j?.gpo?.id ?? "none") },
    { group: "mistakes", method: "POST", path: () => `/gpos/${v.gpo}/links`, body: () => ({ ouId: v.freeOu }) },
    { group: "mistakes", method: "POST", path: () => `/assets/${v.asset}/actions`, body: () => ({ action: "transfer", employeeId: v.assetTo, notes: "Desk move" }) },
    { group: "mistakes", method: "PATCH", path: () => `/tickets/${v.vendorTicket}`, body: { status: "PENDING_VENDOR" } },
    sessionStats,
    allTickets,

    // ── the same kind of change on a ticket's own target is the work, not a mistake ──
    { group: "mistakes", method: "POST", path: () => `/employees/${v.ticketRequester}/actions`, body: { action: "disable" } },
    { group: "mistakes", method: "POST", path: () => `/employees/${v.ticketRequester}/actions`, body: { action: "enable" } },
    // A second, identical mistake: a new finding, but the open secondary ticket is reused.
    { group: "mistakes", method: "POST", path: () => `/employees/${emp(0)()}/actions`, body: { action: "disable" } },
    { group: "risk", method: "POST", path: "/risk", body: () => ({ action: "DISABLE_AD_ACCOUNT", targetIds: [emp(0)()] }) },
    { group: "risk", method: "POST", path: "/risk", body: () => ({ action: "DEVICE_RESTART", targetIds: [dev(1)()] }) },
    sessionStats,

    // ── putting things right, by any route, corrects the mistake ──
    { group: "mistakes", method: "POST", path: () => `/employees/${emp(0)()}/actions`, body: { action: "enable" } },
    { group: "mistakes", method: "PATCH", path: () => `/devices/${dev(1)()}/services/Spooler`, body: { status: "Running" } },
    { group: "mistakes", method: "DELETE", path: () => `/groups/${v.adminGroup}/members`, body: () => ({ employeeId: emp(2)() }) },
    { group: "mistakes", method: "DELETE", path: () => `/gpos/${v.gpo}/links`, body: () => ({ ouId: v.freeOu }) },
    { group: "mistakes", method: "PATCH", path: () => `/devices/${dev(3)()}/network`, body: { ethernetEnabled: true, wifiEnabled: true } },
    { group: "mistakes", method: "PATCH", path: () => `/tickets/${v.vendorTicket}`, body: { status: "IN_PROGRESS" } },
    sessionStats,
    allTickets,
    { group: "mistakes", method: "GET", path: () => `/simulation/sessions/${v.session}`, ignore: (j) => maskTimeline(maskRates(j)) },
    { group: "mistakes", method: "GET", path: () => `/simulation/sessions/${v.session}/details`,
      // Checks carry the epoch ms they were generated at ("password_reset:<emp>:<ms>").
      ignore: (j) => JSON.parse(JSON.stringify(maskTimeline(maskRates(j))).replace(/((?:password_reset|sessions_revoked):[A-Za-z0-9]+|onboarded:[^":]*:[^":]*:[^":]*:[^":]*):\d{13}\b/g, "$1:<ms>")) },
    { group: "mistakes", method: "GET", path: "/audit" },
  ];
}
