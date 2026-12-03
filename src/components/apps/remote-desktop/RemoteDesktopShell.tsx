"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Maximize2, Minimize2, Minus, Search, X } from "lucide-react";
import { activeRemoteWindow, REMOTE_APPS, type RemoteAppId, type RemoteDesktopAction, type RemoteDesktopState, type RemoteWindow } from "@/lib/remoteWindowManager";
import type { RemoteLaunchable } from "@/lib/remoteApps";
import { AppIcon } from "@/components/icons/appIcons";
import TaskbarStrip from "@/components/shared/TaskbarStrip";
import { arrangeIcons, iconsPerColumn, moveIconTo, type GridCell } from "@/components/desktop/desktopIconLayout";

/** Title and icon for any remote window id: the device's own list first, built-in tools as a fallback. */
function lookup(apps: RemoteLaunchable[], id: RemoteAppId) {
  const a = apps.find((x) => x.id === id);
  if (a) return { title: a.title, iconKey: a.iconKey };
  const builtin = REMOTE_APPS.find((x) => x.id === id);
  return { title: builtin?.title ?? id.replace(/^app:/, ""), iconKey: builtin ? `remote:${builtin.id}` : "application" };
}

function WindowFrame({ win, active, dispatch, apps, children }: { win: RemoteWindow; active: boolean; dispatch: (a: RemoteDesktopAction) => void; apps: RemoteLaunchable[]; children: React.ReactNode }) {
  const appId = win.appId;
  const { title, iconKey } = lookup(apps, appId);
  const drag = useRef<{ dx: number; dy: number } | null>(null);
  const size = useRef<{ x: number; y: number; width: number; height: number } | null>(null);
  const bounds = win.maximized ? { left: 0, top: 0, width: "100%", height: "100%" } : { left: win.x, top: win.y, width: win.width, height: win.height };
  return (
    <section
      role="dialog"
      aria-label={title}
      data-testid={`remote-window-${appId}`}
      data-minimized={win.minimized}
      data-maximized={win.maximized}
      onMouseDown={() => !active && dispatch({ type: "focus", appId })}
      // Hidden rather than unmounted, so an app keeps its place while another is in front.
      style={{ ...bounds, zIndex: win.z, visibility: win.minimized ? "hidden" : "visible" }}
      className={`absolute flex flex-col overflow-hidden bg-white text-slate-800 shadow-xl ${win.maximized ? "" : "rounded-lg border border-slate-400"}`}
    >
      <header
        className={`flex h-8 shrink-0 select-none items-center gap-2 pl-3 text-xs ${active ? "bg-slate-100 text-slate-800" : "bg-slate-200 text-slate-500"}`}
        onDoubleClick={() => dispatch({ type: "toggleMaximize", appId })}
        onPointerDown={(e) => {
          if (win.maximized || (e.target as HTMLElement).closest("button")) return;
          drag.current = { dx: e.clientX - win.x, dy: e.clientY - win.y };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => drag.current && dispatch({ type: "move", appId, x: Math.max(0, e.clientX - drag.current.dx), y: Math.max(0, e.clientY - drag.current.dy) })}
        onPointerUp={() => (drag.current = null)}
      >
        <AppIcon iconKey={iconKey} size={16} className="shrink-0" />
        <span className="truncate">{title}</span>
        <div className="ml-auto flex h-full">
          <button aria-label={`Minimize ${title}`} onClick={() => dispatch({ type: "minimize", appId })} className="flex w-10 items-center justify-center hover:bg-slate-300">
            <Minus size={13} />
          </button>
          <button aria-label={`${win.maximized ? "Restore" : "Maximize"} ${title}`} onClick={() => dispatch({ type: "toggleMaximize", appId })} className="flex w-10 items-center justify-center hover:bg-slate-300">
            {win.maximized ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
          </button>
          <button aria-label={`Close ${title}`} onClick={() => dispatch({ type: "close", appId })} className="flex w-10 items-center justify-center hover:bg-red-600 hover:text-white">
            <X size={13} />
          </button>
        </div>
      </header>
      <div className="min-h-0 flex-1 overflow-hidden">{children}</div>
      {!win.maximized && (
        <div
          aria-hidden
          className="absolute bottom-0 right-0 h-3 w-3 cursor-nwse-resize"
          onPointerDown={(e) => {
            size.current = { x: e.clientX, y: e.clientY, width: win.width, height: win.height };
            e.currentTarget.setPointerCapture(e.pointerId);
          }}
          onPointerMove={(e) => size.current && dispatch({ type: "resize", appId, width: size.current.width + e.clientX - size.current.x, height: size.current.height + e.clientY - size.current.y })}
          onPointerUp={() => (size.current = null)}
        />
      )}
    </section>
  );
}

function StartMenu({ apps, dispatch }: { apps: RemoteLaunchable[]; dispatch: (a: RemoteDesktopAction) => void }) {
  const [query, setQuery] = useState("");
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? apps.filter((a) => `${a.title} ${a.keywords}`.toLowerCase().includes(q)) : apps;
  }, [query, apps]);
  return (
    <div data-testid="remote-start-menu" onMouseDown={(e) => e.stopPropagation()} style={{ zIndex: 100000 }} className="absolute bottom-11 left-2 flex max-h-[min(30rem,calc(100%-3.5rem))] w-[22rem] max-w-[calc(100%-1rem)] flex-col rounded-lg border border-slate-300 bg-white p-3 text-slate-800 shadow-2xl">
      <div className="mb-3 flex h-8 shrink-0 items-center gap-2 rounded border border-slate-300 px-2">
        <Search size={13} className="text-slate-400" />
        <input autoFocus value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search this computer" aria-label="Search this computer" className="w-full text-xs outline-none" />
      </div>
      <div className="mrta-scroll grid min-h-0 grid-cols-4 gap-1 overflow-y-auto">
        {shown.map((a) => (
          <button key={a.id} data-testid={`remote-start-${a.id}`} onClick={() => dispatch({ type: "open", appId: a.id })} className="flex flex-col items-center gap-1 rounded p-2 text-center hover:bg-blue-50">
            <AppIcon iconKey={a.iconKey} size={28} />
            <span className="line-clamp-2 text-[10px] leading-tight">{a.title}</span>
          </button>
        ))}
      </div>
      {shown.length === 0 && <p className="py-3 text-center text-xs text-slate-400">No results for &ldquo;{query}&rdquo;</p>}
    </div>
  );
}

const REMOTE_ICON_METRICS = { cellWidth: 80, cellHeight: 78, gap: 4, padding: 10 };
const CELL_W = REMOTE_ICON_METRICS.cellWidth + REMOTE_ICON_METRICS.gap;
const CELL_H = REMOTE_ICON_METRICS.cellHeight + REMOTE_ICON_METRICS.gap;
const iconsKey = (deviceId: string) => `mrta.remote-desktop-icons.v1.${deviceId}`;

function readSaved(deviceId: string): Record<string, GridCell> {
  try {
    const v = JSON.parse(localStorage.getItem(iconsKey(deviceId)) ?? "{}");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

/**
 * The remote computer's desktop shortcuts: one per launchable app, in a Windows-style
 * grid (top to bottom, then the next column) that never runs under the taskbar. Icons
 * can be dragged to another cell (swapping with whatever is there); the arrangement is
 * saved per computer in this browser. If there are more columns than fit, the icon layer
 * scrolls sideways.
 */
function DesktopIcons({ apps, deviceId, dispatch }: { apps: RemoteLaunchable[]; deviceId: string; dispatch: (a: RemoteDesktopAction) => void }) {
  const layer = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(0);
  const [saved, setSaved] = useState<Record<string, GridCell>>({});
  const [selected, setSelected] = useState<string | null>(null);
  const [drag, setDrag] = useState<{ id: string; dx: number; dy: number } | null>(null);
  const press = useRef<{ id: string; x: number; y: number; moved: boolean } | null>(null);

  useLayoutEffect(() => {
    const el = layer.current;
    if (!el) return;
    const measure = () => setHeight(el.clientHeight);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- per-device saved arrangement from this browser
  useEffect(() => setSaved(readSaved(deviceId)), [deviceId]);

  const rows = iconsPerColumn(height || 400, REMOTE_ICON_METRICS);
  const ids = apps.map((a) => a.id as string);
  const layout = arrangeIcons(ids, saved, rows);
  const columns = Math.max(1, ...Object.values(layout).map((c) => c.col + 1));

  function commit(next: Record<string, GridCell>) {
    setSaved(next);
    try {
      localStorage.setItem(iconsKey(deviceId), JSON.stringify(next));
    } catch {
      // Not persisted (storage blocked); the arrangement still applies for this session.
    }
  }

  function onPointerUp(e: React.PointerEvent, id: string) {
    const p = press.current;
    press.current = null;
    if (!p || p.id !== id || !p.moved || !layer.current) return setDrag(null);
    const r = layer.current.getBoundingClientRect();
    const x = e.clientX - r.left + layer.current.scrollLeft - REMOTE_ICON_METRICS.padding;
    const y = e.clientY - r.top + layer.current.scrollTop - REMOTE_ICON_METRICS.padding;
    const target = { col: Math.max(0, Math.floor(x / CELL_W)), row: Math.max(0, Math.min(rows - 1, Math.floor(y / CELL_H))) };
    setDrag(null);
    commit(moveIconTo(layout, id, target));
  }

  return (
    <div
      ref={layer}
      data-testid="remote-desktop-icons"
      className="mrta-scroll absolute inset-0 overflow-x-auto overflow-y-hidden"
      style={{ zIndex: 0 }}
      onMouseDown={(e) => e.target === e.currentTarget && setSelected(null)}
    >
      <div className="relative h-full" style={{ width: REMOTE_ICON_METRICS.padding * 2 + columns * CELL_W }}>
        {apps.map((a) => {
          const c = layout[a.id];
          const dragging = drag?.id === a.id;
          return (
            <button
              key={a.id}
              data-testid={`remote-desktop-icon-${a.id}`}
              data-col={c.col}
              data-row={c.row}
              title={a.title}
              aria-label={`${a.title} shortcut`}
              onClick={() => setSelected(a.id)}
              onDoubleClick={() => dispatch({ type: "open", appId: a.id })}
              onKeyDown={(e) => e.key === "Enter" && dispatch({ type: "open", appId: a.id })}
              onPointerDown={(e) => {
                if (e.button !== 0) return;
                press.current = { id: a.id, x: e.clientX, y: e.clientY, moved: false };
                // Capture now, so a fast first move that leaves the icon still reaches it.
                e.currentTarget.setPointerCapture(e.pointerId);
              }}
              onPointerMove={(e) => {
                const p = press.current;
                if (!p || p.id !== a.id) return;
                const dx = e.clientX - p.x;
                const dy = e.clientY - p.y;
                if (!p.moved && Math.hypot(dx, dy) < 6) return;
                p.moved = true;
                setDrag({ id: a.id, dx, dy });
              }}
              onPointerUp={(e) => onPointerUp(e, a.id)}
              onPointerCancel={() => {
                press.current = null;
                setDrag(null);
              }}
              className={`absolute flex flex-col items-center gap-1 rounded p-1.5 text-center text-white outline-none ${selected === a.id ? "bg-white/25 ring-1 ring-white/50" : "hover:bg-white/15"} ${dragging ? "opacity-80" : ""}`}
              style={{
                left: REMOTE_ICON_METRICS.padding + c.col * CELL_W,
                top: REMOTE_ICON_METRICS.padding + c.row * CELL_H,
                width: REMOTE_ICON_METRICS.cellWidth,
                height: REMOTE_ICON_METRICS.cellHeight,
                transform: dragging ? `translate(${drag.dx}px, ${drag.dy}px)` : undefined,
                zIndex: dragging ? 5 : undefined,
                touchAction: "none",
              }}
            >
              <AppIcon iconKey={a.iconKey} size={34} className="pointer-events-none shrink-0 drop-shadow" />
              <span className="pointer-events-none line-clamp-2 text-[10.5px] leading-tight drop-shadow-[0_1px_1px_rgba(0,0,0,0.8)]">{a.title}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function WindowsLogo() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden>
      <rect x="0.5" y="0.5" width="6.8" height="6.8" fill="#0078D4" />
      <rect x="8.2" y="0.5" width="6.8" height="6.8" fill="#0078D4" />
      <rect x="0.5" y="8.2" width="6.8" height="6.8" fill="#0078D4" />
      <rect x="8.2" y="8.2" width="6.8" height="6.8" fill="#0078D4" />
    </svg>
  );
}

/** The remote computer's own desktop: wallpaper, shortcuts, Start menu, windows and taskbar. */
export default function RemoteDesktopShell({ state, dispatch, hostname, deviceId, apps, renderApp }: { state: RemoteDesktopState; dispatch: (a: RemoteDesktopAction) => void; hostname: string; deviceId: string; apps: RemoteLaunchable[]; renderApp: (id: RemoteAppId) => React.ReactNode }) {
  const active = activeRemoteWindow(state);
  const items = state.windows.map((w) => {
    const { title, iconKey } = lookup(apps, w.appId);
    return { id: w.appId as string, label: title, icon: <AppIcon iconKey={iconKey} size={20} />, running: true, active: active?.appId === w.appId, minimized: w.minimized, testId: `remote-taskbar-${w.appId}` };
  });
  return (
    <div className="relative flex min-h-0 flex-1 flex-col" onMouseDown={() => state.startOpen && dispatch({ type: "setStart", open: false })}>
      <div data-testid="remote-desktop-surface" className="relative min-h-0 flex-1 overflow-hidden bg-gradient-to-br from-sky-700 via-blue-800 to-indigo-950">
        <DesktopIcons apps={apps} deviceId={deviceId} dispatch={dispatch} />
        <p className="pointer-events-none absolute bottom-3 right-4 text-right text-xs text-white/70">{hostname}</p>
        {state.windows.map((w) => (
          <WindowFrame key={w.appId} win={w} active={active?.appId === w.appId} dispatch={dispatch} apps={apps}>
            {renderApp(w.appId)}
          </WindowFrame>
        ))}
      </div>
      {state.startOpen && <StartMenu apps={apps} dispatch={dispatch} />}
      <footer data-testid="remote-taskbar" className="flex h-11 shrink-0 items-center gap-1 bg-slate-100/95 px-2 text-slate-800">
        <button
          data-testid="remote-start-button"
          aria-label={`Start menu on ${hostname}`}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={() => dispatch({ type: "setStart", open: !state.startOpen })}
          className={`flex h-9 w-9 shrink-0 items-center justify-center rounded hover:bg-slate-200 ${state.startOpen ? "bg-slate-200" : ""}`}
        >
          <WindowsLogo />
        </button>
        <TaskbarStrip items={items} slot={44} theme="light" ariaLabel={`Open apps on ${hostname}`} testId="remote-taskbar-apps" onActivate={(id) => dispatch({ type: "focus", appId: id as RemoteAppId })} />
        <span className="ml-auto shrink-0 pl-2 font-mono text-[11px] text-slate-500">{hostname}</span>
      </footer>
    </div>
  );
}
