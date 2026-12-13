/**
 * Turning analytics rows into chart-ready data.
 *
 * Two shapes cover every chart in the app:
 *   - `Series`     — a dense, gap-free time series for the scrubbable line/area
 *   - `RankedItem` — a sorted, share-annotated list for ranked bars and donuts
 *
 * Both are pure and both are defensive about a truncated or partial response.
 */

import { bucketKey, fillTimeBuckets, granularityToMs, type TimeRange } from '../format/dates';
import { seriesFallback } from '../../theme/tokens';
import {
  findBucketColumn,
  firstReported,
  parseBucket,
  readDimensionLabel,
  readNumber,
  readNumberOrZero,
  readString,
  type AnalyticsRow,
  type DimensionName,
} from './rows';

export interface SeriesPoint {
  /** Epoch ms of the bucket start. */
  t: number;
  /** The metric value. Zero for an empty bucket, never `null`. */
  v: number;
}

export interface Series {
  points: SeriesPoint[];
  /** Sum over the plotted (trimmed) points. Excludes a trailing partial bucket. */
  total: number;
  /**
   * Sum over all filled buckets in the queried [start, now] window, including
   * a trailing partial bucket that was trimmed from the chart. Headlines that
   * must agree with donut/tile totals over the same window read this.
   */
  windowTotal: number;
  /** Value of the trimmed trailing partial bucket (0 if none was trimmed). */
  trimmedBucketValue: number;
  /** True when a trailing partial bucket was trimmed from the plotted points. */
  trimmedPartialBucket: boolean;
  peak: number;
  /** Smallest bucket value (true minimum, seeded from points; 0 when empty). */
  trough: number;
  /** Any finite non-zero bucket (so all-negative windows are non-empty). */
  hasNonZero: boolean;
  mean: number;
  /**
   * Request-weighted mean, when a weight column was supplied. For a *rate*
   * metric (`is_rate: true`, e.g. `avg_latency`) this is the only correct
   * headline: `mean` is a mean of per-bucket means, which is not the account's
   * average latency. `null` when no weight was available — unavailable, not 0.
   */
  weightedMean: number | null;
  /**
   * True when at least one returned row actually carried a value for this
   * column. `/analytics/query` omits a metric it has no data for, so a metric
   * the account does not report reads back as all-zero buckets; without this
   * the UI cannot tell that from a real "0 ms" and would show a confident zero.
   */
  hasValue: boolean;
  /** 0..1, for "how spiky is this" judgement in the UI. */
  peakShare: number;
  granularity: TimeRange['granularity'];
}

export interface RankedItem {
  key: string;
  label: string;
  value: number;
  /**
   * 0..1 of the total across all items. Kept as a plain number for compat —
   * a zero grand total used to hand every row `share: 0`, which screens
   * rendered as a confident "0%". Read `hasShare` before rendering it.
   */
  share: number;
  /**
   * False when the grand total is 0 (or otherwise not positive): there is no
   * share to show, so screens must suppress share text entirely rather than
   * printing "0%" beside every row of an all-zero ranking. `share` stays `0`
   * in that case as the compat shim, but `0` here means "undefined", not
   * "a measured zero percent".
   */
  hasShare: boolean;
  /** Supporting metrics, when the query returned them. */
  requestCount: number;
  tokens: number;
}

/**
 * Builds a dense series from rows that may be sparse, unsorted, and bucketed by
 * an unknown column name.
 *
 * The server may return fewer buckets than the range covers, and may return
 * more than one row per bucket (one row per dimension combination). Both are
 * handled: buckets are summed, and the whole range is zero-filled.
 *
 * `weightColumn` opts into a request-weighted mean for rate metrics. Weighting
 * happens *per bucket, before* the bucket sum, because a sum of two averages
 * is not an average.
 */
export function buildTimeSeries(
  rows: readonly AnalyticsRow[],
  options: {
    valueColumn: string;
    range: TimeRange;
    /** Column carrying the observation count each value is an average over. */
    weightColumn?: string;
  }
): Series {
  const { valueColumn, range } = options;
  const step = granularityToMs(range.granularity);

  const collected: { bucketStart: Date; value: number; weight: number; reported: boolean }[] = [];
  let hasValue = false;

  for (const row of rows) {
    // Resolve the bucket column per row, not once from the first row: the
    // endpoint's column shape is explicitly not guaranteed homogeneous, and
    // locking onto row one's column silently dropped every later row that
    // arrived under a different name (`date__day` then `created_at__day`).
    const bucketColumn = findBucketColumn(row);
    const date = bucketColumn ? parseBucket(row[bucketColumn]) : null;
    // A row with no usable timestamp cannot be placed on the axis. Dropping it
    // is correct: guessing a bucket would put spend on the wrong day.
    if (!date) continue;
    const tMs = date.getTime();
    // A row more than one step before the start is not "the bucket containing
    // the start" — it is a stray from an earlier window, and clamping it into
    // the first bin (all `bucketKey` knows how to do) dumped its full value
    // onto the first plotted point. Within one step is the legitimate case:
    // a week bucket that begins before a mid-week start still contains it.
    if (tMs < range.start.getTime() - step) continue;
    // At/after the exclusive end the row belongs to a bucket the emit grid
    // never produces. It must not set `hasValue` either: presence alone used
    // to claim the metric was reported, so a window whose only row sat at
    // `range.end` rendered a confident "$0.00" instead of unavailable.
    if (tMs >= range.end.getTime()) continue;
    const value = readNumber(row, valueColumn);
    // Presence is tracked *after* the placement guards: a row we dropped or
    // could not place on the axis must not claim the metric was reported.
    if (value !== null) hasValue = true;
    collected.push({
      bucketStart: date,
      value: value ?? 0,
      weight: options.weightColumn ? readNumberOrZero(row, options.weightColumn) : 0,
      reported: value !== null,
    });
  }

  const filled = fillTimeBuckets(range.start, range.end, range.granularity, collected);

  const points: SeriesPoint[] = filled.map((b) => ({ t: b.bucketStart.getTime(), v: b.value }));

  // A trailing partial bucket renders as a bar for a period that has not fully
  // elapsed, which reads as a spend cliff that never happened. Drop it on the
  // basis of *time*, not of its value: the old value-based test kept exactly
  // the bucket it existed to suppress whenever that bucket happened to carry
  // spend, which is the interesting case.
  const windowTotal = points.reduce((sum, p) => sum + p.v, 0);
  let usable = points;
  let trimmedBucketValue = 0;
  let trimmedPartialBucket = false;
  if (points.length > 1) {
    const last = points[points.length - 1];
    if (last && last.t + step > range.end.getTime()) {
      usable = points.slice(0, -1);
      trimmedBucketValue = last.v;
      trimmedPartialBucket = true;
    }
  }

  const total = usable.reduce((sum, p) => sum + p.v, 0);
  const peak = usable.reduce((max, p) => (p.v > max ? p.v : max), 0);
  const trough = usable.length
    ? usable.reduce((min, p) => (p.v < min ? p.v : min), usable[0]?.v ?? 0)
    : 0;
  const hasNonZero = usable.some((p) => Number.isFinite(p.v) && p.v !== 0);
  const mean = usable.length ? total / usable.length : 0;

  // Weights are accumulated per bucket *before* the trim, then read back off
  // the surviving points, so a trailing partial bucket contributes neither its
  // value nor its weight.
  //
  // Keyed by `bucketKey` — the same anchoring `fillTimeBuckets` used to place
  // the value — rather than by the row's raw timestamp. `date__day` carries a
  // full ISO instant, so a row at `T06:30:00Z` and the plot bucket it lands in
  // at `T00:00:00Z` are the same bucket with different keys: the row's latency
  // reached the chart and its request count reached neither the numerator nor
  // the denominator here, and the weighted mean came out as the average of
  // whichever rows happened to be grid-aligned. Plausible, and wrong.
  let weightedTotal = 0;
  let weightSum = 0;
  if (options.weightColumn) {
    const byBucket = new Map<number, { v: number; w: number }>();
    for (const row of collected) {
      // Skip unreported rows: their weight must not dilute the weighted mean
      // toward zero. A reported 0 still counts (reported=true).
      if (!row.reported) continue;
      // A negative weight is a corrupt accounting correction, not an
      // observation count: admitting it lets a (200 ms × −5) bucket cancel a
      // (100 ms × 10) one into a confident "0 ms" mean, or shrink the
      // denominator toward zero. Skip it for the mean only — the value still
      // plots and sums above. No positive weight left → `null` below.
      if (row.weight < 0) continue;
      const t = bucketKey(range.start, range.granularity, row.bucketStart);
      const existing = byBucket.get(t);
      if (existing) {
        existing.v += row.value * row.weight;
        existing.w += row.weight;
      } else {
        byBucket.set(t, { v: row.value * row.weight, w: row.weight });
      }
    }
    for (const p of usable) {
      const acc = byBucket.get(p.t);
      if (acc) {
        weightedTotal += acc.v;
        weightSum += acc.w;
      }
    }
  }
  const weightedMean = weightSum > 0 ? weightedTotal / weightSum : null;

  return {
    points: usable,
    total,
    windowTotal,
    trimmedBucketValue,
    trimmedPartialBucket,
    peak,
    trough,
    hasNonZero,
    mean,
    weightedMean,
    hasValue,
    peakShare: total > 0 ? peak / total : 0,
    granularity: range.granularity,
  };
}

/**
 * Groups rows by a dimension and ranks them.
 *
 * `groupLimit` is applied here rather than trusted from the server, because a
 * "top 5" bar chart that renders 200 rows is unreadable on a phone and the
 * server's `group_limit` is a soft maximum.
 */
export function buildRanked(
  rows: readonly AnalyticsRow[],
  options: {
    dimension: DimensionName;
    valueColumn: string;
    limit?: number;
    /** Include the remaining rows rolled into one "Other" bucket. */
    collapseRest?: boolean;
    /**
     * Secondary sort key, applied only between rows whose primary value ties.
     * At a zero grand total every value ties, so this is what decides the
     * order a screen claims is "ranked": pass `'tokens'` for spend-by-model
     * (and label it as ranked by tokens) or `'requests'` for spend-by-key.
     * Without it, ties fall through to request count, then key.
     */
    tieBreak?: 'tokens' | 'requests';
  }
): RankedItem[] {
  const { dimension, valueColumn, limit, collapseRest = true, tieBreak } = options;

  const totals = new Map<
    string,
    { label: string; value: number; requestCount: number; tokens: number }
  >();

  for (const row of rows) {
    const key = readString(row, dimension) ?? 'unknown';
    const label = readDimensionLabel(row, dimension);
    const existing = totals.get(key);
    const value = readNumberOrZero(row, valueColumn);
    const requestCount = firstReported(row, 'request_count', 'requests');
    // Both the API's `tokens_*` names and the ones `adaptRows` normalises to,
    // so the token total is right whether or not the caller adapted first.
    // `firstReported`, not `||`: a reported `tokens_prompt: 0` is a
    // measurement and must win over a stale `prompt_tokens`, exactly as
    // `summarizeRows` already treats it.
    const tokens =
      firstReported(row, 'tokens_prompt', 'prompt_tokens') +
      firstReported(row, 'tokens_completion', 'completion_tokens');
    if (existing) {
      // Repair a fallback label: if the first row for this key carried no
      // label column ('Unknown') or only the raw id, a later sibling row that
      // names the entity upgrades it. A real first label still wins, and a
      // later raw id never downgrades it.
      const isFallback = existing.label === 'Unknown' || existing.label === key;
      if (isFallback && label !== 'Unknown' && label !== existing.label) {
        existing.label = label;
      }
      existing.value += value;
      existing.requestCount += requestCount;
      existing.tokens += tokens;
    } else {
      totals.set(key, { label, value, requestCount, tokens });
    }
  }

  const positiveTotal = [...totals.values()].reduce(
    (sum, item) => sum + Math.max(0, item.value),
    0
  );
  const grandTotal = positiveTotal;
  // A share only exists against a positive total. At exactly zero every row
  // used to carry `share: 0` and screens printed "0%" twelve times over a
  // wall of empty tracks — `hasShare` is how a screen knows to suppress the
  // share text (and re-rank by the tie-break metric) instead.
  const hasShare = grandTotal > 0;
  // Deterministic order, always: value desc, then the caller's tie-break
  // metric desc, then requests desc, then key asc. Array sort stability was
  // previously the only thing deciding the order of an all-zero ranking, so
  // "Chatroom · 4 req" sat above a key with 26,389 requests on insertion
  // order alone while claiming to be ranked.
  const sorted = [...totals.entries()].sort((a, b) => {
    if (b[1].value !== a[1].value) return b[1].value - a[1].value;
    const aTie = tieBreak === 'tokens' ? a[1].tokens : a[1].requestCount;
    const bTie = tieBreak === 'tokens' ? b[1].tokens : b[1].requestCount;
    if (bTie !== aTie) return bTie - aTie;
    if (b[1].requestCount !== a[1].requestCount) return b[1].requestCount - a[1].requestCount;
    return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
  });

  const head = limit ? sorted.slice(0, limit) : sorted;
  const tail = limit ? sorted.slice(limit) : [];

  const items: RankedItem[] = head.map(([key, v]) => ({
    key,
    label: v.label,
    value: v.value,
    share: v.value > 0 && grandTotal > 0 ? v.value / grandTotal : 0,
    hasShare: v.value < 0 ? false : hasShare,
    requestCount: v.requestCount,
    tokens: v.tokens,
  }));

  if (collapseRest && tail.length > 0) {
    const restValue = tail.reduce((s, [, v]) => s + v.value, 0);
    const restRequests = tail.reduce((s, [, v]) => s + v.requestCount, 0);
    const restTokens = tail.reduce((s, [, v]) => s + v.tokens, 0);
    items.push({
      key: '__other__',
      label: `${tail.length} more`,
      value: restValue,
      share: restValue > 0 && grandTotal > 0 ? restValue / grandTotal : 0,
      hasShare: restValue > 0 ? hasShare : false,
      requestCount: restRequests,
      tokens: restTokens,
    });
  }

  return items;
}

/**
 * Palette assignment: index 0 is the brand accent, then the series ramp.
 *
 * `themeName` selects the fallback rather than taking a whole theme, so a
 * caller cannot pass a light-mode series list and get a fallback that fails
 * contrast on the dark ground.
 */
export function seriesColor(
  themeSeries: readonly string[],
  index: number,
  themeName: 'dark' | 'light' = 'dark'
): string {
  const fallback = seriesFallback[themeName];
  if (themeSeries.length === 0) return fallback;
  return themeSeries[index % themeSeries.length] ?? themeSeries[0] ?? fallback;
}

/**
 * Percentage change between two periods, guarding the two cases that produce
 * nonsense: division by zero, and a "growth" figure off a zero base.
 *
 * Returns `null` when the comparison is not meaningful, so the UI can render
 * "—" instead of `Infinity%` or a fake `+100%`.
 */
export function percentChange(current: number, previous: number): number | null {
  if (!Number.isFinite(current) || !Number.isFinite(previous)) return null;
  if (previous === 0) return current === 0 ? 0 : null;
  return (current - previous) / Math.abs(previous);
}

/** The three answers {@link boundedDelta} can give about a period delta. */
export type BoundedDelta =
  /** No meaningful comparison: previous is missing, non-finite, or not positive. */
  | { kind: 'none' }
  /** A percentage worth showing. `value` is a ratio, as `percentChange` returns: feed it to `formatPercent`. */
  | { kind: 'percent'; value: number }
  /** The base is too small (or the swing too large) for a percent to mean anything; show the absolute `previous` instead. */
  | { kind: 'fromBase'; previous: number };

/**
 * A period delta that refuses to print nonsense.
 *
 * `percentChange` alone happily reports `↑ 41937%` for tokens growing off a
 * previous window of 366 requests — a true ratio and a meaningless headline.
 * This wraps it with the two guards a screen needs before it prints a
 * percent:
 *
 *   - `previous <= 0` or non-finite on either side → `'none'` (render no
 *     delta at all, never `Infinity%` or a fake `+100%` off a zero base);
 *   - `previous < minBase`, or the swing exceeds ±999% → `'fromBase'`, and
 *     the caller renders the absolute previous figure ("from 366 requests")
 *     instead of a five-digit percent.
 *
 * `minBase` is per-metric — requests and tokens have very different notions
 * of "small" — so it is the caller's to set; the ±999% cap applies either
 * way. An unusable `minBase` (non-finite, negative) is treated as no floor
 * rather than failing the comparison.
 */
export function boundedDelta(
  current: number,
  previous: number,
  opts?: { minBase?: number }
): BoundedDelta {
  if (!Number.isFinite(current) || !Number.isFinite(previous) || previous <= 0) {
    return { kind: 'none' };
  }
  const minBase =
    opts?.minBase !== undefined && Number.isFinite(opts.minBase) && opts.minBase > 0
      ? opts.minBase
      : 0;
  if (previous < minBase) return { kind: 'fromBase', previous };
  const value = percentChange(current, previous);
  // `previous > 0` and both sides finite, so `value` cannot be null here;
  // the re-check keeps the type honest without an assertion.
  if (value === null) return { kind: 'none' };
  if (Math.abs(value) > 9.99) return { kind: 'fromBase', previous };
  return { kind: 'percent', value };
}

/** Nearest-rank percentile over a numeric sample. `p` is 0..1. */
export function percentile(values: readonly number[], p: number): number | null {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  if (sorted.length === 1) return sorted[0] ?? null;
  const rank = Math.ceil(p * sorted.length) - 1;
  const index = Math.min(Math.max(rank, 0), sorted.length - 1);
  return sorted[index] ?? null;
}

/**
 * A plain-language label for the shape of a series, used to caption charts.
 * Deliberately descriptive rather than analytical: "Steady" and "Spiky" tell a
 * user something true at a glance; "CV=1.83" tells them nothing.
 */
export function describeShape(series: Series): string {
  if (series.points.length === 0) return 'No data';
  const nonZero = series.points.filter((p) => p.v !== 0);
  if (nonZero.length === 0) return 'No activity';
  if (series.points.length === 1) return 'Single point';
  // Every judgement below is made on magnitudes, so an all-negative window
  // (a credit-adjustment period) is described exactly as its positive mirror
  // would be — `series.peakShare` is 0 by construction there, which used to
  // read as "perfectly steady" whatever the swings.
  const magnitudes = series.points.map((p) => Math.abs(p.v));
  const sumAbs = magnitudes.reduce((s, m) => s + m, 0);
  const peakAbs = magnitudes.reduce((max, m) => (m > max ? m : max), 0);
  const peakShare = sumAbs > 0 ? peakAbs / sumAbs : 0;
  const length = series.points.length;
  const activeShare = nonZero.length / length;

  // Perfectly even — including the two-bucket [10, 10] whose peakShare of 0.5
  // used to be called "Peaky" because the peak test ran first.
  if (series.points.every((p) => p.v === series.points[0]?.v)) return 'Steady';

  // Near-even: mostly active, a sane peak against the median, and a low
  // coefficient of variation over the non-zero magnitudes. The CV is what
  // separates [100 ×23, 0] (steady, one quiet hour) from 1↔1000 alternation
  // (peakShare ~0.02, every bucket non-zero — "Steady" under the old binary
  // test, and plainly not). Shape judgements need a minimum bucket count.
  if (length >= 4 && activeShare >= 0.8) {
    const nz = magnitudes.filter((m) => m > 0);
    const mean = nz.reduce((s, m) => s + m, 0) / nz.length;
    const variance = nz.reduce((s, m) => s + (m - mean) ** 2, 0) / nz.length;
    const cv = mean > 0 ? Math.sqrt(variance) / mean : 0;
    const sorted = [...magnitudes].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const median =
      sorted.length % 2 === 1
        ? (sorted[mid] ?? 0)
        : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
    const sanePeak = median > 0 && peakAbs <= median * 5;
    if (cv <= 0.5 && sanePeak) return 'Steady';
  }

  if (length >= 4 && peakShare > 0.6) return 'One dominant spike';
  if (activeShare <= 0.5) return 'Intermittent';
  if (length >= 4 && peakShare > 0.35) return 'Peaky';
  return 'Mixed';
}

/** Peak bucket, for a "busiest moment" caption. */
export function peakPoint(series: Series): SeriesPoint | null {
  let best: SeriesPoint | null = null;
  for (const p of series.points) {
    if (!best || p.v > best.v) best = p;
  }
  return best;
}

/** Delta between the first and last non-zero windows, as a 0..1 ratio. */
export function trendDirection(series: Series): 'up' | 'down' | 'flat' {
  if (series.points.length < 2) return 'flat';
  const half = Math.floor(series.points.length / 2);
  const first = series.points.slice(0, half).reduce((s, p) => s + p.v, 0);
  const second = series.points.slice(half).reduce((s, p) => s + p.v, 0);
  if (first === 0 && second === 0) return 'flat';
  if (first === 0) return second > 0 ? 'up' : 'down';
  // Divide by |first|, exactly as `percentChange` divides by |previous|: a
  // signed denominator inverts the verdict whenever the first half is
  // negative — a rise from a credit-adjustment bucket into positive
  // territory computed a large negative ratio ("down"), and a deepening
  // negative computed a positive one ("up").
  const ratio = (second - first) / Math.abs(first);
  if (ratio > 0.1) return 'up';
  if (ratio < -0.1) return 'down';
  return 'flat';
}

/**
 * The spoken form of a {@link trendDirection} verdict, shared by every screen
 * that announces one. Interpolating the raw enum produced "Trending flat." on
 * Overview while Usage correctly said "Level" — one mapping, here, so the
 * tabs cannot drift apart again.
 */
export function trendWord(direction: 'up' | 'down' | 'flat'): string {
  return direction === 'up' ? 'Trending up' : direction === 'down' ? 'Trending down' : 'Level';
}

/** Reads a value column off a row for a single-number stat. */
export function readMetric(row: AnalyticsRow, column: string): number | null {
  return readNumber(row, column);
}
