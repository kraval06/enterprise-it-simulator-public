"use client";

import { useCallback, useRef } from "react";
import { X, Minus, Square, Copy } from "lucide-react";
import { useWindowStore, type AppWindow, type SnapZone, snapZoneForPointer, rectForSnapZone } from "@/store/windowStore";
import { AppIcon } from "@/components/icons/appIcons";

export default function Window({
  win,
  children,
}: {
  win: AppWindow;
  children: React.ReactNode;
}) {
  const {
    closeWindow,
    focusWindow,
    minimizeWindow,
    toggleMaximize,
    moveWindow,
    resizeWindow,
    setSnapPreview,
    snapWindow,
  } = useWindowStore();
  const dragRef = useRef<{ startX: number; startY: number; winX: number; winY: number } | null>(null);
  const resizeRef = useRef<{ startX: number; startY: number; w: number; h: number } | null>(null);
  const pendingSnapRef = useRef<SnapZone | null>(null);

  const onTitleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      if (win.maximized) return;
      focusWindow(win.id);
      dragRef.current = { startX: e.clientX, startY: e.clientY, winX: win.x, winY: win.y };
      pendingSnapRef.current = null;

      function onMove(ev: MouseEvent) {
        if (!dragRef.current) return;
        const dx = ev.clientX - dragRef.current.startX;
        const dy = ev.clientY - dragRef.current.startY;
        moveWindow(win.id, Math.max(0, dragRef.current.winX + dx), Math.max(0, dragRef.current.winY + dy));

        const zone = snapZoneForPointer(ev.clientX, ev.clientY);
        pendingSnapRef.current = zone;
        setSnapPreview(zone ? rectForSnapZone(zone) : null);
      }
      function onUp() {
        dragRef.current = null;
        if (pendingSnapRef.current) {
          snapWindow(win.id, pendingSnapRef.current);
          pendingSnapRef.current = null;
        }
        setSnapPreview(null);
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      }
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    },
    [win.id, win.maximized, win.x, win.y, focusWindow, moveWindow, setSnapPreview, snapWindow]
  );

  const onResizeMouseDown = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      if (win.maximized) return;
      resizeRef.current = { startX: e.clientX, startY: e.clientY, w: win.width, h: win.height };

      function onMove(ev: MouseEvent) {
        if (!resizeRef.current) return;
        const dx = ev.clientX - resizeRef.current.startX;
        const dy = ev.clientY - resizeRef.current.startY;
        resizeWindow(win.id, Math.max(420, resizeRef.current.w + dx), Math.max(280, resizeRef.current.h + dy));
      }
      function onUp() {
        resizeRef.current = null;
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      }
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    },
    [win.id, win.maximized, win.width, win.height, resizeWindow]
  );

  // A minimized window stays mounted — only hidden — so the app keeps its page,
  // selection, search, filters, scroll position and unsaved input while it's down on
  // the taskbar. (Unmounting here is what used to reset apps to their home page.)
  // visibility:hidden (not display:none) also preserves scroll offsets.
  const style = {
    ...(win.maximized
      ? { left: 0, top: 0, width: "100%", height: "calc(100% - 48px)" }
      : { left: win.x, top: win.y, width: win.width, height: win.height }),
    zIndex: win.zIndex,
    ...(win.minimized ? { visibility: "hidden" as const, pointerEvents: "none" as const } : {}),
  };

  return (
    <div
      className="absolute flex flex-col overflow-hidden rounded-lg border border-slate-300 bg-white shadow-2xl"
      style={style}
      aria-hidden={win.minimized || undefined}
      data-window-app={win.appId}
      data-minimized={win.minimized ? "true" : "false"}
      onMouseDown={() => focusWindow(win.id)}
    >
      <div
        className="flex h-9 shrink-0 cursor-move items-center justify-between border-b border-slate-200 bg-slate-100 px-3 select-none"
        onMouseDown={onTitleMouseDown}
        onDoubleClick={() => toggleMaximize(win.id)}
      >
        <span className="flex min-w-0 items-center gap-2">
          <AppIcon iconKey={win.appId} size={16} className="shrink-0" />
          <span className="truncate text-xs font-medium text-slate-700">{win.title}</span>
        </span>
        <div className="flex items-center gap-1">
          <button
            className="flex h-6 w-6 items-center justify-center rounded hover:bg-slate-200"
            onClick={() => minimizeWindow(win.id)}
            aria-label="Minimize"
          >
            <Minus size={13} />
          </button>
          <button
            className="flex h-6 w-6 items-center justify-center rounded hover:bg-slate-200"
            onClick={() => toggleMaximize(win.id)}
            aria-label="Maximize"
          >
            {win.maximized ? <Copy size={11} /> : <Square size={11} />}
          </button>
          <button
            className="flex h-6 w-6 items-center justify-center rounded hover:bg-red-500 hover:text-white"
            onClick={() => closeWindow(win.id)}
            aria-label="Close"
          >
            <X size={14} />
          </button>
        </div>
      </div>
      <div className="mrta-scroll flex-1 overflow-auto bg-white">{children}</div>
      {!win.maximized && (
        <div
          className="absolute bottom-0 right-0 h-4 w-4 cursor-nwse-resize"
          onMouseDown={onResizeMouseDown}
        />
      )}
    </div>
  );
}
