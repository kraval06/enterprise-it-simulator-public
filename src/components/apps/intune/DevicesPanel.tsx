"use client";

import { useEffect, useMemo, useState } from "react";
import { Search } from "lucide-react";
import type { DeviceListItem } from "./types";
import DeviceDetail from "./DeviceDetail";
import ContextMenu from "@/components/shared/ContextMenu";
import { useToastStore } from "@/store/toastStore";

const COMPLIANCE_STYLES: Record<string, string> = {
  COMPLIANT: "bg-emerald-100 text-emerald-700",
  NONCOMPLIANT: "bg-red-100 text-red-700",
  IN_GRACE_PERIOD: "bg-amber-100 text-amber-700",
  NOT_EVALUATED: "bg-slate-200 text-slate-600",
  UNKNOWN: "bg-slate-100 text-slate-500",
};

export default function DevicesPanel() {
  const [devices, setDevices] = useState<DeviceListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [complianceStatus, setComplianceStatus] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; device: DeviceListItem } | null>(null);
  const push = useToastStore((s) => s.push);

  async function load() {
    setLoading(true);
    const params = new URLSearchParams();
    if (query) params.set("q", query);
    if (complianceStatus) params.set("complianceStatus", complianceStatus);
    const res = await fetch(`/api/devices?${params.toString()}`);
    const data = await res.json();
    if (res.ok) setDevices(data.devices);
    setLoading(false);
  }

  useEffect(() => {
    const t = setTimeout(load, 250);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, complianceStatus]);

  async function runAction(deviceId: string, action: "sync" | "restart", hostname: string) {
    const res = await fetch(`/api/devices/${deviceId}/actions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action }),
    });
    const data = await res.json();
    if (!res.ok) {
      push("error", data.error ?? "Action failed");
      return;
    }
    if (action === "sync") {
      push(data.device.complianceStatus === "COMPLIANT" ? "success" : "error", `Sync complete — ${hostname} is ${data.device.complianceStatus.replaceAll("_", " ")}.`);
    } else {
      push("success", `Restart completed for ${hostname}.`);
    }
    await load();
  }

  const counts = useMemo(() => {
    const byStatus: Record<string, number> = {};
    for (const d of devices) byStatus[d.complianceStatus] = (byStatus[d.complianceStatus] ?? 0) + 1;
    return byStatus;
  }, [devices]);

  if (selectedId) {
    return <DeviceDetail deviceId={selectedId} onBack={() => setSelectedId(null)} onChanged={load} />;
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-4 border-b border-slate-200 bg-slate-50 px-4 py-2 text-[11px]">
        <Metric label="Compliant" value={counts.COMPLIANT ?? 0} />
        <Metric label="Noncompliant" value={counts.NONCOMPLIANT ?? 0} tone="danger" />
        <Metric label="Not evaluated" value={counts.NOT_EVALUATED ?? 0} />
        <Metric label="Total managed" value={devices.length} />
      </div>

      <div className="flex items-center gap-2 border-b border-slate-200 bg-white px-4 py-2">
        <div className="flex h-8 flex-1 items-center gap-2 rounded border border-slate-300 px-2">
          <Search size={14} className="text-slate-400" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search by hostname or IP address"
            className="w-full text-xs outline-none"
          />
        </div>
        <select value={complianceStatus} onChange={(e) => setComplianceStatus(e.target.value)} className="h-8 rounded border border-slate-300 px-2 text-xs">
          <option value="">All compliance states</option>
          {Object.keys(COMPLIANCE_STYLES).map((s) => (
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
              <th className="px-3 py-2 font-medium">Device name</th>
              <th className="px-3 py-2 font-medium">Primary user</th>
              <th className="px-3 py-2 font-medium">OS version</th>
              <th className="px-3 py-2 font-medium">Compliance</th>
              <th className="px-3 py-2 font-medium">Last check-in</th>
              <th className="px-3 py-2 font-medium">Enrolled</th>
            </tr>
          </thead>
          <tbody>
            {devices.map((d) => (
              <tr
                key={d.id}
                onClick={() => setSelectedId(d.id)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setMenu({ x: e.clientX, y: e.clientY, device: d });
                }}
                className="cursor-pointer border-b border-slate-100 hover:bg-blue-50"
              >
                <td className="px-3 py-1.5 font-mono text-slate-700">{d.hostname}</td>
                <td className="px-3 py-1.5 text-slate-600">{d.assignedEmployee?.displayName ?? "Unassigned"}</td>
                <td className="px-3 py-1.5 text-slate-500">
                  {d.operatingSystem} {d.osVersion}
                </td>
                <td className="px-3 py-1.5">
                  <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${COMPLIANCE_STYLES[d.complianceStatus]}`}>
                    {d.complianceStatus.replaceAll("_", " ")}
                  </span>
                </td>
                <td className="px-3 py-1.5 text-slate-500">{d.lastCheckIn ? new Date(d.lastCheckIn).toLocaleString() : "Never"}</td>
                <td className="px-3 py-1.5">{d.intuneEnrolled ? <span className="text-emerald-600">Yes</span> : <span className="text-amber-600">No</span>}</td>
              </tr>
            ))}
            {!loading && devices.length === 0 && (
              <tr>
                <td colSpan={6} className="px-3 py-8 text-center text-slate-400">
                  No devices match this search.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          items={[
            { label: "Open device", onClick: () => setSelectedId(menu.device.id) },
            { label: "Sync", onClick: () => runAction(menu.device.id, "sync", menu.device.hostname) },
            { label: "Restart", onClick: () => runAction(menu.device.id, "restart", menu.device.hostname) },
          ]}
        />
      )}
    </div>
  );
}

function Metric({ label, value, tone }: { label: string; value: number; tone?: "danger" }) {
  return (
    <div className="flex items-baseline gap-1.5">
      <span className={`text-base font-semibold ${tone === "danger" && value > 0 ? "text-red-600" : "text-slate-800"}`}>{value}</span>
      <span className="text-slate-500">{label}</span>
    </div>
  );
}
