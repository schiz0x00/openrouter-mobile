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
 * A decimal numeric string — exponent allowed, hex/`Infinity`/blank not.
 * `Number(...)` alone accepted far more than a measurement can be: `true`
 * became `1`, `[]` became a reported `0`, `[12.5]` became `12.5` and `'0x10'`
 * became `16`, fabricating spend/counts/weights out of the wrong JSON types.
 * Only a finite number cell, or a string in exactly this shape, is a number.
 */
const NUMERIC_CELL_RE = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

/**
 * Coerces a cell to a finite number, or `null` when it is absent or blank.
 *
 * The trim matters: a whitespace-only cell is *absent*, not zero. Without it
 * `Number('  ')` is 0, so a blank cell became a real measurement while
 * `readString` correctly called the same cell empty — the two readers
 * disagreed about what the same value meant.
 */
export function readNumber(row: AnalyticsRow, column: string): number | null {
  // Defence in depth for direct callers bypassing the schema (which now
  // isolates null rows): a null/non-object row reads as absent, never a
  // `TypeError` on `row[column]`.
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

/**
 * Invisible/format characters stripped from every label: C0/C1 controls,
 * bidi marks and overrides/isolates (U+200E/U+200F, U+202A\u2013U+202E,
 * U+2066\u2013U+2069), the line/paragraph separators U+2028/U+2029 (the only
 * Unicode separator code points the explicit ranges below would otherwise
 * miss: they render as a line break inside a label and a segment break for
 * screen readers, forging an extra apparent entry), U+FEFF, and the
 * zero-display spoofers a label-length cap
 * alone does not neutralise \u2014 U+200B ZWSP, U+2060 WORD JOINER (with the
 * invisible operators U+2061\u2013U+206F),
 * U+00AD SOFT HYPHEN, U+034F COMBINING GRAPHEME JOINER, U+061C ALM, U+070F,
 * U+08E2, U+115F/U+1160/U+3164/U+FFA0 fillers, U+17B4\u2013U+17B5 inherent Mn
 * marks, U+180B\u2013U+180F (Mongolian free variation selectors and vowel
 * separator), U+2800 BRAILLE PATTERN BLANK, variation selectors
 * U+FE00\u2013U+FE0E and the supplementary-plane U+E0100\u2013U+E01EF, the
 * interlinear anchors and format specials U+FFF0\u2013U+FFFB (incl.
 * U+FFF9\u2013U+FFFB), the format specials U+1BCA0\u2013U+1BCA3 and
 * U+1D173\u2013U+1D182, combining enclosing marks (U+20D0\u2013U+20FF) and the
 * Unicode tags (U+E0001, U+E0020\u2013U+E007F). Retaining any of these let two
 * names differing only by an invisible character render identically yet group
 * separately \u2014 split spend, or one provider visually impersonating another
 * \u2014 and let a 64-hex key hash interleaved with U+200B slip past the mask
 * test. The set mirrors the central `apiKey` mask in `series.ts` so a
 * decorated label is stripped at read time, not only when masked centrally.
 */
const PROSE_STRIP_RE =
  /[\u0000-\u001F\u007F-\u009F\u00AD\u034F\u061C\u070F\u08E2\u115F\u1160\u17B4-\u17B5\u180B-\u180F\u200B\u200E\u200F\u2028\u2029\u202A-\u202E\u2060-\u206F\u20D0-\u20FF\u2800\u3164\uFE00-\uFE0E\uFEFF\uFFA0\uFFF0-\uFFFB\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D182}\u{E0001}\u{E0020}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;
/**
 * Extra stripping for the identifier/key path only: U+200C ZWNJ, U+200D ZWJ
 * and U+FE0F (completing the variation selectors to U+FE00\u2013U+FE0F).
 * These are legitimate script characters in prose \u2014 ZWJ/ZWNJ join letters in
 * many scripts and build emoji sequences \u2014 so labels keep them (and keep
 * U+FE0F, the emoji-presentation selector); a raw id/hash never needs them,
 * and there they only defeat grouping and hash masking.
 */
const IDENTIFIER_STRIP_RE =
  /[\u0000-\u001F\u007F-\u009F\u00AD\u034F\u061C\u070F\u08E2\u115F\u1160\u17B4-\u17B5\u180B-\u180F\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060-\u206F\u20D0-\u20FF\u2800\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF0-\uFFFB\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D182}\u{E0001}\u{E0020}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;
const WHITESPACE_CP_RE = /^\s$/u;

/** Mirrors the strip regexes above for one code point (the bounded scan). */
function isStrippedCodePoint(cp: number, identifier: boolean): boolean {
  return (
    cp <= 0x1f ||
    (cp >= 0x7f && cp <= 0x9f) ||
    cp === 0x00ad ||
    cp === 0x034f ||
    cp === 0x061c ||
    cp === 0x070f ||
    cp === 0x08e2 ||
    cp === 0x115f ||
    cp === 0x1160 ||
    (cp >= 0x17b4 && cp <= 0x17b5) ||
    (cp >= 0x180b && cp <= 0x180f) ||
    cp === 0x200b ||
    cp === 0x200e ||
    cp === 0x200f ||
    (cp >= 0x2028 && cp <= 0x2029) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x206f) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    cp === 0x2800 ||
    cp === 0x3164 ||
    (cp >= 0xfe00 && cp <= 0xfe0e) ||
    cp === 0xfeff ||
    cp === 0xffa0 ||
    (cp >= 0xfff0 && cp <= 0xfffb) ||
    (cp >= 0x1bca0 && cp <= 0x1bca3) ||
    (cp >= 0x1d173 && cp <= 0x1d182) ||
    cp === 0xe0001 ||
    (cp >= 0xe0020 && cp <= 0xe007f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef) ||
    (identifier && (cp === 0x200c || cp === 0x200d || cp === 0xfe0f))
  );
}

/**
 * Strips invisibles, trims, and caps at 256 code points \u2014 without ever
 * materialising the whole cell as a code-point array. A cell of \u2264256 code
 * units cannot exceed 256 code points after stripping, so the short path is
 * a plain replace+trim. Longer cells are scanned code point by code point
 * and the scan stops once 256 are kept: O(n) time to the cap but O(256)
 * memory, where the old `[...stripped]` allocated a multi-million-entry
 * array for an oversized (up to the 16 MB body ceiling) cell on every read.
 * A truncated result keeps the pre-existing slice-after-trim shape (spaces
 * straddling the cap stay); only a fully scanned result is end-trimmed.
 */
function sanitiseCellText(text: string, identifier: boolean): string | null {
  if (text.length <= 256) {
    const stripped = text.replace(identifier ? IDENTIFIER_STRIP_RE : PROSE_STRIP_RE, '').trim();
    return stripped === '' ? null : stripped;
  }
  let out = '';
  let count = 0;
  let truncated = false;
  for (const cp of text) {
    if (isStrippedCodePoint(cp.codePointAt(0)!, identifier)) continue;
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
 * Reads a cell as a trimmed, invisibility-stripped string capped at 256 code
 * points, or `null`. Only string and finite-number cells are strings at all:
 * `String({})` (`'[object Object]'`), `String([1, 2])` (`'1,2'`) and
 * `String(true)` (`'true'`) used to become dimension keys/labels, grouping
 * and displaying fabricated names. Pass `{ identifier: true }` (or use
 * {@link readIdentifierString}) for a raw id/key cell, which additionally
 * strips ZWNJ/ZWJ/variation selectors that prose labels may legitimately
 * carry.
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
 * Whether a cell carries a *usable* time bucket: {@link parseBucket} accepts
 * it and the result is plausibly after the epoch. Presence alone is not
 * enough: the wire schema admits unknown cells (`z.record(z.string(),
 * z.unknown())`), so a `date__day` can be `true`/`{}`/`[]`, the string
 * `'not-a-date'` or an impossible calendar date, or the number `0` — all
 * "present" to a null/blank test, all rejected by `parseBucket` (or, for
 * `0`, landing exactly on the epoch). Letting any of those shadow a valid
 * `created_at__day` dropped the row from its chart and its spend vanished
 * (`buildTimeSeries` reports unreported/no-data). Null and blank cells fail
 * here too, via `parseBucket` returning `null`. The `> 0` plausibility line
 * also rejects pre-1970 nonsense `parseBucket` alone would accept.
 */
function isUsableBucketCell(value: unknown): boolean {
  const parsed = parseBucket(value);
  return parsed !== null && parsed.getTime() > 0;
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
  // Same schema-bypass defence as `readNumber`: no bucket, not a throw.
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

/**
 * Whether a string's leading `YYYY-MM-DD` names a real calendar day:
 * `true`/`false` when such a prefix is present (a trailing `T<time>` or
 * space is allowed), `null` when there is no prefix to judge. The
 * components are rebuilt through `Date.UTC` and compared back because both
 * `Date.UTC` and `Date.parse` silently roll an impossible date over —
 * `2026-02-31` becomes Mar 3 — which plotted malformed spend on a fabricated
 * bucket inside the window instead of dropping it.
 */
function calendarPrefixVerdict(text: string): boolean | null {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?=$|[T ])/.exec(text);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const rebuilt = new Date(Date.UTC(2000, month - 1, day));
  rebuilt.setUTCFullYear(year);
  return (
    rebuilt.getUTCFullYear() === year &&
    rebuilt.getUTCMonth() === month - 1 &&
    rebuilt.getUTCDate() === day
  );
}

/**
 * The only string shapes a bucket may take, anchored at both ends: a bare
 * calendar day, or a day plus a `T`/space time (`HH`, `HH:MM` or
 * `HH:MM:SS[.fraction]`) with an optional zone (`Z` or a `±HH:MM`/`±HHMM`
 * offset). Anything else — trailing garbage, a missing separator, a
 * zone word — is not a bucket.
 */
const STRICT_BUCKET_RE =
  /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2})(?::(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?([Zz]|[+-]\d{2}:?\d{2})?)?$/;

/**
 * Parses a bucket cell into a Date.
 *
 * The API sends a full ISO instant (`2025-01-01T00:00:00.000Z`) but has also
 * been observed sending a bare `YYYY-MM-DD`, so both are accepted. A bare date
 * is anchored to UTC midnight, never local midnight — bucketing is a UTC
 * concept throughout this app.
 *
 * String parsing is strict and full-string. The previous fallthrough handed
 * anything the calendar verdict did not explicitly condemn to `new Date(raw)`,
 * whose lenient Date.parse accepts trailing garbage (`2026-09-28junk` yields
 * an unrelated instant on V8) — a junk `date__day` then shadowed a valid
 * `created_at__day` sibling in {@link findBucketColumn} and dropped the row's
 * spend — and parses a zone-less datetime (`2026-09-28 12:00:00`) as *device
 * local*, shifting the bucket by the device's UTC offset. Here the whole
 * string must match {@link STRICT_BUCKET_RE}; the instant is rebuilt
 * zero-padded from validated components (the impossible-date verdict above
 * still runs first, so `2026-02-31T…` is refused before padding can make it
 * plausible), an absent zone is treated as UTC (`Z` appended, never local),
 * and an explicit offset is normalised to `±HH:MM` for the parser.
 */
export function parseBucket(value: unknown): Date | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Heuristic: seconds vs milliseconds.
    const ms = value < 1e12 ? value * 1000 : value;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  // Only a string (or the finite number above) can be a bucket: `String(...)`
  // on an array/object/boolean fabricated one (`[2026, 1, 1]` parsed as a date).
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (raw === '') return null;
  if (calendarPrefixVerdict(raw) === false) return null;
  const m = STRICT_BUCKET_RE.exec(raw);
  if (!m) return null;
  const [, year, month, day, hour, minute, second, fraction, zone] = m;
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
  /**
   * Spend. This — not `cost`, not `usage` — is the cost metric. Per
   * OpenRouter's analytics schema it is `sum(usage) +
   * sum(byok_usage_inference)`: true spend across credit and BYOK traffic,
   * so it does **not** exclude BYOK inference spend (see
   * `docs/research/user-account-statistics-endpoint-index.md` §2.4).
   */
  totalUsage: 'total_usage',
  /** Spend charged to OpenRouter credits, as opposed to BYOK. */
  openrouterUsage: 'openrouter_usage',
  /**
   * The BYOK component of spend, requested alongside `total_usage` so
   * `summarizeRows`' free-spend gate can tell a genuinely free window from
   * a BYOK-funded one even when the columns arrive separately.
   */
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

/**
 * What a row with no dimension value says about itself, per dimension. A
 * missing dimension must never present as a named entity (`Unknown` read as
 * a model/provider/key in bars, donuts and legends): missing data says so —
 * the same deliberate sentinel Activity uses (`summary.ts`'s "Model/Provider
 * not reported"). The grouping key stays `'unknown'`; only the *label*
 * changes, so distinct-count filters and pressability logic keying off the
 * key are untouched. Exported so `buildRanked`'s label-repair compares
 * against these sentinels (see {@link isNotReportedLabel}) rather than a
 * literal it has to keep in sync by hand.
 */
export const NOT_REPORTED_LABELS: Readonly<Record<DimensionName, string>> = Object.freeze({
  model: 'Model not reported',
  provider: 'Provider not reported',
  api_key_id: 'Key not reported',
  workspace: 'Workspace not reported',
});

const NOT_REPORTED_LABEL_SET: ReadonlySet<string> = new Set(Object.values(NOT_REPORTED_LABELS));

/**
 * The not-reported sentinel label for `dimension`, or the generic
 * `'Dimension not reported'` for a dimension this app does not model — the
 * fallback {@link readDimensionLabel} uses when a row carries neither a
 * label, nor a raw id, nor a name.
 */
export function dimensionNotReportedLabel(dimension: DimensionName | string): string {
  switch (dimension) {
    case DIMENSIONS.model:
      return NOT_REPORTED_LABELS.model;
    case DIMENSIONS.provider:
      return NOT_REPORTED_LABELS.provider;
    case DIMENSIONS.apiKey:
      return NOT_REPORTED_LABELS.api_key_id;
    case DIMENSIONS.workspace:
      return NOT_REPORTED_LABELS.workspace;
    default:
      return 'Dimension not reported';
  }
}

/** Whether `label` is one of the {@link NOT_REPORTED_LABELS} sentinels. */
export function isNotReportedLabel(label: string): boolean {
  return NOT_REPORTED_LABEL_SET.has(label);
}

/* --------------------------------------------------------- column naming -- */

/**
 * Copies `row[from]` onto `row[to]`, but only when the target is still
 * absent — `undefined` **or** `null`. Wire rows are
 * `Record<string, string | number | null>` and every other reader defines
 * `null` as absent (`readNumber`, `firstReported`), so `{ total_usage: 5,
 * cost: null }` kept its null `cost` through adaptation: the `cost` series
 * read it as `$0` while `summarizeRows` reported the same rows' spend from
 * `total_usage` — the exact disagreement `adaptRows` exists to prevent. A
 * reported `0` still wins: the test is null/undefined, never truthiness.
 */
function alias(row: AnalyticsRow, from: string, to: string): void {
  const value = row[from];
  if (value !== undefined && (row[to] === undefined || row[to] === null)) row[to] = value;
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
 * and a row that already carries the canonical name is left untouched — with
 * one exception: `tokens_total` is *synthesised* as prompt + completion on a
 * row that carries both halves but no total of its own, so a screen that
 * reports tokens from the total column and a screen that reports them from
 * the halves agree. A row reporting only one half gets no total: half a
 * measurement must not fabricate the whole.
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
  // A null/non-object element (a direct caller bypassing the schema, which
  // now isolates such rows) is skipped rather than crashing the spread /
  // `Object.keys(row)` below: its neighbours still adapt and report.
  return rows
    .filter((row) => row !== null && typeof row === 'object')
    .map((row) => {
      const out: AnalyticsRow = { ...row };
      alias(out, 'total_usage', 'cost');
      alias(out, 'total_usage', 'usage');
      alias(out, 'tokens_prompt', 'prompt_tokens');
      alias(out, 'tokens_completion', 'completion_tokens');

      // Synthesise `tokens_total` only when *both* halves are reported for
      // this row (`readNumber` non-null — a blank/invalid half is not a
      // measurement) and the row carries no total of its own: a reported
      // total, `0` included, always wins, and a half-reported row is left
      // absent rather than totalled from one half. This is the one home for
      // the synthesis the Usage series used to apply per screen; rows it
      // cannot total simply have no `tokens_total` cell, which every reader
      // already treats as unreported.
      if (readNumber(out, 'tokens_total') === null) {
        const prompt = readNumber(out, 'tokens_prompt');
        const completion = readNumber(out, 'tokens_completion');
        if (prompt !== null && completion !== null) {
          // Saturate at ±MAX_VALUE: a hostile pair (1e308 + 1e308) must never
          // write `Infinity` into the row every downstream reader trusts —
          // `readNumber` would then refuse the very total adaptation made.
          const sum = prompt + completion;
          out.tokens_total = Math.max(-Number.MAX_VALUE, Math.min(Number.MAX_VALUE, sum));
        }
      }

      // One `Object.keys` for the whole bucket decision, and a `date__` key
      // whose value is not a usable bucket (null/blank, wrong JSON type,
      // garbage or impossible date string, numeric `0`) counts as absent: it
      // must not shadow a valid `created_at__` bucket (the normalised copy
      // overwrites the unusable cell).
      const keys = Object.keys(row);
      const hasDateBucket = keys.some((k) => k.startsWith('date__') && isUsableBucketCell(row[k]));
      if (!hasDateBucket) {
        const createdKey = keys.find(
          (k) => k.startsWith('created_at__') && isUsableBucketCell(row[k])
        );
        const source = createdKey ?? (isUsableBucketCell(row.created_at) ? 'created_at' : null);
        if (source) {
          const suffix = source.startsWith('created_at__')
            ? source.slice('created_at__'.length)
            : '';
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
 * the raw id, fall back to a name column, and finally to the dimension's
 * not-reported sentinel ({@link dimensionNotReportedLabel}) — never a bare
 * "Unknown", which presented missing data as a named entity in ranked
 * bars and donut slices.
 */
export function readDimensionLabel(
  row: AnalyticsRow,
  dimension: DimensionName,
  rawId?: string | null
): string {
  const labelled = readString(row, `${dimension}_label`);
  if (labelled) return labelled;
  // The raw dimension cell is an identifier, not prose: read it through the
  // identifier path so a hash interleaved with ZWSP/ZWJ/variation selectors
  // still compares equal to its grouping key (and still matches the hash
  // mask), while a genuine prose label above keeps its script characters.
  // A caller that already read this cell for its grouping key (`buildRanked`)
  // passes it as `rawId` so the cell is not regex-scanned and re-capped a
  // second time for every row; `null` there means the cell was absent.
  const raw = rawId !== undefined ? rawId : readIdentifierString(row, dimension);
  if (raw) return raw;
  return (
    readString(row, 'name') ??
    readString(row, 'display_name') ??
    dimensionNotReportedLabel(dimension)
  );
}
