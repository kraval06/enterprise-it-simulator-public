"use client";

import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { Search, Wifi, Volume2, VolumeX } from "lucide-react";
import { useWindowStore, type AppId } from "@/store/windowStore";
import { getAppDefinition, launchApp } from "@/components/desktop/appRegistry";
import { useTaskbarStore } from "@/store/taskbarStore";
import { taskbarItems } from "@/lib/taskbarOrder";
import TaskbarStrip from "@/components/shared/TaskbarStrip";
import ContextMenu from "@/components/shared/ContextMenu";
import { useOperator } from "@/components/desktop/OperatorContext";
import Clock from "@/components/desktop/Clock";
import { useToastStore } from "@/store/toastStore";
import { NetworkFlyout, VolumeFlyout, ClockFlyout, useTrayVolume } from "@/components/desktop/TrayFlyouts";
import { org } from "@/lib/org";

type Flyout = "network" | "volume" | "clock" | null;

export default function Taskbar() {
  const { windows, startMenuOpen, toggleStartMenu, setStartMenu, activateFromTaskbar, closeWindow } = useWindowStore();
  const topId = windows.filter((w) => !w.minimized).reduce<(typeof windows)[number] | null>((a, w) => (!a || w.zIndex > a.zIndex ? w : a), null)?.id;
  const operator = useOperator();
  const [flyout, setFlyout] = useState<Flyout>(null);
  const { volume, setVolume } = useTrayVolume();
  const unread = useToastStore((s) => s.history.filter((h) => !h.read).length);
  const toggle = (f: Exclude<Flyout, null>) => setFlyout((cur) => (cur === f ? null : f));
  const { pinned, order, hydrate, setOrder, sync, togglePin } = useTaskbarStore();
  const [menu, setMenu] = useState<{ id: AppId; x: number; y: number } | null>(null);

  // Pinned + running apps in the saved order (per operator, persisted in this browser).
  useEffect(() => hydrate(operator.id), [hydrate, operator.id]);
  const running = useMemo(() => windows.map((w) => w.appId), [windows]);
  const runningKey = running.join();
  useEffect(() => sync(running), [sync, runningKey, pinned]); // eslint-disable-line react-hooks/exhaustive-deps
  const ids = taskbarItems(order, pinned, running);
  const byApp = new Map(windows.map((w) => [w.appId, w]));
  const stripItems = ids.map((id) => {
    const w = byApp.get(id);
    const def = getAppDefinition(id);
    const Icon = def.icon;
    return { id, label: def.title, icon: <Icon size={24} />, running: !!w, active: !!w && w.id === topId, minimized: !!w?.minimized, testId: `taskbar-app-${id}` };
  });

  // Flyouts close on any click elsewhere or Escape, like the Windows tray.
  useEffect(() => {
    if (!flyout) return;
    // React listens on `document` itself in the App Router, so stopPropagation inside a
    // flyout can't keep this document listener from firing — check the target instead.
    const close = () => setFlyout(null);
    const onDown = (e: MouseEvent) => {
      if (!(e.target instanceof Element && e.target.closest("[data-tray]"))) close();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [flyout]);

  return (
    <div className="absolute inset-x-0 bottom-0 z-[8000] flex h-12 items-center justify-between border-t border-slate-700 bg-slate-900/95 px-3 backdrop-blur">
      <div className="hidden w-40 shrink-0 flex-col justify-center text-[11px] leading-tight text-slate-400 lg:flex">
        <span className="truncate font-medium text-slate-200">{operator.displayName}</span>
        <span className="truncate">{org().shortName} · {org().adDomain}</span>
      </div>

      <div className="flex min-w-0 flex-1 items-center justify-center gap-1">
        {/* stopPropagation: the desktop root closes the Start menu on mousedown, which
            would otherwise make this button re-open it on click instead of closing it. */}
        <button
          onMouseDown={(e) => e.stopPropagation()}
          onClick={toggleStartMenu}
          className={`flex h-9 w-9 shrink-0 items-center justify-center rounded ${
            startMenuOpen ? "bg-slate-700" : "hover:bg-slate-800"
          }`}
          aria-label="Start"
        >
          <WindowsLogo />
        </button>
        {/* Windows-11 style: the taskbar search box opens the Start menu with its search
            field focused — one search implementation, one app registry. */}
        <button
          onMouseDown={(e) => e.stopPropagation()}
          onClick={() => setStartMenu(true)}
          className="hidden h-9 w-9 shrink-0 items-center justify-center gap-2 rounded-full bg-slate-800 text-left text-xs text-slate-500 hover:bg-slate-700 sm:flex xl:w-48 xl:justify-start xl:px-3"
          aria-label="Search apps"
        >
          <Search size={13} className="text-slate-300" />
          <span className="hidden xl:inline">Search</span>
        </button>
        <TaskbarStrip
          items={stripItems}
          ariaLabel="Running and pinned apps"
          testId="taskbar-apps"
          onActivate={(id) => {
            const w = byApp.get(id as AppId);
            if (w) activateFromTaskbar(w.id);
            else launchApp(id as AppId);
          }}
          onReorder={(next) => setOrder(next as AppId[])}
          onItemContextMenu={(id, rect) => setMenu({ id: id as AppId, x: rect.left, y: rect.top })}
        />
      </div>

      <div data-tray className="flex shrink-0 items-center justify-end gap-1 pl-2 text-slate-300 lg:w-40" onMouseDown={(e) => e.stopPropagation()}>
        <button onClick={() => toggle("network")} aria-label="Network" aria-expanded={flyout === "network"} className={`rounded p-1.5 hover:bg-slate-800 ${flyout === "network" ? "bg-slate-800" : ""}`}>
          <Wifi size={14} />
        </button>
        <button onClick={() => toggle("volume")} aria-label="Volume" aria-expanded={flyout === "volume"} className={`rounded p-1.5 hover:bg-slate-800 ${flyout === "volume" ? "bg-slate-800" : ""}`}>
          {volume > 0 ? <Volume2 size={14} /> : <VolumeX size={14} />}
        </button>
        <button onClick={() => toggle("clock")} aria-label={`Date, time and notifications${unread ? ` (${unread} new)` : ""}`} aria-expanded={flyout === "clock"} className={`relative rounded hover:bg-slate-800 ${flyout === "clock" ? "bg-slate-800" : ""}`}>
          <Clock />
          {unread > 0 && <span className="absolute -right-1.5 -top-2 min-w-4 rounded-full bg-blue-500 px-1 text-[9px] font-semibold leading-4 text-white">{unread > 9 ? "9+" : unread}</span>}
        </button>
      </div>
      {menu &&
        createPortal(
          <ContextMenu
            x={Math.min(menu.x, window.innerWidth - 190)}
            y={menu.y - 8 - (byApp.has(menu.id) ? 3 : 2) * 28}
            onClose={() => setMenu(null)}
            items={[
              { label: getAppDefinition(menu.id).title, onClick: () => (byApp.get(menu.id) ? activateFromTaskbar(byApp.get(menu.id)!.id) : launchApp(menu.id)) },
              { label: pinned.includes(menu.id) ? "Unpin from taskbar" : "Pin to taskbar", onClick: () => togglePin(menu.id) },
              ...(byApp.has(menu.id) ? [{ label: "Close window", danger: true, onClick: () => closeWindow(byApp.get(menu.id)!.id) }] : []),
            ]}
          />,
          document.body
        )}
      {flyout === "network" && <NetworkFlyout onClose={() => setFlyout(null)} />}
      {flyout === "volume" && <VolumeFlyout volume={volume} setVolume={setVolume} />}
      {flyout === "clock" && <ClockFlyout />}
    </div>
  );
}

function WindowsLogo() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
      <rect x="0.5" y="0.5" width="6.8" height="6.8" fill="#4FC3F7" />
      <rect x="8.2" y="0.5" width="6.8" height="6.8" fill="#4FC3F7" />
      <rect x="0.5" y="8.2" width="6.8" height="6.8" fill="#4FC3F7" />
      <rect x="8.2" y="8.2" width="6.8" height="6.8" fill="#4FC3F7" />
    </svg>
  );
}
