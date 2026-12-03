"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Flag, Loader2, X } from "lucide-react";
import type { SimulationStatus } from "@/lib/client/simulationTypes";
import { DIFFICULTY_LABELS } from "@/lib/workload";

/**
 * Start menu > End Session confirmation. Ending finalizes the session server-side
 * (stops arrivals, records the end time, freezes the statistics) and then opens the
 * session summary dashboard. Unlike Sign out, the simulation does not keep running.
 */
export default function EndSessionDialog({ status, onClose }: { status: SimulationStatus | null; onClose: () => void }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const session = status?.session ?? null;

  async function end() {
    setBusy(true);
    setError(null);
    const res = await fetch("/api/simulation/end", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ confirm: true }) });
    const data = await res.json();
    if (!res.ok) {
      setBusy(false);
      setError(data.error ?? "Could not end the session");
      return;
    }
    router.push(`/session/${data.stats.session.id}`);
  }

  return (
    <div className="absolute inset-0 z-[9600] flex items-center justify-center bg-slate-950/60 p-4" onMouseDown={(e) => e.stopPropagation()}>
      <div role="alertdialog" aria-modal="true" aria-labelledby="end-session-title" className="w-full max-w-md rounded-xl bg-white p-5 shadow-2xl">
        <div className="mb-3 flex items-start justify-between">
          <h2 id="end-session-title" className="flex items-center gap-2 text-sm font-semibold text-slate-900">
            <Flag size={16} className="text-amber-600" /> End this help desk session?
          </h2>
          <button onClick={onClose} aria-label="Cancel" className="rounded p-1 text-slate-400 hover:bg-slate-100">
            <X size={14} />
          </button>
        </div>
        {session ? (
          <>
            <p className="mb-2 text-xs text-slate-600">
              Session <span className="font-mono font-medium">{session.code}</span> ({DIFFICULTY_LABELS[session.difficulty]}) will be finalized:
            </p>
            <ul className="mb-4 list-disc space-y-0.5 pl-5 text-xs text-slate-600">
              <li>New tickets stop arriving immediately.</li>
              <li>Your statistics and score are calculated and saved — nothing is deleted.</li>
              <li>
                {status!.stats.actionable} actionable ticket(s) will be recorded as unresolved.
              </li>
              <li>You&apos;ll see your session summary, then can sign out and start a new one.</li>
            </ul>
          </>
        ) : (
          <p className="mb-4 text-xs text-slate-600">There is no running simulation session to end.</p>
        )}
        {error && <p className="mb-3 text-xs text-red-600">{error}</p>}
        <div className="flex justify-end gap-2">
          <button onClick={onClose} className="rounded border border-slate-300 px-3 py-1.5 text-xs text-slate-700 hover:bg-slate-50">
            Keep working
          </button>
          <button
            onClick={end}
            disabled={!session || busy}
            className="flex items-center gap-1.5 rounded bg-amber-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-amber-700 disabled:opacity-50"
          >
            {busy && <Loader2 size={12} className="animate-spin" />} End Session &amp; view results
          </button>
        </div>
      </div>
    </div>
  );
}
