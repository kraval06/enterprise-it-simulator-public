"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { ArrowLeft, CheckCircle2, ChevronDown, ChevronRight, Clock, AlertTriangle, Lightbulb, Search, XCircle, Wrench, MessageSquare, Activity } from "lucide-react";
import type { SessionDetails, TicketDetailResult, TimelineEvent } from "@/server/services/sessionDetailsService";
import { DIFFICULTY_LABELS } from "@/lib/workload";
import { STATUS_LABELS, type TicketStatusValue } from "@/lib/ticketOrdering";

function duration(ms: number | null) {
  if (ms === null) return "—";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

type Tab = "tickets" | "actions" | "sla";
type Outcome = "all" | "resolved" | "unresolved";
type SortKey = "number" | "resolutionMs" | "hints" | "failedAttempts" | "priority";

const TONE_STYLES: Record<TimelineEvent["tone"], string> = {
  neutral: "border-slate-300 bg-white",
  good: "border-emerald-500 bg-emerald-50",
  bad: "border-red-500 bg-red-50",
  info: "border-violet-400 bg-violet-50",
};
const KIND_ICONS: Record<TimelineEvent["kind"], typeof Activity> = { activity: Activity, note: MessageSquare, attempt: Wrench, hint: Lightbulb };

/**
 * Detailed results for one session: a filterable, sortable table of every ticket's
 * outcome (expand a row for its full activity history), the technician's administrative
 * actions, and SLA performance by priority. Read-only and computed from recorded data.
 */
export default function SessionDetailsView({ details, initialTicketId }: { details: SessionDetails; initialTicketId: string | null }) {
  const { stats } = details;
  const [tab, setTab] = useState<Tab>("tickets");
  const [query, setQuery] = useState("");
  const [outcome, setOutcome] = useState<Outcome>("all");
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: "number", dir: 1 });
  const [open, setOpen] = useState<string | null>(initialTicketId);

  const tickets = useMemo(() => {
    const q = query.trim().toLowerCase();
    const rows = details.tickets.filter(
      (t) =>
        (outcome === "all" || (outcome === "resolved" ? !!t.resolvedAt : !t.resolvedAt)) &&
        (!q || [t.number, t.shortDescription, t.scenario, t.requester, t.device ?? ""].some((v) => v.toLowerCase().includes(q)))
    );
    const val = (t: TicketDetailResult): number | string =>
      sort.key === "hints" ? t.hintLevels.length : sort.key === "resolutionMs" ? (t.resolutionMs ?? Number.MAX_SAFE_INTEGER) : sort.key === "failedAttempts" ? t.failedAttempts : sort.key === "priority" ? t.priority : t.number;
    return [...rows].sort((a, b) => (val(a) < val(b) ? -sort.dir : val(a) > val(b) ? sort.dir : 0));
  }, [details.tickets, query, outcome, sort]);

  const toggleSort = (key: SortKey) => setSort((cur) => ({ key, dir: cur.key === key ? (-cur.dir as 1 | -1) : 1 }));

  return (
    <main className="min-h-dvh w-full bg-slate-100 px-4 py-8 text-slate-800">
      <div className="mx-auto max-w-6xl">
        <Link href={`/session/${stats.session.id}`} className="mb-4 inline-flex items-center gap-1.5 text-sm text-blue-700 hover:underline">
          <ArrowLeft size={14} /> Back to session summary
        </Link>
        <header className="mb-5">
          <p className="text-xs font-medium uppercase tracking-wide text-slate-500">Detailed results</p>
          <h1 className="text-2xl font-semibold text-slate-900">
            Session <span className="font-mono">{stats.session.code}</span>
          </h1>
          <p className="text-sm text-slate-500">
            {DIFFICULTY_LABELS[stats.session.difficulty]} workload · {stats.productivity.received} tickets · {stats.productivity.resolved} resolved ·{" "}
            {details.adminActions.length} administrative actions · {stats.troubleshooting.hintsUsed} hints · {stats.troubleshooting.failedAttempts} failed resolve attempts
          </p>
        </header>

        <div role="tablist" className="mb-4 flex gap-1 border-b border-slate-200">
          {(
            [
              ["tickets", `Tickets (${details.tickets.length})`],
              ["actions", `Administrative actions (${details.adminActions.length})`],
              ["sla", "SLA & metrics"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              role="tab"
              aria-selected={tab === id}
              onClick={() => setTab(id)}
              className={`-mb-px border-b-2 px-3 py-2 text-sm ${tab === id ? "border-blue-700 font-medium text-blue-800" : "border-transparent text-slate-500 hover:text-slate-800"}`}
            >
              {label}
            </button>
          ))}
        </div>

        {tab === "tickets" && (
          <section className="rounded-xl bg-white p-4 shadow-sm">
            <div className="mb-3 flex flex-wrap items-center gap-2">
              <div className="flex h-9 min-w-[200px] flex-1 items-center gap-2 rounded border border-slate-300 px-2">
                <Search size={14} className="text-slate-400" />
                <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search ticket, scenario, employee, device" aria-label="Search tickets" className="w-full text-sm outline-none" />
              </div>
              <select value={outcome} onChange={(e) => setOutcome(e.target.value as Outcome)} aria-label="Outcome filter" className="h-9 rounded border border-slate-300 px-2 text-sm">
                <option value="all">All outcomes</option>
                <option value="resolved">Resolved</option>
                <option value="unresolved">Unresolved</option>
              </select>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[820px] text-sm" data-testid="ticket-results">
                <thead className="text-left text-xs text-slate-500">
                  <tr className="border-b border-slate-100">
                    <th className="w-6" />
                    <SortTh label="Ticket" k="number" sort={sort} onSort={toggleSort} />
                    <th className="py-2 font-medium">Scenario</th>
                    <SortTh label="Priority" k="priority" sort={sort} onSort={toggleSort} />
                    <th className="py-2 font-medium">Outcome</th>
                    <SortTh label="Time to resolve" k="resolutionMs" sort={sort} onSort={toggleSort} right />
                    <SortTh label="Hints" k="hints" sort={sort} onSort={toggleSort} right />
                    <SortTh label="Failed attempts" k="failedAttempts" sort={sort} onSort={toggleSort} right />
                    <th className="py-2 pl-3 font-medium">SLA</th>
                  </tr>
                </thead>
                <tbody>
                  {tickets.map((t) => (
                    <TicketRows key={t.id} t={t} open={open === t.id} onToggle={() => setOpen(open === t.id ? null : t.id)} />
                  ))}
                  {tickets.length === 0 && (
                    <tr>
                      <td colSpan={9} className="py-8 text-center text-slate-400">
                        No tickets match.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {tab === "actions" && (
          <section className="grid gap-4 lg:grid-cols-[280px_1fr]">
            <div className="rounded-xl bg-white p-4 shadow-sm">
              <h2 className="mb-2 text-sm font-semibold">By action</h2>
              {details.actionCounts.length === 0 ? (
                <p className="text-sm text-slate-500">No administrative actions were recorded.</p>
              ) : (
                <dl className="grid grid-cols-[1fr_auto] gap-y-1 text-sm">
                  {details.actionCounts.map((a) => (
                    <div key={a.action} className="contents">
                      <dt className="truncate text-slate-600">{a.action.replaceAll("_", " ").toLowerCase()}</dt>
                      <dd className="text-right tabular-nums">
                        {a.count}
                        {a.failed > 0 && <span className="text-red-600"> ({a.failed} failed)</span>}
                      </dd>
                    </div>
                  ))}
                </dl>
              )}
            </div>
            <div className="rounded-xl bg-white p-4 shadow-sm">
              <h2 className="mb-2 text-sm font-semibold">Chronological log</h2>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[600px] text-sm" data-testid="admin-actions">
                  <thead className="text-left text-xs text-slate-500">
                    <tr className="border-b border-slate-100">
                      <th className="py-2 font-medium">Time</th>
                      <th className="py-2 font-medium">Action</th>
                      <th className="py-2 font-medium">Details</th>
                      <th className="py-2 font-medium">Result</th>
                    </tr>
                  </thead>
                  <tbody>
                    {details.adminActions.map((a) => (
                      <tr key={a.id} className="border-b border-slate-50 align-top">
                        <td className="whitespace-nowrap py-1.5 pr-3 tabular-nums text-slate-500">{new Date(a.at).toLocaleTimeString()}</td>
                        <td className="py-1.5 pr-3">{a.action.replaceAll("_", " ").toLowerCase()}</td>
                        <td className="py-1.5 pr-3 text-slate-600">{a.details ?? `${a.targetType}`}</td>
                        <td className="py-1.5">
                          {a.success ? <span className="inline-flex items-center gap-1 text-emerald-700"><CheckCircle2 size={12} /> ok</span> : <span className="inline-flex items-center gap-1 text-red-700"><XCircle size={12} /> denied/failed</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </section>
        )}

        {tab === "sla" && (
          <section className="grid gap-4 md:grid-cols-2">
            <div className="rounded-xl bg-white p-4 shadow-sm">
              <h2 className="mb-2 text-sm font-semibold">SLA by priority</h2>
              <table className="w-full text-sm">
                <thead className="text-left text-xs text-slate-500">
                  <tr>
                    <th className="py-1 font-medium">Priority</th>
                    <th className="py-1 text-right font-medium">Met</th>
                    <th className="py-1 text-right font-medium">Breached</th>
                    <th className="py-1 text-right font-medium">Open at end</th>
                  </tr>
                </thead>
                <tbody>
                  {details.slaByPriority.map((p) => (
                    <tr key={p.priority} className="border-t border-slate-100">
                      <td className="py-1.5">{p.priority}</td>
                      <td className="text-right tabular-nums">{p.met}</td>
                      <td className="text-right tabular-nums">{p.breached}</td>
                      <td className="text-right tabular-nums">{p.pending}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="rounded-xl bg-white p-4 shadow-sm">
              <h2 className="mb-2 text-sm font-semibold">Metrics</h2>
              <dl className="grid grid-cols-[1fr_auto] gap-y-1.5 text-sm">
                <Metric k="Resolution rate" v={stats.productivity.resolutionRate === null ? "—" : `${Math.round(stats.productivity.resolutionRate * 100)}%`} />
                <Metric k="Average time to resolve" v={duration(stats.time.avgResolutionMs)} />
                <Metric k="Median time to resolve" v={duration(stats.time.medianResolutionMs)} />
                <Metric k="Average first response" v={duration(stats.time.avgFirstResponseMs)} />
                <Metric k="Resolved on first attempt" v={stats.troubleshooting.firstAttemptResolutions} />
                <Metric k="Resolved without hints" v={stats.troubleshooting.resolvedWithoutHints} />
                <Metric k="Reopened tickets" v={stats.productivity.reopened} />
                <Metric k="Rejected admin actions" v={stats.quality.rejectedAdminActions} />
                <Metric k="SLA compliance" v={stats.quality.slaCompliance === null ? "—" : `${Math.round(stats.quality.slaCompliance * 100)}%`} />
                <Metric k="Score" v={stats.performance.score === null ? "not graded" : `${stats.performance.score} (${stats.performance.grade})`} />
              </dl>
            </div>
          </section>
        )}
      </div>
    </main>
  );
}

function SortTh({ label, k, sort, onSort, right }: { label: string; k: SortKey; sort: { key: SortKey; dir: 1 | -1 }; onSort: (k: SortKey) => void; right?: boolean }) {
  return (
    <th className={`py-2 font-medium ${right ? "text-right" : ""}`} aria-sort={sort.key === k ? (sort.dir === 1 ? "ascending" : "descending") : "none"}>
      <button onClick={() => onSort(k)} className="hover:text-slate-800">
        {label}
        {sort.key === k ? (sort.dir === 1 ? " ↑" : " ↓") : ""}
      </button>
    </th>
  );
}

function TicketRows({ t, open, onToggle }: { t: TicketDetailResult; open: boolean; onToggle: () => void }) {
  const status = t.archived && !t.resolvedAt ? "Archived" : (STATUS_LABELS[t.status as TicketStatusValue] ?? t.status);
  return (
    <>
      <tr className={`cursor-pointer border-b border-slate-50 hover:bg-blue-50 ${open ? "bg-blue-50" : ""}`} onClick={onToggle} data-ticket={t.number} aria-expanded={open}>
        <td className="py-2 text-slate-400">{open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}</td>
        <td className="py-2 pr-3">
          <span className="font-mono">{t.number}</span>
          <span className="block max-w-[260px] truncate text-xs text-slate-500">{t.shortDescription}</span>
        </td>
        <td className="py-2 pr-3 text-slate-600">
          {t.scenario}
          {t.tier && <span className="block text-xs text-slate-400">{t.tier.toLowerCase()}</span>}
        </td>
        <td className="py-2">{t.priority}</td>
        <td className="py-2">
          {t.resolvedAt ? <span className="text-emerald-700">Resolved</span> : <span className="text-slate-600">Unresolved</span>}
          <span className="block text-xs text-slate-400">
            {status}
            {t.reopenCount > 0 ? ` · reopened ×${t.reopenCount}` : ""}
          </span>
        </td>
        <td className="py-2 text-right tabular-nums">{duration(t.resolutionMs)}</td>
        <td className="py-2 text-right tabular-nums">{t.hintLevels.length ? `${t.hintLevels.length} (L${Math.max(...t.hintLevels)})` : "0"}</td>
        <td className="py-2 text-right tabular-nums">{t.failedAttempts}</td>
        <td className="py-2 pl-3">
          <span className={`inline-flex items-center gap-1 ${t.sla === "breached" ? "text-red-700" : t.sla === "met" ? "text-emerald-700" : "text-slate-500"}`}>
            {t.sla === "breached" ? <AlertTriangle size={12} /> : t.sla === "met" ? <CheckCircle2 size={12} /> : <Clock size={12} />}
            {t.sla === "pending" ? "open" : t.sla}
          </span>
        </td>
      </tr>
      {open && (
        <tr className="border-b border-slate-100 bg-slate-50" data-testid="ticket-timeline">
          <td />
          <td colSpan={8} className="py-3 pr-3">
            <div className="mb-3 grid gap-x-6 gap-y-1 text-xs text-slate-600 sm:grid-cols-3">
              <span>Requester: <b className="font-medium text-slate-800">{t.requester}</b></span>
              <span>Device: <b className="font-medium text-slate-800">{t.device ?? "—"}</b></span>
              <span>Category: <b className="font-medium text-slate-800">{t.category}</b></span>
              <span>Opened: {new Date(t.createdAt).toLocaleString()}</span>
              <span>Resolved: {t.resolvedAt ? new Date(t.resolvedAt).toLocaleString() : "—"}</span>
              <span>Closed: {t.closedAt ? new Date(t.closedAt).toLocaleString() : "—"}</span>
              <span>SLA deadline: {new Date(t.slaDeadline).toLocaleString()}</span>
              <span>First response: {duration(t.firstResponseMs)}</span>
              <span>Automatic resolutions: {t.automaticResolutions}</span>
            </div>
            <p className="mb-1 text-xs font-medium text-slate-500">Activity history</p>
            <ol className="space-y-1.5">
              {t.timeline.map((e, i) => {
                const Icon = KIND_ICONS[e.kind];
                return (
                  <li key={i} className={`rounded border-l-4 px-3 py-1.5 text-xs ${TONE_STYLES[e.tone]}`}>
                    <div className="flex flex-wrap items-center gap-x-2">
                      <Icon size={12} className="text-slate-500" />
                      <span className="tabular-nums text-slate-500">{new Date(e.at).toLocaleTimeString()}</span>
                      <span className="font-medium text-slate-800">{e.title}</span>
                      <span className="text-slate-500">· {e.actor}</span>
                    </div>
                    {e.detail && <p className="mt-0.5 whitespace-pre-line text-slate-600">{e.detail}</p>}
                  </li>
                );
              })}
            </ol>
          </td>
        </tr>
      )}
    </>
  );
}

function Metric({ k, v }: { k: string; v: string | number }) {
  return (
    <>
      <dt className="text-slate-600">{k}</dt>
      <dd className="text-right tabular-nums">{v}</dd>
    </>
  );
}
