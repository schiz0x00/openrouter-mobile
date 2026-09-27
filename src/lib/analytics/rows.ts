/**
 * Reading `POST /analytics/query` rows.
 *
 * That endpoint returns *dynamic* columns: requested metrics and dimensions
 * appear as sibling keys, and time buckets arrive as `date__<unit>` holding a
 * full ISO timestamp. So the response is `Record<string, string | number | null>`
 * and every read has to be defensive — a missing column is normal (OpenRouter
 * omits a metric it has no data for), not exceptional.
 *
 * Everything here is pure so the maths can be tested without a network, a
 * renderer, or a clock.
 */

import type { AnalyticsRow } from '../api/schemas';

export type { AnalyticsRow };

/** Coerces a cell to a finite number, or `null` when it is absent/blank. */
export function readNumber(row: AnalyticsRow, column: string): number | null {
  const raw = row[column];
  if (raw === null || raw === undefined || raw === '') return null;
  const n = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(n) ? n : null;
}

/** Coerces a cell to a finite number, defaulting to `0` — for summing. */
export function readNumberOrZero(row: AnalyticsRow, column: string): number {
  return readNumber(row, column) ?? 0;
}

/** Reads a cell as a trimmed string, or `null`. */
export function readString(row: AnalyticsRow, column: string): string | null {
  const raw = row[column];
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  return s === '' ? null : s;
}

/** Sums a column across rows, ignoring absent cells. */
export function sumColumn(rows: ReadonlyArray<AnalyticsRow>, column: string): number {
  let total = 0;
  for (const row of rows) total += readNumberOrZero(row, column);
  return total;
}

/**
 * Finds the time-bucket column in a row.
 *
 * The API names it `date__<unit>` where `<unit>` matches the requested
 * granularity (`date__hour`, `date__day`, `date__week`). Probing by prefix
 * rather than by name keeps the app working across granularities, and handles
 * the `date` fallback for responses that omit the suffix.
 */
export function findBucketColumn(row: AnalyticsRow): string | null {
  const prefixed = Object.keys(row).find((k) => k.startsWith('date__'));
  if (prefixed) return prefixed;
  return Object.prototype.hasOwnProperty.call(row, 'date') ? 'date' : null;
}

/**
 * Parses a bucket cell into a Date.
 *
 * The API sends a full ISO instant (`2025-01-01T00:00:00.000Z`) but has also
 * been observed sending a bare `YYYY-MM-DD`, so both are accepted. A bare date
 * is anchored to UTC midnight, never local midnight — bucketing is a UTC
 * concept throughout this app.
 */
export function parseBucket(value: string | number | null | undefined): Date | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Heuristic: seconds vs milliseconds.
    const ms = value < 1e12 ? value * 1000 : value;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const raw = String(value);
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T00:00:00.000Z` : raw;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * The metric names this app asks for, kept in one place so the query builder
 * and the column readers can never drift apart.
 *
 * These are the names OpenRouter's `/analytics/meta` advertises. The app reads
 * the live metric list at runtime and falls back to these when meta is
 * unavailable, so a renamed metric degrades to "this chart is empty" rather
 * than a crash.
 */
export const METRICS = {
  cost: 'cost',
  usage: 'usage',
  requestCount: 'request_count',
  promptTokens: 'prompt_tokens',
  completionTokens: 'completion_tokens',
  reasoningTokens: 'reasoning_tokens',
  latency: 'latency',
  throughput: 'throughput',
  errorRate: 'error_rate',
} as const;

export type MetricName = (typeof METRICS)[keyof typeof METRICS];

/** Dimensions this app groups by. Values are the `/analytics/meta` names. */
export const DIMENSIONS = {
  model: 'model',
  provider: 'provider',
  apiKey: 'api_key',
  workspace: 'workspace',
} as const;

export type DimensionName = (typeof DIMENSIONS)[keyof typeof DIMENSIONS];

/**
 * Maps a dimension to the label the app shows. `/analytics/query` enriches
 * dimensions with human-readable labels in the response but requires the
 * underlying ID in filters, so both are read: prefer the label, fall back to
 * the raw id, fall back to "Unknown".
 */
export function readDimensionLabel(row: AnalyticsRow, dimension: DimensionName): string {
  const candidates = [`${dimension}_label`, dimension, 'name', 'display_name'];
  for (const key of candidates) {
    const value = readString(row, key);
    if (value) return value;
  }
  return 'Unknown';
}
