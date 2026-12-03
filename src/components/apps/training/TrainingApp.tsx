"use client";

import { useEffect, useState } from "react";
import { GraduationCap, Loader2, CheckCircle2, XCircle, Play, ClipboardCheck } from "lucide-react";
import { useToastStore } from "@/store/toastStore";

interface Attempt {
  id: string;
  startedAt: string;
  completedAt: string | null;
  score: number | null;
  passed: boolean | null;
}

interface Scenario {
  id: string;
  title: string;
  mode: "GUIDED" | "INDEPENDENT" | "CHALLENGE";
  description: string;
  difficulty: number;
  relatedTicket: { id: string; number: string; shortDescription: string; status: string } | null;
  attempts: Attempt[];
}

interface RubricCheck {
  label: string;
  passed: boolean;
  weight: number;
  detail: string;
}

const MODE_STYLES: Record<string, string> = {
  GUIDED: "bg-emerald-100 text-emerald-700",
  INDEPENDENT: "bg-blue-100 text-blue-700",
  CHALLENGE: "bg-red-100 text-red-700",
};

export default function TrainingApp() {
  const [scenarios, setScenarios] = useState<Scenario[]>([]);
  const [activeAttempt, setActiveAttempt] = useState<{ attemptId: string; scenario: Scenario } | null>(null);
  const [lastResult, setLastResult] = useState<{ checks: RubricCheck[]; score: number; passed: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const push = useToastStore((s) => s.push);

  async function load() {
    const res = await fetch("/api/training/scenarios");
    const data = await res.json();
    if (res.ok) setScenarios(data.scenarios);
  }

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional fetch on mount
    load();
  }, []);

  async function start(scenario: Scenario) {
    setBusy(true);
    const res = await fetch(`/api/training/scenarios/${scenario.id}/start`, { method: "POST" });
    const data = await res.json();
    setBusy(false);
    if (!res.ok) {
      push("error", "Failed to start scenario");
      return;
    }
    setLastResult(null);
    setActiveAttempt({ attemptId: data.attempt.id, scenario });
  }

  async function complete() {
    if (!activeAttempt) return;
    setBusy(true);
    const res = await fetch(`/api/training/attempts/${activeAttempt.attemptId}/complete`, { method: "POST" });
    const data = await res.json();
    setBusy(false);
    if (!res.ok) {
      push("error", data.error ?? "Failed to score attempt");
      return;
    }
    setLastResult({ checks: data.checks, score: data.attempt.score, passed: data.attempt.passed });
    push(data.attempt.passed ? "success" : "info", `Scored ${data.attempt.score}/100.`);
    await load();
  }

  if (activeAttempt) {
    const { scenario } = activeAttempt;
    return (
      <div className="mrta-scroll h-full overflow-auto p-4 text-sm">
        <button onClick={() => setActiveAttempt(null)} className="mb-3 text-xs text-slate-500 hover:text-slate-700">
          ← Back to scenarios
        </button>
        <h2 className="mb-1 font-semibold text-slate-800">{scenario.title}</h2>
        <span className={`mb-3 inline-block rounded px-1.5 py-0.5 text-[10px] font-medium ${MODE_STYLES[scenario.mode]}`}>{scenario.mode}</span>
        <p className="mb-4 text-xs text-slate-600">{scenario.description}</p>

        {scenario.relatedTicket ? (
          <div className="mb-4 rounded border border-blue-200 bg-blue-50 p-3 text-xs">
            <p className="font-medium text-slate-700">
              Open the Service Desk and work ticket <span className="font-mono">{scenario.relatedTicket.number}</span>: {scenario.relatedTicket.shortDescription}
            </p>
            <p className="mt-1 text-slate-600">
              Diagnose the real root cause using whichever tools make sense (Remote Desktop, the terminal, Active Directory, Intune,
              etc.), add work notes documenting what you did, and resolve the ticket for real — the simulator only accepts a
              resolution once the underlying issue is actually fixed.
            </p>
            {scenario.mode === "GUIDED" && (
              <p className="mt-2 rounded bg-white p-2 text-slate-600">
                <span className="font-medium">Hint:</span> check the Knowledge Base for an article in the same category as this
                ticket — most seeded scenarios have a matching procedure already written up.
              </p>
            )}
          </div>
        ) : (
          <p className="mb-4 text-xs text-amber-600">No ticket is linked to this scenario — it cannot be scored automatically.</p>
        )}

        {!lastResult ? (
          <button onClick={complete} disabled={busy} className="flex items-center gap-1.5 rounded bg-blue-700 px-3 py-2 text-xs font-medium text-white disabled:opacity-60">
            {busy ? <Loader2 size={13} className="animate-spin" /> : <ClipboardCheck size={13} />}
            I&rsquo;m done — score my attempt
          </button>
        ) : (
          <div>
            <div className={`mb-3 flex items-center gap-2 rounded border p-3 text-sm font-medium ${lastResult.passed ? "border-emerald-200 bg-emerald-50 text-emerald-700" : "border-red-200 bg-red-50 text-red-700"}`}>
              {lastResult.passed ? <CheckCircle2 size={16} /> : <XCircle size={16} />}
              Score: {lastResult.score}/100 — {lastResult.passed ? "Passed" : "Not yet passing (70+ required)"}
            </div>
            <div className="space-y-1.5">
              {lastResult.checks.map((c, i) => (
                <div key={i} className={`rounded border px-3 py-2 text-xs ${c.passed ? "border-emerald-100 bg-emerald-50" : "border-slate-200 bg-slate-50"}`}>
                  <p className="font-medium text-slate-700">
                    {c.passed ? "✓" : "✗"} {c.label} <span className="text-slate-400">({c.weight} pts)</span>
                  </p>
                  <p className="text-slate-600">{c.detail}</p>
                </div>
              ))}
            </div>
            {!lastResult.passed && (
              <button onClick={() => setLastResult(null)} className="mt-3 rounded bg-slate-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800">
                Keep working — re-score when ready
              </button>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="mrta-scroll h-full overflow-auto p-4">
      <p className="mb-4 rounded border border-slate-200 bg-slate-50 p-3 text-xs text-slate-600">
        Each scenario links to a real ticket with a genuinely broken underlying system. Scoring reuses the exact same
        resolution check the Service Desk itself enforces — there is no separate, softer &ldquo;training mode&rdquo; validation.
      </p>
      <div className="space-y-3">
        {scenarios.map((s) => {
          const best = s.attempts.find((a) => a.score !== null);
          return (
            <div key={s.id} className="rounded border border-slate-200 p-3">
              <div className="mb-1 flex items-center justify-between">
                <h3 className="flex items-center gap-1.5 text-sm font-semibold text-slate-800">
                  <GraduationCap size={14} /> {s.title}
                </h3>
                <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${MODE_STYLES[s.mode]}`}>{s.mode}</span>
              </div>
              <p className="mb-2 text-xs text-slate-600">{s.description}</p>
              <div className="flex items-center justify-between">
                <p className="text-[11px] text-slate-400">
                  Difficulty {s.difficulty}/5 {best && `· Best score: ${best.score}/100 (${best.passed ? "passed" : "not passing"})`}
                </p>
                <button onClick={() => start(s)} disabled={busy} className="flex items-center gap-1.5 rounded bg-blue-700 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-60">
                  <Play size={11} /> Start
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
