/**
 * TanStack Query bindings.
 *
 * Credential-scoped keys end with the credential epoch: the tier alone
 * collides across accounts, so without it a swap could serve the previous
 * account's data from cache. Public catalog keys omit the epoch.
 */

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  focusManager,
  useMutation,
  useQuery,
  useQueryClient,
  type UseQueryResult,
} from '@tanstack/react-query';

import { ApiError, isApiError, retryAfterRemainingMs, toApiError } from '../lib/api/errors';
import {
  type AnalyticsQueryInput,
  analyticsRows,
  assignKeysToGuardrail,
  assignMembersToGuardrail,
  type BudgetInterval,
  type ByokUpdateInput,
  createApiKey,
  createByokCredential,
  type CreateByokInput,
  createGuardrail,
  deleteApiKey,
  deleteByokCredential,
  deleteGuardrail,
  deleteWorkspaceBudget,
  fetchActivity,
  fetchAnalyticsMeta,
  fetchApiKey,
  fetchAllGuardrailKeyAssignments,
  fetchAllGuardrailMemberAssignments,
  fetchAllKeyAssignments,
  fetchAllMemberAssignments,
  fetchApiKeys,
  fetchByokCredentials,
  fetchCredits,
  fetchGeneration,
  fetchGenerationContent,
  fetchGuardrails,
  fetchKeyInfo,
  fetchModel,
  fetchModelEndpoints,
  fetchModels,
  fetchAllApiKeys,
  fetchAllOrganizationMembers,
  fetchOrganizationMembers,
  fetchProviderIcons,
  fetchWorkspaceBudgets,
  fetchWorkspaces,
  type GuardrailCreateInput,
  type GuardrailUpdateInput,
  type KeyCreateInput,
  type KeyUpdateInput,
  queryAnalytics,
  unassignKeysFromGuardrail,
  unassignMembersFromGuardrail,
  updateApiKey,
  updateByokCredential,
  updateGuardrail,
  upsertWorkspaceBudget,
} from '../lib/api/openrouter';
import {
  type ActivityItem,
  type AnalyticsMeta,
  type AnalyticsRow,
  type ApiKey as ApiKeyRecord,
  type ByokCredential,
  type FrontendProvider,
  type Generation,
  type GenerationContent,
  type Guardrail,
  type KeyAssignment,
  type MemberAssignment,
  type Model,
  type ModelEndpoint,
  type OrganizationMember,
  validGenerationId,
  type Workspace,
  type WorkspaceBudget,
} from '../lib/api/schemas';
import { adaptRows, METRICS } from '../lib/analytics/rows';
import { buildTimeSeries, type Series } from '../lib/analytics/series';
import { buildProviderIconMap, type ProviderIconMap } from '../lib/catalog/vendorLogos';
import {
  buildTimeRange,
  startOfUtcDay,
  toApiTimestamp,
  type RangeKey,
  type TimeRange,
} from '../lib/format/dates';
import {
  currentWipeGeneration,
  isWipeGenerationCurrent,
  subscribeWipeGeneration,
} from '../lib/storage/clearAll';
import type { CredentialTier } from '../lib/storage/vault';
import { useCredentialEpoch, useCredentialStore } from '../state/credential';
import {
  currentCredentialWriteRevocation,
  isCredentialWriteRevocationCurrent,
  subscribeCredentialWriteRevocation,
} from './credentialWriteRevocation';
import { queryKeys } from './queryKeys';
import { useIsAppActive, useIsOnline, useTabFocused } from './useTabWarm';

export { queryKeys } from './queryKeys';
export { useTabFocused };

/**
 * Every mutation captures the wipe generation and credential epoch in
 * `onMutate` and checks them before any cache write in its settle handlers
 * (`hasCurrentContext`): a mutation superseded mid-flight by a wipe or account
 * swap settles silently instead of resurrecting the old account's rows.
 */

/** True when an epoch captured at mutation invocation is still the live one. */
function isEpochCurrent(capturedEpoch: number): boolean {
  return capturedEpoch === useCredentialStore.getState().epoch;
}

/** True when a mutation's captured generation/epoch are still current. */
function hasCurrentContext<T extends { wipeGeneration: number; epoch: number }>(
  context: T | null | undefined
): context is T {
  return (
    !!context && isWipeGenerationCurrent(context.wipeGeneration) && isEpochCurrent(context.epoch)
  );
}

/**
 * True when a failed create may have committed server-side (timeout,
 * offline, 5xx, parse, unknown, 408, cancelled): a plain retry could mint
 * a duplicate. Plain rejections (400/401/403/404/429) are safe to retry.
 */
export function isAmbiguousCreateFailure(error: unknown): boolean {
  if (!isApiError(error)) return false;
  if (
    error.kind === 'unauthorized' ||
    error.kind === 'forbidden' ||
    error.kind === 'rate_limited' ||
    error.kind === 'not_found' ||
    error.kind === 'insufficient_credits'
  )
    return false;
  if (error.kind === 'bad_request') return error.status === 408;
  if (error.kind === 'forbidden_management_key') return false;
  return (
    error.kind === 'timeout' ||
    error.kind === 'offline' ||
    error.kind === 'server' ||
    error.kind === 'unknown' ||
    error.kind === 'parse' ||
    error.kind === 'cancelled'
  );
}

/** Polling cadences: live queries 30s, credits 60s, key list 5 min. */
export const REFETCH_INTERVALS = {
  /** Usage analytics and the connected `/key`. */
  live: 30_000,
  /** Account balance. */
  credits: 60_000,
  /** The key list, which changes only when the user changes it. */
  keyList: 5 * 60_000,
} as const;

/**
 * Shared 5-minute stale windows. Own writes invalidate their keys, so a
 * short window only made every foreground return refire these walks.
 * Exported so callers stale-gating manual refreshes share the same values.
 */
export const WORKSPACE_BUDGETS_STALE_TIME = 5 * 60_000;
export const GUARDRAIL_COUNTS_STALE_TIME = 5 * 60_000;
export const GUARDRAIL_ASSIGNMENTS_STALE_TIME = 5 * 60_000;
export const ORGANIZATION_MEMBERS_STALE_TIME = 5 * 60_000;
export const ALL_API_KEYS_STALE_TIME = 5 * 60_000;
export const ALL_ORGANIZATION_MEMBERS_STALE_TIME = 5 * 60_000;
export const WORKSPACES_STALE_TIME = 5 * 60_000;

/** Return-edge stagger buckets (250 ms steps) for guardrail reads, so a
 * stale burst after a long backgrounding doesn't fire every walk at once. */
const GUARDRAIL_RETURN_STAGGER_MS = {
  guardrails: 250,
  counts: 500,
  workspaces: 750,
  allKeys: 1_000,
  allMembers: 1_250,
} as const;

/** Return-edge stagger for key reads: the list parses up to 100 records,
 * so it waits longest; per-hash detail is one step earlier. */
const KEYS_RETURN_STAGGER_MS = {
  list: 500,
  detail: 250,
} as const;

/** Milliseconds of a server-named `Retry-After` wait still ahead of us. */
function retryAfterRemaining(error: unknown): number {
  if (!error) return 0;
  return retryAfterRemainingMs(toApiError(error));
}

/**
 * Poll gate: only while focused and the app is active, and never inside a
 * Retry-After window (the function form reads the query's own error).
 */
function gatedPollInterval(
  visible: boolean,
  interval: number
): (query: { state: { error: unknown } }) => number | false {
  return (query) => (!visible || retryAfterRemaining(query.state.error) > 0 ? false : interval);
}

/* Window-focus signal for the return edge. Stable module identities so
 * `useSyncExternalStore` doesn't resubscribe every render. */
function subscribeWindowFocus(onStoreChange: () => void): () => void {
  return focusManager.subscribe(() => onStoreChange());
}
function getWindowFocusSnapshot(): boolean {
  return focusManager.isFocused();
}
function getServerWindowFocusSnapshot(): boolean {
  return true;
}
function useWindowFocused(): boolean {
  return useSyncExternalStore(
    subscribeWindowFocus,
    getWindowFocusSnapshot,
    getServerWindowFocusSnapshot
  );
}

/**
 * The slice of a query observer `useRefetchWhenFocusedCore` reads.
 * Refetches once on a return edge (focus, foreground, reconnect) when
 * stale — absent, invalidated, older than `staleTime`, or failed more
 * recently than it last succeeded — never inside Retry-After.
 */
export type TabReturnQuery = {
  dataUpdatedAt: number;
  /** A newer failure counts as stale beside fresh data (after Retry-After). */
  errorUpdatedAt?: number;
  status?: string;
  error: unknown;
  isStale?: boolean;
  refetch: (options?: { cancelRefetch?: boolean }) => Promise<unknown>;
};

/** Foreground signals hoisted by a screen root so hooks don't each
 * subscribe to all four stores. */
export interface ForegroundSignals {
  focused: boolean;
  appActive: boolean;
  windowFocused: boolean;
  isOnline: boolean;
}

/**
 * Return-edge logic over caller-supplied signals. `refetchDelayMs`
 * staggers both the rising-edge refetch and the Retry-After timer.
 */
function useRefetchWhenFocusedCore(
  query: TabReturnQuery,
  staleTime: number,
  enabled: boolean,
  signals: ForegroundSignals,
  options?: { foregroundEdge?: boolean; reconnectEdge?: boolean; refetchDelayMs?: number }
): void {
  const { focused, appActive, windowFocused, isOnline } = signals;
  const foregroundEdge = options?.foregroundEdge ?? true;
  const reconnectEdge = options?.reconnectEdge ?? true;
  const refetchDelayMs = options?.refetchDelayMs ?? 0;
  const foreground = focused && appActive && windowFocused;
  const visible = foregroundEdge ? foreground : focused;
  const wasVisibleRef = useRef(visible);
  const wasOnlineRef = useRef(isOnline);
  const { dataUpdatedAt, errorUpdatedAt, error, isStale: queryIsStale, refetch } = query;
  // Errored-but-fresh counts as stale; still behind the Retry-After gate
  // at each use. (`isStale` is computed in the effects, not render.)
  const hasNewerError = errorUpdatedAt !== undefined && errorUpdatedAt > dataUpdatedAt;
  useEffect(() => {
    const wasVisible = wasVisibleRef.current;
    const wasOnline = wasOnlineRef.current;
    wasVisibleRef.current = visible;
    wasOnlineRef.current = isOnline;
    if (!enabled) return;
    const becameVisible = visible && !wasVisible;
    const reconnected = reconnectEdge && isOnline && !wasOnline && foreground;
    if (!becameVisible && !reconnected) return;
    if (retryAfterRemaining(error) > 0) return;
    const isStale =
      hasNewerError ||
      (queryIsStale ?? (dataUpdatedAt === 0 || Date.now() - dataUpdatedAt > staleTime));
    if (!isStale) return;
    if (refetchDelayMs <= 0) {
      // `cancelRefetch: false`: several observers of one query share the
      // edge; cancelling would abort the first observer's fetch.
      void refetch({ cancelRefetch: false });
      return;
    }
    // Staggered edge: cleanup on blur/unmount/dep change cancels the
    // delayed refetch if it's no longer needed.
    const timer = setTimeout(() => {
      void refetch({ cancelRefetch: false });
    }, refetchDelayMs);
    return () => clearTimeout(timer);
  }, [
    visible,
    foreground,
    isOnline,
    reconnectEdge,
    enabled,
    queryIsStale,
    hasNewerError,
    dataUpdatedAt,
    staleTime,
    error,
    refetch,
    refetchDelayMs,
  ]);
  useEffect(() => {
    if (!enabled || !foreground || !isOnline) return;
    const remaining = retryAfterRemaining(error);
    if (remaining <= 0) return;
    // Staggered like the rising edge (see `refetchDelayMs`).
    const timer = setTimeout(() => {
      if (retryAfterRemaining(error) > 0) return;
      const isStale =
        hasNewerError ||
        (queryIsStale ?? (dataUpdatedAt === 0 || Date.now() - dataUpdatedAt > staleTime));
      if (isStale) void refetch({ cancelRefetch: false });
    }, remaining + refetchDelayMs);
    return () => clearTimeout(timer);
  }, [
    enabled,
    foreground,
    isOnline,
    queryIsStale,
    hasNewerError,
    dataUpdatedAt,
    staleTime,
    error,
    refetch,
    refetchDelayMs,
  ]);
}

/** Core with the non-focus signals subscribed here. */
function useRefetchWhenFocused(
  query: TabReturnQuery,
  staleTime: number,
  enabled: boolean,
  focused: boolean,
  options?: { foregroundEdge?: boolean; reconnectEdge?: boolean; refetchDelayMs?: number }
): void {
  const appActive = useIsAppActive();
  const windowFocused = useWindowFocused();
  const isOnline = useIsOnline();
  useRefetchWhenFocusedCore(
    query,
    staleTime,
    enabled,
    { focused, appActive, windowFocused, isOnline },
    options
  );
}

/** The four foreground signals, subscribed once by the caller. */
export function useForegroundSignals(): ForegroundSignals {
  const focused = useTabFocused();
  const appActive = useIsAppActive();
  const windowFocused = useWindowFocused();
  const isOnline = useIsOnline();
  return useMemo(
    () => ({ focused, appActive, windowFocused, isOnline }),
    [focused, appActive, windowFocused, isOnline]
  );
}

/** Return-edge logic over a caller-supplied signals bag; subscribes to
 * no store itself. */
export function useRefetchWithForegroundSignals(
  query: TabReturnQuery,
  staleTime: number,
  enabled: boolean,
  signals: ForegroundSignals,
  options?: { foregroundEdge?: boolean; reconnectEdge?: boolean; refetchDelayMs?: number }
): void {
  useRefetchWhenFocusedCore(query, staleTime, enabled, signals, options);
}

/** `useRefetchWhenFocused` with its own `useTabFocused()` read — the common case. */
function useRefetchOnTabReturn(
  query: TabReturnQuery,
  staleTime: number,
  enabled: boolean,
  options?: { foregroundEdge?: boolean; reconnectEdge?: boolean; refetchDelayMs?: number }
): void {
  const focused = useTabFocused();
  useRefetchWhenFocused(query, staleTime, enabled, focused, options);
}

/**
 * Resolves when `tasks` settle or any cached query pauses (offline
 * refetches never settle until reconnect, so awaiting them would hang).
 */
export async function settleOrPaused(
  queryClient: ReturnType<typeof useQueryClient>,
  tasks: Promise<unknown>[]
): Promise<void> {
  let unsubscribe: (() => void) | null = null;
  let resolvePaused: (() => void) | null = null;
  const pausedPromise = new Promise<void>((resolve) => {
    resolvePaused = resolve;
  });
  const checkPaused = () => {
    if (
      queryClient
        .getQueryCache()
        .getAll()
        .some((q) => q.state.fetchStatus === 'paused')
    ) {
      resolvePaused?.();
    }
  };
  unsubscribe = queryClient.getQueryCache().subscribe(() => checkPaused());
  checkPaused();
  try {
    await Promise.race([Promise.allSettled(tasks).then(() => undefined), pausedPromise]);
  } finally {
    unsubscribe?.();
  }
}

/** A delete answering 404 has converged: the record is already gone. */
export function deleteIsConverged(error: unknown): boolean {
  const apiError = error instanceof ApiError ? error : toApiError(error);
  return apiError.kind === 'not_found';
}

/* ------------------------------------------------------------ key info -- */

/** `GET /api/v1/key`. Both tiers. Also the app's connection check. */
export function useKeyInfo(tier: CredentialTier | null, enabled = true) {
  const epoch = useCredentialEpoch();
  // Poll only while focused and the app is active.
  const focused = useTabFocused();
  const appActive = useIsAppActive();
  const windowFocused = useWindowFocused();
  const isOnline = useIsOnline();
  const query = useQuery<Awaited<ReturnType<typeof fetchKeyInfo>>, ApiError>({
    queryKey: queryKeys.keyInfo(tier, epoch),
    enabled,
    queryFn: ({ signal }) => fetchKeyInfo(signal),
    // `staleTime` at the interval, not above it, so the first ticks
    // aren't swallowed by a cache entry the query considers fresh.
    staleTime: REFETCH_INTERVALS.live,
    refetchInterval: gatedPollInterval(focused && appActive, REFETCH_INTERVALS.live),
    // Not refetched on focus: the credential store's foreground probe
    // already re-reads `/key` and writes it under this key.
    refetchOnWindowFocus: false,
    // Reconnect goes through the tab-return hook (Retry-After-gated).
    refetchOnReconnect: false,
    // No `retry` override: inherit the shared policy. A narrower one
    // replayed a 429 carrying Retry-After — exactly the storm to prevent.
  });
  // Foreground edge passed off (the seed probe owns it); reconnect stays.
  useRefetchWhenFocusedCore(
    query,
    REFETCH_INTERVALS.live,
    enabled,
    { focused, appActive, windowFocused, isOnline },
    { foregroundEdge: false }
  );
  return query;
}

/* ------------------------------------------------------------- credits -- */

/** `GET /api/v1/credits`. Management key only. */
export function useCredits(tier: CredentialTier | null, enabled = true) {
  const epoch = useCredentialEpoch();
  const focused = useTabFocused();
  const appActive = useIsAppActive();
  const windowFocused = useWindowFocused();
  const isOnline = useIsOnline();
  const creditsEnabled = enabled && tier === 'management';
  const query = useQuery<Awaited<ReturnType<typeof fetchCredits>>, ApiError>({
    queryKey: queryKeys.credits(tier, epoch),
    enabled: creditsEnabled,
    queryFn: ({ signal }) => fetchCredits(signal),
    // At the interval, for the same reason as `/key` above.
    staleTime: REFETCH_INTERVALS.credits,
    refetchInterval: gatedPollInterval(focused && appActive, REFETCH_INTERVALS.credits),
    // Tab-return hook owns foreground/reconnect (stale + Retry-After gated).
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  useRefetchWhenFocusedCore(query, REFETCH_INTERVALS.credits, creditsEnabled, {
    focused,
    appActive,
    windowFocused,
    isOnline,
  });
  return query;
}

/* ----------------------------------------------------------- analytics -- */

/** `GET /api/v1/analytics/meta`. Cached for a day — it changes rarely. */
export function useAnalyticsMeta(tier: CredentialTier | null, enabled = true) {
  const epoch = useCredentialEpoch();
  const metaEnabled = enabled && tier === 'management';
  const query = useQuery<AnalyticsMeta, ApiError>({
    queryKey: queryKeys.analyticsMeta(tier, epoch),
    enabled: metaEnabled,
    queryFn: ({ signal }) => fetchAnalyticsMeta(signal),
    staleTime: 24 * 60 * 60 * 1000,
    gcTime: 7 * 24 * 60 * 60 * 1000,
    // Focus-gated (blurred tabs refetch via the tab-return hook below).
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  useRefetchOnTabReturn(query, 24 * 60 * 60 * 1000, metaEnabled);
  return query;
}

/* ------------------------------------------------------- rolling windows -- */

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/**
 * The start of the bucket containing `now` for a range: the top of the hour
 * for `24h`, UTC midnight for the day/week ranges. This is the value a
 * derived window is built from, so it is also the moment the window rolls.
 */
export function nowBucketStart(range: RangeKey, now: Date = new Date()): Date {
  if (range === '24h') {
    return new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours())
    );
  }
  return startOfUtcDay(now);
}

/** Milliseconds from `now` until the next bucket boundary for `range`. */
function msUntilNextBucket(range: RangeKey, now: Date): number {
  const bucketStart = nowBucketStart(range, now).getTime();
  const period = range === '24h' ? HOUR_MS : DAY_MS;
  return bucketStart + period - now.getTime();
}

/**
 * Current rolling-window bucket, ticking hourly (`24h`) or at UTC
 * midnight (day ranges). Parked while disabled/blurred/backgrounded;
 * on re-enable the render-phase re-bucket recomputes synchronously.
 * `useAnalytics` folds the bucket into its query key.
 */
export function useNowBucket(range: RangeKey, enabled = true): Date {
  const focused = useTabFocused();
  // Park while backgrounded too; re-bucket on re-enable recomputes.
  const appActive = useIsAppActive();
  const effectiveEnabled = enabled && focused && appActive;
  const [bucket, setBucket] = useState<Date>(() => nowBucketStart(range));
  const [previousRange, setPreviousRange] = useState(range);
  const [wasEnabled, setWasEnabled] = useState(effectiveEnabled);
  // Re-bucket synchronously on range change or re-enable.
  if (range !== previousRange || (effectiveEnabled && !wasEnabled)) {
    setPreviousRange(range);
    setWasEnabled(effectiveEnabled);
    setBucket(nowBucketStart(range));
  } else if (effectiveEnabled !== wasEnabled) {
    setWasEnabled(effectiveEnabled);
  }

  useEffect(() => {
    if (!effectiveEnabled) return;
    const period = range === '24h' ? HOUR_MS : DAY_MS;
    let interval: ReturnType<typeof setInterval> | undefined;
    const timer = setTimeout(
      () => {
        setBucket(nowBucketStart(range));
        interval = setInterval(() => setBucket(nowBucketStart(range)), period);
      },
      msUntilNextBucket(range, new Date())
    );
    return () => {
      clearTimeout(timer);
      if (interval !== undefined) clearInterval(interval);
    };
  }, [range, effectiveEnabled]);

  return bucket;
}

export interface AnalyticsQueryOptions {
  tier: CredentialTier | null;
  range: RangeKey;
  /** Replaces the derived window (period-over-period comparison). */
  timeRange?: TimeRange;
  metrics: string[];
  dimensions?: string[];
  filters?: AnalyticsQueryInput['filters'];
  orderBy?: AnalyticsQueryInput['orderBy'];
  groupLimit?: number;
  limit?: number;
  /**
   * `false` for ranking queries: no granularity means one row per
   * dimension across the window, which is what top-N lists need.
   */
  granular?: boolean;
  enabled?: boolean;
}

/** Stable identity for a query, so identical requests share a cache entry. */
export function analyticsFingerprint(
  options: Omit<AnalyticsQueryOptions, 'tier' | 'range'>
): string {
  return JSON.stringify({
    metrics: [...options.metrics].sort(),
    dimensions: options.dimensions ? [...options.dimensions].sort() : undefined,
    timeRange: options.timeRange
      ? { start: options.timeRange.start.toISOString(), end: options.timeRange.end.toISOString() }
      : undefined,
    filters: options.filters,
    orderBy: options.orderBy,
    groupLimit: options.groupLimit,
    limit: options.limit,
  });
}

/**
 * `POST /analytics/query`. Management key only.
 *
 * Returns the rows plus the truncation flag, which the UI must surface: a
 * silent top-N cut makes a total wrong, and a wrong total on a spend dashboard
 * is the worst possible bug in this app.
 */
export function useAnalytics(options: AnalyticsQueryOptions) {
  const {
    tier,
    range,
    timeRange: explicitRange,
    enabled = true,
    granular = true,
    ...rest
  } = options;
  const epoch = useCredentialEpoch();
  // One memoised range serves request and chart grid (built separately
  // they'd differ by milliseconds); the fingerprint embeds its ISO
  // timestamps, so memoising on `[range, bucket]` is load-bearing.
  const bucket = useNowBucket(range, !explicitRange);
  const derivedRange = useMemo(() => buildTimeRange(range, bucket), [range, bucket]);
  const timeRange = explicitRange ?? derivedRange;
  // Not memoised: caller arrays change identity every render anyway.
  // Normalise metrics once so wire request and cache key agree.
  const metrics = [...new Set(rest.metrics.filter((metric) => metric !== ''))];
  const fingerprint = analyticsFingerprint({ ...rest, metrics, timeRange });
  // Granularity is part of query identity (ranked vs bucketed shapes).
  const granularityKey = granular ? timeRange.granularity : 'none';
  const bucketIso = (explicitRange?.start ?? bucket).toISOString();
  // A previous-period window is immutable: never poll/refetch it. The
  // check uses a live bucket, not the parked derived range.
  const isPreviousPeriod =
    explicitRange !== undefined &&
    explicitRange.end.getTime() <=
      buildTimeRange(range, nowBucketStart(range, new Date())).start.getTime();

  const query = useQuery<
    { rows: AnalyticsRow[]; truncated: boolean; rowCount: number | null; warnings: string[] },
    ApiError
  >({
    queryKey: queryKeys.analytics(
      tier,
      `${range}:${granularityKey}:${bucketIso}`,
      fingerprint,
      epoch
    ),
    enabled: enabled && tier === 'management',
    placeholderData: (previous, previousQuery) =>
      keepSameAccountData(previous, previousQuery, tier ?? 'none', epoch),
    queryFn: async ({ signal }) => {
      const response = await queryAnalytics(
        {
          metrics,
          dimensions: rest.dimensions,
          orderBy: rest.orderBy,
          groupLimit: rest.groupLimit,
          limit: rest.limit,
          timeRange: { start: toApiTimestamp(timeRange.start), end: toApiTimestamp(timeRange.end) },
          // Ranking queries omit granularity entirely (see AnalyticsQueryOptions).
          granularity: granular ? timeRange.granularity : undefined,
          filters: rest.filters,
        },
        signal
      );
      return {
        rows: analyticsRows(response),
        truncated: response.data.metadata.truncated ?? false,
        rowCount: response.data.metadata.row_count,
        // e.g. a filter value that did not resolve, so the query ran without it.
        warnings: response.data.warnings ?? [],
      };
    },
    staleTime: REFETCH_INTERVALS.live,
    // No polling: windows are bucket-derived and the roll re-keys the
    // query, fetching once per bucket.
    refetchInterval: false,
    // Bucket-keyed entries accumulate; 5 min gc bounds retained rows.
    gcTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  useRefetchOnTabReturn(
    query,
    REFETCH_INTERVALS.live,
    enabled && tier === 'management' && !isPreviousPeriod
  );
  return query;
}

/* ------------------------------------------------------- overview bundle -- */

/** Metrics for Overview stat tiles; `total_usage` leads (chart series). */
export const OVERVIEW_STAT_METRICS: readonly string[] = [
  METRICS.totalUsage,
  METRICS.requestCount,
  METRICS.tokensPrompt,
  METRICS.tokensCompletion,
  // Server-reported total, for accounts reporting only the combined column.
  METRICS.tokensTotal,
  METRICS.reasoningTokens,
  // BYOK spend must ride along or a BYOK-only window reads as free.
  METRICS.byokUsage,
];

/** `adaptRows` renames `total_usage` onto `cost`; the series reads that name. */
const OVERVIEW_COST_COLUMN = 'cost';

export interface OverviewAnalyticsData {
  rows: AnalyticsRow[];
  truncated: boolean;
  rowCount: number | null;
  /** Rows after `adaptRows` — the shape the summary/ranking helpers read. */
  adaptedRows: AnalyticsRow[];
  /** Dense chart series built from this same response's spend column. */
  series: Series;
  /** The exact window the query ran over, so chart grid and request agree. */
  timeRange: TimeRange;
}

/**
 * Overview analytics in one request: the stats call, with the chart
 * series derived from its `total_usage` column.
 */
export function useOverviewAnalytics(tier: CredentialTier | null, range: RangeKey, enabled = true) {
  const bucket = useNowBucket(range, enabled);
  const timeRange = useMemo(() => buildTimeRange(range, bucket), [range, bucket]);
  const query = useAnalytics({
    tier,
    range,
    timeRange,
    metrics: [...OVERVIEW_STAT_METRICS],
    enabled,
  });
  const data = useMemo<OverviewAnalyticsData | undefined>(() => {
    if (!query.data) return undefined;
    const adaptedRows = adaptRows(query.data.rows);
    return {
      ...query.data,
      adaptedRows,
      series: buildTimeSeries(adaptedRows, {
        valueColumn: OVERVIEW_COST_COLUMN,
        range: timeRange,
      }),
      timeRange,
    };
  }, [query.data, timeRange]);
  return { ...query, data, timeRange };
}

/**
 * Previous window's rows while a new one loads, same account only:
 * compares tier+epoch in the previous query key, so an account swap
 * starts from nothing. While `isPlaceholderData`, screens dim the
 * chart and gate errors on `data === undefined`.
 */
export function keepSameAccountData<T>(
  previous: T | undefined,
  previousQuery: { queryKey: readonly unknown[] } | undefined,
  tier: string,
  epoch: number
): T | undefined {
  // The hook's own key shape: ['analytics', 'query', tier, bucket, fingerprint, epoch].
  const key = previousQuery?.queryKey;
  if (!previous || !key || key.length !== 6) return undefined;
  return key[2] === tier && key[5] === epoch ? previous : undefined;
}

/** `GET /api/v1/activity`. Management key only. The 30-day rollup. */
export function useActivity(tier: CredentialTier | null, enabled = true) {
  const epoch = useCredentialEpoch();
  const activityEnabled = enabled && tier === 'management';
  const query = useQuery<ActivityItem[], ApiError>({
    queryKey: queryKeys.activity(tier, epoch),
    enabled: activityEnabled,
    queryFn: ({ signal }) => fetchActivity({}, signal),
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  useRefetchOnTabReturn(query, 5 * 60_000, activityEnabled);
  return query;
}

/* -------------------------------------------------------------- models -- */

/** `GET /api/v1/models`. Public, so it works with no credential. */
export function useModels(
  enabled = true
): UseQueryResult<Awaited<ReturnType<typeof fetchModels>>, ApiError> {
  const focused = useTabFocused();
  const query = useQuery<Model[], ApiError>({
    queryKey: queryKeys.models(),
    enabled,
    queryFn: ({ signal }) => fetchModels(signal),
    staleTime: 60 * 60_000,
    gcTime: 24 * 60 * 60_000,
    // Focus-gated: foreground/reconnect on the same tab is an AppState
    // edge, not navigation focus (see tab-return hook below).
    refetchOnWindowFocus: focused,
    refetchOnReconnect: focused,
    // Structural sharing stays on so unchanged rows keep identity
    // and memoised `ModelRow`s bail out of re-render.
    meta: { persist: 'deferred' },
  });
  // Navigation-focus edge only; focused policies own the other edges.
  useRefetchWhenFocused(query, 60 * 60_000, enabled, focused, {
    foregroundEdge: false,
    reconnectEdge: false,
  });
  return query;
}

/**
 * The one provider-icons query. Logos are decoration: failures yield an
 * empty map and `VendorLogo` falls through to initials.
 */
function useProviderIconsQuery(enabled: boolean) {
  const focused = useTabFocused();
  const query = useQuery<FrontendProvider[] | null, ApiError, ProviderIconMap>({
    queryKey: queryKeys.providerIcons(),
    enabled,
    queryFn: ({ signal }) => fetchProviderIcons(signal),
    select: (providers) => buildProviderIconMap(providers ?? []),
    staleTime: 24 * 60 * 60_000,
    gcTime: 7 * 24 * 60 * 60_000,
    // Focus-gated like `useModels`.
    refetchOnWindowFocus: focused,
    refetchOnReconnect: focused,
  });
  useRefetchWhenFocused(query, 24 * 60 * 60_000, enabled, focused, {
    foregroundEdge: false,
    reconnectEdge: false,
  });
  return query;
}

const EMPTY_ICONS: ProviderIconMap = {};

/** Single observer carrying map, success stamp and error (for
 * Retry-After gating on pull-to-refresh). */
export function useProviderIconsWithMeta(enabled = true) {
  const query = useProviderIconsQuery(enabled);
  return {
    icons: query.data ?? EMPTY_ICONS,
    dataUpdatedAt: query.dataUpdatedAt,
    error: query.error,
  };
}

/**
 * One model, seeded from the catalog so a detail opened from the list
 * paints immediately; only endpoints need fetching.
 */
export function useModel(modelId: string | null) {
  const client = useQueryClient();
  const focused = useTabFocused();
  // Disabled catalog observer: seeds reactively if the catalog lands
  // after this detail mounted.
  const catalogQuery = useQuery<Model[], ApiError>({
    queryKey: queryKeys.models(),
    enabled: false,
  });
  const listed = useMemo(() => {
    if (!modelId) return null;
    const model = catalogQuery.data?.find((entry) => entry.id === modelId);
    return model ? { model, updatedAt: catalogQuery.dataUpdatedAt ?? 0 } : null;
  }, [catalogQuery.data, catalogQuery.dataUpdatedAt, modelId]);
  const query = useQuery<Model, ApiError>({
    queryKey: queryKeys.model(modelId ?? ''),
    enabled: Boolean(modelId),
    queryFn: ({ signal }) => fetchModel(modelId as string, signal),
    staleTime: 60 * 60_000,
    // gcTime must outlive staleTime or retained records vanish mid-window.
    gcTime: 60 * 60_000,
    // Focus-gated like `useModels`.
    refetchOnWindowFocus: focused,
    refetchOnReconnect: focused,
    initialData: listed?.model,
    initialDataUpdatedAt: listed?.updatedAt,
    // Instant paint before the seed-arrival effect writes the cache entry.
    placeholderData: listed?.model,
  });
  useRefetchWhenFocused(query, 60 * 60_000, Boolean(modelId), focused, {
    foregroundEdge: false,
    reconnectEdge: false,
  });
  // Seed whenever the catalog record is newer (`initialData` applies
  // only at first creation). After the write timestamps are equal and
  // the guard stops the loop.
  useEffect(() => {
    if (!modelId || !listed) return;
    const state = client.getQueryState(queryKeys.model(modelId));
    if (!state) return;
    const seedIsStale = Date.now() - listed.updatedAt > 60 * 60_000;
    if (listed.updatedAt <= state.dataUpdatedAt) {
      // Seed already applied, or detail is newer. A stale seed at rest
      // (fetch idle) must re-ask exactly once, or it strands the observer.
      if (seedIsStale && listed.updatedAt === state.dataUpdatedAt && state.fetchStatus === 'idle') {
        void client.invalidateQueries({ queryKey: queryKeys.model(modelId), exact: true });
      }
      return;
    }
    // Cancel any in-flight detail fetch first (exact key): it holds a
    // pre-refresh snapshot that would stamp a later `dataUpdatedAt`
    // with older data and block re-seeding.
    void client.cancelQueries({ queryKey: queryKeys.model(modelId), exact: true });
    client.setQueryData(queryKeys.model(modelId), listed.model, {
      updatedAt: listed.updatedAt,
    });
    // A stale seed must not strand the detail on the catalog timestamp:
    // invalidating re-asks for the record the cancel discarded.
    if (seedIsStale) {
      void client.invalidateQueries({ queryKey: queryKeys.model(modelId), exact: true });
    }
  }, [client, listed, modelId]);
  return query;
}

export function useModelEndpoints(modelId: string | null) {
  const focused = useTabFocused();
  const endpointsEnabled = Boolean(modelId);
  const query = useQuery<ModelEndpoint[], ApiError>({
    queryKey: queryKeys.modelEndpoints(modelId ?? ''),
    enabled: endpointsEnabled,
    queryFn: ({ signal }) => fetchModelEndpoints(modelId as string, signal),
    staleTime: 60 * 60_000,
    // gcTime must outlive staleTime (see `useModel`): 5m beside a 60m
    // staleTime deleted retained data the freshness promise covers.
    gcTime: 60 * 60_000,
    // Small payload, churning list: foreground refetch on, focus-gated.
    refetchOnWindowFocus: focused,
    refetchOnReconnect: focused,
  });
  useRefetchWhenFocused(query, 60 * 60_000, endpointsEnabled, focused, {
    foregroundEdge: false,
    reconnectEdge: false,
  });
  return query;
}

/* ---------------------------------------------------------- generations -- */

export function useGeneration(id: string | null) {
  const epoch = useCredentialEpoch();
  const genEnabled = Boolean(id);
  const query = useQuery<Generation, ApiError>({
    queryKey: queryKeys.generation(id ?? '', epoch),
    enabled: genEnabled,
    queryFn: ({ signal }) => fetchGeneration(id as string, signal),
    staleTime: 10 * 60_000,
    // No gcTime override: the client's 30-minute default outlives the
    // 10-minute staleTime. A 5-minute gc deleted the retained record
    // halfway through the freshness window (offline revisit → skeleton).
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    // No `retry` override: the client loop is the single retry owner.
  });
  useRefetchOnTabReturn(query, 10 * 60_000, genEnabled);
  return query;
}

export function useGenerationContent(id: string | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  // Trim/re-validate internally; only the valid id reaches key + fetch.
  const validId = validGenerationId(id);
  const contentEnabled = validId !== null;
  const thisKey = queryKeys.generationContent(validId ?? '', epoch);
  const query = useQuery<GenerationContent, ApiError>({
    queryKey: thisKey,
    enabled: contentEnabled,
    queryFn: async ({ signal }) => {
      const content = await fetchGenerationContent(validId as string, signal);
      // Bound retained multi-MB payloads by count, not lifetime: keep
      // this entry plus the newest sibling (A→B→A paints instantly),
      // evict the rest. This key's fresh data isn't cached yet, so it's
      // exempted explicitly.
      const thisKeyJson = JSON.stringify(thisKey);
      const siblings = client
        .getQueryCache()
        .getAll()
        .filter((cached) => {
          const key = cached.queryKey;
          return (
            key.length === 4 &&
            key[0] === 'generation' &&
            key[2] === 'content' &&
            key[3] === epoch &&
            JSON.stringify(key) !== thisKeyJson
          );
        })
        .sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt);
      // Never evict a fetching/observed sibling (orphans its observer);
      // protected siblings don't consume the survivor slot.
      const evictable = siblings.filter(
        (cached) => cached.state.fetchStatus === 'idle' && cached.getObserversCount() === 0
      );
      for (const cached of evictable.slice(1)) {
        client.removeQueries({ queryKey: cached.queryKey });
      }
      return content;
    },
    staleTime: 10 * 60_000,
    // No retry override (see useGeneration).
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  useRefetchOnTabReturn(query, 10 * 60_000, contentEnabled);
  return query;
}

/* ----------------------------------------------------------------- keys -- */

export function useApiKeys(tier: CredentialTier | null, enabled = true) {
  const epoch = useCredentialEpoch();
  const focused = useTabFocused();
  const appActive = useIsAppActive();
  const windowFocused = useWindowFocused();
  const isOnline = useIsOnline();
  const keysEnabled = enabled && tier === 'management';
  const query = useQuery<ApiKeyRecord[], ApiError>({
    queryKey: queryKeys.apiKeys(tier, epoch),
    enabled: keysEnabled,
    // includeDisabled: a disabled key drops out of the default listing, and a
    // key the user disabled silently vanishing is how they lose track of it.
    queryFn: ({ signal }) => fetchApiKeys({ includeDisabled: true }, signal),
    staleTime: 30_000,
    // 5-min focused cadence: a keys screen left open must re-read so
    // keys changed elsewhere become visible.
    refetchInterval: gatedPollInterval(focused && appActive, REFETCH_INTERVALS.keyList),
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  useRefetchWhenFocusedCore(
    query,
    30_000,
    keysEnabled,
    { focused, appActive, windowFocused, isOnline },
    { refetchDelayMs: KEYS_RETURN_STAGGER_MS.list }
  );
  return query;
}

/** Hashes are `[A-Za-z0-9_-]{1,128}`; checked in `enabled` and again in `queryFn` (see `useApiKey`). */
const API_KEY_HASH_RE = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * `GET /keys/{hash}` by hash: the offset-only list can miss beyond-page
 * keys, so the detail screen falls back to this per-hash read.
 */
export function useApiKey(hash: string | null, tier: CredentialTier | null, enabled = true) {
  const epoch = useCredentialEpoch();
  const focused = useTabFocused();
  const appActive = useIsAppActive();
  const windowFocused = useWindowFocused();
  const isOnline = useIsOnline();
  // Hash is validated here, not trusted to callers: an invalid/multi-MB
  // hash must not be keyed, fetched, or stringified every render.
  const cacheHash = hash && API_KEY_HASH_RE.test(hash) ? hash : '';
  const apiKeyEnabled =
    enabled && tier === 'management' && Boolean(hash) && API_KEY_HASH_RE.test(hash ?? '');
  const query = useQuery<ApiKeyRecord, ApiError>({
    queryKey: queryKeys.apiKey(cacheHash, tier, epoch),
    enabled: apiKeyEnabled,
    // Re-check in `queryFn`: `enabled` doesn't stop an explicit refetch.
    queryFn: ({ signal }) => {
      if (!hash || !API_KEY_HASH_RE.test(hash)) {
        return Promise.reject(
          new ApiError({ kind: 'unknown', message: 'Invalid key identifier.' })
        );
      }
      return fetchApiKey(hash, signal);
    },
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    // Own 5-min cadence (the list's): beyond-page details switch the
    // list observer off, so without it this screen would freeze.
    refetchInterval: gatedPollInterval(focused && appActive, REFETCH_INTERVALS.keyList),
  });
  useRefetchWhenFocusedCore(
    query,
    30_000,
    apiKeyEnabled,
    { focused, appActive, windowFocused, isOnline },
    { refetchDelayMs: KEYS_RETURN_STAGGER_MS.detail }
  );
  return query;
}

/**
 * Create key. `gcTime: 0` is security-relevant: the raw key lives in
 * `mutation.data` until the record leaves the mutation cache, so it
 * must not outlive the sheet that displays it.
 */
export function useCreateApiKey(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  return useMutation({
    // Deliberately not under `withCredentialGuard`: single-attempt
    // non-idempotent POST — aborting on a verdict flip would destroy
    // the committed response and strand the once-only secret. Cache
    // writes below stay epoch/wipe-guarded. (Same for BYOK/guardrail
    // creates.)
    mutationFn: (input: KeyCreateInput) => createApiKey(input),
    gcTime: 0,
    onMutate: () => ({ wipeGeneration: currentWipeGeneration(), epoch }),
    onSuccess: (_created, _variables, context) => {
      // Secret delivery is the caller's per-call `onSuccess`; only the
      // cache invalidation here is guarded.
      if (!hasCurrentContext(context)) return;
      void client.invalidateQueries({ queryKey: queryKeys.apiKeys(tier, context.epoch) });
    },
    onError: (error, _variables, context) => {
      // Ambiguous failure may have committed: surface it in the list.
      if (!hasCurrentContext(context)) return;
      if (isAmbiguousCreateFailure(error)) {
        void client.invalidateQueries({ queryKey: queryKeys.apiKeys(tier, context.epoch) });
      }
    },
  });
}

/**
 * Edit key, optimistically: form fields patch the cached row at tap
 * time; server-computed fields arrive with the response. Failure
 * restores the prior records.
 */
export function useUpdateApiKey(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  return useMutation({
    mutationFn: ({ hash, input }: { hash: string; input: KeyUpdateInput }) =>
      withCredentialGuard((signal) => updateApiKey(hash, input, signal)),
    onMutate: async ({ hash, input }) => {
      // Capture generation, epoch and keys before the first await.
      const wipeGeneration = currentWipeGeneration();
      const capturedEpoch = epoch;
      const listKey = queryKeys.apiKeys(tier, capturedEpoch);
      const oneKey = queryKeys.apiKey(hash, tier, capturedEpoch);
      // Cancel first so a mid-edit refetch can't overwrite the patch.
      await Promise.all([
        client.cancelQueries({ queryKey: listKey }),
        client.cancelQueries({ queryKey: oneKey }),
      ]);
      const previousList = client.getQueryData<ApiKeyRecord[]>(listKey);
      const previousOne = client.getQueryData<ApiKeyRecord>(oneKey);
      const patch = (record: ApiKeyRecord): ApiKeyRecord =>
        record.hash === hash ? { ...record, ...input } : record;
      if (previousList) client.setQueryData<ApiKeyRecord[]>(listKey, previousList.map(patch));
      // Per-hash record patched unconditionally: it may itself be
      // hash-less, so `record.hash === hash` can never match it.
      if (previousOne) client.setQueryData<ApiKeyRecord>(oneKey, { ...previousOne, ...input });
      const hashMatchedInList = previousList?.some((record) => record.hash === hash) ?? false;
      return {
        previousList,
        previousOne,
        listKey,
        oneKey,
        hashMatchedInList,
        wipeGeneration,
        epoch: capturedEpoch,
      };
    },
    onError: (_error, _variables, context) => {
      if (!hasCurrentContext(context)) return;
      if (context.previousList) client.setQueryData(context.listKey, context.previousList);
      if (context.previousOne) client.setQueryData(context.oneKey, context.previousOne);
    },
    onSuccess: (updated, { hash }, context) => {
      if (!hasCurrentContext(context)) return;
      // Cancel again synchronously: a refetch started after `onMutate`
      // holds pre-edit data and must not land after this write.
      void client.cancelQueries({ queryKey: context.listKey });
      void client.cancelQueries({ queryKey: context.oneKey });
      // Server record, under the keys captured at invocation.
      client.setQueryData<ApiKeyRecord>(context.oneKey, updated);
      client.setQueryData<ApiKeyRecord[]>(context.listKey, (list) =>
        list?.map((record) => (record.hash === hash ? updated : record))
      );
    },
    onSettled: (data, _error, _variables, context) => {
      if (!hasCurrentContext(context)) return;
      // Success wrote the record: stale without refetch, except the
      // list when no row matched by hash (hash-less record) — that
      // settles with a normal refetch. Per-hash keeps 'none'.
      const refetchType = data ? ('none' as const) : undefined;
      const listRefetchType = data && context.hashMatchedInList ? refetchType : undefined;
      void client.invalidateQueries({ queryKey: context.listKey, refetchType: listRefetchType });
      void client.invalidateQueries({ queryKey: context.oneKey, refetchType });
    },
  });
}

export function useDeleteApiKey(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  // Cancel both keys, drop the row locally, mark stale. Cancelling
  // stops an in-flight fetch resurrecting the row; 'none' avoids a
  // guaranteed-404 detail refetch (and a list refetch under a
  // just-deleted connected credential).
  const invalidate = async (hash: string, atEpoch: number, wipeGeneration: number) => {
    const listKey = queryKeys.apiKeys(tier, atEpoch);
    const oneKey = queryKeys.apiKey(hash, tier, atEpoch);
    await Promise.all([
      client.cancelQueries({ queryKey: listKey }),
      client.cancelQueries({ queryKey: oneKey }),
    ]);
    if (!isWipeGenerationCurrent(wipeGeneration) || !isEpochCurrent(atEpoch)) return;
    // Hash-less rows never match the filter: fall back to a normal
    // refetch to remove them server-side.
    const matchedInList =
      client.getQueryData<ApiKeyRecord[]>(listKey)?.some((record) => record.hash === hash) ?? false;
    if (matchedInList) {
      client.setQueryData<ApiKeyRecord[]>(listKey, (list) =>
        list?.filter((record) => record.hash !== hash)
      );
    }
    client.removeQueries({ queryKey: oneKey });
    void client.invalidateQueries({
      queryKey: listKey,
      refetchType: matchedInList ? 'none' : undefined,
    });
    void client.invalidateQueries({ queryKey: oneKey, refetchType: 'none' });
  };
  return useMutation({
    mutationFn: (hash: string) =>
      withCredentialGuard((signal) => {
        // Tri-state class for the delete remedy: list row first, then
        // the per-hash detail cache; `null` yields the both-pages remedy.
        const row =
          client
            .getQueryData<ApiKeyRecord[]>(queryKeys.apiKeys(tier, epoch))
            ?.find((record) => record.hash === hash) ??
          client.getQueryData<ApiKeyRecord>(queryKeys.apiKey(hash, tier, epoch));
        return deleteApiKey(hash, signal, { isManagementKey: row?.is_management_key ?? null });
      }),
    onMutate: () => ({ wipeGeneration: currentWipeGeneration(), epoch }),
    onSuccess: (_data, hash, context) => {
      if (!hasCurrentContext(context)) return;
      void invalidate(hash, context.epoch, context.wipeGeneration);
    },
    // 404 delete has converged; treat as success (see deleteIsConverged).
    onError: (error, hash, context) => {
      if (!hasCurrentContext(context)) return;
      if (deleteIsConverged(error)) {
        void invalidate(hash, context.epoch, context.wipeGeneration);
      }
    },
  });
}

/* ------------------------------------------------- list totals (additive) -- */

/** List plus server total. `null` total means unknown — never present
 * `data.length` as a total then. */
export type ListWithTotal<T> = T[] & { totalCount: number | null };

/**
 * Attach the server total without mutating the source array. Keyed on
 * rows identity so a total-only refetch keeps the previous array (and
 * screens anchored to it) instead of resetting to page 1.
 */
const withTotalCache = new WeakMap<object, ListWithTotal<unknown>>();

export function withTotal<T>(rows: readonly T[], totalCount: number | null): ListWithTotal<T> {
  const cached = withTotalCache.get(rows) as ListWithTotal<T> | undefined;
  if (cached) {
    if (cached.totalCount !== totalCount) cached.totalCount = totalCount;
    return cached;
  }
  const created = Object.assign([...rows], { totalCount });
  withTotalCache.set(rows, created as ListWithTotal<unknown>);
  return created;
}

/**
 * Normalise a list result to `{data, totalCount}`. A bare array's total
 * is unknown (`null`), never its length.
 */
export function normalizeListResponse<T>(raw: unknown): { data: T[]; totalCount: number | null } {
  if (Array.isArray(raw)) {
    return { data: raw as T[], totalCount: null };
  }
  if (typeof raw === 'object' && raw !== null) {
    const record = raw as Record<string, unknown>;
    const data = Array.isArray(record.data) ? (record.data as T[]) : [];
    const total = record.totalCount ?? record.total_count;
    return {
      data,
      totalCount: typeof total === 'number' && Number.isFinite(total) ? total : null,
    };
  }
  return { data: [], totalCount: null };
}

/* ----------------------------------------------------------------- byok -- */

export function useByokCredentials(tier: CredentialTier | null, enabled = true) {
  // Epoch required: tier alone collides across accounts.
  const epoch = useCredentialEpoch();
  const byokEnabled = enabled && tier === 'management';
  const query = useQuery<{ data: ByokCredential[]; totalCount: number | null }, ApiError>({
    queryKey: ['byok', tier ?? 'none', epoch],
    enabled: byokEnabled,
    queryFn: async ({ signal }) =>
      normalizeListResponse<ByokCredential>(await fetchByokCredentials({}, signal)),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  useRefetchOnTabReturn(query, 60_000, byokEnabled);
  return { ...query, totalCount: query.data?.totalCount ?? null };
}

export function useCreateByokCredential(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  return useMutation({
    // Not under `withCredentialGuard` (see `useCreateApiKey`).
    // `gcTime: 0`: variables carry the raw upstream key.
    mutationFn: (input: CreateByokInput) => createByokCredential(input),
    gcTime: 0,
    onMutate: () => ({ wipeGeneration: currentWipeGeneration(), epoch }),
    onSuccess: (_data, _variables, context) => {
      if (!hasCurrentContext(context)) return;
      void client.invalidateQueries({ queryKey: ['byok', tier ?? 'none', context.epoch] });
    },
    onError: (error, _variables, context) => {
      // Ambiguous failure may have committed: surface it (see useCreateApiKey).
      if (!hasCurrentContext(context)) return;
      if (isAmbiguousCreateFailure(error)) {
        void client.invalidateQueries({
          queryKey: ['byok', tier ?? 'none', context.epoch],
        });
      }
    },
  });
}

/** Edit BYOK credential, optimistically (same shape as `useUpdateApiKey`). */
export function useUpdateByokCredential(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  type ByokList = { data: ByokCredential[]; totalCount: number | null };
  return useMutation({
    mutationFn: ({ id, input }: { id: string; input: ByokUpdateInput }) =>
      withCredentialGuard((signal) => updateByokCredential(id, input, signal)),
    // gcTime: 0: input can carry a key; see useCreateByokCredential.
    gcTime: 0,
    onMutate: async ({ id, input }) => {
      const wipeGeneration = currentWipeGeneration();
      // Epoch/key captured at invocation (see useUpdateApiKey).
      const capturedEpoch = epoch;
      const listKey = ['byok', tier ?? 'none', capturedEpoch] as const;
      await client.cancelQueries({ queryKey: listKey });
      const previous = client.getQueryData<ByokList>(listKey);
      if (previous) {
        // `key` is write-only on the wire and never on a read record, so it is
        // not copied onto the row.
        const { key: _key, ...visible } = input;
        client.setQueryData<ByokList>(listKey, {
          ...previous,
          data: previous.data.map((row) => (row.id === id ? { ...row, ...visible } : row)),
        });
      }
      return { previous, listKey, wipeGeneration, epoch: capturedEpoch };
    },
    onError: (_error, variables, context) => {
      if (!hasCurrentContext(context)) return;
      // Surgical row restore: only this row's `disabled` rolls back, so
      // a row deleted mid-toggle is never resurrected.
      const previousRow = context.previous?.data.find((r) => r.id === variables.id);
      if (!previousRow) return;
      client.setQueryData<ByokList>(context.listKey, (list) =>
        list
          ? {
              ...list,
              data: list.data.map((row) =>
                row.id === variables.id ? { ...row, disabled: previousRow.disabled } : row
              ),
            }
          : list
      );
    },
    onSuccess: (updated, { id }, context) => {
      if (!hasCurrentContext(context)) return;
      client.setQueryData<ByokList>(context.listKey, (list) =>
        list ? { ...list, data: list.data.map((row) => (row.id === id ? updated : row)) } : list
      );
    },
    onSettled: (data, _error, _variables, context) => {
      if (!hasCurrentContext(context)) return;
      // Success wrote the server record: stale without refetch.
      const refetchType = data ? ('none' as const) : undefined;
      void client.invalidateQueries({ queryKey: context.listKey, refetchType });
    },
  });
}

export function useDeleteByokCredential(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  const invalidate = (atEpoch: number) => {
    void client.invalidateQueries({ queryKey: ['byok', tier ?? 'none', atEpoch] });
  };
  return useMutation({
    mutationFn: (id: string) => withCredentialGuard((signal) => deleteByokCredential(id, signal)),
    onMutate: () => ({ wipeGeneration: currentWipeGeneration(), epoch }),
    onSuccess: (_data, _variables, context) => {
      if (!hasCurrentContext(context)) return;
      invalidate(context.epoch);
    },
    onError: (error, _variables, context) => {
      if (!hasCurrentContext(context)) return;
      if (deleteIsConverged(error)) invalidate(context.epoch);
    },
  });
}

/* --------------------------------------------------------- organization -- */

/**
 * Organization roster. Contains other people's emails; the server
 * total rides beside `data` (`null` = unknown, assert no total).
 */
export function useOrganizationMembers(tier: CredentialTier | null, enabled = true) {
  const epoch = useCredentialEpoch();
  const membersEnabled = enabled && tier === 'management';
  const query = useQuery<{ data: OrganizationMember[]; totalCount: number | null }, ApiError>({
    // Epoch-scoped: two orgs' management keys collide on tier alone.
    queryKey: queryKeys.organizationMembers(tier, epoch),
    enabled: membersEnabled,
    queryFn: async ({ signal }) =>
      normalizeListResponse<OrganizationMember>(await fetchOrganizationMembers({}, signal)),
    staleTime: ORGANIZATION_MEMBERS_STALE_TIME,
    // The roster is other people's email addresses: keep it in memory only
    // briefly once unmounted, instead of the 30-minute default retention.
    gcTime: ORGANIZATION_MEMBERS_STALE_TIME,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  useRefetchOnTabReturn(query, ORGANIZATION_MEMBERS_STALE_TIME, membersEnabled);
  const data = useMemo(
    () => (query.data ? withTotal(query.data.data, query.data.totalCount) : undefined),
    [query.data]
  );
  return { ...query, data, totalCount: query.data?.totalCount ?? null };
}

/**
 * Every key on the account (picker-scoped fetch-all; see
 * `fetchAllApiKeys`). Distinct key from the one-page list hook so the Keys
 * tab's truncation disclosure/perf behaviour is unchanged.
 */
export function useAllApiKeys(tier: CredentialTier | null, enabled = true) {
  const epoch = useCredentialEpoch();
  const allKeysEnabled = enabled && tier === 'management';
  const query = useQuery<ApiKeyRecord[], ApiError>({
    queryKey: ['keys', 'list-all', tier ?? 'none', epoch],
    enabled: allKeysEnabled,
    queryFn: ({ signal }) => fetchAllApiKeys(signal),
    staleTime: ALL_API_KEYS_STALE_TIME,
    // Short retention: picker-only roster shouldn't linger 30 min.
    gcTime: ALL_API_KEYS_STALE_TIME,
    // Focus-gated via the tab-return hook below (stale + Retry-After).
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  useRefetchOnTabReturn(query, ALL_API_KEYS_STALE_TIME, allKeysEnabled, {
    refetchDelayMs: GUARDRAIL_RETURN_STAGGER_MS.allKeys,
  });
  return query;
}

/** Every organization member (picker-scoped fetch-all; see `fetchAllOrganizationMembers`). */
export function useAllOrganizationMembers(tier: CredentialTier | null, enabled = true) {
  const epoch = useCredentialEpoch();
  const allMembersEnabled = enabled && tier === 'management';
  const query = useQuery<{ data: OrganizationMember[]; totalCount: number | null }, ApiError>({
    queryKey: ['organization', 'members-all', tier ?? 'none', epoch],
    enabled: allMembersEnabled,
    queryFn: async ({ signal }) =>
      normalizeListResponse<OrganizationMember>(await fetchAllOrganizationMembers(signal)),
    staleTime: ALL_ORGANIZATION_MEMBERS_STALE_TIME,
    // Short retention: picker roster of emails shouldn't linger 30 min.
    gcTime: ALL_ORGANIZATION_MEMBERS_STALE_TIME,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  useRefetchOnTabReturn(query, ALL_ORGANIZATION_MEMBERS_STALE_TIME, allMembersEnabled, {
    refetchDelayMs: GUARDRAIL_RETURN_STAGGER_MS.allMembers,
  });
  return query;
}

/* ----------------------------------------------------------- workspaces -- */

export function useWorkspaces(tier: CredentialTier | null, enabled = true) {
  // Same reason as useByokCredentials: workspaces belong to an account, and two
  // management keys for two accounts collide on the tier alone.
  const epoch = useCredentialEpoch();
  const workspacesEnabled = enabled && tier === 'management';
  const query = useQuery<{ data: Workspace[]; totalCount: number | null }, ApiError>({
    queryKey: ['workspaces', tier ?? 'none', epoch],
    enabled: workspacesEnabled,
    queryFn: async ({ signal }) => normalizeListResponse<Workspace>(await fetchWorkspaces(signal)),
    staleTime: WORKSPACES_STALE_TIME,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  useRefetchOnTabReturn(query, WORKSPACES_STALE_TIME, workspacesEnabled, {
    refetchDelayMs: GUARDRAIL_RETURN_STAGGER_MS.workspaces,
  });
  const data = useMemo(
    () => (query.data ? withTotal(query.data.data, query.data.totalCount) : undefined),
    [query.data]
  );
  return { ...query, data, totalCount: query.data?.totalCount ?? null };
}

/** Deterministic string hash for stagger buckets. */
export function simpleHash(value: string): number {
  let hash = 0;
  for (let i = 0; i < value.length; i += 1) {
    hash = (hash * 31 + value.charCodeAt(i)) | 0;
  }
  return Math.abs(hash);
}

/**
 * Budgets read with screen-hoisted epoch and foreground signals, so
 * ever-opened cards hold no per-card store subscriptions.
 */
export function useWorkspaceBudgetsWithEpochSignals(
  tier: CredentialTier | null,
  workspaceId: string | null,
  epoch: number,
  signals: ForegroundSignals
) {
  const budgetsEnabled = Boolean(workspaceId) && tier === 'management';
  const query = useQuery<WorkspaceBudget[], ApiError>({
    queryKey: ['workspaces', 'budgets', workspaceId ?? '', epoch],
    enabled: budgetsEnabled,
    queryFn: ({ signal }) => fetchWorkspaceBudgets(workspaceId as string, signal),
    staleTime: WORKSPACE_BUDGETS_STALE_TIME,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  // Stale threshold matches staleTime; rising edge staggered per
  // workspace (`(simpleHash(id) % 8) * 250ms`) to avoid a burst.
  useRefetchWithForegroundSignals(query, WORKSPACE_BUDGETS_STALE_TIME, budgetsEnabled, signals, {
    refetchDelayMs: (simpleHash(workspaceId ?? '') % 8) * 250,
  });
  return query;
}

/** Public budgets hook: subscribes signals itself and delegates. */
export function useWorkspaceBudgetsWithEpoch(
  tier: CredentialTier | null,
  workspaceId: string | null,
  epoch: number
) {
  const signals = useForegroundSignals();
  return useWorkspaceBudgetsWithEpochSignals(tier, workspaceId, epoch, signals);
}

/**
 * Abort signal for a credentialed write, bound to the epoch, wipe
 * generation, write-revocation counter and `connected` status at start.
 * Aborts the client's retry loop (which reuses the pinned secret) the
 * moment any of them flip — including synchronously on disconnect-entry
 * revocation, before the store's final write.
 */
export function credentialWriteGuard(): { signal: AbortSignal; dispose: () => void } {
  const capturedEpoch = useCredentialStore.getState().epoch;
  const capturedWipe = currentWipeGeneration();
  const capturedRevocation = currentCredentialWriteRevocation();
  const controller = new AbortController();
  const check = () => {
    if (controller.signal.aborted) return;
    if (
      !isEpochCurrent(capturedEpoch) ||
      !isWipeGenerationCurrent(capturedWipe) ||
      !isCredentialWriteRevocationCurrent(capturedRevocation) ||
      useCredentialStore.getState().status !== 'connected'
    ) {
      controller.abort();
    }
  };
  check();
  const unsubscribeEpoch = useCredentialStore.subscribe(check);
  const unsubscribeWipe = subscribeWipeGeneration(check);
  const unsubscribeRevocation = subscribeCredentialWriteRevocation(check);
  let disposed = false;
  return {
    signal: controller.signal,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      unsubscribeEpoch();
      unsubscribeWipe();
      unsubscribeRevocation();
    },
  };
}

/**
 * Run a write under `credentialWriteGuard`, disposing on settle. All
 * retried mutations go through here; create POSTs are exempt (see
 * `useCreateApiKey`).
 */
export async function withCredentialGuard<T>(
  write: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const guard = credentialWriteGuard();
  try {
    return await write(guard.signal);
  } finally {
    guard.dispose();
  }
}

export function useUpsertWorkspaceBudget(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  return useMutation({
    mutationFn: async (input: {
      workspaceId: string;
      interval: 'daily' | 'weekly' | 'monthly';
      limitUsd: number;
    }) =>
      withCredentialGuard((signal) =>
        upsertWorkspaceBudget(input.workspaceId, input.interval, input.limitUsd, signal)
      ),
    onMutate: () => ({ wipeGeneration: currentWipeGeneration(), epoch }),
    onSuccess: (_data, input, context) => {
      if (!hasCurrentContext(context)) return;
      // Budgets only: workspace rows have no budget fields, so a list
      // refetch could change nothing on screen.
      void client.invalidateQueries({
        queryKey: ['workspaces', 'budgets', input.workspaceId, context.epoch],
      });
    },
    // Failed write may have committed: re-read server truth.
    onError: (_error, input, context) => {
      if (!hasCurrentContext(context)) return;
      void client.invalidateQueries({
        queryKey: ['workspaces', 'budgets', input.workspaceId, context.epoch],
      });
    },
  });
}

/** Clear one workspace cap (DELETE route; PUT requires limit > 0). */
export function useDeleteWorkspaceBudget(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  const invalidate = (workspaceId: string, atEpoch: number) => {
    void client.invalidateQueries({
      queryKey: ['workspaces', 'budgets', workspaceId, atEpoch],
    });
  };
  return useMutation({
    mutationFn: async (input: { workspaceId: string; interval: BudgetInterval }) => {
      const guard = credentialWriteGuard();
      try {
        await deleteWorkspaceBudget(input.workspaceId, input.interval, guard.signal);
      } catch (error) {
        // Converged 404 (first attempt committed, response lost):
        // success. Only `not_found` converges; a failed `deleted: true`
        // assertion is `bad_request` and still throws.
        if (!deleteIsConverged(error)) throw error;
      } finally {
        guard.dispose();
      }
    },
    onMutate: () => ({ wipeGeneration: currentWipeGeneration(), epoch }),
    onSuccess: (_data, input, context) => {
      if (!hasCurrentContext(context)) return;
      invalidate(input.workspaceId, context.epoch);
    },
    // Failed delete may have committed: re-read server truth.
    onError: (_error, input, context) => {
      if (!hasCurrentContext(context)) return;
      invalidate(input.workspaceId, context.epoch);
    },
  });
}

/* ----------------------------------------------------------- guardrails -- */

/** Guardrails list. Management only; epoch-scoped like all account reads. */
export function useGuardrails(tier: CredentialTier | null, enabled = true) {
  const epoch = useCredentialEpoch();
  const guardrailsEnabled = enabled && tier === 'management';
  const query = useQuery<{ data: Guardrail[]; totalCount: number | null }, ApiError>({
    queryKey: queryKeys.guardrails(tier, epoch),
    enabled: guardrailsEnabled,
    queryFn: ({ signal }) => fetchGuardrails({}, signal),
    staleTime: 60_000,
    // Focus-gated (see `useOrganizationMembers`): this stack screen stays
    // mounted under screens it pushes; the tab-return hook covers return.
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  useRefetchOnTabReturn(query, 60_000, guardrailsEnabled, {
    refetchDelayMs: GUARDRAIL_RETURN_STAGGER_MS.guardrails,
  });
  return query;
}

/** Assignment counts for one guardrail, from the bulk assignment lists. */
export interface GuardrailAssignmentCount {
  keyCount: number;
  memberCount: number;
}

/** Every guardrail's assignment counts, plus the account-wide row totals. */
export interface GuardrailAssignmentCounts {
  byGuardrailId: Record<string, GuardrailAssignmentCount>;
  keyCount: number;
  memberCount: number;
}

/** Group assignment rows by guardrail; id-less rows count in totals only. */
export function countGuardrailAssignments(
  keyRows: readonly KeyAssignment[],
  memberRows: readonly MemberAssignment[]
): GuardrailAssignmentCounts {
  // Null-prototype map: untrusted ids like '__proto__' must stay own props.
  const byGuardrailId: Record<string, GuardrailAssignmentCount> = Object.create(null);
  const bump = (id: string | null | undefined, field: 'keyCount' | 'memberCount') => {
    if (!id) return;
    const entry = (byGuardrailId[id] ??= { keyCount: 0, memberCount: 0 });
    entry[field] += 1;
  };
  for (const row of keyRows) bump(row.guardrail_id, 'keyCount');
  for (const row of memberRows) bump(row.guardrail_id, 'memberCount');
  return { byGuardrailId, keyCount: keyRows.length, memberCount: memberRows.length };
}

/**
 * Per-guardrail key/member counts from two bulk walks, fetched once
 * instead of per-card assignment queries.
 */
export function useGuardrailAssignmentCounts(tier: CredentialTier | null, enabled = true) {
  const epoch = useCredentialEpoch();
  const countsEnabled = enabled && tier === 'management';
  const query = useQuery<GuardrailAssignmentCounts, ApiError>({
    queryKey: queryKeys.guardrailAssignmentCounts(tier, epoch),
    enabled: countsEnabled,
    queryFn: async ({ signal }) => {
      // Independent walks: one failure shouldn't discard the other.
      // Retry only the failed walk once; cancelled rethrows at once.
      // Partial counts are never returned.
      const [keysResult, membersResult] = await Promise.allSettled([
        fetchAllKeyAssignments({}, signal),
        fetchAllMemberAssignments({}, signal),
      ]);
      if (keysResult.status === 'fulfilled' && membersResult.status === 'fulfilled') {
        return countGuardrailAssignments(keysResult.value.data, membersResult.value.data);
      }
      const isCancelled = (error: unknown) => isApiError(error) && error.kind === 'cancelled';
      for (const result of [keysResult, membersResult]) {
        if (result.status === 'rejected' && isCancelled(result.reason)) {
          throw result.reason;
        }
      }
      if (keysResult.status === 'rejected' && membersResult.status === 'rejected') {
        throw keysResult.reason;
      }
      if (keysResult.status === 'rejected' && membersResult.status === 'fulfilled') {
        if (!isApiError(keysResult.reason)) throw keysResult.reason;
        const keys = await fetchAllKeyAssignments({}, signal);
        return countGuardrailAssignments(keys.data, membersResult.value.data);
      }
      // membersResult is the rejected one here (both-fulfilled and
      // both-rejected returned above).
      if (membersResult.status === 'rejected' && keysResult.status === 'fulfilled') {
        if (!isApiError(membersResult.reason)) throw membersResult.reason;
        const members = await fetchAllMemberAssignments({}, signal);
        return countGuardrailAssignments(keysResult.value.data, members.data);
      }
      // Unreachable: one of the two settled results is fulfilled above.
      throw new ApiError({ kind: 'unknown', message: 'Could not load assignment counts.' });
    },
    staleTime: GUARDRAIL_COUNTS_STALE_TIME,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  useRefetchOnTabReturn(query, GUARDRAIL_COUNTS_STALE_TIME, countsEnabled, {
    refetchDelayMs: GUARDRAIL_RETURN_STAGGER_MS.counts,
  });
  return query;
}

/**
 * Member-assignments key, epoch-terminated like every credential key
 * (the auth probe reads the epoch from the key's tail). Invalidations
 * name it explicitly rather than prefix-matching.
 */
export function guardrailMemberAssignmentsKey(
  tier: CredentialTier | null,
  guardrailId: string,
  epoch: number
) {
  return ['guardrails', guardrailId, 'assignments', tier ?? 'none', 'members', epoch] as const;
}

/**
 * Keys and members a guardrail governs (all pages). A guardrail with
 * no assignments differs from one governing everything — both reads
 * are required. `enabled: false` for collapsed cards.
 */
export function useGuardrailAssignments(
  tier: CredentialTier | null,
  guardrailId: string | null,
  enabled = true
) {
  const epoch = useCredentialEpoch();
  const id = guardrailId ?? '';
  const active = enabled && tier === 'management' && Boolean(guardrailId);
  const keys = useQuery<{ data: KeyAssignment[]; totalCount: number | null }, ApiError>({
    queryKey: queryKeys.guardrailAssignments(tier, id, epoch),
    enabled: active,
    // All pages, not one: the picker subtracts these rows from the roster,
    // so a first page alone would re-offer page-2 assignees as candidates.
    queryFn: ({ signal }) => fetchAllGuardrailKeyAssignments(guardrailId as string, {}, signal),
    staleTime: GUARDRAIL_ASSIGNMENTS_STALE_TIME,
    // Walked rows retained 5 min like sibling payloads.
    gcTime: GUARDRAIL_ASSIGNMENTS_STALE_TIME,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const members = useQuery<{ data: MemberAssignment[]; totalCount: number | null }, ApiError>({
    queryKey: guardrailMemberAssignmentsKey(tier, id, epoch),
    enabled: active,
    queryFn: ({ signal }) => fetchAllGuardrailMemberAssignments(guardrailId as string, {}, signal),
    staleTime: GUARDRAIL_ASSIGNMENTS_STALE_TIME,
    gcTime: GUARDRAIL_ASSIGNMENTS_STALE_TIME,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const assignmentBucket = simpleHash(guardrailId ?? '') % 8;
  useRefetchOnTabReturn(keys, GUARDRAIL_ASSIGNMENTS_STALE_TIME, active, {
    refetchDelayMs: assignmentBucket * 250,
  });
  useRefetchOnTabReturn(members, GUARDRAIL_ASSIGNMENTS_STALE_TIME, active, {
    refetchDelayMs: ((assignmentBucket + 1) % 8) * 250,
  });
  return { keys, members };
}

export function useCreateGuardrail(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  return useMutation({
    // Not under `withCredentialGuard` (see `useCreateApiKey`).
    mutationFn: (input: GuardrailCreateInput) => createGuardrail(input),
    onMutate: () => ({ wipeGeneration: currentWipeGeneration(), epoch }),
    onSuccess: (_data, _variables, context) => {
      if (!hasCurrentContext(context)) return;
      // New guardrail governs nothing; missing counts entry reads as zero.
      void client.invalidateQueries({ queryKey: queryKeys.guardrails(tier, context.epoch) });
    },
    onError: (error, _variables, context) => {
      // Ambiguous failure may have committed: surface it in the list.
      if (!hasCurrentContext(context)) return;
      if (isAmbiguousCreateFailure(error)) {
        void client.invalidateQueries({ queryKey: queryKeys.guardrails(tier, context.epoch) });
      }
    },
  });
}

export function useUpdateGuardrail(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  return useMutation({
    mutationFn: ({ id, input }: { id: string; input: GuardrailUpdateInput }) =>
      withCredentialGuard((signal) => updateGuardrail(id, input, signal)),
    // Epoch and list key captured at invocation (see `useUpdateApiKey`), so
    // the response is never written under a swapped account's key.
    onMutate: () => ({
      listKey: queryKeys.guardrails(tier, epoch),
      wipeGeneration: currentWipeGeneration(),
      epoch,
    }),
    onSuccess: (updated, { id }, context) => {
      if (!hasCurrentContext(context)) return;
      // Response is authoritative: write it, mark stale without refetch.
      client.setQueryData<{ data: Guardrail[]; totalCount: number | null }>(
        context.listKey,
        (list) =>
          list ? { ...list, data: list.data.map((row) => (row.id === id ? updated : row)) } : list
      );
      void client.invalidateQueries({ queryKey: context.listKey, refetchType: 'none' });
    },
    // Lost response may have committed: re-read the list.
    onError: (_error, _variables, context) => {
      if (!hasCurrentContext(context)) return;
      void client.invalidateQueries({ queryKey: context.listKey });
    },
  });
}

export function useDeleteGuardrail(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  return useMutation({
    mutationFn: async (id: string) => {
      try {
        await withCredentialGuard((signal) => deleteGuardrail(id, signal));
      } catch (error) {
        // Converged 404 settles as success (see useDeleteWorkspaceBudget).
        if (!deleteIsConverged(error)) throw error;
      }
    },
    onMutate: () => ({ wipeGeneration: currentWipeGeneration(), epoch }),
    onSuccess: (_data, id, context) => {
      if (!hasCurrentContext(context)) return;
      void client.invalidateQueries({ queryKey: queryKeys.guardrails(tier, context.epoch) });
      // Fold deletion into cached counts locally (entry unread again;
      // totals read by no screen) instead of re-walking both collections.
      const countsKey = queryKeys.guardrailAssignmentCounts(tier, context.epoch);
      client.setQueryData<GuardrailAssignmentCounts>(countsKey, (previous) => {
        if (!previous) return previous;
        const removed = previous.byGuardrailId[id];
        const keyCount = removed && typeof removed.keyCount === 'number' ? removed.keyCount : 0;
        const memberCount =
          removed && typeof removed.memberCount === 'number' ? removed.memberCount : 0;
        return {
          byGuardrailId: Object.fromEntries(
            Object.entries(previous.byGuardrailId).filter(([gid]) => gid !== id)
          ) as Record<string, GuardrailAssignmentCount>,
          keyCount: Math.max(0, previous.keyCount - keyCount),
          memberCount: Math.max(0, previous.memberCount - memberCount),
        };
      });
    },
    // Genuine failure may have committed: re-read the list.
    onError: (_error, _variables, context) => {
      if (!hasCurrentContext(context)) return;
      void client.invalidateQueries({ queryKey: queryKeys.guardrails(tier, context.epoch) });
    },
  });
}

/**
 * The four assignment writes. Success folds the server's returned
 * delta into cached bulk counts instead of re-walking both collections;
 * the touched list still invalidates on settle (optimistic rows carry
 * null server fields), and errors/mismatched deltas invalidate counts.
 */
function useAssignmentMutation(
  tier: CredentialTier | null,
  mutationFn: (input: AssignmentInput, signal: AbortSignal) => Promise<number>,
  optimistic: AssignmentOptimistic
) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  return useMutation({
    mutationFn: (input: AssignmentInput) =>
      withCredentialGuard((signal) => mutationFn(input, signal)),
    /** Optimistic apply: rows carry only ids + null server fields until
     * the settled refetch replaces them. */
    onMutate: async (input) => {
      const wipeGeneration = currentWipeGeneration();
      // Epoch captured at invocation (see useUpdateApiKey).
      const capturedEpoch = epoch;
      const key =
        optimistic.kind === 'members'
          ? guardrailMemberAssignmentsKey(tier, input.guardrailId, capturedEpoch)
          : queryKeys.guardrailAssignments(tier, input.guardrailId, capturedEpoch);
      await client.cancelQueries({ queryKey: key });
      const previous = client.getQueryData<AssignmentList>(key);
      // Rows actually added/removed (input may repeat cached ids).
      // `null` when no cached list to measure against.
      let expectedCount: number | null = null;
      if (previous) {
        const applied = optimistic.apply(previous, input.ids);
        expectedCount = Math.abs(applied.data.length - previous.data.length);
        client.setQueryData<AssignmentList>(key, applied);
      }
      return { key, previous, wipeGeneration, epoch: capturedEpoch, expectedCount };
    },
    onError: (_error, _input, context) => {
      if (!hasCurrentContext(context)) return;
      if (context.previous) client.setQueryData(context.key, context.previous);
      // Write may have committed with response lost: only server
      // totals can correct the counts cache.
      void client.invalidateQueries({
        queryKey: queryKeys.guardrailAssignmentCounts(tier, context.epoch),
      });
    },
    onSuccess: (data, input, context) => {
      if (!hasCurrentContext(context)) return;
      const countsKey = queryKeys.guardrailAssignmentCounts(tier, context.epoch);
      // Anything but a non-negative integer delta can't be folded
      // honestly: fall back to one counts refetch.
      if (typeof data !== 'number' || !Number.isInteger(data) || data < 0) {
        void client.invalidateQueries({ queryKey: countsKey });
        return;
      }
      // Retry-after-commit: attempt 1 lands, response lost, attempt 2
      // succeeds changing zero rows. A delta disagreeing with the rows
      // actually applied refetches instead of folding the zero.
      if (
        context.expectedCount !== null
          ? data !== context.expectedCount
          : data === 0 && input.ids.length > 0
      ) {
        void client.invalidateQueries({ queryKey: countsKey });
        return;
      }
      const delta = optimistic.sign * data;
      const field = optimistic.kind === 'keys' ? 'keyCount' : 'memberCount';
      client.setQueryData<GuardrailAssignmentCounts>(countsKey, (previous) => {
        // No cached counts: nothing displayed from them yet.
        if (!previous) return previous;
        const guardrailId = input.guardrailId;
        // Shape-check entry: hostile ids on a plain map resolve to
        // inherited objects; folding into those writes NaN.
        const rawEntry = previous.byGuardrailId[guardrailId];
        const entry =
          rawEntry &&
          typeof rawEntry.keyCount === 'number' &&
          Number.isFinite(rawEntry.keyCount) &&
          typeof rawEntry.memberCount === 'number' &&
          Number.isFinite(rawEntry.memberCount)
            ? rawEntry
            : undefined;
        // Rebuild null-prototype so '__proto__' stays an own property.
        const byGuardrailId: Record<string, GuardrailAssignmentCount> = Object.assign(
          Object.create(null),
          previous.byGuardrailId
        );
        if (entry) {
          byGuardrailId[guardrailId] =
            field === 'keyCount'
              ? { ...entry, keyCount: Math.max(0, entry.keyCount + delta) }
              : { ...entry, memberCount: Math.max(0, entry.memberCount + delta) };
        } else if (delta > 0) {
          byGuardrailId[guardrailId] =
            field === 'keyCount'
              ? { keyCount: delta, memberCount: 0 }
              : { keyCount: 0, memberCount: delta };
        }
        return {
          byGuardrailId,
          keyCount:
            field === 'keyCount' ? Math.max(0, previous.keyCount + delta) : previous.keyCount,
          memberCount:
            field === 'memberCount'
              ? Math.max(0, previous.memberCount + delta)
              : previous.memberCount,
        };
      });
    },
    onSettled: (_data, _error, _input, context) => {
      if (!hasCurrentContext(context)) return;
      // Only the touched side's list: its optimistic rows must be
      // replaced. Counts were folded in onSuccess; no list invalidation.
      void client.invalidateQueries({ queryKey: context.key });
    },
  });
}

interface AssignmentInput {
  guardrailId: string;
  ids: string[];
}

type AssignmentList =
  | { data: KeyAssignment[]; totalCount: number | null }
  | { data: MemberAssignment[]; totalCount: number | null };

interface AssignmentOptimistic {
  kind: 'keys' | 'members';
  /** +1 for assign (counts grow by the returned delta), -1 for unassign. */
  sign: 1 | -1;
  apply: (list: AssignmentList, ids: string[]) => AssignmentList;
}

const nullAssignmentFields = {
  id: null,
  guardrail_id: null,
  assigned_by: null,
  created_at: null,
};

/**
 * Optimistic total shift. An unknown (`null`) total stays unknown — the
 * settled refetch supplies the server's word — rather than being asserted
 * from the page held.
 */
function shiftTotal(list: AssignmentList, delta: number): number | null {
  return list.totalCount === null ? null : Math.max(0, list.totalCount + delta);
}

/**
 * Optimistic transforms run in `onMutate` on the tap path: Set lookups
 * (O(rows + ids)) instead of per-id scans over up to 10k rows.
 */
export function addKeys(list: AssignmentList, ids: string[]): AssignmentList {
  const rows = list.data as KeyAssignment[];
  const existing = new Set(rows.map((row) => row.key_hash));
  const missing = ids.filter((id) => !existing.has(id));
  const added: KeyAssignment[] = missing.map((key_hash) => ({
    ...nullAssignmentFields,
    key_hash,
    key_name: null,
    key_label: null,
  }));
  return { data: [...rows, ...added], totalCount: shiftTotal(list, added.length) };
}

export function removeKeys(list: AssignmentList, ids: string[]): AssignmentList {
  const rows = list.data as KeyAssignment[];
  const dropped = new Set(ids);
  const kept = rows.filter((row) => !dropped.has(row.key_hash));
  return { data: kept, totalCount: shiftTotal(list, -(rows.length - kept.length)) };
}

export function addMembers(list: AssignmentList, ids: string[]): AssignmentList {
  const rows = list.data as MemberAssignment[];
  const existing = new Set(rows.map((row) => row.user_id));
  const missing = ids.filter((id) => !existing.has(id));
  const added: MemberAssignment[] = missing.map((user_id) => ({
    ...nullAssignmentFields,
    user_id,
    organization_id: null,
  }));
  return { data: [...rows, ...added], totalCount: shiftTotal(list, added.length) };
}

export function removeMembers(list: AssignmentList, ids: string[]): AssignmentList {
  const rows = list.data as MemberAssignment[];
  const dropped = new Set(ids);
  const kept = rows.filter((row) => !dropped.has(row.user_id));
  return { data: kept, totalCount: shiftTotal(list, -(rows.length - kept.length)) };
}

export function useAssignKeys(tier: CredentialTier | null) {
  return useAssignmentMutation(
    tier,
    ({ guardrailId, ids }, signal) => assignKeysToGuardrail(guardrailId, ids, signal),
    { kind: 'keys', sign: 1, apply: addKeys }
  );
}

export function useUnassignKeys(tier: CredentialTier | null) {
  return useAssignmentMutation(
    tier,
    ({ guardrailId, ids }, signal) => unassignKeysFromGuardrail(guardrailId, ids, signal),
    { kind: 'keys', sign: -1, apply: removeKeys }
  );
}

export function useAssignMembers(tier: CredentialTier | null) {
  return useAssignmentMutation(
    tier,
    ({ guardrailId, ids }, signal) => assignMembersToGuardrail(guardrailId, ids, signal),
    { kind: 'members', sign: 1, apply: addMembers }
  );
}

export function useUnassignMembers(tier: CredentialTier | null) {
  return useAssignmentMutation(
    tier,
    ({ guardrailId, ids }, signal) => unassignMembersFromGuardrail(guardrailId, ids, signal),
    { kind: 'members', sign: -1, apply: removeMembers }
  );
}

/* ------------------------------------------------------------ helpers -- */

export type { AnalyticsRow };
