/**
 * Regression: "Encountered two children with the same key, `0m`" on the End Session
 * results page. The timeline chart keyed bars on labels like "0m", which repeat for any
 * session shorter than ~16 minutes. Pure functions only — no database.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { bucketOffsets, chartTicks, formatTimelineOffset, timelineChartRows, timelineSpanMs, TIMELINE_BUCKETS } from "@/lib/sessionTimeline";

const unique = (xs: unknown[]) => new Set(xs).size === xs.length;

test("[keys] timeline labels and ids are unique for every session length", () => {
  const spans = [0, 5_000, 60_000, 99_000, 600_000, 750_000, 16 * 60_000, 1_926_000, 2 * 3_600_000, 5 * 3_600_000 + 17_000];
  for (const raw of spans) {
    const span = timelineSpanMs(new Date(0), new Date(raw));
    const offsets = bucketOffsets(span);
    assert.equal(offsets.length, TIMELINE_BUCKETS);
    const labels = offsets.map((o) => formatTimelineOffset(o, span));
    assert.ok(unique(labels), `labels collide for a ${raw} ms session: ${labels.join(", ")}`);
    const rows = timelineChartRows(offsets.map((o, i) => ({ startOffsetMs: o, label: labels[i], received: 0, resolved: 0 })), { startedAt: new Date(0), endedAt: new Date(raw) });
    assert.ok(unique(rows.map((r) => r.id)), `ids collide for a ${raw} ms session`);
  }
});

test("[keys] a summary frozen before the fix (99 s session, labels 0m×3 1m×5) renders with unique keys and labels", () => {
  // The exact timeline stored for SIM-20261111-57DB74, the session behind the 96 logged warnings.
  const frozen = ["0m", "0m", "0m", "1m", "1m", "1m", "1m", "1m"].map((label, i) => ({ label, received: i === 0 ? 5 : 0, resolved: 0 }));
  const rows = timelineChartRows(frozen, { startedAt: "2026-11-11T16:56:32.859Z", endedAt: "2026-11-11T16:58:12.074Z" });
  assert.ok(unique(rows.map((r) => r.id)));
  assert.ok(unique(rows.map((r) => r.label)));
  assert.equal(rows[0].a, 5, "counts are preserved");
  assert.equal(rows[0].label, "0:00");
});

test("[keys] whole-minute steps keep the familiar minute labels", () => {
  const span = 32 * 60_000; // 4-minute steps
  assert.deepEqual(bucketOffsets(span).map((o) => formatTimelineOffset(o, span)), ["0m", "4m", "8m", "12m", "16m", "20m", "24m", "28m"]);
});

test("[keys] chart ticks never repeat (max = 1 used to give 0, 1, 1)", () => {
  for (let max = 1; max <= 50; max++) assert.ok(unique(chartTicks(max)), `ticks repeat for max=${max}`);
  assert.deepEqual(chartTicks(1), [0, 1]);
});
