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

import type { ApiError } from '../lib/api/errors';
import {
  analyticsRows,
  createApiKey,
  createByokCredential,
  deleteApiKey,
  deleteByokCredential,
  fetchActivity,
  fetchByokCredentials,
  fetchWorkspaceBudgets,
  fetchWorkspaces,
  updateByokCredential,
  upsertWorkspaceBudget,
  fetchAnalyticsMeta,
  fetchApiKeys,
  fetchCredits,
  fetchGeneration,
  fetchGenerationContent,
  fetchKeyInfo,
  fetchModel,
  fetchModelEndpoints,
  fetchModels,
  fetchOrganizationMembers,
  fetchUserModels,
  queryAnalytics,
  updateApiKey,
  type AnalyticsQueryInput,
  type CreateByokInput,
  type KeyMutationInput,
} from '../lib/api/openrouter';
import type {
  ActivityItem,
  AnalyticsMeta,
  AnalyticsRow,
  ApiKey as ApiKeyRecord,
  ByokCredential,
  CreatedApiKey,
  Generation,
  GenerationContent,
  Model,
  ModelEndpoint,
  OrganizationMember,
  Workspace,
  WorkspaceBudget,
} from '../lib/api/schemas';
import { buildTimeRange, toApiTimestamp, type RangeKey, type TimeRange } from '../lib/format/dates';
import type { CredentialTier } from '../lib/storage/vault';
import { useCredentialEpoch } from '../state/credential';

export const queryKeys = {
  // `epoch` is the credential-identity discriminator. It is the last element of
  // every credential-scoped key — including the invalidation prefixes below,
  // which match by prefix, so a stale prefix would silently not match.
  keyInfo: (tier: CredentialTier | null, epoch: number) =>
    ['key', 'info', tier ?? 'none', epoch] as const,
  credits: (tier: CredentialTier | null, epoch: number) =>
    ['credits', tier ?? 'none', epoch] as const,
  analyticsMeta: (tier: CredentialTier | null, epoch: number) =>
    ['analytics', 'meta', tier ?? 'none', epoch] as const,
  analytics: (tier: CredentialTier | null, range: RangeKey, fingerprint: string, epoch: number) =>
    ['analytics', 'query', tier ?? 'none', range, fingerprint, epoch] as const,
  activity: (tier: CredentialTier | null, epoch: number) =>
    ['activity', tier ?? 'none', epoch] as const,
  models: () => ['models', 'public'] as const,
  userModels: (tier: CredentialTier | null, epoch: number) =>
    ['models', 'user', tier ?? 'none', epoch] as const,
  model: (id: string) => ['model', id] as const,
  modelEndpoints: (id: string) => ['model', id, 'endpoints'] as const,
  generation: (id: string, epoch: number) => ['generation', id, epoch] as const,
  generationContent: (id: string, epoch: number) => ['generation', id, 'content', epoch] as const,
  apiKeys: (tier: CredentialTier | null, epoch: number) =>
    ['keys', 'list', tier ?? 'none', epoch] as const,
  organizationMembers: (tier: CredentialTier | null, epoch: number) =>
    ['organization', 'members', tier ?? 'none', epoch] as const,
};

/* ------------------------------------------------------------ key info -- */

/** `GET /api/v1/key`. Both tiers. Also the app's connection check. */
export function useKeyInfo(tier: CredentialTier | null, enabled = true) {
  const epoch = useCredentialEpoch();
  return useQuery<Awaited<ReturnType<typeof fetchKeyInfo>>, ApiError>({
    queryKey: queryKeys.keyInfo(tier, epoch),
    enabled,
    queryFn: ({ signal }) => fetchKeyInfo(signal),
    staleTime: 60_000,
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
    staleTime: 120_000,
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
  const { tier, range, timeRange: explicitRange, enabled = true, ...rest } = options;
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

  return useQuery<{ rows: AnalyticsRow[]; truncated: boolean; rowCount: number }, ApiError>({
    queryKey: queryKeys.analytics(tier, range, fingerprint, epoch),
    enabled: enabled && tier === 'management',
    queryFn: async ({ signal }) => {
      const response = await queryAnalytics(
        {
          metrics: rest.metrics,
          dimensions: rest.dimensions,
          orderBy: rest.orderBy,
          groupLimit: rest.groupLimit,
          limit: rest.limit,
          timeRange: { start: toApiTimestamp(timeRange.start), end: toApiTimestamp(timeRange.end) },
          granularity: timeRange.granularity,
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
    staleTime: 5 * 60_000,
  });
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

export function useModel(modelId: string | null) {
  return useQuery<Model, ApiError>({
    queryKey: queryKeys.model(modelId ?? ''),
    enabled: Boolean(modelId),
    queryFn: ({ signal }) => fetchModel(modelId as string, signal),
    staleTime: 60 * 60_000,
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
    // A generation id is immutable once written, but a fresh one can be briefly
    // unavailable, so a single retry is worth it.
    retry: 1,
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
    mutationFn: (input: KeyMutationInput) => createApiKey(input),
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

export function useUpdateApiKey(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  return useMutation({
    mutationFn: ({ hash, input }: { hash: string; input: KeyMutationInput }) =>
      updateApiKey(hash, input),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: queryKeys.apiKeys(tier, epoch) });
    },
  });
}

export function useDeleteApiKey(tier: CredentialTier | null) {
  const client = useQueryClient();
  const epoch = useCredentialEpoch();
  return useMutation({
    mutationFn: (hash: string) => deleteApiKey(hash),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: queryKeys.apiKeys(tier, epoch) });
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

export function useUpdateByokCredential(tier: CredentialTier | null) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      input,
    }: {
      id: string;
      input: Partial<Omit<CreateByokInput, 'provider'>>;
    }) => updateByokCredential(id, input),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['byok', tier ?? 'none'] });
    },
  });
}

export function useDeleteByokCredential(tier: CredentialTier | null) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => deleteByokCredential(id),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['byok', tier ?? 'none'] });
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
 * the API layer's contract, not a consumer's.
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

/* ------------------------------------------------------------ helpers -- */

export type { AnalyticsRow };
