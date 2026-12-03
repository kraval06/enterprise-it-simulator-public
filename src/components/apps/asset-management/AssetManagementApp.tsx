"use client";

import { useEffect, useMemo, useState } from "react";
import { Search } from "lucide-react";
import type { AssetListItem } from "./types";
import AssetDetail from "./AssetDetail";

const CATEGORIES = [
  "LAPTOP",
  "DESKTOP",
  "MONITOR",
  "DOCKING_STATION",
  "PRINTER",
  "MOBILE",
  "NETWORK_SWITCH",
  "ACCESS_POINT",
  "SCANNER",
  "SERVER",
  "OTHER",
];

const STATUS_STYLES: Record<string, string> = {
  IN_USE: "bg-emerald-100 text-emerald-700",
  IN_STORAGE: "bg-slate-200 text-slate-700",
  IN_REPAIR: "bg-amber-100 text-amber-700",
  RETIRED: "bg-slate-100 text-slate-400",
  LOST: "bg-red-100 text-red-700",
};

export default function AssetManagementApp() {
  const [assets, setAssets] = useState<AssetListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("");
  const [status, setStatus] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);

  async function load() {
    setLoading(true);
    const params = new URLSearchParams();
    if (query) params.set("q", query);
    if (category) params.set("category", category);
    if (status) params.set("status", status);
    const res = await fetch(`/api/assets?${params.toString()}`);
    const data = await res.json();
    if (res.ok) setAssets(data.assets);
    setLoading(false);
  }

  useEffect(() => {
    const t = setTimeout(load, 250);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, category, status]);

  const counts = useMemo(() => {
    const byStatus: Record<string, number> = {};
    for (const a of assets) byStatus[a.status] = (byStatus[a.status] ?? 0) + 1;
    return byStatus;
  }, [assets]);

  if (selectedId) {
    return (
      <AssetDetail
        assetId={selectedId}
        onBack={() => setSelectedId(null)}
        onChanged={load}
      />
    );
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-4 border-b border-slate-200 bg-slate-50 px-4 py-2 text-[11px]">
        <Metric label="In use" value={counts.IN_USE ?? 0} />
        <Metric label="In storage" value={counts.IN_STORAGE ?? 0} />
        <Metric label="In repair" value={counts.IN_REPAIR ?? 0} tone="warning" />
        <Metric label="Retired" value={counts.RETIRED ?? 0} />
        <Metric label="Total" value={assets.length} />
      </div>

      <div className="flex items-center gap-2 border-b border-slate-200 bg-white px-4 py-2">
        <div className="flex h-8 flex-1 items-center gap-2 rounded border border-slate-300 px-2">
          <Search size={14} className="text-slate-400" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search by asset tag, serial, model, computer name or person"
            className="w-full text-xs outline-none"
          />
        </div>
        <select value={category} onChange={(e) => setCategory(e.target.value)} className="h-8 rounded border border-slate-300 px-2 text-xs">
          <option value="">All categories</option>
          {CATEGORIES.map((c) => (
            <option key={c} value={c}>
              {c.replaceAll("_", " ")}
            </option>
          ))}
        </select>
        <select value={status} onChange={(e) => setStatus(e.target.value)} className="h-8 rounded border border-slate-300 px-2 text-xs">
          <option value="">All statuses</option>
          {Object.keys(STATUS_STYLES).map((s) => (
            <option key={s} value={s}>
              {s.replaceAll("_", " ")}
            </option>
          ))}
        </select>
      </div>

      <div className="mrta-scroll flex-1 overflow-auto">
        <table className="w-full border-collapse text-xs">
          <thead className="sticky top-0 bg-slate-100 text-left text-slate-600">
            <tr>
              <th className="px-3 py-2 font-medium">Asset Tag</th>
              <th className="px-3 py-2 font-medium">Category</th>
              <th className="px-3 py-2 font-medium">Manufacturer / Model</th>
              <th className="px-3 py-2 font-medium">Status</th>
              <th className="px-3 py-2 font-medium">Assigned To</th>
              <th className="px-3 py-2 font-medium">Location</th>
              <th className="px-3 py-2 font-medium">Warranty</th>
            </tr>
          </thead>
          <tbody>
            {assets.map((a) => (
              <tr key={a.id} onClick={() => setSelectedId(a.id)} className="cursor-pointer border-b border-slate-100 hover:bg-blue-50">
                <td className="px-3 py-1.5 font-mono text-slate-700">{a.assetTag}</td>
                <td className="px-3 py-1.5 text-slate-600">{a.category.replaceAll("_", " ")}</td>
                <td className="px-3 py-1.5 text-slate-800">
                  {a.manufacturer} {a.model}
                </td>
                <td className="px-3 py-1.5">
                  <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${STATUS_STYLES[a.status]}`}>
                    {a.status.replaceAll("_", " ")}
                  </span>
                </td>
                <td className="px-3 py-1.5 text-slate-600">{a.assignedEmployee?.displayName ?? "—"}</td>
                <td className="px-3 py-1.5 text-slate-500">{a.location}</td>
                <td className="px-3 py-1.5 text-slate-500">{new Date(a.warrantyExpiration).toLocaleDateString()}</td>
              </tr>
            ))}
            {!loading && assets.length === 0 && (
              <tr>
                <td colSpan={7} className="px-3 py-8 text-center text-slate-400">
                  No assets match this search.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <div className="border-t border-slate-200 bg-slate-50 px-4 py-1.5 text-[11px] text-slate-500">
        {loading ? "Loading…" : `${assets.length} asset${assets.length === 1 ? "" : "s"}`}
      </div>
    </div>
  );
}

function Metric({ label, value, tone }: { label: string; value: number; tone?: "warning" }) {
  return (
    <div className="flex items-baseline gap-1.5">
      <span className={`text-base font-semibold ${tone === "warning" && value > 0 ? "text-amber-600" : "text-slate-800"}`}>{value}</span>
      <span className="text-slate-500">{label}</span>
    </div>
  );
}
