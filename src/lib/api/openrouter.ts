/**
 * Typed OpenRouter endpoint functions.
 *
 * One function per route. Every function that requires a Management key says
 * so in its doc comment, because the tier split is the single most surprising
 * thing about this API: a Management key is an *account-admin* credential that
 * explicitly cannot run inference, and a regular key is an *inference*
 * credential that cannot read your balance. Screens gate on `lib/api/capabilities.ts`
 * rather than discovering this via a 403 at runtime.
 */

import { request, requestTyped } from './client';
import { ApiError } from './errors';
import {
  activitySchema,
  analyticsMetaSchema,
  analyticsQuerySchema,
  apiKeyListSchema,
  apiKeySchema,
  createdApiKeySchema,
  creditsSchema,
  generationContentSchema,
  generationSchema,
  keyInfoSchema,
  modelEndpointListSchema,
  modelListSchema,
  modelSchema,
  normalizeOAuthExchange,
  type ActivityItem,
  type AnalyticsMeta,
  type AnalyticsQueryResponse,
  type AnalyticsRow,
  type ApiKey,
  type CreatedApiKey,
  type Credits,
  type Generation,
  type GenerationContent,
  type KeyInfo,
  type Model,
  type ModelEndpoint,
} from './schemas';

/* --------------------------------------------------------- key / account -- */

/**
 * `GET /api/v1/key` — the only route that works with both credential classes,
 * and therefore how the app discovers which one it holds. Never returns the raw
 * key, only a redacted `label`.
 */
export async function fetchKeyInfo(signal?: AbortSignal): Promise<KeyInfo> {
  const res = await requestTyped({ path: '/key', signal }, keyInfoSchema);
  return res.data;
}

/** `GET /api/v1/credits` — **Management key required.** Account balance. */
export async function fetchCredits(signal?: AbortSignal): Promise<Credits> {
  const res = await requestTyped({ path: '/credits', signal }, creditsSchema);
  return res.data;
}

/* ------------------------------------------------------------- analytics -- */

/** `GET /api/v1/analytics/meta` — **Management key required.** */
export async function fetchAnalyticsMeta(signal?: AbortSignal): Promise<AnalyticsMeta> {
  const res = await requestTyped({ path: '/analytics/meta', signal }, analyticsMetaSchema);
  return res.data;
}

export interface AnalyticsFilter {
  field: string;
  operator: string;
  value: string | number | Array<string | number>;
  include_unset?: boolean;
}

export interface AnalyticsQueryInput {
  metrics: string[];
  dimensions?: string[];
  timeRange?: { start: string; end: string };
  granularity?: string;
  filters?: AnalyticsFilter[];
  orderBy?: { field: string; direction: 'asc' | 'desc' };
  groupLimit?: number;
  limit?: number;
}

/**
 * `POST /api/v1/analytics/query` — **Management key required.**
 *
 * The app's primary analytics source. It is the only route that returns a
 * server-side time series with grouping dimensions, so spend-over-time,
 * per-model and per-key breakdowns are one request each rather than an N+1
 * sweep over activity rows.
 */
export async function queryAnalytics(
  input: AnalyticsQueryInput,
  signal?: AbortSignal
): Promise<AnalyticsQueryResponse> {
  const body: Record<string, unknown> = { metrics: input.metrics };
  if (input.dimensions?.length) body.dimensions = input.dimensions;
  if (input.timeRange) body.time_range = input.timeRange;
  if (input.granularity) body.granularity = input.granularity;
  if (input.filters?.length) body.filters = input.filters;
  if (input.orderBy) body.order_by = input.orderBy;
  if (input.groupLimit !== undefined) body.group_limit = input.groupLimit;
  if (input.limit !== undefined) body.limit = input.limit;

  return requestTyped(
    { method: 'POST', path: '/analytics/query', body, signal },
    analyticsQuerySchema
  );
}

/** Convenience: unwrap the nested `data.data` row array. */
export function analyticsRows(response: AnalyticsQueryResponse): AnalyticsRow[] {
  return response.data.data;
}

/**
 * `GET /api/v1/activity` — **Management key required.**
 * A rollup of the last 30 *completed* UTC days, one row per
 * (date × model × endpoint). No pagination, no total count.
 */
export async function fetchActivity(
  params: {
    date?: string;
    apiKeyHash?: string;
    groupBy?: 'workspace';
    workspaceId?: string;
  } = {},
  signal?: AbortSignal
): Promise<ActivityItem[]> {
  const res = await requestTyped(
    {
      path: '/activity',
      query: {
        date: params.date,
        api_key_hash: params.apiKeyHash,
        group_by: params.groupBy,
        workspace_id: params.workspaceId,
      },
      signal,
    },
    activitySchema
  );
  return res.data;
}

/* ---------------------------------------------------------------- models -- */

/** `GET /api/v1/models` — public, so it is fetched without a credential. */
export async function fetchModels(signal?: AbortSignal): Promise<Model[]> {
  const res = await requestTyped({ path: '/models', auth: false, signal }, modelListSchema);
  return res.data;
}

/** `GET /api/v1/models/user` — per-user model metadata, including endpoints. */
export async function fetchUserModels(signal?: AbortSignal): Promise<Model[]> {
  const res = await requestTyped({ path: '/models/user', signal }, modelListSchema);
  return res.data;
}

/** `GET /api/v1/models/{author}/{slug}`. */
export async function fetchModel(modelId: string, signal?: AbortSignal): Promise<Model> {
  const res = await requestTyped(
    { path: `/models/${encodeModelId(modelId)}`, auth: false, signal },
    modelSchema
  );
  return res;
}

/**
 * `GET /api/v1/models/{author}/{slug}/endpoints` — the per-provider endpoint
 * list, which is what makes "which provider is cheapest and fastest for this
 * model" answerable at all.
 */
export async function fetchModelEndpoints(
  modelId: string,
  signal?: AbortSignal
): Promise<ModelEndpoint[]> {
  const res = await requestTyped(
    { path: `/models/${encodeModelId(modelId)}/endpoints`, auth: false, signal },
    modelEndpointListSchema.nullable()
  );
  return res ?? [];
}

/** Model ids are `author/slug`; the author segment may carry a colon variant. */
function encodeModelId(modelId: string): string {
  return modelId
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
}

/* ------------------------------------------------------------ generation -- */

/** `GET /api/v1/generation?id=` — per-request metadata. Regular keys allowed. */
export async function fetchGeneration(id: string, signal?: AbortSignal): Promise<Generation> {
  const res = await requestTyped({ path: '/generation', query: { id }, signal }, generationSchema);
  return res.data;
}

/**
 * `GET /api/v1/generation/content?id=` — stored prompt/completion/error.
 * Populated only when Input & Output Logging was enabled when the generation
 * was made, so an error here is an expected state the UI must render, not a
 * bug.
 */
export async function fetchGenerationContent(
  id: string,
  signal?: AbortSignal
): Promise<GenerationContent> {
  const res = await requestTyped(
    { path: '/generation/content', query: { id }, signal },
    generationContentSchema
  );
  return res.data;
}

/* ------------------------------------------------------------------ keys -- */

/** `GET /api/v1/keys` — **Management key required.** */
export async function fetchApiKeys(signal?: AbortSignal): Promise<ApiKey[]> {
  const res = await requestTyped({ path: '/keys', signal }, apiKeyListSchema);
  return res.data;
}

export interface KeyMutationInput {
  name?: string;
  /** USD spend cap. `null` means unlimited. */
  limit?: number | null;
  limit_reset?: 'daily' | 'weekly' | 'monthly' | null;
  include_usage?: boolean;
  blocked?: boolean;
}

function toKeyBody(input: KeyMutationInput): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (input.name !== undefined) body.name = input.name;
  if (input.limit !== undefined) body.limit = input.limit;
  if (input.limit_reset !== undefined) body.limit_reset = input.limit_reset;
  if (input.include_usage !== undefined) body.include_usage = input.include_usage;
  if (input.blocked !== undefined) body.blocked = input.blocked;
  return body;
}

/**
 * `POST /api/v1/keys` — **Management key required.**
 *
 * The returned `key` is the only time the raw secret is ever available, on any
 * OpenRouter surface. It is shown once in the UI and never persisted or logged.
 */
export async function createApiKey(
  input: KeyMutationInput,
  signal?: AbortSignal
): Promise<CreatedApiKey> {
  const res = await requestTyped(
    { method: 'POST', path: '/keys', body: toKeyBody(input), signal },
    createdApiKeySchema
  );
  return res.data;
}

/** `GET /api/v1/keys/{hash}` — **Management key required.** */
export async function fetchApiKey(hash: string, signal?: AbortSignal): Promise<ApiKey> {
  return requestTyped({ path: `/keys/${encodeURIComponent(hash)}`, signal }, apiKeySchema);
}

/** `PATCH /api/v1/keys/{hash}` — **Management key required.** */
export async function updateApiKey(
  hash: string,
  input: KeyMutationInput,
  signal?: AbortSignal
): Promise<ApiKey> {
  const res = await requestTyped(
    { method: 'PATCH', path: `/keys/${encodeURIComponent(hash)}`, body: toKeyBody(input), signal },
    apiKeySchema
  );
  return res;
}

/** `DELETE /api/v1/keys/{hash}` — **Management key required.** Irreversible. */
export async function deleteApiKey(hash: string, signal?: AbortSignal): Promise<void> {
  await request({ method: 'DELETE', path: `/keys/${encodeURIComponent(hash)}`, signal });
}

/* ----------------------------------------------------------------- oauth -- */

/**
 * `POST /api/v1/auth/keys` — exchanges a PKCE authorization code for a real,
 * long-lived inference key. Unauthenticated by design: the code is the proof.
 */
export async function exchangeAuthorizationCode(input: {
  code: string;
  code_verifier?: string;
  code_challenge_method?: 'S256' | 'plain';
}): Promise<{ key: string; user_id?: string | null }> {
  const raw = await request({
    method: 'POST',
    path: '/auth/keys',
    auth: false,
    body: input,
  });
  const result = normalizeOAuthExchange(raw);
  if (!result.key) {
    throw new ApiError({
      kind: 'parse',
      message: 'OpenRouter returned an unexpected response to the sign-in exchange.',
    });
  }
  return result;
}
