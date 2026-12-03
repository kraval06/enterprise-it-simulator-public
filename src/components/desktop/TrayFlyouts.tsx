"use client";

import { useEffect, useMemo, useState } from "react";
import { ChevronLeft, ChevronRight, Wifi, WifiOff, Volume2, VolumeX, Bell, CheckCircle2, XCircle, Info, Network, Laptop } from "lucide-react";
import { useToastStore, readVolume, playChime, VOLUME_KEY } from "@/store/toastStore";
import { launchApp } from "@/components/desktop/appRegistry";
import { corpSsid, org } from "@/lib/org";

const panel = "absolute bottom-14 right-2 z-[8500] w-80 rounded-lg border border-slate-200 bg-white p-4 text-slate-800 shadow-2xl";

/**
 * Network: the technician workstation's real connection to the simulator server —
 * measured by a round trip to the API when the flyout opens, plus the browser's own
 * online state.
 */
export function NetworkFlyout({ onClose }: { onClose: () => void }) {
  const [probe, setProbe] = useState<{ ok: boolean; ms: number } | null>(null);
  useEffect(() => {
    const started = performance.now();
    fetch("/api/auth/me", { cache: "no-store" })
      .then((r) => setProbe({ ok: r.ok, ms: Math.round(performance.now() - started) }))
      .catch(() => setProbe({ ok: false, ms: 0 }));
  }, []);
  const connected = probe?.ok ?? null;
  return (
    <div className={panel} data-tray role="dialog" aria-label="Network" data-testid="network-flyout" onMouseDown={(e) => e.stopPropagation()}>
      <div className="mb-3 flex items-center gap-3">
        <div className={`flex h-10 w-10 items-center justify-center rounded-full ${connected === false ? "bg-red-100 text-red-700" : "bg-blue-700 text-white"}`}>{connected === false ? <WifiOff size={18} /> : <Wifi size={18} />}</div>
        <div>
          <p className="text-sm font-medium">{connected === null ? "Checking…" : connected ? `${corpSsid()} — Connected` : "Disconnected"}</p>
          <p className="text-xs text-slate-500">
            {connected === null ? "Contacting the simulator server" : connected ? `Simulator server reachable · ${probe!.ms} ms round trip` : "The simulator server isn't responding — check the dev server is running."}
          </p>
        </div>
      </div>
      <p className="mb-3 text-[11px] text-slate-500">This is your technician workstation. To change a managed {org().shortName} computer&rsquo;s network settings, connect to it with Remote Desktop and open Settings there.</p>
      <div className="flex gap-2">
        <button onClick={() => { launchApp("remote-desktop"); onClose(); }} className="flex flex-1 items-center justify-center gap-1.5 rounded border border-slate-300 py-1.5 text-xs hover:bg-slate-50">
          <Laptop size={12} /> Remote Desktop
        </button>
        <button onClick={() => { launchApp("network-admin"); onClose(); }} className="flex flex-1 items-center justify-center gap-1.5 rounded border border-slate-300 py-1.5 text-xs hover:bg-slate-50">
          <Network size={12} /> Network Administration
        </button>
      </div>
    </div>
  );
}

/** Volume: the new-ticket notification chime (the simulator's only sound). */
export function VolumeFlyout({ volume, setVolume }: { volume: number; setVolume: (v: number) => void }) {
  return (
    <div className={panel} data-tray role="dialog" aria-label="Volume" data-testid="volume-flyout" onMouseDown={(e) => e.stopPropagation()}>
      <p className="mb-1 text-sm font-medium">Notification sounds</p>
      <p className="mb-3 text-xs text-slate-500">Plays a chime when a new ticket arrives.</p>
      <div className="flex items-center gap-3">
        <button onClick={() => setVolume(volume > 0 ? 0 : 60)} aria-label={volume > 0 ? "Mute" : "Unmute"} className="rounded p-1 hover:bg-slate-100">
          {volume > 0 ? <Volume2 size={16} /> : <VolumeX size={16} />}
        </button>
        <input type="range" min={0} max={100} value={volume} onChange={(e) => setVolume(Number(e.target.value))} onMouseUp={() => playChime(volume)} aria-label="Notification volume" className="flex-1 accent-blue-700" />
        <span className="w-8 text-right text-xs tabular-nums">{volume}</span>
      </div>
    </div>
  );
}

const ICONS = { success: CheckCircle2, error: XCircle, info: Info };

/** Date/time: notification center (every toast this session) above a month calendar. */
export function ClockFlyout() {
  const { history, clearHistory, markAllRead } = useToastStore();
  const [month, setMonth] = useState(() => {
    const d = new Date();
    return new Date(d.getFullYear(), d.getMonth(), 1);
  });
  useEffect(() => markAllRead, [markAllRead]);
  const today = new Date();
  const cells = useMemo(() => {
    const first = month.getDay();
    const days = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
    return [...Array(first).fill(null), ...Array.from({ length: days }, (_, i) => i + 1)];
  }, [month]);
  const isToday = (d: number) => d === today.getDate() && month.getMonth() === today.getMonth() && month.getFullYear() === today.getFullYear();

  return (
    <div className={`${panel} w-[22rem] p-0`} data-tray role="dialog" aria-label="Notifications and calendar" data-testid="clock-flyout" onMouseDown={(e) => e.stopPropagation()}>
      <div className="border-b border-slate-200 p-4">
        <div className="mb-2 flex items-center justify-between">
          <p className="flex items-center gap-1.5 text-sm font-medium">
            <Bell size={14} /> Notifications
          </p>
          {history.length > 0 && (
            <button onClick={clearHistory} className="text-xs text-blue-700 hover:underline">
              Clear all
            </button>
          )}
        </div>
        <ul className="mrta-scroll max-h-56 space-y-1.5 overflow-y-auto" data-testid="notification-list">
          {history.length === 0 && <li className="py-4 text-center text-xs text-slate-400">No new notifications</li>}
          {history.map((n) => {
            const Icon = ICONS[n.kind];
            return (
              <li key={n.id} className="flex gap-2 rounded bg-slate-50 p-2 text-xs">
                <Icon size={13} className={`mt-0.5 shrink-0 ${n.kind === "error" ? "text-red-600" : n.kind === "success" ? "text-emerald-600" : "text-slate-500"}`} />
                <div className="min-w-0">
                  <p className="break-words">{n.message}</p>
                  <p className="text-[10px] text-slate-400">{new Date(n.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</p>
                </div>
              </li>
            );
          })}
        </ul>
      </div>
      <div className="p-4">
        <p className="mb-2 text-sm font-medium">{today.toLocaleDateString([], { weekday: "long", month: "long", day: "numeric", year: "numeric" })}</p>
        <div className="mb-2 flex items-center justify-between">
          <span className="text-xs font-medium" data-testid="calendar-month">
            {month.toLocaleDateString([], { month: "long", year: "numeric" })}
          </span>
          <div className="flex gap-1">
            <button aria-label="Previous month" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))} className="rounded p-1 hover:bg-slate-100">
              <ChevronLeft size={14} />
            </button>
            <button aria-label="Next month" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))} className="rounded p-1 hover:bg-slate-100">
              <ChevronRight size={14} />
            </button>
          </div>
        </div>
        <div className="grid grid-cols-7 gap-0.5 text-center text-[11px]">
          {["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"].map((d) => (
            <span key={d} className="py-1 text-slate-400">
              {d}
            </span>
          ))}
          {cells.map((d, i) => (
            <span key={i} className={`rounded-full py-1 ${d && isToday(d) ? "bg-blue-700 font-semibold text-white" : ""}`}>
              {d ?? ""}
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}

export function useTrayVolume() {
  const [volume, setVolumeState] = useState(60);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- read the saved preference after mount
    setVolumeState(readVolume());
  }, []);
  const setVolume = (v: number) => {
    setVolumeState(v);
    try {
      localStorage.setItem(VOLUME_KEY, String(v));
    } catch {
      // storage unavailable — keeps working for this page view
    }
  };
  return { volume, setVolume };
}
