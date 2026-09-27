/**
 * Turning analytics rows into chart-ready data.
 *
 * Two shapes cover every chart in the app:
 *   - `Series`     — a dense, gap-free time series for the scrubbable line/area
 *   - `RankedItem` — a sorted, share-annotated list for ranked bars and donuts
 *
 * Both are pure and both are defensive about a truncated or partial response.
 */

import { fillTimeBuckets, granularityToMs, type TimeRange } from '../format/dates';
import { SERIES_FALLBACK } from '../../theme/tokens';
import {
  findBucketColumn,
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
  total: number;
  peak: number;
  mean: number;
  /** 0..1, for "how spiky is this" judgement in the UI. */
  peakShare: number;
  granularity: TimeRange['granularity'];
}

export interface RankedItem {
  key: string;
  label: string;
  value: number;
  /** 0..1 of the total across all items. */
  share: number;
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
 */
export function buildTimeSeries(
  rows: readonly AnalyticsRow[],
  options: {
    valueColumn: string;
    range: TimeRange;
  }
): Series {
  const { valueColumn, range } = options;
  const step = granularityToMs(range.granularity);

  const collected: { bucketStart: Date; value: number }[] = [];
  let bucketColumn: string | null = null;

  for (const row of rows) {
    bucketColumn ??= findBucketColumn(row);
    const date = bucketColumn ? parseBucket(row[bucketColumn]) : null;
    // A row with no usable timestamp cannot be placed on the axis. Dropping it
    // is correct: guessing a bucket would put spend on the wrong day.
    if (!date) continue;
    collected.push({ bucketStart: date, value: readNumberOrZero(row, valueColumn) });
  }

  const filled = fillTimeBuckets(range.start, range.end, range.granularity, collected);

  const points: SeriesPoint[] = filled.map((b) => ({ t: b.bucketStart.getTime(), v: b.value }));

  // A trailing partial bucket would render as a half-height bar, reading as a
  // spend cliff. Drop it unless it is the only bucket we have.
  let usable = points;
  if (points.length > 1) {
    const last = points[points.length - 1];
    if (!last) {
      usable = points;
    } else {
      const lastBucketStart = Math.floor(last.t / step) * step;
      if (last.v === 0 && lastBucketStart > range.end.getTime() - step) {
        usable = points.slice(0, -1);
      }
    }
  }

  const total = usable.reduce((sum, p) => sum + p.v, 0);
  const peak = usable.reduce((max, p) => (p.v > max ? p.v : max), 0);
  const mean = usable.length ? total / usable.length : 0;

  return {
    points: usable,
    total,
    peak,
    mean,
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
  }
): RankedItem[] {
  const { dimension, valueColumn, limit, collapseRest = true } = options;

  const totals = new Map<
    string,
    { label: string; value: number; requestCount: number; tokens: number }
  >();

  for (const row of rows) {
    const key = readString(row, dimension) ?? 'unknown';
    const label = readDimensionLabel(row, dimension);
    const existing = totals.get(key);
    const value = readNumberOrZero(row, valueColumn);
    const requestCount = readNumberOrZero(row, 'request_count');
    // Both the API's `tokens_*` names and the ones `adaptRows` normalises to,
    // so the token total is right whether or not the caller adapted first.
    const tokens =
      (readNumberOrZero(row, 'tokens_prompt') || readNumberOrZero(row, 'prompt_tokens')) +
      (readNumberOrZero(row, 'tokens_completion') || readNumberOrZero(row, 'completion_tokens'));
    if (existing) {
      existing.value += value;
      existing.requestCount += requestCount;
      existing.tokens += tokens;
    } else {
      totals.set(key, { label, value, requestCount, tokens });
    }
  }

  const grandTotal = [...totals.values()].reduce((sum, item) => sum + item.value, 0);
  const sorted = [...totals.entries()].sort((a, b) => b[1].value - a[1].value);

  const head = limit ? sorted.slice(0, limit) : sorted;
  const tail = limit ? sorted.slice(limit) : [];

  const items: RankedItem[] = head.map(([key, v]) => ({
    key,
    label: v.label,
    value: v.value,
    share: grandTotal > 0 ? v.value / grandTotal : 0,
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
      share: grandTotal > 0 ? restValue / grandTotal : 0,
      requestCount: restRequests,
      tokens: restTokens,
    });
  }

  return items;
}

/** Palette assignment: index 0 is the brand accent, then the series ramp. */
export function seriesColor(themeSeries: readonly string[], index: number): string {
  if (themeSeries.length === 0) return SERIES_FALLBACK;
  return themeSeries[index % themeSeries.length] ?? themeSeries[0] ?? SERIES_FALLBACK;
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
  const nonZero = series.points.filter((p) => p.v > 0);
  if (nonZero.length === 0) return 'No activity';
  if (series.points.length === 1) return 'Single point';
  if (series.peakShare > 0.6) return 'One dominant spike';
  if (series.peakShare > 0.35) return 'Peaky';
  if (nonZero.length === series.points.length) return 'Steady';
  return 'Intermittent';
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
  if (first === 0) return 'up';
  const ratio = (second - first) / first;
  if (ratio > 0.1) return 'up';
  if (ratio < -0.1) return 'down';
  return 'flat';
}

/** Reads a value column off a row for a single-number stat. */
export function readMetric(row: AnalyticsRow, column: string): number | null {
  return readNumber(row, column);
}
