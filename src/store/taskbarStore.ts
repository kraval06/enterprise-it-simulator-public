import { create } from "zustand";
import type { AppId } from "@/store/windowStore";
import { APP_CATALOG } from "@/components/desktop/appCatalog";
import { DEFAULT_PINNED, parsePrefs, taskbarItems } from "@/lib/taskbarOrder";

/**
 * The taskbar's pinned apps and arrangement, saved per operator in this browser's
 * localStorage so it survives refreshes and later simulator sessions. It's a display
 * preference only: no simulation state lives here.
 */
const keyFor = (operatorId: string) => `mrta.taskbar.v1.${operatorId}`;
const KNOWN = APP_CATALOG.map((a) => a.id);

interface TaskbarState {
  operatorId: string | null;
  pinned: AppId[];
  order: AppId[];
  hydrate: (operatorId: string) => void;
  /** Make `items` (the visible buttons, in their new order) the saved arrangement. */
  setOrder: (items: AppId[]) => void;
  /** Keeps the saved order in step with what's visible (prunes closed, unpinned apps). */
  sync: (running: AppId[]) => void;
  togglePin: (id: AppId) => void;
}

function save(s: Pick<TaskbarState, "operatorId" | "pinned" | "order">) {
  if (!s.operatorId) return;
  try {
    localStorage.setItem(keyFor(s.operatorId), JSON.stringify({ pinned: s.pinned, order: s.order }));
  } catch {
    // Storage full or blocked (private mode): the arrangement just won't persist.
  }
}

export const useTaskbarStore = create<TaskbarState>((set, get) => ({
  operatorId: null,
  pinned: [...DEFAULT_PINNED],
  order: [...DEFAULT_PINNED],

  hydrate: (operatorId) => {
    if (get().operatorId === operatorId) return;
    let raw: string | null = null;
    try {
      raw = localStorage.getItem(keyFor(operatorId));
    } catch {
      raw = null;
    }
    const prefs = parsePrefs(raw, KNOWN);
    set(prefs ? { operatorId, pinned: prefs.pinned as AppId[], order: prefs.order as AppId[] } : { operatorId, pinned: [...DEFAULT_PINNED], order: [...DEFAULT_PINNED] });
  },

  setOrder: (items) => {
    set({ order: items });
    save(get());
  },

  sync: (running) => {
    const s = get();
    const next = taskbarItems(s.order, s.pinned, running);
    if (next.join() === s.order.join()) return;
    set({ order: next });
    save(get());
  },

  togglePin: (id) => {
    const s = get();
    const pinned = s.pinned.includes(id) ? s.pinned.filter((p) => p !== id) : [...s.pinned, id];
    set({ pinned });
    save(get());
  },
}));
