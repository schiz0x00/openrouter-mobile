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

/**
 * Coerces a cell to a finite number, or `null` when it is absent or blank.
 *
 * The trim matters: a whitespace-only cell is *absent*, not zero. Without it
 * `Number('  ')` is 0, so a blank cell became a real measurement while
 * `readString` correctly called the same cell empty — the two readers
 * disagreed about what the same value meant.
 */
export function readNumber(row: AnalyticsRow, column: string): number | null {
  const raw = row[column];
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string' && raw.trim() === '') return null;
  const n = typeof raw === 'number' ? raw : Number(typeof raw === 'string' ? raw.trim() : raw);
  return Number.isFinite(n) ? n : null;
}

/** Coerces a cell to a finite number, defaulting to `0` — for summing. */
export function readNumberOrZero(row: AnalyticsRow, column: string): number {
  return readNumber(row, column) ?? 0;
}

/**
 * The first of `columns` the row actually carries a number under, or `0` when
 * the row carries none of them.
 *
 * The distinction a `||` chain cannot express, and the reason this lives here
 * rather than being re-derived per caller: a column present with the value
 * `0` is a *measurement* and wins over the next alias, while an *absent*
 * column falls through. `readNumberOrZero(a) || readNumberOrZero(b)` reads a
 * reported `tokens_prompt: 0` as missing and substitutes a stale
 * `prompt_tokens`, so the two modules that total tokens disagreed about what
 * a zero means. Both call shapes are accepted — `firstReported(row, a, b)`
 * and `firstReported(row, [a, b])` — so a caller holding a column list does
 * not need to spread it.
 */
export function firstReported(row: AnalyticsRow, columns: readonly string[]): number;
export function firstReported(row: AnalyticsRow, ...columns: string[]): number;
export function firstReported(
  row: AnalyticsRow,
  first: string | readonly string[],
  ...rest: string[]
): number {
  const columns = Array.isArray(first) ? first : [first, ...rest];
  for (const column of columns) {
    const value = readNumber(row, column);
    if (value !== null) return value;
  }
  return 0;
}

/** Reads a cell as a trimmed string, or `null`. */
export function readString(row: AnalyticsRow, column: string): string | null {
  const raw = row[column];
  if (raw === null || raw === undefined) return null;
  // Strip C0/C1 + bidi controls that could spoof attribution, cap length.
  const stripped = String(raw)
    .replace(/[\u0000-\u001F\u007F-\u009F\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .trim();
  if (stripped === '') return null;
  const cps = [...stripped];
  return cps.length > 256 ? cps.slice(0, 256).join('') : stripped;
}

/** Reads a cell as a boolean, or `null` when it is absent or not boolean-ish. */
export function readBoolean(row: AnalyticsRow, column: string): boolean | null {
  const raw = row[column];
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'string') {
    const s = raw.trim().toLowerCase();
    if (s === 'true') return true;
    if (s === 'false') return false;
  }
  return null;
}

/** Sums a column across rows, ignoring absent cells. */
export function sumColumn(rows: readonly AnalyticsRow[], column: string): number {
  let total = 0;
  for (const row of rows) total += readNumberOrZero(row, column);
  return total;
}

/**
 * Finds the time-bucket column in a row.
 *
 * The API uses `date__<unit>` where `<unit>` is the requested granularity
 * (`date__hour`, `date__day`, `date__week`) — but different metrics resolve
 * against different backing tables, and some come back as
 * `created_at__<unit>` instead. Probing for both prefixes, rather than
 * hardcoding one, is what keeps every chart working across metrics.
 */
export function findBucketColumn(row: AnalyticsRow): string | null {
  const keys = Object.keys(row);
  return (
    keys.find((k) => k.startsWith('date__')) ??
    keys.find((k) => k.startsWith('created_at__')) ??
    (Object.prototype.hasOwnProperty.call(row, 'date') ? 'date' : null)
  );
}

/**
 * Parses a bucket cell into a Date.
 *
 * The API sends a full ISO instant (`2025-01-01T00:00:00.000Z`) but has also
 * been observed sending a bare `YYYY-MM-DD`, so both are accepted. A bare date
 * is anchored to UTC midnight, never local midnight — bucketing is a UTC
 * concept throughout this app.
 */
export function parseBucket(value: unknown): Date | null {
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
 * Names come from `/analytics/meta`, which is an open `string[]` in the
 * request schema and the only authority on what exists. The app fetches the
 * live list and uses these as the fallback and as the default metric set, so
 * a metric added upstream shows up without a release and a metric renamed
 * upstream degrades to an empty chart rather than a crash.
 */
export const METRICS = {
  /** Spend. This — not `cost`, not `usage` — is the cost metric. */
  totalUsage: 'total_usage',
  /** Spend charged to OpenRouter credits, as opposed to BYOK. */
  openrouterUsage: 'openrouter_usage',
  byokUsage: 'byok_usage',
  creditsUsage: 'credits_usage',
  upstreamUsage: 'usage_upstream',
  cacheUsage: 'usage_cache',
  requestCount: 'request_count',
  tokensTotal: 'tokens_total',
  tokensPrompt: 'tokens_prompt',
  tokensCompletion: 'tokens_completion',
  reasoningTokens: 'reasoning_tokens',
  cachedTokens: 'cached_tokens',
  avgLatency: 'avg_latency',
  p50Latency: 'p50_latency',
  p90Latency: 'p90_latency',
  p99Latency: 'p99_latency',
  avgThroughput: 'avg_throughput',
  p50Throughput: 'p50_throughput',
  p90Throughput: 'p90_throughput',
  p99Throughput: 'p99_throughput',
  cacheHitRate: 'cache_hit_rate',
  responseCachedRate: 'response_cached_rate',
} as const;

export type MetricName = (typeof METRICS)[keyof typeof METRICS];

/**
 * Dimensions this app groups by, in the API's own vocabulary.
 *
 * `api_key_id` is the name `/analytics/query` and `/analytics/meta` know, not
 * `api_key` — its value is a numeric id or the 64-hex hash from
 * `GET /api/v1/keys`, resolved server-side to a display name. The Usage tab
 * worked around the mismatch with an `as unknown as DimensionName` cast at the
 * call site, which left the wrong name here for the next caller to "simplify".
 * The correct name belongs in the one place that is meant to *be* the
 * vocabulary.
 *
 * `provider` is here for completeness and is **not** safe at every range: it is
 * a per-generation dimension and OpenRouter rejects it over more than 31 days.
 * Callers must gate on the window, as the Usage tab does.
 */
export const DIMENSIONS = {
  model: 'model',
  provider: 'provider',
  apiKey: 'api_key_id',
  workspace: 'workspace',
} as const;

export type DimensionName = (typeof DIMENSIONS)[keyof typeof DIMENSIONS];

/* --------------------------------------------------------- column naming -- */

/** Copies `row[from]` onto `row[to]`, but only when the target is still empty. */
function alias(row: AnalyticsRow, from: string, to: string): void {
  const value = row[from];
  if (value !== undefined && row[to] === undefined) row[to] = value;
}

/**
 * Normalises the API's column names onto the ones the analytics helpers read.
 *
 * `/analytics/query` names money `total_usage` and tokens `tokens_prompt` /
 * `tokens_completion`; the summary and ranking helpers speak in `cost`,
 * `prompt_tokens` and `completion_tokens`. Without this bridge the helpers
 * read a column that is not there and every figure on the screen is a
 * confident zero — which is why it lives here, once, rather than in each
 * screen that queries analytics.
 *
 * The time bucket is normalised for the same reason: rows grouped by a
 * per-generation metric can come back as `created_at__<unit>` rather than
 * `date__<unit>`, and `findBucketColumn` probes the `date__` prefix first.
 *
 * Every change is a copy of a cell that is already present, so no value moves
 * and a row that already carries the canonical name is left untouched.
 */
export function adaptRows(rows: readonly AnalyticsRow[]): AnalyticsRow[] {
  // **Not an array means no rows, never a crash.** `/analytics/query` declares
  // `data` as a free-form object per row, so a response that parses can still
  // carry something else at the top level, and a query that is `enabled: false`
  // for the current credential keeps whatever it last held. Both reach here as
  // `data.rows`, and `rows.map is not a function` took down the whole Usage tab
  // — a screen crash for a shape the analytics engine is allowed to send.
  //
  // `Array.isArray` is the check, rather than a truthiness test: `rows` is
  // typed as an array, so a truthiness guard here would be dead code that
  // reads as if it were protecting something.
  if (!Array.isArray(rows)) return [];
  return rows.map((row) => {
    const out: AnalyticsRow = { ...row };
    alias(out, 'total_usage', 'cost');
    alias(out, 'total_usage', 'usage');
    alias(out, 'tokens_prompt', 'prompt_tokens');
    alias(out, 'tokens_completion', 'completion_tokens');

    if (!Object.keys(row).some((k) => k.startsWith('date__'))) {
      const source =
        Object.keys(row).find((k) => k.startsWith('created_at__')) ??
        (Object.prototype.hasOwnProperty.call(row, 'created_at') ? 'created_at' : null);
      if (source) {
        const suffix = source.startsWith('created_at__') ? source.slice('created_at__'.length) : '';
        const value = row[source];
        if (value !== undefined) out[suffix ? `date__${suffix}` : 'date'] = value;
      }
    }
    return out;
  });
}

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
