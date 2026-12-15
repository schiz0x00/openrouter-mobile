/**
 * Reading `POST /analytics/query` rows. Columns are dynamic (requested
 * metrics/dimensions as sibling keys, buckets as `date__<unit>`), so the
 * response is `Record<string, string | number | null>` and every read is
 * defensive: a missing column is normal, not exceptional. All pure.
 */

import type { AnalyticsRow } from '../api/schemas';

export type { AnalyticsRow };

/** Decimal numeric string only: exponent allowed, hex/`Infinity`/blank not. */
const NUMERIC_CELL_RE = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

/**
 * Coerces a cell to a finite number, or `null` when absent/blank/invalid.
 * A whitespace-only cell is absent, not zero (`Number('  ')` is 0).
 */
export function readNumber(row: AnalyticsRow, column: string): number | null {
  if (row === null || typeof row !== 'object') return null;
  const raw = row[column];
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '' || !NUMERIC_CELL_RE.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
}

/** Coerces a cell to a finite number, defaulting to `0` — for summing. */
export function readNumberOrZero(row: AnalyticsRow, column: string): number {
  return readNumber(row, column) ?? 0;
}

/**
 * The first of `columns` the row carries a number under, or `0` when it
 * carries none. A column present with value `0` is a measurement and wins
 * over the next alias; an absent column falls through — the distinction a
 * `||` chain cannot express.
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

// Invisible/format characters stripped from every label: C0/C1 controls,
// bidi marks/overrides, line/paragraph separators, zero-width and filler
// characters, variation selectors and Unicode tags. Left in, two names
// differing only invisibly would group/render as distinct entities.
export const PROSE_STRIP_RE =
  /[\u0000-\u001F\u007F-\u009F\u00AD\u034F\u061C\u070F\u08E2\u115F\u1160\u17B4-\u17B5\u180B-\u180F\u200B\u200E\u200F\u2028\u2029\u202A-\u202E\u2060-\u206F\u20D0-\u20FF\u2800\u3164\uFE00-\uFE0E\uFEFF\uFFA0\uFFF0-\uFFFB\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D182}\u{E0001}\u{E0020}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;
// Identifier cells additionally strip ZWNJ/ZWJ and U+FE0F: legitimate in
// prose (script joining, emoji sequences), never needed in a raw id/hash.
export const IDENTIFIER_STRIP_RE =
  /[\u0000-\u001F\u007F-\u009F\u00AD\u034F\u061C\u070F\u08E2\u115F\u1160\u17B4-\u17B5\u180B-\u180F\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060-\u206F\u20D0-\u20FF\u2800\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF0-\uFFFB\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D182}\u{E0001}\u{E0020}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;
const WHITESPACE_CP_RE = /^\s$/u;

/**
 * Strips invisibles, trims, caps at 256 code points. Short cells take a
 * plain replace+trim; longer ones scan code point by code point (testing
 * each against the strip regexes above — the single source for the set)
 * and stop once 256 are kept, so an oversized cell costs O(256) memory.
 * A truncated result keeps spaces straddling the cap; a fully scanned
 * result is end-trimmed.
 */
function sanitiseCellText(text: string, identifier: boolean): string | null {
  const stripRe = identifier ? IDENTIFIER_STRIP_RE : PROSE_STRIP_RE;
  if (text.length <= 256) {
    stripRe.lastIndex = 0;
    const stripped = text.replace(stripRe, '').trim();
    return stripped === '' ? null : stripped;
  }
  let out = '';
  let count = 0;
  let truncated = false;
  for (const cp of text) {
    stripRe.lastIndex = 0;
    if (stripRe.test(cp)) continue;
    if (count === 0 && WHITESPACE_CP_RE.test(cp)) continue;
    if (count >= 256) {
      truncated = true;
      break;
    }
    out += cp;
    count += 1;
  }
  if (!truncated) out = out.trimEnd();
  return out === '' ? null : out;
}

/**
 * Reads a cell as a trimmed, invisibility-stripped string capped at 256
 * code points, or `null`. Only string and finite-number cells qualify —
 * booleans/objects/arrays must not be stringified into fabricated labels.
 */
export function readString(
  row: AnalyticsRow,
  column: string,
  options?: { identifier?: boolean }
): string | null {
  if (row === null || typeof row !== 'object') return null;
  const raw = row[column];
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  if (typeof raw === 'number' && !Number.isFinite(raw)) return null;
  return sanitiseCellText(String(raw), options?.identifier === true);
}

/** Reads a raw id/key cell: like {@link readString} plus ZWNJ/ZWJ/VS stripping. */
export function readIdentifierString(row: AnalyticsRow, column: string): string | null {
  return readString(row, column, { identifier: true });
}

/**
 * Whether a cell carries a usable time bucket: {@link parseBucket} accepts
 * it and it lands after the epoch. Presence alone is not enough — wrong
 * JSON types, garbage strings and `0` are all "present" but unusable, and
 * must not shadow a valid sibling bucket.
 */
function isUsableBucketCell(value: unknown): boolean {
  const parsed = parseBucket(value);
  return parsed !== null && parsed.getTime() > 0;
}

/**
 * Finds the time-bucket column: a usable `date__<unit>` if present, else a
 * usable `created_at__<unit>` (some metrics resolve against a different
 * backing table), else a usable plain `date`.
 */
export function findBucketColumn(row: AnalyticsRow): string | null {
  if (row === null || typeof row !== 'object') return null;
  const keys = Object.keys(row);
  const dateColumn = keys.find((k) => k.startsWith('date__') && isUsableBucketCell(row[k]));
  if (dateColumn !== undefined) return dateColumn;
  const createdColumn = keys.find(
    (k) => k.startsWith('created_at__') && isUsableBucketCell(row[k])
  );
  if (createdColumn !== undefined) return createdColumn;
  return isUsableBucketCell(row.date) ? 'date' : null;
}

/** The only bucket string shapes: a bare day, or day + `T`/space time with optional zone. */
const STRICT_BUCKET_RE =
  /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2})(?::(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?([Zz]|[+-]\d{2}:?\d{2})?)?$/;

/**
 * Parses a bucket cell into a Date. Accepts a finite number (seconds below
 * 1e12, else milliseconds) or a strict full-string date/time; anything else
 * is rejected rather than handed to lenient `Date.parse`. Impossible
 * calendar days (`2026-02-31`) are refused by rebuilding through
 * `Date.UTC` and comparing back, since both it and `Date.parse` roll over.
 * A bare date anchors to UTC midnight, an absent zone is treated as UTC,
 * and an explicit offset is normalised to `±HH:MM`.
 */
export function parseBucket(value: unknown): Date | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value < 1e12 ? value * 1000 : value;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (raw === '') return null;
  const m = STRICT_BUCKET_RE.exec(raw);
  if (!m) return null;
  const [, year, month, day, hour, minute, second, fraction, zone] = m;
  const rebuilt = new Date(Date.UTC(2000, Number(month) - 1, Number(day)));
  rebuilt.setUTCFullYear(Number(year));
  if (
    rebuilt.getUTCFullYear() !== Number(year) ||
    rebuilt.getUTCMonth() !== Number(month) - 1 ||
    rebuilt.getUTCDate() !== Number(day)
  ) {
    return null;
  }
  const hh = hour === undefined ? 0 : Number(hour);
  const mm = minute === undefined ? 0 : Number(minute);
  const ss = second === undefined ? 0 : Number(second);
  if (hh > 23 || mm > 59 || ss > 59) return null;
  let zoneSuffix = 'Z';
  if (zone !== undefined && zone !== 'Z' && zone !== 'z') {
    const zm = /^([+-])(\d{2}):?(\d{2})$/.exec(zone);
    if (!zm || Number(zm[2]) > 23 || Number(zm[3]) > 59) return null;
    zoneSuffix = `${zm[1]}${zm[2]}:${zm[3]}`;
  }
  const frac = fraction ? `.${(fraction + '000').slice(0, 3)}` : '.000';
  const iso =
    `${year}-${month!.padStart(2, '0')}-${day!.padStart(2, '0')}` +
    `T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}${frac}${zoneSuffix}`;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * The metric names this app asks for, in one place so the query builder and
 * the column readers cannot drift apart. Names come from `/analytics/meta`;
 * these are the fallback/default set.
 */
export const METRICS = {
  // Spend (`sum(usage) + sum(byok_usage_inference)`), not `cost`/`usage`.
  totalUsage: 'total_usage',
  openrouterUsage: 'openrouter_usage',
  // Requested so the free-spend gate can tell a free window from a BYOK one.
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

/**
 * Dimensions grouped by, in the API's vocabulary (`api_key_id`, not
 * `api_key`). `provider` is rejected upstream over windows past 31 days;
 * callers must gate on the window.
 */
export const DIMENSIONS = {
  model: 'model',
  provider: 'provider',
  apiKey: 'api_key_id',
  workspace: 'workspace',
} as const;

export type DimensionName = (typeof DIMENSIONS)[keyof typeof DIMENSIONS];

/**
 * Per-dimension label for a missing dimension value. Missing data must not
 * present as a named entity (`Unknown`); the grouping key stays `'unknown'`.
 */
const NOT_REPORTED_LABELS: Readonly<Record<DimensionName, string>> = Object.freeze({
  model: 'Model not reported',
  provider: 'Provider not reported',
  api_key_id: 'Key not reported',
  workspace: 'Workspace not reported',
});

const NOT_REPORTED_LABEL_SET: ReadonlySet<string> = new Set(Object.values(NOT_REPORTED_LABELS));

/** The not-reported sentinel for `dimension`, or a generic one for an unmodelled dimension. */
export function dimensionNotReportedLabel(dimension: DimensionName | string): string {
  // Own-property check: an unmodelled dimension named e.g. `toString` must
  // fall back, not inherit `Object.prototype` members via the record lookup.
  return Object.prototype.hasOwnProperty.call(NOT_REPORTED_LABELS, dimension)
    ? NOT_REPORTED_LABELS[dimension as DimensionName]
    : 'Dimension not reported';
}

/** Whether `label` is one of the not-reported sentinels. */
export function isNotReportedLabel(label: string): boolean {
  return NOT_REPORTED_LABEL_SET.has(label);
}

/**
 * Copies `row[from]` onto `row[to]` only when the target is absent
 * (`undefined` or `null` — a reported `0` still wins, never truthiness).
 */
function alias(row: AnalyticsRow, from: string, to: string): void {
  const value = row[from];
  if (value !== undefined && (row[to] === undefined || row[to] === null)) row[to] = value;
}

/**
 * Normalises wire column names onto the ones the helpers read
 * (`total_usage`→`cost`/`usage`, `tokens_prompt`→`prompt_tokens`, …) and
 * `created_at__<unit>` buckets onto the `date__<unit>` prefix. Also
 * synthesises `tokens_total` (saturated) when both halves are reported and
 * no total is — a half-reported row gets no total. Non-array input and
 * null/non-object rows degrade to no rows, never a crash.
 */
export function adaptRows(rows: readonly AnalyticsRow[]): AnalyticsRow[] {
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((row) => row !== null && typeof row === 'object')
    .map((row) => {
      const out: AnalyticsRow = { ...row };
      alias(out, 'total_usage', 'cost');
      alias(out, 'total_usage', 'usage');
      alias(out, 'tokens_prompt', 'prompt_tokens');
      alias(out, 'tokens_completion', 'completion_tokens');

      if (readNumber(out, 'tokens_total') === null) {
        const prompt = readNumber(out, 'tokens_prompt');
        const completion = readNumber(out, 'tokens_completion');
        if (prompt !== null && completion !== null) {
          const sum = prompt + completion;
          out.tokens_total = Math.max(-Number.MAX_VALUE, Math.min(Number.MAX_VALUE, sum));
        }
      }

      // Normalise the bucket onto `date__` unless a usable one is already
      // there; an unusable `date__` cell must not shadow a valid sibling.
      const bucketColumn = findBucketColumn(row);
      if (bucketColumn?.startsWith('created_at__')) {
        out[`date__${bucketColumn.slice('created_at__'.length)}`] = row[bucketColumn];
      } else if (!bucketColumn?.startsWith('date__') && isUsableBucketCell(row.created_at)) {
        out.date = row.created_at;
      }
      return out;
    });
}

/**
 * The label shown for a dimension: the enriched `<dimension>_label` prose
 * if present, else the raw id (read through the identifier path, or the
 * caller's pre-read grouping key), else a name column, else the
 * dimension's not-reported sentinel.
 */
export function readDimensionLabel(
  row: AnalyticsRow,
  dimension: DimensionName,
  rawId?: string | null
): string {
  const labelled = readString(row, `${dimension}_label`);
  if (labelled) return labelled;
  const raw = rawId !== undefined ? rawId : readIdentifierString(row, dimension);
  if (raw) return raw;
  return (
    readString(row, 'name') ??
    readString(row, 'display_name') ??
    dimensionNotReportedLabel(dimension)
  );
}
