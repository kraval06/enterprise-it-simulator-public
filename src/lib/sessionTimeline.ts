/**
 * Session "tickets over time" buckets — shared by sessionStatsService (which freezes them
 * into SimulationSession.summaryJson) and the SessionSummary chart.
 *
 * History: labels used to be `${Math.round(offsetMinutes)}m`, and the chart keyed its bars
 * on the label. Any session shorter than ~16 minutes produced repeated labels ("0m", "0m",
 * "1m", …) and React's "Encountered two children with the same key, `0m`" warning. Each
 * bucket now carries its own start offset (a stable identity) and a label whose precision
 * follows the span, so labels are unique as well.
 */

export const TIMELINE_BUCKETS = 8;
/** The chart always covers at least a minute so a very short session still has 8 buckets. */
export const MIN_TIMELINE_SPAN_MS = 60_000;

export type TimelineBucket = {
  /** Offset of the bucket's start from the session start; unique per bucket. */
  startOffsetMs?: number;
  label: string;
  received: number;
  resolved: number;
};

export function timelineSpanMs(startedAt: Date | string, endedAt: Date | string): number {
  return Math.max(MIN_TIMELINE_SPAN_MS, new Date(endedAt).getTime() - new Date(startedAt).getTime());
}

/** Offset label with enough precision that consecutive buckets never collide. */
export function formatTimelineOffset(offsetMs: number, spanMs: number): string {
  const step = spanMs / TIMELINE_BUCKETS;
  if (step >= 60_000) {
    const totalMin = Math.round(offsetMs / 60_000);
    // Rounded minutes still collide when the step isn't a whole number of minutes
    // (e.g. a 10-minute session → 1.25-minute steps). Fall back to m:ss then.
    if (Number.isInteger(step / 60_000)) {
      return totalMin >= 60 ? `${Math.floor(totalMin / 60)}h ${totalMin % 60}m` : `${totalMin}m`;
    }
  }
  const totalSec = Math.round(offsetMs / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const mmss = `${m}:${String(s).padStart(2, "0")}`;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : mmss;
}

export function bucketOffsets(spanMs: number): number[] {
  return Array.from({ length: TIMELINE_BUCKETS }, (_, i) => Math.round((spanMs * i) / TIMELINE_BUCKETS));
}

/**
 * Chart rows for a timeline: a stable `id` per bucket and a unique label. Summaries frozen
 * before buckets carried `startOffsetMs` are re-labelled from the session's own start/end
 * (the same span the server used), so old results pages render correctly without anyone
 * rewriting stored summaries.
 */
export function timelineChartRows(
  timeline: TimelineBucket[],
  session: { startedAt: string | Date; endedAt: string | Date | null },
): { id: string; label: string; a: number; b: number }[] {
  const span = timelineSpanMs(session.startedAt, session.endedAt ?? new Date());
  const offsets = bucketOffsets(span);
  return timeline.map((b, i) => {
    const offset = b.startOffsetMs ?? offsets[i] ?? i;
    return { id: `t${offset}`, label: formatTimelineOffset(offset, span), a: b.received, b: b.resolved };
  });
}

/** Y-axis ticks without duplicates (max = 1 used to give [0, 1, 1]). */
export function chartTicks(max: number): number[] {
  return [...new Set([0, Math.ceil(max / 2), max])];
}
