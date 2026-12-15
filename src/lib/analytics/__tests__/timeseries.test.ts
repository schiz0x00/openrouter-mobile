/** Time-series construction, deliberately at an off-boundary clock (14:37Z) — aligned fixtures hide grid-anchor defects. */

import { buildTimeRange, fillTimeBuckets, RANGE_OPTIONS, type RangeKey } from '../../format/dates';
import {
  boundedDelta,
  buildRanked,
  buildTimeSeries,
  collapseRanked,
  describeShape,
  maskApiKeyLabel,
  peakInfo,
  plottableValues,
  trendDirection,
  trendWord,
  type Series,
} from '../series';
import { readNumber } from '../rows';
import { summarizeBalance } from '../summary';

/** A "now" deliberately off every bucket boundary: 14:37:00Z on a Monday. */
const NOW = new Date('2026-09-28T14:37:00.000Z');
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;

/** One unit per bucket across a range, keyed on `column` every `stepMs`. */
function unitRows(
  range: ReturnType<typeof buildTimeRange>,
  column: string,
  stepMs: number
): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  for (let t = range.start.getTime(); t < range.end.getTime(); t += stepMs) {
    rows.push({ [column]: new Date(t).toISOString(), total_usage: 1 });
  }
  return rows;
}

const hourlyRows = (range: ReturnType<typeof buildTimeRange>) =>
  unitRows(range, 'date__hour', HOUR_MS);
const weeklyRows = (range: ReturnType<typeof buildTimeRange>) =>
  unitRows(range, 'date__week', WEEK_MS);

/** Hand-built series over daily points; shape/trend/peak helpers read only `points` (+`isRate`). */
function seriesOf(values: number[]): Series {
  const total = values.reduce((s, v) => s + v, 0);
  return {
    points: values.map((v, i) => ({ t: i * DAY_MS, v })),
    total,
    windowTotal: total,
    trimmedBucketValue: 0,
    trimmedWeight: 0,
    trimmedPartialBucket: false,
    peak: values.reduce((max, v) => (v > max ? v : max), 0),
    hasNonZero: values.some((v) => v !== 0),
    weightedMean: null,
    hasValue: true,
    granularity: 'day',
  };
}

const HASH = '0123456789abcdef'.repeat(4); // 64-hex, ends "cdef"
const groupedHash = (sep: string, size = 8) =>
  Array.from({ length: 64 / size }, (_, i) => HASH.slice(i * size, i * size + size)).join(sep);

describe('buildTimeRange: the window is grid-aligned', () => {
  it.each(RANGE_OPTIONS.map((o) => o.key))(
    'produces a start already on the %s bucket grid',
    (key: RangeKey) => {
      const range = buildTimeRange(key, NOW);
      const step =
        range.granularity === 'hour' ? HOUR_MS : range.granularity === 'day' ? DAY_MS : WEEK_MS;
      // Off-grid start: emit loop and row lookup walk different sequences, nothing matches.
      expect(range.start.getTime() % step).toBe(0);
      expect(range.end.getTime()).toBeLessThanOrEqual(NOW.getTime());
    }
  );

  it('excludes the in-progress UTC day from the day ranges', () => {
    // Exactly seven complete days, no half-finished eighth.
    const range = buildTimeRange('7d', NOW);
    expect(range.end.getTime()).toBe(new Date('2026-09-28T00:00:00.000Z').getTime());
    const buckets = (range.end.getTime() - range.start.getTime()) / DAY_MS;
    expect(buckets).toBe(7);
  });

  it('ends 90d at now, not at the start of the current week', () => {
    // End is `now`; the trailing partial week is trimmed by `buildTimeSeries`.
    const range = buildTimeRange('90d', NOW);
    expect(range.end.getTime()).toBe(NOW.getTime());
    // The start stays grid-aligned, which is what the row lookup depends on.
    expect(range.start.getTime() % WEEK_MS).toBe(0);
  });
});

describe('buildTimeSeries: the grid and the lookup share an anchor', () => {
  it('reads every hour bucket of a 24h range at an off-boundary clock', () => {
    const range = buildTimeRange('24h', NOW);
    const series = buildTimeSeries(hourlyRows(range), {
      valueColumn: 'total_usage',
      range,
    });
    expect(series.total).toBeGreaterThan(0);
    for (const point of series.points) {
      expect(point.t % HOUR_MS).toBe(0);
    }
  });

  it('reads every week bucket of a 90d range at an off-boundary clock', () => {
    const range = buildTimeRange('90d', NOW);
    const series = buildTimeSeries(weeklyRows(range), {
      valueColumn: 'total_usage',
      range,
    });
    expect(series.total).toBeGreaterThan(0);
    for (const point of series.points) {
      expect(point.t % WEEK_MS).toBe(0);
    }
  });

  it('drops the trailing partial bucket rather than plotting a spend cliff', () => {
    // Trimming is by time, so the partial bucket is dropped even when it carries spend.
    const range = buildTimeRange('24h', NOW);
    const series = buildTimeSeries(hourlyRows(range), {
      valueColumn: 'total_usage',
      range,
    });
    const last = series.points[series.points.length - 1];
    expect(last).toBeDefined();
    if (last) {
      expect(last.t + HOUR_MS).toBeLessThanOrEqual(range.end.getTime());
    }
  });
});

describe('fillTimeBuckets', () => {
  it('walks the same grid the rows are keyed on, whatever the start is', () => {
    // Deliberately unaligned: lookup anchors to `start`, so the 15:00 row lands in the 14:37 bucket.
    const start = new Date('2026-09-28T14:37:00.000Z');
    const end = new Date(start.getTime() + 4 * HOUR_MS);
    const filled = fillTimeBuckets(start, end, 'hour', [
      { bucketStart: new Date('2026-09-28T15:00:00.000Z'), value: 7 },
    ]);
    expect(filled).toHaveLength(4);
    expect(filled[0]?.value).toBe(7);
    expect(filled[1]?.value).toBe(0);
    // Every emitted instant is the start plus a whole number of steps.
    for (const bucket of filled) {
      expect((bucket.bucketStart.getTime() - start.getTime()) % HOUR_MS).toBe(0);
    }
  });

  it('lands a row that begins slightly before the start in the first bucket', () => {
    const start = new Date('2026-09-28T14:00:00.000Z');
    const end = new Date(start.getTime() + 2 * HOUR_MS);
    const filled = fillTimeBuckets(start, end, 'hour', [
      { bucketStart: new Date(start.getTime() - 60_000), value: 3 },
    ]);
    expect(filled[0]?.value).toBe(3);
  });
});

describe('Series: unavailable is not zero', () => {
  it('reports hasValue false when the column is absent entirely', () => {
    // Omitted metric reads all-zero; `hasValue` distinguishes that from a real 0.
    const range = buildTimeRange('7d', NOW);
    const series = buildTimeSeries(hourlyRows(range), { valueColumn: 'avg_latency', range });
    expect(series.total).toBe(0);
    expect(series.hasValue).toBe(false);
  });

  it('reports hasValue true when the column is present and zero', () => {
    const range = buildTimeRange('7d', NOW);
    const series = buildTimeSeries(
      hourlyRows(range).map((r) => ({ ...r, avg_latency: 0 })),
      { valueColumn: 'avg_latency', range }
    );
    expect(series.hasValue).toBe(true);
  });

  it('does not claim a value from a row it could not place on the axis', () => {
    const range = buildTimeRange('7d', NOW);
    const series = buildTimeSeries([{ date__day: 'not-a-date', avg_latency: 1200 }], {
      valueColumn: 'avg_latency',
      range,
    });
    expect(series.hasValue).toBe(false);
  });
});

describe('buildTimeSeries: rows outside the emitted grid', () => {
  // 7d at NOW spans Sep 21 00:00Z (inclusive) to Sep 28 00:00Z (exclusive).
  it('drops far-before-window rows instead of clamping them into the first bucket', () => {
    const range = buildTimeRange('7d', NOW);
    const series = buildTimeSeries(
      [
        { date__day: '2026-08-01T00:00:00.000Z', total_usage: 100 },
        { date__day: '2026-08-02T00:00:00.000Z', total_usage: 50 },
        { date__day: '2026-09-21T00:00:00.000Z', total_usage: 1 },
      ],
      { valueColumn: 'total_usage', range }
    );
    expect(series.points[0]?.v).toBe(1);
    expect(series.total).toBe(1);
    expect(series.windowTotal).toBe(1);
    expect(series.hasValue).toBe(true);
  });

  it('does not claim hasValue from a far-past row alone', () => {
    const range = buildTimeRange('7d', NOW);
    const series = buildTimeSeries([{ date__day: '2026-08-01T00:00:00.000Z', total_usage: 100 }], {
      valueColumn: 'total_usage',
      range,
    });
    expect(series.hasValue).toBe(false);
    expect(series.total).toBe(0);
  });

  it('keeps the one-step clamp for the bucket containing the start', () => {
    // Within one step before the start still clamps into bin 0.
    const range = buildTimeRange('7d', NOW);
    const series = buildTimeSeries(
      [
        { date__day: '2026-09-20T12:00:00.000Z', total_usage: 3 },
        { date__day: '2026-09-21T00:00:00.000Z', total_usage: 1 },
      ],
      { valueColumn: 'total_usage', range }
    );
    expect(series.points[0]?.v).toBe(4);
    expect(series.hasValue).toBe(true);
  });

  it('does not count a row at or after the exclusive end as reported', () => {
    const range = buildTimeRange('7d', NOW);
    for (const atEnd of ['2026-09-28T00:00:00.000Z', '2026-09-30T00:00:00.000Z']) {
      const series = buildTimeSeries([{ date__day: atEnd, total_usage: 5 }], {
        valueColumn: 'total_usage',
        range,
      });
      expect(series.hasValue).toBe(false);
      expect(series.total).toBe(0);
      expect(series.windowTotal).toBe(0);
      expect(series.points.every((p) => p.v === 0)).toBe(true);
    }
    // One bucket inside the end is a real measurement.
    const inside = buildTimeSeries([{ date__day: '2026-09-27T00:00:00.000Z', total_usage: 5 }], {
      valueColumn: 'total_usage',
      range,
    });
    expect(inside.hasValue).toBe(true);
    expect(inside.total).toBe(5);
  });

  it('resolves the bucket column per row, so mixed-shape responses are not dropped', () => {
    const range = buildTimeRange('7d', NOW);
    const mixedPrefix = buildTimeSeries(
      [
        { date__month: '2026-09-21T00:00:00.000Z', total_usage: 3 },
        { date__day: '2026-09-22T00:00:00.000Z', total_usage: 4 },
      ],
      { valueColumn: 'total_usage', range }
    );
    expect(mixedPrefix.total).toBe(7);
    expect(mixedPrefix.points[0]?.v).toBe(3);
    expect(mixedPrefix.points[1]?.v).toBe(4);

    const mixedAlias = buildTimeSeries(
      [
        { date__day: '2026-09-21T00:00:00.000Z', total_usage: 3 },
        { created_at__day: '2026-09-22T00:00:00.000Z', total_usage: 4 },
      ],
      { valueColumn: 'total_usage', range }
    );
    expect(mixedAlias.total).toBe(7);
  });
});

describe('buildTimeSeries: nonNegative floors count buckets, spend stays signed', () => {
  const range = buildTimeRange('7d', new Date('2026-09-03T00:00:00.000Z'));
  const rows = [{ date__day: '2026-09-01T00:00:00.000Z', request_count: -5, total_usage: -5 }];

  it('floors a negative count bucket (and its total) at 0 with nonNegative', () => {
    const series = buildTimeSeries(rows, {
      valueColumn: 'request_count',
      range,
      nonNegative: true,
    });
    expect(series.points.map((p) => p.v)).toContain(0);
    expect(series.points.map((p) => p.v)).not.toContain(-5);
    expect(series.total).toBe(0);
  });

  it('keeps the negative bucket without the option (spend/refund shape)', () => {
    const series = buildTimeSeries(rows, { valueColumn: 'total_usage', range });
    expect(series.points.map((p) => p.v)).toContain(-5);
  });
});

describe('Series: the rate metric is weighted, not averaged twice', () => {
  it('weights per-bucket averages by their request counts', () => {
    // 5,000ms×1 + 100ms×1,000: unweighted mean-of-means ≈2,550ms, true average ≈135ms.
    const range = buildTimeRange('7d', new Date('2026-09-03T00:00:00.000Z'));
    const rows = [
      { date__day: '2026-09-01T00:00:00.000Z', avg_latency: 5000, request_count: 1 },
      { date__day: '2026-09-02T00:00:00.000Z', avg_latency: 100, request_count: 1000 },
    ];
    const series = buildTimeSeries(rows, {
      valueColumn: 'avg_latency',
      weightColumn: 'request_count',
      range,
    });
    expect(series.weightedMean).toBeCloseTo((5000 * 1 + 100 * 1000) / 1001, 5);
  });

  it('weights inside a bucket before summing it', () => {
    // Two rows in one bucket: a sum of two averages is not an average.
    const range = buildTimeRange('7d', new Date('2026-09-02T00:00:00.000Z'));
    const rows = [
      { date__day: '2026-09-01T00:00:00.000Z', avg_latency: 1000, request_count: 1 },
      { date__day: '2026-09-01T00:00:00.000Z', avg_latency: 100, request_count: 9 },
    ];
    const series = buildTimeSeries(rows, {
      valueColumn: 'avg_latency',
      weightColumn: 'request_count',
      range,
    });
    // (1000 ms x 1 request + 100 ms x 9 requests) / 10 requests.
    expect(series.weightedMean).toBeCloseTo(190, 5);
    // Plotted point is the per-bucket weighted average, not the 1100ms sum.
    expect(series.points.map((p) => p.v).filter((v) => v !== null)).toEqual([190]);
    expect(series.peak).toBe(190);
  });

  it('plots the weighted average, not the sum, for a multi-row rate bucket', () => {
    // (100ms×10)+(300ms×30): point, peak and headline all say 250ms, not the 400 sum.
    const range = buildTimeRange('7d', new Date('2026-09-02T00:00:00.000Z'));
    const series = buildTimeSeries(
      [
        { date__day: '2026-09-01T00:00:00.000Z', avg_latency: 100, request_count: 10 },
        { date__day: '2026-09-01T00:00:00.000Z', avg_latency: 300, request_count: 30 },
      ],
      { valueColumn: 'avg_latency', weightColumn: 'request_count', range }
    );
    expect(series.weightedMean).toBeCloseTo(250, 5);
    expect(series.points.map((p) => p.v).filter((v) => v !== null)).toEqual([250]);
    expect(series.peak).toBe(250);
    expect(series.total).toBe(250);
  });

  it('plots the mean of reported values for a rate bucket with no weight column', () => {
    const range = buildTimeRange('7d', new Date('2026-09-02T00:00:00.000Z'));
    const series = buildTimeSeries(
      [
        { date__day: '2026-09-01T00:00:00.000Z', avg_latency: 100 },
        { date__day: '2026-09-01T00:00:00.000Z', avg_latency: 300 },
        { date__day: '2026-09-01T00:00:00.000Z' },
      ],
      { valueColumn: 'avg_latency', isRate: true, range }
    );
    expect(series.weightedMean).toBeNull();
    // Mean of the two reported values; the unreported sibling adds nothing.
    expect(series.points.map((p) => p.v).filter((v) => v !== null)).toEqual([200]);
  });

  it('does not dilute the weighted mean with buckets whose latency was never reported', () => {
    const range = buildTimeRange('7d', new Date('2026-09-03T00:00:00.000Z'));
    const series = buildTimeSeries(
      [
        { date__day: '2026-09-01T00:00:00.000Z', request_count: 1000 },
        { date__day: '2026-09-02T00:00:00.000Z', avg_latency: 100, request_count: 1000 },
      ],
      { valueColumn: 'avg_latency', weightColumn: 'request_count', range }
    );
    expect(series.weightedMean).toBeCloseTo(100, 5);
  });

  it('skips unreported rows inside a mixed bucket but counts a reported zero', () => {
    const range = buildTimeRange('7d', new Date('2026-09-03T00:00:00.000Z'));
    const mixed = buildTimeSeries(
      [
        { date__day: '2026-09-01T00:00:00.000Z', request_count: 500 },
        { date__day: '2026-09-01T00:00:00.000Z', avg_latency: 200, request_count: 500 },
      ],
      { valueColumn: 'avg_latency', weightColumn: 'request_count', range }
    );
    expect(mixed.weightedMean).toBeCloseTo(200, 5);
    // The plotted point follows the same rule: the unreported sibling does
    // not dilute it toward the reported row's value plus a fabricated 0.
    expect(mixed.points.map((p) => p.v).filter((v) => v !== null)).toEqual([200]);
    const zero = buildTimeSeries(
      [{ date__day: '2026-09-01T00:00:00.000Z', avg_latency: 0, request_count: 10 }],
      { valueColumn: 'avg_latency', weightColumn: 'request_count', range }
    );
    expect(zero.weightedMean).toBe(0);
    expect(zero.points.map((p) => p.v).filter((v) => v !== null)).toEqual([0]);
  });

  it('exposes a window total including the trimmed partial bucket', () => {
    const range = buildTimeRange('24h', NOW);
    const series = buildTimeSeries(hourlyRows(range), { valueColumn: 'total_usage', range });
    expect(series.trimmedPartialBucket).toBe(true);
    expect(series.windowTotal).toBe(series.total + series.trimmedBucketValue);
    expect(series.windowTotal).toBeGreaterThan(series.total);
  });

  it('carries the trimmed bucket weight under the weighted-mean rules', () => {
    // Only the trimmed 14:00 hour reported: mean is null, trimmedWeight still counts.
    const range = buildTimeRange('24h', NOW);
    const trimmedHour = '2026-09-28T14:00:00.000Z';
    const series = buildTimeSeries(
      [
        { date__hour: trimmedHour, avg_latency: 200, request_count: 7 },
        { date__hour: trimmedHour, avg_latency: 0, request_count: 3 },
        { date__hour: trimmedHour, avg_latency: 999, request_count: -5 },
        { date__hour: trimmedHour, request_count: 500 },
      ],
      { valueColumn: 'avg_latency', weightColumn: 'request_count', range }
    );
    expect(series.trimmedPartialBucket).toBe(true);
    expect(series.weightedMean).toBeNull();
    expect(series.trimmedWeight).toBe(10);
    // Weighted average ((200×7+0×3)/10), not the 200 sum.
    expect(series.trimmedBucketValue).toBe(140);
  });

  it('reports zero trimmed weight when nothing was trimmed or no weight column was given', () => {
    const dayRange = buildTimeRange('7d', NOW);
    const untrimmed = buildTimeSeries(
      [{ date__day: '2026-09-27T00:00:00.000Z', avg_latency: 100, request_count: 9 }],
      { valueColumn: 'avg_latency', weightColumn: 'request_count', range: dayRange }
    );
    expect(untrimmed.trimmedPartialBucket).toBe(false);
    expect(untrimmed.trimmedWeight).toBe(0);

    const hourRange = buildTimeRange('24h', NOW);
    const noWeight = buildTimeSeries(
      [{ date__hour: '2026-09-28T14:00:00.000Z', total_usage: 5, request_count: 9 }],
      { valueColumn: 'total_usage', range: hourRange }
    );
    expect(noWeight.trimmedPartialBucket).toBe(true);
    expect(noWeight.trimmedWeight).toBe(0);
  });

  it('is null, not zero, when no weight was reported', () => {
    const range = buildTimeRange('7d', new Date('2026-09-03T00:00:00.000Z'));
    const series = buildTimeSeries([{ date__day: '2026-09-01T00:00:00.000Z', avg_latency: 250 }], {
      valueColumn: 'avg_latency',
      range,
    });
    // No requests ⇒ no average; zero would be a measurement.
    expect(series.weightedMean).toBeNull();
  });

  it('ignores negative weights for the weighted mean instead of cancelling into zero', () => {
    // Negative weights never enter: mean is over positives only (100ms); the negative-only bucket plots nothing.
    const range = buildTimeRange('7d', new Date('2026-09-03T00:00:00.000Z'));
    const series = buildTimeSeries(
      [
        { date__day: '2026-09-01T00:00:00.000Z', avg_latency: 100, request_count: 10 },
        { date__day: '2026-09-02T00:00:00.000Z', avg_latency: 200, request_count: -5 },
      ],
      { valueColumn: 'avg_latency', weightColumn: 'request_count', range }
    );
    expect(series.weightedMean).toBeCloseTo(100, 5);
    expect(series.points.map((p) => p.v).filter((v) => v !== null)).toEqual([100]);
    expect(series.total).toBe(100);
    expect(series.peak).toBe(100);

    // Same-bucket variant: negative row neither dilutes nor adds its raw value.
    const sameBucket = buildTimeSeries(
      [
        { date__day: '2026-09-01T00:00:00.000Z', avg_latency: 100, request_count: 10 },
        { date__day: '2026-09-01T00:00:00.000Z', avg_latency: 999, request_count: -5 },
      ],
      { valueColumn: 'avg_latency', weightColumn: 'request_count', range }
    );
    expect(sameBucket.weightedMean).toBeCloseTo(100, 5);
    expect(sameBucket.points.map((p) => p.v).filter((v) => v !== null)).toEqual([100]);
  });

  it('is null when no positive weight remains', () => {
    const range = buildTimeRange('7d', new Date('2026-09-03T00:00:00.000Z'));
    const negativeOnly = buildTimeSeries(
      [{ date__day: '2026-09-01T00:00:00.000Z', avg_latency: 200, request_count: -5 }],
      { valueColumn: 'avg_latency', weightColumn: 'request_count', range }
    );
    expect(negativeOnly.weightedMean).toBeNull();
    // No eligible (non-negative-weight) reported value: nothing to plot.
    expect(negativeOnly.points.map((p) => p.v).filter((v) => v !== null)).toEqual([]);
    const zeroOnly = buildTimeSeries(
      [{ date__day: '2026-09-01T00:00:00.000Z', avg_latency: 200, request_count: 0 }],
      { valueColumn: 'avg_latency', weightColumn: 'request_count', range }
    );
    expect(zeroOnly.weightedMean).toBeNull();
    // Zero weight is eligible for the plain-mean fallback point.
    expect(zeroOnly.points.map((p) => p.v).filter((v) => v !== null)).toEqual([200]);
  });
});

describe('boundedDelta', () => {
  it('refuses the raw 41937%-style figure off a tiny base', () => {
    // 366 -> 34,288 is a true +9,268% ratio that no screen may print as a percent.
    expect(boundedDelta(34288, 366)).toEqual({ kind: 'fromBase', previous: 366 });
    expect(boundedDelta(34288, 366, { minBase: 1000 })).toEqual({
      kind: 'fromBase',
      previous: 366,
    });
  });

  it('bounds by absolute percent even when the base is not tiny', () => {
    // +1000% is past the ±999% cap; +999% exactly is still a percent.
    expect(boundedDelta(1100, 100)).toEqual({ kind: 'fromBase', previous: 100 });
    const atCap = boundedDelta(1099, 100);
    expect(atCap.kind).toBe('percent');
    if (atCap.kind === 'percent') expect(atCap.value).toBeCloseTo(9.99, 10);
  });

  it('honours a per-metric minimum base', () => {
    // +40% arithmetically, but under a 1,000 floor the honest label is the absolute previous.
    expect(boundedDelta(700, 500, { minBase: 1000 })).toEqual({
      kind: 'fromBase',
      previous: 500,
    });
    expect(boundedDelta(700, 500)).toEqual({ kind: 'percent', value: 0.4 });
    // At the floor itself the percent stands.
    expect(boundedDelta(2000, 1000, { minBase: 1000 })).toEqual({ kind: 'percent', value: 1 });
  });

  it('reports drops as signed percents', () => {
    expect(boundedDelta(50, 100)).toEqual({ kind: 'percent', value: -0.5 });
    expect(boundedDelta(100, 100)).toEqual({ kind: 'percent', value: 0 });
  });

  it('gives no delta when the comparison has no base to stand on', () => {
    expect(boundedDelta(100, 0)).toEqual({ kind: 'none' });
    expect(boundedDelta(0, 0)).toEqual({ kind: 'none' });
    expect(boundedDelta(100, -5)).toEqual({ kind: 'none' });
    expect(boundedDelta(Number.NaN, 100)).toEqual({ kind: 'none' });
    expect(boundedDelta(100, Number.NaN)).toEqual({ kind: 'none' });
    expect(boundedDelta(Number.POSITIVE_INFINITY, 100)).toEqual({ kind: 'none' });
  });

  it('ignores an unusable minBase rather than failing the comparison', () => {
    expect(boundedDelta(700, 500, { minBase: Number.NaN })).toEqual({
      kind: 'percent',
      value: 0.4,
    });
    expect(boundedDelta(700, 500, { minBase: -10 })).toEqual({ kind: 'percent', value: 0.4 });
  });
});

describe('buildRanked: zero totals and deterministic order', () => {
  // All-zero values tie, so the tie-break metric is the ranking; no share exists.
  const freeRows = [
    {
      model: 'chatroom',
      total_usage: 0,
      request_count: 4,
      tokens_prompt: 1000,
      tokens_completion: 0,
    },
    {
      model: 'free/one',
      total_usage: 0,
      request_count: 26389,
      tokens_prompt: 5_060_000_000,
      tokens_completion: 0,
    },
    {
      model: 'free/two',
      total_usage: 0,
      request_count: 100,
      tokens_prompt: 97_700,
      tokens_completion: 0,
    },
  ];

  it('floors negative counts/tokens at exposure while spend stays signed', () => {
    const ranked = buildRanked(
      [
        {
          model: 'neg/one',
          total_usage: -5,
          request_count: -5,
          tokens_prompt: -3,
          tokens_completion: -2,
        },
      ],
      { dimension: 'model', valueColumn: 'total_usage' }
    );
    expect(ranked).toHaveLength(1);
    expect(ranked[0]?.requestCount).toBe(0);
    expect(ranked[0]?.tokens).toBe(0);
    expect(ranked[0]?.totalTokens).toBe(0);
    expect(ranked[0]?.value).toBe(-5);
  });

  it('nets offsetting rows before flooring (signed accumulation)', () => {
    const ranked = buildRanked(
      [
        {
          model: 'net/one',
          total_usage: 10,
          request_count: 10,
          tokens_prompt: 10,
          tokens_completion: 0,
        },
        {
          model: 'net/one',
          total_usage: -3,
          request_count: -3,
          tokens_prompt: -3,
          tokens_completion: 0,
        },
      ],
      { dimension: 'model', valueColumn: 'total_usage' }
    );
    expect(ranked).toHaveLength(1);
    expect(ranked[0]?.requestCount).toBe(7);
    expect(ranked[0]?.tokens).toBe(7);
  });

  it('marks every row hasShare=false at a zero grand total', () => {
    const ranked = buildRanked(freeRows, { dimension: 'model', valueColumn: 'total_usage' });
    expect(ranked.length).toBe(3);
    for (const item of ranked) {
      expect(item.hasShare).toBe(false);
      expect(item.share).toBe(0);
    }
  });

  it('orders a zero-total ranking by the named tie-break metric', () => {
    const byTokens = buildRanked(freeRows, {
      dimension: 'model',
      valueColumn: 'total_usage',
      tieBreak: 'tokens',
    });
    expect(byTokens.map((i) => i.key)).toEqual(['free/one', 'free/two', 'chatroom']);

    const byRequests = buildRanked(freeRows, {
      dimension: 'model',
      valueColumn: 'total_usage',
      tieBreak: 'requests',
    });
    expect(byRequests.map((i) => i.key)).toEqual(['free/one', 'free/two', 'chatroom']);
  });

  it('orders by tokens before requests when tieBreak is tokens', () => {
    const rows = [
      { model: 'a', total_usage: 0, request_count: 9999, tokens_prompt: 10, tokens_completion: 0 },
      { model: 'b', total_usage: 0, request_count: 1, tokens_prompt: 20, tokens_completion: 0 },
    ];
    const ranked = buildRanked(rows, {
      dimension: 'model',
      valueColumn: 'total_usage',
      tieBreak: 'tokens',
    });
    expect(ranked.map((i) => i.key)).toEqual(['b', 'a']);
  });

  it('breaks a full tie deterministically by key, whatever the input order', () => {
    const rows = [
      { model: 'zeta', total_usage: 0, request_count: 1, tokens_prompt: 5, tokens_completion: 0 },
      { model: 'alpha', total_usage: 0, request_count: 1, tokens_prompt: 5, tokens_completion: 0 },
    ];
    const forward = buildRanked(rows, { dimension: 'model', valueColumn: 'total_usage' });
    const reversed = buildRanked([...rows].reverse(), {
      dimension: 'model',
      valueColumn: 'total_usage',
    });
    expect(forward.map((i) => i.key)).toEqual(['alpha', 'zeta']);
    expect(reversed.map((i) => i.key)).toEqual(['alpha', 'zeta']);
  });

  it('keeps value primary and hasShare=true against a positive total', () => {
    const ranked = buildRanked(
      [
        { model: 'cheap', total_usage: 1, request_count: 999, tokens_prompt: 999_999 },
        { model: 'dear', total_usage: 3, request_count: 1, tokens_prompt: 1 },
      ],
      { dimension: 'model', valueColumn: 'total_usage', tieBreak: 'tokens' }
    );
    expect(ranked.map((i) => i.key)).toEqual(['dear', 'cheap']);
    expect(ranked[0]?.hasShare).toBe(true);
    expect(ranked[0]?.share).toBeCloseTo(0.75, 10);
    expect(ranked[1]?.share).toBeCloseTo(0.25, 10);
  });

  it('aggregates duplicate dimension rows before ranking', () => {
    const ranked = buildRanked(
      [
        { model: 'a', total_usage: 1, request_count: 10, tokens_prompt: 100, tokens_completion: 0 },
        { model: 'a', total_usage: 2, request_count: 5, tokens_prompt: 50, tokens_completion: 0 },
        { model: 'b', total_usage: 2, request_count: 99, tokens_prompt: 999 },
      ],
      { dimension: 'model', valueColumn: 'total_usage' }
    );
    expect(ranked.map((i) => i.key)).toEqual(['a', 'b']);
    expect(ranked[0]).toMatchObject({ value: 3, requestCount: 15, tokens: 150, hasTokens: true });
    expect(ranked[0]?.share).toBeCloseTo(0.6, 10);
  });

  it('applies the tie-break on aggregated values', () => {
    const ranked = buildRanked(
      [
        { model: 'a', total_usage: 0, request_count: 1, tokens_prompt: 10, tokens_completion: 0 },
        { model: 'a', total_usage: 0, request_count: 1, tokens_prompt: 10, tokens_completion: 0 },
        { model: 'b', total_usage: 0, request_count: 50, tokens_prompt: 15, tokens_completion: 0 },
      ],
      { dimension: 'model', valueColumn: 'total_usage', tieBreak: 'tokens' }
    );
    expect(ranked.map((i) => i.key)).toEqual(['a', 'b']);
    expect(ranked[0]?.tokens).toBe(20);
  });

  it('never presents a half-reported token pair as a token total', () => {
    // Prompt-only sums are half a measurement: `tokens: 0`, `hasTokens: false`.
    const promptOnly = buildRanked([{ model: 'a/b', total_usage: 10, tokens_prompt: 1000 }], {
      dimension: 'model',
      valueColumn: 'total_usage',
    });
    expect(promptOnly[0]).toMatchObject({ tokens: 0, hasTokens: false });
    const completionOnly = buildRanked(
      [{ model: 'a/b', total_usage: 10, tokens_completion: 1000 }],
      { dimension: 'model', valueColumn: 'total_usage' }
    );
    expect(completionOnly[0]).toMatchObject({ tokens: 0, hasTokens: false });

    // Both halves across sibling rows still make a total.
    const splitHalves = buildRanked(
      [
        { model: 'a/b', total_usage: 10, tokens_prompt: 100 },
        { model: 'a/b', total_usage: 10, tokens_completion: 50 },
      ],
      { dimension: 'model', valueColumn: 'total_usage' }
    );
    expect(splitHalves[0]).toMatchObject({ tokens: 150, hasTokens: true });

    // Tie-break must not rank a half measurement above a complete one.
    const ranked = buildRanked(
      [
        { model: 'half', total_usage: 0, request_count: 1, tokens_prompt: 100_000 },
        {
          model: 'whole',
          total_usage: 0,
          request_count: 1,
          tokens_prompt: 10,
          tokens_completion: 10,
        },
      ],
      { dimension: 'model', valueColumn: 'total_usage', tieBreak: 'tokens' }
    );
    expect(ranked.map((i) => i.key)).toEqual(['whole', 'half']);
  });

  it('folds an aggregated tail into the collapse bucket and collapses missing dimensions to unknown', () => {
    const ranked = buildRanked(
      [
        { model: 'a', total_usage: 10, request_count: 1, tokens_prompt: 1 },
        { model: 'b', total_usage: 1, request_count: 1, tokens_prompt: 1 },
        { model: 'b', total_usage: 1, request_count: 1, tokens_prompt: 1 },
        { total_usage: 1, request_count: 1, tokens_prompt: 1 },
      ],
      { dimension: 'model', valueColumn: 'total_usage', limit: 1 }
    );
    const other = ranked.find((i) => i.key === '__other__');
    expect(other?.value).toBe(3);
  });

  it('upgrades a not-reported fallback label when a later row for the same key carries one', () => {
    // First row lands on 'unknown' with the not-reported sentinel; a named sibling repairs it.
    const ranked = buildRanked(
      [
        { total_usage: 1, request_count: 1, tokens_prompt: 1 },
        { name: 'Labelled', total_usage: 2, request_count: 1, tokens_prompt: 1 },
      ],
      { dimension: 'model', valueColumn: 'total_usage' }
    );
    expect(ranked).toHaveLength(1);
    expect(ranked[0]?.key).toBe('unknown');
    expect(ranked[0]?.label).toBe('Labelled');
    expect(ranked[0]?.value).toBe(3);
  });

  it('upgrades a raw-id label when a later row carries a real label', () => {
    const ranked = buildRanked(
      [
        { model: 'a', total_usage: 1, request_count: 1 },
        { model: 'a', model_label: 'Alpha', total_usage: 2, request_count: 1 },
      ],
      { dimension: 'model', valueColumn: 'total_usage' }
    );
    expect(ranked).toHaveLength(1);
    expect(ranked[0]?.label).toBe('Alpha');
    expect(ranked[0]?.value).toBe(3);
  });

  it('keeps the first real label, and never downgrades it to the raw id', () => {
    const ranked = buildRanked(
      [
        { model: 'a', model_label: 'First', total_usage: 1 },
        { model: 'a', model_label: 'Second', total_usage: 2 },
        { model: 'a', total_usage: 4 },
      ],
      { dimension: 'model', valueColumn: 'total_usage' }
    );
    expect(ranked).toHaveLength(1);
    expect(ranked[0]?.label).toBe('First');
    expect(ranked[0]?.value).toBe(7);
  });

  it('reads request counts from the requests alias, reported zero included', () => {
    // Only the 'requests' alias advertised: counts must still rank, not fall back to key order.
    const ranked = buildRanked(
      [
        { api_key_id: 'k1', total_usage: 0, requests: 4 },
        { api_key_id: 'k2', total_usage: 0, requests: 99 },
        { api_key_id: 'k2', total_usage: 0, requests: 1 },
      ],
      { dimension: 'api_key_id', valueColumn: 'total_usage', tieBreak: 'requests' }
    );
    expect(ranked.map((i) => i.key)).toEqual(['k2', 'k1']);
    expect(ranked.find((i) => i.key === 'k2')?.requestCount).toBe(100);
    expect(ranked.find((i) => i.key === 'k1')?.requestCount).toBe(4);
    const zero = buildRanked([{ model: 'm', total_usage: 1, request_count: 0, requests: 500 }], {
      dimension: 'model',
      valueColumn: 'total_usage',
    });
    expect(zero[0]?.requestCount).toBe(0);
  });

  it('takes a reported zero token column over its alias, not the alias value', () => {
    // Reported `tokens_prompt: 0` wins over the alias (never `||`); with completion 0 the total is a measured 0.
    const ranked = buildRanked(
      [
        {
          model: 'm',
          total_usage: 1,
          tokens_prompt: 0,
          prompt_tokens: 500,
          tokens_completion: 0,
        },
      ],
      { dimension: 'model', valueColumn: 'total_usage' }
    );
    expect(ranked[0]).toMatchObject({ tokens: 0, hasTokens: true });
  });
});

describe('trendDirection with a negative first half', () => {
  it('reports a rise from a negative first half into positive territory as up', () => {
    expect(trendDirection(seriesOf([-10, -10, 10, 10]))).toBe('up');
    expect(trendDirection(seriesOf([-30, -30, -10, -10]))).toBe('up');
  });

  it('reports a deepening negative second half as down', () => {
    // Signed denominators inverted both directions; `|firstMean|` fixes them.
    expect(trendDirection(seriesOf([-10, -10, -30, -30]))).toBe('down');
  });

  it('keeps the ordinary positive-base verdicts unchanged', () => {
    expect(trendDirection(seriesOf([10, 10, 30, 30]))).toBe('up');
    expect(trendDirection(seriesOf([30, 30, 10, 10]))).toBe('down');
    expect(trendDirection(seriesOf([10, 10, 10, 10]))).toBe('flat');
  });

  it('reads the sign of the second half when the first half is zero', () => {
    // Zero first half: verdict is the sign of the second half.
    expect(trendDirection(seriesOf([0, 0, -5, -5]))).toBe('down');
    expect(trendDirection(seriesOf([0, 0, 5, 5]))).toBe('up');
    expect(trendDirection(seriesOf([0, 0, 0, 0, 0, 0, -50]))).toBe('down');
    expect(trendDirection(seriesOf([0, 0, 0, 0]))).toBe('flat');
  });
});

describe('describeShape and peakInfo', () => {
  it.each([
    ['empty series', [], 'No data'],
    ['all-zero series', [0, 0, 0], 'No activity'],
    ['a single zero bucket', [0], 'No activity'],
    ['a single bucket', [7], 'Single point'],
    ['perfectly steady two buckets', [10, 10], 'Steady'],
    ['perfectly steady', [10, 10, 10, 10], 'Steady'],
    ['perfectly steady all-negative', [-5, -5, -5], 'Steady'],
    ['hourly series with one quiet hour', [...Array.from({ length: 23 }, () => 100), 0], 'Steady'],
    ['near-even active series', [10, 12, 11, 13, 10, 11], 'Steady'],
    ['1000x alternation', Array.from({ length: 90 }, (_, i) => (i % 2 === 0 ? 1 : 1000)), 'Mixed'],
    ['mostly-empty series', [10, 0, 10, 0, 10, 0], 'Intermittent'],
    ['one dominant bucket', [1, 1, 1, 1, 100], 'One dominant spike'],
    ['a larger bucket among equals', [10, 10, 10, 10, 40], 'Peaky'],
    ['spike label gated below four buckets', [0, 100], 'Intermittent'],
    ['peaky label gated below four buckets', [10, 100], 'Mixed'],
  ])('labels %s', (_name, values, expected) => {
    expect(describeShape(seriesOf(values as number[]))).toBe(expected);
  });

  it('never calls violently swinging series Steady', () => {
    const alternating = Array.from({ length: 90 }, (_, i) => (i % 2 === 0 ? 1 : 1000));
    expect(describeShape(seriesOf(alternating))).not.toBe('Steady');
    expect(describeShape(seriesOf([-100, -1, -50, -50]))).not.toBe('Steady');
    expect(describeShape(seriesOf([-100, -1, -50, -50]))).toBe(
      describeShape(seriesOf([100, 1, 50, 50]))
    );
  });

  it('peakInfo returns the largest bucket, or null for an empty series', () => {
    expect(peakInfo(seriesOf([])).point).toBeNull();
    expect(peakInfo(seriesOf([1, 9, 3])).point).toEqual({ t: DAY_MS, v: 9 });
    // All-negative: the least-negative bucket is the peak.
    expect(peakInfo(seriesOf([-5, -2, -9])).point).toEqual({ t: DAY_MS, v: -2 });
  });

  it('trendWord speaks every verdict without inventing "Trending flat"', () => {
    expect(trendWord('up')).toBe('Trending up');
    expect(trendWord('down')).toBe('Trending down');
    expect(trendWord('flat')).toBe('Level');
  });
});

describe('readNumber', () => {
  it('treats a whitespace-only cell as absent, like readString does', () => {
    // Blank cells are absent (`Number('  ')` would read 0).
    expect(readNumber({ total_usage: '   ' }, 'total_usage')).toBeNull();
    expect(readNumber({ total_usage: '' }, 'total_usage')).toBeNull();
    expect(readNumber({ total_usage: ' 1.5 ' }, 'total_usage')).toBe(1.5);
  });
});

describe('summarizeBalance', () => {
  // Unreported side stays absent (null), never an invented zero.
  it('computes the difference when both sides are reported', () => {
    const balance = summarizeBalance({ total_credits: 100, total_usage: 37.5 });
    expect(balance.purchased).toBe(100);
    expect(balance.used).toBe(37.5);
    expect(balance.remaining).toBe(62.5);
    expect(balance.utilisation).toBeCloseTo(0.375, 10);
  });

  it('keeps an unreported side absent rather than inventing a zero', () => {
    const noUsage = summarizeBalance({ total_credits: 100, total_usage: null });
    expect(noUsage.used).toBeNull();
    // A difference needs two figures.
    expect(noUsage.remaining).toBeNull();
    expect(noUsage.utilisation).toBeNull();
    expect(noUsage.isEmpty).toBe(false);
  });

  it('does not compute a remaining balance from one reported side', () => {
    const balance = summarizeBalance({ total_credits: null, total_usage: 12 });
    expect(balance.purchased).toBeNull();
    expect(balance.used).toBe(12);
    expect(balance.remaining).toBeNull();
    expect(balance.utilisation).toBeNull();
  });

  it('reports a genuine zero as a measurement, not as an absence', () => {
    const balance = summarizeBalance({ total_credits: 100, total_usage: 0 });
    expect(balance.used).toBe(0);
    expect(balance.remaining).toBe(100);
    expect(balance.utilisation).toBe(0);
  });

  // Signed usage stays signed; only the derived remainder floors at 0.
  it('reports a negative usage as the signed measurement it is, and floors only the remainder', () => {
    const balance = summarizeBalance({ total_credits: 100, total_usage: -5 });
    expect(balance.used).toBe(-5);
    expect(balance.remaining).toBe(105);
    expect(balance.utilisation).toBe(0);
  });

  it('treats an absent response as empty with every figure unavailable', () => {
    for (const input of [null, undefined]) {
      const balance = summarizeBalance(input);
      expect(balance.isEmpty).toBe(true);
      expect(balance.remaining).toBeNull();
      expect(balance.utilisation).toBeNull();
    }
  });
});

describe('negative buckets: trough, hasNonZero and ranked shares', () => {
  const dayRows = (values: number[]) => {
    const range = buildTimeRange('7d', NOW);
    const rows = values.map((v, i) => ({
      date__day: new Date(range.start.getTime() + i * DAY_MS).toISOString(),
      total_usage: v,
    }));
    return { range, rows };
  };
  it('reports an all-negative window as non-zero activity', () => {
    const { range, rows } = dayRows([-5, -2, -9]);
    const s = buildTimeSeries(rows, { valueColumn: 'total_usage', range });
    expect(s.hasNonZero).toBe(true);
    expect(s.total).toBe(-16);
  });
  it('reports an all-zero window as zero activity', () => {
    const { range, rows } = dayRows([0, 0]);
    const s = buildTimeSeries(rows, { valueColumn: 'total_usage', range });
    expect(s.hasNonZero).toBe(false);
  });
  it('buildRanked shares positives against the positive total only', () => {
    const ranked = buildRanked(
      [
        { model: 'a', total_usage: 100 },
        { model: 'b', total_usage: -5 },
      ],
      { dimension: 'model', valueColumn: 'total_usage' }
    );
    expect(ranked.find((r) => r.key === 'a')?.share).toBe(1);
    expect(ranked.find((r) => r.key === 'b')?.value).toBe(-5);
    expect(ranked.find((r) => r.key === 'b')?.share).toBe(0);
    expect(ranked.find((r) => r.key === 'b')?.hasShare).toBe(false);
  });
  it('buildRanked keeps a positive share when refunds dominate the net', () => {
    const ranked = buildRanked(
      [
        { model: 'a', total_usage: 100 },
        { model: 'b', total_usage: -150 },
      ],
      { dimension: 'model', valueColumn: 'total_usage' }
    );
    expect(ranked.find((r) => r.key === 'a')?.share).toBe(1);
    expect(ranked[0]?.hasShare).toBe(true);
  });
});

describe('trendDirection: odd-length halves compare per-bucket means', () => {
  it('reads constant odd-length series as flat, not up', () => {
    // Per-bucket means: constant odd-length series are flat, not 'up' by bucket count.
    expect(trendDirection(seriesOf(Array.from({ length: 7 }, () => 10)))).toBe('flat');
    expect(trendDirection(seriesOf(Array.from({ length: 13 }, () => 10)))).toBe('flat');
    expect(trendDirection(seriesOf(Array.from({ length: 5 }, () => 10)))).toBe('flat');
  });

  it('reads a per-day decline whose unequal sums happen to be equal as down', () => {
    // 30 vs 30 by sum, but 10/day against 7.5/day by mean: a 25% fall.
    expect(trendDirection(seriesOf([10, 10, 10, 7.5, 7.5, 7.5, 7.5]))).toBe('down');
    expect(trendDirection(seriesOf([10, 10, 10, 9, 9, 9, 9]))).toBe('flat'); // exactly -10%
    expect(trendDirection(seriesOf([10, 10, 10, 8, 8, 8, 8]))).toBe('down');
    expect(trendDirection(seriesOf([5, 5, 5, 10, 10, 10, 10]))).toBe('up');
  });
});

describe('describeShape: a monotonic ramp is Building/Fading, not Mixed/Steady', () => {
  it('never calls a monotonic ramp Mixed or Steady', () => {
    const up = Array.from({ length: 10 }, (_, i) => i + 1);
    expect(describeShape(seriesOf(up))).toBe('Building');
    expect(describeShape(seriesOf([...up].reverse()))).toBe('Fading');
  });

  it('does not call a gentle ramp Steady beside its own trend word', () => {
    expect(describeShape(seriesOf([8, 9, 10, 11, 12]))).toBe('Building');
    expect(describeShape(seriesOf([12, 11, 10, 9, 8]))).toBe('Fading');
  });

  it('keeps prior labels for monotonic series that are spiky or trend-flat', () => {
    // Dominant final bucket stays a spike.
    expect(describeShape(seriesOf([1, 1, 1, 1, 100]))).toBe('One dominant spike');
    expect(describeShape(seriesOf([10, 10, 10, 10, 40]))).toBe('Peaky');
    expect(describeShape(seriesOf([10, 10, 10, 11]))).toBe('Steady');
  });
});

describe('peak ties: a tied displayed peak is not a single busiest day', () => {
  const cents = (v: number): string => `$${v.toFixed(2)}`;

  it('counts raw ties, including the all-equal series', () => {
    expect(peakInfo(seriesOf([3, 3, 1])).tieCount).toBe(2);
    expect(peakInfo(seriesOf([10, 10, 10])).tieCount).toBe(3);
    expect(peakInfo(seriesOf([1, 9, 3])).tieCount).toBe(1);
    expect(peakInfo(seriesOf([3, 3, 1])).isTied).toBe(true);
    expect(peakInfo(seriesOf([1, 9, 3]))).toMatchObject({ tieCount: 1, isTied: false });
    expect(peakInfo(seriesOf([]))).toEqual({ point: null, tieCount: 0, isTied: false });
  });

  it('counts ties by displayed value and returns the first displayed peak', () => {
    // $1.001/$1.004 both display $1.00: raw peak is day 2, displayed peak ties from day 1.
    const series = seriesOf([1.001, 1.004, 0.5]);
    expect(peakInfo(series).point?.t).toBe(DAY_MS);
    expect(peakInfo(series, cents).point?.t).toBe(0);
    expect(peakInfo(series, cents).tieCount).toBe(2);
    expect(peakInfo(series).tieCount).toBe(1);
  });

  it('formats each measured bucket once per peakInfo call (single pass)', () => {
    // One pass: each bucket formatted once, displayed ties counted in the same loop.
    const series = seriesOf([1.001, 1.004, 0.5]);
    let calls = 0;
    const countingCents = (v: number): string => {
      calls += 1;
      return cents(v);
    };
    const info = peakInfo(series, countingCents);
    expect(info.point?.t).toBe(0);
    expect(info).toMatchObject({ tieCount: 2, isTied: true });
    expect(calls).toBe(3);
  });
});

describe('buildRanked limit contract: 0 and negatives mean zero rows', () => {
  const rows = [
    { model: 'a', total_usage: 3, request_count: 3 },
    { model: 'b', total_usage: 2, request_count: 2 },
    { model: 'c', total_usage: 1, request_count: 1 },
  ];
  const rank = (limit?: number, collapseRest?: boolean) =>
    buildRanked(rows, { dimension: 'model', valueColumn: 'total_usage', limit, collapseRest });

  it('limit 0 folds everything into one Other, or nothing when uncollapsed', () => {
    expect(rank(0, true)).toEqual([
      expect.objectContaining({ key: '__other__', label: 'Other · 3 more', value: 6, share: 1 }),
    ]);
    expect(rank(0, false)).toEqual([]);
  });

  it('negative and fractional limits truncate toward a non-negative cap', () => {
    expect(rank(-3, true)).toEqual(rank(0, true));
    expect(rank(-3, false)).toEqual([]);
    expect(rank(2.5, true).map((i) => i.key)).toEqual(['a', 'b', '__other__']);
    expect(rank(2.5, true).at(-1)?.label).toBe('Other · 1 more');
  });

  it('NaN and +Infinity are the decided no-limit rule', () => {
    expect(rank(Number.NaN).map((i) => i.key)).toEqual(['a', 'b', 'c']);
    expect(rank(Number.POSITIVE_INFINITY).map((i) => i.key)).toEqual(['a', 'b', 'c']);
    expect(rank(undefined).map((i) => i.key)).toEqual(['a', 'b', 'c']);
  });

  it('collapseRanked derives the bars of a full ranking without re-aggregating', () => {
    const full = rank(undefined, false);
    expect(collapseRanked(full, 2, true)).toEqual(rank(2, true));
    expect(collapseRanked(full, 0, true)).toEqual(rank(0, true));
    expect(collapseRanked(full, 0, false)).toEqual([]);
    expect(collapseRanked(full, undefined)).toEqual(full);
    expect(collapseRanked(full, 8, true)).toEqual(full);
  });

  it("renames a real '__other__' group when the tail folds, so keys stay unique", () => {
    // A real `__other__` group must not share the folded sentinel's key.
    const ranked = buildRanked(
      [
        { model: '__other__', total_usage: 5 },
        { model: 'a/b', total_usage: 10 },
        { model: 'c/d', total_usage: 1 },
      ],
      { dimension: 'model', valueColumn: 'total_usage', limit: 2 }
    );
    expect(ranked.map((i) => i.key)).toEqual(['a/b', '__other__#name', '__other__']);
    expect(new Set(ranked.map((i) => i.key)).size).toBe(ranked.length);
    expect(ranked[1]).toMatchObject({ label: '__other__', value: 5 });
    expect(ranked[2]).toMatchObject({ label: 'Other · 1 more', value: 1 });

    // Rename loops past a real `__other__#name`.
    const chained = buildRanked(
      [
        { model: '__other__', total_usage: 5 },
        { model: '__other__#name', total_usage: 4 },
        { model: 'a/b', total_usage: 10 },
        { model: 'c/d', total_usage: 1 },
      ],
      { dimension: 'model', valueColumn: 'total_usage', limit: 3 }
    );
    expect(chained.map((i) => i.key)).toEqual([
      'a/b',
      '__other__#name#name',
      '__other__#name',
      '__other__',
    ]);
    expect(new Set(chained.map((i) => i.key)).size).toBe(chained.length);

    const unfolded = buildRanked(
      [
        { model: '__other__', total_usage: 5 },
        { model: 'a/b', total_usage: 10 },
      ],
      { dimension: 'model', valueColumn: 'total_usage' }
    );
    expect(unfolded.map((i) => i.key)).toEqual(['a/b', '__other__']);
  });

  it("exposes no folded token total when a folded row's tokens are half-reported", () => {
    const ranked = buildRanked(
      [
        { model: 'a/b', total_usage: 10, tokens_prompt: 1, tokens_completion: 1 },
        { model: 'c/d', total_usage: 5, tokens_prompt: 100, tokens_completion: 100 },
        { model: 'e/f', total_usage: 1, tokens_prompt: 999 },
      ],
      { dimension: 'model', valueColumn: 'total_usage', limit: 1 }
    );
    const other = ranked.find((i) => i.key === '__other__');
    // One half-reported folded item makes the fold unavailable, never partial.
    expect(other).toMatchObject({ tokens: 0, hasTokens: false });

    const complete = buildRanked(
      [
        { model: 'a/b', total_usage: 10, tokens_prompt: 1, tokens_completion: 1 },
        { model: 'c/d', total_usage: 5, tokens_prompt: 100, tokens_completion: 100 },
        { model: 'e/f', total_usage: 1, tokens_prompt: 20, tokens_completion: 3 },
      ],
      { dimension: 'model', valueColumn: 'total_usage', limit: 1 }
    );
    expect(complete.find((i) => i.key === '__other__')).toMatchObject({
      tokens: 223,
      hasTokens: true,
    });
  });
});

describe('buildRanked masks a raw apiKey label centrally', () => {
  const byKey = (rows: Record<string, unknown>[]) =>
    buildRanked(rows, { dimension: 'api_key_id', valueColumn: 'total_usage' });

  it('keeps only the last four of a 64-hex hash used as its own label', () => {
    const ranked = byKey([{ api_key_id: HASH, total_usage: 3 }]);
    expect(ranked[0]?.label).toBe('Key ••••cdef');
    expect(ranked[0]?.key).toBe(HASH);
  });

  it('emits a plain mask for a numeric or short id used as its own label', () => {
    expect(byKey([{ api_key_id: '482910', total_usage: 1 }])[0]?.label).toBe('Key ••••');
    expect(byKey([{ api_key_id: 'k1', total_usage: 1 }])[0]?.label).toBe('Key ••••');
  });

  it('still masks when invisibles are interleaved in the key or the label', () => {
    const interleavedKey = `${HASH.slice(0, 10)}\u200d${HASH.slice(10, 20)}\ufe0f${HASH.slice(20)}`;
    const fromKey = byKey([{ api_key_id: interleavedKey, total_usage: 1 }]);
    expect(fromKey[0]?.key).toBe(HASH);
    expect(fromKey[0]?.label).toBe('Key ••••cdef');

    const interleavedLabel = `${HASH.slice(0, 10)}\u200d${HASH.slice(10, 20)}\ufe0f${HASH.slice(20)}`;
    const fromLabel = byKey([
      { api_key_id: HASH, api_key_id_label: interleavedLabel, total_usage: 1 },
    ]);
    expect(fromLabel[0]?.label).toBe('Key ••••cdef');
  });

  it('masks a hash label decorated with variation selectors beyond U+FE0F, U+034F or U+2065', () => {
    // Invisibles beyond the usual strip sets must not defeat the mask.
    const decorated = (cp: number) =>
      `${HASH.slice(0, 10)}${String.fromCharCode(cp)}${HASH.slice(10, 32)}${String.fromCharCode(cp)}${HASH.slice(32)}`;
    for (const cp of [0xfe0b, 0xfe00, 0x034f, 0x2065, 0xfff9, 0x17b4, 0x3164]) {
      const ranked = byKey([{ api_key_id: HASH, api_key_id_label: decorated(cp), total_usage: 1 }]);
      expect(ranked[0]?.label).toBe('Key ••••cdef');
      expect(ranked[0]?.label).not.toMatch(/[0-9a-f]{64}/i);
    }
  });

  it('masks a separator-grouped hash label, spaces or hyphens', () => {
    for (const sep of [' ', '-']) {
      const ranked = byKey([
        { api_key_id: HASH, api_key_id_label: groupedHash(sep), total_usage: 1 },
      ]);
      expect(ranked[0]?.label).toBe('Key ••••cdef');
    }
  });

  it('masks a separator-grouped hash label that differs from the key', () => {
    // Grouped hash on a different (numeric) key still masks; equality not required.
    for (const sep of [' ', ' ', ' ', '-', '_']) {
      const ranked = byKey([
        { api_key_id: '482910', api_key_id_label: groupedHash(sep), total_usage: 1 },
      ]);
      expect(ranked[0]?.label).toBe('Key ••••cdef');
      expect(ranked[0]?.label).not.toMatch(/[0-9a-f]{4}[-_ .  ]/i);
    }
    // Same separators in the key itself also mask.
    for (const sep of [' ', ' ', '_']) {
      const ranked = byKey([{ api_key_id: groupedHash(sep), total_usage: 1 }]);
      expect(ranked[0]?.label).toBe('Key ••••cdef');
    }
  });

  it('masks an upper-case hash label against a lower-case key (and vice versa)', () => {
    const fromLabel = byKey([
      { api_key_id: HASH, api_key_id_label: HASH.toUpperCase(), total_usage: 1 },
    ]);
    expect(fromLabel[0]?.label).toBe('Key ••••CDEF');
    const fromKey = byKey([{ api_key_id: HASH.toUpperCase(), total_usage: 1 }]);
    expect(fromKey[0]?.label).toBe('Key ••••CDEF');
    expect(fromKey[0]?.label).not.toMatch(/[0-9a-f]{64}/i);
  });

  it('masks a hash carried by the label column of a numeric-id key', () => {
    // The label is a raw hash on a numeric-id key; equality not required.
    const ranked = byKey([{ api_key_id: '482910', api_key_id_label: HASH, total_usage: 1 }]);
    expect(ranked[0]?.label).toBe('Key ••••cdef');
    expect(ranked[0]?.key).toBe('482910');
  });

  it('repairs a decorated raw-hash label from a sibling row real name', () => {
    const decorated = `${HASH.slice(0, 10)}${String.fromCharCode(0xfe0b)}${HASH.slice(10)}`;
    const ranked = byKey([
      { api_key_id: HASH, api_key_id_label: decorated, total_usage: 1 },
      { api_key_id: HASH, api_key_id_label: 'Production key', total_usage: 2 },
    ]);
    expect(ranked[0]?.label).toBe('Production key');
    expect(ranked[0]?.value).toBe(3);
  });

  it('leaves a server-supplied key name untouched, including a repaired one', () => {
    const named = byKey([{ api_key_id: HASH, api_key_id_label: 'Production key', total_usage: 1 }]);
    expect(named[0]?.label).toBe('Production key');

    // Masking happens after repair, so a sibling's real name still wins.
    const repaired = byKey([
      { api_key_id: HASH, total_usage: 1 },
      { api_key_id: HASH, api_key_id_label: 'Production key', total_usage: 2 },
    ]);
    expect(repaired[0]?.label).toBe('Production key');
    expect(repaired[0]?.value).toBe(3);
  });

  it('does not mask other dimensions whose label equals the key', () => {
    const ranked = buildRanked([{ model: HASH, total_usage: 1 }], {
      dimension: 'model',
      valueColumn: 'total_usage',
    });
    expect(ranked[0]?.label).toBe(HASH);
  });

  it('masks a hash with a word affixed on either side, on any key', () => {
    // Word-affixed hashes mask on any key.
    for (const label of [`${HASH} prod`, `prod ${HASH}`, `key:${HASH}`, `prod key ${HASH}`]) {
      for (const key of [HASH, '482910']) {
        const ranked = byKey([{ api_key_id: key, api_key_id_label: label, total_usage: 1 }]);
        expect(ranked[0]?.label).toBe('Key ••••cdef');
        expect(ranked[0]?.label).not.toMatch(/[0-9a-f]{64}/i);
      }
    }
    // Suffix is the run's last four, never the trailing word.
    const trailing = byKey([
      { api_key_id: '482910', api_key_id_label: `${HASH} prod`, total_usage: 1 },
    ]);
    expect(trailing[0]?.label).toBe('Key ••••cdef');
    expect(trailing[0]?.label).not.toContain('prod');
  });

  it('masks an sk-or-v1-prefixed hash label on a numeric-id key', () => {
    const ranked = byKey([
      { api_key_id: '482910', api_key_id_label: `sk-or-v1-${HASH}`, total_usage: 1 },
    ]);
    expect(ranked[0]?.label).toBe('Key ••••cdef');
  });

  it('masks supplementary-plane and format invisibles interleaved in the hash', () => {
    // Supplementary-plane/format invisibles interleaved in the hash still mask.
    for (const cp of [0xe0101, 0x180b, 0x2800, 0x206a, 0x070f]) {
      const decorated = `${HASH.slice(0, 12)}${String.fromCodePoint(cp)}${HASH.slice(12, 40)}${String.fromCodePoint(cp)}${HASH.slice(40)}`;
      const ranked = byKey([{ api_key_id: '482910', api_key_id_label: decorated, total_usage: 1 }]);
      expect(ranked[0]?.label).toBe('Key ••••cdef');
      expect(ranked[0]?.label).not.toMatch(/[0-9a-f]{64}/i);
    }
  });

  it('masks a slash- or colon-grouped hash label', () => {
    for (const sep of ['/', ':']) {
      const ranked = byKey([
        { api_key_id: '482910', api_key_id_label: groupedHash(sep), total_usage: 1 },
      ]);
      expect(ranked[0]?.label).toBe('Key ••••cdef');
    }
  });

  it('masks a fullwidth hash label (NFKC comparison copy)', () => {
    const fullwidth = HASH.replace(/[0-9a-f]/g, (ch) => {
      const code = ch.charCodeAt(0);
      // 0-9 -> U+FF10.., a-f -> U+FF41..
      return String.fromCodePoint(code <= 57 ? 0xff10 + (code - 48) : 0xff41 + (code - 97));
    });
    const ranked = byKey([{ api_key_id: '482910', api_key_id_label: fullwidth, total_usage: 1 }]);
    expect(ranked[0]?.label).toBe('Key ••••cdef');
    expect(ranked[0]?.label).not.toContain(fullwidth);
  });

  it('masks an over-long 65-hex run, keeping the run last four', () => {
    const ranked = byKey([{ api_key_id: '482910', api_key_id_label: `${HASH}a`, total_usage: 1 }]);
    // The run is 65 hex ("...cdef" + "a"); its last four are "defa".
    expect(ranked[0]?.label).toBe('Key ••••defa');
    expect(ranked[0]?.label).not.toMatch(/[0-9a-f]{16}/i);
  });

  it('does not mask a legitimate name that merely contains a short numeric id', () => {
    // A short id inside a legitimate name stays a name.
    const named = byKey([
      { api_key_id: '482910', api_key_id_label: 'Project 482910 backup', total_usage: 1 },
    ]);
    expect(named[0]?.label).toBe('Project 482910 backup');
  });

  it('repairs a word-affixed decorated hash label from a sibling real name', () => {
    const ranked = byKey([
      { api_key_id: HASH, api_key_id_label: `prod ${HASH}`, total_usage: 1 },
      { api_key_id: HASH, api_key_id_label: 'Production key', total_usage: 2 },
    ]);
    expect(ranked[0]?.label).toBe('Production key');
    expect(ranked[0]?.value).toBe(3);

    const braille = `${HASH.slice(0, 10)}${String.fromCodePoint(0x2800)}${HASH.slice(10)}`;
    const repaired = byKey([
      { api_key_id: '482910', api_key_id_label: braille, total_usage: 1 },
      { api_key_id: '482910', api_key_id_label: 'Production key', total_usage: 2 },
    ]);
    expect(repaired[0]?.label).toBe('Production key');
  });
});

describe('buildTimeSeries: a row exactly one step before the start is outside', () => {
  // 7d at NOW spans Sep 21 00:00Z (inclusive) to Sep 28 00:00Z (exclusive).
  it('excludes the bucket ending exactly at the window start', () => {
    const range = buildTimeRange('7d', NOW);
    const series = buildTimeSeries([{ date__day: '2026-09-20T00:00:00.000Z', total_usage: 100 }], {
      valueColumn: 'total_usage',
      range,
    });
    expect(series.points[0]?.v).toBe(0);
    expect(series.total).toBe(0);
    expect(series.hasValue).toBe(false);
  });

  it('still clamps a row one millisecond inside that step into bin 0', () => {
    const range = buildTimeRange('7d', NOW);
    const series = buildTimeSeries(
      [
        { date__day: '2026-09-20T00:00:00.001Z', total_usage: 3 },
        { date__day: '2026-09-21T00:00:00.000Z', total_usage: 1 },
      ],
      { valueColumn: 'total_usage', range }
    );
    expect(series.points[0]?.v).toBe(4);
  });

  it('keeps an exactly-one-step-before latency row out of the weighted mean', () => {
    const range = buildTimeRange('7d', NOW);
    const series = buildTimeSeries(
      [
        { date__day: '2026-09-20T00:00:00.000Z', avg_latency: 100, request_count: 10 },
        { date__day: '2026-09-21T00:00:00.000Z', avg_latency: 200, request_count: 10 },
      ],
      { valueColumn: 'avg_latency', weightColumn: 'request_count', range }
    );
    expect(series.weightedMean).toBeCloseTo(200, 5);
    expect(series.points[0]?.v).toBe(200);
  });
});

describe('rate series: quiet buckets are absent, not 0 ms', () => {
  const range = buildTimeRange('7d', NOW); // Sep 21..27
  const latencyRows = [
    { date__day: '2026-09-22T00:00:00.000Z', avg_latency: 200, request_count: 10 },
    { date__day: '2026-09-24T00:00:00.000Z', avg_latency: 100, request_count: 10 },
  ];

  it('retains every timestamp, nulls the unmeasured buckets, flags reported ones', () => {
    const series = buildTimeSeries(latencyRows, {
      valueColumn: 'avg_latency',
      weightColumn: 'request_count',
      range,
    });
    expect(series.isRate).toBe(true);
    expect(series.points).toHaveLength(7);
    expect(series.points.map((p) => p.t)).toEqual(
      Array.from({ length: 7 }, (_, i) => range.start.getTime() + i * DAY_MS)
    );
    expect(series.points[0]).toMatchObject({ v: null, reported: false });
    expect(series.points[1]).toMatchObject({ v: 200, reported: true });
    expect(series.points[3]).toMatchObject({ v: 100, reported: true });
    expect(plottableValues(series)).toEqual([null, 200, null, 100, null, null, null]);
    expect(series.weightedMean).toBeCloseTo(150, 5);
    expect(peakInfo(series).point?.v).toBe(200);
  });

  it('isRate alone (no weight column) also nulls quiet buckets', () => {
    const series = buildTimeSeries(latencyRows, {
      valueColumn: 'avg_latency',
      range,
      isRate: true,
    });
    expect(plottableValues(series)).toEqual([null, 200, null, 100, null, null, null]);
  });

  it('keeps a reported zero as a measured 0, distinct from absent', () => {
    const series = buildTimeSeries(
      [{ date__day: '2026-09-21T00:00:00.000Z', avg_latency: 0, request_count: 10 }],
      { valueColumn: 'avg_latency', weightColumn: 'request_count', range }
    );
    expect(series.points[0]).toMatchObject({ v: 0, reported: true });
    expect(plottableValues(series)[0]).toBe(0);
  });

  it('judges shape and trend over reported buckets only', () => {
    const oneActive = buildTimeSeries(
      [{ date__day: '2026-09-24T00:00:00.000Z', avg_latency: 500, request_count: 10 }],
      { valueColumn: 'avg_latency', weightColumn: 'request_count', range }
    );
    expect(describeShape(oneActive)).toBe('Single point');
    expect(trendDirection(oneActive)).toBe('flat');

    const declining = buildTimeSeries(
      [
        { date__day: '2026-09-21T00:00:00.000Z', avg_latency: 200, request_count: 10 },
        { date__day: '2026-09-27T00:00:00.000Z', avg_latency: 100, request_count: 10 },
      ],
      { valueColumn: 'avg_latency', weightColumn: 'request_count', range }
    );
    expect(trendDirection(declining)).toBe('down');
    expect(describeShape(declining)).not.toBe('Intermittent');
  });

  it('leaves additive series zero-filled exactly as before', () => {
    const series = buildTimeSeries(latencyRows, { valueColumn: 'avg_latency', range });
    expect(series.isRate).toBe(false);
    expect(series.points.every((p) => p.v !== null)).toBe(true);
    expect(series.points[0]?.v).toBe(0);
    expect(plottableValues(series)[0]).toBe(0);
  });
});

describe('maskApiKeyLabel helpers', () => {
  it('flags a hash run anywhere in the label and masks to the run suffix', () => {
    expect(maskApiKeyLabel('482910', `${HASH} prod`)).toBe('Key ••••cdef');
    expect(maskApiKeyLabel(HASH, HASH.toUpperCase())).toBe('Key ••••CDEF');
  });

  it('flags whole-label equality with the key and masks plainly', () => {
    expect(maskApiKeyLabel('482910', '482910')).toBe('Key ••••');
  });

  it('leaves a legitimate name merely containing a short id untouched', () => {
    expect(maskApiKeyLabel('482910', 'Project 482910 backup')).toBe('Project 482910 backup');
    expect(maskApiKeyLabel('k1', 'My Key')).toBe('My Key');
  });
});

describe('buildTimeSeries: non-object rows', () => {
  it('does not throw on a direct [null, validRow] call and keeps the valid row', () => {
    const range = buildTimeRange('7d', NOW);
    const rows = [
      null,
      'junk',
      42,
      { date__day: '2026-09-21T00:00:00.000Z', total_usage: 5 },
    ] as unknown as Parameters<typeof buildTimeSeries>[0];
    const series = buildTimeSeries(rows, { valueColumn: 'total_usage', range });
    expect(series.hasValue).toBe(true);
    expect(series.total).toBe(5);
    expect(series.points[0]?.v).toBe(5);
  });
});

describe('buildRanked: reportable totalTokens', () => {
  it('uses a server-reported total when the halves are incomplete, keeping hasTokens false', () => {
    const ranked = buildRanked(
      [{ model: 'a/b', total_usage: 10, tokens_prompt: 100, tokens_total: 1000 }],
      { dimension: 'model', valueColumn: 'total_usage' }
    );
    expect(ranked[0]).toMatchObject({ tokens: 1000, hasTokens: false, totalTokens: 1000 });
  });

  it('reads the total_tokens alias, with a reported tokens_total of 0 winning', () => {
    const alias = buildRanked(
      [{ model: 'a/b', total_usage: 10, tokens_completion: 7, total_tokens: 70 }],
      { dimension: 'model', valueColumn: 'total_usage' }
    );
    expect(alias[0]).toMatchObject({ tokens: 70, hasTokens: false, totalTokens: 70 });

    const zero = buildRanked(
      [{ model: 'a/b', total_usage: 10, tokens_prompt: 5, tokens_total: 0, total_tokens: 70 }],
      { dimension: 'model', valueColumn: 'total_usage' }
    );
    expect(zero[0]).toMatchObject({ tokens: 0, hasTokens: false, totalTokens: 0 });
  });

  it('prefers the both-halves sum when both halves are reported, and totals split rows', () => {
    const both = buildRanked(
      [
        {
          model: 'a/b',
          total_usage: 10,
          tokens_prompt: 100,
          tokens_completion: 50,
          tokens_total: 9999,
        },
      ],
      { dimension: 'model', valueColumn: 'total_usage' }
    );
    expect(both[0]).toMatchObject({ tokens: 150, hasTokens: true, totalTokens: 150 });

    const split = buildRanked(
      [
        { model: 'a/b', total_usage: 10, tokens_total: 300 },
        { model: 'a/b', total_usage: 10, tokens_total: 200 },
      ],
      { dimension: 'model', valueColumn: 'total_usage' }
    );
    expect(split[0]).toMatchObject({ tokens: 500, hasTokens: false, totalTokens: 500 });
  });

  it('exposes totalTokens: null (not 0) when neither halves nor a total were reported', () => {
    const ranked = buildRanked([{ model: 'a/b', total_usage: 10, tokens_prompt: 100 }], {
      dimension: 'model',
      valueColumn: 'total_usage',
    });
    expect(ranked[0]).toMatchObject({ tokens: 0, hasTokens: false, totalTokens: null });
  });

  it('ranks a server-total item by that total in the tokens tie-break', () => {
    const ranked = buildRanked(
      [
        { model: 'half', total_usage: 0, request_count: 1, tokens_prompt: 100_000 },
        { model: 'totalled', total_usage: 0, request_count: 1, tokens_total: 50 },
      ],
      { dimension: 'model', valueColumn: 'total_usage', tieBreak: 'tokens' }
    );
    expect(ranked.map((i) => i.key)).toEqual(['totalled', 'half']);
  });

  it('saturates per-item accumulations at Number.MAX_VALUE instead of Infinity', () => {
    const ranked = buildRanked(
      [
        { model: 'big', total_usage: 1e308, request_count: 1e308, tokens_total: 1e308 },
        { model: 'big', total_usage: 1e308, request_count: 1e308, tokens_total: 1e308 },
      ],
      { dimension: 'model', valueColumn: 'total_usage' }
    );
    expect(ranked[0]?.value).toBe(Number.MAX_VALUE);
    expect(ranked[0]?.requestCount).toBe(Number.MAX_VALUE);
    expect(ranked[0]).toMatchObject({ tokens: Number.MAX_VALUE, totalTokens: Number.MAX_VALUE });
  });
});

describe('collapseRanked: folded totalTokens', () => {
  it('sums reportable totals across the tail, including total-only items', () => {
    const ranked = buildRanked(
      [
        { model: 'a/b', total_usage: 10, tokens_prompt: 1, tokens_completion: 1 },
        { model: 'c/d', total_usage: 5, tokens_prompt: 100, tokens_completion: 100 },
        { model: 'e/f', total_usage: 1, tokens_total: 23 },
      ],
      { dimension: 'model', valueColumn: 'total_usage', limit: 1 }
    );
    const other = ranked.find((i) => i.key === '__other__');
    // Tail total is reportable (200 + 23) even though the both-halves fold is not.
    expect(other?.totalTokens).toBe(223);
    expect(other).toMatchObject({ tokens: 0, hasTokens: false });
  });

  it('folds to null when any tail item has no reportable total', () => {
    const ranked = buildRanked(
      [
        { model: 'a/b', total_usage: 10, tokens_prompt: 1, tokens_completion: 1 },
        { model: 'c/d', total_usage: 5, tokens_prompt: 100, tokens_completion: 100 },
        { model: 'e/f', total_usage: 1, tokens_prompt: 999 },
      ],
      { dimension: 'model', valueColumn: 'total_usage', limit: 1 }
    );
    expect(ranked.find((i) => i.key === '__other__')?.totalTokens).toBeNull();
  });

  it('falls back to tokens for legacy items without totalTokens, gated on hasTokens', () => {
    const legacy = (over: { tokens?: number; hasTokens?: boolean } = {}) => ({
      key: 'k',
      label: 'K',
      value: 1,
      share: 0,
      hasShare: true,
      requestCount: 1,
      tokens: 10,
      ...over,
    });
    const ok = collapseRanked(
      [
        { ...legacy({ tokens: 5 }), key: 'head', value: 10 },
        { ...legacy({}), key: 't1' },
        { ...legacy({ hasTokens: true, tokens: 7 }), key: 't2' },
      ],
      1,
      true
    );
    expect(ok.find((i) => i.key === '__other__')?.totalTokens).toBe(17);

    const flagged = collapseRanked(
      [
        { ...legacy({ tokens: 5 }), key: 'head', value: 10 },
        { ...legacy({ hasTokens: false }), key: 't1' },
      ],
      1,
      true
    );
    expect(flagged.find((i) => i.key === '__other__')?.totalTokens).toBeNull();
  });

  it('saturates the folded value/requests/token sums', () => {
    // Limit 0 folds everything; each sum saturates instead of overflowing.
    const ranked = buildRanked(
      [
        { model: 'c/d', total_usage: 1e308, request_count: 1e308, tokens_total: 1e308 },
        { model: 'c/d', total_usage: 1e308, request_count: 1e308, tokens_total: 1e308 },
        { model: 'e/f', total_usage: 1e308, request_count: 1e308, tokens_total: 1e308 },
        { model: 'e/f', total_usage: 1e308, request_count: 1e308, tokens_total: 1e308 },
      ],
      { dimension: 'model', valueColumn: 'total_usage', limit: 0 }
    );
    const other = ranked.find((i) => i.key === '__other__');
    expect(other?.value).toBe(Number.MAX_VALUE);
    expect(other?.requestCount).toBe(Number.MAX_VALUE);
    expect(other?.totalTokens).toBe(Number.MAX_VALUE);
  });
});

describe('mask: punctuation grouping and combining marks cannot bypass it', () => {
  // Keep-only-alphanumeric copies rejoin grouped hashes whatever the separator.
  it.each([',', ';', '|', '•', '·', '*', '#', '+', "'", '~', ' – ', '***', '[', ']'])(
    'masks a hash grouped with %j on a numeric-id key',
    (sep) => {
      const label = groupedHash(sep);
      expect(maskApiKeyLabel('482910', label)).toBe('Key ••••cdef');
      // The credential profile-label path passes the real key: a grouped
      // hash must mask there too, to the genuine suffix.
      expect(maskApiKeyLabel(HASH, label)).toBe('Key ••••cdef');
    }
  );

  it('masks a hash grouped every 4 chars with commas', () => {
    expect(maskApiKeyLabel('482910', groupedHash(',', 4))).toBe('Key ••••cdef');
  });

  it('masks a hash interleaved with combining marks after every character', () => {
    // Combining mark after every hex char: decompose-first keeps base letters.
    const interleaved = HASH.split('')
      .map((ch) => ch + '\u0301')
      .join('');
    expect(maskApiKeyLabel('482910', interleaved)).toBe('Key ••••cdef');
    expect(maskApiKeyLabel(HASH, interleaved)).toBe('Key ••••cdef');
  });

  it('masks a hash interleaved with non-hex letters via the hex-only copy', () => {
    // Non-hex letters between chars: the hex-only copy rejoins the hash.
    const interleaved = HASH.split('').join('x');
    expect(maskApiKeyLabel('482910', interleaved)).toBe('Key ••••cdef');
    expect(maskApiKeyLabel(HASH, interleaved)).toBe('Key ••••cdef');
  });

  it('masks the comma-grouped hash in buildRanked on a numeric-id key', () => {
    const ranked = buildRanked(
      [{ api_key_id: '482910', api_key_id_label: groupedHash(',,'), total_usage: 1 }],
      { dimension: 'api_key_id', valueColumn: 'total_usage' }
    );
    expect(ranked[0]?.label).toBe('Key ••••cdef');
  });

  it('still passes legitimate names through, punctuation and short ids included', () => {
    // Short numeric id inside a punctuated name is not a raw id.
    expect(maskApiKeyLabel('482910', 'Release 482910, prod; backup')).toBe(
      'Release 482910, prod; backup'
    );
    expect(maskApiKeyLabel(HASH, 'My key, prod (main) #2')).toBe('My key, prod (main) #2');
  });

  it('masks hashes grouped with non-Latin and emoji separators, upper-cased or word-affixed', () => {
    // CJK/emoji separators drop out of the copy either way.
    expect(maskApiKeyLabel('482910', groupedHash('漢'))).toBe('Key ••••cdef');
    expect(maskApiKeyLabel('482910', groupedHash('🔑'))).toBe('Key ••••cdef');
    expect(maskApiKeyLabel('482910', groupedHash(')(', 4))).toBe('Key ••••cdef');
    // Upper-case grouped hash: the run match is case-insensitive and the
    // suffix keeps the label copy's own casing.
    const upper = HASH.toUpperCase().match(/.{8}/g)!.join(',');
    expect(maskApiKeyLabel('482910', upper)).toBe('Key ••••CDEF');
    // A word affixed to a grouped hash never hijacks the suffix.
    expect(maskApiKeyLabel('482910', `key: ${groupedHash(';')} prod`)).toBe('Key ••••cdef');
  });
});

describe('overflow: paired 1e308 magnitudes stay finite and proportional', () => {
  const range = buildTimeRange('7d', NOW); // Sep 21..27
  const day = (n: number) => `2026-09-${20 + n}T00:00:00.000Z`;
  const dayRows = (values: number[]) =>
    values.map((total_usage, i) => ({ date__day: day(i + 1), total_usage }));

  it('saturates additive totals instead of overflowing to Infinity', () => {
    const series = buildTimeSeries(dayRows([1e308, 1e308]), {
      valueColumn: 'total_usage',
      range,
    });
    expect(series.points[0]?.v).toBe(1e308);
    expect(series.total).toBe(Number.MAX_VALUE);
    expect(series.windowTotal).toBe(Number.MAX_VALUE);
    expect(series.points.every((p) => p.v === null || Number.isFinite(p.v))).toBe(true);
  });

  it('saturates a same-bucket pair instead of plotting Infinity', () => {
    const series = buildTimeSeries(
      [
        { date__day: day(1), total_usage: 1e308 },
        { date__day: day(1), total_usage: 1e308 },
      ],
      { valueColumn: 'total_usage', range }
    );
    expect(series.points[0]?.v).toBe(Number.MAX_VALUE);
    expect(series.total).toBe(Number.MAX_VALUE);
  });

  it('keeps rate points and the weighted mean finite at 1e308 magnitudes', () => {
    const series = buildTimeSeries(
      [
        { date__day: day(1), avg_latency: 1e308, request_count: 1e308 },
        { date__day: day(2), avg_latency: 5e307, request_count: 1e308 },
      ],
      { valueColumn: 'avg_latency', weightColumn: 'request_count', range }
    );
    // Scaled accumulators keep the weighted mean finite (7.5e307).
    expect(series.points[0]?.v).toBe(1e308);
    expect(Number.isFinite(series.weightedMean)).toBe(true);
    expect(Math.abs((series.weightedMean as number) / 7.5e307 - 1)).toBeLessThan(1e-12);
  });

  it('keeps a same-bucket weighted rate pair at 1e308 x 1e308 finite', () => {
    const series = buildTimeSeries(
      [
        { date__day: day(1), avg_latency: 1e308, request_count: 1e308 },
        { date__day: day(1), avg_latency: 1e308, request_count: 1e308 },
      ],
      { valueColumn: 'avg_latency', weightColumn: 'request_count', range }
    );
    expect(series.points[0]?.v).toBe(1e308);
    expect(series.weightedMean).toBe(1e308);
  });

  it('saturates paired negative buckets to a finite floor instead of -Infinity', () => {
    const series = buildTimeSeries(dayRows([-1e308, -1e308]), {
      valueColumn: 'total_usage',
      range,
    });
    expect(series.total).toBe(-Number.MAX_VALUE);
    expect(series.windowTotal).toBe(-Number.MAX_VALUE);
  });

  it('keeps the no-weight plain-mean rate fallback finite', () => {
    const series = buildTimeSeries(
      [
        { date__day: day(1), avg_latency: 1e308 },
        { date__day: day(1), avg_latency: 1e308 },
      ],
      { valueColumn: 'avg_latency', range, isRate: true }
    );
    expect(series.points[0]?.v).toBe(1e308);
  });

  it('gives two 1e308 ranked items 0.5 shares instead of a confident 0%', () => {
    const ranked = buildRanked(
      [
        { model: 'a/b', total_usage: 1e308 },
        { model: 'c/d', total_usage: 1e308 },
      ],
      { dimension: 'model', valueColumn: 'total_usage' }
    );
    expect(ranked).toHaveLength(2);
    for (const item of ranked) {
      expect(item.hasShare).toBe(true);
      expect(item.share).toBe(0.5);
    }
    const folded = buildRanked(
      [
        { model: 'a/b', total_usage: 1e308 },
        { model: 'c/d', total_usage: 1e308 },
      ],
      { dimension: 'model', valueColumn: 'total_usage', limit: 1 }
    );
    expect(folded.find((i) => i.key === '__other__')?.share).toBe(0.5);
    // Folding everything: the Other row owns the whole (scaled) total.
    expect(collapseRanked(ranked, 0)[0]?.share).toBe(1);
  });

  it('trends and shapes a falling huge series instead of flat/Mixed', () => {
    const series = buildTimeSeries(dayRows([1e308, 1e308, 1e308, 1e308, 5e307, 5e307, 5e307]), {
      valueColumn: 'total_usage',
      range,
    });
    expect(trendDirection(series)).toBe('down');
    expect(describeShape(series)).toBe('Fading');
  });

  it('shapes an even huge series Steady through the CV gate', () => {
    const series = buildTimeSeries(dayRows([1e308, 9e307, 1e308, 9e307, 1e308, 9e307, 1e308]), {
      valueColumn: 'total_usage',
      range,
    });
    // Scaled CV gate still fires at this magnitude.
    expect(describeShape(series)).toBe('Steady');
  });

  it('boundedDelta of opposite-sign extremes is the true ratio, not Infinity', () => {
    // Overflow path: scaled ratio is exactly -2 (raw subtraction overflows).
    expect(boundedDelta(-1e308, 1e308)).toEqual({ kind: 'percent', value: -2 });
    // Non-positive previous is the guard's job, unchanged.
    expect(boundedDelta(1e308, -1e308)).toEqual({ kind: 'none' });
  });
});
