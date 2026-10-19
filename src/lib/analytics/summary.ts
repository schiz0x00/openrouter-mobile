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
import { readNumber, readNumberOrZero } from './rows';
import { percentile, type RankedItem } from './series';

export interface ActivitySummary {
  totalCost: number;
  byokCost: number;
  requests: number;
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  /** reasoning / completion. `null` when there were no completion tokens. */
  reasoningShare: number | null;
  /** Days in the window that had at least one request. */
  activeDays: number;
  distinctModels: number;
  distinctProviders: number;
  /** Mean cost per request. `null` with no requests, never 0. */
  costPerRequest: number | null;
  /** Mean tokens per request. */
  tokensPerRequest: number | null;
  topModels: RankedItem[];
  topProviders: RankedItem[];
  /** True when no row carried usage at all. */
  isEmpty: boolean;
}

/**
 * Summarises the `/activity` rollup.
 *
 * `reasoning_tokens` is a **subset of** `completion_tokens` (confirmed by
 * OpenRouter's activity-export docs), so it is never added on top.
 */
export function summarizeActivity(rows: readonly ActivityItem[]): ActivitySummary {
  const modelTotals = new Map<string, number>();
  const providerTotals = new Map<string, number>();
  const days = new Set<string>();

  let totalCost = 0;
  let byokCost = 0;
  let requests = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let reasoningTokens = 0;

  for (const row of rows) {
    const cost = row.usage ?? 0;
    totalCost += cost;
    byokCost += row.byok_usage_inference ?? 0;
    requests += row.requests ?? 0;
    promptTokens += row.prompt_tokens ?? 0;
    completionTokens += row.completion_tokens ?? 0;
    reasoningTokens += row.reasoning_tokens ?? 0;

    if (row.date) days.add(row.date);

    const model = row.model ?? 'unknown';
    modelTotals.set(model, (modelTotals.get(model) ?? 0) + cost);

    const provider = row.provider_name ?? 'unknown';
    providerTotals.set(provider, (providerTotals.get(provider) ?? 0) + cost);
  }

  const toRanked = (totals: Map<string, number>, limit: number): RankedItem[] => {
    const grand = [...totals.values()].reduce((s, v) => s + v, 0);
    const sorted = [...totals.entries()].sort((a, b) => b[1] - a[1]);
    const head = sorted.slice(0, limit);
    const tail = sorted.slice(limit);
    const items: RankedItem[] = head.map(([key, value]) => ({
      key,
      label: key,
      value,
      share: grand > 0 ? value / grand : 0,
      requestCount: 0,
      tokens: 0,
    }));
    // Shares are computed against the *grand* total, so dropping the tail
    // without accounting for it renders bars whose shares sum to less than
    // 100% with nothing saying why. One collapsed row makes the picture honest.
    if (tail.length > 0) {
      const rest = tail.reduce((s, [, v]) => s + v, 0);
      items.push({
        key: '__other__',
        label: `${tail.length} more`,
        value: rest,
        share: grand > 0 ? rest / grand : 0,
        requestCount: 0,
        tokens: 0,
      });
    }
    return items;
  };

  return {
    totalCost,
    byokCost,
    requests,
    promptTokens,
    completionTokens,
    reasoningTokens,
    reasoningShare: completionTokens > 0 ? reasoningTokens / completionTokens : null,
    activeDays: days.size,
    distinctModels: modelTotals.size,
    distinctProviders: providerTotals.size,
    costPerRequest: requests > 0 ? totalCost / requests : null,
    tokensPerRequest: requests > 0 ? (promptTokens + completionTokens) / requests : null,
    topModels: toRanked(modelTotals, 8),
    topProviders: toRanked(providerTotals, 8),
    isEmpty: rows.length === 0 || (requests === 0 && totalCost === 0),
  };
}

/**
 * The first of `columns` the row actually carries a number under.
 *
 * The distinction the `||` chain it replaced could not express: a column
 * present with the value `0` is a measurement, and only an *absent* column
 * falls through to the next name for the same quantity.
 */
function firstReported(row: AnalyticsRow, columns: readonly string[]): number {
  for (const column of columns) {
    const value = readNumber(row, column);
    if (value !== null) return value;
  }
  return 0;
}

export interface RowSummary {
  totalCost: number;
  requests: number;
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  reasoningShare: number | null;
  costPerRequest: number | null;
  tokensPerRequest: number | null;
  isEmpty: boolean;
}

/** Summarises `/analytics/query` rows, which carry a subset of the metrics. */
export function summarizeRows(rows: readonly AnalyticsRow[]): RowSummary {
  let totalCost = 0;
  let requests = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let reasoningTokens = 0;

  for (const row of rows) {
    // The analytics engine's cost metric is `total_usage`. `usage` is the
    // /activity field name and `cost` appears on chat-completion responses;
    // accepting all three keeps one summary working across both sources.
    //
    // "First column that is *present*" rather than `a || b || c`: a truthiness
    // chain reads a **reported zero** as a missing field and falls through to
    // the next alias, so a row that says `total_usage: 0` but carries a stale
    // `cost` totals the stale figure. `readNumber` already draws that line —
    // `null` for absent, `0` for a reported zero — and the chain was throwing
    // the distinction away.
    totalCost += firstReported(row, ['total_usage', 'usage', 'cost']);
    requests += readNumberOrZero(row, 'request_count');
    // `tokens_prompt` / `tokens_completion` are the names the API uses;
    // `prompt_tokens` / `completion_tokens` are what `adaptRows` normalises
    // them to. Both are read so a screen that forgets to adapt still totals
    // correctly instead of reporting zero.
    promptTokens += firstReported(row, ['tokens_prompt', 'prompt_tokens']);
    completionTokens += firstReported(row, ['tokens_completion', 'completion_tokens']);
    reasoningTokens += readNumberOrZero(row, 'reasoning_tokens');
  }

  return {
    totalCost,
    requests,
    promptTokens,
    completionTokens,
    reasoningTokens,
    reasoningShare: completionTokens > 0 ? reasoningTokens / completionTokens : null,
    costPerRequest: requests > 0 ? totalCost / requests : null,
    tokensPerRequest: requests > 0 ? (promptTokens + completionTokens) / requests : null,
    isEmpty: rows.length === 0 || (requests === 0 && totalCost === 0),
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
    return { purchased: null, used: null, remaining: null, utilisation: null, isEmpty: true };
  }
  // Absent stays absent; a value that is present is the server's own, sign and
  // all. Clamping `total_usage` at zero reported a confident `0.00` for an
  // account that had been credited back, which is precisely the "never invent
  // a number" failure this module exists to avoid.
  const purchased = credits.total_credits == null ? null : Math.max(0, credits.total_credits);
  const used = credits.total_usage ?? null;
  const known = purchased !== null && used !== null;
  return {
    purchased,
    used,
    remaining: known ? Math.max(0, purchased - used) : null,
    // Clamped at 0 as well as 1: a credit push makes the raw ratio negative, and
    // a meter reading "-12% used" is not a state that exists. The floor on
    // `remaining` is what carries the credit to the screen instead.
    utilisation: known && purchased > 0 ? Math.min(1, Math.max(0, used / purchased)) : null,
    isEmpty: (purchased === null || purchased === 0) && (used === null || used === 0),
  };
}

export interface KeyUsageSummary {
  usage: number;
  /**
   * Period spend, `null` when `/key` did not report it. These are the three
   * figures a user most wants and the three most often absent, and a
   * confident `$0.00` for "not reported" is exactly the confusion the null
   * rule exists to prevent.
   */
  daily: number | null;
  weekly: number | null;
  monthly: number | null;
  byokUsage: number;
  limit: number | null;
  limitRemaining: number | null;
  /** 0..1 of the cap consumed. `null` when the key is uncapped. */
  limitUsed: number | null;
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
  const usage = key?.usage ?? 0;
  const limit = key?.limit ?? null;
  const limitRemaining = key?.limit_remaining ?? null;
  const freeQuota = key?.free_model_daily_requests ?? null;

  let limitUsed: number | null = null;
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
    // and `usage` is the best available estimate there rather than no meter.
    const spentInWindow = limitRemaining !== null ? limit - limitRemaining : usage;
    limitUsed = Math.min(1, Math.max(0, spentInWindow / limit));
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
    byokUsage: key?.byok_usage ?? 0,
    limit,
    limitRemaining,
    limitUsed,
    freeModelLimit: freeQuota ? freeQuota.limit : null,
    freeModelRemaining: freeQuota ? freeQuota.remaining : null,
    isFreeTier: key?.is_free_tier ?? false,
    isUncapped: limit === null,
  };
}

/**
 * A spend forecast for the current UTC day: run-rate extrapolated to end of
 * day. Returns `null` before enough of the day has elapsed for the estimate to
 * mean anything — a 6am extrapolation off one request is noise, and a
 * confident wrong number is worse than no number.
 *
 * **Not surfaced.** No screen renders this, so the app makes no end-of-day
 * forecast claim. It is kept because the arithmetic is the non-obvious part and
 * re-deriving it later is how the `hoursElapsed < 3` guard gets lost.
 */
export function projectDailySpend(dailySpend: number, now: Date = new Date()): number | null {
  const hoursElapsed = now.getUTCHours() + now.getUTCMinutes() / 60;
  if (hoursElapsed < 3) return null;
  if (dailySpend <= 0) return 0;
  return (dailySpend / hoursElapsed) * 24;
}

/**
 * Latency distribution, from a sample of per-generation latencies in ms.
 *
 * **Not surfaced.** The app has no per-request latency log to sample — OpenRouter
 * exposes no list endpoint for generations — and the analytics screen shows a
 * request-weighted mean instead. Kept for the case where a per-generation
 * latency series becomes available.
 */
export function summarizeLatency(samples: readonly number[]): {
  p50: number | null;
  p95: number | null;
  min: number | null;
  max: number | null;
  mean: number | null;
} {
  const clean = samples.filter((v) => Number.isFinite(v) && v >= 0);
  if (clean.length === 0) {
    return { p50: null, p95: null, min: null, max: null, mean: null };
  }
  const mean = clean.reduce((s, v) => s + v, 0) / clean.length;
  return {
    p50: percentile(clean, 0.5),
    p95: percentile(clean, 0.95),
    min: Math.min(...clean),
    max: Math.max(...clean),
    mean,
  };
}
