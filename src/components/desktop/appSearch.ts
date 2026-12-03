/**
 * Start menu application search. Pure (no React, no registry import) so it can be unit
 * tested directly; the Start menu passes it APP_REGISTRY.
 *
 * Matching is case-insensitive and partial. Results are ranked so the most obvious hit
 * comes first (and is what Enter launches):
 *   0  title starts with the query            ("serv" → Service Desk)
 *   1  a word in the title starts with it     ("desk" → Service Desk)
 *   2  a keyword/alias matches exactly        ("aduc" → Active Directory…)
 *   3  a keyword/alias starts with it         ("tick" → Service Desk via "tickets")
 *   4  the title contains it anywhere
 *   5  a keyword/alias contains it anywhere
 * Ties keep registry order.
 */
export interface SearchableApp {
  title: string;
  keywords: string[];
}

function rank(app: SearchableApp, q: string): number | null {
  const title = app.title.toLowerCase();
  const keywords = app.keywords.map((k) => k.toLowerCase());
  if (title.startsWith(q)) return 0;
  if (title.split(/[\s-]+/).some((w) => w.startsWith(q))) return 1;
  if (keywords.includes(q)) return 2;
  if (keywords.some((k) => k.startsWith(q) || k.split(/\s+/).some((w) => w.startsWith(q)))) return 3;
  if (title.includes(q)) return 4;
  if (keywords.some((k) => k.includes(q))) return 5;
  return null;
}

export function searchApps<T extends SearchableApp>(apps: readonly T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  return apps
    .map((app, index) => ({ app, index, score: rank(app, q) }))
    .filter((r): r is { app: T; index: number; score: number } => r.score !== null)
    .sort((a, b) => a.score - b.score || a.index - b.index)
    .map((r) => r.app);
}
