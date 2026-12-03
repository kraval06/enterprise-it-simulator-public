"use client";

import { ShieldAlert } from "lucide-react";
import { useRiskStore } from "@/store/riskStore";

/** The one confirmation dialog for high-risk administrative actions. */
export default function RiskConfirmHost() {
  const pending = useRiskStore((s) => s.pending);
  const clear = useRiskStore((s) => s.clear);
  if (!pending) return null;
  const answer = (ok: boolean) => {
    pending.resolve(ok);
    clear();
  };
  return (
    <div className="fixed inset-0 z-[100000] flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true" aria-labelledby="risk-title" data-testid="risk-confirm">
      <div className="w-full max-w-md rounded-lg bg-white p-4 shadow-xl">
        <div className="flex items-start gap-2">
          <ShieldAlert size={18} className="mt-0.5 shrink-0 text-amber-600" />
          <div>
            <h2 id="risk-title" className="text-sm font-semibold text-slate-800">{pending.title}</h2>
            <p className="mt-1 text-xs text-slate-600">{pending.warning}</p>
          </div>
        </div>
        <div className="mt-4 flex justify-end gap-2">
          <button onClick={() => answer(false)} autoFocus className="rounded border border-slate-300 px-3 py-1.5 text-xs hover:bg-slate-50">Cancel</button>
          <button onClick={() => answer(true)} data-testid="risk-confirm-yes" className="rounded bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-700">Continue</button>
        </div>
      </div>
    </div>
  );
}
