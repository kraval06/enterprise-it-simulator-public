"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, Loader2, Play } from "lucide-react";
import { useToastStore } from "@/store/toastStore";

interface Tools {
  problems: { id: string; kind: string; symptom: string; source: string; event?: string | null }[];
  operations: { id: string; label: string; description: string; group: string }[];
}

/** Reliability history and the maintenance operations Windows has for app and OS trouble. */
export default function SystemToolsApp({ deviceId, onChanged }: { deviceId: string; onChanged: () => void }) {
  const push = useToastStore((s) => s.push);
  const [tools, setTools] = useState<Tools | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const load = useCallback(async () => {
    const res = await fetch(`/api/devices/${deviceId}/system-tools`).catch(() => null);
    if (res?.ok) setTools(await res.json());
  }, [deviceId]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load on mount
    load();
  }, [load]);
  async function run(op: string) {
    setBusy(op);
    const res = await fetch(`/api/devices/${deviceId}/system-tools`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ op }) }).catch(() => null);
    setBusy(null);
    if (!res) return push("error", "The simulator server didn't respond.");
    const data = await res.json();
    push(res.ok ? "success" : "error", data.message ?? data.error);
    if (res.ok) setTools({ problems: data.problems, operations: data.operations });
    onChanged();
  }
  if (!tools) return <div className="flex h-full items-center justify-center text-slate-400"><Loader2 className="animate-spin" size={20} /></div>;
  const groups = [...new Set(tools.operations.map((o) => o.group))];
  return (
    <div className="mrta-scroll h-full space-y-4 overflow-auto p-4 text-xs" data-testid="remote-app-systemtools">
      <section>
        <h3 className="mb-1 font-semibold text-slate-700">Reliability history</h3>
        {tools.problems.length === 0 ? (
          <p className="flex items-center gap-1 text-emerald-700"><CheckCircle2 size={13} /> No recent problems recorded.</p>
        ) : (
          <ul className="space-y-1">
            {tools.problems.map((p) => (
              <li key={p.id} data-problem={p.kind} className="flex items-start gap-1.5 rounded border border-amber-200 bg-amber-50 px-3 py-1.5 text-amber-900">
                <AlertTriangle size={13} className="mt-0.5 shrink-0" />
                <span>{p.symptom}{p.source ? ` (${p.source})` : ""}{p.event ? `. ${p.event}` : ""}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
      {groups.map((g) => (
        <section key={g}>
          <h3 className="mb-1 font-semibold text-slate-700">{g}</h3>
          <div className="space-y-1">
            {tools.operations.filter((o) => o.group === g).map((o) => (
              <div key={o.id} data-op={o.id} className="flex items-center justify-between gap-3 rounded border border-slate-100 px-3 py-1.5">
                <div className="min-w-0">
                  <p className="font-medium text-slate-800">{o.label}</p>
                  <p className="text-slate-500">{o.description}</p>
                </div>
                <button onClick={() => run(o.id)} disabled={busy !== null} className="flex shrink-0 items-center gap-1 rounded border border-slate-300 px-2 py-1 hover:bg-slate-50 disabled:opacity-50">
                  {busy === o.id ? <Loader2 size={11} className="animate-spin" /> : <Play size={10} />} Run
                </button>
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
