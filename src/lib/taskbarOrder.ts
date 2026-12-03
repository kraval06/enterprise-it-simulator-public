/**
 * Taskbar ordering, pure so it can be unit tested. The taskbar shows pinned apps and
 * running apps (apps are single-instance, so one button per app id). `order` is the
 * user's arrangement; anything visible that isn't in it yet (a newly opened app, a new
 * pin) is appended at the end, the way Windows adds a newly launched app on the right.
 * An unpinned app drops out of the order once it's closed, so reopening it later puts it
 * at the end again, also like Windows.
 */
export function taskbarItems<T extends string>(order: readonly T[], pinned: readonly T[], running: readonly T[]): T[] {
  const visible = new Set<T>([...pinned, ...running]);
  const out: T[] = [];
  for (const id of [...order, ...pinned, ...running]) if (visible.has(id) && !out.includes(id)) out.push(id);
  return out;
}

/** `items` with the element at `from` moved to index `to` (both clamped). */
export function moveItem<T>(items: readonly T[], from: number, to: number): T[] {
  const out = [...items];
  if (from < 0 || from >= out.length) return out;
  const [it] = out.splice(from, 1);
  out.splice(Math.max(0, Math.min(to, out.length)), 0, it);
  return out;
}

/**
 * Which slot a dragged item is over: `x` is the dragged item's centre in content
 * coordinates (scroll offset included), slots are uniform `slot` px wide.
 */
export function slotAt(x: number, slot: number, count: number): number {
  if (count <= 0) return 0;
  return Math.max(0, Math.min(count - 1, Math.floor(x / slot)));
}

/**
 * How far a non-dragged item at `index` shifts (in slots) while the item from `from` is
 * held over `to`: the items in between move one slot towards the gap it left.
 */
export function shiftFor(index: number, from: number, to: number): number {
  if (index === from) return 0;
  if (from < to && index > from && index <= to) return -1;
  if (from > to && index >= to && index < from) return 1;
  return 0;
}

/** Edge auto-scroll speed (px per frame) for a pointer `x` inside [left, right]. */
export function edgeScrollSpeed(x: number, left: number, right: number, zone = 48, max = 14): number {
  if (x < left + zone) return -Math.ceil(max * Math.min(1, (left + zone - x) / zone));
  if (x > right - zone) return Math.ceil(max * Math.min(1, (x - (right - zone)) / zone));
  return 0;
}

export const DEFAULT_PINNED = ["service-desk", "intune", "active-directory", "remote-desktop", "asset-management"] as const;

export interface TaskbarPrefs {
  pinned: string[];
  order: string[];
}

/** Reads saved prefs, tolerating anything malformed or apps that no longer exist. */
export function parsePrefs(raw: string | null, knownIds: readonly string[]): TaskbarPrefs | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<TaskbarPrefs>;
    const known = new Set(knownIds);
    const clean = (a: unknown) => (Array.isArray(a) ? [...new Set(a.filter((x): x is string => typeof x === "string" && known.has(x)))] : []);
    return { pinned: clean(v.pinned), order: clean(v.order) };
  } catch {
    return null;
  }
}
