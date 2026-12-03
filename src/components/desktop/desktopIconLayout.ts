/**
 * Windows-11-style desktop icon placement: icons fill a column top-to-bottom, and when
 * the next icon wouldn't fit above the taskbar a new column starts to the right. Pure
 * so it can be unit tested; Desktop.tsx feeds it the live viewport height (minus the
 * taskbar) and recomputes on every window resize.
 */
export const DESKTOP_ICON_METRICS = {
  cellWidth: 84,
  cellHeight: 84,
  gap: 6,
  padding: 12,
};

export type IconMetrics = typeof DESKTOP_ICON_METRICS;

/** How many icons fit in one column within `availableHeight` (always at least 1). */
export function iconsPerColumn(availableHeight: number, m: IconMetrics = DESKTOP_ICON_METRICS): number {
  const usable = availableHeight - m.padding * 2;
  return Math.max(1, Math.floor((usable + m.gap) / (m.cellHeight + m.gap)));
}

export interface IconPlacement {
  column: number;
  row: number;
  left: number;
  top: number;
}

export function layoutDesktopIcons(count: number, availableHeight: number, m: IconMetrics = DESKTOP_ICON_METRICS): IconPlacement[] {
  const rows = iconsPerColumn(availableHeight, m);
  return Array.from({ length: count }, (_, i) => {
    const column = Math.floor(i / rows);
    const row = i % rows;
    return {
      column,
      row,
      left: m.padding + column * (m.cellWidth + m.gap),
      top: m.padding + row * (m.cellHeight + m.gap),
    };
  });
}

export interface GridCell {
  col: number;
  row: number;
}

/**
 * Places icons on a column-major grid with `rows` cells per column. Icons with a saved
 * cell keep it when it still fits (the desktop may be shorter now) and isn't taken;
 * everything else fills the first free cells top-to-bottom, then the next column, so
 * icons never overlap and never run below the visible area.
 */
export function arrangeIcons(ids: readonly string[], saved: Record<string, GridCell>, rows: number): Record<string, GridCell> {
  const r = Math.max(1, rows);
  const taken = new Set<string>();
  const out: Record<string, GridCell> = {};
  const cellKey = (c: GridCell) => `${c.col}:${c.row}`;
  for (const id of ids) {
    const c = saved[id];
    if (c && Number.isInteger(c.col) && Number.isInteger(c.row) && c.col >= 0 && c.row >= 0 && c.row < r && !taken.has(cellKey(c))) {
      out[id] = { col: c.col, row: c.row };
      taken.add(cellKey(c));
    }
  }
  let next = 0;
  for (const id of ids) {
    if (out[id]) continue;
    while (taken.has(cellKey({ col: Math.floor(next / r), row: next % r }))) next++;
    out[id] = { col: Math.floor(next / r), row: next % r };
    taken.add(cellKey(out[id]));
  }
  return out;
}

/** Moves `id` to `target`; whatever was there swaps into `id`'s old cell. */
export function moveIconTo(layout: Record<string, GridCell>, id: string, target: GridCell): Record<string, GridCell> {
  const from = layout[id];
  if (!from) return layout;
  const occupant = Object.keys(layout).find((k) => k !== id && layout[k].col === target.col && layout[k].row === target.row);
  return { ...layout, [id]: { ...target }, ...(occupant ? { [occupant]: { ...from } } : {}) };
}
