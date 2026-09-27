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
 *   - Analytics are stale-while-revalidate with a long window: usage numbers
 *     change slowly, and a dashboard that refetches on every focus fight is a
 *     dashboard that burns the user's rate limit and flickers while they read.
 *   - Mutations that change server state (key create/edit/delete) invalidate
 *     the list rather than optimistically rewriting it, because the server
 *     computes `limit_remaining` and `usage` itself and a wrong optimistic
 *     value on a spend cap is worse than a brief stale row.
 */

import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationResult,
  type UseQueryResult,
} from '@tanstack/react-query';

import { toApiError, type ApiError } from '../lib/api/errors';
import {
  analyticsRows,
  createApiKey,
  deleteApiKey,
  fetchActivity,
  fetchAnalyticsMeta,
  fetchApiKeys,
  fetchCredits,
  fetchGeneration,
  fetchGenerationContent,
  fetchKeyInfo,
  fetchModel,
  fetchModelEndpoints,
  fetchModels,
  fetchUserModels,
  queryAnalytics,
  updateApiKey,
  type AnalyticsQueryInput,
  type KeyMutationInput,
} from '../lib/api/openrouter';
import type {
  ActivityItem,
  AnalyticsMeta,
  AnalyticsRow,
  ApiKey as ApiKeyRecord,
  Generation,
  GenerationContent,
  Model,
  ModelEndpoint,
} from '../lib/api/schemas';
import type { CredentialTier } from '../lib/storage/vault';
import { buildTimeRange, toApiTimestamp, type RangeKey, type TimeRange } from '../lib/format/dates';

export const queryKeys = {
  keyInfo: (tier: CredentialTier | null) => ['key', 'info', tier ?? 'none'] as const,
  credits: (tier: CredentialTier | null) => ['credits', tier ?? 'none'] as const,
  analyticsMeta: (tier: CredentialTier | null) => ['analytics', 'meta', tier ?? 'none'] as const,
  analytics: (tier: CredentialTier | null, range: RangeKey, fingerprint: string) =>
    ['analytics', 'query', tier ?? 'none', range, fingerprint] as const,
  activity: (tier: CredentialTier | null) => ['activity', tier ?? 'none'] as const,
  models: () => ['models', 'public'] as const,
  userModels: (tier: CredentialTier | null) => ['models', 'user', tier ?? 'none'] as const,
  model: (id: string) => ['model', id] as const,
  modelEndpoints: (id: string) => ['model', id, 'endpoints'] as const,
  generation: (id: string) => ['generation', id] as const,
  generationContent: (id: string) => ['generation', id, 'content'] as const,
  apiKeys: (tier: CredentialTier | null) => ['keys', 'list', tier ?? 'none'] as const,
};

/* ------------------------------------------------------------ key info -- */

/** `GET /api/v1/key`. Both tiers. Also the app's connection check. */
export function useKeyInfo(tier: CredentialTier | null, enabled = true) {
  return useQuery<Awaited<ReturnType<typeof fetchKeyInfo>>, ApiError>({
    queryKey: queryKeys.keyInfo(tier),
    enabled,
    queryFn: ({ signal }) => fetchKeyInfo(signal),
    staleTime: 60_000,
    retry: (failureCount, error) => {
      const e = error as ApiError;
      return failureCount < 2 && e.kind !== 'unauthorized' && e.kind !== 'forbidden_management_key';
    },
  });
}

/* ------------------------------------------------------------- credits -- */

/** `GET /api/v1/credits`. Management key only. */
export function useCredits(tier: CredentialTier | null, enabled = true) {
  return useQuery<Awaited<ReturnType<typeof fetchCredits>>, ApiError>({
    queryKey: queryKeys.credits(tier),
    enabled: enabled && tier === 'management',
    queryFn: ({ signal }) => fetchCredits(signal),
    staleTime: 120_000,
  });
}

/* ----------------------------------------------------------- analytics -- */

/** `GET /api/v1/analytics/meta`. Cached for a day — it changes rarely. */
export function useAnalyticsMeta(tier: CredentialTier | null, enabled = true) {
  return useQuery<AnalyticsMeta, ApiError>({
    queryKey: queryKeys.analyticsMeta(tier),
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

/** Stable identity for a query, so identical requests share one cache entry. */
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
  const fingerprint = analyticsFingerprint({ ...rest, timeRange: explicitRange });
  const timeRange = explicitRange ?? buildTimeRange(range);

  return useQuery<{ rows: AnalyticsRow[]; truncated: boolean; rowCount: number }, ApiError>({
    queryKey: queryKeys.analytics(tier, range, fingerprint),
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
  return useQuery<ActivityItem[], ApiError>({
    queryKey: queryKeys.activity(tier),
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
  return useQuery<Model[], ApiError>({
    queryKey: queryKeys.userModels(tier),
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
  return useQuery<Generation, ApiError>({
    queryKey: queryKeys.generation(id ?? ''),
    enabled: Boolean(id),
    queryFn: ({ signal }) => fetchGeneration(id as string, signal),
    staleTime: 10 * 60_000,
    // A generation id is immutable once written, but a fresh one can be briefly
    // unavailable, so a single retry is worth it.
    retry: 1,
  });
}

export function useGenerationContent(id: string | null) {
  return useQuery<GenerationContent, ApiError>({
    queryKey: queryKeys.generationContent(id ?? ''),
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
  return useQuery<ApiKeyRecord[], ApiError>({
    queryKey: queryKeys.apiKeys(tier),
    enabled: enabled && tier === 'management',
    // includeDisabled: a disabled key drops out of the default listing, and a
    // key the user disabled silently vanishing is how they lose track of it.
    queryFn: ({ signal }) => fetchApiKeys({ includeDisabled: true }, signal),
    staleTime: 30_000,
  });
}

export function useCreateApiKey(tier: CredentialTier | null) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: KeyMutationInput) => createApiKey(input),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: queryKeys.apiKeys(tier) });
    },
  });
}

export function useUpdateApiKey(tier: CredentialTier | null) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ hash, input }: { hash: string; input: KeyMutationInput }) =>
      updateApiKey(hash, input),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: queryKeys.apiKeys(tier) });
    },
  });
}

export function useDeleteApiKey(tier: CredentialTier | null) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (hash: string) => deleteApiKey(hash),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: queryKeys.apiKeys(tier) });
    },
  });
}

/* ------------------------------------------------------------ helpers -- */

export type { AnalyticsRow };
