/**
 * Headline numbers.
 *
 * Two sources feed the same summary shape:
 *   - `ActivityItem[]` from `GET /api/v1/activity` (the 30-day rollup), and
 *   - `AnalyticsRow[]` from `POST /analytics/query` (arbitrary range).
 *
 * Both are pre-aggregated by the server, so the app's job is arithmetic, not
 * fetching. Getting that arithmetic right matters more than it looks: these
 * numbers are the reason someone opens the app.
 *
 * Cost convention, stated once because it is easy to get backwards:
 * `usage` / `cost` on an activity row is **OpenRouter credit spend in USD** and
 * is a positive magnitude. `total_usage` on `/credits` is *credits used*, also
 * a magnitude. Balance is `total_credits - total_usage`. Nothing here subtracts
 * a "usage" that might arrive signed.
 */

import type { ActivityItem, AnalyticsRow } from '../api/schemas';
import { hasImpossibleCalendarPrefix } from '../format/dates';
import { readNumber, readNumberOrZero } from './rows';
import type { RankedItem } from './series';

/**
 * Saturating accumulation. Individual huge-but-finite reported values render
 * fine (the formatters switch to exponential notation), but an unchecked sum
 * of two `1e308` rows overflows to `Infinity`, which every formatter dashes —
 * and a dash under "credit spend only" reads as *not reported* for a value
 * that very much was. Clamping each accumulation at `±Number.MAX_VALUE`
 * keeps the magnitude renderable (exponentially) instead of erasing it;
 * saturation preserves every single-field rendering exactly.
 */
export function saturate(value: number): number {
  return Number.isNaN(value)
    ? value
    : Math.min(Number.MAX_VALUE, Math.max(-Number.MAX_VALUE, value));
}

export function saturatedAdd(a: number, b: number): number {
  return saturate(a + b);
}

/**
 * Floors a *final accumulated* request/token count at 0. Spend legitimately
 * goes negative (a refund is real money back), but a request or token count
 * cannot be negative in any state a server can mean — a negative accumulated
 * total is an impossible quantity that must never render as a measured fact
 * ("−5 requests"). The floor is applied to the final sum, never per row, so
 * legitimate offsetting corrections still net correctly (`+10` then `−3` is
 * `7`, not `10`); only a total that lands below zero reads as `0`. Callers
 * floor counts only — costs stay signed.
 */
function floorCount(value: number): number {
  return Math.max(0, saturate(value));
}

/* ------------------------------------------------- label/day cleaning -- */

/**
 * The prose invisibles `readString` (`lib/analytics/rows`) strips from
 * `/analytics/query` cells: C0/C1 controls, the zero-display spoofers
 * (`U+200B` ZWSP, `U+2060` WORD JOINER with the invisible operators
 * `U+2061`-`U+206F`, `U+00AD` SOFT HYPHEN, `U+034F` COMBINING GRAPHEME
 * JOINER, `U+061C` ALM, `U+070F` SAM, `U+08E2` ARABIC MARK, `U+115F`/
 * `U+1160`/`U+3164`/`U+FFA0` fillers, `U+17B4`-`U+17B5` inherent Mn
 * marks, `U+180B`-`U+180F` Mongolian free variation selectors and
 * vowel separator, `U+2800` BRAILLE PATTERN BLANK), the bidi
 * marks/overrides/isolates (`U+200E/U+200F`, `U+202A`-`U+202E`,
 * `U+2066`-`U+2069`), the line/paragraph separators `U+2028`/`U+2029`
 * (LINE SEPARATOR / PARAGRAPH SEPARATOR — the only Unicode separator
 * code points the explicit ranges below would otherwise miss: they
 * render as a line break inside a label and a segment break for screen
 * readers, forging an extra apparent entry), variation selectors
 * `U+FE00`-`U+FE0E` and the
 * supplementary-plane `U+E0100`-`U+E01EF`, combining enclosing marks
 * (`U+20D0`-`U+20FF`), `U+FEFF`, the interlinear anchors and format
 * specials (`U+FFF0`-`U+FFFB`, incl. `U+FFF9`-`U+FFFB`), the format
 * specials `U+1BCA0`-`U+1BCA3` and `U+1D173`-`U+1D182`, and the
 * Unicode tags (`U+E0001`, `U+E0020`-`U+E007F`). Applied here to
 * `/activity`'s model/provider strings, which arrive through a
 * different producer and were previously copied verbatim into chart
 * labels, accessibility text and the `/model/[id]` route param. This
 * set mirrors `rows.ts`'s `PROSE_STRIP_RE` code point for code point:
 * a label carrying only an extended invisible (say `U+034F`, `U+2065`,
 * `U+2800` or `U+E0101`) must group with its clean spelling here
 * exactly as it does there.
 */
const CONTROL_RE =
  /[\u0000-\u001F\u007F-\u009F\u00AD\u034F\u061C\u070F\u08E2\u115F\u1160\u17B4-\u17B5\u180B-\u180F\u200B\u200E\u200F\u2028\u2029\u202A-\u202E\u2060-\u206F\u20D0-\u20FF\u2800\u3164\uFE00-\uFE0E\uFEFF\uFFA0\uFFF0-\uFFFB\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D182}\u{E0001}\u{E0020}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;

/**
 * The identifier-class superset `readIdentifierString` (`lib/analytics/rows`)
 * strips for a raw id/key cell: the extended prose set above (incl.
 * `U+070F`/`U+08E2`, `U+180B`-`U+180F`, `U+206A`-`U+206F`, `U+2800`,
 * `U+FFF0`-`U+FFFB`, `U+E0100`-`U+E01EF`, `U+1BCA0`-`U+1BCA3` and
 * `U+1D173`-`U+1D182`) plus `U+200C` ZWNJ, `U+200D` ZWJ and `U+FE0F`
 * (completing the variation selectors to `U+FE00`-`U+FE0F`; prose
 * already strips `U+FE00`-`U+FE0E`). Those are
 * legitimate script/emoji characters in prose, so a *label* keeps
 * them -- but a model id is a route key (`/model/[id]`), never prose: left
 * in, `openai/<FE0B>gpt-5` groups apart from `openai/gpt-5` (splitting its
 * spend and inflating the distinct-model count) while looking identical,
 * and a tap routes the invisible-carrying spelling, which 404s. The
 * grouping/route key therefore uses this identifier set while the display
 * label stays prose-cleaned (see `GroupTotal.label`), exactly as
 * `buildRanked` splits its identifier key from its dimension label.
 */
const IDENTIFIER_CONTROL_RE =
  /[\u0000-\u001F\u007F-\u009F\u00AD\u034F\u061C\u070F\u08E2\u115F\u1160\u17B4-\u17B5\u180B-\u180F\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060-\u206F\u20D0-\u20FF\u2800\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF0-\uFFFB\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D182}\u{E0001}\u{E0020}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;

/** Caps a string at `max` code points without splitting a surrogate pair. */
function capCodePoints(value: string, max: number): string {
  // Fast path: code units ≤ max implies code points ≤ max.
  if (value.length <= max) return value;
  let out = '';
  let count = 0;
  for (const cp of value) {
    if (count >= max) break;
    out += cp;
    count += 1;
  }
  return out;
}

/**
 * Sanitises one `/activity` display string (model or provider): numbers are
 * stringified, every other type is absent; controls/bidi are stripped, the
 * result is trimmed and capped at 256 code points — mirroring `readString`.
 * `null` means nothing usable was reported (absent, blank, or nothing but
 * controls/whitespace), so callers fall back to the `'unknown'` sentinel key
 * instead of grouping a blank or padded variant as its own entity. The
 * length fast-path bounds the regex work on an unbounded (multi-MB) cell:
 * after trimming, only the first 4096 code units can influence a
 * 256-code-point label.
 */
function cleanLabelWith(value: unknown, strip: RegExp): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  if (typeof value === 'number' && !Number.isFinite(value)) return null;
  const trimmed = String(value).trim();
  const bounded = trimmed.length > 4096 ? trimmed.slice(0, 4096) : trimmed;
  const stripped = bounded.replace(strip, '').trim();
  if (stripped === '') return null;
  return capCodePoints(stripped, 256);
}

/** Prose cleaning for a display label: ZWNJ/ZWJ and U+FE0F survive. */
function cleanLabel(value: unknown): string | null {
  return cleanLabelWith(value, CONTROL_RE);
}

/**
 * Identifier cleaning for a grouping/route key: like {@link cleanLabel} plus
 * ZWNJ/ZWJ/variation-selector stripping, mirroring `readIdentifierString`.
 * `null` means nothing usable remains as an *identifier* (a string of only
 * joiners/variation selectors is displayable prose but routes nowhere), so
 * callers fall back to the `'unknown'` sentinel key.
 */
function cleanIdentifierKey(value: unknown): string | null {
  return cleanLabelWith(value, IDENTIFIER_CONTROL_RE);
}

/**
 * The strict calendar day (`YYYY-MM-DD`) a `/activity` date string denotes,
 * or `null` when it does not denote one. A bare day must match the shape
 * exactly and round-trip through the calendar (`2026-02-30` does not become
 * 2 March); an ISO timestamp is accepted only when it parses and its day
 * part round-trips, and is normalised to that day. Anything else —
 * `'unknown'`, `'2026-09-28garbage'`, blank — is not a day, so it cannot
 * mint a duplicate same-label day row or inflate the active-day count.
 */
export function validCalendarDay(value: unknown): string | null {
  const cleaned = cleanLabel(value);
  if (cleaned === null) return null;
  const day = cleaned.length === 10 ? cleaned : cleaned.includes('T') ? cleaned.slice(0, 10) : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  if (cleaned.length > 10 && Number.isNaN(Date.parse(cleaned))) return null;
  const year = Number(day.slice(0, 4));
  const month = Number(day.slice(5, 7));
  const date = Number(day.slice(8, 10));
  const parsed = new Date(Date.UTC(year, month - 1, date));
  // `Date.UTC` maps years 0–99 onto 1900–1999; pin the year before checking.
  parsed.setUTCFullYear(year);
  return parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === date
    ? day
    : null;
}

export interface ActivitySummary {
  totalCost: number;
  byokCost: number;
  requests: number;
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  /**
   * reasoning / completion. `null` when there were no completion tokens or
   * no row ever reported `reasoning_tokens` — unreported is unavailable,
   * not a measured 0%.
   */
  reasoningShare: number | null;
  /** Days in the window that had at least one request. */
  activeDays: number;
  distinctModels: number;
  distinctProviders: number;
  /**
   * Mean cost per request. `null` with no requests **or when spend was
   * never reported** (`hasSpend` false) — an absent spend column folded to
   * `totalCost === 0` must not read as a measured $0.00-per-request average.
   */
  costPerRequest: number | null;
  /**
   * Mean tokens per request (prompt + completion). `null` with no requests
   * or when the token columns were not completely reported (`hasTokens`
   * false) — a prompt-only sum is not a token total.
   */
  tokensPerRequest: number | null;
  topModels: RankedItem[];
  topProviders: RankedItem[];
  /** True when no row carried requests, spend, or tokens at all. */
  isEmpty: boolean;
  /** Any row reported `reasoning_tokens` (measured 0 counts as reported). */
  hasReasoning: boolean;
  /** Any row reported `usage` spend (measured 0 counts as reported). */
  hasSpend: boolean;
  /** Alias of {@link ActivitySummary.hasSpend} (the "reported" vocabulary). */
  spendReported: boolean;
  /**
   * Both token sides were reported somewhere in the row set
   * (`prompt_tokens` and `completion_tokens` each carried by at least one
   * row; a reported 0 counts). A prompt-only set is half-reported, so its
   * sum must not print as a token total.
   */
  hasTokens: boolean;
  /** Alias of {@link ActivitySummary.hasTokens} (the "reported" vocabulary). */
  tokensReported: boolean;
  /**
   * The reportable token total: prompt + completion (saturated) when
   * {@link hasTokens}, else `null`. Activity rows carry no `tokens_total`
   * column, so this is the halves total or nothing — kept as its own field
   * (rather than re-deriving `promptTokens + completionTokens` at call
   * sites, which can overflow to `Infinity` there) so consumers gate on
   * `totalTokens !== null` instead of the both-halves `hasTokens`.
   */
  totalTokens: number | null;
  /** `totalTokens !== null` — a token total exists to show. */
  totalTokensReported: boolean;
  /**
   * Requests happened and every one of them was free: `requests > 0` and
   * **every row reported** `usage === 0` *and* `byok_usage_inference === 0`.
   * The per-row gate, not the net total, is what makes this honest:
   * `hasSpend && totalCost === 0` also fired for a BYOK-only window (credit
   * `$0` beside BYOK spend), a `+$5/−$5` refund offset netting to zero, and
   * a mixed reported-zero/unreported row set. This is the state a `$0.00`
   * hero must not be allowed to hide — the activity is real, only the spend
   * is absent. Unreported spend is not free spend.
   */
  spendFree: boolean;
  /** Any requests, spend, or tokens at all — there is something to show. */
  hasActivity: boolean;
  /**
   * Spend was reported and totals exactly 0. `false` when spend went
   * unreported: an absent column folded to 0 is not a measured zero spend.
   */
  spendIsZero: boolean;
}

/**
 * Summarises the `/activity` rollup.
 *
 * `reasoning_tokens` is a **subset of** `completion_tokens` (confirmed by
 * OpenRouter's activity-export docs), so it is never added on top.
 */
interface GroupTotal {
  cost: number;
  requests: number;
  tokens: number;
  /**
   * Per-group token presence (mirrors `summarizeRows`' global flags and
   * `buildRanked`'s per-item flags): whether any row in this group reported
   * `prompt_tokens` / `completion_tokens` (a measured 0 counts). The summed
   * `tokens` may only be exposed as a total when *both* are true — a
   * prompt-only group sum is half a measurement, so `toRanked` exposes
   * `tokens: 0` with `hasTokens: false` for it instead of dressing the half
   * up as the group's token total.
   */
  promptReported: boolean;
  completionReported: boolean;
  /**
   * Prose-cleaned display label for the group, kept apart from the map key:
   * the key is identifier-cleaned (it routes /model/[id] and decides
   * grouping) while the label may legitimately carry ZWNJ/ZWJ/variation
   * selectors. First row wins, as in `buildRanked`'s first-label rule —
   * rows merged into one group differ only by those invisibles.
   */
  label: string;
}

export function summarizeActivity(rows: readonly ActivityItem[]): ActivitySummary {
  const modelTotals = new Map<string, GroupTotal>();
  const providerTotals = new Map<string, GroupTotal>();
  const days = new Set<string>();

  let totalCost = 0;
  let byokCost = 0;
  let requests = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let reasoningTokens = 0;
  // Presence, not magnitude: a rollup that never reported `reasoning_tokens`
  // has no reasoning share to state — unavailable (null), not a confident 0%.
  // The same presence discipline now covers spend and tokens: `usage` folded
  // with `?? 0` made an unreported spend column read as a measured free
  // window (`costPerRequest` $0.00, `spendFree` true), and a prompt-only
  // token sum printed as a token total.
  let hasReasoning = false;
  let hasSpend = false;
  let promptReported = false;
  let completionReported = false;

  // Per-call clean caches. The rollup is day × model × provider, so the same
  // ≤30 date strings and bounded model/provider spellings repeat on
  // overwhelmingly most rows, while each clean is a trim + global-regex
  // replace (+trim), and the day clean adds a `Date.UTC` round-trip — paid
  // three times per row, synchronously, on every fetch's new rows identity.
  // Keyed by the raw value and discarded when this call returns (no
  // cross-fetch retention), `Map.has` so a cached `null` (garbage date,
  // blank/control-only label) hits too. Restricted to the string/number
  // inputs the cleans accept — anything else goes straight through
  // uncached, exactly as before. Semantics-preserving by construction: a
  // hit returns precisely what the uncached clean would have computed for
  // that identical input.
  const dayCache = new Map<string | number, string | null>();
  const cachedValidCalendarDay = (value: unknown): string | null => {
    if (typeof value !== 'string' && typeof value !== 'number') return validCalendarDay(value);
    if (dayCache.has(value)) return dayCache.get(value) ?? null;
    const cleaned = validCalendarDay(value);
    dayCache.set(value, cleaned);
    return cleaned;
  };
  const identifierCache = new Map<string | number, string | null>();
  const cachedCleanIdentifierKey = (value: unknown): string | null => {
    if (typeof value !== 'string' && typeof value !== 'number') return cleanIdentifierKey(value);
    if (identifierCache.has(value)) return identifierCache.get(value) ?? null;
    const cleaned = cleanIdentifierKey(value);
    identifierCache.set(value, cleaned);
    return cleaned;
  };
  const labelCache = new Map<string | number, string | null>();
  const cachedCleanLabel = (value: unknown): string | null => {
    if (typeof value !== 'string' && typeof value !== 'number') return cleanLabel(value);
    if (labelCache.has(value)) return labelCache.get(value) ?? null;
    const cleaned = cleanLabel(value);
    labelCache.set(value, cleaned);
    return cleaned;
  };

  for (const row of rows) {
    // Defence in depth for direct callers bypassing the schema (which now
    // isolates null rows): a null/non-object row is skipped, never a
    // `TypeError` here, and its neighbours still total.
    if (row === null || typeof row !== 'object') continue;
    const cost = row.usage ?? 0;
    totalCost = saturatedAdd(totalCost, cost);
    if (row.usage != null) hasSpend = true;
    byokCost = saturatedAdd(byokCost, row.byok_usage_inference ?? 0);
    requests = saturatedAdd(requests, row.requests ?? 0);
    promptTokens = saturatedAdd(promptTokens, row.prompt_tokens ?? 0);
    const rowPromptReported = row.prompt_tokens != null;
    if (rowPromptReported) promptReported = true;
    completionTokens = saturatedAdd(completionTokens, row.completion_tokens ?? 0);
    const rowCompletionReported = row.completion_tokens != null;
    if (rowCompletionReported) completionReported = true;
    if (row.reasoning_tokens != null) hasReasoning = true;
    reasoningTokens = saturatedAdd(reasoningTokens, row.reasoning_tokens ?? 0);

    // Only a real calendar day counts as an active day: a raw trimmed
    // string let '2026-09-28garbage' mint a second "same-label" day and
    // '2026-02-30' count as a day that never existed.
    const day = cachedValidCalendarDay(row.date);
    if (day !== null && (row.requests ?? 0) > 0) days.add(day);

    const rowTokens = saturatedAdd(row.prompt_tokens ?? 0, row.completion_tokens ?? 0);
    const rowRequests = row.requests ?? 0;
    // Sanitised at the producer: blank/padded/control-carrying variants of
    // one model must not split into duplicate groups (or sail through the
    // `??` fallback as a blank bar), and nothing unbounded may reach a
    // label, an accessibility string or a route param. Absent after
    // cleaning is the `'unknown'` sentinel key — the distinct-count filter
    // below still recognises it, and `toRanked` gives it an honest label.
    // Key and label are split: the *key* is identifier-cleaned (ZWJ/ZWNJ/
    // variation selectors stripped, mirroring `readIdentifierString`) so
    // `openai/<FE0B>gpt-5` groups with — and routes as — `openai/gpt-5`,
    // while the *label* stays prose-cleaned so a legitimate joiner in a
    // provider name survives display. `Activity` routes `item.key`
    // verbatim (trim-only), so the key is the load-bearing string.
    const modelKey = cachedCleanIdentifierKey(row.model) ?? 'unknown';
    const mg = modelTotals.get(modelKey) ?? {
      cost: 0,
      requests: 0,
      tokens: 0,
      promptReported: false,
      completionReported: false,
      label: cachedCleanLabel(row.model) ?? modelKey,
    };
    mg.cost = saturatedAdd(mg.cost, cost);
    mg.requests = saturatedAdd(mg.requests, rowRequests);
    mg.tokens = saturatedAdd(mg.tokens, rowTokens);
    mg.promptReported = mg.promptReported || rowPromptReported;
    mg.completionReported = mg.completionReported || rowCompletionReported;
    modelTotals.set(modelKey, mg);

    const providerKey = cachedCleanIdentifierKey(row.provider_name) ?? 'unknown';
    const pg = providerTotals.get(providerKey) ?? {
      cost: 0,
      requests: 0,
      tokens: 0,
      promptReported: false,
      completionReported: false,
      label: cachedCleanLabel(row.provider_name) ?? providerKey,
    };
    pg.cost = saturatedAdd(pg.cost, cost);
    pg.requests = saturatedAdd(pg.requests, rowRequests);
    pg.tokens = saturatedAdd(pg.tokens, rowTokens);
    pg.promptReported = pg.promptReported || rowPromptReported;
    pg.completionReported = pg.completionReported || rowCompletionReported;
    providerTotals.set(providerKey, pg);
  }

  const hasTokens = promptReported && completionReported;

  // `spendFree`'s per-row gate: every row *reported* credit spend of exactly
  // 0 and BYOK spend of exactly 0. A row that reported nothing (`null`/
  // absent) fails the `=== 0` check, as does any negative (refund) row and
  // any BYOK-only row — none of those is a measured free request. Non-object
  // rows skipped in the loop above are excluded here too, so a direct
  // caller's `[null, validRow]` neither throws on `r.usage` nor falsifies
  // the gate for the valid rows that remain.
  const objectRows = rows.filter((r) => r !== null && typeof r === 'object');
  const everyUsageReportedZero = objectRows.length > 0 && objectRows.every((r) => r.usage === 0);
  const everyByokReportedZero =
    objectRows.length > 0 && objectRows.every((r) => r.byok_usage_inference === 0);

  const toRanked = (
    totals: Map<string, GroupTotal>,
    limit: number,
    notReportedLabel: string
  ): RankedItem[] => {
    const positiveTotal = [...totals.values()].reduce(
      (s, v) => saturatedAdd(s, Math.max(0, v.cost)),
      0
    );
    const hasShare = positiveTotal > 0;
    // The token figure a group may claim: its summed halves only when both
    // were reported for that group (mirroring `buildRanked`'s
    // `reportableTokens` and `summarizeRows`' `hasTokens`), else 0 — the
    // same value the item exposes below, so the sort never orders a
    // half-reported group by a hidden half-measurement its row disowns.
    // Floored at the group's final accumulated count (never per row, so
    // offsetting corrections inside the group still net) — a negative
    // token/request total is impossible to read as a measurement.
    const reportableTokens = (g: GroupTotal): number =>
      g.promptReported && g.completionReported ? floorCount(g.tokens) : 0;
    // Sort value desc -> tokens desc -> requests desc -> key asc (mirrors
    // buildRanked), so a zero-spend ranking orders by real activity.
    const sorted = [...totals.entries()].sort((a, b) => {
      if (b[1].cost !== a[1].cost) return b[1].cost - a[1].cost;
      if (reportableTokens(b[1]) !== reportableTokens(a[1])) {
        return reportableTokens(b[1]) - reportableTokens(a[1]);
      }
      if (floorCount(b[1].requests) !== floorCount(a[1].requests)) {
        return floorCount(b[1].requests) - floorCount(a[1].requests);
      }
      return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
    });
    const head = sorted.slice(0, limit);
    const tail = sorted.slice(limit);
    // A real group literally named `__other__` collides with the folded-tail
    // sentinel pushed below: two items would share one React key, and the
    // real group would be treated as the aggregate. Rename only that group,
    // and only when a tail will actually fold in this list — its label and
    // (lack of a `/`) route behaviour are unchanged.
    const headKeys = new Set(head.map(([key]) => key));
    const repairOtherCollision = (key: string): string => {
      if (key !== '__other__' || tail.length === 0) return key;
      let renamed = '__other__#name';
      while (headKeys.has(renamed)) renamed += '#name';
      return renamed;
    };
    const items: RankedItem[] = head.map(([key, g]) => ({
      key: repairOtherCollision(key),
      // The sentinel keeps key `'unknown'` (distinct-count filter and
      // pressability logic key off it) but never presents as a ranked
      // entity named "unknown"/blank: missing data says so. Every other
      // group presents its prose-cleaned label, which may differ from the
      // identifier-cleaned key only by characters prose legitimately
      // carries (ZWJ/ZWNJ/variation selectors) — the invisible-carrying
      // spelling must never be the routing key, and need not be the label.
      label: key === 'unknown' ? notReportedLabel : g.label !== '' ? g.label : key,
      value: g.cost,
      // Negative (refund) values carry no share of the positive total;
      // values themselves are never clamped (bars still show -$5.00).
      share: g.cost > 0 && positiveTotal > 0 ? saturate(g.cost / positiveTotal) : 0,
      hasShare: g.cost < 0 ? false : hasShare,
      requestCount: floorCount(g.requests),
      tokens: reportableTokens(g),
      hasTokens: g.promptReported && g.completionReported,
      totalTokens: g.promptReported && g.completionReported ? reportableTokens(g) : null,
    }));
    // Shares are computed against the *grand* total, so dropping the tail
    // without accounting for it renders bars whose shares sum to less than
    // 100% with nothing saying why. One collapsed row makes the picture honest.
    if (tail.length > 0) {
      const rest = tail.reduce((s, [, g]) => saturatedAdd(s, g.cost), 0);
      // The folded token figure is only a total when every folded group's
      // token figure is one — the same rule `collapseRanked` applies to a
      // folded tail of `RankedItem`s. One half-reported group (prompt-only
      // or completion-only) makes the fold unavailable (`0` +
      // `hasTokens: false`), never a partial sum presented as the tail's
      // total.
      const restHasTokens = tail.every(([, g]) => g.promptReported && g.completionReported);
      const restTokens = restHasTokens
        ? floorCount(tail.reduce((s, [, g]) => saturatedAdd(s, g.tokens), 0))
        : 0;
      const restRequests = floorCount(tail.reduce((s, [, g]) => saturatedAdd(s, g.requests), 0));
      items.push({
        key: '__other__',
        label: `Other · ${tail.length} more`,
        value: rest,
        share: rest > 0 && positiveTotal > 0 ? saturate(rest / positiveTotal) : 0,
        hasShare: rest > 0 ? hasShare : false,
        requestCount: restRequests,
        tokens: restTokens,
        hasTokens: restHasTokens,
        totalTokens: restHasTokens ? restTokens : null,
      });
    }
    return items;
  };

  // Final-total count floors (see `floorCount`): negative request/token
  // accumulations are impossible quantities and must not render as facts,
  // while spend (`totalCost`/`byokCost`) stays signed — a refund is real.
  // Every derived figure below reads the floored counts, so deltas and
  // per-request maths inherit the same floor.
  const flooredRequests = floorCount(requests);
  const flooredPromptTokens = floorCount(promptTokens);
  const flooredCompletionTokens = floorCount(completionTokens);
  const flooredReasoningTokens = floorCount(reasoningTokens);

  const hasActivityFlag =
    flooredRequests > 0 ||
    totalCost !== 0 ||
    saturatedAdd(
      saturatedAdd(flooredPromptTokens, flooredCompletionTokens),
      flooredReasoningTokens
    ) > 0;

  return {
    totalCost,
    byokCost,
    requests: flooredRequests,
    promptTokens: flooredPromptTokens,
    completionTokens: flooredCompletionTokens,
    reasoningTokens: flooredReasoningTokens,
    reasoningShare:
      hasReasoning && flooredCompletionTokens > 0
        ? saturate(flooredReasoningTokens / flooredCompletionTokens)
        : null,
    activeDays: days.size,
    distinctModels: [...modelTotals.keys()].filter((k) => k !== 'unknown' && k.trim() !== '')
      .length,
    distinctProviders: [...providerTotals.keys()].filter((k) => k !== 'unknown' && k.trim() !== '')
      .length,
    costPerRequest: hasSpend && flooredRequests > 0 ? saturate(totalCost / flooredRequests) : null,
    tokensPerRequest:
      hasTokens && flooredRequests > 0
        ? saturate(saturatedAdd(flooredPromptTokens, flooredCompletionTokens) / flooredRequests)
        : null,
    topModels: toRanked(modelTotals, 8, 'Model not reported'),
    topProviders: toRanked(providerTotals, 8, 'Provider not reported'),
    isEmpty: !hasActivityFlag,
    spendFree: flooredRequests > 0 && everyUsageReportedZero && everyByokReportedZero,
    hasActivity: hasActivityFlag,
    hasReasoning,
    hasSpend,
    spendReported: hasSpend,
    hasTokens,
    tokensReported: hasTokens,
    totalTokens: hasTokens
      ? floorCount(saturatedAdd(flooredPromptTokens, flooredCompletionTokens))
      : null,
    totalTokensReported: hasTokens,
    spendIsZero: hasSpend && totalCost === 0,
  };
}

export interface RowSummary {
  totalCost: number;
  requests: number;
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  reasoningShare: number | null;
  /**
   * Mean cost per request. `null` with no requests or when spend was never
   * reported (`hasSpend` false) — never a folded-to-0 average.
   */
  costPerRequest: number | null;
  /**
   * Mean tokens per request over the reportable total ({@link totalTokens}):
   * the complete halves when reported, else a server-reported total. `null`
   * with no requests or when neither form was reported — a prompt-only
   * halves sum alone still does not divide into an average.
   */
  tokensPerRequest: number | null;
  isEmpty: boolean;
  /** Any row reported `reasoning_tokens` (measured 0 counts as reported). */
  hasReasoning: boolean;
  /** Any row carried a request count column (measured 0 counts). */
  requestsReported: boolean;
  /**
   * Any row reported spend under `total_usage`/`usage`/`cost` (a measured 0
   * counts). Without it `totalCost` is merely the absent column folded to
   * 0, so `costPerRequest`/`spendFree`/`spendIsZero` must stay unavailable
   * rather than assert a measured $0.00.
   */
  hasSpend: boolean;
  /** Alias of {@link RowSummary.hasSpend} (the "reported" vocabulary). */
  spendReported: boolean;
  /**
   * Both token sides were reported somewhere in the row set
   * (`tokens_prompt`/`prompt_tokens` and `tokens_completion`/
   * `completion_tokens` each carried by at least one row). A prompt-only
   * (half-reported) sum must not print as a token total, so
   * `tokensPerRequest` is `null` until the pair is complete.
   */
  hasTokens: boolean;
  /** Alias of {@link RowSummary.hasTokens} (the "reported" vocabulary). */
  tokensReported: boolean;
  /**
   * The reportable token total, kept separate from {@link hasTokens} (whose
   * both-halves semantics prompt/completion-split consumers depend on): the
   * saturated prompt + completion sum when the pair is completely reported,
   * otherwise the saturated sum of a server-reported `tokens_total` /
   * `total_tokens` column when any row carried one, else `null`. A response
   * that reports only the total (the combination the Usage picker's
   * fallback anticipates) therefore still yields a token total and a
   * `tokensPerRequest`, instead of reading "tokens not reported" beside a
   * Tokens chart that plots the same total.
   */
  totalTokens: number | null;
  /**
   * `totalTokens !== null` — a token total exists to show, whether it came
   * from the complete prompt+completion pair or from any row's server-reported
   * `tokens_total` / `total_tokens` column (a measured 0 counts). Mirrors
   * `ActivitySummary.totalTokensReported`'s identically named field exactly:
   * the twin types must not attach opposite meanings to one name, or a
   * consumer migrating an Activity gate (`reported ? show : dash`) to
   * `RowSummary` would silently dash a real total (e.g. a halves-reported set
   * with no server-total column anywhere).
   */
  totalTokensReported: boolean;
  /**
   * Any row reported a completion-token column (`tokens_completion` /
   * `completion_tokens`, a measured 0 counts) — one half of {@link hasTokens}
   * on its own. Kept separate because a zero `completionTokens` sum means two
   * different things this flag tells apart: "No output tokens" when it is
   * true (the column was asked and measured zero) versus "Output tokens not
   * reported" when it is false (a prompt-only query folded the absent column
   * to 0). Consumers read it directly instead of re-deriving it over the rows.
   */
  completionReported: boolean;
  /**
   * Requests happened and every one of them was free: `requests > 0`,
   * rows exist, and **every row reported** spend of exactly 0 over the
   * same `total_usage`/`usage`/`cost` chain the total read. The per-row
   * gate, not the net total, is what makes this honest — the Rows twin of
   * `ActivitySummary.spendFree`: `hasSpend && totalCost === 0` also fired
   * for a `+$5/−$5` refund offset netting to zero and for a mixed
   * reported-zero/unreported row set. `spendIsZero` keeps its separate
   * net-zero meaning (a refund offset *is* measured zero-net, it is just
   * not free activity). BYOK limb, conditional by necessity: when any row
   * reported a BYOK column (`byok_usage` / `byok_usage_inference`) every
   * row must have reported it as exactly 0 — a BYOK-only window ($0 credit
   * beside BYOK spend) is not free. Verified against OpenRouter's
   * analytics schema (repo research, `docs/research/
   * user-account-statistics-endpoint-index.md` §2.4): analytics
   * `total_usage` is `sum(usage) + sum(byok_usage_inference)` — it
   * *includes* BYOK inference spend rather than excluding it — so a
   * consistent response's zero total already implies zero BYOK, and this
   * limb is the defense for rows where the columns arrive separately or
   * partially. When no row carries a BYOK column at all (a query that
   * never requested one, or meta that does not advertise it — Overview
   * and Usage now request `byok_usage`, Usage filtered by meta
   * advertisement) the limb stays inactive rather than permanently
   * falsifying `spendFree` on the server's `null`-for-unused-component
   * rows. Unreported spend is not free spend.
   */
  spendFree: boolean;
  /** Any requests, spend, or tokens at all — there is something to show. */
  hasActivity: boolean;
  /**
   * Spend was reported and totals exactly 0. `false` when no row reported
   * spend: an omitted column folded to 0 is unavailable, not measured zero.
   */
  spendIsZero: boolean;
}

/** Summarises `/analytics/query` rows, which carry a subset of the metrics. */
export function summarizeRows(rows: readonly AnalyticsRow[]): RowSummary {
  let totalCost = 0;
  let requests = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let reasoningTokens = 0;
  // Presence is tracked separately from the sum: `readNumberOrZero` folds an
  // absent column to 0, so a query that never returned `reasoning_tokens`
  // totalled 0 and — with any completion tokens — reported a confident
  // "Reasoning share 0%" for a quantity nobody reported. Absent is
  // unavailable (null); a reported 0 is a measured 0%. Spend and tokens
  // carry the same presence flags for the same reason: an omitted spend
  // column folded to `totalCost === 0` read as "Cost per request $0.00 /
  // Free in this window", and a prompt-only token sum printed as a total.
  let hasReasoning = false;
  let requestsReported = false;
  let hasSpend = false;
  let promptReported = false;
  let completionReported = false;
  let reportedTotalTokens = 0;
  let totalReported = false;
  // `spendFree`'s per-row gates (see the `RowSummary.spendFree` doc): every
  // row must have *reported* spend of exactly 0, and — only when a
  // BYOK column was reported anywhere — every row must have reported BYOK
  // spend of exactly 0. Tracked in the same single pass as the totals, read
  // over the same chains, so the gate and the sum can never disagree about
  // which value a row reported.
  let everySpendReportedZero = rows.length > 0;
  let byokReportedAny = false;
  let everyByokReportedZero = rows.length > 0;

  for (const row of rows) {
    // Defence in depth for direct callers bypassing the schema (which now
    // isolates null rows): a null/non-object row is skipped rather than
    // totalled as absent (which would also falsify the `spendFree` gates
    // below), and its neighbours still total exactly as `adaptRows`'
    // filtered output would.
    if (row === null || typeof row !== 'object') continue;
    // The analytics engine's cost metric is `total_usage`. `usage` is the
    // /activity field name and `cost` appears on chat-completion responses;
    // accepting all three keeps one summary working across both sources.
    //
    // "First column that is *present*" rather than `a || b || c`: a truthiness
    // chain reads a **reported zero** as a missing field and falls through to
    // the next alias, so a row that says `total_usage: 0` but carries a stale
    // `cost` totals the stale figure. `readNumber` already draws that line —
    // `null` for absent, `0` for a reported zero — and a `??` chain preserves
    // it (only `null` falls through), so the reported value and its presence
    // are read in the same step.
    const reportedSpend =
      readNumber(row, 'total_usage') ?? readNumber(row, 'usage') ?? readNumber(row, 'cost');
    if (reportedSpend !== null) hasSpend = true;
    if (reportedSpend !== 0) everySpendReportedZero = false;
    totalCost = saturatedAdd(totalCost, reportedSpend ?? 0);
    const reportedByok = readNumber(row, 'byok_usage') ?? readNumber(row, 'byok_usage_inference');
    if (reportedByok !== null) byokReportedAny = true;
    if (reportedByok !== 0) everyByokReportedZero = false;
    const reportedRequests = readNumber(row, 'request_count') ?? readNumber(row, 'requests');
    if (reportedRequests !== null) requestsReported = true;
    requests = saturatedAdd(requests, reportedRequests ?? 0);
    // `tokens_prompt` / `tokens_completion` are the names the API uses;
    // `prompt_tokens` / `completion_tokens` are what `adaptRows` normalises
    // them to. Both are read so a screen that forgets to adapt still totals
    // correctly instead of reporting zero.
    const reportedPrompt = readNumber(row, 'tokens_prompt') ?? readNumber(row, 'prompt_tokens');
    if (reportedPrompt !== null) promptReported = true;
    promptTokens = saturatedAdd(promptTokens, reportedPrompt ?? 0);
    const reportedCompletion =
      readNumber(row, 'tokens_completion') ?? readNumber(row, 'completion_tokens');
    if (reportedCompletion !== null) completionReported = true;
    completionTokens = saturatedAdd(completionTokens, reportedCompletion ?? 0);
    if (readNumber(row, 'reasoning_tokens') !== null) hasReasoning = true;
    reasoningTokens = saturatedAdd(reasoningTokens, readNumberOrZero(row, 'reasoning_tokens'));
    // A server-reported total is the fallback total for a row set whose
    // halves are incomplete (see `totalTokens`): `adaptRows` synthesises
    // `tokens_total` only when both halves are present, so a total read
    // here on an incomplete set is the server's own figure, never a
    // partial halves sum dressed as one.
    const reportedTotal = readNumber(row, 'tokens_total') ?? readNumber(row, 'total_tokens');
    if (reportedTotal !== null) totalReported = true;
    reportedTotalTokens = saturatedAdd(reportedTotalTokens, reportedTotal ?? 0);
  }

  const hasTokens = promptReported && completionReported;
  // Final-total count floors (see `floorCount`): the `analytics row schema`
  // is an open record, so an impossible negative `request_count` /
  // `tokens_prompt` accumulated verbatim and rendered as a measured fact.
  // Floored here, at the accumulated total (never per row — offsetting
  // corrections within the set still net), and every derived figure below
  // reads the floored counts. Spend stays signed: a refund is real money.
  const flooredRequests = floorCount(requests);
  const flooredPromptTokens = floorCount(promptTokens);
  const flooredCompletionTokens = floorCount(completionTokens);
  const flooredReasoningTokens = floorCount(reasoningTokens);
  // The reportable total (see the interface): the complete halves sum when
  // both halves were reported, else the server-reported total sum when any
  // row carried one, else no total exists to report. Either source is a
  // count, so the total is floored too — a negative server total reads 0,
  // never a negative token figure beside the chart.
  const reportableTotalTokens = hasTokens
    ? floorCount(saturatedAdd(flooredPromptTokens, flooredCompletionTokens))
    : totalReported
      ? floorCount(reportedTotalTokens)
      : null;

  const hasActivityFlag =
    flooredRequests > 0 ||
    totalCost !== 0 ||
    saturatedAdd(
      saturatedAdd(flooredPromptTokens, flooredCompletionTokens),
      flooredReasoningTokens
    ) > 0 ||
    (reportableTotalTokens !== null && reportableTotalTokens !== 0);

  return {
    totalCost,
    requests: flooredRequests,
    promptTokens: flooredPromptTokens,
    completionTokens: flooredCompletionTokens,
    reasoningTokens: flooredReasoningTokens,
    reasoningShare:
      hasReasoning && flooredCompletionTokens > 0
        ? saturate(flooredReasoningTokens / flooredCompletionTokens)
        : null,
    costPerRequest: hasSpend && flooredRequests > 0 ? saturate(totalCost / flooredRequests) : null,
    tokensPerRequest:
      reportableTotalTokens !== null && flooredRequests > 0
        ? saturate(reportableTotalTokens / flooredRequests)
        : null,
    isEmpty: !hasActivityFlag,
    // Per-row gate, deliberately *not* `hasSpend && totalCost === 0`: a
    // net-zero refund offset and a mixed reported/unreported set both
    // totalled 0 under the old form and were declared free. The BYOK limb
    // is inactive only when no row reported a BYOK column at all — see the
    // interface doc for why requiring it unconditionally would make this
    // permanently false under the current queries.
    spendFree:
      flooredRequests > 0 && everySpendReportedZero && (!byokReportedAny || everyByokReportedZero),
    hasActivity: hasActivityFlag,
    hasReasoning,
    requestsReported,
    hasSpend,
    spendReported: hasSpend,
    hasTokens,
    tokensReported: hasTokens,
    totalTokens: reportableTotalTokens,
    // Aligned with `ActivitySummary.totalTokensReported`: `totalTokens !==
    // null`, not "any row carried a server-total column" — a halves-reported
    // set with no server total anywhere still has a real total to show.
    totalTokensReported: reportableTotalTokens !== null,
    completionReported,
    spendIsZero: hasSpend && totalCost === 0,
  };
}

export interface BalanceSummary {
  /**
   * Credits purchased, USD. `null` when `/credits` did not report the field —
   * unavailable, not zero. The previous version coerced it to 0 here and
   * claimed in a comment that the *rendered* figure would still show a dash
   * "because `formatMoney` renders null"; the coercion had already happened by
   * then, so a balance whose `total_usage` was simply absent rendered as a
   * confident "$0.00 of $100.00 used".
   */
  purchased: number | null;
  /**
   * Credits used, USD. `null` when unreported; **the server's own signed value
   * when it is reported.**
   */
  used: number | null;
  /**
   * `purchased - used`, floored at 0. The floor is on the *difference*, not on
   * the inputs: a negative remaining figure would assert the account owes
   * money, which is not a quantity `/credits` reports. It is deliberately not
   * applied to `used`, which is where a real negative genuinely occurs.
   *
   * `null` unless *both* sides are known: a difference is only computable from
   * two figures, and treating an unreported side as 0 is the same substitution
   * that made a half-priced model report a plausible blended rate.
   */
  remaining: number | null;
  /** used / purchased, 0..1. `null` when either side is unreported or nothing was purchased. */
  utilisation: number | null;
  /**
   * used / purchased, **unclamped**: may exceed 1 (and may be negative when a
   * credit adjustment has driven `used` below zero). This is the figure that
   * distinguishes "exactly exhausted" from "over purchased credits", which
   * the clamped `utilisation` deliberately cannot. `null` when either side
   * is unreported or nothing was purchased (`purchased <= 0`) — a ratio
   * against a zero denominator is not a number.
   */
  utilisationUnclamped: number | null;
  /**
   * `max(0, used - purchased)`: how far past the purchased credits the usage
   * runs. `0` when usage is within credits (including exactly at them);
   * `null` unless both sides are reported, for the same reason `remaining`
   * is — a difference needs two figures.
   */
  overageUsd: number | null;
  /**
   * Usage has reached or passed everything purchased (`used >= purchased`
   * with something actually used). Exactly-exhausted and over-limit are both
   * exhausted; read `isOver`/`overageUsd` to tell them apart. `false` when
   * the balance is unknown.
   */
  isExhausted: boolean;
  /** Strictly past purchased credits: `used > purchased` (so `overageUsd > 0`). */
  isOver: boolean;
  isEmpty: boolean;
}

/**
 * `total_credits` is an amount *purchased*, so it has no signed state; `total_usage`
 * does. A refund or credit adjustment drives it below zero, and §3.5's rule —
 * "a null or omitted quantity is unavailable, not zero" — is the same rule that
 * makes replacing it with `0` wrong: `$0.00` spent and *minus* five dollars
 * spent are different facts, and only one of them is true.
 *
 * The two are therefore handled differently on purpose. `purchased` is floored
 * (a negative purchase total is not a state the route has), `used` is not.
 */
export function summarizeBalance(
  credits: { total_credits?: number | null; total_usage?: number | null } | null | undefined
): BalanceSummary {
  if (!credits) {
    return {
      purchased: null,
      used: null,
      remaining: null,
      utilisation: null,
      utilisationUnclamped: null,
      overageUsd: null,
      isExhausted: false,
      isOver: false,
      isEmpty: true,
    };
  }
  // Absent stays absent; a value that is present is the server's own, sign and
  // all. Clamping `total_usage` at zero reported a confident `0.00` for an
  // account that had been credited back, which is precisely the "never invent
  // a number" failure this module exists to avoid.
  const purchased = credits.total_credits == null ? null : Math.max(0, credits.total_credits);
  const used = credits.total_usage ?? null;
  const known = purchased !== null && used !== null;
  // `used > 0` keeps a 0-of-0 balance from reading as exhausted: with nothing
  // purchased and nothing used there is no overage to state. With a positive
  // purchase total it is implied by `used >= purchased` anyway.
  const isOver = known && used > purchased && used > 0;
  const isExhausted = known && used >= purchased && used > 0;
  return {
    purchased,
    used,
    remaining: known ? Math.max(0, saturate(purchased - used)) : null,
    // Clamped at 0 as well as 1: a credit push makes the raw ratio negative, and
    // a meter reading "-12% used" is not a state that exists. The floor on
    // `remaining` is what carries the credit to the screen instead.
    utilisation: known && purchased > 0 ? Math.min(1, Math.max(0, used / purchased)) : null,
    // The raw ratio beside the clamped one: 20.48 of 20.00 is 1.024, and
    // clamping it to a full red meter is what made over-credit and
    // exactly-exhausted indistinguishable on the hero.
    utilisationUnclamped: known && purchased > 0 ? saturate(used / purchased) : null,
    overageUsd: known ? Math.max(0, saturate(used - purchased)) : null,
    isExhausted,
    isOver,
    isEmpty: (purchased === null || purchased === 0) && (used === null || used === 0),
  };
}

export interface KeyUsageSummary {
  /**
   * Lifetime spend, `null` when `/key` did not report it — the same
   * null-means-unavailable rule as the period figures below. Coercing an
   * unreported `usage` to 0 rendered a confident `$0.00` hero (and, through
   * the cap-meter fallback, a fabricated 0%-used meter) for a quantity
   * nobody reported; `MoneyDisplay`/`formatMoney` already dash a `null`.
   */
  usage: number | null;
  /**
   * Period spend, `null` when `/key` did not report it. These are the three
   * figures a user most wants and the three most often absent, and a
   * confident `$0.00` for "not reported" is exactly the confusion the null
   * rule exists to prevent.
   */
  daily: number | null;
  weekly: number | null;
  monthly: number | null;
  /** BYOK lifetime spend, `null` when unreported (never coerced to 0). */
  byokUsage: number | null;
  limit: number | null;
  limitRemaining: number | null;
  /**
   * 0..1 of the cap consumed. `null` when the key is uncapped **or** when
   * the key is capped but neither `limit_remaining` nor lifetime `usage`
   * was reported — unknown consumption is unavailable, not 0% used.
   */
  limitUsed: number | null;
  /**
   * Spend inside the current reset window (the meter numerator):
   * `limit - limit_remaining`, clamped to `[0, limit]`, falling back to
   * lifetime `usage` (likewise clamped) only when no remaining figure was
   * reported. `null` when the key is uncapped, or when capped with neither
   * figure reported. This is what a cap caption must pair with `limit` —
   * lifetime `usage` beside a windowed cap contradicts the meter, and an
   * unclamped numerator beside it can read "$15.00 of $10.00".
   */
  windowedSpend: number | null;
  /** Alias of {@link windowedSpend} (same value, same `null` when uncapped). */
  spentInWindow: number | null;
  freeModelLimit: number | null;
  freeModelRemaining: number | null;
  isFreeTier: boolean;
  isUncapped: boolean;
}

/**
 * Summarises `GET /api/v1/key`.
 *
 * A `null` limit means unlimited — not zero, and not missing data. That
 * distinction drives the whole "Your key has no spend cap" warning, so it is
 * resolved here rather than in the view.
 */
export function summarizeKeyUsage(
  key:
    | {
        usage?: number | null;
        usage_daily?: number | null;
        usage_weekly?: number | null;
        usage_monthly?: number | null;
        byok_usage?: number | null;
        limit?: number | null;
        limit_remaining?: number | null;
        free_model_daily_requests?: { limit: number; remaining: number; used: number } | null;
        is_free_tier?: boolean | null;
      }
    | null
    | undefined
): KeyUsageSummary {
  // Absent stays absent (see the interface): the schema admits `null`
  // usage, and `?? 0` here defeated every downstream null-dash.
  const usage = key?.usage ?? null;
  const limit = key?.limit ?? null;
  const limitRemaining = key?.limit_remaining ?? null;
  const freeQuota = key?.free_model_daily_requests ?? null;

  let limitUsed: number | null = null;
  let windowedSpend: number | null = null;
  if (limit !== null && limit > 0) {
    // **The numerator is the spend inside the reset window, not the key's
    // lifetime spend.** `usage` is all-time; `limit` is a *windowed* allowance
    // that `limit_reset` refills. Dividing one by the other reports a key that
    // reset this morning as though it had spent the whole allowance: a
    // `$10 monthly` key with `$340` of lifetime usage sat at a clamped 100 %
    // every day after its first month, and the meter is what decides whether a
    // key looks close to being contained.
    //
    // `limit − limit_remaining` is that windowed figure, and it is the same
    // relationship the docs state (`limit_remaining = limit − usage` within the
    // window `[credits-billing §limits]`) read in the other direction. It also
    // holds when the reset is `null` (a lifetime cap): the window is the key's
    // life, and the subtraction then returns `usage`. A key that reports a limit
    // without a remaining figure is off-contract — both are required fields —
    // and a *reported* `usage` is the best available estimate there rather than
    // no meter. When neither figure was reported there is no estimate to make:
    // both stay `null` (unavailable), never a coerced 0 that asserts a measured
    // "$0.00 / 0% of cap" beside a "spend unreported" label.
    //
    // The numerator is clamped to `[0, limit]` on BOTH branches, mirroring
    // `limitUsed` below and the headroom clamp: a negative `limit_remaining`
    // (in-flight overshoot) otherwise yields spend beyond the cap and a
    // caption reading "$15.00 of $10.00" beside a full meter, and a lifetime
    // `usage` past a windowed cap does the same through the fallback.
    const rawSpent =
      limitRemaining !== null ? limit - limitRemaining : usage !== null ? usage : null;
    if (rawSpent !== null) {
      const spent = Math.min(limit, Math.max(0, rawSpent));
      windowedSpend = spent;
      limitUsed = Math.min(1, Math.max(0, spent / limit));
    }
  }
  // **No fallback when `limit` is missing, and deliberately so.** A
  // `limit_remaining` without a denominator cannot produce a fraction of one:
  // the branch that used to run here (`1 − limit_remaining / max(usage,
  // limit_remaining)`) is not that relationship and did not reduce to it — for
  // `usage = 80, limit_remaining = 20` it reports 0.75 where the true figure
  // for a 100-dollar cap is 0.80. `limit` and `limit_remaining` are both
  // required (nullable) fields on `/key`, and `null` means *no cap* on either,
  // so "a remaining figure with no limit" is not a state the documented
  // contract can produce. An uncapped key therefore reports `null` —
  // unavailable, not a fabricated zero.

  return {
    usage,
    daily: key?.usage_daily ?? null,
    weekly: key?.usage_weekly ?? null,
    monthly: key?.usage_monthly ?? null,
    byokUsage: key?.byok_usage ?? null,
    limit,
    limitRemaining,
    limitUsed,
    windowedSpend,
    spentInWindow: windowedSpend,
    freeModelLimit: freeQuota ? freeQuota.limit : null,
    freeModelRemaining: freeQuota ? freeQuota.remaining : null,
    isFreeTier: key?.is_free_tier ?? false,
    // `!(limit > 0)` spelled null-safely for strictNullChecks: null, 0, a
    // negative server limit and NaN are all uncapped, matching isKeyCapped.
    isUncapped: !(limit !== null && limit > 0),
  };
}

/**
 * Total lifetime spend across a key list, saturating at
 * `Number.MAX_VALUE` instead of overflowing to `Infinity` (see
 * {@link saturatedAdd}): two max-magnitude finite `usage` figures must
 * stay renderable (exponentially) rather than dash as unreported. An
 * absent `usage` folds to 0, as the keys screen's subtotal always has;
 * callers that need to distinguish "never reported" keep their own
 * presence guard (the keys header omits the figure when no key reported
 * spend, and when the saturated total is not finite — e.g. a `NaN`
 * usage, which saturation preserves).
 */
export function sumKeyUsage(keys: readonly { usage?: number | null }[]): number {
  return keys.reduce((sum, key) => saturatedAdd(sum, key.usage ?? 0), 0);
}

/**
 * Aggregate headroom across a key list's capped keys, summed from the
 * server's own `limit_remaining` figures only.
 *
 * Eligibility mirrors the keys screen's rule for what may contribute to the
 * header figure: a key counts only when it is capped (`limit > 0` — the same
 * `!(limit > 0)` uncapped test as `summarizeKeyUsage` above), not disabled,
 * and not expired as of `asOfMs` (the data's own fetch timestamp, not a
 * render-time clock read, so the figure describes the page as fetched).
 * A key whose `expires_at` is absent or unparseable is not judged expired.
 * An impossible calendar prefix (`2026-02-31T...`) or trailing garbage
 * (`2026-09-28junk`) counts as unparseable: `Date.parse` leniently rolls
 * or misreads exactly those shapes to a neighbouring instant, which would
 * wrongly judge the key expired and drop its headroom from the sum.
 *
 * Returns `null` — omitting the figure entirely — unless *every* eligible
 * capped key reported a finite `limit_remaining`: a partial sum would
 * understate the headroom while looking exact. It is also `null` when no
 * key is eligible at all. Each reported remaining figure is clamped to
 * `[0, limit]` for `limit > 0` (over-limit readings from figures read a
 * moment apart, and negative in-flight overshoot, contribute at most the
 * cap and at least nothing).
 */
export function summarizeKeyHeadroom(
  keys: readonly {
    limit?: number | null;
    limit_remaining?: number | null;
    disabled?: boolean | null;
    expires_at?: string | null;
  }[],
  asOfMs: number
): number | null {
  const eligible = keys.filter((key) => {
    if (!(key.limit !== null && key.limit !== undefined && key.limit > 0)) return false;
    if (key.disabled === true) return false;
    const exp =
      key.expires_at && !hasImpossibleCalendarPrefix(key.expires_at)
        ? Date.parse(key.expires_at)
        : NaN;
    return !(Number.isFinite(exp) && exp <= asOfMs);
  });
  if (eligible.length === 0) return null;
  if (
    !eligible.every(
      (key) =>
        key.limit_remaining !== null &&
        key.limit_remaining !== undefined &&
        Number.isFinite(key.limit_remaining)
    )
  ) {
    return null;
  }
  return eligible.reduce((sum, key) => {
    const limit = key.limit ?? 0;
    const remaining = key.limit_remaining ?? 0;
    return saturatedAdd(sum, Math.max(0, Math.min(limit, remaining)));
  }, 0);
}
