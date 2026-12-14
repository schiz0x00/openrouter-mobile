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
  isNotReportedLabel,
  parseBucket,
  readDimensionLabel,
  readIdentifierString,
  readNumber,
  readNumberOrZero,
  type AnalyticsRow,
  type DimensionName,
} from './rows';

/**
 * Saturating accumulation, mirroring `summary.ts`: individual huge-but-finite
 * reported values render fine (the formatters switch to exponential
 * notation), but an unchecked sum of two `1e308` rows overflows to
 * `Infinity`, which every formatter dashes — reading as "not reported" for a
 * value that very much was. Clamping each accumulation at `±Number.MAX_VALUE`
 * keeps the magnitude renderable instead of erasing it.
 */
function saturate(value: number): number {
  return Number.isNaN(value)
    ? value
    : Math.min(Number.MAX_VALUE, Math.max(-Number.MAX_VALUE, value));
}

function saturatedAdd(a: number, b: number): number {
  return saturate(a + b);
}

/**
 * Floors a finished count (requests/tokens) at exposure: counts are never
 * negative, but accumulation stays signed above so offsetting corrections
 * within an item net before the floor applies. Spend (`value`) is not floored.
 */
function floorCount(v: number): number {
  return Math.max(0, saturate(v));
}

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
  /**
   * The reportable token total for this item: the prompt + completion sum
   * when *both* halves were reported for this item (mirroring
   * `summarizeRows`' `hasTokens` rule), else the server-reported total sum
   * (`tokens_total`/`total_tokens`) when any row carried one, else `0` —
   * unavailable, in the same way `hasShare: false` makes `share: 0` read as
   * "undefined", never as a measured zero. Half a measurement (a
   * prompt-only item with no reported total) must not be presented as a
   * total, so it carries `tokens: 0`. Whether `tokens` may be shown at all
   * is what {@link RankedItem.totalTokens} answers (`null` = no total);
   * `hasTokens` stays the narrower both-halves flag consumers have gated
   * on. `undefined` on hand-built legacy items means "assumed reported";
   * items built by {@link buildRanked} always carry it.
   */
  tokens: number;
  hasTokens?: boolean;
  /**
   * The reportable token total (`tokens` above), or `null` when no total
   * exists for this item — neither both halves nor a server-reported total
   * was carried. `null`/absent-unflagged means "no total to show", never a
   * measured zero (a measured zero is `0`). Absent on hand-built legacy
   * items, where the total falls back to `tokens` when `hasTokens` is not
   * flagged false (see `collapseRanked`'s fold rule).
   */
  totalTokens?: number | null;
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
 * is not an average — and the plotted point for a rate bucket is that same
 * per-bucket weighted average (or the mean of the bucket's reported values
 * when no positive weight exists), never the sum `fillTimeBuckets` produces
 * for additive metrics.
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
    /**
     * For count metrics only (e.g. requests): floor each bucket's final summed
     * value at `0` (rows within a bucket still net first). A negative bucket
     * count is impossible; spend stays signed and must not pass this.
     */
    nonNegative?: boolean;
  }
): Series {
  const { valueColumn, range } = options;
  const step = granularityToMs(range.granularity);

  const collected: { bucketStart: Date; value: number; weight: number; reported: boolean }[] = [];
  let hasValue = false;

  for (const row of rows) {
    // Defence in depth for a *direct* call: schema-parsed rows are already
    // guarded by `findBucketColumn` in `rows.ts`, but a caller handing this
    // the raw array can include a `null` (or other non-object) entry, and
    // `row[bucketColumn]` on it would throw. A non-object row carries no
    // bucket and no value — skip it like any other unplaceable row.
    if (row === null || typeof row !== 'object') continue;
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

  // Per-bucket rate accumulation, shared by the plotted points below and the
  // weighted mean further down. `fillTimeBuckets` *sums* a bucket's rows,
  // which is right for additive metrics and wrong for a rate: two rows
  // (100 ms × 10 requests) + (300 ms × 30) in one bucket summed to a plotted
  // 400 ms point while the weighted headline on the same screen correctly
  // said 250 ms — chart peak, scrub readout and shape all disagreed with the
  // headline by construction. So a rate point is derived here instead:
  // the request-weighted average when the bucket has positive total weight,
  // else the plain mean of the bucket's eligible reported values.
  //
  // Eligibility mirrors the weighted mean exactly: unreported rows never
  // enter either accumulator, and a negative weight (a corrupt accounting
  // correction, not an observation count) is skipped — admitting it let a
  // (200 ms × −5) row cancel a (100 ms × 10) one into a confident "0 ms", and
  // left it adding its raw value into the plotted point. A bucket whose only
  // reported rows carry negative weights has no eligible value at all: its
  // point stays `null` (reported, but unplottable) rather than plotting the
  // corrupt row. A reported `0` still counts in both accumulators.
  // Both accumulators run in *scaled* units. The raw forms overflow on
  // schema-admissible finite inputs: `1e308 * 1e308` for the weighted term
  // is `Infinity` (an `Infinity / Infinity` point reads back as `NaN`), and
  // two `1e308` values in one bucket sum to `Infinity` for the plain mean.
  // Dividing every value by the largest eligible magnitude and every weight
  // by the largest eligible weight bounds each scaled term at `1`, so the
  // sums cannot overflow at any row count a response can carry — and a
  // weighted mean or plain mean is scale-invariant, so un-scaling the
  // ratio (`Vmax * scaledV / scaledW`, `Vmax * scaledSum / count`) returns
  // the same figure the raw arithmetic would have, finite. Saturating the
  // raw product instead would not: `1e308 * 1e308` clamped to
  // `Number.MAX_VALUE` beside the true `1e308`-scale terms mis-weights the
  // average by orders of magnitude.
  let valueMax = 0;
  let weightMax = 0;
  if (isRate || options.weightColumn !== undefined) {
    for (const row of collected) {
      if (!row.reported) continue;
      if (options.weightColumn !== undefined && row.weight < 0) continue;
      valueMax = Math.max(valueMax, Math.abs(row.value));
      weightMax = Math.max(weightMax, row.weight);
    }
  }
  const weightedByBucket = new Map<number, { scaledV: number; scaledW: number; w: number }>();
  const meanByBucket = new Map<number, { scaledSum: number; count: number }>();
  if (isRate || options.weightColumn !== undefined) {
    for (const row of collected) {
      if (!row.reported) continue;
      if (options.weightColumn !== undefined && row.weight < 0) continue;
      const t = bucketKey(range.start, range.granularity, row.bucketStart);
      const scaledValue = valueMax > 0 ? row.value / valueMax : 0;
      const scaledWeight = weightMax > 0 ? row.weight / weightMax : 0;
      const acc = weightedByBucket.get(t);
      if (acc) {
        acc.scaledV += scaledValue * scaledWeight;
        acc.scaledW += scaledWeight;
        acc.w = saturatedAdd(acc.w, row.weight);
      } else {
        weightedByBucket.set(t, {
          scaledV: scaledValue * scaledWeight,
          scaledW: scaledWeight,
          w: row.weight,
        });
      }
      const meanAcc = meanByBucket.get(t);
      if (meanAcc) {
        meanAcc.scaledSum += scaledValue;
        meanAcc.count += 1;
      } else {
        meanByBucket.set(t, { scaledSum: scaledValue, count: 1 });
      }
    }
  }

  const points: SeriesPoint[] = filled.map((b) => {
    const t = b.bucketStart.getTime();
    const reported = reportedBuckets.has(t);
    // Rate metric, nothing measured: `null`, with the timestamp retained so
    // the axis keeps its true spacing and the chart can break its path at the
    // gap. Additive metrics keep the zero-fill — a quiet day really spent 0
    // (and the additive bucket value is the sum, as before).
    // Saturating here keeps a bucket of two `1e308` rows finite (at
    // `Number.MAX_VALUE`) whatever the fill path produced — `fillTimeBuckets`
    // sums raw and can hand back `Infinity`, and an `Infinity` point plots
    // as a gap and formats as a dash.
    if (!isRate)
      return {
        t,
        v: options.nonNegative ? Math.max(0, saturate(b.value)) : saturate(b.value),
        reported,
      };
    if (!reported) return { t, v: null, reported };
    const acc = weightedByBucket.get(t);
    if (acc && acc.w > 0) {
      return { t, v: saturate(valueMax * (acc.scaledV / acc.scaledW)), reported };
    }
    const meanAcc = meanByBucket.get(t);
    return {
      t,
      v: meanAcc ? saturate(valueMax * (meanAcc.scaledSum / meanAcc.count)) : null,
      reported,
    };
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
  // Saturating sums: two `1e308` buckets otherwise total to `Infinity`,
  // which `formatMoney` dashes — reading as "not reported" beside a
  // saturated headline from `summarizeRows` over the same rows.
  const windowTotal = points.reduce((sum, p) => saturatedAdd(sum, numericValue(p)), 0);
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

  const total = usable.reduce((sum, p) => saturatedAdd(sum, numericValue(p)), 0);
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
  // The mean is computed in scaled units too: dividing the *saturated*
  // total by the count would report `Number.MAX_VALUE / n` for two
  // `1e308` buckets — half the true mean at `n = 2` — while the scaled
  // sum recovers `1e308` exactly. A mean is scale-invariant, so the
  // scaling changes nothing at ordinary magnitudes.
  const meanScale = usableNumeric.reduce((m, p) => Math.max(m, Math.abs(p.v as number)), 0);
  let mean = 0;
  let peakShare = 0;
  if (usableNumeric.length && meanScale > 0) {
    const scaledTotal = usableNumeric.reduce((s, p) => s + (p.v as number) / meanScale, 0);
    mean = saturate(meanScale * (scaledTotal / usableNumeric.length));
    // `peakShare` from the same scaled total: `peak / total` over the
    // saturated total would read `1e308 / Number.MAX_VALUE ≈ 0.555` for
    // two equal huge buckets instead of `0.5`.
    if (scaledTotal > 0) peakShare = peak / meanScale / scaledTotal;
  }

  // The weighted mean reads back off the per-bucket accumulator built above
  // (keyed by `bucketKey`, the same anchoring `fillTimeBuckets` used, so a
  // row at `T06:30:00Z` lands in the `T00:00:00Z` plot bucket it belongs to),
  // restricted to the surviving points — a trailing partial bucket
  // contributes neither its value nor its weight. Its `trimmedBucketValue`
  // likewise comes from the rate-corrected point, so a multi-row trimmed
  // bucket reports its weighted average, not the sum of its rows.
  // Summed in the same scaled units the per-bucket accumulator was built
  // in, then un-scaled once: the raw `weightedTotal / weightSum` pair
  // overflowed together (`Infinity / Infinity = NaN`) on huge-but-finite
  // latency × request rows.
  let scaledWeightedTotal = 0;
  let scaledWeightSum = 0;
  let trimmedWeight = 0;
  if (options.weightColumn) {
    for (const p of usable) {
      const acc = weightedByBucket.get(p.t);
      if (acc) {
        scaledWeightedTotal += acc.scaledV;
        scaledWeightSum += acc.scaledW;
      }
    }
    // The trimmed bucket's weight comes off the same per-bucket accumulator,
    // so it inherits the weighted mean's rules exactly: unreported rows and
    // negative weights never entered it, and a reported zero counts.
    if (trimmedBucketT !== null) {
      trimmedWeight = weightedByBucket.get(trimmedBucketT)?.w ?? 0;
    }
  }
  const weightedMean =
    scaledWeightSum > 0 ? saturate(valueMax * (scaledWeightedTotal / scaledWeightSum)) : null;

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
    peakShare,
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
  const headItems = items.slice(0, cap);
  const tail = items.slice(cap);
  if (!collapseRest || tail.length === 0) return [...headItems];

  // A real group literally named `__other__` collides with the folded-tail
  // sentinel appended below: two items would share one React key, and the
  // real group would be treated as the aggregate (mirrors
  // `repairOtherCollision` in `summarizeActivity`). Rename only that group,
  // and only when a tail will actually fold in this list — its label is
  // unchanged. `assigned` also keeps a real `__other__#name` group from
  // being collided with, and a second real `__other__` (hand-built input)
  // from re-taking the first renamed key.
  const assignedKeys = new Set(headItems.map((item) => item.key));
  const head = headItems.map((item) => {
    if (item.key !== '__other__') return item;
    let renamed = '__other__#name';
    while (assignedKeys.has(renamed)) renamed += '#name';
    assignedKeys.delete('__other__');
    assignedKeys.add(renamed);
    return { ...item, key: renamed };
  });

  // Shares are computed in scaled units: the raw grand total of two
  // `1e308` items is `Infinity`, so every share divided by it read a
  // confident `0` beside the largest bars. Scaling each positive value
  // by the largest one keeps the scaled total (and the tail's scaled
  // share below) finite and the ratios exact at every magnitude.
  const positiveMax = items.reduce(
    (m, item) => (Number.isFinite(item.value) && item.value > m ? item.value : m),
    0
  );
  const scaledGrandTotal =
    positiveMax > 0
      ? items.reduce(
          (s, item) =>
            s + (Number.isFinite(item.value) && item.value > 0 ? item.value / positiveMax : 0),
          0
        )
      : 0;
  const hasShare = scaledGrandTotal > 0;
  const restValue = tail.reduce((s, item) => saturatedAdd(s, item.value), 0);
  const restRequests = tail.reduce((s, item) => saturatedAdd(s, item.requestCount), 0);
  // The folded token figure is only a total when every folded item's token
  // figure is one. A legacy item with no `hasTokens` flag is assumed
  // reported (the `SeriesPoint.reported` convention); a flagged-half item
  // makes the fold unavailable (`0` + `hasTokens: false`), never a partial
  // sum presented as the tail's total.
  const restHasTokens = tail.every((item) => item.hasTokens ?? true);
  const restTokensRaw = tail.reduce((s, item) => saturatedAdd(s, item.tokens), 0);
  // The folded reportable total (`totalTokens`), gated more loosely than
  // `tokens`/`hasTokens`: an item is reportable when it carries an explicit
  // total (both-halves sum or server-reported total — either way
  // `totalTokens` is set by `buildRanked`), falling back for legacy items
  // without the field to `tokens` when `hasTokens` is not flagged false.
  // The fold exists only when *every* tail item is reportable — one item
  // with no total makes the tail's total unavailable (`null`), never a
  // partial sum presented as the tail's total.
  const tailTotals = tail.map(
    (item) => item.totalTokens ?? ((item.hasTokens ?? true) ? item.tokens : null)
  );
  const restTotalTokens = tailTotals.every((t) => t !== null)
    ? floorCount(tailTotals.reduce((s, t) => saturatedAdd(s, t as number), 0))
    : null;
  // The tail's share in the same scaled units as `scaledGrandTotal`
  // (negatives included, mirroring `restValue`'s own sum).
  const scaledRestTotal =
    positiveMax > 0
      ? tail.reduce(
          (s, item) => s + (Number.isFinite(item.value) ? item.value / positiveMax : 0),
          0
        )
      : 0;
  return [
    ...head,
    {
      key: '__other__',
      label: `Other · ${tail.length} more`,
      value: restValue,
      share: restValue > 0 && scaledGrandTotal > 0 ? scaledRestTotal / scaledGrandTotal : 0,
      hasShare: restValue > 0 ? hasShare : false,
      requestCount: floorCount(restRequests),
      tokens: restHasTokens ? floorCount(restTokensRaw) : 0,
      hasTokens: restHasTokens,
      totalTokens: restTotalTokens,
    },
  ];
}

/**
 * Comparison copies for the raw-key mask below, built by *keeping* a
 * fixed alphabet rather than stripping an enumerated one — never applied
 * to a label that is passed through. Normalisation runs on the copy only
 * (decompose, drop combining marks, then NFKC — see
 * {@link decomposedApiKeyText}), so fullwidth hex letters/digits and
 * separators fold to their ASCII forms.
 *
 * The previous strip set enumerated separators (`-`, `_`, `.`, `/`, `:`,
 * whitespace and the identifier invisibles) and let any separator outside
 * the enumeration through: a hash grouped every eight characters with
 * `\u2022` (bullet), `\u00b7` (middot), `*`, `|`, `,`, `;`, `#`, `[`, an
 * en-dash or an apostrophe — or interleaved with combining marks such as
 * U+0301, which neither strip set removed — kept its separators, so the
 * maximal hex run was one group (< 64) and equality with the key failed:
 * `maskApiKeyLabel` returned the full hash verbatim, rendered and spoken
 * under a caption promising raw ids are masked, and (via the credential
 * store) persisted to the vault profile. The separator alphabet is
 * unbounded Unicode punctuation, so enumeration cannot close it; keeping
 * only `[A-Za-z0-9]` can. Every invisible, combining mark and grouping
 * separator is non-alphanumeric by construction, and a grouped or
 * interleaved hash rejoins into its 64-hex run (whose last four are the
 * genuine hash suffix) in the copy.
 *
 * A second, hex-only copy (`[0-9a-fA-F]` kept) covers the remaining
 * disguise: non-hex letters interleaved *inside* the hash, which break
 * the alphanumeric run but vanish here exactly as separators do. In this
 * copy a whole-label hash is its own 64+ run, and a long (>= 16 hex
 * chars) key appears as a findable substring however decorated. The
 * hex-only copy can in principle brand a rare legitimate name made of
 * 64+ hex letters/digits as raw; that fail-safe direction (masking a
 * name) is the acceptable error for a credential.
 */
const API_KEY_LABEL_NON_ALNUM_RE = /[^A-Za-z0-9]/g;
const API_KEY_LABEL_NON_HEX_RE = /[^0-9a-fA-F]/g;
const API_KEY_LABEL_COMBINING_MARK_RE = /\p{M}/gu;

/**
 * Decompose, drop combining marks, then compatibility-fold: NFKC alone
 * would *compose* `a` + U+0301 into `á`, a non-ASCII letter the alphabet
 * filters below would then drop outright — shrinking the hash copy and
 * breaking the run the mask looks for. Decomposing first keeps the base
 * letter and discards the mark, for interleaved and precomposed forms
 * alike.
 */
function decomposedApiKeyText(value: string): string {
  return value.normalize('NFD').replace(API_KEY_LABEL_COMBINING_MARK_RE, '').normalize('NFKC');
}

function cleanedApiKeyText(value: string): string {
  return decomposedApiKeyText(value).replace(API_KEY_LABEL_NON_ALNUM_RE, '');
}

function hexOnlyApiKeyText(value: string): string {
  return decomposedApiKeyText(value).replace(API_KEY_LABEL_NON_HEX_RE, '');
}

/**
 * The shortest hex-only key copy treated as a *substring* credential: at
 * or above this length, a label whose hex-only copy contains the key's is
 * carrying the key itself, however grouped. Below it (short and numeric
 * ids) only whole-label equality masks — a name that merely contains
 * `482910` must stay a name.
 */
const LONG_KEY_HEX_MIN_LENGTH = 16;

/**
 * The genuine last four (in the label copy's own casing) of a long hex key
 * found inside a label's hex-only copy, or `null` when the key copy is
 * short or absent from the label.
 */
function longHexKeySuffix(hexLabel: string, hexKey: string): string | null {
  if (hexKey.length < LONG_KEY_HEX_MIN_LENGTH) return null;
  const at = hexLabel.toLowerCase().indexOf(hexKey.toLowerCase());
  if (at < 0) return null;
  return hexLabel.slice(at + hexKey.length - 4, at + hexKey.length);
}

/**
 * A run of at least 64 hex characters inside a cleaned label: the raw-hash
 * shape *wherever it sits*, not only as the whole label. The maximal run
 * (`{64,}`, greedy) is what matters — a word affixed to the hash
 * (`prod <hash>`, `<hash> prod`, `key:<hash>`, `sk-or-v1-<hash>`) or an
 * over-long 65+ hex string still contains the run, and the run's own last
 * four are the mask suffix: never `label.slice(-4)`, which a trailing word
 * affix would hijack (`<hash> prod` would mask to `Key ....prod`).
 */
const RAW_HASH_RUN_RE = /[a-f0-9]{64,}/i;

function rawHashRun(cleanLabel: string): string | null {
  const match = RAW_HASH_RUN_RE.exec(cleanLabel);
  return match ? match[0] : null;
}

/**
 * True when a label carries a raw key in disguise: in either comparison
 * copy it contains a 64+-hex run anywhere (any case, grouped with any
 * separator, interleaved with invisibles, combining marks or non-hex
 * letters, or with a word affixed — regardless of what the key itself
 * is), or its hex-only copy contains a long (>= 16 hex chars) key copy,
 * or it equals the cleaned key (case-insensitively, so an upper-case hash
 * still matches a lower-case key). Shared by the mask and by
 * `buildRanked`'s label repair, where a decorated raw id must count as
 * the fallback label it is, not as a real name. The substring clause is
 * deliberately length-gated: a short numeric id appearing inside a
 * legitimate name (`Project 482910 backup`) must not brand that name raw
 * — only whole-label equality does that, so short ids used as their own
 * label still mask plainly while names merely containing the digits pass
 * through.
 */
export function isRawApiKeyLabel(key: string, label: string): boolean {
  const cleanLabel = cleanedApiKeyText(label);
  if (rawHashRun(cleanLabel) !== null) return true;
  const hexLabel = hexOnlyApiKeyText(label);
  if (rawHashRun(hexLabel) !== null) return true;
  if (longHexKeySuffix(hexLabel, hexOnlyApiKeyText(key)) !== null) return true;
  const cleanKey = cleanedApiKeyText(key);
  return cleanKey.length > 0 && cleanLabel.toLowerCase() === cleanKey.toLowerCase();
}

/**
 * Masks an apiKey label that *is* the raw key, centrally in `buildRanked` so
 * every consumer (bars today, any future donut key wiring) is safe by
 * construction. The credential store (`state/credential.ts`) also runs every
 * to-be-persisted profile label through it, so a raw hash the server returns
 * as a key's label never reaches the vault profile. The mask is
 * unconditional, not equality-gated: a cleaned label containing a 64+-hex
 * run masks to the run's last four characters whatever the key is (the
 * hash can arrive via the `api_key_id_label` column on a numeric-id key,
 * upper-cased, grouped with any separator, interleaved with invisibles or
 * combining marks, or with a word affixed to it). The alphanumeric run is
 * tried first because its last four are the hash's own even with a word
 * affixed; only when non-hex letters interleaved inside the hash break
 * that run do the hex-only clauses fire — a long key found in the
 * hex-only copy masks to the key's genuine last four, and a bare hex-only
 * run masks to its own last four. Otherwise a cleaned label equal to the
 * cleaned key masks plainly, because a last-4 suffix on a short/numeric
 * id exposes nearly all of it. Server-supplied names that neither contain
 * a hash run nor equal the key pass through untouched — including names
 * that merely contain a short numeric id as a substring.
 */
export function maskApiKeyLabel(key: string, label: string): string {
  const cleanLabel = cleanedApiKeyText(label);
  const run = rawHashRun(cleanLabel);
  if (run !== null) {
    return `Key ••••${run.slice(-4)}`;
  }
  const hexLabel = hexOnlyApiKeyText(label);
  const keySuffix = longHexKeySuffix(hexLabel, hexOnlyApiKeyText(key));
  if (keySuffix !== null) {
    return `Key ••••${keySuffix}`;
  }
  const hexRun = rawHashRun(hexLabel);
  if (hexRun !== null) {
    return `Key ••••${hexRun.slice(-4)}`;
  }
  const cleanKey = cleanedApiKeyText(key);
  if (cleanKey.length > 0 && cleanLabel.toLowerCase() === cleanKey.toLowerCase()) {
    return 'Key ••••';
  }
  return label;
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
    {
      label: string;
      value: number;
      requestCount: number;
      tokens: number;
      promptReported: boolean;
      completionReported: boolean;
      /** Any row for this item carried a server-reported `tokens_total`/`total_tokens`. */
      totalReported: boolean;
      /** Saturated sum of the server-reported totals (meaningful only when `totalReported`). */
      totalSum: number;
    }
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
    // Presence is read with `readNumber` (`null`, not `0`, for absent) and a
    // `??` chain, not `||`: a reported `tokens_prompt: 0` is a measurement
    // and must win over a stale `prompt_tokens`, exactly as `summarizeRows`
    // already treats it — and presence is what decides, per item, whether
    // the summed halves may be presented as a token total at all. A
    // prompt-only item (the query asked only for `tokens_prompt`) summed to
    // a prompt-only figure dressed as a total: its ranked detail understated
    // tokens by the entire completion share, and a zero-spend section could
    // rank "by tokens" on half a measurement. Mirroring `summarizeRows`'
    // `hasTokens` and `adaptRows`' both-halves rule, each item tracks whether
    // *any* of its rows reported each half; the exposed `tokens` is the sum
    // only when both halves were reported for that item, otherwise `0` with
    // `hasTokens: false` — unless a row carried a server-reported total
    // (`tokens_total`, else its `total_tokens` alias), which is the
    // reportable total for a halves-incomplete item exactly as in
    // `summarizeRows`: `adaptRows` synthesises `tokens_total` only when
    // both halves are present, so a total read here on an incomplete item
    // is the server's own figure, never a partial halves sum dressed as
    // one. `hasTokens` keeps its both-halves meaning regardless.
    const promptTokens = readNumber(row, 'tokens_prompt') ?? readNumber(row, 'prompt_tokens');
    const completionTokens =
      readNumber(row, 'tokens_completion') ?? readNumber(row, 'completion_tokens');
    const tokens = saturatedAdd(promptTokens ?? 0, completionTokens ?? 0);
    const reportedTotal = readNumber(row, 'tokens_total') ?? readNumber(row, 'total_tokens');
    if (existing) {
      // Repair a fallback label: if the first row for this key carried no
      // label column (the per-dimension "not reported" sentinel from
      // `rows.ts` — `'Unknown'` kept for legacy/hand-built labels) or only
      // the raw id, a later sibling row that names the entity upgrades it.
      // A real first label still wins, and a later raw id never downgrades
      // it. For apiKey, a decorated raw hash (the `api_key_id_label` column
      // carrying the hash itself, however disguised) is a fallback label
      // too — it must not block a sibling's real name from repairing it,
      // even though the mask would catch it.
      const isFallback =
        isNotReportedLabel(existing.label) ||
        existing.label === 'Unknown' ||
        existing.label === key ||
        (dimension === DIMENSIONS.apiKey && isRawApiKeyLabel(key, existing.label));
      if (
        isFallback &&
        !isNotReportedLabel(label) &&
        label !== 'Unknown' &&
        label !== existing.label
      ) {
        existing.label = label;
      }
      existing.value = saturatedAdd(existing.value, value);
      existing.requestCount = saturatedAdd(existing.requestCount, requestCount);
      existing.tokens = saturatedAdd(existing.tokens, tokens);
      existing.promptReported = existing.promptReported || promptTokens !== null;
      existing.completionReported = existing.completionReported || completionTokens !== null;
      existing.totalReported = existing.totalReported || reportedTotal !== null;
      existing.totalSum = saturatedAdd(existing.totalSum, reportedTotal ?? 0);
    } else {
      totals.set(key, {
        label,
        value,
        requestCount,
        tokens,
        promptReported: promptTokens !== null,
        completionReported: completionTokens !== null,
        totalReported: reportedTotal !== null,
        totalSum: reportedTotal ?? 0,
      });
    }
  }

  // Scaled units, as in `collapseRanked`: two `1e308` items summed raw
  // total to `Infinity`, and every share divided by it printed a
  // confident `0%` beside the largest bars (`hasShare` stayed true).
  const positiveMax = [...totals.values()].reduce(
    (m, item) => (Number.isFinite(item.value) && item.value > m ? item.value : m),
    0
  );
  const scaledGrandTotal =
    positiveMax > 0
      ? [...totals.values()].reduce(
          (s, item) =>
            s + (Number.isFinite(item.value) && item.value > 0 ? item.value / positiveMax : 0),
          0
        )
      : 0;
  // A share only exists against a positive total. At exactly zero every row
  // used to carry `share: 0` and screens printed "0%" twelve times over a
  // wall of empty tracks — `hasShare` is how a screen knows to suppress the
  // share text (and re-rank by the tie-break metric) instead.
  const hasShare = scaledGrandTotal > 0;
  // Deterministic order, always: value desc, then the caller's tie-break
  // metric desc, then requests desc, then key asc. Array sort stability was
  // previously the only thing deciding the order of an all-zero ranking, so
  // "Chatroom · 4 req" sat above a key with 26,389 requests on insertion
  // order alone while claiming to be ranked.
  // The token figure the ranking may claim: the summed halves when both
  // were reported for the item, else the server-reported total sum when any
  // row carried one, else 0 — the same value `full` exposes as `tokens`, so
  // a "ranked by tokens" tie-break never orders half measurements as
  // totals, while a server-reported total still ranks (and reads) as the
  // total it is. Mirrors `summarizeRows`' reportable total.
  const reportableTokens = (item: {
    tokens: number;
    promptReported: boolean;
    completionReported: boolean;
    totalReported: boolean;
    totalSum: number;
  }): number =>
    item.promptReported && item.completionReported
      ? floorCount(item.tokens)
      : item.totalReported
        ? floorCount(item.totalSum)
        : 0;
  const sorted = [...totals.entries()].sort((a, b) => {
    if (b[1].value !== a[1].value) return b[1].value - a[1].value;
    const aTie = tieBreak === 'tokens' ? reportableTokens(a[1]) : floorCount(a[1].requestCount);
    const bTie = tieBreak === 'tokens' ? reportableTokens(b[1]) : floorCount(b[1].requestCount);
    if (bTie !== aTie) return bTie - aTie;
    const aRequests = floorCount(a[1].requestCount);
    const bRequests = floorCount(b[1].requestCount);
    if (bRequests !== aRequests) return bRequests - aRequests;
    return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
  });

  const full: RankedItem[] = sorted.map(([key, v]) => ({
    key,
    // Central apiKey mask, applied here — after aggregation and label repair
    // — so a sibling row's real name can still upgrade a raw-id fallback,
    // and no consumer of this ranking can ever render the raw key.
    label: dimension === DIMENSIONS.apiKey ? maskApiKeyLabel(key, v.label) : v.label,
    value: v.value,
    share: v.value > 0 && scaledGrandTotal > 0 ? v.value / positiveMax / scaledGrandTotal : 0,
    hasShare: v.value < 0 ? false : hasShare,
    requestCount: floorCount(v.requestCount),
    tokens: reportableTokens(v),
    hasTokens: v.promptReported && v.completionReported,
    // The reportable total: present exactly when `tokens` is one — both
    // halves reported, or a server-reported total was carried — and `null`
    // (no total exists) otherwise. `hasTokens` above intentionally stays
    // the both-halves flag, so a total-only item reads `tokens > 0` with
    // `hasTokens: false` but a non-null `totalTokens`.
    totalTokens:
      (v.promptReported && v.completionReported) || v.totalReported ? reportableTokens(v) : null,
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
  // `1e308 - (-1e308)` overflows to `Infinity` before the division,
  // reporting a confident infinite change for a true ratio of `2`. Only
  // that overflow case takes the scaled path — dividing both operands by
  // the larger magnitude first would perturb ordinary results by an ulp
  // (`700` vs `500` read `0.39999999999999997` instead of `0.4`).
  const diff = current - previous;
  if (Number.isFinite(diff)) return diff / Math.abs(previous);
  const scale = Math.max(Math.abs(current), Math.abs(previous));
  return (current / scale - previous / scale) / Math.abs(previous / scale);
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
  const peakAbs = magnitudes.reduce((max, m) => (m > max ? m : max), 0);
  // In scaled units (`m / peakAbs`): the raw sum of two `1e308` magnitudes
  // is `Infinity`, and `peakAbs / Infinity` read `0` — a perfectly even
  // huge series judged "not peaky" for the overflow alone. The share is
  // scale-invariant, so the scaled form is the same ratio, finite.
  const scaledSumAbs = peakAbs > 0 ? magnitudes.reduce((s, m) => s + m / peakAbs, 0) : 0;
  const peakShare = scaledSumAbs > 0 ? 1 / scaledSumAbs : 0;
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
  if (length >= 4 && activeShare >= 0.8 && peakAbs > 0) {
    // Scaled by `peakAbs` throughout: the raw mean of huge magnitudes
    // overflows to `Infinity` and the variance to `NaN`, so the CV gate
    // silently never fired and a steady huge series fell through to
    // 'Mixed'. CV and the median-vs-peak relation are scale-invariant.
    const scaledNz = magnitudes.filter((m) => m > 0).map((m) => m / peakAbs);
    const scaledMean = scaledNz.reduce((s, m) => s + m, 0) / scaledNz.length;
    const scaledVariance =
      scaledNz.reduce((s, m) => s + (m - scaledMean) ** 2, 0) / scaledNz.length;
    const cv = scaledMean > 0 ? Math.sqrt(scaledVariance) / scaledMean : 0;
    const sorted = magnitudes.map((m) => m / peakAbs).sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const median =
      sorted.length % 2 === 1
        ? (sorted[mid] ?? 0)
        : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
    // The scaled peak is exactly `1`, so this is `peakAbs <= median * 5`
    // in the same units (whose raw form also overflowed: `(1e308 +
    // 1e308) / 2 = Infinity` passed the gate for the wrong reason).
    const sanePeak = median > 0 && 1 <= median * 5;
    if (cv <= 0.5 && sanePeak) return 'Steady';
  }

  if (length >= 4 && peakShare > 0.6) return 'One dominant spike';
  if (activeShare <= 0.5) return 'Intermittent';
  if (length >= 4 && peakShare > 0.35) return 'Peaky';
  return 'Mixed';
}

/** The peak bucket plus whether the displayed peak is tied across buckets. */
export interface PeakInfo {
  point: SeriesPoint | null;
  /** Buckets sharing the displayed peak (see {@link peakTieCount}). */
  tieCount: number;
  /** True when more than one measured bucket attains the displayed peak. */
  isTied: boolean;
}

/**
 * Single-pass core shared by {@link peakPoint}, {@link peakTieCount} and
 * {@link peakInfo}. `peakInfo` used to call `peakPoint` and then
 * `peakTieCount`, which called `peakPoint` again — three scans over the
 * measured points (each rebuilding the `numericPoints` list) and the
 * formatter re-invoked on the peak and on every bucket a second time besides.
 * Usage now calls `peakInfo` once per series+formatter from a memo, so that
 * triple scan was the remaining double-scan on every poll.
 *
 * One loop over `series.points` (skipping exactly the buckets
 * `numericPoints` skips) tracks the raw maximum. With a formatter, the
 * displayed peak key is only known once that maximum is found, so the loop
 * also records, per formatted string, its first point and count — the raw
 * maximum's own formatted string (computed once, when its bucket was
 * visited) selects the entry afterwards. Each measured bucket is formatted
 * exactly once; without a formatter, raw ties are counted in the same loop.
 */
function computePeakInfo(series: Series, formatValue?: (value: number) => string): PeakInfo {
  let bestPoint: SeriesPoint | null = null;
  let bestValue = 0;
  let bestFormatted: string | null = null;
  let rawTieCount = 0;
  const displayed = formatValue ? new Map<string, { point: SeriesPoint; count: number }>() : null;

  for (const point of series.points) {
    const v = point.v;
    if (v === null) continue;
    if (series.isRate && point.reported === false) continue;
    const formatted = formatValue ? formatValue(v) : null;
    if (displayed && formatted !== null) {
      const entry = displayed.get(formatted);
      if (entry) entry.count += 1;
      else displayed.set(formatted, { point, count: 1 });
    }
    if (bestPoint === null || v > bestValue) {
      bestPoint = point;
      bestValue = v;
      bestFormatted = formatted;
      // `NaN` never equals itself, so a NaN-led series ties with nothing —
      // the raw-equality count the old three-function chain produced.
      rawTieCount = Number.isNaN(v) ? 0 : 1;
    } else if (v === bestValue) {
      rawTieCount += 1;
    }
  }

  if (bestPoint === null) return { point: null, tieCount: 0, isTied: false };
  if (displayed && bestFormatted !== null) {
    const entry = displayed.get(bestFormatted);
    if (entry) return { point: entry.point, tieCount: entry.count, isTied: entry.count > 1 };
  }
  return { point: bestPoint, tieCount: rawTieCount, isTied: rawTieCount > 1 };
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
  return computePeakInfo(series, formatValue).point;
}

/**
 * How many measured buckets share the peak *as displayed* — by
 * `formatValue(v)` equality when a formatter is given (so sub-cent buckets
 * that print identically still tie), by raw equality otherwise. `1` means a
 * genuinely unique peak day; anything more (including an all-equal series)
 * must not be captioned as "peak … on &lt;one date&gt;".
 */
export function peakTieCount(series: Series, formatValue?: (value: number) => string): number {
  return computePeakInfo(series, formatValue).tieCount;
}

/** {@link peakPoint} and {@link peakTieCount} in one pass over the peak. */
export function peakInfo(series: Series, formatValue?: (value: number) => string): PeakInfo {
  return computePeakInfo(series, formatValue);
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
  // Scaled by the largest magnitude: the raw half-sums of `1e308` buckets
  // overflow to `Infinity`, and `Infinity / Infinity` below read `NaN` —
  // a falling huge series judged 'flat'. Both means scale by the same
  // positive factor, so every verdict below is unchanged.
  const scale = measured.reduce((m, p) => Math.max(m, Math.abs(p.v)), 0);
  const scaledValue = (p: { v: number }): number => (scale > 0 ? p.v / scale : 0);
  const firstMean = measured.slice(0, half).reduce((s, p) => s + scaledValue(p), 0) / half;
  const secondMean =
    measured.slice(half).reduce((s, p) => s + scaledValue(p), 0) / (measured.length - half);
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
