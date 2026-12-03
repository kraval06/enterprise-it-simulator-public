/**
 * The monitoring suite (run-parity.mjs --suite monitoring): Network Monitoring on its own, starting from the baseline
 * (every sensor UNKNOWN, no samples) plus the fixture's WSUS incident.
 *
 * Legacy polls every 5 s from its heartbeat; Spring polls when monitoring is used (the heartbeat job is ported
 * later). So that both see the same states, every change to monitored state is followed by a forced poll (`resume`
 * with no target: changes nothing, polls with force) before anything is read. What still differs by when a poll ran
 * is masked: measured values (ping ms, CPU %, traffic…, which vary with the clock), sample counts and availability.
 */
import { first, maskMs } from "./cases.mjs";

const VALUE_KEYS = new Set(["lastValue", "lastValue2", "value", "value2"]);
/** Measured magnitudes in text: "0.84 ms", "12.3% average", "(7.2 GB available", "(123 Mbit/s)". */
const maskText = (s) =>
  s.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<iso>").replace(/\b\d+(?:\.\d+)?(?= ?(?:ms|%|GB available|Mbit\/s))/g, "<n>").replace(/-?\d+\.\d+e?-?\d*/g, (m) => (/^\d+\.\d+$/.test(m) ? "<n>" : m));
const maskMonitor = (j) =>
  JSON.parse(
    JSON.stringify(j, (k, v) => {
      if (VALUE_KEYS.has(k) && typeof v === "number") return "<v>";
      if (k === "availability" && typeof v === "number") return "<pct>";
      if (k === "availabilityHistory" || k === "samples") return Array.isArray(v) ? "<series>" : v;
      if (typeof v === "string" && (k === "message" || k === "diagnostic" || k === "description")) return maskText(v);
      return v;
    }),
  );

export function cases(ctx) {
  const P = ctx.prefix; // the organization's hostname prefix, read from the baseline by run-parity.mjs
  const v = ctx.vars;
  const refresh = { group: "monitoring", method: "POST", path: "/monitoring", body: { action: "resume" } };
  const dashboard = {
    group: "monitoring", method: "GET", path: "/monitoring", ignore: maskMonitor, capture: (c, j) => {
      const devices = (j?.tree ?? []).flatMap((s) => s.groups.flatMap((g) => g.devices));
      const byName = (n) => devices.find((d) => d.name === n);
      const dns = byName(`${P}-DNS01`);
      c.vars.dnsDevice = dns?.id ?? "none";
      c.vars.dnsTarget = dns?.targetId ?? "none";
      c.vars.dnsPing = dns?.sensors.find((s) => s.type === "PING")?.id ?? "none";
      c.vars.dnsCpu = dns?.sensors.find((s) => s.type === "CPU")?.id ?? "none";
      c.vars.dnsResolve = dns?.sensors.find((s) => s.type === "DNS")?.id ?? "none";
      c.vars.dnsService = dns?.sensors.find((s) => s.type === "SERVICE")?.id ?? "none";
      const printer = devices.find((d) => d.kind === "PRINTER" && d.name === "HQ-LaserJet-1F");
      c.vars.printerDevice = printer?.id ?? "none";
      c.vars.printerTarget = printer?.targetId ?? "none";
      const ws = devices.find((d) => d.kind === "DEVICE");
      c.vars.wsDevice = ws?.id ?? "none";
      c.vars.wsTarget = ws?.targetId ?? "none";
      c.vars.wsPing = ws?.sensors.find((s) => s.type === "PING")?.id ?? "none";
      const fs = byName(`${P}-FS01`);
      c.vars.fsShares = fs?.sensors.find((s) => s.type === "SHARES")?.id ?? "none";
      c.vars.fsTarget = fs?.targetId ?? "none";
      const alerts = j?.alerts?.list ?? [];
      c.vars.wsusAlert = alerts.find((a) => /WSUS|Update/i.test(a.sensorName))?.id ?? first(alerts, (a) => a.targetKind === "RESOURCE")?.id ?? "none";
      c.vars.anyAlert = first(alerts, (a) => a.id !== c.vars.wsusAlert)?.id ?? "none";
      c.vars.recovered = (j?.recentOutages ?? [])[0]?.id ?? "none";
    },
  };
  const alertsAll = { group: "monitoring", method: "GET", path: "/monitoring/targets?alerts=all", ignore: maskMonitor };

  return [
    { group: "auth", method: "POST", path: "/auth/login", body: () => ({ username: "admin", password: ctx.adminPassword }) },

    // ── the first look: discovery already happened (baseline), the first polls classify everything ──
    refresh,
    dashboard,
    { group: "monitoring", method: "GET", path: "/monitoring/topology" },
    { group: "monitoring", method: "GET", path: "/monitoring/targets" },
    alertsAll,
    { group: "monitoring", method: "GET", path: "/monitoring/targets?alerts=ACTIVE", ignore: maskMonitor },
    { group: "monitoring", method: "GET", path: "/monitoring/targets?alerts=RECOVERED" },
    { group: "monitoring", method: "GET", path: () => `/monitoring/targets?deviceKind=RESOURCE&targetId=${v.dnsTarget}` },
    { group: "monitoring", method: "GET", path: () => `/monitoring/targets?deviceKind=RESOURCE&targetId=${v.fsTarget}` },
    { group: "monitoring", method: "GET", path: () => `/monitoring/targets?deviceKind=PRINTER&targetId=${v.printerTarget}` },
    { group: "monitoring", method: "GET", path: () => `/monitoring/targets?deviceKind=DEVICE&targetId=${v.wsTarget}` },
    { group: "monitoring", method: "GET", path: "/monitoring/targets?deviceKind=BOGUS&targetId=x" },
    { group: "monitoring", method: "GET", path: "/monitoring/targets?targetId=x" },
    { group: "monitoring", method: "GET", path: () => `/monitoring/sensors/${v.dnsPing}`, ignore: maskMonitor },
    { group: "monitoring", method: "GET", path: () => `/monitoring/sensors/${v.dnsService}?hours=1`, ignore: maskMonitor },
    { group: "monitoring", method: "GET", path: () => `/monitoring/sensors/${v.fsShares}?hours=abc`, ignore: maskMonitor },
    { group: "monitoring", method: "GET", path: () => `/monitoring/sensors/${v.wsPing}?hours=`, ignore: maskMonitor },

    // ── alerts: acknowledge, raise a ticket ──
    { group: "monitoring", method: "POST", path: "/monitoring", body: () => ({ action: "ack", alertId: v.wsusAlert, note: "  Looking into it  " }) },
    { group: "monitoring", method: "POST", path: "/monitoring", body: () => ({ action: "ack", alertId: v.wsusAlert }) },
    { group: "monitoring", method: "POST", path: "/monitoring", body: { action: "ack", alertId: "does-not-exist" } },
    { group: "monitoring", method: "POST", path: "/monitoring", body: { action: "ack" } },
    { group: "monitoring", method: "POST", path: "/monitoring", body: () => ({ action: "ticket", alertId: v.wsusAlert }), ignore: maskMonitor },
    { group: "monitoring", method: "POST", path: "/monitoring", body: () => ({ action: "ticket", alertId: v.wsusAlert }) },
    { group: "monitoring", method: "POST", path: "/monitoring", body: { action: "ticket", alertId: "does-not-exist" } },

    // ── faults appear and clear (each change followed by a forced poll) ──
    { group: "monitoring", method: "GET", path: "/infrastructure", ignore: () => null, capture: (c, j) => {
      const rs = j?.resources ?? [];
      const dns = rs.find((r) => r.name === `${P}-DNS01`);
      c.vars.dnsSvcId = dns?.services?.find((s) => s.name === "DNS")?.id ?? "none";
      const sw = rs.find((r) => r.name === "NorthYard-SW01");
      c.vars.northSwitch = sw?.id ?? "none";
    } },
    { group: "monitoring", method: "POST", path: "/infrastructure", body: () => ({ action: "stop", serviceId: v.dnsSvcId }), ignore: () => null },
    refresh,
    dashboard,
    { group: "monitoring", method: "GET", path: () => `/monitoring/sensors/${v.dnsResolve}`, ignore: maskMonitor },
    { group: "monitoring", method: "POST", path: "/infrastructure", body: () => ({ action: "start", serviceId: v.dnsSvcId }), ignore: () => null },
    refresh,
    dashboard,
    { group: "monitoring", method: "PATCH", path: () => `/network-resources/${v.northSwitch}`, body: { status: "Offline" }, ignore: () => null },
    // Once the switch is down, two people report problems that depend on it: monitoring correlates them into
    // a new major incident (createMonitoringIncident). Reported after the outage, so they never start out resolved (a
    // resolve-then-reopen would race legacy's heartbeat sweep between its status update and its audit record).
    { group: "monitoring", method: "GET", path: "/employees", ignore: () => null, capture: (c, j) => {
      const l = (j?.employees ?? []).filter((e) => e.adEnabled && e.employmentStatus === "ACTIVE");
      c.vars.reporters = [l[3]?.id ?? "none", l[7]?.id ?? "none"];
    } },
    ...[0, 1].map((i) => ({
      group: "monitoring", method: "POST", path: "/tickets", body: () => ({ type: "INC", shortDescription: `North Yard is unreachable (${i + 1})`, description: "Nothing at North Yard responds",
        category: "Network", priority: "P2", impact: "High", urgency: "High", requestingEmployeeId: v.reporters[i], resolutionCheck: `network_resource_online:${v.northSwitch}` }),
    })),
    refresh,
    dashboard,
    { group: "monitoring", method: "GET", path: "/major-incidents", ignore: (j) => maskMs(maskMonitor(j)) },
    { group: "monitoring", method: "GET", path: "/monitoring/topology" },
    { group: "monitoring", method: "PATCH", path: () => `/network-resources/${v.northSwitch}`, body: { status: "Online" }, ignore: () => null },
    refresh,
    { group: "monitoring", method: "GET", path: "/major-incidents", ignore: (j) => maskMs(maskMonitor(j)) },
    { group: "monitoring", method: "GET", path: "/monitoring/topology" },
    { group: "monitoring", method: "GET", path: "/printers", ignore: () => null, capture: (c, j) => (c.vars.printer = (j?.printers ?? []).find((p) => p.name === "HQ-LaserJet-1F")?.id ?? "none") },
    { group: "monitoring", method: "POST", path: () => `/printers/${v.printer}/actions`, body: { action: "set-offline" }, ignore: () => null },
    refresh,
    dashboard,
    { group: "monitoring", method: "POST", path: () => `/printers/${v.printer}/actions`, body: { action: "set-online" }, ignore: () => null },
    refresh,
    dashboard,
    alertsAll,
    { group: "monitoring", method: "POST", path: "/monitoring", body: () => ({ action: "ack", alertId: v.recovered }) },

    // ── configuration (administrators) ──
    { group: "monitoring", method: "POST", path: "/monitoring", body: () => ({ action: "thresholds", sensorId: v.dnsPing, warn: 50, crit: 10 }) },
    { group: "monitoring", method: "POST", path: "/monitoring", body: () => ({ action: "thresholds", sensorId: v.dnsPing, warn: "abc" }) },
    { group: "monitoring", method: "POST", path: "/monitoring", body: () => ({ action: "thresholds", sensorId: v.dnsCpu, warn: 150 }) },
    { group: "monitoring", method: "POST", path: "/monitoring", body: () => ({ action: "thresholds", sensorId: v.dnsCpu, warn: -1 }) },
    { group: "monitoring", method: "POST", path: "/monitoring", body: () => ({ action: "thresholds", sensorId: v.dnsService, warn: 1 }) },
    { group: "monitoring", method: "POST", path: "/monitoring", body: { action: "thresholds", sensorId: "does-not-exist", warn: 1 } },
    // A ping threshold below any real latency: the sensor goes Down on the forced poll (a real alert).
    { group: "monitoring", method: "POST", path: "/monitoring", body: () => ({ action: "thresholds", sensorId: v.dnsPing, warn: 0.01, crit: "0.02" }) },
    dashboard,
    { group: "monitoring", method: "POST", path: "/monitoring", body: () => ({ action: "thresholds", sensorId: v.dnsPing, warn: 100, crit: 500 }) },
    { group: "monitoring", method: "POST", path: "/monitoring", body: () => ({ action: "thresholds", sensorId: v.dnsCpu, warn: "", crit: null }) },
    { group: "monitoring", method: "POST", path: "/monitoring", body: () => ({ action: "pause", sensorId: v.dnsCpu, reason: "Patching" }) },
    { group: "monitoring", method: "POST", path: "/monitoring", body: () => ({ action: "pause", deviceId: v.printerDevice, reason: "  Moving floors  " }) },
    dashboard,
    { group: "monitoring", method: "POST", path: "/monitoring", body: () => ({ action: "resume", deviceId: v.printerDevice }) },
    { group: "monitoring", method: "POST", path: "/monitoring", body: () => ({ action: "resume", sensorId: v.dnsCpu }) },
    { group: "monitoring", method: "POST", path: "/monitoring", body: { action: "pause", sensorId: "does-not-exist" } },
    { group: "monitoring", method: "POST", path: "/monitoring", body: { action: "pause", deviceId: "does-not-exist" } },
    { group: "monitoring", method: "POST", path: "/monitoring", body: () => ({ action: "remove-sensor", sensorId: v.dnsResolve }) },
    { group: "monitoring", method: "POST", path: "/monitoring", body: () => ({ action: "remove-sensor", sensorId: v.dnsResolve }) },
    { group: "monitoring", method: "POST", path: "/monitoring", body: () => ({ action: "add-sensor", deviceId: v.dnsDevice, type: "DNS", target: "DNS" }) },
    { group: "monitoring", method: "POST", path: "/monitoring", body: () => ({ action: "add-sensor", deviceId: v.dnsDevice, type: "DNS", target: "DNS" }) },
    { group: "monitoring", method: "POST", path: "/monitoring", body: () => ({ action: "add-sensor", deviceId: v.dnsDevice, type: "PRINTER" }) },
    { group: "monitoring", method: "POST", path: "/monitoring", body: () => ({ action: "add-sensor", deviceId: v.wsDevice, type: "DISK" }) },
    { group: "monitoring", method: "POST", path: "/monitoring", body: { action: "add-sensor", deviceId: "does-not-exist", type: "PING" } },
    { group: "monitoring", method: "POST", path: "/monitoring", body: () => ({ action: "remove-device", deviceId: v.wsDevice }) },
    { group: "monitoring", method: "POST", path: "/monitoring", body: () => ({ action: "remove-device", deviceId: v.wsDevice }) },
    { group: "monitoring", method: "GET", path: "/monitoring/targets" },
    { group: "monitoring", method: "POST", path: "/monitoring", body: () => ({ action: "add-device", kind: "DEVICE", targetId: v.wsTarget }) },
    { group: "monitoring", method: "POST", path: "/monitoring", body: () => ({ action: "add-device", kind: "DEVICE", targetId: v.wsTarget }) },
    { group: "monitoring", method: "POST", path: "/monitoring", body: { action: "add-device", kind: "TOASTER", targetId: "x" } },
    { group: "monitoring", method: "POST", path: "/monitoring", body: { action: "add-device", kind: "PRINTER", targetId: "does-not-exist" } },
    { group: "monitoring", method: "POST", path: "/monitoring", body: { action: "add-device", kind: "DEVICE", targetId: "does-not-exist" } },
    { group: "monitoring", method: "POST", path: "/monitoring", body: { action: "discover" } },
    { group: "monitoring", method: "POST", path: "/monitoring", body: { action: "explode" } },
    { group: "monitoring", method: "POST", path: "/monitoring", body: {} },
    dashboard,
    alertsAll,
    { group: "monitoring", method: "GET", path: "/tickets?status=ALL&session=all", ignore: maskMonitor },
    { group: "monitoring", method: "GET", path: "/audit" },
  ];
}
