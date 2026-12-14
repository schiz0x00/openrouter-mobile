/**
 * Time-series construction.
 *
 * The failures here were all invisible on a hand-aligned fixture and only
 * appeared on a real one: a range whose start is not already on the bucket
 * grid made every server bucket miss the lookup, so 24H and 90D rendered a flat
 * zero line and "$0.00" on an account with a full day of traffic. The tests
 * below deliberately use an *off-boundary* clock, which is what exposed it.
 */

import { buildTimeRange, fillTimeBuckets, RANGE_OPTIONS, type RangeKey } from '../../format/dates';
import {
  boundedDelta,
  buildRanked,
  buildTimeSeries,
  collapseRanked,
  describeShape,
  isRawApiKeyLabel,
  maskApiKeyLabel,
  peakInfo,
  peakPoint,
  peakTieCount,
  percentChange,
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

/**
 * One unit per bucket across a range, the way the server would return it if
 * every bucket had a single unit of the metric in it.
 */
function hourlyRows(range: ReturnType<typeof buildTimeRange>): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  for (let t = range.start.getTime(); t < range.end.getTime(); t += HOUR_MS) {
    rows.push({ date__hour: new Date(t).toISOString(), total_usage: 1 });
  }
  return rows;
}

function weeklyRows(range: ReturnType<typeof buildTimeRange>): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  for (let t = range.start.getTime(); t < range.end.getTime(); t += WEEK_MS) {
    rows.push({ date__week: new Date(t).toISOString(), total_usage: 1 });
  }
  return rows;
}

describe('buildTimeRange: the window is grid-aligned', () => {
  it.each(RANGE_OPTIONS.map((o) => o.key))(
    'produces a start already on the %s bucket grid',
    (key: RangeKey) => {
      const range = buildTimeRange(key, NOW);
      const step =
        range.granularity === 'hour' ? HOUR_MS : range.granularity === 'day' ? DAY_MS : WEEK_MS;
      // A start off the grid is the whole defect: the emit loop and the row
      // lookup then walk two different sequences and nothing ever matches.
      expect(range.start.getTime() % step).toBe(0);
      expect(range.end.getTime()).toBeLessThanOrEqual(NOW.getTime());
    }
  );

  it('excludes the in-progress UTC day from the day ranges', () => {
    // 7d yields exactly seven complete days, not eight with a half-finished
    // one at the right that reads as a spend cliff.
    const range = buildTimeRange('7d', NOW);
    expect(range.end.getTime()).toBe(new Date('2026-09-28T00:00:00.000Z').getTime());
    const buckets = (range.end.getTime() - range.start.getTime()) / DAY_MS;
    expect(buckets).toBe(7);
  });

  it('ends 90d at now, not at the start of the current week', () => {
    // Flooring the end to the week boundary silently dropped up to six days of
    // real spend off the right-hand edge: the emit loop only produces whole
    // buckets inside the window, so a mid-week reading asked for 90 days and
    // plotted 84, with nothing saying the newest week was missing. The
    // trailing *partial* week is trimmed by `buildTimeSeries` on the basis of
    // time, which is the one place a partial bucket belongs.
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
    // The guard used to be value-based (`last.v === 0`), which kept exactly
    // the bucket it existed to suppress whenever that bucket carried spend —
    // which is the interesting case.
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
    // Deliberately unaligned. The old epoch-anchored snap keyed every row on
    // a boundary the emit loop never visited, so the whole series read zero.
    // Anchoring the lookup to `start` instead means the 15:00 row lands in the
    // 14:37 bucket that covers it, and the next bucket is empty.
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
    // `/analytics/query` omits a metric it has no data for. Every point reads
    // 0, and without a presence flag the UI renders a confident "0 ms" for an
    // account that simply does not report latency.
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
    // Sep 20 is the day bucket containing the Sep 21 start instant's window
    // edge: within one step before the start, so it still lands in bin one.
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
    // Day 1: one request at 5,000 ms. Day 2: 1,000 requests at 100 ms.
    // The unweighted mean-of-means reads ~2,550 ms; the account's actual
    // average latency is ~135 ms. A 19x overstatement on a headline number.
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
    // The unweighted mean is retained, and is genuinely a different quantity.
    expect(series.mean).not.toBeCloseTo(series.weightedMean ?? 0, 1);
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
    // The plotted point is that same per-bucket weighted average — not the
    // 1100 ms sum of the two row averages `fillTimeBuckets` produces.
    expect(series.points.map((p) => p.v).filter((v) => v !== null)).toEqual([190]);
    expect(series.peak).toBe(190);
  });

  it('plots the weighted average, not the sum, for a multi-row rate bucket', () => {
    // (100 ms x 10) + (300 ms x 30) in one bucket: the point, peak and
    // weighted headline must all say 250 ms — the sum (400) agreed with none.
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
    // 24h at NOW trims the in-progress 14:00 hour. Only that bucket reported:
    // the weighted mean is null (its weight is excluded with the bucket),
    // while trimmedWeight still reports the counts — reported rows only,
    // negative weights skipped, a reported zero latency counting its weight.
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
    // The trimmed value is the bucket's weighted average ((200x7 + 0x3) / 10),
    // from the same accumulator — not the 200 sum of its reported rows, and
    // the negative-weight and unreported rows contribute neither.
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
    // An account with no requests has no average latency. Zero is a
    // measurement; this is the absence of one.
    expect(series.weightedMean).toBeNull();
  });

  it('ignores negative weights for the weighted mean instead of cancelling into zero', () => {
    // (100 ms × 10) and (200 ms × −5): admitting the negative weight gives a
    // confident 0 ms headline. The mean is over positive weights only — the
    // true 100 ms — and the plotted points follow the same rule: the
    // negative-only bucket has no eligible value to plot (`null`, excluded
    // from the total/peak) instead of adding its raw 200 into the chart
    // while the headline ignores it.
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

    // Same-bucket variant: the negative-weight row must not dilute its bucket
    // (nor add its raw 999 into the plotted point).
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
    // A zero weight is not negative: with no positive weight anywhere the
    // point falls back to the mean of the bucket's reported values.
    expect(zeroOnly.points.map((p) => p.v).filter((v) => v !== null)).toEqual([200]);
  });
});

describe('boundedDelta', () => {
  it('refuses the raw 41937%-style figure off a tiny base', () => {
    // Requests 366 -> 34,288 is +9,268%: a true ratio (`percentChange` still
    // reports it — it stays pure) that no screen may print as a percent.
    expect(percentChange(34288, 366)).toBeCloseTo(92.68, 2);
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
    // 500 -> 700 is a respectable +40% arithmetically, but under a caller-set
    // floor of 1,000 requests the honest label is the absolute previous.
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
  // The all-$0.00 wall: every value ties at zero, so the tie-break metric IS
  // the ranking, and there is no share to print.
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
      // The compat shim stays a number, but screens must not render it.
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
    // Prompt-only (the query asked only for `tokens_prompt`): the summed
    // prompt figure is half a measurement, so the item exposes no total —
    // `tokens: 0` with `hasTokens: false`, the `hasShare` convention — and a
    // completion-only item is treated the same way.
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

    // Both halves reported *for the item* (split across sibling rows, as
    // `summarizeRows`' `hasTokens` counts them) does make a total.
    const splitHalves = buildRanked(
      [
        { model: 'a/b', total_usage: 10, tokens_prompt: 100 },
        { model: 'a/b', total_usage: 10, tokens_completion: 50 },
      ],
      { dimension: 'model', valueColumn: 'total_usage' }
    );
    expect(splitHalves[0]).toMatchObject({ tokens: 150, hasTokens: true });

    // And the tokens tie-break cannot rank a prompt-only giant above a
    // completely-reported item on the strength of its half measurement.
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
    // The first row has no dimension or label column, so it lands on the
    // 'unknown' key carrying this dimension's per-dimension 'not reported'
    // sentinel label ('Model not reported' here, from `rows.ts` — not a
    // literal 'Unknown'). A sibling row for that same key that names the
    // entity must repair the label, not inherit the fallback.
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
    // An account whose meta advertises only 'requests' (no 'request_count'):
    // the tie-break and the per-row counts must still work, not degenerate
    // to alphabetical over a wall of zeros.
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
    // A reported request_count of 0 is a measurement and wins over the alias.
    const zero = buildRanked([{ model: 'm', total_usage: 1, request_count: 0, requests: 500 }], {
      dimension: 'model',
      valueColumn: 'total_usage',
    });
    expect(zero[0]?.requestCount).toBe(0);
  });

  it('takes a reported zero token column over its alias, not the alias value', () => {
    // The `||` fallthrough: tokens_prompt 0 fell through to a stale
    // prompt_tokens of 500. A reported zero is a measurement — and with the
    // completion half also reported (0), the item's total is a measured 0
    // (`hasTokens: true`), not the alias's 500 and not "unavailable".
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
  const seriesOf = (values: number[]): Series => ({
    points: values.map((v, i) => ({ t: i * DAY_MS, v })),
    total: values.reduce((s, v) => s + v, 0),
    windowTotal: values.reduce((s, v) => s + v, 0),
    trimmedBucketValue: 0,
    trimmedWeight: 0,
    trimmedPartialBucket: false,
    peak: Math.max(0, ...values),
    trough: values.length ? Math.min(...values) : 0,
    hasNonZero: values.some((v) => v !== 0),
    mean: values.length ? values.reduce((s, v) => s + v, 0) / values.length : 0,
    weightedMean: null,
    hasValue: true,
    peakShare: 0,
    granularity: 'day',
  });

  it('reports a rise from a negative first half into positive territory as up', () => {
    // Signed division gave (20 - (-20)) / -20 = -2 — "down" for a rise.
    expect(trendDirection(seriesOf([-10, -10, 10, 10]))).toBe('up');
    // Recovering toward zero from deep in credit territory is also up.
    expect(trendDirection(seriesOf([-30, -30, -10, -10]))).toBe('up');
  });

  it('reports a deepening negative second half as down', () => {
    // Signed division gave (-60 - (-20)) / -20 = +2 — "up" for a deepening.
    expect(trendDirection(seriesOf([-10, -10, -30, -30]))).toBe('down');
  });

  it('keeps the ordinary positive-base verdicts unchanged', () => {
    expect(trendDirection(seriesOf([10, 10, 30, 30]))).toBe('up');
    expect(trendDirection(seriesOf([30, 30, 10, 10]))).toBe('down');
    expect(trendDirection(seriesOf([10, 10, 10, 10]))).toBe('flat');
  });

  it('reads the sign of the second half when the first half is zero', () => {
    // The zero-first short-circuit used to return 'up' unconditionally, so a
    // window starting flat and going into negative (refund) buckets was
    // announced as trending up.
    expect(trendDirection(seriesOf([0, 0, -5, -5]))).toBe('down');
    expect(trendDirection(seriesOf([0, 0, 5, 5]))).toBe('up');
    expect(trendDirection(seriesOf([0, 0, 0, 0, 0, 0, -50]))).toBe('down');
    expect(trendDirection(seriesOf([0, 0, 0, 0]))).toBe('flat');
  });
});

describe('describeShape and peakPoint', () => {
  const shapeOf = (values: number[]): Series => {
    const total = values.reduce((s, v) => s + v, 0);
    const peak = values.reduce((max, v) => (v > max ? v : max), 0);
    return {
      points: values.map((v, i) => ({ t: i * DAY_MS, v })),
      total,
      windowTotal: total,
      trimmedBucketValue: 0,
      trimmedWeight: 0,
      trimmedPartialBucket: false,
      peak,
      trough: values.length ? values.reduce((min, v) => (v < min ? v : min), values[0] ?? 0) : 0,
      hasNonZero: values.some((v) => v !== 0),
      mean: values.length ? total / values.length : 0,
      weightedMean: null,
      hasValue: true,
      peakShare: total > 0 ? peak / total : 0,
      granularity: 'day',
    };
  };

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
    expect(describeShape(shapeOf(values as number[]))).toBe(expected);
  });

  it('never calls violently swinging series Steady', () => {
    const alternating = Array.from({ length: 90 }, (_, i) => (i % 2 === 0 ? 1 : 1000));
    expect(describeShape(shapeOf(alternating))).not.toBe('Steady');
    // All-negative, judged on magnitudes like its positive mirror image.
    expect(describeShape(shapeOf([-100, -1, -50, -50]))).not.toBe('Steady');
    expect(describeShape(shapeOf([-100, -1, -50, -50]))).toBe(
      describeShape(shapeOf([100, 1, 50, 50]))
    );
  });

  it('peakPoint returns the largest bucket, or null for an empty series', () => {
    expect(peakPoint(shapeOf([]))).toBeNull();
    expect(peakPoint(shapeOf([1, 9, 3]))).toEqual({ t: DAY_MS, v: 9 });
    // All-negative: the least-negative bucket is the peak.
    expect(peakPoint(shapeOf([-5, -2, -9]))).toEqual({ t: DAY_MS, v: -2 });
  });

  it('trendWord speaks every verdict without inventing "Trending flat"', () => {
    expect(trendWord('up')).toBe('Trending up');
    expect(trendWord('down')).toBe('Trending down');
    expect(trendWord('flat')).toBe('Level');
  });
});

describe('readNumber', () => {
  it('treats a whitespace-only cell as absent, like readString does', () => {
    // `Number('  ')` is 0, so a blank cell used to become a real measurement
    // while readString correctly called the same cell empty.
    expect(readNumber({ total_usage: '   ' }, 'total_usage')).toBeNull();
    expect(readNumber({ total_usage: '' }, 'total_usage')).toBeNull();
    expect(readNumber({ total_usage: ' 1.5 ' }, 'total_usage')).toBe(1.5);
  });
});

describe('summarizeBalance', () => {
  /**
   * The hero figure on the Overview tab. It used to coerce both sides with
   * `?? 0`, so an account whose `/credits` response simply omitted
   * `total_usage` rendered "$0.00 of $100.00 used" and a full remaining-balance
   * meter — a confident zero for a quantity nobody reported, on the one number
   * the app leads with.
   */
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
    // A difference needs two figures. Reporting $100 remaining would be a
    // claim that nothing was ever spent.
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

  /**
   * `total_usage` is signed on the wire and a credit adjustment drives it below
   * zero. The old expectation here — clamp it to 0 and report `$100.00`
   * remaining — asserted a floor on the *input*, which is the "never invent a
   * number" failure in the expensive direction: an account that had been
   * credited back was shown as having spent nothing. The floor belongs on the
   * derived remainder (a negative balance is not a state `/credits` reports),
   * not on the measurement.
   */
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
  it('reports an all-negative window as non-zero activity with a true trough', () => {
    const { range, rows } = dayRows([-5, -2, -9]);
    const s = buildTimeSeries(rows, { valueColumn: 'total_usage', range });
    expect(s.hasNonZero).toBe(true);
    expect(s.trough).toBe(-9);
    expect(s.total).toBe(-16);
  });
  it('reports an all-zero window as zero activity', () => {
    const { range, rows } = dayRows([0, 0]);
    const s = buildTimeSeries(rows, { valueColumn: 'total_usage', range });
    expect(s.hasNonZero).toBe(false);
    expect(s.trough).toBe(0);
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
  const seriesOf = (values: number[]): Series => ({
    points: values.map((v, i) => ({ t: i * DAY_MS, v })),
    total: values.reduce((s, v) => s + v, 0),
    windowTotal: values.reduce((s, v) => s + v, 0),
    trimmedBucketValue: 0,
    trimmedWeight: 0,
    trimmedPartialBucket: false,
    peak: Math.max(0, ...values),
    trough: values.length ? Math.min(...values) : 0,
    hasNonZero: values.some((v) => v !== 0),
    mean: values.length ? values.reduce((s, v) => s + v, 0) / values.length : 0,
    weightedMean: null,
    hasValue: true,
    peakShare: 0,
    granularity: 'day',
  });

  it('reads constant odd-length series as flat, not up', () => {
    // Summing floor(n/2) buckets against the longer remainder called a
    // constant 7D window "up" (30 vs 40) — the common case, since 7D always
    // has 7 points and 90D 12–13.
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
  const shapeOf = (values: number[]): Series => {
    const total = values.reduce((s, v) => s + v, 0);
    const peak = values.reduce((max, v) => (v > max ? v : max), 0);
    return {
      points: values.map((v, i) => ({ t: i * DAY_MS, v })),
      total,
      windowTotal: total,
      trimmedBucketValue: 0,
      trimmedWeight: 0,
      trimmedPartialBucket: false,
      peak,
      trough: values.length ? values.reduce((min, v) => (v < min ? v : min), values[0] ?? 0) : 0,
      hasNonZero: values.some((v) => v !== 0),
      mean: values.length ? total / values.length : 0,
      weightedMean: null,
      hasValue: true,
      peakShare: total > 0 ? peak / total : 0,
      granularity: 'day',
    };
  };

  it('never calls a monotonic ramp Mixed or Steady', () => {
    const up = Array.from({ length: 10 }, (_, i) => i + 1);
    expect(describeShape(shapeOf(up))).toBe('Building');
    expect(describeShape(shapeOf([...up].reverse()))).toBe('Fading');
  });

  it('does not call a gentle ramp Steady beside its own trend word', () => {
    expect(describeShape(shapeOf([8, 9, 10, 11, 12]))).toBe('Building');
    expect(describeShape(shapeOf([12, 11, 10, 9, 8]))).toBe('Fading');
  });

  it('keeps prior labels for monotonic series that are spiky or trend-flat', () => {
    // Ascending into one dominant bucket is still a spike, not a build.
    expect(describeShape(shapeOf([1, 1, 1, 1, 100]))).toBe('One dominant spike');
    expect(describeShape(shapeOf([10, 10, 10, 10, 40]))).toBe('Peaky');
    // Monotonic but within the trend threshold: no direction to build toward.
    expect(describeShape(shapeOf([10, 10, 10, 11]))).toBe('Steady');
  });
});

describe('peak ties: a tied displayed peak is not a single busiest day', () => {
  const shapeOf = (values: number[]): Series => {
    const total = values.reduce((s, v) => s + v, 0);
    const peak = values.reduce((max, v) => (v > max ? v : max), 0);
    return {
      points: values.map((v, i) => ({ t: i * DAY_MS, v })),
      total,
      windowTotal: total,
      trimmedBucketValue: 0,
      trimmedWeight: 0,
      trimmedPartialBucket: false,
      peak,
      trough: values.length ? values.reduce((min, v) => (v < min ? v : min), values[0] ?? 0) : 0,
      hasNonZero: values.some((v) => v !== 0),
      mean: values.length ? total / values.length : 0,
      weightedMean: null,
      hasValue: true,
      peakShare: total > 0 ? peak / total : 0,
      granularity: 'day',
    };
  };
  const cents = (v: number): string => `$${v.toFixed(2)}`;

  it('counts raw ties, including the all-equal series', () => {
    expect(peakTieCount(shapeOf([3, 3, 1]))).toBe(2);
    expect(peakTieCount(shapeOf([10, 10, 10]))).toBe(3);
    expect(peakTieCount(shapeOf([1, 9, 3]))).toBe(1);
    expect(peakInfo(shapeOf([3, 3, 1])).isTied).toBe(true);
    expect(peakInfo(shapeOf([1, 9, 3]))).toMatchObject({ tieCount: 1, isTied: false });
    expect(peakInfo(shapeOf([]))).toEqual({ point: null, tieCount: 0, isTied: false });
  });

  it('counts ties by displayed value and returns the first displayed peak', () => {
    // $1.001 and $1.004 both display as $1.00: raw peak is day 2, displayed
    // peak is tied from day 1.
    const series = shapeOf([1.001, 1.004, 0.5]);
    expect(peakPoint(series)?.t).toBe(DAY_MS);
    expect(peakPoint(series, cents)?.t).toBe(0);
    expect(peakTieCount(series, cents)).toBe(2);
    expect(peakTieCount(series)).toBe(1);
  });

  it('formats each measured bucket once per peakInfo call (single pass)', () => {
    // peakInfo used to call peakPoint, then peakTieCount, which called
    // peakPoint again — the maximum and every bucket were formatted/scanned
    // repeatedly. The shared single-pass core finds the raw maximum once,
    // formats it (as one of the per-bucket formats) once, and counts the
    // displayed ties in that same loop.
    const series = shapeOf([1.001, 1.004, 0.5]);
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
    // A server dimension literally named `__other__` would otherwise share
    // its React key with the folded-tail sentinel appended by the same
    // fold (and be merged into the aggregate by consumers). Mirrors
    // `summarizeActivity`'s repair: the real group becomes
    // `__other__#name`, its label untouched, only when a tail actually folds.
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

    // The rename loops past a real `__other__#name` group instead of
    // colliding with it.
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

    // No tail folds -> no rename: the real group keeps its own key.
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
    // One folded item's tokens are a prompt-only half measurement, so the
    // fold's figure is unavailable — not the complete item's 200 alone, and
    // not 200 + 999 dressed as a total.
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
  const hash = '0123456789abcdef'.repeat(4); // 64-hex, ends "cdef"
  const byKey = (rows: Record<string, unknown>[]) =>
    buildRanked(rows, { dimension: 'api_key_id', valueColumn: 'total_usage' });

  it('keeps only the last four of a 64-hex hash used as its own label', () => {
    const ranked = byKey([{ api_key_id: hash, total_usage: 3 }]);
    expect(ranked[0]?.label).toBe('Key ••••cdef');
    expect(ranked[0]?.key).toBe(hash);
  });

  it('emits a plain mask for a numeric or short id used as its own label', () => {
    expect(byKey([{ api_key_id: '482910', total_usage: 1 }])[0]?.label).toBe('Key ••••');
    expect(byKey([{ api_key_id: 'k1', total_usage: 1 }])[0]?.label).toBe('Key ••••');
  });

  it('still masks when invisibles are interleaved in the key or the label', () => {
    const interleavedKey = `${hash.slice(0, 10)}\u200d${hash.slice(10, 20)}\ufe0f${hash.slice(20)}`;
    const fromKey = byKey([{ api_key_id: interleavedKey, total_usage: 1 }]);
    expect(fromKey[0]?.key).toBe(hash);
    expect(fromKey[0]?.label).toBe('Key ••••cdef');

    const interleavedLabel = `${hash.slice(0, 10)}\u200d${hash.slice(10, 20)}\ufe0f${hash.slice(20)}`;
    const fromLabel = byKey([
      { api_key_id: hash, api_key_id_label: interleavedLabel, total_usage: 1 },
    ]);
    expect(fromLabel[0]?.label).toBe('Key ••••cdef');
  });

  it('masks a hash label decorated with variation selectors beyond U+FE0F, U+034F or U+2065', () => {
    // The round-6 strip set covered ZWJ/U+FE0F only: interleaving U+FE0B
    // (a variation selector the rows strip sets do not remove from prose
    // labels), U+034F (combining grapheme joiner) or U+2065 left the label
    // unequal to the key, so the equality-gated mask returned the full hash.
    const decorated = (cp: number) =>
      `${hash.slice(0, 10)}${String.fromCharCode(cp)}${hash.slice(10, 32)}${String.fromCharCode(cp)}${hash.slice(32)}`;
    for (const cp of [0xfe0b, 0xfe00, 0x034f, 0x2065, 0xfff9, 0x17b4, 0x3164]) {
      const ranked = byKey([{ api_key_id: hash, api_key_id_label: decorated(cp), total_usage: 1 }]);
      expect(ranked[0]?.label).toBe('Key ••••cdef');
      expect(ranked[0]?.label).not.toMatch(/[0-9a-f]{64}/i);
    }
  });

  it('masks a separator-grouped hash label, spaces or hyphens', () => {
    const grouped = (sep: string) =>
      Array.from({ length: 8 }, (_, i) => hash.slice(i * 8, i * 8 + 8)).join(sep);
    for (const sep of [' ', '-']) {
      const ranked = byKey([{ api_key_id: hash, api_key_id_label: grouped(sep), total_usage: 1 }]);
      expect(ranked[0]?.label).toBe('Key ••••cdef');
    }
  });

  it('masks a separator-grouped hash label that differs from the key', () => {
    // The central mask strips space / NBSP / narrow NBSP / hyphen /
    // underscore from both the label and the key before the 64-hex test and
    // the stripped-equality test, so a grouped hash on a *different* (here
    // numeric) key still masks — equality with the key is not required.
    const grouped = (sep: string) =>
      Array.from({ length: 8 }, (_, i) => hash.slice(i * 8, i * 8 + 8)).join(sep);
    for (const sep of [' ', ' ', ' ', '-', '_']) {
      const ranked = byKey([
        { api_key_id: '482910', api_key_id_label: grouped(sep), total_usage: 1 },
      ]);
      expect(ranked[0]?.label).toBe('Key ••••cdef');
      expect(ranked[0]?.label).not.toMatch(/[0-9a-f]{4}[-_ .  ]/i);
    }
    // And the same separators in the key itself, differing from the label
    // column's plain hash, still mask by stripped equality / 64-hex shape.
    for (const sep of [' ', ' ', '_']) {
      const ranked = byKey([{ api_key_id: grouped(sep), total_usage: 1 }]);
      expect(ranked[0]?.label).toBe('Key ••••cdef');
    }
  });

  it('masks an upper-case hash label against a lower-case key (and vice versa)', () => {
    const fromLabel = byKey([
      { api_key_id: hash, api_key_id_label: hash.toUpperCase(), total_usage: 1 },
    ]);
    expect(fromLabel[0]?.label).toBe('Key ••••CDEF');
    const fromKey = byKey([{ api_key_id: hash.toUpperCase(), total_usage: 1 }]);
    expect(fromKey[0]?.label).toBe('Key ••••CDEF');
    expect(fromKey[0]?.label).not.toMatch(/[0-9a-f]{64}/i);
  });

  it('masks a hash carried by the label column of a numeric-id key', () => {
    // Unconditional: equality with the key is not required — the label *is*
    // a raw hash, on a key whose own id is numeric.
    const ranked = byKey([{ api_key_id: '482910', api_key_id_label: hash, total_usage: 1 }]);
    expect(ranked[0]?.label).toBe('Key ••••cdef');
    expect(ranked[0]?.key).toBe('482910');
  });

  it('repairs a decorated raw-hash label from a sibling row real name', () => {
    const decorated = `${hash.slice(0, 10)}${String.fromCharCode(0xfe0b)}${hash.slice(10)}`;
    const ranked = byKey([
      { api_key_id: hash, api_key_id_label: decorated, total_usage: 1 },
      { api_key_id: hash, api_key_id_label: 'Production key', total_usage: 2 },
    ]);
    expect(ranked[0]?.label).toBe('Production key');
    expect(ranked[0]?.value).toBe(3);
  });

  it('leaves a server-supplied key name untouched, including a repaired one', () => {
    const named = byKey([{ api_key_id: hash, api_key_id_label: 'Production key', total_usage: 1 }]);
    expect(named[0]?.label).toBe('Production key');

    // A raw-id first row masked at the end must not block a sibling row's
    // real name from repairing the label during aggregation.
    const repaired = byKey([
      { api_key_id: hash, total_usage: 1 },
      { api_key_id: hash, api_key_id_label: 'Production key', total_usage: 2 },
    ]);
    expect(repaired[0]?.label).toBe('Production key');
    expect(repaired[0]?.value).toBe(3);
  });

  it('does not mask other dimensions whose label equals the key', () => {
    const ranked = buildRanked([{ model: hash, total_usage: 1 }], {
      dimension: 'model',
      valueColumn: 'total_usage',
    });
    expect(ranked[0]?.label).toBe(hash);
  });

  it('masks a hash with a word affixed on either side, on any key', () => {
    // The whole-label shape test let any extra word character through:
    // "hash prod", "prod hash" and "key:hash" all rendered (and were
    // spoken) verbatim under the "masked when it is a raw id" caption.
    for (const label of [`${hash} prod`, `prod ${hash}`, `key:${hash}`, `prod key ${hash}`]) {
      for (const key of [hash, '482910']) {
        const ranked = byKey([{ api_key_id: key, api_key_id_label: label, total_usage: 1 }]);
        expect(ranked[0]?.label).toBe('Key ••••cdef');
        expect(ranked[0]?.label).not.toMatch(/[0-9a-f]{64}/i);
      }
    }
    // The suffix is the matched run's last four, never the label's: a
    // trailing word must not hijack it (`label.slice(-4)` gave "prod").
    const trailing = byKey([
      { api_key_id: '482910', api_key_id_label: `${hash} prod`, total_usage: 1 },
    ]);
    expect(trailing[0]?.label).toBe('Key ••••cdef');
    expect(trailing[0]?.label).not.toContain('prod');
  });

  it('masks an sk-or-v1-prefixed hash label on a numeric-id key', () => {
    const ranked = byKey([
      { api_key_id: '482910', api_key_id_label: `sk-or-v1-${hash}`, total_usage: 1 },
    ]);
    expect(ranked[0]?.label).toBe('Key ••••cdef');
  });

  it('masks supplementary-plane and format invisibles interleaved in the hash', () => {
    // String.fromCodePoint reaches the planes fromCharCode cannot: the
    // variation-selector supplement (U+E0101), a Mongolian FVS (U+180B),
    // the braille blank (U+2800) and deprecated format controls
    // (U+206A, U+070F) all used to survive the strip sets and defeat
    // both the exact-shape test and sibling repair.
    for (const cp of [0xe0101, 0x180b, 0x2800, 0x206a, 0x070f]) {
      const decorated = `${hash.slice(0, 12)}${String.fromCodePoint(cp)}${hash.slice(12, 40)}${String.fromCodePoint(cp)}${hash.slice(40)}`;
      const ranked = byKey([{ api_key_id: '482910', api_key_id_label: decorated, total_usage: 1 }]);
      expect(ranked[0]?.label).toBe('Key ••••cdef');
      expect(ranked[0]?.label).not.toMatch(/[0-9a-f]{64}/i);
    }
  });

  it('masks a slash- or colon-grouped hash label', () => {
    const grouped = (sep: string) =>
      Array.from({ length: 8 }, (_, i) => hash.slice(i * 8, i * 8 + 8)).join(sep);
    for (const sep of ['/', ':']) {
      const ranked = byKey([
        { api_key_id: '482910', api_key_id_label: grouped(sep), total_usage: 1 },
      ]);
      expect(ranked[0]?.label).toBe('Key ••••cdef');
    }
  });

  it('masks a fullwidth hash label (NFKC comparison copy)', () => {
    const fullwidth = hash.replace(/[0-9a-f]/g, (ch) => {
      const code = ch.charCodeAt(0);
      // 0-9 -> U+FF10.., a-f -> U+FF41..
      return String.fromCodePoint(code <= 57 ? 0xff10 + (code - 48) : 0xff41 + (code - 97));
    });
    const ranked = byKey([{ api_key_id: '482910', api_key_id_label: fullwidth, total_usage: 1 }]);
    expect(ranked[0]?.label).toBe('Key ••••cdef');
    expect(ranked[0]?.label).not.toContain(fullwidth);
  });

  it('masks an over-long 65-hex run, keeping the run last four', () => {
    const ranked = byKey([{ api_key_id: '482910', api_key_id_label: `${hash}a`, total_usage: 1 }]);
    // The run is 65 hex ("...cdef" + "a"); its last four are "defa".
    expect(ranked[0]?.label).toBe('Key ••••defa');
    expect(ranked[0]?.label).not.toMatch(/[0-9a-f]{16}/i);
  });

  it('does not mask a legitimate name that merely contains a short numeric id', () => {
    // No key-as-substring clause: the digits appearing inside a real name
    // must not brand it a raw id.
    const named = byKey([
      { api_key_id: '482910', api_key_id_label: 'Project 482910 backup', total_usage: 1 },
    ]);
    expect(named[0]?.label).toBe('Project 482910 backup');
  });

  it('repairs a word-affixed decorated hash label from a sibling real name', () => {
    const ranked = byKey([
      { api_key_id: hash, api_key_id_label: `prod ${hash}`, total_usage: 1 },
      { api_key_id: hash, api_key_id_label: 'Production key', total_usage: 2 },
    ]);
    expect(ranked[0]?.label).toBe('Production key');
    expect(ranked[0]?.value).toBe(3);

    const braille = `${hash.slice(0, 10)}${String.fromCodePoint(0x2800)}${hash.slice(10)}`;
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
    // The headline was always right; now the plot stops contradicting it.
    expect(series.weightedMean).toBeCloseTo(150, 5);
    expect(peakPoint(series)?.v).toBe(200);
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

describe('spillover: exported apiKey mask helpers', () => {
  const hash = '0123456789abcdef'.repeat(4); // 64-hex, ends "cdef"

  it('flags a hash run anywhere in the label and masks to the run suffix', () => {
    expect(isRawApiKeyLabel('482910', `${hash} prod`)).toBe(true);
    expect(maskApiKeyLabel('482910', `${hash} prod`)).toBe('Key ••••cdef');
    expect(isRawApiKeyLabel(hash, hash.toUpperCase())).toBe(true);
  });

  it('flags whole-label equality with the key and masks plainly', () => {
    expect(isRawApiKeyLabel('482910', '482910')).toBe(true);
    expect(maskApiKeyLabel('482910', '482910')).toBe('Key ••••');
  });

  it('leaves a legitimate name merely containing a short id untouched', () => {
    expect(isRawApiKeyLabel('482910', 'Project 482910 backup')).toBe(false);
    expect(maskApiKeyLabel('482910', 'Project 482910 backup')).toBe('Project 482910 backup');
    expect(maskApiKeyLabel('k1', 'My Key')).toBe('My Key');
  });
});

describe('spillover: buildTimeSeries skips non-object rows', () => {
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

describe('spillover: buildRanked reportable totalTokens', () => {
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

describe('spillover: collapseRanked folds totalTokens', () => {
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
    // c/d is both-halves (200); e/f is total-only (23). The tail total is
    // reportable even though the both-halves `tokens` fold is not.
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
    // Limit 0 folds everything: each item saturates to MAX_VALUE from its
    // own two rows, and the fold of MAX_VALUE + MAX_VALUE saturates again
    // instead of overflowing to Infinity.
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
  const hash = '0123456789abcdef'.repeat(4); // 64-hex, ends "cdef"
  const grouped = (sep: string, size = 8) =>
    Array.from({ length: 64 / size }, (_, i) => hash.slice(i * size, i * size + size)).join(sep);

  // Every separator outside the old strip enumeration used to keep the
  // maximal hex run at one group (< 64) and fail equality with the key, so
  // the full hash rendered and was spoken under the "masked" caption —
  // and, through the credential store's own call, persisted as the
  // profile label. The comparison copy now keeps only [A-Za-z0-9], so no
  // separator alphabet can break the run.
  it.each([',', ';', '|', '•', '·', '*', '#', '+', "'", '~', ' – ', '***', '[', ']'])(
    'masks a hash grouped with %j on a numeric-id key',
    (sep) => {
      const label = grouped(sep);
      expect(isRawApiKeyLabel('482910', label)).toBe(true);
      expect(maskApiKeyLabel('482910', label)).toBe('Key ••••cdef');
      // The credential profile-label path passes the real key: a grouped
      // hash must mask there too, to the genuine suffix.
      expect(maskApiKeyLabel(hash, label)).toBe('Key ••••cdef');
    }
  );

  it('masks a hash grouped every 4 chars with commas', () => {
    expect(maskApiKeyLabel('482910', grouped(',', 4))).toBe('Key ••••cdef');
  });

  it('masks a hash interleaved with combining marks after every character', () => {
    // U+0301 after every hex char: NFKC alone would compose e.g. `a` +
    // U+0301 into `á` and drop the letter from the copy entirely; the
    // decompose-first pipeline keeps the base letters and drops the marks.
    const interleaved = hash
      .split('')
      .map((ch) => ch + '\u0301')
      .join('');
    expect(isRawApiKeyLabel('482910', interleaved)).toBe(true);
    expect(maskApiKeyLabel('482910', interleaved)).toBe('Key ••••cdef');
    expect(maskApiKeyLabel(hash, interleaved)).toBe('Key ••••cdef');
  });

  it('masks a hash interleaved with non-hex letters via the hex-only copy', () => {
    // `x` between every character breaks the alphanumeric run at every
    // char; the hex-only copy drops the `x`s and rejoins the hash.
    const interleaved = hash.split('').join('x');
    expect(isRawApiKeyLabel('482910', interleaved)).toBe(true);
    expect(maskApiKeyLabel('482910', interleaved)).toBe('Key ••••cdef');
    expect(maskApiKeyLabel(hash, interleaved)).toBe('Key ••••cdef');
  });

  it('masks the comma-grouped hash in buildRanked on a numeric-id key', () => {
    const ranked = buildRanked(
      [{ api_key_id: '482910', api_key_id_label: grouped(',,'), total_usage: 1 }],
      { dimension: 'api_key_id', valueColumn: 'total_usage' }
    );
    expect(ranked[0]?.label).toBe('Key ••••cdef');
  });

  it('still passes legitimate names through, punctuation and short ids included', () => {
    // The substring clause is length-gated to the hex-only copy: a short
    // numeric id inside a punctuated name is not a raw id.
    expect(maskApiKeyLabel('482910', 'Release 482910, prod; backup')).toBe(
      'Release 482910, prod; backup'
    );
    expect(maskApiKeyLabel(hash, 'My key, prod (main) #2')).toBe('My key, prod (main) #2');
    expect(isRawApiKeyLabel('482910', 'Project 482910 backup')).toBe(false);
  });

  it('masks hashes grouped with non-Latin and emoji separators, upper-cased or word-affixed', () => {
    // The separator alphabet is unbounded Unicode: the keep-only-[A-Za-z0-9]
    // copy drops CJK and emoji groups too, so the run rejoins either way.
    expect(maskApiKeyLabel('482910', grouped('漢'))).toBe('Key ••••cdef');
    expect(maskApiKeyLabel('482910', grouped('🔑'))).toBe('Key ••••cdef');
    expect(maskApiKeyLabel('482910', grouped(')(', 4))).toBe('Key ••••cdef');
    // Upper-case grouped hash: the run match is case-insensitive and the
    // suffix keeps the label copy's own casing.
    const upper = hash.toUpperCase().match(/.{8}/g)!.join(',');
    expect(maskApiKeyLabel('482910', upper)).toBe('Key ••••CDEF');
    // A word affixed to a grouped hash never hijacks the suffix.
    expect(maskApiKeyLabel('482910', `key: ${grouped(';')} prod`)).toBe('Key ••••cdef');
  });
});

describe('overflow: paired 1e308 magnitudes stay finite and proportional', () => {
  const range = buildTimeRange('7d', NOW); // Sep 21..27
  const day = (n: number) => `2026-09-${20 + n}T00:00:00.000Z`;
  const dayRows = (values: number[]) =>
    values.map((total_usage, i) => ({ date__day: day(i + 1), total_usage }));

  it('saturates additive totals while mean and peakShare keep true proportions', () => {
    const series = buildTimeSeries(dayRows([1e308, 1e308]), {
      valueColumn: 'total_usage',
      range,
    });
    expect(series.points[0]?.v).toBe(1e308);
    expect(series.total).toBe(Number.MAX_VALUE);
    expect(series.windowTotal).toBe(Number.MAX_VALUE);
    // Two equal huge buckets: peak share is exactly one half (dividing by
    // the saturated total read 1e308 / MAX_VALUE ≈ 0.555), and the mean is
    // the true 2e308/7 over the zero-filled week, not MAX_VALUE/7.
    expect(series.peakShare).toBe(0.5);
    expect(Math.abs(series.mean / (1e308 * (2 / 7)) - 1)).toBeLessThan(1e-12);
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
    // Raw `value * weight` overflowed to Infinity and the mean read
    // Infinity/Infinity = NaN; the scaled accumulators recover both.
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
    expect(Number.isFinite(series.mean)).toBe(true);
    expect(series.peakShare).toBe(0);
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
    // Raw half-sums overflowed to Infinity and Infinity/Infinity read NaN.
    expect(trendDirection(series)).toBe('down');
    expect(describeShape(series)).toBe('Fading');
  });

  it('shapes an even huge series Steady through the CV gate', () => {
    const series = buildTimeSeries(dayRows([1e308, 9e307, 1e308, 9e307, 1e308, 9e307, 1e308]), {
      valueColumn: 'total_usage',
      range,
    });
    // Raw mean/variance overflowed to Infinity/NaN, so the near-even gate
    // silently never fired at this magnitude.
    expect(describeShape(series)).toBe('Steady');
  });

  it('percentChange of opposite-sign extremes is the true ratio, not Infinity', () => {
    expect(percentChange(1e308, -1e308)).toBe(2);
    expect(percentChange(-1e308, 1e308)).toBe(-2);
  });
});
