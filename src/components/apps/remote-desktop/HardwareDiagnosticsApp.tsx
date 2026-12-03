"use client";

import { useCallback, useEffect, useState } from "react";
import { Loader2, Stethoscope } from "lucide-react";
import { DiagnosticsTable } from "@/components/apps/service-desk/RepairsPanel";
import { useToastStore } from "@/store/toastStore";

interface Hardware {
  hostname: string;
  model: string | null;
  manufacturer: string | null;
  serialNumber: string | null;
  components: { id: string; kind: string; label: string; name: string; status: string; reading: string }[];
  diagnosticRuns: { id: string; passed: boolean; createdAt: string; results: { kind: string; label: string; name: string; verdict: string; reading: string }[] }[];
}

/** The OEM diagnostics. Read-only: a replacement is an on-site work order from the Service Desk. */
export default function HardwareDiagnosticsApp({ deviceId }: { deviceId: string }) {
  const push = useToastStore((s) => s.push);
  const [hw, setHw] = useState<Hardware | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    const res = await fetch(`/api/devices/${deviceId}/hardware`).catch(() => null);
    if (res?.ok) setHw((await res.json()).hardware);
  }, [deviceId]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load on mount
    load();
  }, [load]);
  async function run() {
    setBusy(true);
    const res = await fetch(`/api/devices/${deviceId}/hardware`, { method: "POST" }).catch(() => null);
    setBusy(false);
    if (!res?.ok) return push("error", "Diagnostics couldn't run.");
    setHw((await res.json()).hardware);
  }
  if (!hw) return <div className="flex h-full items-center justify-center text-slate-400"><Loader2 className="animate-spin" size={20} /></div>;
  const latest = hw.diagnosticRuns[0];
  return (
    <div className="mrta-scroll h-full space-y-3 overflow-auto p-4 text-xs" data-testid="remote-app-hardware">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-slate-600">{hw.manufacturer} {hw.model} · Serial {hw.serialNumber ?? "unknown"}</p>
        <button onClick={run} disabled={busy} data-testid="run-diagnostics" className="ml-auto flex items-center gap-1 rounded bg-blue-700 px-2.5 py-1.5 font-medium text-white hover:bg-blue-800 disabled:opacity-50"><Stethoscope size={12} /> Run diagnostics</button>
      </div>
      {latest ? (
        <>
          <p className={latest.passed ? "text-emerald-700" : "font-medium text-red-700"}>{latest.passed ? "All tests passed" : "Problems found"} · {new Date(latest.createdAt).toLocaleTimeString()}</p>
          <DiagnosticsTable lines={latest.results} />
        </>
      ) : (
        <p className="text-slate-500">Run diagnostics to test this computer&rsquo;s hardware.</p>
      )}
      <p className="text-[11px] text-slate-400">Physical repairs can&rsquo;t be done from here. Create a work order on the ticket in Service Desk.</p>
    </div>
  );
}
