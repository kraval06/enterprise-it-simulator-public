"use client";

import { useEffect, useState } from "react";
import { AlertTriangle } from "lucide-react";

interface Lifecycle {
  conditionRating: string;
  totalRepairCost: number;
  warranty: string;
  warrantyExpiration: string;
  workOrders: { id: string; number: string; status: string; componentKind: string; createdAt: string; cost: number }[];
  repeatFailures: { kind: string; label: string; count: number }[];
  retirementRecommended: boolean;
  retirementReasons: string[];
  components: { kind: string; name: string; status: string; replacements: number; spec: string | null }[];
}

/** Repairs, replaced components, cost and whether it's time to retire this asset. */
export default function AssetLifecyclePanel({ assetId }: { assetId: string }) {
  const [lc, setLc] = useState<Lifecycle | null>(null);
  useEffect(() => {
    let alive = true;
    fetch(`/api/assets/${assetId}/lifecycle`).then((r) => (r.ok ? r.json() : null)).then((d) => alive && d && setLc(d.lifecycle)).catch(() => undefined);
    return () => { alive = false; };
  }, [assetId]);
  if (!lc) return null;
  const replaced = lc.components.filter((c) => c.replacements > 0);
  return (
    <div className="space-y-2 text-xs" data-testid="asset-lifecycle">
      <p className="font-medium text-slate-500">Lifecycle</p>
      <dl className="grid grid-cols-3 gap-2">
        <div><dt className="text-[11px] text-slate-400">Condition</dt><dd>{lc.conditionRating}</dd></div>
        <div><dt className="text-[11px] text-slate-400">Warranty</dt><dd>{lc.warranty} ({new Date(lc.warrantyExpiration).toLocaleDateString()})</dd></div>
        <div><dt className="text-[11px] text-slate-400">Total repair cost</dt><dd>${lc.totalRepairCost.toFixed(2)}</dd></div>
      </dl>
      {lc.retirementRecommended && (
        <div className="flex items-start gap-1.5 rounded border border-amber-200 bg-amber-50 px-3 py-2 text-amber-900">
          <AlertTriangle size={13} className="mt-0.5 shrink-0" />
          <div><p className="font-medium">Retirement recommended</p>{lc.retirementReasons.map((r) => <p key={r}>{r}</p>)}</div>
        </div>
      )}
      {replaced.length > 0 && <p className="text-slate-600">Replaced components: {replaced.map((c) => `${c.name} (${c.replacements})`).join(", ")}</p>}
      {lc.workOrders.length > 0 ? (
        <ul className="space-y-1">
          {lc.workOrders.map((w) => (
            <li key={w.id} className="flex justify-between rounded border border-slate-100 px-2 py-1">
              <span><span className="font-mono">{w.number}</span> {w.componentKind.toLowerCase()} · {w.status.replaceAll("_", " ").toLowerCase()}</span>
              <span className="text-slate-500">${w.cost.toFixed(2)}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-slate-500">No repair work orders on this asset.</p>
      )}
    </div>
  );
}
