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
import { readNumberOrZero } from './rows';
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
    return [...totals.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([key, value]) => ({
        key,
        label: key,
        value,
        share: grand > 0 ? value / grand : 0,
        requestCount: 0,
        tokens: 0,
      }));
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
    totalCost +=
      readNumberOrZero(row, 'total_usage') ||
      readNumberOrZero(row, 'usage') ||
      readNumberOrZero(row, 'cost');
    requests += readNumberOrZero(row, 'request_count');
    // `tokens_prompt` / `tokens_completion` are the names the API uses;
    // `prompt_tokens` / `completion_tokens` are what `adaptRows` normalises
    // them to. Both are read so a screen that forgets to adapt still totals
    // correctly instead of reporting zero.
    promptTokens +=
      readNumberOrZero(row, 'tokens_prompt') || readNumberOrZero(row, 'prompt_tokens');
    completionTokens +=
      readNumberOrZero(row, 'tokens_completion') || readNumberOrZero(row, 'completion_tokens');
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
  /** Credits purchased, USD. */
  purchased: number;
  /** Credits used, USD. */
  used: number;
  /** purchased - used, floored at 0 so a transient server-side sign change
   *  cannot show a negative balance on a spending dashboard. */
  remaining: number;
  /** used / purchased, 0..1. `null` when nothing was purchased. */
  utilisation: number | null;
  isEmpty: boolean;
}

export function summarizeBalance(
  credits: { total_credits: number; total_usage: number } | null | undefined
): BalanceSummary {
  if (!credits) {
    return { purchased: 0, used: 0, remaining: 0, utilisation: null, isEmpty: true };
  }
  const purchased = Math.max(0, credits.total_credits ?? 0);
  const used = Math.max(0, credits.total_usage ?? 0);
  const remaining = Math.max(0, purchased - used);
  return {
    purchased,
    used,
    remaining,
    utilisation: purchased > 0 ? Math.min(1, used / purchased) : null,
    isEmpty: purchased === 0 && used === 0,
  };
}

export interface KeyUsageSummary {
  usage: number;
  daily: number;
  weekly: number;
  monthly: number;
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
    limitUsed = Math.min(1, usage / limit);
  } else if (limitRemaining !== null && usage > 0) {
    // Fall back to the remaining figure when only that is present.
    limitUsed = Math.min(1, 1 - limitRemaining / Math.max(usage, limitRemaining));
  }

  return {
    usage,
    daily: key?.usage_daily ?? 0,
    weekly: key?.usage_weekly ?? 0,
    monthly: key?.usage_monthly ?? 0,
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
 */
export function projectDailySpend(dailySpend: number, now: Date = new Date()): number | null {
  const hoursElapsed = now.getUTCHours() + now.getUTCMinutes() / 60;
  if (hoursElapsed < 3) return null;
  if (dailySpend <= 0) return 0;
  return (dailySpend / hoursElapsed) * 24;
}

/** Latency distribution, from a sample of per-generation latencies in ms. */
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
