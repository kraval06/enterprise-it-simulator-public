"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Award, CheckCircle2, Clock, Lightbulb, LogIn, ShieldCheck, Target, Ticket, TrendingUp, AlertTriangle, ListChecks, History } from "lucide-react";
import type { SessionStats } from "@/server/services/sessionStatsService";
import { DIFFICULTY_LABELS } from "@/lib/workload";
import { chartTicks, timelineChartRows } from "@/lib/sessionTimeline";

// Chart roles (reference categorical palette, light surface — the app shell is light-only).
const SERIES = { received: "#2a78d6", resolved: "#eb6834" };

function duration(ms: number | null) {
  if (ms === null) return "—";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

const pct = (v: number | null) => (v === null ? "—" : `${Math.round(v * 100)}%`);

/**
 * The End Session results dashboard. Every number comes from recorded events (ticket
 * activity, resolution attempts, hint reveals, audit entries) via sessionStatsService —
 * achievements only appear when that data supports them.
 */
export default function SessionSummary({ stats, operatorName }: { stats: SessionStats; operatorName: string }) {
  const router = useRouter();
  const [signingOut, setSigningOut] = useState(false);
  const { session, productivity, time, troubleshooting, quality, performance } = stats;

  async function returnToLogin() {
    setSigningOut(true);
    await fetch("/api/auth/logout", { method: "POST" });
    router.push("/login");
  }

  return (
    <main className="min-h-dvh w-full bg-slate-100 px-4 py-8 text-slate-800">
      <div className="mx-auto max-w-6xl">
        <header className="mb-6 flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="text-xs font-medium uppercase tracking-wide text-slate-500">Session complete</p>
            <h1 className="text-2xl font-semibold text-slate-900">
              Session <span className="font-mono">{session.code}</span>
            </h1>
            <p className="text-sm text-slate-500">
              {operatorName} · {DIFFICULTY_LABELS[session.difficulty]} workload · {new Date(session.startedAt).toLocaleString()}
              {session.endedAt ? ` – ${new Date(session.endedAt).toLocaleTimeString()}` : " (still running)"} · {duration(session.activeMs)} active
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Link href="/sessions" className="flex items-center gap-1.5 rounded border border-slate-300 bg-white px-3 py-2 text-sm text-slate-700 hover:bg-slate-50">
              <History size={15} /> All sessions
            </Link>
            <Link
              href={`/session/${session.id}/details`}
              className="flex items-center gap-1.5 rounded border border-slate-300 bg-white px-3 py-2 text-sm text-slate-700 hover:bg-slate-50"
            >
              <ListChecks size={15} /> Review detailed results
            </Link>
            <button
              onClick={returnToLogin}
              disabled={signingOut}
              className="flex items-center gap-1.5 rounded bg-blue-700 px-3 py-2 text-sm font-medium text-white hover:bg-blue-800 disabled:opacity-60"
            >
              <LogIn size={15} /> Return to sign in
            </button>
          </div>
        </header>

        <section className="mb-6 grid gap-4 md:grid-cols-[minmax(0,260px)_1fr]">
          <div className="flex flex-col items-center justify-center rounded-xl bg-white p-6 shadow-sm" data-testid="session-score">
            <p className="text-xs font-medium uppercase tracking-wide text-slate-500">Performance score</p>
            {performance.score === null ? (
              <>
                <p className="mt-2 text-5xl font-semibold text-slate-300">—</p>
                <p className="mt-2 text-center text-xs text-slate-500">{performance.unscoredReason ?? "Not enough activity to score this session."}</p>
              </>
            ) : (
              <>
                <p className="mt-2 text-6xl font-semibold tabular-nums text-slate-900">{performance.score}</p>
                <p className="mt-1 text-sm text-slate-600">
                  Grade <span className="text-lg font-semibold text-slate-900">{performance.grade}</span>
                </p>
                {performance.difficultyBonus > 0 && <p className="mt-1 text-[11px] text-slate-500">includes +{performance.difficultyBonus} {DIFFICULTY_LABELS[session.difficulty]} bonus</p>}
              </>
            )}
          </div>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <StatTile icon={Ticket} label="Tickets received" value={productivity.received} />
            <StatTile icon={CheckCircle2} label="Resolved" value={productivity.resolved} sub={`${pct(productivity.resolutionRate)} resolution rate`} />
            <StatTile icon={Clock} label="Avg. resolution" value={duration(time.avgResolutionMs)} sub={`median ${duration(time.medianResolutionMs)}`} />
            <StatTile icon={TrendingUp} label="Resolved / hour" value={performance.resolvedPerHour === null ? "—" : performance.resolvedPerHour.toFixed(1)} sub={`target ${performance.capacity}/h`} />
            <StatTile icon={ShieldCheck} label="SLA compliance" value={pct(quality.slaCompliance)} sub={`${quality.slaMet} met · ${quality.slaBreached} breached`} />
            <StatTile icon={Lightbulb} label="Hints used" value={troubleshooting.hintsUsed} sub={`${troubleshooting.resolvedWithoutHints} solved without hints`} />
            <StatTile icon={AlertTriangle} label="Reopened" value={productivity.reopened} sub={`reopen rate ${pct(quality.reopenRate)}`} />
            <StatTile icon={Target} label="Unresolved" value={productivity.unresolved} sub={`${productivity.closed} closed`} />
          </div>
        </section>

        <section className="mb-6 grid gap-4 lg:grid-cols-2">
          <Card title="Tickets over the session" subtitle="Received vs. resolved, by period">
            <GroupedBars data={timelineChartRows(stats.timeline, stats.session)} />
          </Card>
          <Card title="Score breakdown" subtitle="Each component's contribution, scaled to its weight">
            <ul className="space-y-2.5">
              {performance.components.map((c) => (
                <li key={c.name}>
                  <div className="mb-0.5 flex justify-between text-xs">
                    <span className="font-medium text-slate-700">
                      {c.name} <span className="font-normal text-slate-400">· weight {c.weight}</span>
                    </span>
                    <span className="tabular-nums text-slate-600">{c.value === null ? "n/a" : `${Math.round(c.value * c.weight)} / ${c.weight}`}</span>
                  </div>
                  <div className="h-2 rounded-full bg-slate-100" title={c.detail}>
                    <div className="h-2 rounded-full" style={{ width: `${c.value === null ? 0 : Math.round(c.value * 100)}%`, background: SERIES.received }} />
                  </div>
                  <p className="mt-0.5 text-[11px] text-slate-500">{c.detail}</p>
                </li>
              ))}
            </ul>
          </Card>
        </section>

        <section className="mb-6 grid gap-4 lg:grid-cols-3">
          <Card title="By complexity" subtitle="Received vs. resolved per scenario tier">
            <GroupedBars data={stats.byTier.map((t) => ({ id: t.tier, label: t.tier.charAt(0) + t.tier.slice(1).toLowerCase(), a: t.received, b: t.resolved }))} />
          </Card>
          <Card title="Troubleshooting" subtitle="From resolution attempts and hint reveals">
            <dl className="grid grid-cols-[1fr_auto] gap-y-1.5 text-sm">
              <Row k="Resolved on first attempt" v={troubleshooting.firstAttemptResolutions} />
              <Row k="Failed resolution attempts" v={troubleshooting.failedAttempts} />
              <Row k="Admin actions taken" v={troubleshooting.adminActions} />
              <Row k="Hints — direction (L1)" v={troubleshooting.hintsByLevel[1]} />
              <Row k="Hints — diagnosis (L2)" v={troubleshooting.hintsByLevel[2]} />
              <Row k="Hints — full solution (L3)" v={troubleshooting.hintsByLevel[3]} />
              <Row k="Fastest resolution" v={time.fastest ? `${time.fastest.number} · ${duration(time.fastest.ms)}` : "—"} />
              <Row k="Slowest resolution" v={time.slowest ? `${time.slowest.number} · ${duration(time.slowest.ms)}` : "—"} />
              <Row k="Avg. first response" v={duration(time.avgFirstResponseMs)} />
            </dl>
          </Card>
          {stats.operations && <OperationsCards ops={stats.operations} />}
          <Card title="Achievements" subtitle="Awarded only when the session data supports them">
            {stats.achievements.length === 0 ? (
              <p className="text-sm text-slate-500">No achievements this session.</p>
            ) : (
              <ul className="space-y-2">
                {stats.achievements.map((a) => (
                  <li key={a.id} className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-2.5">
                    <Award size={18} className="mt-0.5 shrink-0 text-amber-600" />
                    <div>
                      <p className="text-sm font-medium text-slate-800">{a.title}</p>
                      <p className="text-xs text-slate-600">{a.description}</p>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </section>

        {stats.previous.length > 0 && (
          <section className="mb-6">
            <Card title="Compared with previous sessions" subtitle="Scores are adjusted for difficulty">
              <table className="w-full text-sm">
                <thead className="text-left text-xs text-slate-500">
                  <tr>
                    <th className="py-1 font-medium">Session</th>
                    <th className="py-1 font-medium">Workload</th>
                    <th className="py-1 font-medium">Ended</th>
                    <th className="py-1 text-right font-medium">Resolved</th>
                    <th className="py-1 text-right font-medium">Score</th>
                  </tr>
                </thead>
                <tbody>
                  <tr className="border-t border-slate-100 font-medium">
                    <td className="py-1.5 font-mono">{session.code} (this)</td>
                    <td>{DIFFICULTY_LABELS[session.difficulty]}</td>
                    <td>{session.endedAt ? new Date(session.endedAt).toLocaleString() : "—"}</td>
                    <td className="text-right tabular-nums">{productivity.resolved}</td>
                    <td className="text-right tabular-nums">{performance.score ?? "—"} {performance.grade && `(${performance.grade})`}</td>
                  </tr>
                  {stats.previous.slice(0, 5).map((p) => (
                    <tr key={p.id} className="border-t border-slate-100 text-slate-600">
                      <td className="py-1.5 font-mono">
                        <Link href={`/session/${p.id}`} className="text-blue-700 hover:underline">
                          {p.code}
                        </Link>
                      </td>
                      <td>{DIFFICULTY_LABELS[p.difficulty as keyof typeof DIFFICULTY_LABELS] ?? p.difficulty}</td>
                      <td>{p.endedAt ? new Date(p.endedAt).toLocaleString() : "—"}</td>
                      <td className="text-right tabular-nums">{p.resolved}</td>
                      <td className="text-right tabular-nums">{p.score ?? "—"} {p.grade && `(${p.grade})`}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>
          </section>
        )}

      </div>
    </main>
  );
}

function OperationsCards({ ops }: { ops: NonNullable<SessionStats["operations"]> }) {
  const { incidents, repairs, mistakes } = ops;
  return (
    <>
      <Card title="Major incidents" subtitle="From this session's incidents">
        <dl className="grid grid-cols-[1fr_auto] gap-y-1.5 text-sm" data-testid="stats-incidents">
          <Row k="Major incidents handled" v={incidents.handled} />
          <Row k="Service restored" v={incidents.restored} />
          <Row k="Employees affected" v={incidents.employeesAffected} />
          <Row k="Avg. restoration time" v={duration(incidents.avgRestorationMs)} />
        </dl>
      </Card>
      <Card title="Repairs" subtitle="From work orders and parts used">
        <dl className="grid grid-cols-[1fr_auto] gap-y-1.5 text-sm" data-testid="stats-repairs">
          <Row k="Repairs completed" v={repairs.completed} />
          <Row k="Repair accuracy" v={repairs.accuracy === null ? "None" : `${Math.round(repairs.accuracy * 100)}%`} />
          <Row k="Misdiagnosed" v={repairs.misdiagnosed} />
          <Row k="Parts used" v={repairs.partsUsed} />
        </dl>
      </Card>
      <Card title="Technician impact" subtitle="From the audit trail, judged on what each action actually did">
        <dl className="grid grid-cols-[1fr_auto] gap-y-1.5 text-sm" data-testid="stats-mistakes">
          <Row k="Administrative actions" v={mistakes.totalAdminActions} />
          <Row k="Incorrect actions" v={mistakes.incorrectActions} />
          <Row k="High-risk mistakes" v={mistakes.highRisk} />
          <Row k="Secondary tickets created" v={mistakes.secondaryTickets} />
          <Row k="Mistakes you corrected" v={mistakes.corrected} />
          <Row k="Avg. recovery time" v={duration(mistakes.avgRecoveryMs)} />
          <Row k="Preventable downtime" v={duration(mistakes.preventableDowntimeMs)} />
          <Row k="Unnecessary access grants" v={mistakes.unnecessaryGrants} />
          <Row k="First-attempt fixes" v={mistakes.firstAttemptFixes} />
        </dl>
        {mistakes.list.length > 0 && (
          <ul className="mt-3 space-y-1 text-xs text-slate-600">
            {mistakes.list.map((m, i) => (
              <li key={i}>{m.corrected ? "Corrected: " : ""}{m.description}</li>
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}

function StatTile({ icon: Icon, label, value, sub }: { icon: typeof Ticket; label: string; value: string | number; sub?: string }) {
  return (
    <div className="rounded-xl bg-white p-4 shadow-sm">
      <p className="flex items-center gap-1.5 text-xs text-slate-500">
        <Icon size={13} /> {label}
      </p>
      <p className="mt-1 text-2xl font-semibold tabular-nums text-slate-900">{value}</p>
      {sub && <p className="text-[11px] text-slate-500">{sub}</p>}
    </div>
  );
}

function Card({ title, subtitle, children }: { title: string; subtitle?: string; children: React.ReactNode }) {
  return (
    <div className="rounded-xl bg-white p-4 shadow-sm">
      <h2 className="text-sm font-semibold text-slate-800">{title}</h2>
      {subtitle && <p className="mb-3 text-xs text-slate-500">{subtitle}</p>}
      {children}
    </div>
  );
}

function Row({ k, v }: { k: string; v: string | number }) {
  return (
    <>
      <dt className="text-slate-600">{k}</dt>
      <dd className="text-right tabular-nums text-slate-900">{v}</dd>
    </>
  );
}

/**
 * Two-series grouped bar chart (received / resolved). Thin bars with rounded tops on a
 * shared baseline, a legend, recessive gridlines, and a hover tooltip per group.
 */
/** Each datum carries a stable `id`; labels are display text and never used as keys. */
function GroupedBars({ data }: { data: { id: string; label: string; a: number; b: number }[] }) {
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(1, ...data.flatMap((d) => [d.a, d.b]));
  const ticks = chartTicks(max);
  const H = 140;
  if (data.every((d) => d.a === 0 && d.b === 0)) return <p className="py-10 text-center text-sm text-slate-400">No tickets recorded yet.</p>;
  return (
    <div>
      <div className="mb-2 flex gap-4 text-xs text-slate-600">
        <Legend color={SERIES.received} label="Received" />
        <Legend color={SERIES.resolved} label="Resolved" />
      </div>
      <div className="relative flex">
        <div className="relative mr-2 w-6 shrink-0 text-right text-[10px] text-slate-400" style={{ height: H }}>
          {ticks.map((t) => (
            <span key={t} className="absolute right-0 -translate-y-1/2" style={{ top: H - (t / max) * H }}>
              {t}
            </span>
          ))}
        </div>
        <div className="relative flex-1">
          {ticks.map((t) => (
            <div key={t} className="absolute inset-x-0 border-t border-slate-100" style={{ top: H - (t / max) * H }} />
          ))}
          <div className="relative flex items-end justify-around border-b border-slate-300" style={{ height: H }}>
            {data.map((d, i) => (
              <div
                key={d.id}
                className={`relative flex h-full flex-1 items-end justify-center gap-[2px] ${hover === i ? "bg-slate-50" : ""}`}
                onMouseEnter={() => setHover(i)}
                onMouseLeave={() => setHover(null)}
              >
                <div className="w-2.5 rounded-t" style={{ height: `${(d.a / max) * 100}%`, background: SERIES.received }} />
                <div className="w-2.5 rounded-t" style={{ height: `${(d.b / max) * 100}%`, background: SERIES.resolved }} />
                {hover === i && (
                  <div className="pointer-events-none absolute bottom-full z-10 mb-1 whitespace-nowrap rounded bg-slate-900 px-2 py-1 text-[11px] text-white shadow">
                    <p className="font-medium">{d.label}</p>
                    <p>Received: {d.a}</p>
                    <p>Resolved: {d.b}</p>
                  </div>
                )}
              </div>
            ))}
          </div>
          <div className="flex justify-around pt-1">
            {data.map((d) => (
              <span key={d.id} className="flex-1 truncate text-center text-[10px] text-slate-500">
                {d.label}
              </span>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

function Legend({ color, label }: { color: string; label: string }) {
  return (
    <span className="flex items-center gap-1.5">
      <span className="h-2.5 w-2.5 rounded-sm" style={{ background: color }} /> {label}
    </span>
  );
}
