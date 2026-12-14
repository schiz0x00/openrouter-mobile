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
import {
  DIMENSIONS,
  findBucketColumn,
  firstReported,
  parseBucket,
  readDimensionLabel,
  readIdentifierString,
  readNumber,
  readNumberOrZero,
  type AnalyticsRow,
  type DimensionName,
} from './rows';

export interface SeriesPoint {
  /** Epoch ms of the bucket start. Retained even for an unmeasured rate bucket, so the time axis is never compressed. */
  t: number;
  /**
   * The metric value. For an additive metric (`spend`/`requests`/`tokens`) an
   * empty bucket is a true `0`. For a *rate* metric (`avg_latency`) an
   * unreported bucket has no value at all: `null` (absence), never fabricated
   * `0 ms`. A reported `0` stays `0` — absence and a measured zero differ.
   */
  v: number | null;
  /**
   * True when at least one row in this bucket actually reported the metric.
   * `undefined` on hand-built legacy points means "assumed reported"; points
   * built by {@link buildTimeSeries} always carry it. Additive consumers may
   * ignore it (an absent additive bucket is a real zero); rate consumers must
   * not plot or caption a `reported: false` bucket as a measurement.
   */
  reported?: boolean;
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
  /**
   * Sum of weights (same reported-row and negative-weight rules as the
   * weighted mean) in the trimmed trailing partial bucket — 0 when none was
   * trimmed, or no weight column was supplied. A rate headline that is `null`
   * only because its counts sit solely in that partial bucket can say so
   * honestly instead of claiming no counts were reported at all.
   */
  trimmedWeight: number;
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
  /**
   * True for a rate series (see `buildTimeSeries`'s `isRate`/`weightColumn`):
   * unreported buckets carry `v: null` and are excluded from shape/trend/peak
   * judgements. `undefined` on legacy hand-built series means additive.
   */
  isRate?: boolean;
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
    /**
     * True when the metric is a per-bucket average (e.g. `avg_latency`): a
     * bucket with no reported value gets `v: null` instead of a fabricated
     * `0`, while its timestamp is retained. Defaults to whether a
     * `weightColumn` was supplied — the rate call sites always supply one —
     * so pass it explicitly when a rate metric is built without weights.
     */
    isRate?: boolean;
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
    // The comparison is `<=`, not `<`: a row at exactly `start - step` belongs
    // to the bucket `[start - step, start)`, which ends at the window start
    // and contains no time inside it — yet the strict `<` let it through and
    // `bucketKey` clamped it into bin 0, adding a previous period's value
    // (and weight) to the first plotted point. One millisecond later the row
    // does contain the start instant and still legitimately clamps.
    if (tMs <= range.start.getTime() - step) continue;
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

  // Per-bucket presence, recomputed here from the collected rows (keyed with
  // the same `bucketKey` the fill used) rather than read off the filled rows:
  // `fillTimeBuckets` reports only `{bucketStart, value}`, so the reported
  // flag it would need is discarded there. A bucket is reported when at least
  // one placed row in it carried the metric — a reported `0` counts, an
  // absent or unreported row does not.
  const isRate = options.isRate ?? options.weightColumn !== undefined;
  const reportedBuckets = new Set<number>();
  for (const row of collected) {
    if (row.reported) {
      reportedBuckets.add(bucketKey(range.start, range.granularity, row.bucketStart));
    }
  }

  const points: SeriesPoint[] = filled.map((b) => {
    const t = b.bucketStart.getTime();
    const reported = reportedBuckets.has(t);
    // Rate metric, nothing measured: `null`, with the timestamp retained so
    // the axis keeps its true spacing and the chart can break its path at the
    // gap. Additive metrics keep the zero-fill — a quiet day really spent 0.
    return { t, v: isRate && !reported ? null : b.value, reported };
  });

  // A trailing partial bucket renders as a bar for a period that has not fully
  // elapsed, which reads as a spend cliff that never happened. Drop it on the
  // basis of *time*, not of its value: the old value-based test kept exactly
  // the bucket it existed to suppress whenever that bucket happened to carry
  // spend, which is the interesting case.
  // Sums run over numeric points only: an unreported rate bucket (`null`)
  // contributes nothing — neither a fabricated 0 ms in the total nor a bucket
  // in the mean's denominator.
  const numericValue = (p: SeriesPoint): number => p.v ?? 0;
  const windowTotal = points.reduce((sum, p) => sum + numericValue(p), 0);
  let usable = points;
  let trimmedBucketValue = 0;
  let trimmedPartialBucket = false;
  let trimmedBucketT: number | null = null;
  if (points.length > 1) {
    const last = points[points.length - 1];
    if (last && last.t + step > range.end.getTime()) {
      usable = points.slice(0, -1);
      trimmedBucketValue = last.v ?? 0;
      trimmedPartialBucket = true;
      trimmedBucketT = last.t;
    }
  }

  const total = usable.reduce((sum, p) => sum + numericValue(p), 0);
  const peak = usable.reduce((max, p) => {
    const v = p.v;
    return v !== null && v > max ? v : max;
  }, 0);
  const usableNumeric = usable.filter((p) => p.v !== null);
  const trough = usableNumeric.length
    ? usableNumeric.reduce(
        (min, p) => ((p.v as number) < min ? (p.v as number) : min),
        usableNumeric[0]?.v as number
      )
    : 0;
  const hasNonZero = usable.some((p) => p.v !== null && Number.isFinite(p.v) && p.v !== 0);
  const mean = usableNumeric.length ? total / usableNumeric.length : 0;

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
  let trimmedWeight = 0;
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
    // The trimmed bucket's weight comes off the same per-bucket accumulator,
    // so it inherits the weighted mean's rules exactly: unreported rows and
    // negative weights never entered `byBucket`, and a reported zero counts.
    if (trimmedBucketT !== null) {
      trimmedWeight = byBucket.get(trimmedBucketT)?.w ?? 0;
    }
  }
  const weightedMean = weightSum > 0 ? weightedTotal / weightSum : null;

  return {
    points: usable,
    total,
    windowTotal,
    trimmedBucketValue,
    trimmedWeight,
    trimmedPartialBucket,
    peak,
    trough,
    hasNonZero,
    mean,
    weightedMean,
    hasValue,
    peakShare: total > 0 ? peak / total : 0,
    granularity: range.granularity,
    isRate,
  };
}

/**
 * The one place a caller-supplied `limit` is interpreted.
 *
 * `undefined`, `NaN` and `+Infinity` mean "no limit" (the historical
 * fall-through for an unusable limit). Everything else is truncated toward
 * zero and floored at `0`: `limit: 0` is a real limit of *zero* rows (with
 * `collapseRest`, a single `__other__` grand total), `-3` behaves as `0`, and
 * `2.5` behaves as `2`. The old `limit ? slice(0, limit) : slice()` treated
 * `0`/`NaN` as no-limit and let a negative limit slice *backwards* — head =
 * all-but-last plus a phantom one-item "1 more" — so the documented limit
 * contract silently inverted at exactly the values a caller picks to show
 * nothing.
 */
function sanitizeLimit(limit: number | undefined): number | undefined {
  if (limit === undefined || Number.isNaN(limit) || limit === Number.POSITIVE_INFINITY) {
    return undefined;
  }
  return Math.max(0, Math.trunc(limit));
}

/**
 * Folds a full (uncollapsed, value-sorted) ranking down to a bar limit: the
 * first `limit` rows verbatim, plus — when `collapseRest` and a tail remains —
 * one `__other__` row summing the tail. This is the single owner of the fold
 * semantics `buildRanked` uses, exported so a caller that needs both the full
 * ranking (a donut) and a capped one (bars) aggregates the rows *once* and
 * derives the bars here, instead of running the whole aggregation twice to
 * slice the same sorted totals differently.
 *
 * `limit` follows {@link sanitizeLimit}'s contract (see {@link buildRanked}):
 * `0` collapses everything into the single `__other__` (or yields `[]` with
 * `collapseRest: false`), negatives behave as `0`, fractions truncate.
 */
export function collapseRanked(
  items: readonly RankedItem[],
  limit: number | undefined,
  collapseRest = true
): RankedItem[] {
  const cap = sanitizeLimit(limit);
  if (cap === undefined) return [...items];
  const head = items.slice(0, cap);
  const tail = items.slice(cap);
  if (!collapseRest || tail.length === 0) return [...head];

  const grandTotal = items.reduce((sum, item) => sum + Math.max(0, item.value), 0);
  const hasShare = grandTotal > 0;
  const restValue = tail.reduce((s, item) => s + item.value, 0);
  const restRequests = tail.reduce((s, item) => s + item.requestCount, 0);
  const restTokens = tail.reduce((s, item) => s + item.tokens, 0);
  return [
    ...head,
    {
      key: '__other__',
      label: `Other · ${tail.length} more`,
      value: restValue,
      share: restValue > 0 && grandTotal > 0 ? restValue / grandTotal : 0,
      hasShare: restValue > 0 ? hasShare : false,
      requestCount: restRequests,
      tokens: restTokens,
    },
  ];
}

/** Invisibles a raw-key label can hide behind: ZWSP/ZWNJ/ZWJ, WORD JOINER, VS16. */
const API_KEY_LABEL_INVISIBLE_RE = /[\u200B-\u200D\u2060\uFE0F]/gu;

/**
 * Masks an apiKey label that *is* the raw key, centrally in `buildRanked` so
 * every consumer (bars today, any future donut key wiring) is safe by
 * construction. With no label column `readDimensionLabel` falls back to the
 * raw id itself, so `label === key` (after stripping the invisibles above —
 * a hash interleaved with ZWJ/VS16 must still compare equal and still mask)
 * is the fallback signal. A 64-hex hash keeps its last four characters; a
 * numeric/short id emits a plain mask, because a last-4 suffix on a short id
 * exposes nearly all of it. Server-supplied names (`api_key_id_label`) never
 * equal the key, so they pass through untouched.
 */
function maskApiKeyLabel(key: string, label: string): string {
  const cleanLabel = label.replace(API_KEY_LABEL_INVISIBLE_RE, '');
  const cleanKey = key.replace(API_KEY_LABEL_INVISIBLE_RE, '');
  if (cleanLabel !== cleanKey) return label;
  if (/^[a-f0-9]{64}$/i.test(cleanLabel)) {
    return `Key ••••${cleanLabel.slice(-4)}`;
  }
  return 'Key ••••';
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
    /**
     * Rows kept before the folded remainder. Sanitised once by
     * `sanitizeLimit`: `undefined`/`NaN`/`+Infinity` = no limit, `0` (or any
     * negative) = no rows kept, fractions truncate. See `collapseRanked`.
     */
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
    const rawKey = readIdentifierString(row, dimension);
    const key = rawKey ?? 'unknown';
    const label = readDimensionLabel(row, dimension, rawKey);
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

  const full: RankedItem[] = sorted.map(([key, v]) => ({
    key,
    // Central apiKey mask, applied here — after aggregation and label repair
    // — so a sibling row's real name can still upgrade a raw-id fallback,
    // and no consumer of this ranking can ever render the raw key.
    label: dimension === DIMENSIONS.apiKey ? maskApiKeyLabel(key, v.label) : v.label,
    value: v.value,
    share: v.value > 0 && grandTotal > 0 ? v.value / grandTotal : 0,
    hasShare: v.value < 0 ? false : hasShare,
    requestCount: v.requestCount,
    tokens: v.tokens,
  }));

  // One fold implementation, shared with callers who derive a capped ranking
  // from a full one (see `collapseRanked`). `limit` is sanitised there:
  // `0`/negative/fractional limits mean what they say, never "no limit".
  return collapseRanked(full, limit, collapseRest);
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
 * The points a shape/trend/peak judgement may use: measured buckets only.
 *
 * For a rate series that means dropping the `null`/`reported: false` buckets
 * — a quiet hour has no latency, and feeding its fabricated `0` into a
 * caption produced "Intermittent · Trending down" for a single active day
 * followed by silence. For an additive series every bucket is a measurement
 * (an absent bucket really is `0`), so nothing is dropped. Hand-built legacy
 * points carry no `reported` flag and a numeric `v`, so they are all kept.
 * Returns the *original* point objects paired with their numeric value.
 */
function numericPoints(series: Series): { point: SeriesPoint; v: number }[] {
  const out: { point: SeriesPoint; v: number }[] = [];
  for (const point of series.points) {
    if (point.v === null) continue;
    if (series.isRate && point.reported === false) continue;
    out.push({ point, v: point.v });
  }
  return out;
}

/**
 * Chart-ready values aligned with `series.points`: a measured number per
 * bucket, or `null` where a rate bucket was never measured. Timestamps are
 * never removed — filtering the points instead would compress the time axis
 * and imply the quiet periods did not exist. Callers hand this straight to a
 * chart that breaks its path at `null`s (and renders `—` for a scrubbed
 * `null` bucket) instead of plotting a fabricated `0 ms`.
 */
export function plottableValues(series: Series): (number | null)[] {
  return series.points.map((p) =>
    p.v === null || (series.isRate && p.reported === false) ? null : p.v
  );
}

/**
 * The measured points of a series, in time order — the subset a caption may
 * describe. For additive series this is every point; for a rate series it is
 * the reported buckets only (their timestamps are their own, so a shape word
 * never claims the gaps were measurements).
 */
export function reportedPoints(series: Series): SeriesPoint[] {
  return numericPoints(series).map((n) => n.point);
}

/**
 * A plain-language label for the shape of a series, used to caption charts.
 * Deliberately descriptive rather than analytical: "Steady" and "Spiky" tell a
 * user something true at a glance; "CV=1.83" tells them nothing.
 *
 * Judged over measured buckets only (see `numericPoints`): on a rate series
 * the unmeasured buckets are absent from every test below, not zeros.
 */
export function describeShape(series: Series): string {
  const measured = numericPoints(series);
  if (measured.length === 0) return 'No data';
  const values = measured.map((n) => n.v);
  const nonZero = values.filter((v) => v !== 0);
  if (nonZero.length === 0) return 'No activity';
  if (values.length === 1) return 'Single point';
  // Every magnitude judgement below is made on magnitudes, so an all-negative
  // window (a credit-adjustment period) is described exactly as its positive
  // mirror would be — `series.peakShare` is 0 by construction there, which
  // used to read as "perfectly steady" whatever the swings.
  const magnitudes = values.map((v) => Math.abs(v));
  const sumAbs = magnitudes.reduce((s, m) => s + m, 0);
  const peakAbs = magnitudes.reduce((max, m) => (m > max ? m : max), 0);
  const peakShare = sumAbs > 0 ? peakAbs / sumAbs : 0;
  const length = values.length;
  const activeShare = nonZero.length / length;

  // Perfectly even — including the two-bucket [10, 10] whose peakShare of 0.5
  // used to be called "Peaky" because the peak test ran first.
  if (values.every((v) => v === values[0])) return 'Steady';

  // A monotonic ramp is not "Mixed", and a gentle one is not "Steady" either:
  // [1..10] (CV ≈ 0.52, just over the near-even gate below) used to fall
  // through to 'Mixed' beside its own "Trending up" verdict, and [8..12]
  // cleared the gate as 'Steady · Trending up'. Both pairs fought on one
  // line. So: a mostly-active, non-peaky series that moves only one way —
  // and whose trend verdict agrees with that direction — is 'Building' /
  // 'Fading'. The peakShare/activeShare gates keep the spike labels intact
  // for a monotonic series that ends in one dominant bucket ([1,1,1,1,100]
  // is a spike that happens to ascend, and is still captioned as one).
  if (length >= 4 && activeShare >= 0.8 && peakShare <= 0.35) {
    const nonDecreasing = values.every((v, i) => i === 0 || v >= (values[i - 1] as number));
    const nonIncreasing = values.every((v, i) => i === 0 || v <= (values[i - 1] as number));
    const trend = trendDirection(series);
    if (nonDecreasing && trend === 'up') return 'Building';
    if (nonIncreasing && trend === 'down') return 'Fading';
  }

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

/**
 * Peak bucket, for a "busiest moment" caption. Judged over measured buckets
 * only, so an unmeasured rate bucket is never the peak.
 *
 * With `formatValue`, the peak is the *first* bucket attaining the maximum
 * *as displayed*: buckets whose raw values differ below the formatter's
 * precision (sub-cent spend that both print as `$10.00`) tie on screen, and
 * singling out the raw maximum's later day would name a busiest day the
 * displayed figures do not support. Without a formatter the raw maximum
 * wins, earliest on a raw tie — and callers that name a single day should
 * check {@link peakTieCount} first.
 */
export function peakPoint(
  series: Series,
  formatValue?: (value: number) => string
): SeriesPoint | null {
  const measured = numericPoints(series);
  if (measured.length === 0) return null;
  let best = measured[0] as { point: SeriesPoint; v: number };
  for (const n of measured) {
    if (n.v > best.v) best = n;
  }
  if (!formatValue) return best.point;
  const peakKey = formatValue(best.v);
  const firstDisplayed = measured.find((n) => formatValue(n.v) === peakKey);
  return firstDisplayed ? firstDisplayed.point : best.point;
}

/**
 * How many measured buckets share the peak *as displayed* — by
 * `formatValue(v)` equality when a formatter is given (so sub-cent buckets
 * that print identically still tie), by raw equality otherwise. `1` means a
 * genuinely unique peak day; anything more (including an all-equal series)
 * must not be captioned as "peak … on &lt;one date&gt;".
 */
export function peakTieCount(series: Series, formatValue?: (value: number) => string): number {
  const peak = peakPoint(series, formatValue);
  if (!peak || peak.v === null) return 0;
  const peakKey = formatValue ? formatValue(peak.v) : null;
  let count = 0;
  for (const n of numericPoints(series)) {
    if (formatValue ? formatValue(n.v) === peakKey : n.v === peak.v) count += 1;
  }
  return count;
}

/** The peak bucket plus whether the displayed peak is tied across buckets. */
export interface PeakInfo {
  point: SeriesPoint | null;
  /** Buckets sharing the displayed peak (see {@link peakTieCount}). */
  tieCount: number;
  /** True when more than one measured bucket attains the displayed peak. */
  isTied: boolean;
}

/** {@link peakPoint} and {@link peakTieCount} in one pass over the peak. */
export function peakInfo(series: Series, formatValue?: (value: number) => string): PeakInfo {
  const point = peakPoint(series, formatValue);
  const tieCount = point ? peakTieCount(series, formatValue) : 0;
  return { point, tieCount, isTied: tieCount > 1 };
}

/**
 * Direction between the first and second halves, judged over measured
 * buckets only (a rate series' unmeasured buckets are not zeros here either).
 *
 * The halves are compared as *per-bucket means*, not sums: on odd-length
 * series the second half has one bucket more, and comparing sums compared a
 * longer period against a shorter one — constant 7×10 read "up" (30 vs 40)
 * and a 25%-per-day decline with equal sums read "flat". 7D always has 7
 * points and 90D 12–13, so this was the common case, not an edge.
 */
export function trendDirection(series: Series): 'up' | 'down' | 'flat' {
  const measured = numericPoints(series);
  if (measured.length < 2) return 'flat';
  const half = Math.floor(measured.length / 2);
  const firstMean = measured.slice(0, half).reduce((s, p) => s + p.v, 0) / half;
  const secondMean = measured.slice(half).reduce((s, p) => s + p.v, 0) / (measured.length - half);
  if (firstMean === 0 && secondMean === 0) return 'flat';
  // Zero-first sign path, unchanged: with no first-half base the verdict is
  // the sign of where the series went.
  if (firstMean === 0) return secondMean > 0 ? 'up' : 'down';
  // Divide by |firstMean|, exactly as `percentChange` divides by |previous|:
  // a signed denominator inverts the verdict whenever the first half is
  // negative — a rise from a credit-adjustment bucket into positive
  // territory computed a large negative ratio ("down"), and a deepening
  // negative computed a positive one ("up").
  const ratio = (secondMean - firstMean) / Math.abs(firstMean);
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
