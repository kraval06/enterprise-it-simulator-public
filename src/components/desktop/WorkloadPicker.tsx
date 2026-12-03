"use client";

import { useState } from "react";
import { Gauge, Loader2, PlayCircle, Zap, Flame, Leaf } from "lucide-react";
import { DIFFICULTY_LABELS, type Difficulty, type WorkloadSettings } from "@/lib/workload";
import type { SimulationStatus } from "@/lib/client/simulationTypes";
import { useToastStore } from "@/store/toastStore";

const DESCRIPTIONS: Record<Difficulty, { blurb: string; icon: typeof Leaf; accent: string; complexity: string; multiStep: string }> = {
  EASY: { blurb: "Straightforward help desk issues at a manageable pace.", icon: Leaf, accent: "border-emerald-400 bg-emerald-50 text-emerald-800", complexity: "Basic", multiStep: "Rare" },
  MEDIUM: { blurb: "More frequent tickets; some need two consoles or deeper diagnosis.", icon: Zap, accent: "border-blue-400 bg-blue-50 text-blue-800", complexity: "Mixed", multiStep: "Moderate" },
  HARD: { blurb: "A consistently busy desk with multi-fault tickets — and plenty of quick fixes mixed in.", icon: Flame, accent: "border-red-400 bg-red-50 text-red-800", complexity: "Mixed + advanced", multiStep: "Frequent" },
};

function range([a, b]: [number, number]) {
  const fmt = (s: number) => (s >= 60 ? `${+(s / 60).toFixed(1)} min` : `${s} sec`);
  return a === b ? fmt(a) : `${fmt(a)} – ${fmt(b)}`;
}

/**
 * The sign-in workload step: choose Easy / Medium / Hard before the desk opens. Shown
 * after login, and whenever no simulation is running. If a session is already running
 * (e.g. after a sign-out), continuing it is the default; starting a new one ends it
 * first, with its results kept.
 */
export default function WorkloadPicker({ status, onStarted, onContinue }: { status: SimulationStatus; onStarted: () => void; onContinue: () => void }) {
  const [busy, setBusy] = useState<Difficulty | null>(null);
  const [error, setError] = useState<string | null>(null);
  const push = useToastStore((s) => s.push);
  const running = status.session;

  async function start(difficulty: Difficulty) {
    if (running && !confirm(`Start a new ${DIFFICULTY_LABELS[difficulty]} session? The running session ${running.code} will be ended and its results saved.`)) return;
    setBusy(difficulty);
    setError(null);
    const res = await fetch("/api/simulation/start", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ difficulty }) });
    const data = await res.json();
    setBusy(null);
    if (!res.ok) {
      setError(data.error ?? "Could not start the session");
      return;
    }
    push("success", `Session ${data.summary.session.code} started (${DIFFICULTY_LABELS[difficulty]}) with ${data.summary.generated.count} ticket(s) in the queue.`);
    window.dispatchEvent(new CustomEvent("mrta:simulation-restarted", { detail: data.summary }));
    onStarted();
  }

  return (
    <div className="absolute inset-0 z-[9500] flex items-center justify-center bg-slate-950/70 p-4 backdrop-blur-sm" onMouseDown={(e) => e.stopPropagation()}>
      <div role="dialog" aria-modal="true" aria-labelledby="workload-title" className="w-full max-w-3xl rounded-xl bg-white p-6 shadow-2xl">
        <div className="mb-1 flex items-center gap-2 text-blue-700">
          <Gauge size={18} />
          <h2 id="workload-title" className="text-base font-semibold text-slate-900">
            {running ? "Welcome back" : "Start your help desk shift"}
          </h2>
        </div>
        <p className="mb-4 text-xs text-slate-500">
          {running
            ? `A ${DIFFICULTY_LABELS[running.difficulty]} session (${running.code}) is ${running.status === "PAUSED" ? "paused" : "running"} — pick up where you left off, or start a new one.`
            : "Choose a workload. It sets how often tickets arrive, how deep they go, and how busy the queue stays. Every ticket is a real, fixable fault."}
        </p>

        {running && (
          <button
            onClick={onContinue}
            className="mb-4 flex w-full items-center justify-between rounded-lg border border-blue-300 bg-blue-50 px-4 py-3 text-left hover:bg-blue-100"
            autoFocus
          >
            <span>
              <span className="block text-sm font-semibold text-blue-900">Continue session {running.code}</span>
              <span className="text-[11px] text-blue-700">
                {DIFFICULTY_LABELS[running.difficulty]} · {status.stats.actionable} actionable · {status.stats.resolved}/{status.stats.total} resolved · started by {running.startedByName}
              </span>
            </span>
            <PlayCircle size={22} className="text-blue-700" />
          </button>
        )}

        <div className="grid gap-3 sm:grid-cols-3">
          {(Object.keys(DESCRIPTIONS) as Difficulty[]).map((d) => (
            <DifficultyCard key={d} difficulty={d} settings={status.config[d]} busy={busy === d} disabled={busy !== null} onPick={() => start(d)} newLabel={!!running} />
          ))}
        </div>
        {error && <p className="mt-3 text-xs text-red-600">{error}</p>}
        <p className="mt-4 text-right text-[11px]">
          <a href="/sessions" className="text-blue-700 hover:underline">
            Review past session results →
          </a>
        </p>
      </div>
    </div>
  );
}

function DifficultyCard({ difficulty, settings, busy, disabled, onPick, newLabel }: { difficulty: Difficulty; settings: WorkloadSettings; busy: boolean; disabled: boolean; onPick: () => void; newLabel: boolean }) {
  const meta = DESCRIPTIONS[difficulty];
  const Icon = meta.icon;
  return (
    <button
      onClick={onPick}
      disabled={disabled}
      data-difficulty={difficulty}
      className="flex flex-col rounded-lg border border-slate-200 p-4 text-left transition hover:border-blue-400 hover:shadow-md disabled:opacity-60"
    >
      <span className={`mb-2 inline-flex w-fit items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs font-semibold ${meta.accent}`}>
        <Icon size={12} /> {DIFFICULTY_LABELS[difficulty]}
      </span>
      <span className="mb-3 text-[11px] leading-snug text-slate-600">{meta.blurb}</span>
      <dl className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 text-[10.5px]">
        <dt className="text-slate-400">Opening queue</dt>
        <dd className="text-slate-700">{settings.initialTickets} tickets</dd>
        <dt className="text-slate-400">Arrivals</dt>
        <dd className="text-slate-700">every {range(settings.normalIntervalSec)}</dd>
        <dt className="text-slate-400">Empty queue</dt>
        <dd className="text-slate-700">every {range(settings.emptyQueueIntervalSec)}</dd>
        <dt className="text-slate-400">Target backlog</dt>
        <dd className="text-slate-700">{settings.targetBacklog[0]}–{settings.targetBacklog[1]}</dd>
        <dt className="text-slate-400">Complexity</dt>
        <dd className="text-slate-700">{meta.complexity}</dd>
        <dt className="text-slate-400">Multi-step</dt>
        <dd className="text-slate-700">{meta.multiStep}</dd>
      </dl>
      <span className="mt-3 flex items-center justify-center gap-1.5 rounded bg-blue-700 px-3 py-1.5 text-xs font-medium text-white">
        {busy && <Loader2 size={12} className="animate-spin" />}
        {busy ? "Preparing the desk…" : newLabel ? `New ${DIFFICULTY_LABELS[difficulty]} session` : `Start ${DIFFICULTY_LABELS[difficulty]}`}
      </span>
    </button>
  );
}
