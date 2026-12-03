"use client";

import { useState } from "react";
import { AlertTriangle, Loader2, RotateCcw, X } from "lucide-react";
import { useToastStore } from "@/store/toastStore";
import { DIFFICULTIES, DIFFICULTY_LABELS, type Difficulty } from "@/lib/workload";

export interface RestartSummary {
  session: { id: string; code: string; startedAt: string; difficulty: Difficulty };
  previousSessionCode: string | null;
  archived: { tickets: number };
  repaired: Record<string, number>;
  generated: { count: number; numbers: string[] };
}

const DEFAULT_COUNT = 10;

/**
 * Confirmation for Service Desk > Restart Simulation. Requires ticking an explicit
 * acknowledgement before the button enables; the API additionally requires
 * `confirm: true` and administrator role. The old session's results and tickets are
 * kept (ended + archived), never deleted.
 */
export default function RestartSimulationDialog({
  sessionCode,
  difficulty: currentDifficulty,
  ticketTotal,
  onClose,
  onRestarted,
}: {
  sessionCode: string | null;
  difficulty: Difficulty;
  ticketTotal: number;
  onClose: () => void;
  onRestarted: (summary: RestartSummary) => void;
}) {
  const [acknowledged, setAcknowledged] = useState(false);
  const [count, setCount] = useState(DEFAULT_COUNT);
  const [difficulty, setDifficulty] = useState<Difficulty>(currentDifficulty);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const push = useToastStore((s) => s.push);

  async function restart() {
    setBusy(true);
    setError(null);
    const res = await fetch("/api/simulation/restart", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ confirm: true, ticketCount: count, difficulty }),
    });
    const data = await res.json();
    setBusy(false);
    if (!res.ok) {
      setError(data.error ?? "Restart failed");
      return;
    }
    const summary = data.summary as RestartSummary;
    const repaired = Object.values(summary.repaired).reduce((a, b) => a + b, 0);
    push(
      "success",
      `Simulation ${summary.session.code} started: ${summary.archived.tickets} unresolved ticket(s) archived, ${repaired} fault(s) repaired, ${summary.generated.count} new ticket(s) generated.`
    );
    window.dispatchEvent(new CustomEvent("mrta:simulation-restarted", { detail: summary }));
    onRestarted(summary);
  }

  return (
    <div className="absolute inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4" role="dialog" aria-modal="true" aria-labelledby="restart-sim-title">
      <div className="w-full max-w-lg rounded-lg border border-slate-200 bg-white shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
          <h2 id="restart-sim-title" className="flex items-center gap-2 text-sm font-semibold text-slate-800">
            <AlertTriangle size={16} className="text-amber-500" /> Restart simulation?
          </h2>
          <button onClick={onClose} disabled={busy} className="rounded p-1 text-slate-400 hover:bg-slate-100" aria-label="Close">
            <X size={14} />
          </button>
        </div>
        <div className="space-y-3 px-4 py-3 text-xs text-slate-600">
          <p>
            This ends the current simulation{sessionCode ? <> (<span className="font-mono">{sessionCode}</span>)</> : null} and starts a new one:
          </p>
          <ul className="list-disc space-y-1 pl-5">
            <li>
              <span className="font-medium text-red-700">Ends the current session</span> and freezes its statistics. Its {ticketTotal} ticket(s) stay in the
              history: any still unresolved are <span className="font-medium">archived</span> (visible under the Archived filter), never deleted.
            </li>
            <li>Repairs every fault the old tickets introduced (locked/disabled accounts, offline devices, wrong DNS, stopped services, printers, failed hardware, firewall rules, sign-in blocks, deny-group memberships) back to the clean baseline.</li>
            <li>Starts a new session and generates a fresh batch of tickets, each backed by a real underlying issue with an automated resolution check.</li>
          </ul>
          <p className="rounded bg-slate-50 px-2 py-1.5 text-slate-500">
            Kept as-is: the employee directory, devices and hardware inventory, groups/OUs/policies, the knowledge base, operator accounts, and settings.
          </p>
          <label className="flex items-center gap-2">
            <span className="font-medium text-slate-700">Workload</span>
            <select value={difficulty} onChange={(e) => setDifficulty(e.target.value as Difficulty)} disabled={busy} className="rounded border border-slate-300 px-2 py-1">
              {DIFFICULTIES.map((d) => (
                <option key={d} value={d}>
                  {DIFFICULTY_LABELS[d]}
                </option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-2">
            <span className="font-medium text-slate-700">New tickets to generate</span>
            <input
              type="number"
              min={3}
              max={25}
              value={count}
              onChange={(e) => setCount(Number(e.target.value))}
              disabled={busy}
              className="w-16 rounded border border-slate-300 px-2 py-1"
            />
          </label>
          <label className="flex items-start gap-2 rounded border border-red-200 bg-red-50 px-2 py-2 text-red-800">
            <input type="checkbox" checked={acknowledged} onChange={(e) => setAcknowledged(e.target.checked)} disabled={busy} className="mt-0.5" />
            <span>I understand the current session ends now and its unresolved tickets will be archived.</span>
          </label>
          {error && <p className="rounded bg-red-50 px-2 py-1.5 text-red-700">{error}</p>}
        </div>
        <div className="flex justify-end gap-2 border-t border-slate-200 px-4 py-3">
          <button onClick={onClose} disabled={busy} className="rounded px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-100">
            Cancel
          </button>
          <button
            onClick={restart}
            disabled={!acknowledged || busy || count < 3 || count > 25}
            className="flex items-center gap-1.5 rounded bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-50"
          >
            {busy ? <Loader2 size={13} className="animate-spin" /> : <RotateCcw size={13} />}
            {busy ? "Restarting — repairing faults and generating tickets…" : "Restart simulation"}
          </button>
        </div>
      </div>
    </div>
  );
}
