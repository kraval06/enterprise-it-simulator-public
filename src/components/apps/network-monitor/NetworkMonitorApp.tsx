"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Activity, AlertTriangle, BellOff, Check, ChevronDown, ChevronRight, Loader2, Network, Pause, Play, Plus, RefreshCw, Ticket, Trash2 } from "lucide-react";
import { useToastStore } from "@/store/toastStore";
import { useOperator } from "@/components/desktop/OperatorContext";

/**
 * Network Monitoring: sensors read live simulation state (monitoringService), so every
 * number here is a measurement of something real. Acknowledging an alert records who owns
 * it; only the next passing check recovers it.
 */

type Status = "UP" | "DOWN" | "WARNING" | "PAUSED" | "UNKNOWN";
interface Sensor { id: string; type: string; name: string; target: string | null; unit: string; status: Status; lastValue: number | null; lastValue2: number | null; message: string | null; warnThreshold: number | null; critThreshold: number | null; paused: boolean; lastCheckAt: string | null; lastUpAt: string | null; lastDownAt: string | null; statusSince: string; configurable: boolean }
interface Device { id: string; name: string; kind: string; targetId: string; groupName: string; site: string; paused: boolean; status: Status; counts: { up: number; down: number; warning: number; other: number }; sensors: Sensor[] }
interface Alert { id: string; sensorId: string; deviceName: string; sensorName: string; severity: string; status: string; message: string; diagnostic: string | null; startedAt: string; recoveredAt: string | null; acknowledgedAt: string | null; acknowledgedByName: string | null; ackNote: string | null; majorIncidentId: string | null; ticketId: string | null }
interface Dashboard {
  polledAt: string;
  totals: { devices: number; sensors: number; up: number; down: number; warning: number; paused: number; unknown: number };
  health: number;
  availability: number | null;
  alerts: { active: number; unacknowledged: number; list: Alert[] };
  recentOutages: Alert[];
  availabilityHistory: { at: string; availability: number | null }[];
  tree: { site: string; groups: { name: string; status: Status; devices: Device[] }[] }[];
}
interface SensorDetail {
  sensor: Sensor;
  device: { id: string; name: string; kind: string; groupName: string; site: string; paused: boolean };
  lastFailedCheck: string | null;
  samples: { at: string; value: number | null; value2: number | null; status: Status }[];
  events: Alert[];
  tickets: { id: string; number: string; status: string; shortDescription: string; majorIncidentId: string | null }[];
  incidents: { id: string; number: string; title: string; status: string; severity: string; startedAt: string }[];
}
interface TopoNode { id: string; kind: string; name: string; type: string; ip: string; parentId: string | null; status: Status; reachable: boolean; monitorId: string | null }
interface Topology { probe: string; nodes: TopoNode[]; links: { from: string; to: string; up: boolean }[] }

export const STATUS_STYLE: Record<Status, { dot: string; chip: string; label: string; stroke: string }> = {
  UP: { dot: "bg-emerald-500", chip: "bg-emerald-100 text-emerald-800", label: "Up", stroke: "#10b981" },
  DOWN: { dot: "bg-red-500", chip: "bg-red-100 text-red-800", label: "Down", stroke: "#ef4444" },
  WARNING: { dot: "bg-amber-400", chip: "bg-amber-100 text-amber-800", label: "Warning", stroke: "#f59e0b" },
  PAUSED: { dot: "bg-slate-400", chip: "bg-slate-200 text-slate-700", label: "Paused", stroke: "#94a3b8" },
  UNKNOWN: { dot: "bg-slate-300", chip: "bg-slate-100 text-slate-600", label: "Unknown", stroke: "#cbd5e1" },
};

const fmtTime = (iso: string | null) => (iso ? new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "—");
const ago = (iso: string | null) => {
  if (!iso) return "never";
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : s < 86400 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86400)}d ago`;
};
function reading(s: Pick<Sensor, "lastValue" | "lastValue2" | "unit" | "type">) {
  if (s.lastValue == null) return "—";
  const v = Math.round(s.lastValue * 10) / 10;
  if (s.type === "NIC" && s.lastValue2 != null) return `in ${v} / out ${Math.round(s.lastValue2 * 10) / 10} ${s.unit}`;
  if (s.type === "DHCP" && s.lastValue2 != null) return `${v}${s.unit} (${s.lastValue2} leases)`;
  return `${v} ${s.unit}`.trim();
}

function Dot({ status, size = 8 }: { status: Status; size?: number }) {
  return <span className={`inline-block shrink-0 rounded-full ${STATUS_STYLE[status].dot}`} style={{ width: size, height: size }} aria-label={STATUS_STYLE[status].label} />;
}
function Chip({ status }: { status: Status }) {
  return <span className={`rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase ${STATUS_STYLE[status].chip}`}>{STATUS_STYLE[status].label}</span>;
}

async function post(body: Record<string, unknown>) {
  const res = await fetch("/api/monitoring", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? "Request failed");
  return data;
}

type Tab = "overview" | "devices" | "topology" | "alerts";

export default function NetworkMonitorApp() {
  const op = useOperator();
  const admin = op.role === "ADMIN";
  const push = useToastStore((s) => s.push);
  const [tab, setTab] = useState<Tab>("overview");
  const [dash, setDash] = useState<Dashboard | null>(null);
  const [sensorId, setSensorId] = useState<string | null>(null);
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await fetch("/api/monitoring");
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      setDash(data);
      setError(null);
    } else setError(data.error ?? "Monitoring unavailable");
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- initial fetch, then a 10 s refresh
    load();
    const t = setInterval(load, 10_000);
    return () => clearInterval(t);
  }, [load]);

  const act = useCallback(
    async (body: Record<string, unknown>, ok: string) => {
      try {
        const r = await post(body);
        push("success", ok);
        await load();
        return r;
      } catch (e) {
        push("error", (e as Error).message);
        return null;
      }
    },
    [load, push]
  );

  const openSensor = (id: string) => {
    setSensorId(id);
    setTab("devices");
  };

  if (!dash) return <div className="flex h-full items-center justify-center text-sm text-slate-500">{error ?? <Loader2 className="h-5 w-5 animate-spin" />}</div>;

  return (
    <div className="flex h-full flex-col bg-slate-50 text-xs text-slate-800">
      <header className="flex flex-wrap items-center gap-2 border-b border-slate-200 bg-white px-3 py-2">
        <Activity className="h-4 w-4 text-sky-600" />
        <span className="text-sm font-semibold">Network Monitoring</span>
        <nav className="ml-3 flex gap-1" role="tablist">
          {(["overview", "devices", "topology", "alerts"] as Tab[]).map((t) => (
            <button key={t} role="tab" aria-selected={tab === t} onClick={() => setTab(t)} className={`rounded px-2.5 py-1 capitalize ${tab === t ? "bg-sky-600 text-white" : "text-slate-600 hover:bg-slate-100"}`}>
              {t === "alerts" ? `Alerts${dash.alerts.active ? ` (${dash.alerts.active})` : ""}` : t}
            </button>
          ))}
        </nav>
        <span className="ml-auto text-slate-400">Last poll {ago(dash.polledAt)}</span>
        <button onClick={load} className="rounded p-1 text-slate-500 hover:bg-slate-100" title="Refresh" aria-label="Refresh">
          <RefreshCw className="h-3.5 w-3.5" />
        </button>
      </header>
      <StatusBar dash={dash} />
      <div className="min-h-0 flex-1">
        {tab === "overview" && <Overview dash={dash} onSensor={openSensor} act={act} />}
        {tab === "devices" && <Devices dash={dash} admin={admin} sensorId={sensorId} setSensorId={setSensorId} deviceId={deviceId} setDeviceId={setDeviceId} act={act} reload={load} />}
        {tab === "topology" && <TopologyMap onDevice={(id) => { setDeviceId(id); setSensorId(null); setTab("devices"); }} />}
        {tab === "alerts" && <AlertsTab dash={dash} onSensor={openSensor} act={act} />}
      </div>
    </div>
  );
}

function StatusBar({ dash }: { dash: Dashboard }) {
  const t = dash.totals;
  const cells: [Status, number][] = [["UP", t.up], ["DOWN", t.down], ["WARNING", t.warning], ["PAUSED", t.paused], ["UNKNOWN", t.unknown]];
  return (
    <div className="flex flex-wrap items-stretch gap-2 border-b border-slate-200 bg-white px-3 py-2">
      <div className="rounded border border-slate-200 px-3 py-1.5">
        <p className="text-[10px] uppercase text-slate-500">Health</p>
        <p className={`text-lg font-semibold ${dash.health >= 98 ? "text-emerald-600" : dash.health >= 90 ? "text-amber-600" : "text-red-600"}`}>{dash.health}%</p>
      </div>
      <div className="rounded border border-slate-200 px-3 py-1.5">
        <p className="text-[10px] uppercase text-slate-500">Devices / sensors</p>
        <p className="text-lg font-semibold">
          {t.devices} <span className="text-slate-400">/</span> {t.sensors}
        </p>
      </div>
      {cells.map(([s, n]) => (
        <div key={s} className={`rounded px-3 py-1.5 ${STATUS_STYLE[s].chip}`}>
          <p className="text-[10px] uppercase">{STATUS_STYLE[s].label}</p>
          <p className="text-lg font-semibold">{n}</p>
        </div>
      ))}
      <div className={`rounded px-3 py-1.5 ${dash.alerts.unacknowledged ? "bg-red-600 text-white" : "bg-slate-100 text-slate-600"}`}>
        <p className="text-[10px] uppercase">Unacknowledged alarms</p>
        <p className="text-lg font-semibold">{dash.alerts.unacknowledged}</p>
      </div>
      <div className="rounded border border-slate-200 px-3 py-1.5">
        <p className="text-[10px] uppercase text-slate-500">Availability (6 h)</p>
        <p className="text-lg font-semibold">{dash.availability == null ? "—" : `${dash.availability}%`}</p>
      </div>
    </div>
  );
}

type Act = (body: Record<string, unknown>, ok: string) => Promise<unknown>;

function AlertRow({ a, onSensor, act }: { a: Alert; onSensor: (id: string) => void; act?: Act }) {
  const [note, setNote] = useState("");
  const [acking, setAcking] = useState(false);
  const sev: Status = a.status === "RECOVERED" ? "UP" : a.severity === "CRITICAL" ? "DOWN" : "WARNING";
  return (
    <li className="border-b border-slate-100 px-3 py-2">
      <div className="flex items-start gap-2">
        <Dot status={sev} size={10} />
        <div className="min-w-0 flex-1">
          <button onClick={() => onSensor(a.sensorId)} className="font-medium text-sky-700 hover:underline">
            {a.deviceName} · {a.sensorName}
          </button>
          <span className="ml-2 text-[10px] font-semibold uppercase text-slate-500">{a.status === "RECOVERED" ? "Recovered" : a.severity}</span>
          <p className="text-slate-700">{a.message}</p>
          {a.diagnostic && <p className="text-slate-500">{a.diagnostic}</p>}
          <p className="text-slate-400">
            Since {fmtTime(a.startedAt)}
            {a.recoveredAt && ` · recovered ${fmtTime(a.recoveredAt)}`}
            {a.acknowledgedAt && ` · acknowledged by ${a.acknowledgedByName} ${ago(a.acknowledgedAt)}${a.ackNote ? `: "${a.ackNote}"` : ""}`}
            {a.ticketId && " · ticket raised"}
            {a.majorIncidentId && " · linked to a major incident"}
          </p>
        </div>
        {act && a.status === "ACTIVE" && (
          <div className="flex shrink-0 flex-col items-end gap-1">
            {!a.acknowledgedAt &&
              (acking ? (
                <div className="flex gap-1">
                  <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note (optional)" className="w-36 rounded border border-slate-300 px-1.5 py-0.5" aria-label="Acknowledgement note" />
                  <button onClick={() => act({ action: "ack", alertId: a.id, note: note || null }, "Alert acknowledged. It stays active until the check passes.").then(() => setAcking(false))} className="rounded bg-sky-600 px-2 py-0.5 text-white">
                    OK
                  </button>
                </div>
              ) : (
                <button onClick={() => setAcking(true)} className="flex items-center gap-1 rounded border border-slate-300 px-2 py-0.5 hover:bg-slate-100">
                  <BellOff className="h-3 w-3" /> Acknowledge
                </button>
              ))}
            {!a.ticketId && (
              <button onClick={() => act({ action: "ticket", alertId: a.id }, "Incident ticket created from the alert.")} className="flex items-center gap-1 rounded border border-slate-300 px-2 py-0.5 hover:bg-slate-100">
                <Ticket className="h-3 w-3" /> Create incident
              </button>
            )}
          </div>
        )}
      </div>
    </li>
  );
}

function Overview({ dash, onSensor, act }: { dash: Dashboard; onSensor: (id: string) => void; act: Act }) {
  const problems = dash.tree.flatMap((s) => s.groups.flatMap((g) => g.devices.flatMap((d) => d.sensors.filter((x) => x.status === "DOWN" || x.status === "WARNING").map((x) => ({ d, x })))));
  return (
    <div className="mrta-scroll grid h-full grid-cols-1 gap-3 overflow-auto p-3 lg:grid-cols-2">
      <section className="rounded border border-slate-200 bg-white">
        <h3 className="border-b border-slate-200 px-3 py-2 font-semibold">Active alerts</h3>
        {dash.alerts.list.length ? (
          <ul>{dash.alerts.list.map((a) => <AlertRow key={a.id} a={a} onSensor={onSensor} act={act} />)}</ul>
        ) : (
          <p className="flex items-center gap-2 px-3 py-4 text-emerald-700">
            <Check className="h-4 w-4" /> No active alerts.
          </p>
        )}
      </section>
      <section className="rounded border border-slate-200 bg-white">
        <h3 className="border-b border-slate-200 px-3 py-2 font-semibold">Availability (ping sensors, 10-minute buckets)</h3>
        <AvailabilityChart points={dash.availabilityHistory} />
        <h3 className="border-y border-slate-200 px-3 py-2 font-semibold">Sensors not Up ({problems.length})</h3>
        <ul className="max-h-56 overflow-auto">
          {problems.map(({ d, x }) => (
            <li key={x.id} className="flex items-center gap-2 border-b border-slate-100 px-3 py-1.5">
              <Dot status={x.status} />
              <button onClick={() => onSensor(x.id)} className="text-sky-700 hover:underline">
                {d.name} · {x.name}
              </button>
              <span className="ml-auto truncate text-slate-500">{x.message ?? reading(x)}</span>
            </li>
          ))}
          {!problems.length && <li className="px-3 py-2 text-slate-500">Every sensor is Up, paused or not yet checked.</li>}
        </ul>
      </section>
      <section className="rounded border border-slate-200 bg-white lg:col-span-2">
        <h3 className="border-b border-slate-200 px-3 py-2 font-semibold">Recent outages (recovered)</h3>
        {dash.recentOutages.length ? <ul>{dash.recentOutages.map((a) => <AlertRow key={a.id} a={a} onSensor={onSensor} />)}</ul> : <p className="px-3 py-3 text-slate-500">No outages recorded in the retention window.</p>}
      </section>
    </div>
  );
}

function AvailabilityChart({ points }: { points: { at: string; availability: number | null }[] }) {
  const W = 560, H = 90;
  if (!points.length) return <p className="px-3 py-3 text-slate-500">No samples yet.</p>;
  const step = W / Math.max(1, points.length);
  return (
    <svg viewBox={`0 0 ${W} ${H + 16}`} className="w-full" role="img" aria-label="Availability history">
      {points.map((p, i) => {
        const v = p.availability;
        const h = v == null ? 0 : (v / 100) * H;
        const color = v == null ? "#e2e8f0" : v >= 99 ? "#10b981" : v >= 90 ? "#f59e0b" : "#ef4444";
        return (
          <rect key={p.at} x={i * step + 1} y={H - h} width={Math.max(1, step - 2)} height={v == null ? 2 : Math.max(2, h)} fill={color}>
            <title>{`${new Date(p.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}: ${v == null ? "no data" : `${v}%`}`}</title>
          </rect>
        );
      })}
      <text x={0} y={H + 12} fontSize={9} fill="#64748b">
        {new Date(points[0].at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
      </text>
      <text x={W} y={H + 12} fontSize={9} fill="#64748b" textAnchor="end">
        now
      </text>
    </svg>
  );
}

function AlertsTab({ dash, onSensor, act }: { dash: Dashboard; onSensor: (id: string) => void; act: Act }) {
  const [filter, setFilter] = useState<"ACTIVE" | "all">("ACTIVE");
  const [history, setHistory] = useState<Alert[] | null>(null);
  useEffect(() => {
    if (filter === "ACTIVE") return;
    let live = true;
    fetch("/api/monitoring/targets?alerts=all")
      .then((r) => r.json())
      .then((d) => live && setHistory(d.alerts ?? []));
    return () => {
      live = false;
    };
  }, [filter, dash.polledAt]);
  const list = filter === "ACTIVE" ? dash.alerts.list : (history ?? []);
  return (
    <div className="flex h-full flex-col">
      <div className="flex gap-2 border-b border-slate-200 bg-white px-3 py-2">
        <button onClick={() => setFilter("ACTIVE")} className={`rounded px-2 py-0.5 ${filter === "ACTIVE" ? "bg-slate-800 text-white" : "bg-slate-100"}`}>
          Active ({dash.alerts.active})
        </button>
        <button onClick={() => setFilter("all")} className={`rounded px-2 py-0.5 ${filter === "all" ? "bg-slate-800 text-white" : "bg-slate-100"}`}>
          History
        </button>
        <span className="ml-auto self-center text-slate-500">Acknowledging records ownership; the alert recovers only when the next check passes.</span>
      </div>
      <ul className="mrta-scroll flex-1 overflow-auto bg-white">
        {list.map((a) => <AlertRow key={a.id} a={a} onSensor={onSensor} act={act} />)}
        {!list.length && <li className="px-3 py-4 text-slate-500">{filter === "ACTIVE" ? "No active alerts." : history ? "No alerts recorded." : "Loading…"}</li>}
      </ul>
    </div>
  );
}

// ── Devices: tree + device / sensor detail ─────────────────────────────────────────

function Devices(props: { dash: Dashboard; admin: boolean; sensorId: string | null; setSensorId: (id: string | null) => void; deviceId: string | null; setDeviceId: (id: string | null) => void; act: Act; reload: () => Promise<void> }) {
  const { dash, admin, sensorId, setSensorId, deviceId, setDeviceId, act } = props;
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({ Workstations: true });
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState(false);
  const allDevices = useMemo(() => dash.tree.flatMap((s) => s.groups.flatMap((g) => g.devices)), [dash]);
  // A deviceId from the topology map may be a monitor-device id.
  const device = allDevices.find((d) => d.id === deviceId) ?? (sensorId ? allDevices.find((d) => d.sensors.some((s) => s.id === sensorId)) : undefined);
  const q = query.trim().toLowerCase();
  const toggle = (k: string) => setCollapsed((c) => ({ ...c, [k]: !(c[k] ?? false) }));
  return (
    <div className="flex h-full">
      <aside className="mrta-scroll w-72 shrink-0 overflow-auto border-r border-slate-200 bg-white">
        <div className="sticky top-0 flex gap-1 border-b border-slate-200 bg-white p-2">
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Filter devices" className="min-w-0 flex-1 rounded border border-slate-300 px-2 py-1" aria-label="Filter devices" />
          {admin && (
            <button onClick={() => setAdding(true)} className="rounded border border-slate-300 px-1.5 hover:bg-slate-100" title="Add monitored device" aria-label="Add monitored device">
              <Plus className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
        <div className="px-2 py-1 font-semibold text-slate-600">
          <Network className="mr-1 inline h-3.5 w-3.5" />
          Organization
        </div>
        {dash.tree.map((site) => (
          <div key={site.site}>
            <button onClick={() => toggle(`site:${site.site}`)} className="flex w-full items-center gap-1 px-3 py-1 font-medium hover:bg-slate-50">
              {collapsed[`site:${site.site}`] ? <ChevronRight className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
              <Dot status={worstOf(site.groups.map((g) => g.status))} /> {site.site}
            </button>
            {!collapsed[`site:${site.site}`] &&
              site.groups.map((g) => {
                const key = `${site.site}:${g.name}`;
                const shown = g.devices.filter((d) => !q || d.name.toLowerCase().includes(q));
                if (q && !shown.length) return null;
                const closed = !q && (collapsed[key] ?? collapsed[g.name] ?? false);
                return (
                  <div key={key}>
                    <button onClick={() => setCollapsed((c) => ({ ...c, [key]: !closed }))} className="flex w-full items-center gap-1 py-1 pl-6 pr-2 hover:bg-slate-50">
                      {closed ? <ChevronRight className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
                      <Dot status={g.status} /> {g.name} <span className="ml-auto text-slate-400">{g.devices.length}</span>
                    </button>
                    {!closed &&
                      shown.map((d) => (
                        <button key={d.id} onClick={() => { setDeviceId(d.id); setSensorId(null); }} className={`flex w-full items-center gap-1.5 py-1 pl-11 pr-2 text-left hover:bg-sky-50 ${device?.id === d.id ? "bg-sky-100" : ""}`}>
                          <Dot status={d.status} /> <span className="truncate">{d.name}</span>
                          {d.counts.down > 0 && <span className="ml-auto rounded bg-red-500 px-1 text-[10px] text-white">{d.counts.down}</span>}
                          {d.counts.warning > 0 && <span className={`${d.counts.down ? "" : "ml-auto"} rounded bg-amber-400 px-1 text-[10px]`}>{d.counts.warning}</span>}
                        </button>
                      ))}
                  </div>
                );
              })}
          </div>
        ))}
      </aside>
      <main className="mrta-scroll min-w-0 flex-1 overflow-auto p-3">
        {adding && <AddDevice onClose={() => setAdding(false)} act={act} />}
        {sensorId ? (
          <SensorView key={sensorId} sensorId={sensorId} admin={admin} act={act} polledAt={dash.polledAt} onBack={() => setSensorId(null)} />
        ) : device ? (
          <DeviceView device={device} admin={admin} act={act} onSensor={setSensorId} onRemoved={() => setDeviceId(null)} />
        ) : (
          <p className="text-slate-500">Select a device in the tree to see its sensors.</p>
        )}
      </main>
    </div>
  );
}

const ORDER: Status[] = ["DOWN", "WARNING", "UNKNOWN", "PAUSED", "UP"];
function worstOf(list: Status[]): Status {
  for (const s of ORDER) if (list.includes(s)) return s === "PAUSED" && list.some((x) => x === "UP") ? "UP" : s;
  return "UNKNOWN";
}

function DeviceView({ device, admin, act, onSensor, onRemoved }: { device: Device; admin: boolean; act: Act; onSensor: (id: string) => void; onRemoved: () => void }) {
  const [options, setOptions] = useState<{ type: string; name: string; target?: string | null }[] | null>(null);
  const loadOptions = async () => {
    const r = await fetch(`/api/monitoring/targets?deviceKind=${device.kind}&targetId=${device.targetId}`);
    const d = await r.json();
    const have = new Set(device.sensors.map((s) => `${s.type}:${s.target ?? ""}`));
    setOptions((d.sensors ?? []).filter((s: { type: string; target?: string | null }) => !have.has(`${s.type}:${s.target ?? ""}`)));
  };
  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <Dot status={device.status} size={12} />
        <h2 className="text-base font-semibold">{device.name}</h2>
        <Chip status={device.status} />
        <span className="text-slate-500">
          {device.site} › {device.groupName}
        </span>
        {admin && (
          <div className="ml-auto flex gap-1">
            <button onClick={() => act({ action: device.paused ? "resume" : "pause", deviceId: device.id }, device.paused ? "Monitoring resumed." : "Monitoring paused.")} className="flex items-center gap-1 rounded border border-slate-300 px-2 py-1 hover:bg-slate-100">
              {device.paused ? <Play className="h-3 w-3" /> : <Pause className="h-3 w-3" />} {device.paused ? "Resume" : "Pause"}
            </button>
            <button onClick={loadOptions} className="flex items-center gap-1 rounded border border-slate-300 px-2 py-1 hover:bg-slate-100">
              <Plus className="h-3 w-3" /> Add sensor
            </button>
            <button
              onClick={() => {
                if (confirm(`Stop monitoring ${device.name}? Its sensor history is removed; the device itself is not changed.`)) act({ action: "remove-device", deviceId: device.id }, `${device.name} is no longer monitored.`).then((r) => r && onRemoved());
              }}
              className="flex items-center gap-1 rounded border border-red-300 px-2 py-1 text-red-700 hover:bg-red-50"
            >
              <Trash2 className="h-3 w-3" /> Remove monitoring
            </button>
          </div>
        )}
      </div>
      {options && (
        <div className="mb-2 rounded border border-sky-200 bg-sky-50 p-2">
          <p className="mb-1 font-medium">Sensors this device supports</p>
          {options.length ? (
            <div className="flex flex-wrap gap-1">
              {options.map((o) => (
                <button key={`${o.type}:${o.target ?? ""}`} onClick={() => act({ action: "add-sensor", deviceId: device.id, type: o.type, target: o.target ?? null }, `${o.name} added.`).then(() => setOptions(null))} className="rounded border border-sky-300 bg-white px-2 py-0.5 hover:bg-sky-100">
                  + {o.name}
                </button>
              ))}
            </div>
          ) : (
            <p className="text-slate-500">Every supported sensor is already added.</p>
          )}
          <button onClick={() => setOptions(null)} className="mt-1 text-slate-500 underline">
            Close
          </button>
        </div>
      )}
      <table className="w-full border-collapse bg-white">
        <thead className="bg-slate-100 text-left text-slate-600">
          <tr>
            <th className="px-2 py-1.5 font-medium">Sensor</th>
            <th className="px-2 py-1.5 font-medium">Status</th>
            <th className="px-2 py-1.5 font-medium">Last value</th>
            <th className="px-2 py-1.5 font-medium">Message</th>
            <th className="px-2 py-1.5 font-medium">Last check</th>
          </tr>
        </thead>
        <tbody>
          {device.sensors.map((s) => (
            <tr key={s.id} onClick={() => onSensor(s.id)} className="cursor-pointer border-b border-slate-100 hover:bg-sky-50">
              <td className="px-2 py-1.5 font-medium text-sky-700">{s.name}</td>
              <td className="px-2 py-1.5"><Chip status={s.status} /></td>
              <td className="px-2 py-1.5">{reading(s)}</td>
              <td className="max-w-xs truncate px-2 py-1.5 text-slate-500">{s.message ?? ""}</td>
              <td className="px-2 py-1.5 text-slate-500">{ago(s.lastCheckAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function SensorView({ sensorId, admin, act, polledAt, onBack }: { sensorId: string; admin: boolean; act: Act; polledAt: string; onBack: () => void }) {
  const [hours, setHours] = useState(1);
  const [d, setD] = useState<SensorDetail | null>(null);
  const [warn, setWarn] = useState("");
  const [crit, setCrit] = useState("");
  const load = useCallback(async () => {
    const r = await fetch(`/api/monitoring/sensors/${sensorId}?hours=${hours}`);
    if (r.ok) {
      const data: SensorDetail = await r.json();
      setD(data);
      return data;
    }
    return null;
  }, [sensorId, hours]);
  const thresholdsLoaded = useRef(false);
  useEffect(() => {
    let live = true;
    // Refreshes with the dashboard (polledAt). The threshold fields are filled once per
    // sensor (this view is keyed by sensor), so a refresh never overwrites an edit.
    // eslint-disable-next-line react-hooks/set-state-in-effect -- fetch, then sync form fields once
    load().then((data) => {
      if (live && data && !thresholdsLoaded.current) {
        thresholdsLoaded.current = true;
        setWarn(data.sensor.warnThreshold?.toString() ?? "");
        setCrit(data.sensor.critThreshold?.toString() ?? "");
      }
    });
    return () => {
      live = false;
    };
  }, [load, polledAt]);
  if (!d) return <Loader2 className="h-4 w-4 animate-spin text-slate-400" />;
  const s = d.sensor;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <button onClick={onBack} className="text-sky-700 hover:underline">
          ← {d.device.name}
        </button>
        <h2 className="text-base font-semibold">{s.name}</h2>
        <Chip status={s.status} />
        {admin && (
          <button onClick={() => act({ action: s.paused ? "resume" : "pause", sensorId: s.id }, s.paused ? "Sensor resumed." : "Sensor paused.").then(load)} className="ml-auto flex items-center gap-1 rounded border border-slate-300 px-2 py-1 hover:bg-slate-100">
            {s.paused ? <Play className="h-3 w-3" /> : <Pause className="h-3 w-3" />} {s.paused ? "Resume" : "Pause"}
          </button>
        )}
        {admin && (
          <button onClick={() => confirm(`Remove the ${s.name} sensor?`) && act({ action: "remove-sensor", sensorId: s.id }, "Sensor removed.").then(onBack)} className={`${admin ? "" : "ml-auto"} flex items-center gap-1 rounded border border-red-300 px-2 py-1 text-red-700 hover:bg-red-50`}>
            <Trash2 className="h-3 w-3" /> Remove
          </button>
        )}
      </div>
      <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
        <Field label="Current reading" value={reading(s)} />
        <Field label="Status since" value={fmtTime(s.statusSince)} />
        <Field label="Last successful check" value={fmtTime(s.lastUpAt)} />
        <Field label="Last failed check" value={fmtTime(d.lastFailedCheck)} />
      </div>
      {s.message && (
        <p className={`rounded px-2 py-1.5 ${STATUS_STYLE[s.status].chip}`}>
          <AlertTriangle className="mr-1 inline h-3.5 w-3.5" />
          {s.message}
        </p>
      )}
      <section className="rounded border border-slate-200 bg-white p-2">
        <div className="mb-1 flex items-center gap-2">
          <span className="font-semibold">History</span>
          {[1, 3, 6].map((h) => (
            <button key={h} onClick={() => setHours(h)} className={`rounded px-1.5 py-0.5 ${hours === h ? "bg-slate-800 text-white" : "bg-slate-100"}`}>
              {h} h
            </button>
          ))}
          <span className="ml-auto text-slate-400">One sample a minute, kept 6 hours</span>
        </div>
        <SensorGraph samples={d.samples} unit={s.unit} warn={s.warnThreshold} crit={s.critThreshold} two={s.type === "NIC"} />
      </section>
      {s.configurable && (
        <section className="rounded border border-slate-200 bg-white p-2">
          <p className="mb-1 font-semibold">Thresholds ({s.unit})</p>
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex flex-col">
              Warning
              <input value={warn} onChange={(e) => setWarn(e.target.value)} disabled={!admin} inputMode="decimal" className="w-24 rounded border border-slate-300 px-1.5 py-0.5 disabled:bg-slate-100" />
            </label>
            <label className="flex flex-col">
              Critical
              <input value={crit} onChange={(e) => setCrit(e.target.value)} disabled={!admin} inputMode="decimal" className="w-24 rounded border border-slate-300 px-1.5 py-0.5 disabled:bg-slate-100" />
            </label>
            {admin ? (
              <button onClick={() => act({ action: "thresholds", sensorId: s.id, warn, crit }, "Thresholds saved; the next check uses them.").then(load)} className="rounded bg-sky-600 px-3 py-1 text-white">
                Save
              </button>
            ) : (
              <span className="text-slate-500">Only administrators change thresholds.</span>
            )}
          </div>
        </section>
      )}
      <div className="grid gap-3 md:grid-cols-2">
        <section className="rounded border border-slate-200 bg-white">
          <p className="border-b border-slate-200 px-2 py-1.5 font-semibold">Alert events</p>
          <ul>
            {d.events.map((a) => (
              <li key={a.id} className="border-b border-slate-100 px-2 py-1.5">
                <span className="font-medium">{a.status === "RECOVERED" ? "Recovered" : a.severity}</span> · {fmtTime(a.startedAt)}
                {a.recoveredAt && ` → ${fmtTime(a.recoveredAt)}`}
                <p className="text-slate-500">{a.message}</p>
                {a.acknowledgedByName && <p className="text-slate-400">Acknowledged by {a.acknowledgedByName}</p>}
              </li>
            ))}
            {!d.events.length && <li className="px-2 py-2 text-slate-500">No alerts for this sensor.</li>}
          </ul>
        </section>
        <section className="rounded border border-slate-200 bg-white">
          <p className="border-b border-slate-200 px-2 py-1.5 font-semibold">Related tickets and incidents</p>
          <ul>
            {d.incidents.map((i) => (
              <li key={i.id} className="border-b border-slate-100 px-2 py-1.5">
                <span className="font-medium text-red-700">{i.number}</span> {i.title} <span className="text-slate-400">({i.status.toLowerCase()}, {i.severity})</span>
              </li>
            ))}
            {d.tickets.map((t) => (
              <li key={t.id} className="border-b border-slate-100 px-2 py-1.5">
                <span className="font-medium">{t.number}</span> {t.shortDescription} <span className="text-slate-400">({t.status.toLowerCase().replaceAll("_", " ")})</span>
              </li>
            ))}
            {!d.tickets.length && !d.incidents.length && <li className="px-2 py-2 text-slate-500">No open tickets depend on this device.</li>}
          </ul>
        </section>
      </div>
    </div>
  );
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded border border-slate-200 bg-white px-2 py-1.5">
      <p className="text-[10px] uppercase text-slate-500">{label}</p>
      <p className="font-medium">{value}</p>
    </div>
  );
}

function SensorGraph({ samples, unit, warn, crit, two }: { samples: SensorDetail["samples"]; unit: string; warn: number | null; crit: number | null; two: boolean }) {
  const W = 640, H = 140, P = 28;
  const vals = samples.flatMap((s) => [s.value, two ? s.value2 : null]).filter((v): v is number => v != null);
  if (!samples.length) return <p className="py-6 text-center text-slate-500">No samples in this range yet.</p>;
  const max = Math.max(1, ...vals, ...(warn != null ? [warn] : []), ...(crit != null && crit < Math.max(...vals, 1) * 2 ? [crit] : []));
  const t0 = new Date(samples[0].at).getTime();
  const t1 = Math.max(t0 + 60_000, new Date(samples[samples.length - 1].at).getTime());
  const x = (iso: string) => P + ((new Date(iso).getTime() - t0) / (t1 - t0)) * (W - P - 4);
  const y = (v: number) => 4 + (1 - v / max) * (H - 8);
  const line = (pick: (s: SensorDetail["samples"][number]) => number | null) => {
    let d = "";
    let pen = false;
    for (const s of samples) {
      const v = pick(s);
      if (v == null) {
        pen = false;
        continue;
      }
      d += `${pen ? "L" : "M"}${x(s.at).toFixed(1)},${y(v).toFixed(1)}`;
      pen = true;
    }
    return d;
  };
  return (
    <svg viewBox={`0 0 ${W} ${H + 18}`} className="w-full" role="img" aria-label="Sensor history graph">
      {/* Down / warning periods shaded behind the line */}
      {samples.map((s, i) =>
        s.status === "DOWN" || s.status === "WARNING" ? <rect key={s.at} x={x(s.at)} y={4} width={Math.max(2, (i + 1 < samples.length ? x(samples[i + 1].at) : W - 4) - x(s.at))} height={H - 8} fill={s.status === "DOWN" ? "#fee2e2" : "#fef3c7"} /> : null
      )}
      <line x1={P} x2={W - 4} y1={H - 4} y2={H - 4} stroke="#cbd5e1" />
      <text x={2} y={10} fontSize={9} fill="#64748b">{`${Math.round(max)} ${unit}`}</text>
      <text x={2} y={H - 4} fontSize={9} fill="#64748b">0</text>
      {warn != null && warn <= max && <line x1={P} x2={W - 4} y1={y(warn)} y2={y(warn)} stroke="#f59e0b" strokeDasharray="4 3" />}
      {crit != null && crit <= max && <line x1={P} x2={W - 4} y1={y(crit)} y2={y(crit)} stroke="#ef4444" strokeDasharray="4 3" />}
      <path d={line((s) => s.value)} fill="none" stroke="#0284c7" strokeWidth={1.6} />
      {two && <path d={line((s) => s.value2)} fill="none" stroke="#7c3aed" strokeWidth={1.4} />}
      <text x={P} y={H + 14} fontSize={9} fill="#64748b">{new Date(t0).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</text>
      <text x={W - 4} y={H + 14} fontSize={9} fill="#64748b" textAnchor="end">{new Date(t1).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</text>
      {two && <text x={W / 2} y={H + 14} fontSize={9} fill="#64748b" textAnchor="middle">blue: in · purple: out</text>}
    </svg>
  );
}

function AddDevice({ onClose, act }: { onClose: () => void; act: Act }) {
  const [targets, setTargets] = useState<{ kind: string; id: string; name: string; detail: string }[] | null>(null);
  const [q, setQ] = useState("");
  useEffect(() => {
    fetch("/api/monitoring/targets")
      .then((r) => r.json())
      .then((d) => setTargets(d.targets ?? []));
  }, []);
  const list = (targets ?? []).filter((t) => !q || t.name.toLowerCase().includes(q.toLowerCase())).slice(0, 60);
  return (
    <div className="mb-3 rounded border border-sky-200 bg-sky-50 p-2">
      <div className="mb-1 flex items-center gap-2">
        <p className="font-semibold">Add a device to monitoring</p>
        <button onClick={() => act({ action: "discover" }, "Auto-discovery finished.").then(onClose)} className="rounded border border-slate-300 bg-white px-2 py-0.5 hover:bg-slate-100">
          Auto-discover everything
        </button>
        <button onClick={onClose} className="ml-auto text-slate-500 underline">
          Close
        </button>
      </div>
      <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search unmonitored devices" className="mb-1 w-full rounded border border-slate-300 px-2 py-1" aria-label="Search unmonitored devices" />
      {!targets ? (
        <Loader2 className="h-4 w-4 animate-spin" />
      ) : list.length ? (
        <ul className="max-h-48 overflow-auto rounded border border-slate-200 bg-white">
          {list.map((t) => (
            <li key={`${t.kind}:${t.id}`} className="flex items-center gap-2 border-b border-slate-100 px-2 py-1">
              <span className="font-medium">{t.name}</span>
              <span className="text-slate-500">{t.detail}</span>
              <button onClick={() => act({ action: "add-device", kind: t.kind, targetId: t.id }, `${t.name} is now monitored.`).then((r) => r && setTargets((x) => x?.filter((y) => y.id !== t.id) ?? null))} className="ml-auto rounded bg-sky-600 px-2 py-0.5 text-white">
                Add
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-slate-500">Everything is already monitored.</p>
      )}
    </div>
  );
}

// ── Topology map ──────────────────────────────────────────────────────────────────

function TopologyMap({ onDevice }: { onDevice: (monitorDeviceId: string) => void }) {
  const [topo, setTopo] = useState<Topology | null>(null);
  const [hover, setHover] = useState<TopoNode | null>(null);
  useEffect(() => {
    let live = true;
    const load = () =>
      fetch("/api/monitoring/topology")
        .then((r) => r.json())
        .then((d) => live && setTopo(d));
    load();
    const t = setInterval(load, 10_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, []);
  const layout = useMemo(() => {
    if (!topo) return null;
    const children = new Map<string | null, TopoNode[]>();
    const ids = new Set(topo.nodes.map((n) => n.id));
    for (const n of topo.nodes) {
      const p = n.parentId && ids.has(n.parentId) ? n.parentId : null;
      children.set(p, [...(children.get(p) ?? []), n]);
    }
    // Tidy tree: leaves get consecutive columns, parents sit over their children.
    const pos = new Map<string, { x: number; y: number }>();
    let col = 0;
    let depthMax = 0;
    const place = (n: TopoNode, depth: number): number => {
      depthMax = Math.max(depthMax, depth);
      const kids = (children.get(n.id) ?? []).sort((a, b) => a.name.localeCompare(b.name));
      let x: number;
      if (!kids.length) x = col++;
      else {
        const xs = kids.map((k) => place(k, depth + 1));
        x = (xs[0] + xs[xs.length - 1]) / 2;
      }
      pos.set(n.id, { x, y: depth });
      return x;
    };
    for (const r of (children.get(null) ?? []).sort((a, b) => (b.type === "ROUTER" ? 1 : 0) - (a.type === "ROUTER" ? 1 : 0) || a.name.localeCompare(b.name))) place(r, 0);
    return { pos, cols: Math.max(1, col), rows: depthMax + 1 };
  }, [topo]);
  if (!topo || !layout) return <div className="flex h-full items-center justify-center"><Loader2 className="h-5 w-5 animate-spin text-slate-400" /></div>;
  const CW = 92, RH = 92;
  const W = layout.cols * CW + 40, H = layout.rows * RH + 30;
  const at = (id: string) => {
    const p = layout.pos.get(id)!;
    return { x: 20 + p.x * CW + CW / 2, y: 24 + p.y * RH };
  };
  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center gap-3 border-b border-slate-200 bg-white px-3 py-1.5">
        {(["UP", "WARNING", "DOWN", "PAUSED"] as Status[]).map((s) => (
          <span key={s} className="flex items-center gap-1">
            <Dot status={s} /> {STATUS_STYLE[s].label}
          </span>
        ))}
        <span className="flex items-center gap-1">
          <span className="inline-block h-0.5 w-5 bg-red-500" style={{ backgroundImage: "repeating-linear-gradient(90deg,#ef4444 0 4px,transparent 4px 7px)" }} /> path down
        </span>
        <span className="ml-auto text-slate-500">{hover ? `${hover.name} · ${hover.type.replaceAll("_", " ").toLowerCase()} · ${hover.ip || "—"} · ${STATUS_STYLE[hover.status].label}${hover.reachable ? "" : " · unreachable from the monitoring probe"}` : `Probe: ${topo.probe}. Click a device for its sensors.`}</span>
      </div>
      <div className="mrta-scroll min-h-0 flex-1 overflow-auto bg-white">
        <svg width={W} height={H} role="img" aria-label="Network topology">
          {topo.links.map((l) => {
            const a = at(l.from), b = at(l.to);
            return <path key={`${l.from}-${l.to}`} d={`M${a.x},${a.y + 14} C${a.x},${(a.y + b.y) / 2} ${b.x},${(a.y + b.y) / 2} ${b.x},${b.y - 14}`} fill="none" stroke={l.up ? "#94a3b8" : "#ef4444"} strokeWidth={l.up ? 1.2 : 2} strokeDasharray={l.up ? undefined : "5 4"} />;
          })}
          {topo.nodes.map((n) => {
            const p = at(n.id);
            const st = STATUS_STYLE[n.status];
            const clickable = !!n.monitorId;
            return (
              <g key={n.id} transform={`translate(${p.x},${p.y})`} onMouseEnter={() => setHover(n)} onMouseLeave={() => setHover(null)} onClick={() => n.monitorId && onDevice(n.monitorId)} style={{ cursor: clickable ? "pointer" : "default" }}>
                <rect x={-38} y={-14} width={76} height={28} rx={n.kind === "ENDPOINTS" ? 14 : 4} fill="#fff" stroke={st.stroke} strokeWidth={2} />
                <circle cx={-30} cy={0} r={4} fill={st.stroke} />
                <text x={-22} y={-2} fontSize={8.5} fill="#0f172a">{n.name.length > 13 ? `${n.name.slice(0, 12)}…` : n.name}</text>
                <text x={-22} y={8} fontSize={7.5} fill="#64748b">{n.type.replaceAll("_", " ").toLowerCase().slice(0, 14)}</text>
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
}
