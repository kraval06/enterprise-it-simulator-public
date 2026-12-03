"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { edgeScrollSpeed, moveItem, shiftFor, slotAt } from "@/lib/taskbarOrder";

/**
 * A Windows-11-style row of taskbar icons: icon-only buttons with running/active
 * indicators and tooltips, horizontal overflow (wheel, trackpad, arrow buttons, the
 * active app scrolled into view) and, when `onReorder` is given, drag-to-reorder.
 *
 * Reordering is plain pointer events + transforms, no library: every button sits in a
 * slot of the same width, so the target slot is just the dragged item's centre divided
 * by the slot width, and the items in between slide one slot over (CSS transition). A
 * press only becomes a drag after the pointer moves a few pixels, and the click that
 * ends a drag is swallowed, so a drag never launches or focuses an app and an ordinary
 * click still does. Holding near either edge scrolls the strip while dragging.
 */
export interface StripItem {
  id: string;
  label: string;
  icon: React.ReactNode;
  running: boolean;
  active: boolean;
  minimized?: boolean;
  testId?: string;
}

const DRAG_THRESHOLD = 5;
const DROP_MS = 140;

interface Drag {
  id: string;
  from: number;
  to: number;
  dx: number;
  dropping: boolean;
}

export default function TaskbarStrip({
  items,
  onActivate,
  onReorder,
  onItemContextMenu,
  theme = "dark",
  slot = 48,
  ariaLabel,
  testId,
}: {
  items: StripItem[];
  onActivate: (id: string) => void;
  onReorder?: (ids: string[]) => void;
  onItemContextMenu?: (id: string, rect: DOMRect) => void;
  theme?: "dark" | "light";
  slot?: number;
  ariaLabel: string;
  testId?: string;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const press = useRef<{ id: string; index: number; startX: number; startScroll: number; pointerId: number } | null>(null);
  const lastX = useRef(0);
  const swallowClick = useRef(false);
  const focusAfter = useRef<string | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [scrollDelta, setScrollDelta] = useState(0);
  const [noTransition, setNoTransition] = useState(false);
  const [edges, setEdges] = useState({ left: false, right: false });
  const [tip, setTip] = useState<{ id: string; x: number; y: number } | null>(null);
  const tipTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ids = items.map((i) => i.id);
  const dark = theme === "dark";

  const measureEdges = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    const left = el.scrollLeft > 1;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setEdges((e) => (e.left === left && e.right === right ? e : { left, right }));
  }, []);

  useLayoutEffect(() => {
    measureEdges();
  }, [items.length, measureEdges]);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const ro = new ResizeObserver(measureEdges);
    ro.observe(el);
    return () => ro.disconnect();
  }, [measureEdges]);

  // After a drop, the new order renders with items already where they appear: no transition for that frame.
  useEffect(() => {
    if (!noTransition) return;
    const f = requestAnimationFrame(() => setNoTransition(false));
    return () => cancelAnimationFrame(f);
  }, [noTransition]);

  // Keep the active app visible (e.g. switched to from the Start menu while scrolled away).
  const activeId = items.find((i) => i.active)?.id ?? null;
  useEffect(() => {
    const el = scroller.current;
    if (!el || !activeId || drag) return;
    const i = ids.indexOf(activeId);
    if (i < 0) return;
    const left = i * slot;
    const right = left + slot;
    // Set scrollLeft directly: scrollIntoView would also scroll the (overflow: hidden) desktop.
    if (left < el.scrollLeft) el.scrollTo({ left, behavior: "smooth" });
    else if (right > el.scrollLeft + el.clientWidth) el.scrollTo({ left: right - el.clientWidth, behavior: "smooth" });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the active app (or its slot) changes
  }, [activeId, ids.indexOf(activeId ?? ""), slot]);

  // Keyboard reorder keeps focus on the moved button.
  useEffect(() => {
    if (!focusAfter.current) return;
    scroller.current?.querySelector<HTMLButtonElement>(`[data-strip-id="${CSS.escape(focusAfter.current)}"]`)?.focus();
    focusAfter.current = null;
  });

  // Auto-scroll while a drag is held near an edge.
  useEffect(() => {
    if (!drag || drag.dropping) return;
    let frame = 0;
    const tick = () => {
      const el = scroller.current;
      const p = press.current;
      if (el && p) {
        const r = el.getBoundingClientRect();
        const speed = edgeScrollSpeed(lastX.current, r.left, r.right);
        if (speed) {
          const before = el.scrollLeft;
          el.scrollLeft = Math.max(0, Math.min(el.scrollWidth - el.clientWidth, before + speed));
          if (el.scrollLeft !== before) {
            const delta = el.scrollLeft - p.startScroll;
            setScrollDelta(delta);
            setDrag((d) => (d ? { ...d, to: slotAt(d.from * slot + slot / 2 + d.dx + delta, slot, ids.length) } : d));
            measureEdges();
          }
        }
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [drag?.id, drag?.dropping, slot, ids.length, measureEdges]); // eslint-disable-line react-hooks/exhaustive-deps

  // Escape cancels a drag.
  useEffect(() => {
    if (!drag) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      press.current = null;
      swallowClick.current = true;
      setDrag(null);
      setScrollDelta(0);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drag]);

  function onPointerDown(e: React.PointerEvent<HTMLButtonElement>, id: string, index: number) {
    if (e.button !== 0 || !onReorder || drag) return;
    press.current = { id, index, startX: e.clientX, startScroll: scroller.current?.scrollLeft ?? 0, pointerId: e.pointerId };
    lastX.current = e.clientX;
    // Capture now, so a fast first move that leaves the button still reaches it (click still fires).
    e.currentTarget.setPointerCapture(e.pointerId);
  }

  function onPointerMove(e: React.PointerEvent<HTMLButtonElement>) {
    const p = press.current;
    if (!p || e.pointerId !== p.pointerId) return;
    lastX.current = e.clientX;
    const dx = e.clientX - p.startX;
    if (!drag) {
      if (Math.abs(dx) < DRAG_THRESHOLD) return;
      hideTip();
    }
    const delta = (scroller.current?.scrollLeft ?? p.startScroll) - p.startScroll;
    setScrollDelta(delta);
    setDrag({ id: p.id, from: p.index, to: slotAt(p.index * slot + slot / 2 + dx + delta, slot, ids.length), dx, dropping: false });
  }

  function finish(e: React.PointerEvent<HTMLButtonElement>, cancelled = false) {
    const p = press.current;
    if (!p || e.pointerId !== p.pointerId) return;
    press.current = null;
    if (!drag) return; // a plain click: onClick handles it
    swallowClick.current = true;
    if (cancelled || drag.to === drag.from) {
      setDrag({ ...drag, to: drag.from, dx: 0, dropping: true });
      setScrollDelta(0);
      setTimeout(() => setDrag(null), DROP_MS);
      return;
    }
    // Glide into the target slot, then commit the new order with transitions off.
    setDrag({ ...drag, dx: (drag.to - drag.from) * slot, dropping: true });
    setScrollDelta(0);
    setTimeout(() => {
      onReorder?.(moveItem(ids, drag.from, drag.to));
      setNoTransition(true);
      setDrag(null);
    }, DROP_MS);
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLButtonElement>, index: number) {
    if (!onReorder || !e.altKey || !e.shiftKey || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
    e.preventDefault();
    const to = index + (e.key === "ArrowLeft" ? -1 : 1);
    if (to < 0 || to >= ids.length) return;
    focusAfter.current = ids[index];
    onReorder(moveItem(ids, index, to));
  }

  function showTip(id: string, el: HTMLElement) {
    if (drag) return;
    if (tipTimer.current) clearTimeout(tipTimer.current);
    tipTimer.current = setTimeout(() => {
      const r = el.getBoundingClientRect();
      setTip({ id, x: r.left + r.width / 2, y: r.top });
    }, 350);
  }
  function hideTip() {
    if (tipTimer.current) clearTimeout(tipTimer.current);
    setTip(null);
  }

  const scrollByPage = (dir: -1 | 1) => {
    const el = scroller.current;
    if (el) el.scrollBy({ left: dir * Math.max(slot, el.clientWidth * 0.7), behavior: "smooth" });
  };

  const arrow = `flex h-9 w-6 shrink-0 items-center justify-center rounded ${dark ? "text-slate-300 hover:bg-slate-700" : "text-slate-600 hover:bg-slate-200"}`;
  const tipItem = tip && items.find((i) => i.id === tip.id);

  return (
    <div className="flex min-w-0 items-center" data-testid={testId}>
      {edges.left && (
        <button aria-label="Scroll taskbar left" data-testid={testId ? `${testId}-left` : undefined} onMouseDown={(e) => e.stopPropagation()} onClick={() => scrollByPage(-1)} className={arrow}>
          <ChevronLeft size={14} />
        </button>
      )}
      <div
        ref={scroller}
        role="toolbar"
        aria-label={ariaLabel}
        onScroll={() => {
          measureEdges();
          hideTip();
        }}
        onWheel={(e) => {
          // A vertical wheel scrolls the strip sideways; trackpads scroll it natively.
          const el = scroller.current;
          if (el && Math.abs(e.deltaY) > Math.abs(e.deltaX)) el.scrollLeft += e.deltaY;
        }}
        className="mrta-taskbar-strip min-w-0 overflow-x-auto overflow-y-hidden"
        style={{ scrollbarWidth: "none" }}
      >
        <div className="relative flex" style={{ width: items.length * slot }}>
          {drag && !drag.dropping && (
            <div
              aria-hidden
              data-testid="taskbar-drop-indicator"
              className={`pointer-events-none absolute top-1 bottom-1 rounded-md border-2 border-dashed ${dark ? "border-sky-400/80 bg-sky-400/10" : "border-blue-500/70 bg-blue-500/10"}`}
              style={{ left: drag.to * slot + 2, width: slot - 4, transition: "left 120ms ease-out" }}
            />
          )}
          {items.map((it, i) => {
            const dragging = drag?.id === it.id;
            const offset = drag ? (dragging ? drag.dx + (drag.dropping ? 0 : scrollDelta) : shiftFor(i, drag.from, drag.to) * slot) : 0;
            const transition = noTransition || (dragging && !drag?.dropping) ? "none" : `transform ${DROP_MS}ms cubic-bezier(.2,.7,.3,1)`;
            return (
              <div key={it.id} className="flex shrink-0 justify-center" style={{ width: slot, transform: `translateX(${offset}px)`, transition, zIndex: dragging ? 2 : 1 }}>
                <button
                  data-strip-id={it.id}
                  data-testid={it.testId}
                  data-active={it.active}
                  data-running={it.running}
                  aria-label={`${it.label}${it.active ? ", active" : it.minimized ? ", minimized" : it.running ? ", running" : ", pinned"}`}
                  aria-pressed={it.active}
                  onMouseDown={(e) => e.stopPropagation()}
                  onPointerDown={(e) => onPointerDown(e, it.id, i)}
                  onPointerMove={onPointerMove}
                  onPointerUp={(e) => finish(e)}
                  onPointerCancel={(e) => finish(e, true)}
                  onLostPointerCapture={(e) => press.current && finish(e, true)}
                  onClick={() => {
                    if (swallowClick.current) {
                      swallowClick.current = false;
                      return;
                    }
                    onActivate(it.id);
                  }}
                  onKeyDown={(e) => onKeyDown(e, i)}
                  onContextMenu={(e) => {
                    if (!onItemContextMenu) return;
                    e.preventDefault();
                    hideTip();
                    onItemContextMenu(it.id, e.currentTarget.getBoundingClientRect());
                  }}
                  onMouseEnter={(e) => showTip(it.id, e.currentTarget)}
                  onMouseLeave={hideTip}
                  onFocus={(e) => showTip(it.id, e.currentTarget)}
                  onBlur={hideTip}
                  style={{ width: slot - 4, touchAction: "none" }}
                  className={`relative flex h-10 items-center justify-center rounded-md transition-colors ${
                    dragging ? (dark ? "bg-slate-600 shadow-lg ring-1 ring-slate-400" : "bg-white shadow-lg ring-1 ring-slate-300") : it.active ? (dark ? "bg-slate-700/90" : "bg-white") : dark ? "hover:bg-slate-700/60" : "hover:bg-slate-200"
                  } ${it.minimized ? "opacity-80" : ""}`}
                >
                  <span className="pointer-events-none">{it.icon}</span>
                  {it.running && (
                    <span
                      aria-hidden
                      className={`pointer-events-none absolute bottom-0.5 left-1/2 h-[3px] -translate-x-1/2 rounded-full transition-all ${it.active ? `w-4 ${dark ? "bg-sky-400" : "bg-blue-600"}` : `w-1.5 ${dark ? "bg-slate-400" : "bg-slate-500"}`}`}
                    />
                  )}
                </button>
              </div>
            );
          })}
        </div>
      </div>
      {edges.right && (
        <button aria-label="Scroll taskbar right" data-testid={testId ? `${testId}-right` : undefined} onMouseDown={(e) => e.stopPropagation()} onClick={() => scrollByPage(1)} className={arrow}>
          <ChevronRight size={14} />
        </button>
      )}
      {tipItem && !drag && createPortal(
        <div role="tooltip" className="pointer-events-none fixed z-[9600] -translate-x-1/2 -translate-y-full whitespace-nowrap rounded border border-slate-600 bg-slate-800 px-2 py-1 text-[11px] text-slate-100 shadow-lg" style={{ left: tip!.x, top: tip!.y - 6 }}>
          {tipItem.label}
          {tipItem.minimized ? " (minimized)" : ""}
        </div>,
        document.body
      )}
    </div>
  );
}
