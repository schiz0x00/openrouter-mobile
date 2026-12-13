/**
 * TanStack Query bindings.
 *
 * The app is read-heavy and refresh-on-focus, so caching is not an
 * optimisation here — it is the product. Key decisions:
 *
 *   - Query keys always begin with the capability class, because a regular key
 *     and a Management key return *different shapes* for the same screen
 *     (`null` balance vs a real one). Sharing a key would let one credential's
 *     response be served to the other after a key swap.
 *   - Every *credential-scoped* key ends with `useCredentialEpoch()`. The
 *     capability class is not a credential identity: two Management keys for
 *     two accounts produce byte-identical keys, so on a swap the previous
 *     account's balance, spend and full API-key list would be served from cache
 *     with no network call at all. The epoch makes that structurally impossible
 *     rather than a clearing convention the next `disconnect()` caller has to
 *     remember. Public routes (`models`, `model`) deliberately omit it — they
 *     are not credential-scoped, and an epoch there would only cost refetches.
 *   - Analytics are stale-while-revalidate with a long window: usage numbers
 *     change slowly, and a dashboard that refetches on every focus fight is a
 *     dashboard that burns the user's rate limit and flickers while they read.
 *   - Mutations that change server state (key create/edit/delete) invalidate
 *     the list rather than optimistically rewriting it, because the server
 *     computes `limit_remaining` and `usage` itself and a wrong optimistic
 *     value on a spend cap is worse than a brief stale row.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';

import { ApiError, isApiError, shouldRetryApiError, toApiError } from '../lib/api/errors';
import {
  addWorkspaceMembers,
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
  createWorkspace,
  type CreateWorkspaceInput,
  deleteApiKey,
  deleteByokCredential,
  deleteGuardrail,
  deleteWorkspace,
  deleteWorkspaceBudget,
  fetchActivity,
  fetchAnalyticsMeta,
  fetchApiKey,
  fetchAllKeyAssignments,
  fetchAllMemberAssignments,
  fetchApiKeys,
  fetchByokCredentials,
  fetchCredits,
  fetchGeneration,
  fetchGenerationContent,
  fetchGuardrailKeyAssignments,
  fetchGuardrailMemberAssignments,
  fetchGuardrails,
  fetchKeyInfo,
  fetchModel,
  fetchModelEndpoints,
  fetchModels,
  fetchOrganizationMembers,
  fetchProviderIcons,
  fetchUserModels,
  fetchWorkspaceBudgets,
  fetchWorkspaceMembers,
  fetchWorkspaces,
  type GuardrailCreateInput,
  type GuardrailUpdateInput,
  type KeyCreateInput,
  type KeyUpdateInput,
  queryAnalytics,
  removeWorkspaceMembers,
  unassignKeysFromGuardrail,
  unassignMembersFromGuardrail,
  updateApiKey,
  updateByokCredential,
  updateGuardrail,
  updateWorkspace,
  upsertWorkspaceBudget,
  type WorkspaceWriteFields,
} from '../lib/api/openrouter';
import type {
  ActivityItem,
  AnalyticsMeta,
  AnalyticsRow,
  ApiKey as ApiKeyRecord,
  ByokCredential,
  CreatedApiKey,
  FrontendProvider,
  Generation,
  GenerationContent,
  Guardrail,
  KeyAssignment,
  MemberAssignment,
  Model,
  ModelEndpoint,
  OrganizationMember,
  Workspace,
  WorkspaceBudget,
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
import { currentWipeGeneration, isWipeGenerationCurrent } from '../lib/storage/clearAll';
import type { CredentialTier } from '../lib/storage/vault';
import { useCredentialEpoch, useCredentialStore } from '../state/credential';
import { queryKeys } from './queryKeys';
import { useTabFocused } from './useTabWarm';

export { queryKeys } from './queryKeys';
export { useTabFocused };

/**
 * Wipe-generation guard, wired into every mutation in this module.
 *
 * `clearAllLocalData` bumps a monotonic generation synchronously at the start
 * of a wipe, then waits (bounded, 2s) for in-flight mutations to settle
 * before clearing the cache. A mutation still pending at that bound would
 * otherwise land its `onSuccess`/`onError` *after* the clear and write
 * account rows back into the emptied cache — the resurrection the generation
 * exists to prevent. So each mutation captures
 * `currentWipeGeneration()` in `onMutate` and checks
 * `isWipeGenerationCurrent(captured)` before any `setQueryData`, optimistic
 * restore, or invalidation in `onSuccess`/`onError`/`onSettled`: a superseded
 * mutation settles silently instead of resurrecting wiped data. A mutation
 * *started* after the wipe captures the new generation and is unaffected.
 *
 * The same shape guards the credential epoch. A mutation whose handlers read
 * the hook body's `epoch`/`listKey` at settle time can write the *previous*
 * account's rows under the *new* account's epoch keys when a swap lands
 * mid-flight (TanStack re-reads observer options on re-render, so the closure
 * follows the swap), and its optimistic snapshot belongs to the previous
 * account. So each mutation below captures `epoch` — and its epoch-qualified
 * keys — in `onMutate` context, and its settle handlers skip every cache
 * write and invalidation unless the captured epoch is still the store's.
 */

/** True when an epoch captured at mutation invocation is still the live one. */
function isEpochCurrent(capturedEpoch: number): boolean {
  return capturedEpoch === useCredentialStore.getState().epoch;
}

/**
 * Whether a failed POST /keys may have committed server-side (item 24):
 * timeout/offline/5xx/parse/unknown and 408 all occur after the request may
 * have landed; a replay mints a second live key. Plain 400/401/403/404/429
 * are rejections before creation and are safe to retry plainly.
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
    error.kind === 'parse'
  );
}

/**
 * Server state cadences. Spec §5.3: `refetchInterval` 30 s on Usage and on the
 * connected `/key`, 60 s on credits, 5 min on the key list,
 * `refetchOnWindowFocus: true`.
 *
 * Named here rather than inlined so a test can assert the spec's numbers
 * against something, and so the next query that needs a cadence picks one of
 * these instead of inventing a fourth value.
 */
export const REFETCH_INTERVALS = {
  /** Usage analytics and the connected `/key`. */
  live: 30_000,
  /** Account balance. */
  credits: 60_000,
  /** The key list, which changes only when the user changes it. */
  keyList: 5 * 60_000,
} as const;

/**
 * Refetches once when a blurred tab returns to the foreground, if stale.
 *
 * Focus-gated polling (`refetchInterval: focused ? … : false`) stops a
 * blurred mounted tab from polling, but nothing else refetched it on return:
 * `refetchOnWindowFocus` fires on AppState transitions, not tab switches,
 * and NativeTabs keeps screens mounted so there is no mount refetch either.
 * Flipping the interval back on only restarted the timer — the first tick a
 * full interval later. This rising-edge effect closes that gap: on a
 * false→true focus transition it refetches when the data is older than the
 * hook's `staleTime` (or absent). Comparing `dataUpdatedAt` rather than a
 * stale flag also means `useKeyInfo` does not duplicate the credential
 * store's foreground seed probe, which refreshes `dataUpdatedAt` first.
 *
 * Deliberately not driven by the global `focusManager`: that would refetch
 * blurred tabs' queries too and defeat the gate.
 */
function useRefetchOnTabReturn(
  query: { dataUpdatedAt: number; refetch: () => Promise<unknown> },
  staleTime: number,
  enabled: boolean
): void {
  const focused = useTabFocused();
  const wasFocusedRef = useRef(focused);
  const { dataUpdatedAt, refetch } = query;
  useEffect(() => {
    const wasFocused = wasFocusedRef.current;
    wasFocusedRef.current = focused;
    if (!enabled || wasFocused || !focused) return;
    if (dataUpdatedAt === 0 || Date.now() - dataUpdatedAt > staleTime) {
      void refetch();
    }
  }, [focused, enabled, staleTime, dataUpdatedAt, refetch]);
}

/**
 * Whether a failed query is worth replaying. **Kept for compatibility; the
 * canonical predicate is `shouldRetryApiError` in `lib/api/errors.ts`**, and
 * this now delegates to it so the two can never drift into opposite policies
 * again (they did: the client retried 408 by status while this one blocked
 * its `bad_request` kind outright).
 *
 * There are no per-query `retry` overrides left in this module. The client
 * loop in `lib/api/client.ts` is the single retry owner (`API_MAX_ATTEMPTS`
 * = 3 per logical query), and the QueryClient default retries only
 * non-`ApiError` throws (`shouldRetryQuery` in `errors.ts`, configured in
 * the root layout). A query that set its own `retry` used to replace that
 * whole predicate — `useGeneration`'s old `retry: 1` replayed 404s, 403s,
 * 400s and cancellations against answers that cannot change, on top of the
 * client's own three attempts.
 */
export function isWorthRetrying(error: unknown): boolean {
  return shouldRetryApiError(error);
}

/**
 * A delete whose answer is `not_found` did happen.
 *
 * Every delete route in this API asserts `deleted === true`, so a re-issued
 * delete of something already gone answers 404 — and that is a *converged*
 * outcome, not a failure: the record the user asked to remove is not there. It
 * matters because the reply to the first attempt can be lost (a spent deadline,
 * a dropped connection) while the server has already committed the delete; the
 * user presses delete again, gets a 404, and without this the mutation would
 * treat it as an error — leaving the deleted row on a list that is never
 * invalidated, and, for the connected key, leaving the app holding a credential
 * the account no longer has.
 *
 * Exported and shared so the four delete mutations cannot each decide this
 * differently, and so the rule is testable on its own.
 */
export function deleteIsConverged(error: unknown): boolean {
  const apiError = error instanceof ApiError ? error : toApiError(error);
  return apiError.kind === 'not_found';
}

/* ------------------------------------------------------------ key info -- */

/** `GET /api/v1/key`. Both tiers. Also the app's connection check. */
export function useKeyInfo(tier: CredentialTier | null, enabled = true) {
  const epoch = useCredentialEpoch();
  // Blurred mounted tabs issue zero periodic requests; returning to the tab
  // refetches once if stale. Steady-state polling is the focused tab only.
  const focused = useTabFocused();
  const query = useQuery<Awaited<ReturnType<typeof fetchKeyInfo>>, ApiError>({
    queryKey: queryKeys.keyInfo(tier, epoch),
    enabled,
    queryFn: ({ signal }) => fetchKeyInfo(signal),
    // `staleTime` deliberately *at* the interval, not above it. A longer window
    // lets the interval's first ticks pass against a cache entry the query
    // itself considers fresh, so the cadence the spec asked for and the cadence
    // the user experiences are not the same number.
    staleTime: REFETCH_INTERVALS.live,
    refetchInterval: focused ? REFETCH_INTERVALS.live : false,
    // Deliberately *not* refetched on focus, unlike every other account query.
    // The credential store already probes `/key` on every return to the
    // foreground and writes the answer under this key (`seedKeyInfo`), so a
    // focus refetch here was the same request a second time, racing the probe.
    refetchOnWindowFocus: false,
    // No `retry` override. Setting one replaces the whole predicate from
    // `createQueryClient`, and the narrower one this used to carry re-tried
    // 404, 403-per-record, parse failures and — the real one — a 429 that
    // carried a `Retry-After`, which is the exact request storm the root
    // layout's default exists to prevent. `/key` is the credential probe, so
    // it is exactly the request that must not be replayed against a limit the
    // server just named. Inheriting the shared predicate is both simpler and
    // correct.
  });
  // Tab return refetches once if stale (see `useRefetchOnTabReturn`). The
  // foreground seed probe refreshes `dataUpdatedAt` ahead of it, so an
  // AppState return does not duplicate that probe.
  useRefetchOnTabReturn(query, REFETCH_INTERVALS.live, enabled);
  return query;
}

/* ------------------------------------------------------------- credits -- */

/** `GET /api/v1/credits`. Management key only. */
export function useCredits(tier: CredentialTier | null, enabled = true) {
  const epoch = useCredentialEpoch();
  const focused = useTabFocused();
  const creditsEnabled = enabled && tier === 'management';
  const query = useQuery<Awaited<ReturnType<typeof fetchCredits>>, ApiError>({
    queryKey: queryKeys.credits(tier, epoch),
    enabled: creditsEnabled,
    queryFn: ({ signal }) => fetchCredits(signal),
    // At the interval, for the same reason as `/key` above.
    staleTime: REFETCH_INTERVALS.credits,
    refetchInterval: focused ? REFETCH_INTERVALS.credits : false,
    refetchOnWindowFocus: true,
  });
  useRefetchOnTabReturn(query, REFETCH_INTERVALS.credits, creditsEnabled);
  return query;
}

/* ----------------------------------------------------------- analytics -- */

/** `GET /api/v1/analytics/meta`. Cached for a day — it changes rarely. */
export function useAnalyticsMeta(tier: CredentialTier | null, enabled = true) {
  const epoch = useCredentialEpoch();
  return useQuery<AnalyticsMeta, ApiError>({
    queryKey: queryKeys.analyticsMeta(tier, epoch),
    enabled: enabled && tier === 'management',
    queryFn: ({ signal }) => fetchAnalyticsMeta(signal),
    staleTime: 24 * 60 * 60 * 1000,
    gcTime: 7 * 24 * 60 * 60 * 1000,
    // Credential-scoped (epoch-tagged key): refetch on foreground return when
    // the day-old staleTime has elapsed. Explicit, like every other
    // credential query here, rather than inherited from a client default.
    refetchOnWindowFocus: true,
  });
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
 * The current rolling-window bucket, ticking as the window rolls.
 *
 * Derived analytics windows used to be memoised on `[range]` alone, and
 * `NativeTabs` keeps screens mounted for the whole session: after UTC
 * midnight the "last 7 days" window still excluded the newest completed day
 * and included one that should have aged out, while `refetchInterval`
 * burned a request every 30s re-reading the frozen window. Now the bucket
 * ticks hourly for `24h` and at UTC midnight for `7d`/`30d`/`90d`, and
 * `useAnalytics` folds the bucket into its query key, so a roll is a new
 * cache entry fetched exactly once — after which a completed window is
 * immutable and does not poll (see `useAnalytics`).
 *
 * `enabled: false` (an explicit, caller-supplied window) leaves the bucket
 * parked: no timer runs for a window this hook does not own.
 */
export function useNowBucket(range: RangeKey, enabled = true): Date {
  const [bucket, setBucket] = useState<Date>(() => nowBucketStart(range));
  const [previousRange, setPreviousRange] = useState(range);
  const [wasEnabled, setWasEnabled] = useState(enabled);
  // A range change — or re-enabling after a parked explicit window —
  // re-buckets synchronously, before the commit, using the same render-phase
  // adjustment `useTabWarm` uses for derived state. (The ticking timer below
  // is the subscription; this only re-derives from its inputs.)
  if (range !== previousRange || (enabled && !wasEnabled)) {
    setPreviousRange(range);
    setWasEnabled(enabled);
    setBucket(nowBucketStart(range));
  } else if (enabled !== wasEnabled) {
    setWasEnabled(enabled);
  }

  useEffect(() => {
    if (!enabled) return;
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
  }, [range, enabled]);

  return bucket;
}

export interface AnalyticsQueryOptions {
  tier: CredentialTier | null;
  range: RangeKey;
  /**
   * Replaces the window `range` would produce. Needed for period-over-period
   * comparison, where the query has to cover a *different* window than the one
   * the user is looking at — a date filter inside the current `time_range` can
   * only ever narrow it, which is how a "previous period" request ends up
   * returning the current period and a confident, wrong `0%` delta.
   */
  timeRange?: TimeRange;
  metrics: string[];
  dimensions?: string[];
  filters?: AnalyticsQueryInput['filters'];
  orderBy?: AnalyticsQueryInput['orderBy'];
  groupLimit?: number;
  limit?: number;
  /**
   * Defaults to the range's own bucket width. Set `false` for a **ranking**
   * query: without a `granularity` the engine returns one row per dimension
   * value across the whole window, which is what a "top models" or "by
   * provider" list actually wants. With one, the same query returns a row per
   * (bucket × dimension value), `group_limit` then truncates *within* each
   * bucket rather than across the period, and the per-bucket rows have to be
   * re-summed on the device — while the server's `group_limit` cuts models
   * off the period entirely and the screen reports a total that is too small
   * with nothing saying why.
   */
  granular?: boolean;
  enabled?: boolean;
}

/**
 * Stable identity for a query, so identical requests share one cache entry.
 *
 */
export function analyticsFingerprint(
  options: Omit<AnalyticsQueryOptions, 'tier' | 'range'>
): string {
  return JSON.stringify({
    metrics: [...options.metrics].sort(),
    dimensions: options.dimensions ? [...options.dimensions].sort() : undefined,
    // The window is part of the identity: the same metrics over two different
    // windows are two different requests and must not share a cache entry.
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
  // The derived window rolls with its bucket (hourly for 24h, UTC-daily for
  // 7d/30d/90d — see `useNowBucket`). One range object serves both the
  // request and the chart's bucket grid: built separately, the two would
  // differ by elapsed milliseconds and the chart would plot a grid the query
  // never asked for. Memoising on `[range, bucket]` is load-bearing, not an
  // optimisation — the fingerprint embeds the window's ISO timestamps, and
  // building the range inline would hand the query a new cache key on every
  // render. An explicit window (a previous period, or a caller-built current
  // window) is the caller's to roll; no bucket timer runs for it.
  const bucket = useNowBucket(range, !explicitRange);
  const derivedRange = useMemo(() => buildTimeRange(range, bucket), [range, bucket]);
  const timeRange = explicitRange ?? derivedRange;
  // Not memoised, deliberately. The inputs are caller-supplied arrays, so a
  // memo keyed on their identity would miss on every render anyway — wrapping
  // this in a `useMemo` would look like a fix and change nothing. What it
  // serialises is five short fields, which is not a cost worth optimising
  // around; the render path's real cost is the chart's SVG geometry, and that
  // is memoised where its inputs *are* stable (see the `chartTimestamps` /
  // `chartValues` memos on both analytics screens).
  //
  // The effective window (not only an explicit one) is fingerprinted, and
  // the bucket ISO below joins the key as well: either alone would suffice
  // for derived windows today, but stating the roll in both places keeps a
  // future fingerprint change from silently re-freezing windows at mount.
  const fingerprint = analyticsFingerprint({ ...rest, timeRange });
  // Part of the query's identity, not just its body: a ranked request and a
  // bucketed one over identical metrics and dimensions are two different
  // requests, and sharing a cache entry would serve one shape for the other.
  const granularityKey = granular ? timeRange.granularity : 'none';
  const bucketIso = (explicitRange?.start ?? bucket).toISOString();
  // A previous-period window ends where the current one begins; it is
  // complete and immutable, so it must never refetch on a timer or on
  // foreground return. The comparison is made against a *live* bucket, not
  // `derivedRange`: with an explicit window the hook's own bucket is parked
  // at mount while the caller's window rolls with its own live bucket, so
  // after the first roll `previous.end` would pass the parked start and the
  // comparison would flip — resuming polls on an immutable window for the
  // rest of the session. (Comparison only; the memoised `derivedRange`
  // above is untouched.)
  const liveCurrentStart = buildTimeRange(range, nowBucketStart(range, new Date())).start;
  const isPreviousPeriod =
    explicitRange !== undefined && explicitRange.end.getTime() <= liveCurrentStart.getTime();

  return useQuery<{ rows: AnalyticsRow[]; truncated: boolean; rowCount: number | null }, ApiError>({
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
          metrics: rest.metrics,
          dimensions: rest.dimensions,
          orderBy: rest.orderBy,
          groupLimit: rest.groupLimit,
          limit: rest.limit,
          timeRange: { start: toApiTimestamp(timeRange.start), end: toApiTimestamp(timeRange.end) },
          // Omitted entirely for a ranking query rather than sent as an empty
          // string: the route treats "no granularity" as "one row per
          // dimension value", and only that shape sums correctly across a
          // window.
          granularity: granular ? timeRange.granularity : undefined,
          filters: rest.filters,
        },
        signal
      );
      return {
        rows: analyticsRows(response),
        truncated: response.data.metadata.truncated ?? false,
        rowCount: response.data.metadata.row_count,
      };
    },
    staleTime: REFETCH_INTERVALS.live,
    // No polling. Every current window is bucket-derived — either here or by
    // a caller rolling its own explicit window on `useNowBucket` — so its
    // rows are frozen within the bucket and the roll re-keys the query,
    // fetching exactly once. A 30s interval only re-read byte-identical rows
    // on a focused tab for up to an hour/day. Tab-return staleness needs no
    // timer either: a roll while blurred is a new key on return, and within
    // a bucket the window cannot have changed.
    refetchInterval: false,
    // Timestamp/bucket-keyed entries accumulate on every range toggle or
    // roll; five minutes is safely above the 30s staleTime and the
    // placeholder's needs, without retaining dead row sets for half an hour.
    // Public catalog and meta queries keep their deliberate long gcTimes.
    gcTime: 5 * 60_000,
    // A previous-period window is immutable: never refetch it on foreground
    // return. Current windows keep the foreground policy.
    refetchOnWindowFocus: !isPreviousPeriod,
  });
}

/* ------------------------------------------------------- overview bundle -- */

/**
 * The metrics the Overview tab's stat tiles read, named exactly as
 * `/analytics/query` names them (see the Overview screen for why `cost` is
 * never asked for). `total_usage` leads because the chart series is derived
 * from the same response's `total_usage` column.
 */
export const OVERVIEW_STAT_METRICS: readonly string[] = [
  METRICS.totalUsage,
  METRICS.requestCount,
  METRICS.tokensPrompt,
  METRICS.tokensCompletion,
  METRICS.reasoningTokens,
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
 * Overview's current-period analytics in **one** request.
 *
 * The tab used to fire two overlapping calls per poll — a series query for
 * `[total_usage]` and a stats query for `OVERVIEW_STAT_METRICS` (which
 * includes `total_usage` first) over the identical window — paying a second
 * request, zod parse and `adaptRows` pass every 30s for a subset of rows it
 * already held. This hook issues the single stats call and derives the
 * chart series from its `total_usage` column via `buildTimeSeries`, exactly
 * as the Usage tab already merged its metrics. One query state drives both
 * sections: a failed first load is one error, retained data stays under a
 * stale note (see `keepSameAccountData`).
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
 * Keeps the previous window's rows on screen while a new window loads.
 *
 * Changing the range used to drop every chart and stat to a skeleton for the
 * length of a round trip, which on a phone reads as the screen being thrown
 * away. The previous rows stay — the screens dim them via `isPlaceholderData`
 * — and the new ones replace them in a single commit.
 *
 * Only across *the same account*. `keepPreviousData` would carry rows across
 * a credential swap too, because it keeps whatever the observer last held, and
 * the cache clear on a swap does not reach an observer's last result. The
 * previous query's key is compared on tier and epoch, so a window change keeps
 * its data and an account change starts from nothing.
 *
 * Contract for consumers: while `isPlaceholderData`, labels may already name
 * the new window while numbers still show the old one — screens dim the
 * chart, caption the staleness, and gate every error branch on
 * `data === undefined`, so a failed refetch with retained data stays visible
 * under a stale freshness note instead of swapping to a full-screen error.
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
  return useQuery<ActivityItem[], ApiError>({
    queryKey: queryKeys.activity(tier, epoch),
    enabled: enabled && tier === 'management',
    queryFn: ({ signal }) => fetchActivity({}, signal),
    staleTime: 5 * 60_000,
    // Explicit focus policy: a mounted tab returning from background refetches
    // once stale instead of showing hours-old data until a manual pull.
    refetchOnWindowFocus: true,
  });
}

/* -------------------------------------------------------------- models -- */

/** `GET /api/v1/models`. Public, so it works with no credential. */
export function useModels(
  enabled = true
): UseQueryResult<Awaited<ReturnType<typeof fetchModels>>, ApiError> {
  return useQuery<Model[], ApiError>({
    queryKey: queryKeys.models(),
    enabled,
    queryFn: ({ signal }) => fetchModels(signal),
    staleTime: 60 * 60_000,
    gcTime: 24 * 60 * 60_000,
    // Public catalog: never refetch on foreground return (the app client's
    // default is already `false`; stated here so the exclusion is per-query
    // and survives a default change).
    refetchOnWindowFocus: false,
    // The catalog is hundreds of rows; structural sharing deep-compares it on
    // every refetch for no visible gain, and the persisted-cache layer defers
    // this query's stringify off the commit frame (`meta.persist: 'deferred'`,
    // honoured by `lib/storage/queryCache.ts`).
    structuralSharing: false,
    meta: { persist: 'deferred' },
  });
}

/**
 * The provider → logo map, from the site's own provider list.
 *
 * Long-lived and never surfaced as an error: a logo is decoration, so a failed
 * read yields an empty map and every `VendorLogo` falls through to the static
 * table and then to initials. `select` builds the map once per response.
 */
export function useProviderIcons(): ProviderIconMap {
  const query = useQuery<FrontendProvider[] | null, ApiError, ProviderIconMap>({
    queryKey: queryKeys.providerIcons(),
    queryFn: ({ signal }) => fetchProviderIcons(signal),
    select: (providers) => buildProviderIconMap(providers ?? []),
    staleTime: 24 * 60 * 60_000,
    gcTime: 7 * 24 * 60 * 60_000,
    // Public, decoration-only read: no foreground refetch (see `useModels`).
    refetchOnWindowFocus: false,
    // No `retry` override: the shared client/QueryClient policy applies. A
    // failed icon read still yields the empty map above — the error never
    // reaches a screen either way.
  });
  return query.data ?? EMPTY_ICONS;
}

const EMPTY_ICONS: ProviderIconMap = {};

/** `GET /api/v1/models/user`. Adds per-user endpoint and playground data. */
export function useUserModels(tier: CredentialTier | null, enabled = true) {
  const epoch = useCredentialEpoch();
  return useQuery<Model[], ApiError>({
    queryKey: queryKeys.userModels(tier, epoch),
    enabled: enabled && tier !== null,
    queryFn: ({ signal }) => fetchUserModels(signal),
    staleTime: 60 * 60_000,
    gcTime: 24 * 60 * 60_000,
    // Credential-scoped (epoch-tagged key): explicit foreground policy.
    refetchOnWindowFocus: true,
  });
}

/**
 * One model, seeded from the catalog.
 *
 * `/model/{id}` answers the same record the `/models` list already holds, so
 * a detail opened from the catalog starts with that record rather than a
 * skeleton: the header, pricing and capabilities are on screen in the same
 * frame as the navigation, and only the endpoint list has to be fetched. The
 * seed carries the list's own timestamp, so a fresh catalog means no detail
 * request at all and a stale one is re-read in the background.
 */
export function useModel(modelId: string | null) {
  const client = useQueryClient();
  const listed = useMemo(() => {
    if (!modelId) return null;
    const state = client.getQueryState<Model[]>(queryKeys.models());
    const model = state?.data?.find((entry) => entry.id === modelId);
    return model ? { model, updatedAt: state?.dataUpdatedAt ?? 0 } : null;
  }, [client, modelId]);
  return useQuery<Model, ApiError>({
    queryKey: queryKeys.model(modelId ?? ''),
    enabled: Boolean(modelId),
    queryFn: ({ signal }) => fetchModel(modelId as string, signal),
    staleTime: 60 * 60_000,
    // Public record (see `useModels`): no foreground refetch.
    refetchOnWindowFocus: false,
    initialData: listed?.model,
    initialDataUpdatedAt: listed?.updatedAt,
  });
}

export function useModelEndpoints(modelId: string | null) {
  return useQuery<ModelEndpoint[], ApiError>({
    queryKey: queryKeys.modelEndpoints(modelId ?? ''),
    enabled: Boolean(modelId),
    queryFn: ({ signal }) => fetchModelEndpoints(modelId as string, signal),
    staleTime: 60 * 60_000,
    // Public record (see `useModels`): no foreground refetch.
    refetchOnWindowFocus: false,
  });
}

/* ---------------------------------------------------------- generations -- */

export function useGeneration(id: string | null) {
  const epoch = useCredentialEpoch();
  return useQuery<Generation, ApiError>({
    queryKey: queryKeys.generation(id ?? '', epoch),
    enabled: Boolean(id),
    queryFn: ({ signal }) => fetchGeneration(id as string, signal),
    staleTime: 10 * 60_000,
    refetchOnWindowFocus: true,
    // No `retry` override. This hook used to carry `retry: 1` gated on a
    // local predicate — a count that replaced the shared policy wholesale
    // and replayed the client's attempts on top of its own. The client loop
    // is the single retry owner now; a freshly-issued generation id that is
    // briefly unavailable is covered by its bounded attempts, and a 404/403
    // answer (not on this account / I/O logging off) is final at that layer.
  });
}

export function useGenerationContent(id: string | null) {
  const epoch = useCredentialEpoch();
  return useQuery<GenerationContent, ApiError>({
    queryKey: queryKeys.generationContent(id ?? '', epoch),
    enabled: Boolean(id),
    queryFn: ({ signal }) => fetchGenerationContent(id as string, signal),
    staleTime: 10 * 60_000,
    // Large, id-keyed payloads: retain for minutes, not the global half hour
    // (see `useAnalytics`). No `retry` override — content is only stored when
    // I/O logging was on, so a 404/403 is an expected outcome, and the shared
    // policy retries no `ApiError` at the query layer in any case.
    gcTime: 5 * 60_000,
    refetchOnWindowFocus: true,
  });
}

/* ----------------------------------------------------------------- keys -- */

export function useApiKeys(tier: CredentialTier | null, enabled = true) {
  const epoch = useCredentialEpoch();
  const focused = useTabFocused();
  const keysEnabled = enabled && tier === 'management';
  const query = useQuery<ApiKeyRecord[], ApiError>({
    queryKey: queryKeys.apiKeys(tier, epoch),
    enabled: keysEnabled,
    // includeDisabled: a disabled key drops out of the default listing, and a
    // key the user disabled silently vanishing is how they lose track of it.
    queryFn: ({ signal }) => fetchApiKeys({ includeDisabled: true }, signal),
    staleTime: 30_000,
    // Spec §5.3's 5-minute cadence on the key list, which had a constant named
    // for it and no caller: without an interval a keys screen left open never
    // re-reads, so a key created or disabled from another device stays invisible
    // for as long as the tab is up. Focused tab only, like every interval here.
    refetchInterval: focused ? REFETCH_INTERVALS.keyList : false,
    refetchOnWindowFocus: true,
  });
  useRefetchOnTabReturn(query, 30_000, keysEnabled);
  return query;
}

/**
 * `GET /api/v1/keys/{hash}` — one key, by hash.
 *
 * The keys *list* is offset-only with no documented page size, so a detail
 * screen that resolves its record out of the list cache can only ever see the
 * first page. That turned "this key is not in the page I hold" into "Key not
 * found", which is a claim about the account made from a claim about a page.
 * The per-hash route answers the actual question, and this hook is what the
 * detail screen falls back to when the list does not have the record.
 */
export function useApiKey(hash: string | null, tier: CredentialTier | null, enabled = true) {
  const epoch = useCredentialEpoch();
  return useQuery<ApiKeyRecord, ApiError>({
    queryKey: queryKeys.apiKey(hash ?? '', tier, epoch),
    enabled: enabled && tier === 'management' && Boolean(hash),
    queryFn: ({ signal }) => fetchApiKey(hash as string, signal),
    staleTime: 30_000,
    refetchOnWindowFocus: true,
    // The update mutation invalidates this key beside the list, so an edit made
    // here is visible here. No cadence of its own: the list beside it is what
    // re-reads on a timer.
  });
}

/**
 * The three key mutations share one shape: create, patch, or delete the raw key
 * out of the response (it is returned exactly once) and invalidate the list.
 *
 * `gcTime: 0` on the create mutation is the security-relevant part. The raw
 * key lives in `mutation.data` for as long as the record lives in the mutation
 * cache, and `reset()` only detaches the *observer* — it schedules an optional
 * gc, not a removal. With a zero gc the record leaves the cache on the next
 * tick after that, so the one copy the app is not allowed to keep does not
 * outlive the sheet.
 */
export function useCreateApiKey(
  tier: CredentialTier | null,
  options?: { onCreated?: (key: CreatedApiKey) => void }
) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  return useMutation({
    mutationFn: (input: KeyCreateInput) => createApiKey(input),
    gcTime: 0,
    onMutate: () => ({ wipeGeneration: currentWipeGeneration(), epoch }),
    onSuccess: (created, _variables, context) => {
      // Hook-level rather than per-call `mutate` options: those only fire while
      // an observer is attached, so a sheet that unmounts mid-flight would
      // strand the response — and with it the only copy of the secret. That
      // delivery stays unconditional (suppressing it would strand the raw
      // key); only the cache write behind it is wipe-guarded.
      options?.onCreated?.(created);
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      void client.invalidateQueries({ queryKey: queryKeys.apiKeys(tier, context.epoch) });
    },
    onError: (error, _variables, context) => {
      // Ambiguous failure: the key may already exist live. Invalidate so the
      // orphan actually surfaces in the list behind the sheet (item 24).
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      if (isAmbiguousCreateFailure(error)) {
        void client.invalidateQueries({ queryKey: queryKeys.apiKeys(tier, context.epoch) });
      }
    },
  });
}

/**
 * Edits a key, optimistically.
 *
 * The fields the form sends — name, cap, reset cadence, disabled — are copied
 * onto the cached record the moment the save is pressed, so the row on the
 * keys tab and the card on the detail screen change in the same frame as the
 * tap. The server-computed fields (`usage`, `limit_remaining`) are left alone:
 * guessing them is the "wrong optimistic value on a spend cap" this module's
 * header warns about, and they arrive with the response, which replaces the
 * guess wholesale. A failure restores the records that were there before, and
 * both entries are re-read afterwards either way.
 */
export function useUpdateApiKey(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  return useMutation({
    mutationFn: ({ hash, input }: { hash: string; input: KeyUpdateInput }) =>
      updateApiKey(hash, input),
    onMutate: async ({ hash, input }) => {
      // Captured before the first await: a wipe landing while the cancels below
      // are in flight bumps the generation, and the settle handlers then know
      // this mutation has been superseded. The epoch and both keys are
      // captured here too — the account this mutation started on — so a
      // credential swap mid-flight cannot redirect the settle-time restore or
      // server-record write under the new account's keys.
      const wipeGeneration = currentWipeGeneration();
      const capturedEpoch = epoch;
      const listKey = queryKeys.apiKeys(tier, capturedEpoch);
      const oneKey = queryKeys.apiKey(hash, tier, capturedEpoch);
      // A refetch landing mid-edit would overwrite the optimistic row with the
      // pre-edit server state; cancelling first keeps the order honest.
      await Promise.all([
        client.cancelQueries({ queryKey: listKey }),
        client.cancelQueries({ queryKey: oneKey }),
      ]);
      const previousList = client.getQueryData<ApiKeyRecord[]>(listKey);
      const previousOne = client.getQueryData<ApiKeyRecord>(oneKey);
      const patch = (record: ApiKeyRecord): ApiKeyRecord =>
        record.hash === hash ? { ...record, ...input } : record;
      if (previousList) client.setQueryData<ApiKeyRecord[]>(listKey, previousList.map(patch));
      if (previousOne) client.setQueryData<ApiKeyRecord>(oneKey, patch(previousOne));
      return { previousList, previousOne, listKey, oneKey, wipeGeneration, epoch: capturedEpoch };
    },
    onError: (_error, _variables, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      if (context.previousList) client.setQueryData(context.listKey, context.previousList);
      if (context.previousOne) client.setQueryData(context.oneKey, context.previousOne);
    },
    onSuccess: (updated, { hash }, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      // The server's own record, including the recomputed cap fields — written
      // under the keys captured at invocation, never recomputed from the
      // (possibly swapped) closure epoch.
      client.setQueryData<ApiKeyRecord>(context.oneKey, updated);
      client.setQueryData<ApiKeyRecord[]>(context.listKey, (list) =>
        list?.map((record) => (record.hash === hash ? updated : record))
      );
    },
    onSettled: (_data, _error, _variables, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      void client.invalidateQueries({ queryKey: context.listKey });
      void client.invalidateQueries({ queryKey: context.oneKey });
    },
  });
}

export function useDeleteApiKey(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  const invalidate = (hash: string, atEpoch: number) => {
    void client.invalidateQueries({ queryKey: queryKeys.apiKeys(tier, atEpoch) });
    void client.invalidateQueries({ queryKey: queryKeys.apiKey(hash, tier, atEpoch) });
  };
  return useMutation({
    mutationFn: (hash: string) => deleteApiKey(hash),
    onMutate: () => ({ wipeGeneration: currentWipeGeneration(), epoch }),
    onSuccess: (_data, hash, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      invalidate(hash, context.epoch);
    },
    // A delete that answers 404 has converged — the key the user asked to
    // remove is not there. Without this the list keeps the row and, on the
    // connected key, the app keeps using a credential the account has already
    // dropped.
    onError: (error, hash, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      if (deleteIsConverged(error)) invalidate(hash, context.epoch);
    },
  });
}

/* ------------------------------------------------- list totals (additive) -- */

/**
 * A list result that also carries the server-reported total.
 *
 * Threaded additively: `data` stays the array existing screens already read
 * (`.length`, `.map`, `.filter` unchanged), and `totalCount` rides beside it
 * — on the array itself (`query.data.totalCount`) and on the hook result
 * (`query.totalCount`) — so a screen can tell "the whole roster" from "one
 * page of it" without any existing call site changing shape. `null` means
 * the total is unknown (the response did not report one); a screen must
 * never present `data.length` as a total in that case.
 */
export type ListWithTotal<T> = T[] & { totalCount: number | null };

/** Attaches the server total to a fetched page without mutating the source array. */
export function withTotal<T>(rows: readonly T[], totalCount: number | null): ListWithTotal<T> {
  return Object.assign([...rows], { totalCount });
}

/**
 * Normalises a list fetch result to `{data, totalCount}`.
 *
 * Accepts both the current object shape (`{data, totalCount}` from the API
 * layer) and a bare array (the members/workspaces fetches before their
 * totals were threaded through, and the shape screen-test mocks return). An
 * array's total is its own length — those routes return the full list — but
 * an object form with an explicit total always wins, including when the
 * total exceeds the page held.
 */
export function normalizeListResponse<T>(raw: unknown): { data: T[]; totalCount: number | null } {
  if (Array.isArray(raw)) {
    return { data: raw as T[], totalCount: raw.length };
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
  // The epoch is not optional here. Two management keys for two accounts
  // produce byte-identical cache keys, so without it a key swap would serve
  // the previous account's upstream provider credentials with no network call.
  const epoch = useCredentialEpoch();
  const query = useQuery<{ data: ByokCredential[]; totalCount: number | null }, ApiError>({
    queryKey: ['byok', tier ?? 'none', epoch],
    enabled: enabled && tier === 'management',
    queryFn: async ({ signal }) =>
      normalizeListResponse<ByokCredential>(await fetchByokCredentials({}, signal)),
    staleTime: 60_000,
    refetchOnWindowFocus: true,
  });
  // `totalCount` also rides on the hook result, beside `data`, so every
  // total-threading hook reads the same way (`query.totalCount`).
  return { ...query, totalCount: query.data?.totalCount ?? null };
}

export function useCreateByokCredential(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  return useMutation({
    mutationFn: (input: CreateByokInput) => createByokCredential(input),
    // `gcTime: 0`, like `useCreateApiKey`: the mutation *variables* carry the
    // raw upstream provider key, so the settled record must not sit in the
    // mutation cache for TanStack's default five minutes after the sheet's
    // `reset()` detaches its observer. The per-call `onSuccess` (the sheet's
    // close/reset) fires before that detach, and the hook-level invalidation
    // below is unaffected.
    gcTime: 0,
    onMutate: () => ({ wipeGeneration: currentWipeGeneration(), epoch }),
    onSuccess: (_data, _variables, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      void client.invalidateQueries({ queryKey: ['byok', tier ?? 'none', context.epoch] });
    },
    onError: (error, _variables, context) => {
      // Ambiguous failure: the credential may already exist live. Invalidate
      // so the committed record surfaces behind the sheet before any retry
      // could mint a duplicate (mirrors `useCreateApiKey`).
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      if (isAmbiguousCreateFailure(error)) {
        void client.invalidateQueries({
          queryKey: ['byok', tier ?? 'none', context.epoch],
        });
      }
    },
  });
}

/**
 * Edits a BYOK credential, optimistically — the enable/disable button is the
 * one control on that screen pressed in a hurry, and a row that only moves
 * after a round trip reads as a dead tap. Same shape as `useUpdateApiKey`:
 * patch the cached row, restore it on failure, re-read afterwards.
 */
export function useUpdateByokCredential(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  type ByokList = { data: ByokCredential[]; totalCount: number | null };
  return useMutation({
    mutationFn: ({ id, input }: { id: string; input: ByokUpdateInput }) =>
      updateByokCredential(id, input),
    // Defense in depth, mirroring the create mutation: `ByokUpdateInput` can
    // carry a `key`, so a future key-rotating caller would otherwise leave it
    // in the mutation cache for five minutes. Such a caller must *also*
    // `reset()` on settle (per-call `onSettled`) to detach the observer, or
    // the zero gc can never evict; no current caller passes a key here.
    gcTime: 0,
    onMutate: async ({ id, input }) => {
      const wipeGeneration = currentWipeGeneration();
      // Epoch and key captured at invocation, for the same swap reason as
      // `useUpdateApiKey`: the settle handlers must never restore or write
      // under the new account's key.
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
    onError: (_error, _variables, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      if (context.previous) client.setQueryData(context.listKey, context.previous);
    },
    onSuccess: (updated, { id }, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      client.setQueryData<ByokList>(context.listKey, (list) =>
        list ? { ...list, data: list.data.map((row) => (row.id === id ? updated : row)) } : list
      );
    },
    onSettled: (_data, _error, _variables, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      void client.invalidateQueries({ queryKey: context.listKey });
    },
  });
}

export function useDeleteByokCredential(tier: CredentialTier | null) {
  const client = useQueryClient();
  const invalidate = () => {
    void client.invalidateQueries({ queryKey: ['byok', tier ?? 'none'] });
  };
  return useMutation({
    mutationFn: (id: string) => deleteByokCredential(id),
    onMutate: () => ({ wipeGeneration: currentWipeGeneration() }),
    onSuccess: (_data, _variables, context) => {
      if (!context || !isWipeGenerationCurrent(context.wipeGeneration)) return;
      invalidate();
    },
    onError: (error, _variables, context) => {
      if (!context || !isWipeGenerationCurrent(context.wipeGeneration)) return;
      if (deleteIsConverged(error)) invalidate();
    },
  });
}

/* --------------------------------------------------------- organization -- */

/**
 * `GET /api/v1/organization/members`. Management key only.
 *
 * Returns the roster of the organization that owns the Management key this
 * app is connected with — the only place in the whole API where another
 * person's email address appears, so the screen that consumes this is careful
 * about saying where the list came from.
 *
 * The server-reported `total_count` is threaded through additively (see
 * `ListWithTotal`): `data` remains the array screens already read, and the
 * total rides on it and on the hook result, so a consumer can label counts
 * "of those shown" when the page held is short of the total — and must not
 * assert a total at all when it is `null`. The route *is* offset/limit
 * paged, so the distinction is real rather than defensive.
 */
export function useOrganizationMembers(tier: CredentialTier | null, enabled = true) {
  const epoch = useCredentialEpoch();
  const query = useQuery<{ data: OrganizationMember[]; totalCount: number | null }, ApiError>({
    // Credential-scoped, and more sharply than most: two Management keys for
    // two organizations produce byte-identical keys, so without the epoch a
    // key swap would serve the previous organization's roster — other people's
    // email addresses — with no network call at all.
    queryKey: queryKeys.organizationMembers(tier, epoch),
    enabled: enabled && tier === 'management',
    queryFn: async ({ signal }) =>
      normalizeListResponse<OrganizationMember>(await fetchOrganizationMembers(signal)),
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: true,
    // Structural sharing would rebuild the array and drop the attached
    // total; this roster is small, so the plain result is kept as fetched.
    structuralSharing: false,
  });
  const data = useMemo(
    () => (query.data ? withTotal(query.data.data, query.data.totalCount) : undefined),
    [query.data]
  );
  return { ...query, data, totalCount: query.data?.totalCount ?? null };
}

/* ----------------------------------------------------------- workspaces -- */

export function useWorkspaces(tier: CredentialTier | null, enabled = true) {
  // Same reason as useByokCredentials: workspaces belong to an account, and two
  // management keys for two accounts collide on the tier alone.
  const epoch = useCredentialEpoch();
  const query = useQuery<{ data: Workspace[]; totalCount: number | null }, ApiError>({
    queryKey: ['workspaces', tier ?? 'none', epoch],
    enabled: enabled && tier === 'management',
    queryFn: async ({ signal }) => normalizeListResponse<Workspace>(await fetchWorkspaces(signal)),
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: true,
    // As `useOrganizationMembers`: keep the fetched page (and its attached
    // total) exactly as returned rather than a structurally-shared rebuild.
    structuralSharing: false,
  });
  const data = useMemo(
    () => (query.data ? withTotal(query.data.data, query.data.totalCount) : undefined),
    [query.data]
  );
  return { ...query, data, totalCount: query.data?.totalCount ?? null };
}

export function useWorkspaceBudgets(tier: CredentialTier | null, workspaceId: string | null) {
  const epoch = useCredentialEpoch();
  return useQuery<WorkspaceBudget[], ApiError>({
    queryKey: ['workspaces', 'budgets', workspaceId ?? '', epoch],
    enabled: Boolean(workspaceId) && tier === 'management',
    queryFn: ({ signal }) => fetchWorkspaceBudgets(workspaceId as string, signal),
    staleTime: 60_000,
    refetchOnWindowFocus: true,
  });
}

export function useUpsertWorkspaceBudget(tier: CredentialTier | null) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      workspaceId: string;
      interval: 'daily' | 'weekly' | 'monthly';
      limitUsd: number;
    }) => upsertWorkspaceBudget(input.workspaceId, input.interval, input.limitUsd),
    onMutate: () => ({ wipeGeneration: currentWipeGeneration() }),
    onSuccess: (_data, input, context) => {
      if (!context || !isWipeGenerationCurrent(context.wipeGeneration)) return;
      void client.invalidateQueries({ queryKey: ['workspaces', 'budgets', input.workspaceId] });
      void client.invalidateQueries({ queryKey: ['workspaces', tier ?? 'none'] });
    },
  });
}

/**
 * Clears one workspace cap.
 *
 * A separate mutation from the upsert because it is a different route: the
 * `PUT` requires `limit_usd > 0`, so a cap is removed with
 * `DELETE /budgets/{interval}`. Both invalidate the same entries, so switching
 * between setting and removing a cap leaves one consistent list either way.
 */
export function useDeleteWorkspaceBudget(tier: CredentialTier | null) {
  const client = useQueryClient();
  const invalidate = (workspaceId: string) => {
    void client.invalidateQueries({ queryKey: ['workspaces', 'budgets', workspaceId] });
    void client.invalidateQueries({ queryKey: ['workspaces', tier ?? 'none'] });
  };
  return useMutation({
    mutationFn: (input: { workspaceId: string; interval: BudgetInterval }) =>
      deleteWorkspaceBudget(input.workspaceId, input.interval),
    onMutate: () => ({ wipeGeneration: currentWipeGeneration() }),
    onSuccess: (_data, input, context) => {
      if (!context || !isWipeGenerationCurrent(context.wipeGeneration)) return;
      invalidate(input.workspaceId);
    },
    onError: (error, input, context) => {
      // A converged 404: the budget is already gone server-side, so this is
      // the success outcome, not a failure to roll back to.
      if (!context || !isWipeGenerationCurrent(context.wipeGeneration)) return;
      if (deleteIsConverged(error)) invalidate(input.workspaceId);
    },
  });
}

/* ----------------------------------------------------------- guardrails -- */

/**
 * `GET /api/v1/guardrails`. Management key only.
 *
 * Epoch-scoped for the same reason as every other account read: two Management
 * keys for two accounts produce byte-identical keys without it, and a swap
 * would then serve the previous account's policies with no network call — on
 * the one surface that decides what a key is allowed to do.
 */
export function useGuardrails(tier: CredentialTier | null, enabled = true) {
  const epoch = useCredentialEpoch();
  return useQuery<{ data: Guardrail[]; totalCount: number | null }, ApiError>({
    queryKey: queryKeys.guardrails(tier, epoch),
    enabled: enabled && tier === 'management',
    queryFn: ({ signal }) => fetchGuardrails({}, signal),
    staleTime: 60_000,
    refetchOnWindowFocus: true,
  });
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

/**
 * Groups bulk assignment rows by `guardrail_id`. Rows with no guardrail id
 * (an optimistic row the server has not echoed yet) count toward the totals
 * but belong to no guardrail, so they are not attributed to one.
 */
export function countGuardrailAssignments(
  keyRows: readonly KeyAssignment[],
  memberRows: readonly MemberAssignment[]
): GuardrailAssignmentCounts {
  const byGuardrailId: Record<string, GuardrailAssignmentCount> = {};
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
 * How many keys and members each guardrail governs, in one bulk read.
 *
 * The guardrail cards used to fire both per-guardrail assignment queries for
 * every card on mount just to print a count. This hook makes the two
 * account-wide `fetchAll*Assignments` calls once and groups them here; the
 * per-guardrail detail (`useGuardrailAssignments`) is then fetched only for
 * the card actually expanded. Counts are keyed by guardrail id; a guardrail
 * with no entry governs nothing.
 */
export function useGuardrailAssignmentCounts(tier: CredentialTier | null, enabled = true) {
  const epoch = useCredentialEpoch();
  return useQuery<GuardrailAssignmentCounts, ApiError>({
    queryKey: queryKeys.guardrailAssignmentCounts(tier, epoch),
    enabled: enabled && tier === 'management',
    queryFn: async ({ signal }) => {
      const [keys, members] = await Promise.all([
        fetchAllKeyAssignments({}, signal),
        fetchAllMemberAssignments({}, signal),
      ]);
      return countGuardrailAssignments(keys.data ?? [], members.data ?? []);
    },
    staleTime: 60_000,
    refetchOnWindowFocus: true,
  });
}

/**
 * The keys and members a guardrail governs.
 *
 * Two requests, and neither is optional: a guardrail with no assignments is a
 * *different policy* from one that governs every key, so a list showing only
 * the policy without saying what it applies to would read as "active for
 * everything" when it is in fact active for nothing.
 *
 * Pass `enabled: false` for a collapsed card: no assignment request fires
 * until the card is expanded (its count comes from
 * `useGuardrailAssignmentCounts` meanwhile). Defaults to enabled, as before.
 */
export function useGuardrailAssignments(
  tier: CredentialTier | null,
  guardrailId: string | null,
  enabled = true
) {
  const epoch = useCredentialEpoch();
  const id = guardrailId ?? '';
  const active = enabled && tier === 'management' && Boolean(guardrailId);
  return {
    keys: useQuery<{ data: KeyAssignment[]; totalCount: number | null }, ApiError>({
      queryKey: queryKeys.guardrailAssignments(tier, id, epoch),
      enabled: active,
      queryFn: ({ signal }) => fetchGuardrailKeyAssignments(guardrailId as string, {}, signal),
      staleTime: 60_000,
      refetchOnWindowFocus: true,
    }),
    members: useQuery<{ data: MemberAssignment[]; totalCount: number | null }, ApiError>({
      queryKey: [...queryKeys.guardrailAssignments(tier, id, epoch), 'members'],
      enabled: active,
      queryFn: ({ signal }) => fetchGuardrailMemberAssignments(guardrailId as string, {}, signal),
      staleTime: 60_000,
      refetchOnWindowFocus: true,
    }),
  };
}

export function useCreateGuardrail(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  return useMutation({
    mutationFn: (input: GuardrailCreateInput) => createGuardrail(input),
    onMutate: () => ({ wipeGeneration: currentWipeGeneration(), epoch }),
    onSuccess: (_data, _variables, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      void client.invalidateQueries({ queryKey: queryKeys.guardrails(tier, context.epoch) });
      void client.invalidateQueries({
        queryKey: queryKeys.guardrailAssignmentCounts(tier, context.epoch),
      });
    },
    onError: (error, _variables, context) => {
      // Ambiguous failure: the policy may already exist live. Invalidate so
      // the committed record surfaces behind the sheet before any retry
      // could mint a duplicate (mirrors `useCreateApiKey`).
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      if (isAmbiguousCreateFailure(error)) {
        void client.invalidateQueries({ queryKey: queryKeys.guardrails(tier, context.epoch) });
        void client.invalidateQueries({
          queryKey: queryKeys.guardrailAssignmentCounts(tier, context.epoch),
        });
      }
    },
  });
}

export function useUpdateGuardrail(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  return useMutation({
    mutationFn: ({ id, input }: { id: string; input: GuardrailUpdateInput }) =>
      updateGuardrail(id, input),
    // Epoch and list key captured at invocation (see `useUpdateApiKey`), so
    // the response is never written under a swapped account's key.
    onMutate: () => ({
      listKey: queryKeys.guardrails(tier, epoch),
      wipeGeneration: currentWipeGeneration(),
      epoch,
    }),
    onSuccess: (updated, { id }, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      // The response is the record: the list shows the edit now, and the
      // invalidation below only confirms it.
      client.setQueryData<{ data: Guardrail[]; totalCount: number | null }>(
        context.listKey,
        (list) =>
          list ? { ...list, data: list.data.map((row) => (row.id === id ? updated : row)) } : list
      );
      void client.invalidateQueries({ queryKey: context.listKey });
    },
  });
}

export function useDeleteGuardrail(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  const invalidate = (atEpoch: number) => {
    void client.invalidateQueries({ queryKey: queryKeys.guardrails(tier, atEpoch) });
    // The bulk counts live under their own root key, so the list invalidation
    // above does not match them — a deleted guardrail's counts would linger
    // until staleTime. Invalidate them here, in the hook layer, beside the
    // list they describe.
    void client.invalidateQueries({ queryKey: queryKeys.guardrailAssignmentCounts(tier, atEpoch) });
  };
  return useMutation({
    mutationFn: (id: string) => deleteGuardrail(id),
    onMutate: () => ({ wipeGeneration: currentWipeGeneration(), epoch }),
    onSuccess: (_data, _variables, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      invalidate(context.epoch);
    },
    onError: (error, _variables, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      if (deleteIsConverged(error)) invalidate(context.epoch);
    },
  });
}

/**
 * The four assignment writes, which differ only in their call.
 *
 * Each invalidates the guardrail list *and* that guardrail's assignment cache,
 * because a reassignment changes which screen a key appears on as much as the
 * guardrail it appears under. Every one of them is idempotent server-side (see
 * `assignKeysToGuardrail`), so an unretried transient failure would leave the
 * user unable to tell whether a containment policy is actually in force.
 */
function useAssignmentMutation(
  tier: CredentialTier | null,
  mutationFn: (input: AssignmentInput) => Promise<unknown>,
  optimistic: AssignmentOptimistic
) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  return useMutation({
    mutationFn,
    /**
     * The assignment list moves with the tap. A chip that says "3 assigned"
     * and a row that appears a round trip later is a toggle that feels
     * broken, and these four writes are idempotent server-side, so a guess
     * that turns out wrong is only ever one refetch from being corrected.
     *
     * A row the app adds carries only the id and the fields the server would
     * echo back as `null`; the real row replaces it when the list is re-read.
     */
    onMutate: async (input) => {
      const wipeGeneration = currentWipeGeneration();
      // Epoch captured at invocation, as in `useUpdateApiKey`: a swap
      // mid-flight must not redirect the restore or the settled
      // invalidations (which key off the closure epoch) at the new account.
      const capturedEpoch = epoch;
      const base = queryKeys.guardrailAssignments(tier, input.guardrailId, capturedEpoch);
      const key = optimistic.kind === 'members' ? [...base, 'members'] : base;
      await client.cancelQueries({ queryKey: key });
      const previous = client.getQueryData<AssignmentList>(key);
      if (previous) client.setQueryData<AssignmentList>(key, optimistic.apply(previous, input.ids));
      return { key, previous, wipeGeneration, epoch: capturedEpoch };
    },
    onError: (_error, _input, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      if (context.previous) client.setQueryData(context.key, context.previous);
    },
    onSettled: (_data, _error, input, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      void client.invalidateQueries({ queryKey: queryKeys.guardrails(tier, context.epoch) });
      void client.invalidateQueries({
        queryKey: queryKeys.guardrailAssignments(tier, input.guardrailId, context.epoch),
      });
      // The bulk counts are their own root key — neither invalidation above
      // matches them, so without this the cards' "N assigned" labels stay
      // stale after every assign/unassign until staleTime.
      void client.invalidateQueries({
        queryKey: queryKeys.guardrailAssignmentCounts(tier, context.epoch),
      });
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

function addKeys(list: AssignmentList, ids: string[]): AssignmentList {
  const rows = list.data as KeyAssignment[];
  const missing = ids.filter((id) => !rows.some((row) => row.key_hash === id));
  const added: KeyAssignment[] = missing.map((key_hash) => ({
    ...nullAssignmentFields,
    key_hash,
    key_name: null,
    key_label: null,
  }));
  return { data: [...rows, ...added], totalCount: shiftTotal(list, added.length) };
}

function removeKeys(list: AssignmentList, ids: string[]): AssignmentList {
  const rows = list.data as KeyAssignment[];
  const kept = rows.filter((row) => !ids.includes(row.key_hash));
  return { data: kept, totalCount: shiftTotal(list, -(rows.length - kept.length)) };
}

function addMembers(list: AssignmentList, ids: string[]): AssignmentList {
  const rows = list.data as MemberAssignment[];
  const missing = ids.filter((id) => !rows.some((row) => row.user_id === id));
  const added: MemberAssignment[] = missing.map((user_id) => ({
    ...nullAssignmentFields,
    user_id,
    organization_id: null,
  }));
  return { data: [...rows, ...added], totalCount: shiftTotal(list, added.length) };
}

function removeMembers(list: AssignmentList, ids: string[]): AssignmentList {
  const rows = list.data as MemberAssignment[];
  const kept = rows.filter((row) => !ids.includes(row.user_id));
  return { data: kept, totalCount: shiftTotal(list, -(rows.length - kept.length)) };
}

export function useAssignKeys(tier: CredentialTier | null) {
  return useAssignmentMutation(
    tier,
    ({ guardrailId, ids }) => assignKeysToGuardrail(guardrailId, ids),
    { kind: 'keys', apply: addKeys }
  );
}

export function useUnassignKeys(tier: CredentialTier | null) {
  return useAssignmentMutation(
    tier,
    ({ guardrailId, ids }) => unassignKeysFromGuardrail(guardrailId, ids),
    { kind: 'keys', apply: removeKeys }
  );
}

export function useAssignMembers(tier: CredentialTier | null) {
  return useAssignmentMutation(
    tier,
    ({ guardrailId, ids }) => assignMembersToGuardrail(guardrailId, ids),
    { kind: 'members', apply: addMembers }
  );
}

export function useUnassignMembers(tier: CredentialTier | null) {
  return useAssignmentMutation(
    tier,
    ({ guardrailId, ids }) => unassignMembersFromGuardrail(guardrailId, ids),
    { kind: 'members', apply: removeMembers }
  );
}

/* -------------------------------------------------- workspace lifecycle -- */

/**
 * The workspace write routes.
 *
 * Each invalidation is epoch-qualified for the same reason the reads are, and
 * each also drops the cache the thing it changed feeds: a rename has to show
 * up on the workspace card, and a slug or default-model change has to show up
 * in the budgets keyed by workspace id.
 */
export function useCreateWorkspace(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  return useMutation({
    mutationFn: (input: CreateWorkspaceInput) => createWorkspace(input),
    onMutate: () => ({ wipeGeneration: currentWipeGeneration(), epoch }),
    onSuccess: (_data, _variables, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      void client.invalidateQueries({ queryKey: ['workspaces', tier ?? 'none', context.epoch] });
    },
  });
}

export function useUpdateWorkspace(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  return useMutation({
    mutationFn: ({ id, input }: { id: string; input: WorkspaceWriteFields }) =>
      updateWorkspace(id, input),
    onMutate: () => ({ wipeGeneration: currentWipeGeneration(), epoch }),
    // Invalidation keys off the **workspace id from the mutation variables**,
    // not off the write body. `WorkspaceWriteFields` is the set of fields the
    // route accepts, and it has no `id` on it — so reading the id from `input`
    // targeted `undefined`, and the budgets entry for the workspace that was
    // just renamed or re-pointed was never refetched. Nothing type-checked
    // because `id` is a legal index signature lookup on a loose type.
    onSuccess: (_data, { id }, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      void client.invalidateQueries({ queryKey: ['workspaces', tier ?? 'none', context.epoch] });
      void client.invalidateQueries({ queryKey: ['workspaces', 'budgets', id] });
    },
  });
}

export function useDeleteWorkspace(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  const invalidate = (atEpoch: number) => {
    void client.invalidateQueries({ queryKey: ['workspaces', tier ?? 'none', atEpoch] });
  };
  return useMutation({
    mutationFn: ({ id, isDefault }: { id: string; isDefault?: boolean }) =>
      deleteWorkspace(id, { isDefault }),
    onMutate: () => ({ wipeGeneration: currentWipeGeneration(), epoch }),
    onSuccess: (_data, _variables, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      invalidate(context.epoch);
    },
    onError: (error, _variables, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      if (deleteIsConverged(error)) invalidate(context.epoch);
    },
  });
}

export function useWorkspaceMembers(
  tier: CredentialTier | null,
  workspaceId: string | null,
  enabled = true
) {
  const epoch = useCredentialEpoch();
  return useQuery<{ data: OrganizationMember[]; totalCount: number | null }, ApiError>({
    queryKey: ['workspaces', workspaceId ?? '', 'members', tier ?? 'none', epoch],
    enabled: enabled && tier === 'management' && Boolean(workspaceId),
    queryFn: ({ signal }) => fetchWorkspaceMembers(workspaceId as string, {}, signal),
    staleTime: 60_000,
    refetchOnWindowFocus: true,
  });
}

export function useAddWorkspaceMembers(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  return useMutation({
    mutationFn: ({ id, userIds }: { id: string; userIds: string[] }) =>
      addWorkspaceMembers(id, userIds),
    onMutate: () => ({ wipeGeneration: currentWipeGeneration(), epoch }),
    onSuccess: (_data, input, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      void client.invalidateQueries({ queryKey: ['workspaces', input.id, 'members'] });
      void client.invalidateQueries({
        queryKey: queryKeys.organizationMembers(tier, context.epoch),
      });
    },
  });
}

export function useRemoveWorkspaceMembers(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  return useMutation({
    mutationFn: ({ id, userIds }: { id: string; userIds: string[] }) =>
      removeWorkspaceMembers(id, userIds),
    onMutate: () => ({ wipeGeneration: currentWipeGeneration(), epoch }),
    onSuccess: (_data, input, context) => {
      if (
        !context ||
        !isWipeGenerationCurrent(context.wipeGeneration) ||
        !isEpochCurrent(context.epoch)
      )
        return;
      void client.invalidateQueries({ queryKey: ['workspaces', input.id, 'members'] });
      void client.invalidateQueries({
        queryKey: queryKeys.organizationMembers(tier, context.epoch),
      });
    },
  });
}

/* ------------------------------------------------------------ helpers -- */

export type { AnalyticsRow };
