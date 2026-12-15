/**
 * Analytics rows → chart-ready data: a dense gap-free `Series` for line/area
 * charts and a sorted, share-annotated `RankedItem[]` for bars/donuts. Pure;
 * defensive about truncated or partial responses.
 */

import { bucketKey, fillTimeBuckets, granularityToMs, type TimeRange } from '../format/dates';
import { saturate, saturatedAdd } from '../format/numbers';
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

/** Floors a finished count at 0. Accumulation stays signed so corrections net first; spend is never floored. */
function floorCount(v: number): number {
  return Math.max(0, saturate(v));
}

export interface SeriesPoint {
  /** Bucket start (epoch ms). Kept even for an unmeasured rate bucket so the time axis is never compressed. */
  t: number;
  /** Additive empty bucket: true `0`. Rate unreported bucket: `null` (absence, never a fabricated `0`); a reported `0` stays `0`. */
  v: number | null;
  /** At least one row in this bucket reported the metric. `undefined` on hand-built points means "assumed reported"; `buildTimeSeries` always sets it. */
  reported?: boolean;
}

export interface Series {
  points: SeriesPoint[];
  /** Sum over the plotted points; excludes a trimmed trailing partial bucket. */
  total: number;
  /** Sum over all filled buckets including any trimmed partial bucket. Headlines that must agree with donut/tile totals read this. */
  windowTotal: number;
  /** Value of the trimmed trailing partial bucket (0 if none). */
  trimmedBucketValue: number;
  /** Weights in the trimmed bucket under the weighted-mean rules (0 if none trimmed or no weight column). */
  trimmedWeight: number;
  trimmedPartialBucket: boolean;
  peak: number;
  /** Any finite non-zero bucket (so all-negative windows are non-empty). */
  hasNonZero: boolean;
  /** Request-weighted mean when a weight column was supplied; `null` = unavailable, not 0. For rate metrics this is the only correct headline. */
  weightedMean: number | null;
  /** At least one placed row carried this column. Distinguishes a real `0` from a metric the account does not report. */
  hasValue: boolean;
  granularity: TimeRange['granularity'];
  /** Rate series: unreported buckets carry `v: null` and are excluded from shape/trend/peak judgements. `undefined` on hand-built series means additive. */
  isRate?: boolean;
}

export interface RankedItem {
  key: string;
  label: string;
  value: number;
  /** 0..1 of the total. Meaningless unless `hasShare`; read that before rendering. */
  share: number;
  /** False when there is no positive total: suppress share text (never print "0%"); `share: 0` then means "undefined". */
  hasShare: boolean;
  requestCount: number;
  /**
   * Reportable token total: prompt+completion sum when both halves were
   * reported for this item, else the server-reported total sum, else `0`
   * (unavailable — half a measurement is never presented as a total).
   * `hasTokens` stays the narrower both-halves flag; `totalTokens` answers
   * whether any total may be shown. Both flags are always set by
   * `buildRanked`; `undefined` on hand-built items means "assumed reported".
   */
  tokens: number;
  hasTokens?: boolean;
  /** The reportable total, or `null` when none exists (never a measured zero). Absent on hand-built items: falls back to `tokens` when `hasTokens` is not false. */
  totalTokens?: number | null;
}

/**
 * Builds a dense series from sparse, unsorted rows that may carry several
 * rows per bucket (summed, then zero-filled across the range). A `weightColumn`
 * opts into a request-weighted mean for rate metrics; weighting is per bucket
 * *before* summing, because a sum of two averages is not an average.
 */
export function buildTimeSeries(
  rows: readonly AnalyticsRow[],
  options: {
    valueColumn: string;
    range: TimeRange;
    /** Observation count each value is an average over. */
    weightColumn?: string;
    /** Per-bucket average metric: unreported buckets get `v: null`, timestamps retained. Defaults to `weightColumn !== undefined`. */
    isRate?: boolean;
    /** Count metrics only: floor each bucket's summed value at 0 (rows net first). Spend stays signed; never pass this for spend. */
    nonNegative?: boolean;
  }
): Series {
  const { valueColumn, range } = options;
  const step = granularityToMs(range.granularity);
  const isRate = options.isRate ?? options.weightColumn !== undefined;

  const collected: { bucketStart: Date; value: number; weight: number; reported: boolean }[] = [];
  const reportedBuckets = new Set<number>();
  let hasValue = false;

  for (const row of rows) {
    // Direct callers can hand us non-object entries; they carry no bucket.
    if (row === null || typeof row !== 'object') continue;
    // Per row, not per response: column shape is not guaranteed homogeneous.
    const bucketColumn = findBucketColumn(row);
    const date = bucketColumn ? parseBucket(row[bucketColumn]) : null;
    if (!date) continue;
    const tMs = date.getTime();
    // `<=`: a row at exactly `start - step` ends at the window start and contains
    // none of it. Within one step still legitimately clamps into bin 0 (e.g. a
    // week bucket beginning before a mid-week start).
    if (tMs <= range.start.getTime() - step) continue;
    if (tMs >= range.end.getTime()) continue;
    const value = readNumber(row, valueColumn);
    // Presence only from placed rows: dropped rows must not claim the metric.
    if (value !== null) {
      hasValue = true;
      reportedBuckets.add(bucketKey(range.start, range.granularity, date));
    }
    collected.push({
      bucketStart: date,
      value: value ?? 0,
      weight: options.weightColumn ? readNumberOrZero(row, options.weightColumn) : 0,
      reported: value !== null,
    });
  }

  const filled = fillTimeBuckets(range.start, range.end, range.granularity, collected);

  // Rate points are per-bucket weighted averages (plain mean of eligible
  // reported values when no positive weight), never the bucket sum. Eligible =
  // reported, non-negative weight; unreported/negative-weight rows enter
  // neither accumulator. Accumulators run scaled by the largest eligible
  // magnitude/weight so `1e308 * 1e308` cannot overflow to `NaN`; means are
  // scale-invariant, so un-scaling returns the raw figure, finite.
  const needsRateAcc = isRate || options.weightColumn !== undefined;
  const eligible = (row: (typeof collected)[number]): boolean =>
    row.reported && !(options.weightColumn !== undefined && row.weight < 0);
  let valueMax = 0;
  let weightMax = 0;
  if (needsRateAcc) {
    for (const row of collected) {
      if (!eligible(row)) continue;
      valueMax = Math.max(valueMax, Math.abs(row.value));
      weightMax = Math.max(weightMax, row.weight);
    }
  }
  const weightedByBucket = new Map<number, { scaledV: number; scaledW: number; w: number }>();
  const meanByBucket = new Map<number, { scaledSum: number; count: number }>();
  if (needsRateAcc) {
    for (const row of collected) {
      if (!eligible(row)) continue;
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
    // Additive buckets saturate (the fill sums raw and can hand back `Infinity`).
    // Rate unmeasured buckets stay `null` with their timestamp retained.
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

  // Drop the trailing partial bucket by time (plotting it reads as a spend
  // cliff). Sums skip `null` rate buckets; saturating sums keep `1e308` pairs finite.
  const numericValue = (p: SeriesPoint): number => p.v ?? 0;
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
  const hasNonZero = usable.some((p) => p.v !== null && Number.isFinite(p.v) && p.v !== 0);

  // Weighted mean over surviving points only (trimmed bucket contributes
  // neither value nor weight), summed in the same scaled units, un-scaled once.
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
    // Same accumulator, so the weighted-mean rules apply exactly.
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
    hasNonZero,
    weightedMean,
    hasValue,
    granularity: range.granularity,
    isRate,
  };
}

/** `undefined`/`NaN`/`+Infinity` = no limit; otherwise truncate toward zero, floored at 0 (`0`/`-3` keep zero rows, `2.5` keeps 2). */
function sanitizeLimit(limit: number | undefined): number | undefined {
  if (limit === undefined || Number.isNaN(limit) || limit === Number.POSITIVE_INFINITY) {
    return undefined;
  }
  return Math.max(0, Math.trunc(limit));
}

/**
 * Largest positive finite value and the sum of positives scaled by it.
 * Scaling keeps shares finite and exact where a raw `1e308 + 1e308` total
 * would overflow to `Infinity` and every share would read `0`.
 */
function scaledPositiveTotal(items: readonly { value: number }[]): {
  max: number;
  scaledTotal: number;
} {
  const max = items.reduce(
    (m, item) => (Number.isFinite(item.value) && item.value > m ? item.value : m),
    0
  );
  const scaledTotal =
    max > 0
      ? items.reduce(
          (s, item) => s + (Number.isFinite(item.value) && item.value > 0 ? item.value / max : 0),
          0
        )
      : 0;
  return { max, scaledTotal };
}

/**
 * Folds a full value-sorted ranking to `limit` rows plus one `__other__` tail
 * row (when `collapseRest`). Single owner of the fold `buildRanked` uses, so a
 * caller needing both a full ranking and a capped one aggregates once.
 * `limit` follows {@link sanitizeLimit}.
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

  // A real `__other__` group would collide with the folded sentinel's key;
  // rename it (label untouched), looping past any real `__other__#name`.
  const assignedKeys = new Set(headItems.map((item) => item.key));
  const head = headItems.map((item) => {
    if (item.key !== '__other__') return item;
    let renamed = '__other__#name';
    while (assignedKeys.has(renamed)) renamed += '#name';
    assignedKeys.delete('__other__');
    assignedKeys.add(renamed);
    return { ...item, key: renamed };
  });

  const { max: positiveMax, scaledTotal: scaledGrandTotal } = scaledPositiveTotal(items);
  const hasShare = scaledGrandTotal > 0;
  const restValue = tail.reduce((s, item) => saturatedAdd(s, item.value), 0);
  const restRequests = tail.reduce((s, item) => saturatedAdd(s, item.requestCount), 0);
  // Folded tokens are a total only when every tail item's are (legacy items
  // without the flag count as reported); otherwise unavailable, never partial.
  const restHasTokens = tail.every((item) => item.hasTokens ?? true);
  const restTokensRaw = tail.reduce((s, item) => saturatedAdd(s, item.tokens), 0);
  // Folded `totalTokens` exists only when every tail item is reportable
  // (explicit total, or legacy `tokens` with `hasTokens` not false); else `null`.
  const tailTotals = tail.map(
    (item) => item.totalTokens ?? ((item.hasTokens ?? true) ? item.tokens : null)
  );
  const restTotalTokens = tailTotals.every((t) => t !== null)
    ? floorCount(tailTotals.reduce((s, t) => saturatedAdd(s, t as number), 0))
    : null;
  // Tail share in the same scaled units (negatives included, like `restValue`).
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
 * Mask comparison copies keep a fixed alphabet instead of stripping an
 * enumerated separator set (unbounded Unicode punctuation cannot be closed
 * by enumeration): keeping only `[A-Za-z0-9]` rejoins any grouped/interleaved
 * hash into its run; a hex-only copy also rejoins non-hex letters interleaved
 * inside it. Masking a rare all-hex name is the acceptable fail-safe.
 */
const API_KEY_LABEL_NON_ALNUM_RE = /[^A-Za-z0-9]/g;
const API_KEY_LABEL_NON_HEX_RE = /[^0-9a-fA-F]/g;
const API_KEY_LABEL_COMBINING_MARK_RE = /\p{M}/gu;

/** Decompose before NFKC: NFKC alone composes `a`+U+0301 into `á`, which the filters would drop, breaking the hash run. */
function decomposedApiKeyText(value: string): string {
  return value.normalize('NFD').replace(API_KEY_LABEL_COMBINING_MARK_RE, '').normalize('NFKC');
}

function cleanedApiKeyText(value: string): string {
  return decomposedApiKeyText(value).replace(API_KEY_LABEL_NON_ALNUM_RE, '');
}

function hexOnlyApiKeyText(value: string): string {
  return decomposedApiKeyText(value).replace(API_KEY_LABEL_NON_HEX_RE, '');
}

/** Below this hex length only whole-label equality masks, so a name merely containing a short numeric id stays a name. */
const LONG_KEY_HEX_MIN_LENGTH = 16;

/** Last four (label-copy casing) of a long hex key found in the hex-only copy, else `null`. */
function longHexKeySuffix(hexLabel: string, hexKey: string): string | null {
  if (hexKey.length < LONG_KEY_HEX_MIN_LENGTH) return null;
  const at = hexLabel.toLowerCase().indexOf(hexKey.toLowerCase());
  if (at < 0) return null;
  return hexLabel.slice(at + hexKey.length - 4, at + hexKey.length);
}

/** A 64+-hex run anywhere in a cleaned label (word affixes included); the mask suffix is the run's last four, never the label's. */
const RAW_HASH_RUN_RE = /[a-f0-9]{64,}/i;

function rawHashRun(cleanLabel: string): string | null {
  const match = RAW_HASH_RUN_RE.exec(cleanLabel);
  return match ? match[0] : null;
}

/** Raw-key label in either copy: a 64+-hex run anywhere, a long key substring, or whole-label equality with the cleaned key. Used by the mask and by `buildRanked` label repair. */
function isRawApiKeyLabel(key: string, label: string): boolean {
  const cleanLabel = cleanedApiKeyText(label);
  if (rawHashRun(cleanLabel) !== null) return true;
  const hexLabel = hexOnlyApiKeyText(label);
  if (rawHashRun(hexLabel) !== null) return true;
  if (longHexKeySuffix(hexLabel, hexOnlyApiKeyText(key)) !== null) return true;
  const cleanKey = cleanedApiKeyText(key);
  return cleanKey.length > 0 && cleanLabel.toLowerCase() === cleanKey.toLowerCase();
}

/**
 * Masks a raw-key apiKey label unconditionally (a 64+-hex run masks to its
 * last four whatever the key; a cleaned label equal to the cleaned key masks
 * plainly). Applied centrally in `buildRanked` and by the credential store
 * for persisted profile labels, so no consumer can render the raw key.
 * Names containing neither a run nor the key pass through untouched.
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

/** Groups rows by dimension and ranks them; `limit` is applied here, not trusted from the server. */
export function buildRanked(
  rows: readonly AnalyticsRow[],
  options: {
    dimension: DimensionName;
    valueColumn: string;
    /** Rows kept before the folded remainder; sanitised by `sanitizeLimit`. See `collapseRanked`. */
    limit?: number;
    /** Include the remaining rows rolled into one "Other" bucket. */
    collapseRest?: boolean;
    /** Secondary sort key between value ties (decides a zero-total ranking's order). Without it: requests, then key. */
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
    // `??` (not `||`): a reported `0` wins over the alias. Presence per half
    // decides whether summed halves may be shown as a total at all (see
    // `reportableTokens`); a server-reported total covers halves-incomplete items.
    const promptTokens = readNumber(row, 'tokens_prompt') ?? readNumber(row, 'prompt_tokens');
    const completionTokens =
      readNumber(row, 'tokens_completion') ?? readNumber(row, 'completion_tokens');
    const tokens = saturatedAdd(promptTokens ?? 0, completionTokens ?? 0);
    const reportedTotal = readNumber(row, 'tokens_total') ?? readNumber(row, 'total_tokens');
    if (existing) {
      // A later sibling naming the entity repairs a fallback label (sentinel,
      // legacy 'Unknown', raw id, or decorated raw hash for apiKey); never downgrade.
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

  const { max: positiveMax, scaledTotal: scaledGrandTotal } = scaledPositiveTotal([
    ...totals.values(),
  ]);
  // No positive total ⇒ no share to show; `hasShare` tells screens to suppress it.
  const hasShare = scaledGrandTotal > 0;
  // Deterministic order: value desc, tie-break metric desc, requests desc, key asc.
  // Reportable tokens: both-halves sum, else server-reported total sum, else 0.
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
    const aRequests = floorCount(a[1].requestCount);
    const bRequests = floorCount(b[1].requestCount);
    const aTie = tieBreak === 'tokens' ? reportableTokens(a[1]) : aRequests;
    const bTie = tieBreak === 'tokens' ? reportableTokens(b[1]) : bRequests;
    if (bTie !== aTie) return bTie - aTie;
    if (bRequests !== aRequests) return bRequests - aRequests;
    return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
  });

  const full: RankedItem[] = sorted.map(([key, v]) => ({
    key,
    // Mask after aggregation/repair so a sibling's real name still wins.
    label: dimension === DIMENSIONS.apiKey ? maskApiKeyLabel(key, v.label) : v.label,
    value: v.value,
    share: v.value > 0 && scaledGrandTotal > 0 ? v.value / positiveMax / scaledGrandTotal : 0,
    hasShare: v.value < 0 ? false : hasShare,
    requestCount: floorCount(v.requestCount),
    tokens: reportableTokens(v),
    hasTokens: v.promptReported && v.completionReported,
    // Present exactly when `tokens` is a total; `hasTokens` stays both-halves.
    totalTokens:
      (v.promptReported && v.completionReported) || v.totalReported ? reportableTokens(v) : null,
  }));

  return collapseRanked(full, limit, collapseRest);
}

/** The three answers {@link boundedDelta} can give about a period delta. */
export type BoundedDelta =
  { kind: 'none' } | { kind: 'percent'; value: number } | { kind: 'fromBase'; previous: number };

/**
 * Period delta that refuses nonsense percents: no positive finite base →
 * `'none'`; base below `minBase` (unusable `minBase` = no floor) or swing
 * beyond ±999% → `'fromBase'` (show the absolute previous instead).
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
  // `previous > 0` here. Only the overflow case (`1e308 - (-1e308)`) takes the
  // scaled path; scaling ordinary results would perturb them by an ulp.
  const diff = current - previous;
  let value: number;
  if (Number.isFinite(diff)) {
    value = diff / previous;
  } else {
    const scale = Math.max(Math.abs(current), Math.abs(previous));
    value = (current / scale - previous / scale) / Math.abs(previous / scale);
  }
  if (Math.abs(value) > 9.99) return { kind: 'fromBase', previous };
  return { kind: 'percent', value };
}

/** Measured value of a bucket, or `null` when unmeasured (rate `null`/`reported: false`). Additive buckets always measure; legacy points without `reported` count as measured. */
function measuredValue(series: Series, point: SeriesPoint): number | null {
  if (point.v === null) return null;
  if (series.isRate && point.reported === false) return null;
  return point.v;
}

function numericPoints(series: Series): { point: SeriesPoint; v: number }[] {
  const out: { point: SeriesPoint; v: number }[] = [];
  for (const point of series.points) {
    const v = measuredValue(series, point);
    if (v !== null) out.push({ point, v });
  }
  return out;
}

/** Values aligned with `series.points` (timestamps never removed): measured number, or `null` for an unmeasured rate bucket, so charts break their path at gaps instead of plotting a fabricated 0. */
export function plottableValues(series: Series): (number | null)[] {
  return series.points.map((p) => measuredValue(series, p));
}

/** Plain-language shape caption, judged over measured buckets only (magnitudes, so all-negative mirrors its positive). */
export function describeShape(series: Series): string {
  const measured = numericPoints(series);
  if (measured.length === 0) return 'No data';
  const values = measured.map((n) => n.v);
  const nonZero = values.filter((v) => v !== 0);
  if (nonZero.length === 0) return 'No activity';
  if (values.length === 1) return 'Single point';
  const magnitudes = values.map((v) => Math.abs(v));
  const peakAbs = magnitudes.reduce((max, m) => (m > max ? m : max), 0);
  // Scaled by the largest magnitude: raw sums of `1e308` overflow to `Infinity`.
  const scaledMagnitudes = magnitudes.map((m) => (peakAbs > 0 ? m / peakAbs : 0));
  const scaledSumAbs = scaledMagnitudes.reduce((s, m) => s + m, 0);
  const peakShare = scaledSumAbs > 0 ? 1 / scaledSumAbs : 0;
  const length = values.length;
  const activeShare = nonZero.length / length;

  if (values.every((v) => v === values[0])) return 'Steady';

  // Mostly-active, non-peaky, one-way series whose trend agrees: Building/Fading.
  // The gates keep dominant-bucket spikes captioned as spikes.
  if (length >= 4 && activeShare >= 0.8 && peakShare <= 0.35) {
    const nonDecreasing = values.every((v, i) => i === 0 || v >= (values[i - 1] as number));
    const nonIncreasing = values.every((v, i) => i === 0 || v <= (values[i - 1] as number));
    const trend = trendDirection(series);
    if (nonDecreasing && trend === 'up') return 'Building';
    if (nonIncreasing && trend === 'down') return 'Fading';
  }

  // Near-even: mostly active, sane peak vs median, low CV over non-zero magnitudes (scaled units throughout).
  if (length >= 4 && activeShare >= 0.8 && peakAbs > 0) {
    const scaledNz = scaledMagnitudes.filter((m) => m > 0);
    const scaledMean = scaledNz.reduce((s, m) => s + m, 0) / scaledNz.length;
    const scaledVariance =
      scaledNz.reduce((s, m) => s + (m - scaledMean) ** 2, 0) / scaledNz.length;
    const cv = scaledMean > 0 ? Math.sqrt(scaledVariance) / scaledMean : 0;
    const sorted = [...scaledMagnitudes].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const median =
      sorted.length % 2 === 1
        ? (sorted[mid] ?? 0)
        : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
    // Scaled peak is exactly `1`: this is `peakAbs <= median * 5` in scaled units.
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
  /** Buckets sharing the displayed peak. */
  tieCount: number;
  /** True when more than one measured bucket attains the displayed peak. */
  isTied: boolean;
}

/** Single pass: tracks the raw maximum and, with a formatter, the first point/count per displayed string (each bucket formatted once), so `peakInfo` yields the first displayed peak and its tie count together. */
function computePeakInfo(series: Series, formatValue?: (value: number) => string): PeakInfo {
  let bestPoint: SeriesPoint | null = null;
  let bestValue = 0;
  let bestFormatted: string | null = null;
  let rawTieCount = 0;
  const displayed = formatValue ? new Map<string, { point: SeriesPoint; count: number }>() : null;

  for (const point of series.points) {
    const v = measuredValue(series, point);
    if (v === null) continue;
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
      // `NaN` never equals itself, so a NaN-led series ties with nothing.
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
 * Peak bucket over measured buckets, with its displayed tie count. With a
 * formatter the peak is the *first* bucket attaining the maximum as
 * displayed (sub-precision differences tie on screen); without one, raw
 * equality decides and counts ties. Check `isTied` before naming one day.
 */
export function peakInfo(series: Series, formatValue?: (value: number) => string): PeakInfo {
  return computePeakInfo(series, formatValue);
}

/** First- vs second-half direction over measured buckets, comparing per-bucket *means* (sums would penalise the shorter half on odd lengths). */
export function trendDirection(series: Series): 'up' | 'down' | 'flat' {
  const measured = numericPoints(series);
  if (measured.length < 2) return 'flat';
  const half = Math.floor(measured.length / 2);
  // Scaled: raw `1e308` half-sums overflow to `Infinity` and `Infinity/Infinity` reads `NaN`.
  const scale = measured.reduce((m, p) => Math.max(m, Math.abs(p.v)), 0);
  const scaledValue = (p: { v: number }): number => (scale > 0 ? p.v / scale : 0);
  const firstMean = measured.slice(0, half).reduce((s, p) => s + scaledValue(p), 0) / half;
  const secondMean =
    measured.slice(half).reduce((s, p) => s + scaledValue(p), 0) / (measured.length - half);
  if (firstMean === 0 && secondMean === 0) return 'flat';
  if (firstMean === 0) return secondMean > 0 ? 'up' : 'down';
  // `|firstMean|`: a signed denominator inverts the verdict for negative first halves.
  const ratio = (secondMean - firstMean) / Math.abs(firstMean);
  if (ratio > 0.1) return 'up';
  if (ratio < -0.1) return 'down';
  return 'flat';
}

/** Spoken form of a {@link trendDirection} verdict, shared by every screen. */
export function trendWord(direction: 'up' | 'down' | 'flat'): string {
  return direction === 'up' ? 'Trending up' : direction === 'down' ? 'Trending down' : 'Level';
}
