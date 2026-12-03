import { create } from "zustand";

export type AppId =
  | "employee-directory"
  | "service-desk"
  | "active-directory"
  | "entra-id"
  | "intune"
  | "asset-management"
  | "knowledge-base"
  | "powershell"
  | "cmd"
  | "remote-desktop"
  | "network-admin"
  | "printer-management"
  | "network-monitor"
  | "file-server-manager"
  | "training"
  | "audit-log"
  | "admin-panel";

export interface AppWindow {
  id: string; // unique instance id (supports multiple instances of some apps later)
  appId: AppId;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
  minimized: boolean;
  maximized: boolean;
  prevBounds?: { x: number; y: number; width: number; height: number };
  zIndex: number;
}

export type SnapZone = "left" | "right" | "maximize";
export interface SnapRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const TASKBAR_HEIGHT = 48;

/**
 * Bounds a window returns to when it's restored from maximized. New windows open
 * maximized (filling the desktop above the taskbar), so this is computed up front from
 * the app's preferred size, clamped to the current viewport and cascaded slightly per
 * instance so several restored windows don't stack exactly on top of each other.
 */
export function defaultRestoreBounds(
  preferred: { width?: number; height?: number },
  cascadeIndex: number,
  viewport: { width: number; height: number } = {
    width: typeof window !== "undefined" ? window.innerWidth : 1280,
    height: typeof window !== "undefined" ? window.innerHeight : 800,
  }
): { x: number; y: number; width: number; height: number } {
  const MARGIN = 24;
  const usableHeight = viewport.height - TASKBAR_HEIGHT;
  const width = Math.max(420, Math.min(preferred.width ?? 920, viewport.width - MARGIN * 2));
  const height = Math.max(280, Math.min(preferred.height ?? 600, usableHeight - MARGIN * 2));
  const offset = (cascadeIndex % 6) * 24;
  const x = Math.max(0, Math.min(Math.round((viewport.width - width) / 2) + offset - 60, viewport.width - width));
  const y = Math.max(0, Math.min(Math.round((usableHeight - height) / 2) + offset - 60, usableHeight - height));
  return { x, y, width, height };
}

/** Pure so Window.tsx's drag handler can preview a zone without touching the store. */
export function snapZoneForPointer(clientX: number, clientY: number): SnapZone | null {
  if (typeof window === "undefined") return null;
  const EDGE = 12;
  if (clientY <= EDGE) return "maximize";
  if (clientX <= EDGE) return "left";
  if (clientX >= window.innerWidth - EDGE) return "right";
  return null;
}

export function rectForSnapZone(zone: SnapZone): SnapRect {
  const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;
  const usableHeight = vh - TASKBAR_HEIGHT;
  if (zone === "maximize") return { x: 0, y: 0, width: vw, height: usableHeight };
  if (zone === "left") return { x: 0, y: 0, width: Math.round(vw / 2), height: usableHeight };
  return { x: Math.round(vw / 2), y: 0, width: Math.round(vw / 2), height: usableHeight };
}

interface WindowState {
  windows: AppWindow[];
  nextZ: number;
  startMenuOpen: boolean;
  snapPreview: SnapRect | null;
  openApp: (appId: AppId, title: string, opts?: Partial<Pick<AppWindow, "width" | "height">>) => void;
  closeWindow: (id: string) => void;
  focusWindow: (id: string) => void;
  activateFromTaskbar: (id: string) => void;
  minimizeWindow: (id: string) => void;
  toggleMaximize: (id: string) => void;
  moveWindow: (id: string, x: number, y: number) => void;
  resizeWindow: (id: string, width: number, height: number) => void;
  setSnapPreview: (rect: SnapRect | null) => void;
  snapWindow: (id: string, zone: SnapZone) => void;
  toggleStartMenu: () => void;
  setStartMenu: (open: boolean) => void;
}

let instanceCounter = 0;

export const useWindowStore = create<WindowState>((set, get) => ({
  windows: [],
  nextZ: 10,
  startMenuOpen: false,
  snapPreview: null,

  // Single-instance apps: re-launching an app that's already open (from a desktop
  // icon, the Start menu, or search) focuses and un-minimizes the existing window
  // instead of opening a duplicate. New windows open maximized; `prevBounds` holds the
  // size/position the Restore button returns to.
  openApp: (appId, title, opts) => {
    const existing = get().windows.find((w) => w.appId === appId);
    if (existing) {
      set((s) => ({
        windows: s.windows.map((w) =>
          w.id === existing.id ? { ...w, minimized: false, zIndex: s.nextZ } : w
        ),
        nextZ: s.nextZ + 1,
        startMenuOpen: false,
      }));
      return;
    }
    instanceCounter += 1;
    const win: AppWindow = {
      id: `${appId}-${instanceCounter}`,
      appId,
      title,
      ...rectForSnapZone("maximize"),
      minimized: false,
      maximized: true,
      prevBounds: defaultRestoreBounds({ width: opts?.width, height: opts?.height }, instanceCounter),
      zIndex: get().nextZ,
    };
    set((s) => ({ windows: [...s.windows, win], nextZ: s.nextZ + 1, startMenuOpen: false }));
  },

  closeWindow: (id) => set((s) => ({ windows: s.windows.filter((w) => w.id !== id) })),

  focusWindow: (id) =>
    set((s) => ({
      windows: s.windows.map((w) => (w.id === id ? { ...w, zIndex: s.nextZ, minimized: false } : w)),
      nextZ: s.nextZ + 1,
    })),

  // Taskbar click: always brings the window to the foreground — restoring it if it was
  // minimized, raising it if it was behind another window, and leaving it as-is if it
  // was already in front. It never minimizes (the title-bar button does that), so one
  // click is always enough to get back to an app.
  activateFromTaskbar: (id) =>
    set((s) => {
      const win = s.windows.find((w) => w.id === id);
      if (!win) return s;
      const top = s.windows.filter((w) => !w.minimized).reduce<AppWindow | null>((a, w) => (!a || w.zIndex > a.zIndex ? w : a), null);
      if (!win.minimized && top?.id === id) return { startMenuOpen: false };
      return {
        windows: s.windows.map((w) => (w.id === id ? { ...w, minimized: false, zIndex: s.nextZ } : w)),
        nextZ: s.nextZ + 1,
        startMenuOpen: false,
      };
    }),

  minimizeWindow: (id) =>
    set((s) => ({ windows: s.windows.map((w) => (w.id === id ? { ...w, minimized: true } : w)) })),

  toggleMaximize: (id) =>
    set((s) => ({
      windows: s.windows.map((w) => {
        if (w.id !== id) return w;
        if (w.maximized) {
          return { ...w, maximized: false, ...(w.prevBounds ?? {}) };
        }
        return {
          ...w,
          maximized: true,
          prevBounds: { x: w.x, y: w.y, width: w.width, height: w.height },
        };
      }),
    })),

  moveWindow: (id, x, y) =>
    set((s) => ({ windows: s.windows.map((w) => (w.id === id ? { ...w, x, y } : w)) })),

  resizeWindow: (id, width, height) =>
    set((s) => ({ windows: s.windows.map((w) => (w.id === id ? { ...w, width, height } : w)) })),

  setSnapPreview: (rect) => set({ snapPreview: rect }),

  // Drag-to-edge snapping. "maximize" reuses the same maximized flag/prevBounds
  // toggleMaximize uses, so double-click-restore and the restore button both still
  // work after a drag-to-top snap. Left/right half-snaps store prevBounds the same
  // way, so dragging a snapped window away from the edge restores its prior size
  // (same restore mechanics as un-maximizing, not a separate code path).
  snapWindow: (id, zone) =>
    set((s) => ({
      windows: s.windows.map((w) => {
        if (w.id !== id) return w;
        const rect = rectForSnapZone(zone);
        const prevBounds = w.maximized ? w.prevBounds : { x: w.x, y: w.y, width: w.width, height: w.height };
        return { ...w, ...rect, maximized: zone === "maximize", prevBounds };
      }),
      snapPreview: null,
    })),

  toggleStartMenu: () => set((s) => ({ startMenuOpen: !s.startMenuOpen })),
  setStartMenu: (open) => set({ startMenuOpen: open }),
}));
