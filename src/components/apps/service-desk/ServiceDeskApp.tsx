"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Search, Plus, RotateCcw, Pause, Play, Timer, Archive } from "lucide-react";
import type { TicketListItem } from "./types";
import TicketDetail from "./TicketDetail";
import MajorIncidentsPanel from "./MajorIncidentsPanel";
import RepairsPanel, { PartsPanel } from "./RepairsPanel";
import NewTicketModal from "./NewTicketModal";
import RestartSimulationDialog from "./RestartSimulationDialog";
import ContextMenu from "@/components/shared/ContextMenu";
import { useOperator } from "@/components/desktop/OperatorContext";
import { useToastStore } from "@/store/toastStore";
import { STATUS_ORDER, STATUS_LABELS, QUEUE_FILTERS, type TicketStatusValue } from "@/lib/ticketOrdering";
import { DIFFICULTY_LABELS } from "@/lib/workload";
import type { SimulationStatus } from "@/lib/client/simulationTypes";

const STATUS_STYLES: Record<TicketStatusValue, string> = {
  NEW: "bg-slate-200 text-slate-700",
  ASSIGNED: "bg-blue-100 text-blue-700",
  REOPENED: "bg-red-100 text-red-700",
  IN_PROGRESS: "bg-indigo-100 text-indigo-700",
  RESOLVED: "bg-emerald-100 text-emerald-700",
  PENDING_USER: "bg-amber-100 text-amber-700",
  PENDING_APPROVAL: "bg-violet-100 text-violet-700",
  PENDING_VENDOR: "bg-amber-100 text-amber-700",
  CLOSED: "bg-slate-100 text-slate-500",
};

const PRIORITY_STYLES: Record<string, string> = {
  P1: "bg-red-600 text-white",
  P2: "bg-orange-500 text-white",
  P3: "bg-amber-400 text-slate-900",
  P4: "bg-slate-300 text-slate-800",
};

const CATEGORIES = [
  "Account Management",
  "Active Directory",
  "File Services",
  "Hardware",
  "Identity",
  "Intune",
  "Network",
  "Networking",
  "Printers",
  "Security",
  "Software",
  "Windows",
];

/** Ticks once a second so countdowns re-render. */
function useNow(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

function mmss(ms: number) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export default function ServiceDeskApp() {
  const [tickets, setTickets] = useState<TicketListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  // "" = the default queue: every ticket that isn't Closed (sorted Open → … → Closed).
  const [statusFilter, setStatusFilter] = useState<string>(QUEUE_FILTERS.DEFAULT);
  const [priorityFilter, setPriorityFilter] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("");
  const [assigneeFilter, setAssigneeFilter] = useState("");
  const [sessionScope, setSessionScope] = useState<"current" | "all">("current");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [view, setView] = useState<"tickets" | "incidents" | "repairs" | "parts">("tickets");
  const [incidentId, setIncidentId] = useState<string | null>(null);
  const [workOrderId, setWorkOrderId] = useState<string | null>(null);
  const [openIncidents, setOpenIncidents] = useState(0);
  const [showNew, setShowNew] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number; ticket: TicketListItem } | null>(null);
  const [simulation, setSimulation] = useState<SimulationStatus | null>(null);
  const [showRestart, setShowRestart] = useState(false);
  const operator = useOperator();
  const push = useToastStore((s) => s.push);
  const isAdmin = operator.role === "ADMIN";
  const session = simulation?.session ?? null;
  const now = useNow(true);

  const loadSimulation = useCallback(async () => {
    // Polled: a dropped request just waits for the next tick.
    const res = await fetch("/api/simulation").catch(() => null);
    if (res?.ok) setSimulation(await res.json());
    const inc = await fetch("/api/major-incidents").catch(() => null);
    if (inc?.ok) setOpenIncidents(((await inc.json()).incidents as { status: string }[]).filter((i) => !["RESOLVED", "CLOSED"].includes(i.status)).length);
  }, []);

  const load = useCallback(async () => {
    const params = new URLSearchParams();
    if (query) params.set("q", query);
    params.set("status", statusFilter);
    if (priorityFilter) params.set("priority", priorityFilter);
    if (categoryFilter) params.set("category", categoryFilter);
    if (assigneeFilter) params.set("assignedTechnicianId", assigneeFilter === "me" ? operator.id : assigneeFilter);
    params.set("session", sessionScope);
    const res = await fetch(`/api/tickets?${params.toString()}`).catch(() => null);
    if (res?.ok) setTickets((await res.json()).tickets);
    setLoading(false);
  }, [query, statusFilter, priorityFilter, categoryFilter, assigneeFilter, sessionScope, operator.id]);

  useEffect(() => {
    const t = setTimeout(load, 250);
    return () => clearTimeout(t);
  }, [load]);

  // Tickets arrive and resolve/close on their own (server-side), so the queue refreshes
  // on those events and on a short poll.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- initial fetch + polling
    loadSimulation();
    const refresh = () => {
      load();
      loadSimulation();
    };
    window.addEventListener("mrta:tickets-changed", refresh);
    window.addEventListener("mrta:simulation-restarted", refresh);
    const interval = setInterval(refresh, 10_000);
    return () => {
      window.removeEventListener("mrta:tickets-changed", refresh);
      window.removeEventListener("mrta:simulation-restarted", refresh);
      clearInterval(interval);
    };
  }, [load, loadSimulation]);

  async function patchTicket(ticketId: string, body: Record<string, unknown>, success: string) {
    const res = await fetch(`/api/tickets/${ticketId}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const data = await res.json();
    if (!res.ok) {
      push("error", data.error ?? "Update failed");
      return;
    }
    push("success", success);
    await load();
  }

  async function togglePause() {
    if (!session) return;
    const action = session.status === "PAUSED" ? "resume" : "pause";
    const res = await fetch(`/api/simulation/${action}`, { method: "POST" });
    const data = await res.json();
    if (!res.ok) push("error", data.error ?? `Could not ${action}`);
    else push("info", action === "pause" ? "Session paused — no new tickets will arrive." : "Session resumed.");
    loadSimulation();
  }

  const slaBreached = tickets.filter((t) => !["RESOLVED", "CLOSED"].includes(t.status) && !t.archived && new Date(t.slaDeadline).getTime() < now).length;
  const technicians = useMemo(() => {
    const seen = new Map<string, string>();
    tickets.forEach((t) => t.assignedTechnician && seen.set(t.assignedTechnician.id, t.assignedTechnician.displayName));
    return [...seen.entries()].filter(([id]) => id !== operator.id);
  }, [tickets, operator.id]);

  // Filters, search and the selected ticket live in this component's state, so they
  // survive opening a ticket and going back, and (because windows stay mounted while
  // minimized or behind others) switching to another app and returning.
  const openTicket = (id: string) => {
    setView("tickets");
    setSelectedId(id);
  };
  if (selectedId) {
    return (
      <TicketDetail
        ticketId={selectedId}
        onBack={() => setSelectedId(null)}
        onChanged={load}
        onOpenIncident={(id) => {
          setSelectedId(null);
          setIncidentId(id);
          setView("incidents");
        }}
        onOpenWorkOrder={(id) => {
          setSelectedId(null);
          setWorkOrderId(id);
          setView("repairs");
        }}
      />
    );
  }

  const viewTabs = (
    <div className="flex gap-1 border-b border-slate-200 bg-white px-3 pt-1.5 text-xs" role="tablist" aria-label="Service Desk sections">
      {(
        [
          ["tickets", "Tickets"],
          ["incidents", openIncidents ? `Major Incidents (${openIncidents})` : "Major Incidents"],
          ["repairs", "Repairs"],
          ["parts", "Parts"],
        ] as const
      ).map(([id, label]) => (
        <button key={id} role="tab" aria-selected={view === id} data-testid={`desk-tab-${id}`} onClick={() => setView(id)} className={`rounded-t px-3 py-1.5 font-medium ${view === id ? "border-b-2 border-blue-700 text-blue-700" : "text-slate-500 hover:text-slate-700"}`}>
          {label}
        </button>
      ))}
    </div>
  );
  if (view !== "tickets") {
    return (
      <div className="flex h-full flex-col">
        {viewTabs}
        <div className="min-h-0 flex-1">
          {view === "incidents" && <MajorIncidentsPanel selectedId={incidentId} onSelect={setIncidentId} onOpenTicket={openTicket} />}
          {view === "repairs" && <RepairsPanel selectedId={workOrderId} onSelect={setWorkOrderId} onOpenTicket={openTicket} />}
          {view === "parts" && <PartsPanel />}
        </div>
      </div>
    );
  }

  const nextArrival = session?.status === "ACTIVE" && session.nextArrivalAt ? new Date(session.nextArrivalAt).getTime() - now : null;

  return (
    <div className="relative flex h-full flex-col">
      {viewTabs}
      <div className="flex flex-wrap items-center gap-4 border-b border-slate-200 bg-slate-50 px-4 py-2 text-[11px]">
        <Metric label="Actionable" value={simulation?.stats.actionable ?? 0} />
        <Metric label="SLA breached" value={slaBreached} tone={slaBreached > 0 ? "danger" : undefined} />
        <Metric label="Resolved this session" value={simulation?.stats.resolved ?? 0} />
        <Metric label="Shown" value={tickets.length} />
        <div className="ml-auto flex flex-wrap items-center gap-3">
          {session ? (
            <>
              <span className="text-slate-500" title={`Started ${new Date(session.startedAt).toLocaleString()} by ${session.startedByName}`}>
                Session <span className="font-mono font-medium text-slate-700">{session.code}</span>
              </span>
              <span className="rounded bg-slate-200 px-1.5 py-0.5 font-medium text-slate-700">{DIFFICULTY_LABELS[session.difficulty]}</span>
              {session.status === "PAUSED" ? (
                <span className="rounded bg-amber-100 px-1.5 py-0.5 font-medium text-amber-800">Paused — no arrivals</span>
              ) : nextArrival !== null ? (
                <span className="flex items-center gap-1 text-slate-500" title="Adaptive arrivals: faster when the actionable queue is low, slower when it's high">
                  <Timer size={11} /> next ticket ~{mmss(nextArrival)}
                </span>
              ) : null}
              <button onClick={togglePause} className="flex items-center gap-1 rounded border border-slate-300 bg-white px-2 py-1 text-xs text-slate-700 hover:bg-slate-100">
                {session.status === "PAUSED" ? <Play size={11} /> : <Pause size={11} />} {session.status === "PAUSED" ? "Resume" : "Pause"}
              </button>
            </>
          ) : (
            <span className="text-slate-500">No session running — start one from the sign-in workload picker.</span>
          )}
          <button
            onClick={() => setShowRestart(true)}
            disabled={!isAdmin}
            title={isAdmin ? "End this session (results are kept) and start a fresh one" : "Only administrators can restart the simulation"}
            className="flex items-center gap-1.5 rounded border border-red-300 bg-white px-2.5 py-1 text-xs font-medium text-red-700 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <RotateCcw size={12} /> Restart Simulation
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 bg-white px-4 py-2">
        <div className="flex h-8 min-w-[220px] flex-1 items-center gap-2 rounded border border-slate-300 px-2">
          <Search size={14} className="text-slate-400" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search number, description, category, or employee"
            aria-label="Search tickets"
            className="w-full text-xs outline-none"
          />
        </div>
        <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} aria-label="Status filter" className="h-8 rounded border border-slate-300 px-2 text-xs">
          <option value={QUEUE_FILTERS.DEFAULT}>All except Closed</option>
          {STATUS_ORDER.map((s) => (
            <option key={s} value={s}>
              {STATUS_LABELS[s]}
            </option>
          ))}
          <option value={QUEUE_FILTERS.ALL}>All (incl. Closed)</option>
          <option value={QUEUE_FILTERS.ARCHIVED}>Archived</option>
        </select>
        <select value={priorityFilter} onChange={(e) => setPriorityFilter(e.target.value)} aria-label="Priority filter" className="h-8 rounded border border-slate-300 px-2 text-xs">
          <option value="">Any priority</option>
          {["P1", "P2", "P3", "P4"].map((p) => (
            <option key={p}>{p}</option>
          ))}
        </select>
        <select value={categoryFilter} onChange={(e) => setCategoryFilter(e.target.value)} aria-label="Category filter" className="h-8 rounded border border-slate-300 px-2 text-xs">
          <option value="">Any category</option>
          {CATEGORIES.map((c) => (
            <option key={c}>{c}</option>
          ))}
        </select>
        <select value={assigneeFilter} onChange={(e) => setAssigneeFilter(e.target.value)} aria-label="Assigned technician filter" className="h-8 rounded border border-slate-300 px-2 text-xs">
          <option value="">Anyone</option>
          <option value="me">Assigned to me</option>
          <option value="unassigned">Unassigned</option>
          {technicians.map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
        <select value={sessionScope} onChange={(e) => setSessionScope(e.target.value as "current" | "all")} aria-label="Session scope" className="h-8 rounded border border-slate-300 px-2 text-xs">
          <option value="current">This session</option>
          <option value="all">All sessions</option>
        </select>
        <button onClick={() => setShowNew(true)} className="flex items-center gap-1.5 rounded bg-blue-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-800">
          <Plus size={13} /> New Ticket
        </button>
      </div>

      <div className="mrta-scroll flex-1 overflow-auto">
        <table className="w-full border-collapse text-xs">
          <thead className="sticky top-0 bg-slate-100 text-left text-slate-600">
            <tr>
              <th className="px-3 py-2 font-medium">Number</th>
              <th className="px-3 py-2 font-medium">Short description</th>
              <th className="px-3 py-2 font-medium">Requester</th>
              <th className="px-3 py-2 font-medium">Priority</th>
              <th className="px-3 py-2 font-medium">Status</th>
              <th className="px-3 py-2 font-medium">Assigned to</th>
              <th className="px-3 py-2 font-medium">Source</th>
              <th className="px-3 py-2 font-medium">SLA deadline</th>
            </tr>
          </thead>
          <tbody>
            {tickets.map((t) => {
              const breached = !["RESOLVED", "CLOSED"].includes(t.status) && new Date(t.slaDeadline).getTime() < now;
              const closesIn = t.status === "RESOLVED" && t.autoCloseAt ? new Date(t.autoCloseAt).getTime() - now : null;
              return (
                <tr
                  key={t.id}
                  data-ticket-number={t.number}
                  data-status={t.status}
                  onClick={() => setSelectedId(t.id)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setMenu({ x: e.clientX, y: e.clientY, ticket: t });
                  }}
                  className={`cursor-pointer border-b border-slate-100 hover:bg-blue-50 ${t.archived ? "opacity-60" : ""}`}
                >
                  <td className="px-3 py-1.5 font-mono text-slate-500">{t.number}</td>
                  <td className="px-3 py-1.5 text-slate-800">
                    {t.shortDescription}
                    {t.difficulty === "ADVANCED" && <span className="ml-1.5 rounded bg-violet-100 px-1 text-[9px] font-medium text-violet-700">multi-step</span>}
                  </td>
                  <td className="px-3 py-1.5 text-slate-600">{t.requestingEmployee.displayName}</td>
                  <td className="px-3 py-1.5">
                    <span className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${PRIORITY_STYLES[t.priority]}`}>{t.priority}</span>
                  </td>
                  <td className="whitespace-nowrap px-3 py-1.5">
                    {t.archived ? (
                      <span className="inline-flex items-center gap-1 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-500" title={t.archiveReason ?? undefined}>
                        <Archive size={9} /> Archived
                      </span>
                    ) : (
                      <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${STATUS_STYLES[t.status as TicketStatusValue] ?? ""}`}>
                        {STATUS_LABELS[t.status as TicketStatusValue] ?? t.status}
                      </span>
                    )}
                    {closesIn !== null && <span className="ml-1.5 font-mono text-[10px] text-emerald-700">closes in {mmss(closesIn)}</span>}
                  </td>
                  <td className="px-3 py-1.5 text-slate-600">{t.assignedTechnician?.displayName ?? "Unassigned"}</td>
                  <td className="px-3 py-1.5">
                    {t.source === "MONITORING_ALERT" ? (
                      <span className="rounded bg-violet-100 px-1.5 py-0.5 text-[10px] font-medium text-violet-700">Auto-detected</span>
                    ) : (
                      <span className="text-[10px] text-slate-500">{t.source.replaceAll("_", " ")}</span>
                    )}
                  </td>
                  <td className={`px-3 py-1.5 ${breached ? "font-medium text-red-600" : "text-slate-500"}`}>{new Date(t.slaDeadline).toLocaleString()}</td>
                </tr>
              );
            })}
            {!loading && tickets.length === 0 && (
              <tr>
                <td colSpan={8} className="px-3 py-8 text-center text-slate-400">
                  {statusFilter === QUEUE_FILTERS.DEFAULT && !query ? "The queue is clear — new tickets will arrive shortly." : "No tickets match these filters."}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {showNew && (
        <NewTicketModal
          onClose={() => setShowNew(false)}
          onCreated={() => {
            setShowNew(false);
            load();
          }}
        />
      )}

      {showRestart && (
        <RestartSimulationDialog
          sessionCode={session?.code ?? null}
          difficulty={session?.difficulty ?? "MEDIUM"}
          ticketTotal={simulation?.stats.total ?? tickets.length}
          onClose={() => setShowRestart(false)}
          onRestarted={() => {
            setShowRestart(false);
            setQuery("");
            setStatusFilter(QUEUE_FILTERS.DEFAULT);
            load();
            loadSimulation();
          }}
        />
      )}

      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          items={[
            { label: "Open ticket", onClick: () => setSelectedId(menu.ticket.id) },
            {
              label: "Assign to me",
              onClick: () => patchTicket(menu.ticket.id, { assignedTechnicianId: operator.id }, "Ticket assigned to you."),
              disabled: !!menu.ticket.assignedTechnician || menu.ticket.archived,
            },
            {
              label: "Resolve",
              onClick: () => patchTicket(menu.ticket.id, { status: "RESOLVED" }, "Ticket resolved."),
              disabled: ["RESOLVED", "CLOSED"].includes(menu.ticket.status) || menu.ticket.archived,
            },
          ]}
        />
      )}
    </div>
  );
}

function Metric({ label, value, tone }: { label: string; value: number; tone?: "danger" }) {
  return (
    <div className="flex items-baseline gap-1.5">
      <span className={`text-base font-semibold ${tone === "danger" && value > 0 ? "text-red-600" : "text-slate-800"}`}>{value}</span>
      <span className="text-slate-500">{label}</span>
    </div>
  );
}
