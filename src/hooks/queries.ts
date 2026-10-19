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

import { useMemo } from 'react';
import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';

import { ApiError, toApiError } from '../lib/api/errors';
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
import { buildProviderIconMap, type ProviderIconMap } from '../lib/catalog/vendorLogos';
import { buildTimeRange, toApiTimestamp, type RangeKey, type TimeRange } from '../lib/format/dates';
import type { CredentialTier } from '../lib/storage/vault';
import { useCredentialEpoch } from '../state/credential';
import { queryKeys } from './queryKeys';

export { queryKeys } from './queryKeys';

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
 * Whether a failed query is worth replaying.
 *
 * The root layout's client default answers this too, but it is a *default*: a
 * query that sets its own `retry` replaces the whole predicate, not just the
 * count. `useGeneration` set `retry: 1`, which replays everything — a 404 for a
 * generation id the account never had, a 403 because I/O logging was off, a 400
 * because the id was malformed — against a request whose answer cannot change.
 * So the predicate is stated once, here, and a query that opts into retrying
 * opts into *this* rather than into "everything".
 *
 * Replaying is not free: each replay is a request against a metered API, and a
 * 429 that arrived carrying `Retry-After` is the server naming a window the
 * inner client already promised not to replay inside.
 */
export function isWorthRetrying(error: unknown): boolean {
  const apiError = error instanceof ApiError ? error : toApiError(error);
  // A cancellation is a fact about this app's lifecycle, not a failure.
  if (apiError.kind === 'cancelled') return false;
  // The answer is a property of the credential, not of the moment.
  if (apiError.kind === 'unauthorized') return false;
  if (apiError.kind === 'forbidden' || apiError.kind === 'forbidden_management_key') return false;
  if (apiError.kind === 'not_found') return false;
  if (apiError.kind === 'insufficient_credits') return false;
  // A refused request will be refused identically.
  if (apiError.kind === 'bad_request' || apiError.kind === 'parse') return false;
  // A rate limit the server has already told us to wait out.
  if (apiError.kind === 'rate_limited' && apiError.retryAfterMs !== undefined) return false;
  // A spent deadline is spent. The inner client already declined to replay a
  // request whose per-attempt deadline ran out — replaying it here would put
  // `timeoutMs` in front of the user once per attempt (20 s × 3 with backoff,
  // so a stalled network reads as a minute of spinner), which is exactly what
  // that decision exists to prevent. This predicate is the *only* place that
  // knows it, because a query that sets its own `retry` replaces the root
  // client's default rather than merging with it.
  if (apiError.kind === 'timeout') return false;
  return apiError.shouldAutoRetry;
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
  return useQuery<Awaited<ReturnType<typeof fetchKeyInfo>>, ApiError>({
    queryKey: queryKeys.keyInfo(tier, epoch),
    enabled,
    queryFn: ({ signal }) => fetchKeyInfo(signal),
    // `staleTime` deliberately *at* the interval, not above it. A longer window
    // lets the interval's first ticks pass against a cache entry the query
    // itself considers fresh, so the cadence the spec asked for and the cadence
    // the user experiences are not the same number.
    staleTime: REFETCH_INTERVALS.live,
    refetchInterval: REFETCH_INTERVALS.live,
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
}

/* ------------------------------------------------------------- credits -- */

/** `GET /api/v1/credits`. Management key only. */
export function useCredits(tier: CredentialTier | null, enabled = true) {
  const epoch = useCredentialEpoch();
  return useQuery<Awaited<ReturnType<typeof fetchCredits>>, ApiError>({
    queryKey: queryKeys.credits(tier, epoch),
    enabled: enabled && tier === 'management',
    queryFn: ({ signal }) => fetchCredits(signal),
    // At the interval, for the same reason as `/key` above.
    staleTime: REFETCH_INTERVALS.credits,
    refetchInterval: REFETCH_INTERVALS.credits,
    refetchOnWindowFocus: true,
  });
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
  });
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
  // One range object for both the request and the chart's bucket grid. If the
  // two were built separately they would differ by the elapsed milliseconds on
  // every range change, and the chart would plot a grid the query never asked
  // for.
  // Derived ranges are memoised on the selection. This is load-bearing, not
  // an optimisation: the fingerprint below embeds the window's ISO
  // timestamps, and `buildTimeRange` reads the clock. Building it inline
  // would hand the query a *new cache key on every render*, which makes
  // react-query treat every render as a cache miss and refetch forever. Every
  // current call site passes a memoised `timeRange` — this closes the trap for
  // the next one.
  const derivedRange = useMemo(() => buildTimeRange(range), [range]);
  const timeRange = explicitRange ?? derivedRange;
  // Not memoised, deliberately. The inputs are caller-supplied arrays, so a
  // memo keyed on their identity would miss on every render anyway — wrapping
  // this in a `useMemo` would look like a fix and change nothing. What it
  // serialises is five short fields, which is not a cost worth optimising
  // around; the render path's real cost is the chart's SVG geometry, and that
  // is memoised where its inputs *are* stable (see the `chartTimestamps` /
  // `chartValues` memos on both analytics screens).
  const fingerprint = analyticsFingerprint({ ...rest, timeRange: explicitRange });
  // Part of the query's identity, not just its body: a ranked request and a
  // bucketed one over identical metrics and dimensions are two different
  // requests, and sharing a cache entry would serve one shape for the other.
  const granularityKey = granular ? timeRange.granularity : 'none';

  return useQuery<{ rows: AnalyticsRow[]; truncated: boolean; rowCount: number }, ApiError>({
    queryKey: queryKeys.analytics(tier, `${range}:${granularityKey}`, fingerprint, epoch),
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
    refetchInterval: REFETCH_INTERVALS.live,
    refetchOnWindowFocus: true,
  });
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
    retry: false,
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
    // One retry is still worth it here — a generation id is immutable once
    // written, but a freshly-issued one can be briefly unavailable — but only
    // for a failure a retry could actually fix. The old `retry: 1` was a
    // *count*, and a count replaces the client's predicate wholesale, so it
    // replayed 404s ("this id is not on your account"), 403s (I/O logging was
    // off), 400s and cancellations too. Each of those is a request against a
    // metered API whose answer cannot have changed.
    retry: (failureCount, error) => failureCount < 1 && isWorthRetrying(error),
  });
}

export function useGenerationContent(id: string | null) {
  const epoch = useCredentialEpoch();
  return useQuery<GenerationContent, ApiError>({
    queryKey: queryKeys.generationContent(id ?? '', epoch),
    enabled: Boolean(id),
    queryFn: ({ signal }) => fetchGenerationContent(id as string, signal),
    staleTime: 10 * 60_000,
    // Content is only stored when I/O logging was on at generation time, so a
    // 404/403 is an expected outcome and must not be retried.
    retry: false,
  });
}

/* ----------------------------------------------------------------- keys -- */

export function useApiKeys(tier: CredentialTier | null, enabled = true) {
  const epoch = useCredentialEpoch();
  return useQuery<ApiKeyRecord[], ApiError>({
    queryKey: queryKeys.apiKeys(tier, epoch),
    enabled: enabled && tier === 'management',
    // includeDisabled: a disabled key drops out of the default listing, and a
    // key the user disabled silently vanishing is how they lose track of it.
    queryFn: ({ signal }) => fetchApiKeys({ includeDisabled: true }, signal),
    staleTime: 30_000,
    // Spec §5.3's 5-minute cadence on the key list, which had a constant named
    // for it and no caller: without an interval a keys screen left open never
    // re-reads, so a key created or disabled from another device stays invisible
    // for as long as the tab is up.
    refetchInterval: REFETCH_INTERVALS.keyList,
    refetchOnWindowFocus: true,
  });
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
    onSuccess: (created) => {
      // Hook-level rather than per-call `mutate` options: those only fire while
      // an observer is attached, so a sheet that unmounts mid-flight would
      // strand the response — and with it the only copy of the secret.
      options?.onCreated?.(created);
      void client.invalidateQueries({ queryKey: queryKeys.apiKeys(tier, epoch) });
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
  const listKey = queryKeys.apiKeys(tier, epoch);
  return useMutation({
    mutationFn: ({ hash, input }: { hash: string; input: KeyUpdateInput }) =>
      updateApiKey(hash, input),
    onMutate: async ({ hash, input }) => {
      const oneKey = queryKeys.apiKey(hash, tier, epoch);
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
      return { previousList, previousOne, oneKey };
    },
    onError: (_error, _variables, context) => {
      if (!context) return;
      if (context.previousList) client.setQueryData(listKey, context.previousList);
      if (context.previousOne) client.setQueryData(context.oneKey, context.previousOne);
    },
    onSuccess: (updated, { hash }) => {
      // The server's own record, including the recomputed cap fields.
      const oneKey = queryKeys.apiKey(hash, tier, epoch);
      client.setQueryData<ApiKeyRecord>(oneKey, updated);
      client.setQueryData<ApiKeyRecord[]>(listKey, (list) =>
        list?.map((record) => (record.hash === hash ? updated : record))
      );
    },
    onSettled: (_data, _error, { hash }) => {
      void client.invalidateQueries({ queryKey: listKey });
      void client.invalidateQueries({ queryKey: queryKeys.apiKey(hash, tier, epoch) });
    },
  });
}

export function useDeleteApiKey(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  const invalidate = (hash: string) => {
    void client.invalidateQueries({ queryKey: queryKeys.apiKeys(tier, epoch) });
    // The single-key entry beside it: a detail screen still open on the deleted
    // hash must stop answering from a cache of a key that is gone.
    void client.invalidateQueries({ queryKey: queryKeys.apiKey(hash, tier, epoch) });
  };
  return useMutation({
    mutationFn: (hash: string) => deleteApiKey(hash),
    onSuccess: (_data, hash) => invalidate(hash),
    // A delete that answers 404 has converged — the key the user asked to
    // remove is not there. Without this the list keeps the row and, on the
    // connected key, the app keeps using a credential the account has already
    // dropped.
    onError: (error, hash) => {
      if (deleteIsConverged(error)) invalidate(hash);
    },
  });
}

/* ----------------------------------------------------------------- byok -- */

export function useByokCredentials(tier: CredentialTier | null, enabled = true) {
  // The epoch is not optional here. Two management keys for two accounts
  // produce byte-identical cache keys, so without it a key swap would serve
  // the previous account's upstream provider credentials with no network call.
  const epoch = useCredentialEpoch();
  return useQuery<{ data: ByokCredential[]; totalCount: number }, ApiError>({
    queryKey: ['byok', tier ?? 'none', epoch],
    enabled: enabled && tier === 'management',
    queryFn: ({ signal }) => fetchByokCredentials({}, signal),
    staleTime: 60_000,
  });
}

export function useCreateByokCredential(tier: CredentialTier | null) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateByokInput) => createByokCredential(input),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['byok', tier ?? 'none'] });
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
  const listKey = ['byok', tier ?? 'none', epoch] as const;
  type ByokList = { data: ByokCredential[]; totalCount: number };
  return useMutation({
    mutationFn: ({ id, input }: { id: string; input: ByokUpdateInput }) =>
      updateByokCredential(id, input),
    onMutate: async ({ id, input }) => {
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
      return { previous };
    },
    onError: (_error, _variables, context) => {
      if (context?.previous) client.setQueryData(listKey, context.previous);
    },
    onSuccess: (updated, { id }) => {
      client.setQueryData<ByokList>(listKey, (list) =>
        list ? { ...list, data: list.data.map((row) => (row.id === id ? updated : row)) } : list
      );
    },
    onSettled: () => {
      void client.invalidateQueries({ queryKey: ['byok', tier ?? 'none'] });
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
    onSuccess: invalidate,
    onError: (error) => {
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
 * `fetchOrganizationMembers` narrows the response to the array, so the
 * `total_count` the schema also accepts is not reachable from here. The
 * consuming screen therefore labels its count as *what the API returned*
 * rather than a total, so a paged response can never be presented as the
 * complete roster. Lifting the field through the endpoint function is a
 * one-line change in the API layer; it is not made here because that file is
 * the API layer's contract, not a consumer's. The route *is* offset/limit
 * paged, so the distinction is real rather than defensive.
 */
export function useOrganizationMembers(tier: CredentialTier | null, enabled = true) {
  const epoch = useCredentialEpoch();
  return useQuery<OrganizationMember[], ApiError>({
    // Credential-scoped, and more sharply than most: two Management keys for
    // two organizations produce byte-identical keys, so without the epoch a
    // key swap would serve the previous organization's roster — other people's
    // email addresses — with no network call at all.
    queryKey: queryKeys.organizationMembers(tier, epoch),
    enabled: enabled && tier === 'management',
    queryFn: ({ signal }) => fetchOrganizationMembers(signal),
    staleTime: 5 * 60_000,
  });
}

/* ----------------------------------------------------------- workspaces -- */

export function useWorkspaces(tier: CredentialTier | null, enabled = true) {
  // Same reason as useByokCredentials: workspaces belong to an account, and two
  // management keys for two accounts collide on the tier alone.
  const epoch = useCredentialEpoch();
  return useQuery<Workspace[], ApiError>({
    queryKey: ['workspaces', tier ?? 'none', epoch],
    enabled: enabled && tier === 'management',
    queryFn: ({ signal }) => fetchWorkspaces(signal),
    staleTime: 5 * 60_000,
  });
}

export function useWorkspaceBudgets(tier: CredentialTier | null, workspaceId: string | null) {
  const epoch = useCredentialEpoch();
  return useQuery<WorkspaceBudget[], ApiError>({
    queryKey: ['workspaces', 'budgets', workspaceId ?? '', epoch],
    enabled: Boolean(workspaceId) && tier === 'management',
    queryFn: ({ signal }) => fetchWorkspaceBudgets(workspaceId as string, signal),
    staleTime: 60_000,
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
    onSuccess: (_data, input) => {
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
  return useMutation({
    mutationFn: (input: { workspaceId: string; interval: BudgetInterval }) =>
      deleteWorkspaceBudget(input.workspaceId, input.interval),
    onSuccess: (_data, input) => {
      void client.invalidateQueries({ queryKey: ['workspaces', 'budgets', input.workspaceId] });
      void client.invalidateQueries({ queryKey: ['workspaces', tier ?? 'none'] });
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
  return useQuery<{ data: Guardrail[]; totalCount: number }, ApiError>({
    queryKey: queryKeys.guardrails(tier, epoch),
    enabled: enabled && tier === 'management',
    queryFn: ({ signal }) => fetchGuardrails({}, signal),
    staleTime: 60_000,
  });
}

/**
 * The keys and members a guardrail governs.
 *
 * Two requests, and neither is optional: a guardrail with no assignments is a
 * *different policy* from one that governs every key, so a list showing only
 * the policy without saying what it applies to would read as "active for
 * everything" when it is in fact active for nothing.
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
    keys: useQuery<{ data: KeyAssignment[]; totalCount: number }, ApiError>({
      queryKey: queryKeys.guardrailAssignments(tier, id, epoch),
      enabled: active,
      queryFn: ({ signal }) => fetchGuardrailKeyAssignments(guardrailId as string, {}, signal),
      staleTime: 60_000,
    }),
    members: useQuery<{ data: MemberAssignment[]; totalCount: number }, ApiError>({
      queryKey: [...queryKeys.guardrailAssignments(tier, id, epoch), 'members'],
      enabled: active,
      queryFn: ({ signal }) => fetchGuardrailMemberAssignments(guardrailId as string, {}, signal),
      staleTime: 60_000,
    }),
  };
}

export function useCreateGuardrail(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  return useMutation({
    mutationFn: (input: GuardrailCreateInput) => createGuardrail(input),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: queryKeys.guardrails(tier, epoch) });
    },
  });
}

export function useUpdateGuardrail(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  const listKey = queryKeys.guardrails(tier, epoch);
  return useMutation({
    mutationFn: ({ id, input }: { id: string; input: GuardrailUpdateInput }) =>
      updateGuardrail(id, input),
    onSuccess: (updated, { id }) => {
      // The response is the record: the list shows the edit now, and the
      // invalidation below only confirms it.
      client.setQueryData<{ data: Guardrail[]; totalCount: number }>(listKey, (list) =>
        list ? { ...list, data: list.data.map((row) => (row.id === id ? updated : row)) } : list
      );
      void client.invalidateQueries({ queryKey: listKey });
    },
  });
}

export function useDeleteGuardrail(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  const invalidate = () => {
    void client.invalidateQueries({ queryKey: queryKeys.guardrails(tier, epoch) });
  };
  return useMutation({
    mutationFn: (id: string) => deleteGuardrail(id),
    onSuccess: invalidate,
    onError: (error) => {
      if (deleteIsConverged(error)) invalidate();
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
      const base = queryKeys.guardrailAssignments(tier, input.guardrailId, epoch);
      const key = optimistic.kind === 'members' ? [...base, 'members'] : base;
      await client.cancelQueries({ queryKey: key });
      const previous = client.getQueryData<AssignmentList>(key);
      if (previous) client.setQueryData<AssignmentList>(key, optimistic.apply(previous, input.ids));
      return { key, previous };
    },
    onError: (_error, _input, context) => {
      if (context?.previous) client.setQueryData(context.key, context.previous);
    },
    onSettled: (_data, _error, input) => {
      void client.invalidateQueries({ queryKey: queryKeys.guardrails(tier, epoch) });
      void client.invalidateQueries({
        queryKey: queryKeys.guardrailAssignments(tier, input.guardrailId, epoch),
      });
    },
  });
}

interface AssignmentInput {
  guardrailId: string;
  ids: string[];
}

type AssignmentList =
  { data: KeyAssignment[]; totalCount: number } | { data: MemberAssignment[]; totalCount: number };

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

function addKeys(list: AssignmentList, ids: string[]): AssignmentList {
  const rows = list.data as KeyAssignment[];
  const missing = ids.filter((id) => !rows.some((row) => row.key_hash === id));
  const added: KeyAssignment[] = missing.map((key_hash) => ({
    ...nullAssignmentFields,
    key_hash,
    key_name: null,
    key_label: null,
  }));
  return { data: [...rows, ...added], totalCount: list.totalCount + added.length };
}

function removeKeys(list: AssignmentList, ids: string[]): AssignmentList {
  const rows = list.data as KeyAssignment[];
  const kept = rows.filter((row) => !ids.includes(row.key_hash));
  return { data: kept, totalCount: Math.max(0, list.totalCount - (rows.length - kept.length)) };
}

function addMembers(list: AssignmentList, ids: string[]): AssignmentList {
  const rows = list.data as MemberAssignment[];
  const missing = ids.filter((id) => !rows.some((row) => row.user_id === id));
  const added: MemberAssignment[] = missing.map((user_id) => ({
    ...nullAssignmentFields,
    user_id,
    organization_id: null,
  }));
  return { data: [...rows, ...added], totalCount: list.totalCount + added.length };
}

function removeMembers(list: AssignmentList, ids: string[]): AssignmentList {
  const rows = list.data as MemberAssignment[];
  const kept = rows.filter((row) => !ids.includes(row.user_id));
  return { data: kept, totalCount: Math.max(0, list.totalCount - (rows.length - kept.length)) };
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
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['workspaces', tier ?? 'none', epoch] });
    },
  });
}

export function useUpdateWorkspace(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  return useMutation({
    mutationFn: ({ id, input }: { id: string; input: WorkspaceWriteFields }) =>
      updateWorkspace(id, input),
    // Invalidation keys off the **workspace id from the mutation variables**,
    // not off the write body. `WorkspaceWriteFields` is the set of fields the
    // route accepts, and it has no `id` on it — so reading the id from `input`
    // targeted `undefined`, and the budgets entry for the workspace that was
    // just renamed or re-pointed was never refetched. Nothing type-checked
    // because `id` is a legal index signature lookup on a loose type.
    onSuccess: (_data, { id }) => {
      void client.invalidateQueries({ queryKey: ['workspaces', tier ?? 'none', epoch] });
      void client.invalidateQueries({ queryKey: ['workspaces', 'budgets', id] });
    },
  });
}

export function useDeleteWorkspace(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  const invalidate = () => {
    void client.invalidateQueries({ queryKey: ['workspaces', tier ?? 'none', epoch] });
  };
  return useMutation({
    mutationFn: ({ id, isDefault }: { id: string; isDefault?: boolean }) =>
      deleteWorkspace(id, { isDefault }),
    onSuccess: invalidate,
    onError: (error) => {
      if (deleteIsConverged(error)) invalidate();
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
  });
}

export function useAddWorkspaceMembers(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  return useMutation({
    mutationFn: ({ id, userIds }: { id: string; userIds: string[] }) =>
      addWorkspaceMembers(id, userIds),
    onSuccess: (_data, input) => {
      void client.invalidateQueries({ queryKey: ['workspaces', input.id, 'members'] });
      void client.invalidateQueries({ queryKey: queryKeys.organizationMembers(tier, epoch) });
    },
  });
}

export function useRemoveWorkspaceMembers(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  return useMutation({
    mutationFn: ({ id, userIds }: { id: string; userIds: string[] }) =>
      removeWorkspaceMembers(id, userIds),
    onSuccess: (_data, input) => {
      void client.invalidateQueries({ queryKey: ['workspaces', input.id, 'members'] });
      void client.invalidateQueries({ queryKey: queryKeys.organizationMembers(tier, epoch) });
    },
  });
}

/* ------------------------------------------------------------ helpers -- */

export type { AnalyticsRow };
