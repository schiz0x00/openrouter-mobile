/**
 * Headline numbers from the two pre-aggregated sources: `ActivityItem[]`
 * (`GET /activity`) and `AnalyticsRow[]` (`POST /analytics/query`).
 *
 * Cost convention: `usage`/`cost` is OpenRouter credit spend in USD, a
 * positive magnitude; balance is `total_credits - total_usage`. Nothing here
 * treats a spend figure as signed input.
 *
 * Presence discipline throughout: an unreported column is `null`
 * (unavailable), never folded to a measured 0. A reported 0 stays 0.
 */

import type { ActivityItem, AnalyticsRow } from '../api/schemas';
import { hasImpossibleCalendarPrefix } from '../format/dates';
import { saturate, saturatedAdd } from '../format/numbers';
import { IDENTIFIER_STRIP_RE, PROSE_STRIP_RE, readNumber } from './rows';
import type { RankedItem } from './series';

// Re-exported so existing importers keep one path; the implementation lives
// with the formatters in `lib/format/numbers`.
export { saturate, saturatedAdd };

/**
 * Floors a *final accumulated* request/token count at 0 (never per row, so
 * offsetting corrections still net). Counts cannot be negative; spend can
 * (a refund) and stays signed.
 */
function floorCount(value: number): number {
  return Math.max(0, saturate(value));
}

/* ------------------------------------------------- label/day cleaning -- */

// Invisible/bidi stripping uses `rows.ts`'s prose/identifier sets (imported
// above): the identifier set also strips ZWNJ/ZWJ/U+FE0F, so a model id
// *key* uses it while the display label stays prose-cleaned.

/** Caps a string at `max` code points without splitting a surrogate pair. */
function capCodePoints(value: string, max: number): string {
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
 * Sanitises one display string: numbers stringify, other types are absent;
 * strips controls/bidi, trims, caps at 256 code points. `null` means nothing
 * usable was reported (callers fall back to the `'unknown'` sentinel).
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

function cleanLabel(value: unknown): string | null {
  return cleanLabelWith(value, PROSE_STRIP_RE);
}

function cleanIdentifierKey(value: unknown): string | null {
  return cleanLabelWith(value, IDENTIFIER_STRIP_RE);
}

/** Memoises a clean over its string/number inputs for one summary call. */
function memoizeClean(fn: (value: unknown) => string | null) {
  const cache = new Map<string | number, string | null>();
  return (value: unknown): string | null => {
    if (typeof value !== 'string' && typeof value !== 'number') return fn(value);
    if (cache.has(value)) return cache.get(value) ?? null;
    const cleaned = fn(value);
    cache.set(value, cleaned);
    return cleaned;
  };
}

/**
 * The strict calendar day (`YYYY-MM-DD`) a date string denotes, or `null`.
 * A bare day must round-trip through the calendar (`2026-02-30` is not a
 * day); an ISO timestamp is accepted only when it parses and its day part
 * round-trips, and is normalised to that day.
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
  /** reasoning / completion; `null` unless reasoning was ever reported. */
  reasoningShare: number | null;
  /** Days in the window that had at least one request. */
  activeDays: number;
  distinctModels: number;
  distinctProviders: number;
  /** `null` with no requests or when spend was never reported. */
  costPerRequest: number | null;
  /** `null` with no requests or when tokens were not completely reported. */
  tokensPerRequest: number | null;
  topModels: RankedItem[];
  topProviders: RankedItem[];
  /** True when no row carried requests, spend, or tokens at all. */
  isEmpty: boolean;
  /** Any row reported `reasoning_tokens` (measured 0 counts as reported). */
  hasReasoning: boolean;
  /** Any row reported `usage` spend (measured 0 counts as reported). */
  hasSpend: boolean;
  /** Both token sides were each reported by at least one row. */
  hasTokens: boolean;
  /** Prompt + completion when {@link hasTokens}, else `null`. */
  totalTokens: number | null;
  /**
   * Requests happened and every row reported exactly 0 credit and BYOK
   * spend. Per-row, not net-total: a `+$5/−$5` offset or BYOK-only window
   * nets to 0 but is not free activity.
   */
  spendFree: boolean;
  /** Any requests, spend, or tokens at all. */
  hasActivity: boolean;
  /** Spend was reported and totals exactly 0. */
  spendIsZero: boolean;
}

/**
 * Summarises the `/activity` rollup. `reasoning_tokens` is a subset of
 * `completion_tokens`, so it is never added on top.
 */
interface GroupTotal {
  cost: number;
  requests: number;
  tokens: number;
  /** Any row in this group reported `prompt_tokens` (measured 0 counts). */
  promptReported: boolean;
  /** Any row in this group reported `completion_tokens`. */
  completionReported: boolean;
  /**
   * Prose-cleaned display label, kept apart from the identifier-cleaned map
   * key (which routes `/model/[id]`). First row wins.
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
  let hasReasoning = false;
  let hasSpend = false;
  let promptReported = false;
  let completionReported = false;
  // `spendFree`'s per-row gate, tracked in the same pass as the totals.
  let seenObjectRow = false;
  let everyUsageZero = true;
  let everyByokZero = true;

  // Per-call clean caches: the rollup repeats the same spellings on most
  // rows, and each clean is a trim + regex (+ calendar round-trip).
  const cachedValidCalendarDay = memoizeClean(validCalendarDay);
  const cachedCleanIdentifierKey = memoizeClean(cleanIdentifierKey);
  const cachedCleanLabel = memoizeClean(cleanLabel);

  const addToGroup = (
    totals: Map<string, GroupTotal>,
    key: string,
    rawLabel: unknown,
    acc: { cost: number; requests: number; tokens: number; prompt: boolean; completion: boolean }
  ) => {
    let group = totals.get(key);
    if (!group) {
      group = {
        cost: 0,
        requests: 0,
        tokens: 0,
        promptReported: false,
        completionReported: false,
        label: cachedCleanLabel(rawLabel) ?? key,
      };
      totals.set(key, group);
    }
    group.cost = saturatedAdd(group.cost, acc.cost);
    group.requests = saturatedAdd(group.requests, acc.requests);
    group.tokens = saturatedAdd(group.tokens, acc.tokens);
    group.promptReported = group.promptReported || acc.prompt;
    group.completionReported = group.completionReported || acc.completion;
  };

  for (const row of rows) {
    if (row === null || typeof row !== 'object') continue;
    seenObjectRow = true;
    if (row.usage !== 0) everyUsageZero = false;
    if (row.byok_usage_inference !== 0) everyByokZero = false;

    const cost = row.usage ?? 0;
    totalCost = saturatedAdd(totalCost, cost);
    if (row.usage != null) hasSpend = true;
    byokCost = saturatedAdd(byokCost, row.byok_usage_inference ?? 0);
    const rowRequests = row.requests ?? 0;
    requests = saturatedAdd(requests, rowRequests);
    const rowPromptReported = row.prompt_tokens != null;
    if (rowPromptReported) promptReported = true;
    promptTokens = saturatedAdd(promptTokens, row.prompt_tokens ?? 0);
    const rowCompletionReported = row.completion_tokens != null;
    if (rowCompletionReported) completionReported = true;
    completionTokens = saturatedAdd(completionTokens, row.completion_tokens ?? 0);
    if (row.reasoning_tokens != null) hasReasoning = true;
    reasoningTokens = saturatedAdd(reasoningTokens, row.reasoning_tokens ?? 0);

    const day = cachedValidCalendarDay(row.date);
    if (day !== null && rowRequests > 0) days.add(day);

    const acc = {
      cost,
      requests: rowRequests,
      tokens: saturatedAdd(row.prompt_tokens ?? 0, row.completion_tokens ?? 0),
      prompt: rowPromptReported,
      completion: rowCompletionReported,
    };
    addToGroup(modelTotals, cachedCleanIdentifierKey(row.model) ?? 'unknown', row.model, acc);
    addToGroup(
      providerTotals,
      cachedCleanIdentifierKey(row.provider_name) ?? 'unknown',
      row.provider_name,
      acc
    );
  }

  const hasTokens = promptReported && completionReported;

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
    // A group's token figure exists only when both halves were reported.
    const reportableTokens = (g: GroupTotal): number =>
      g.promptReported && g.completionReported ? floorCount(g.tokens) : 0;
    // Sort: value desc -> tokens desc -> requests desc -> key asc.
    const sorted = [...totals.entries()].sort((a, b) => {
      if (b[1].cost !== a[1].cost) return b[1].cost - a[1].cost;
      const ta = reportableTokens(a[1]);
      const tb = reportableTokens(b[1]);
      if (tb !== ta) return tb - ta;
      const ra = floorCount(a[1].requests);
      const rb = floorCount(b[1].requests);
      if (rb !== ra) return rb - ra;
      return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
    });
    const head = sorted.slice(0, limit);
    const tail = sorted.slice(limit);
    // A real group named `__other__` would collide with the folded-tail
    // sentinel key; rename it only when a tail will actually fold.
    const headKeys = new Set(head.map(([key]) => key));
    const repairOtherCollision = (key: string): string => {
      if (key !== '__other__' || tail.length === 0) return key;
      let renamed = '__other__#name';
      while (headKeys.has(renamed)) renamed += '#name';
      return renamed;
    };
    const items: RankedItem[] = head.map(([key, g]) => ({
      key: repairOtherCollision(key),
      // The `'unknown'` sentinel keeps its key but never presents as a
      // named entity; other groups present their prose-cleaned label.
      label: key === 'unknown' ? notReportedLabel : g.label !== '' ? g.label : key,
      value: g.cost,
      // Negative (refund) values carry no share; values stay unclamped.
      share: g.cost > 0 && positiveTotal > 0 ? saturate(g.cost / positiveTotal) : 0,
      hasShare: g.cost < 0 ? false : hasShare,
      requestCount: floorCount(g.requests),
      tokens: reportableTokens(g),
      hasTokens: g.promptReported && g.completionReported,
      totalTokens: g.promptReported && g.completionReported ? reportableTokens(g) : null,
    }));
    if (tail.length > 0) {
      const rest = tail.reduce((s, [, g]) => saturatedAdd(s, g.cost), 0);
      // The fold's token total exists only when every folded group is
      // complete; one half-reported group makes it unavailable.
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
    spendFree: flooredRequests > 0 && seenObjectRow && everyUsageZero && everyByokZero,
    hasActivity: hasActivityFlag,
    hasReasoning,
    hasSpend,
    hasTokens,
    totalTokens: hasTokens
      ? floorCount(saturatedAdd(flooredPromptTokens, flooredCompletionTokens))
      : null,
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
  /** `null` with no requests or when spend was never reported. */
  costPerRequest: number | null;
  /**
   * Mean tokens per request over {@link totalTokens}; `null` with no
   * requests or when no token total was reported.
   */
  tokensPerRequest: number | null;
  isEmpty: boolean;
  /** Any row reported `reasoning_tokens` (measured 0 counts). */
  hasReasoning: boolean;
  /** Any row carried a request count column (measured 0 counts). */
  requestsReported: boolean;
  /** Any row reported spend under `total_usage`/`usage`/`cost`. */
  hasSpend: boolean;
  /** Both token sides were each reported by at least one row. */
  hasTokens: boolean;
  /**
   * The reportable token total: the complete prompt+completion sum, else a
   * server-reported `tokens_total`/`total_tokens` sum, else `null`.
   */
  totalTokens: number | null;
  /**
   * Any row reported a completion-token column. Distinguishes "no output
   * tokens" (true, measured zero) from "not reported" (false).
   */
  completionReported: boolean;
  /**
   * Requests happened and every row reported spend of exactly 0. The BYOK
   * limb applies only when a BYOK column was reported anywhere: analytics
   * `total_usage` already includes BYOK inference spend, so a consistent
   * zero total implies zero BYOK, and requiring the column unconditionally
   * would falsify this on queries that never requested one.
   */
  spendFree: boolean;
  /** Any requests, spend, or tokens at all. */
  hasActivity: boolean;
  /** Spend was reported and totals exactly 0 (net of any refund offset). */
  spendIsZero: boolean;
}

/** Summarises `/analytics/query` rows, which carry a subset of the metrics. */
export function summarizeRows(rows: readonly AnalyticsRow[]): RowSummary {
  let totalCost = 0;
  let requests = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let reasoningTokens = 0;
  let hasReasoning = false;
  let requestsReported = false;
  let hasSpend = false;
  let promptReported = false;
  let completionReported = false;
  let reportedTotalTokens = 0;
  let totalReported = false;
  // `spendFree`'s per-row gates, tracked in the same pass as the totals.
  let everySpendReportedZero = rows.length > 0;
  let byokReportedAny = false;
  let everyByokReportedZero = rows.length > 0;

  for (const row of rows) {
    if (row === null || typeof row !== 'object') continue;
    // First *present* column wins (a `??` chain, not `||`): a reported
    // zero is a measurement and must not fall through to a stale alias.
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
    const reportedPrompt = readNumber(row, 'tokens_prompt') ?? readNumber(row, 'prompt_tokens');
    if (reportedPrompt !== null) promptReported = true;
    promptTokens = saturatedAdd(promptTokens, reportedPrompt ?? 0);
    const reportedCompletion =
      readNumber(row, 'tokens_completion') ?? readNumber(row, 'completion_tokens');
    if (reportedCompletion !== null) completionReported = true;
    completionTokens = saturatedAdd(completionTokens, reportedCompletion ?? 0);
    const reportedReasoning = readNumber(row, 'reasoning_tokens');
    if (reportedReasoning !== null) hasReasoning = true;
    reasoningTokens = saturatedAdd(reasoningTokens, reportedReasoning ?? 0);
    // A server-reported total is the fallback total when the halves are
    // incomplete; it is the server's own figure, never a partial halves sum.
    const reportedTotal = readNumber(row, 'tokens_total') ?? readNumber(row, 'total_tokens');
    if (reportedTotal !== null) totalReported = true;
    reportedTotalTokens = saturatedAdd(reportedTotalTokens, reportedTotal ?? 0);
  }

  const hasTokens = promptReported && completionReported;
  const flooredRequests = floorCount(requests);
  const flooredPromptTokens = floorCount(promptTokens);
  const flooredCompletionTokens = floorCount(completionTokens);
  const flooredReasoningTokens = floorCount(reasoningTokens);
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
    spendFree:
      flooredRequests > 0 && everySpendReportedZero && (!byokReportedAny || everyByokReportedZero),
    hasActivity: hasActivityFlag,
    hasReasoning,
    requestsReported,
    hasSpend,
    hasTokens,
    totalTokens: reportableTotalTokens,
    completionReported,
    spendIsZero: hasSpend && totalCost === 0,
  };
}

export interface BalanceSummary {
  /** Credits purchased, USD; `null` when unreported. Floored at 0. */
  purchased: number | null;
  /** Credits used, USD; `null` when unreported. Signed as reported. */
  used: number | null;
  /**
   * `purchased - used`, floored at 0; `null` unless both sides are known.
   * The floor is on the difference, not on `used`: a refund drives `used`
   * negative and that is a real state worth reporting.
   */
  remaining: number | null;
  /** used / purchased clamped to 0..1; `null` unless both sides known. */
  utilisation: number | null;
  /** used / purchased unclamped; distinguishes over-limit from exhausted. */
  utilisationUnclamped: number | null;
  /** `max(0, used - purchased)`; `null` unless both sides are known. */
  overageUsd: number | null;
  /** `used >= purchased` with something actually used. */
  isExhausted: boolean;
  /** Strictly past purchased credits: `used > purchased`. */
  isOver: boolean;
  isEmpty: boolean;
}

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
  // Absent stays absent; a present value keeps the server's sign.
  const purchased = credits.total_credits == null ? null : Math.max(0, credits.total_credits);
  const used = credits.total_usage ?? null;
  const known = purchased !== null && used !== null;
  // `used > 0` keeps a 0-of-0 balance from reading as exhausted.
  const isOver = known && used > purchased && used > 0;
  const isExhausted = known && used >= purchased && used > 0;
  return {
    purchased,
    used,
    remaining: known ? Math.max(0, saturate(purchased - used)) : null,
    utilisation: known && purchased > 0 ? Math.min(1, Math.max(0, used / purchased)) : null,
    utilisationUnclamped: known && purchased > 0 ? saturate(used / purchased) : null,
    overageUsd: known ? Math.max(0, saturate(used - purchased)) : null,
    isExhausted,
    isOver,
    isEmpty: (purchased === null || purchased === 0) && (used === null || used === 0),
  };
}

/** Fraction of a cap from which consumption reads as a warning. */
export const CONSUMPTION_WARNING_LEVEL = 0.75;

export interface KeyUsageSummary {
  /** Lifetime spend, `null` when unreported. */
  usage: number | null;
  /** Period spends, `null` when unreported. */
  daily: number | null;
  weekly: number | null;
  monthly: number | null;
  /** BYOK lifetime spend, `null` when unreported. */
  byokUsage: number | null;
  limit: number | null;
  limitRemaining: number | null;
  /**
   * 0..1 of the cap consumed. `null` when uncapped, or capped with neither
   * `limit_remaining` nor lifetime `usage` reported.
   */
  limitUsed: number | null;
  /**
   * Spend inside the current reset window (the meter numerator):
   * `limit - limit_remaining`, else lifetime `usage`, clamped to
   * `[0, limit]`; `null` when uncapped or neither figure was reported.
   */
  windowedSpend: number | null;
  freeModelLimit: number | null;
  freeModelRemaining: number | null;
  isFreeTier: boolean;
  isUncapped: boolean;
}

/**
 * Summarises `GET /api/v1/key`. A `null` limit means unlimited — not zero,
 * and not missing data. The cap meter's numerator is the spend inside the
 * reset window (`limit - limit_remaining`), not lifetime `usage`: dividing
 * all-time spend by a windowed allowance reads a just-reset key as spent.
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
  const usage = key?.usage ?? null;
  const limit = key?.limit ?? null;
  const limitRemaining = key?.limit_remaining ?? null;
  const freeQuota = key?.free_model_daily_requests ?? null;

  let limitUsed: number | null = null;
  let windowedSpend: number | null = null;
  if (limit !== null && limit > 0) {
    // Fall back to lifetime `usage` only when no remaining figure was
    // reported (an off-contract shape); with neither, both stay `null` —
    // unavailable, never a coerced 0. With no limit there is no fraction
    // to compute at all: uncapped reports `null`.
    const rawSpent =
      limitRemaining !== null ? limit - limitRemaining : usage !== null ? usage : null;
    if (rawSpent !== null) {
      // Clamp both branches so a caption can't read "$15.00 of $10.00".
      const spent = Math.min(limit, Math.max(0, rawSpent));
      windowedSpend = spent;
      limitUsed = Math.min(1, Math.max(0, spent / limit));
    }
  }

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
    freeModelLimit: freeQuota ? freeQuota.limit : null,
    freeModelRemaining: freeQuota ? freeQuota.remaining : null,
    isFreeTier: key?.is_free_tier ?? false,
    // Null, 0, negative and NaN limits are all uncapped.
    isUncapped: !(limit !== null && limit > 0),
  };
}

/** Total lifetime spend across a key list, saturating (see {@link saturatedAdd}). */
export function sumKeyUsage(keys: readonly { usage?: number | null }[]): number {
  return keys.reduce((sum, key) => saturatedAdd(sum, key.usage ?? 0), 0);
}

/**
 * Aggregate headroom across a key list's capped keys, summed from the
 * server's `limit_remaining` figures only. Eligible: capped (`limit > 0`),
 * not disabled, not expired as of `asOfMs` (the data's fetch timestamp).
 * An absent/unparseable/impossible-calendar `expires_at` is not judged
 * expired. Returns `null` — omitting the figure — unless *every* eligible
 * key reported a finite remaining figure; each figure is clamped to
 * `[0, limit]`.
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
