"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, Loader2, RotateCw, XCircle } from "lucide-react";
import { AppIcon } from "@/components/icons/appIcons";
import type { LaunchResult } from "@/server/services/remoteAppService";

/**
 * An installed application started on the remote computer. What it shows comes from the
 * server's launch check (remoteAppService.launchRemoteApp): the computer's real install,
 * its active software faults, its network and shared-service outages. Starting it again
 * re-runs that check, so after a fix in System Tools you can confirm the app now opens.
 */
export default function InstalledAppWindow({ deviceId, appKey, iconKey, revision }: { deviceId: string; appKey: string; iconKey: string; revision: number }) {
  const [result, setResult] = useState<LaunchResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const launch = useCallback(async () => {
    setBusy(true);
    const res = await fetch(`/api/devices/${deviceId}/apps?launch=${encodeURIComponent(appKey)}`).catch(() => null);
    setBusy(false);
    if (!res) return setError("The simulator server didn't respond.");
    const data = await res.json();
    if (!res.ok) return setError(data.error ?? "The application didn't start.");
    setError(null);
    setResult(data.launch);
  }, [deviceId, appKey]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- start the app when the window opens, and after changes
    launch();
  }, [launch, revision]);

  const tone = result?.state === "FAILED" ? "border-red-200 bg-red-50 text-red-800" : result?.state === "DEGRADED" ? "border-amber-200 bg-amber-50 text-amber-900" : "border-emerald-200 bg-emerald-50 text-emerald-800";
  return (
    <div className="mrta-scroll flex h-full flex-col overflow-auto p-5 text-sm" data-testid={`remote-app-${appKey}`}>
      <div className="mb-4 flex items-center gap-3">
        <AppIcon iconKey={iconKey} size={40} />
        <div className="min-w-0">
          <p className="truncate text-base font-semibold text-slate-800">{result?.title ?? "Starting…"}</p>
          <p className="text-[11px] text-slate-500">{result ? `${result.product}${result.version ? ` · version ${result.version}` : ""}` : ""}</p>
        </div>
        <button onClick={launch} disabled={busy} className="ml-auto flex items-center gap-1 rounded border border-slate-300 px-2.5 py-1.5 text-xs hover:bg-slate-50 disabled:opacity-50">
          {busy ? <Loader2 size={12} className="animate-spin" /> : <RotateCw size={12} />} Restart app
        </button>
      </div>
      {error && <p className="rounded border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">{error}</p>}
      {result && (
        <div data-testid="remote-app-launch" data-state={result.state} className={`rounded border px-3 py-2.5 text-xs ${tone}`}>
          <p className="mb-1 flex items-center gap-1.5 font-semibold">
            {result.state === "FAILED" ? <XCircle size={14} /> : result.state === "DEGRADED" ? <AlertTriangle size={14} /> : <CheckCircle2 size={14} />}
            {result.state === "FAILED" ? `${result.title} couldn't start` : result.state === "DEGRADED" ? `${result.title} started with problems` : `${result.title} is running`}
          </p>
          <ul className="space-y-1">
            {result.messages.map((m) => (
              <li key={m}>{m}</li>
            ))}
          </ul>
        </div>
      )}
      <p className="mt-4 text-[11px] text-slate-400">This is what the user sees when they open it on this computer. Fixes are made with the tools here (System Tools, Settings, Services…); opening the app doesn&apos;t change anything.</p>
    </div>
  );
}
