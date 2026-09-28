/**
 * Typed OpenRouter endpoint functions.
 *
 * One function per route. Every function that requires a Management key says
 * so in its doc comment, because the tier split is the single most surprising
 * thing about this API: a Management key is an *account-admin* credential that
 * explicitly cannot run inference, and a regular key is an *inference*
 * credential that cannot read your balance. Screens gate on `lib/api/capabilities.ts`
 * rather than discovering this via a 403 at runtime.
 *
 * ## Wrappers that no screen calls
 *
 * A function existing here is not a capability the app has. Five of these are
 * complete, correct, and **unreachable from any screen**; the store
 * documentation asserts the reachable set explicitly:
 *
 *   - `exchangeAuthorizationCode` — OAuth PKCE sign-in. Unwired on purpose: the
 *     callback URL needs a universal-link domain the app does not have.
 *   - `fetchOrganizationMembers` — no member screen exists. `organization.members`
 *     is in the capability matrix and unlocks nothing today.
 *   - `fetchProviders`, `fetchZdrEndpoints` — public catalogue metadata with no
 *     surface. The per-model provider list on the model screen comes from
 *     `/models/{id}/endpoints`, not from either of these.
 *   - `fetchApiKey` — the key detail screen reads the `useApiKeys` list cache
 *     rather than fetching per hash, so there is no N+1 for this to prevent.
 *   - `fetchUserModels` (and `useUserModels` in `hooks/queries.ts`) — `/models/user`
 *     adds per-user playground data that no screen renders.
 *
 * They are kept because each is a spec-verified wrapper and deleting one means
 * re-deriving its field names from the published spec. They must never be
 * counted as features. If a screen is added, the corresponding row in
 * `app-store/app-store-review-notes.md` §3 changes with it.
 */

import { request, requestTyped } from './client';
import { ApiError } from './errors';
import {
  activitySchema,
  analyticsMetaSchema,
  analyticsQuerySchema,
  apiKeyListSchema,
  apiKeySchema,
  byokCredentialListSchema,
  createdApiKeySchema,
  getByokResponseSchema,
  creditsSchema,
  deleteKeyResponseSchema,
  generationContentSchema,
  generationSchema,
  keyInfoSchema,
  modelEndpointsEnvelopeSchema,
  modelDetailSchema,
  modelListSchema,
  normalizeOAuthExchange,
  organizationMemberListSchema,
  providerListSchema,
  workspaceBudgetEnvelopeSchema,
  workspaceBudgetListSchema,
  workspaceListSchema,
  zdrEndpointListSchema,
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
  type ByokCredential,
  type OrganizationMember,
  type Provider,
  type Workspace,
  type WorkspaceBudget,
  type ZdrEndpoint,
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
  value: string | number | (string | number)[];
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
    // A pure read over POST, so it keeps its retries even though the method is
    // not idempotent by default. Replaying it cannot change server state.
    { method: 'POST', path: '/analytics/query', body, signal, idempotent: true },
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

/**
 * `GET /api/v1/model/{author}/{slug}` — **singular**. The plural `/models/`
 * form 404s live; only the `/endpoints` sub-route keeps its plural. Verified
 * 2026-09-28 against the live API.
 */
export async function fetchModel(modelId: string, signal?: AbortSignal): Promise<Model> {
  const res = await requestTyped(
    { path: `/model/${encodeModelId(modelId)}`, auth: false, signal },
    modelDetailSchema
  );
  return res.data;
}

/**
 * `GET /api/v1/models/{author}/{slug}/endpoints` — **plural**, and the only
 * sub-route that keeps it. This is the per-provider endpoint list, which is
 * what makes "which provider serves this model, and at what price and uptime"
 * answerable at all.
 *
 * Speed is *not* on offer here: `latency_last_30m` and `throughput_last_30m`
 * were null on all 99 endpoints sampled across 40 models on 2026-09-28, so the
 * screen this feeds compares price and uptime and says so.
 *
 * The response wraps the model *and* its endpoints: `{ data: { id, name,
 * architecture, endpoints: [...] } }`. The per-endpoint fields differ from
 * the top-level model pricing block, so they get their own schema.
 */
export async function fetchModelEndpoints(
  modelId: string,
  signal?: AbortSignal
): Promise<ModelEndpoint[]> {
  const res = await requestTyped(
    { path: `/models/${encodeModelId(modelId)}/endpoints`, auth: false, signal },
    modelEndpointsEnvelopeSchema
  );
  return res.data.endpoints ?? [];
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

/**
 * `GET /api/v1/keys` — **Management key required.**
 *
 * Pagination here is offset-only: there is no `limit`, no cursor, and no total
 * count. Disabling a key removes it from the default listing, so the UI has to
 * ask for them explicitly or a key the user disabled will simply vanish.
 */
export async function fetchApiKeys(
  params: { offset?: number; includeDisabled?: boolean; workspaceId?: string } = {},
  signal?: AbortSignal
): Promise<ApiKey[]> {
  const res = await requestTyped(
    {
      path: '/keys',
      query: {
        offset: params.offset,
        include_disabled: params.includeDisabled ? 'true' : undefined,
        workspace_id: params.workspaceId,
      },
      signal,
    },
    apiKeyListSchema
  );
  return res.data;
}

/**
 * Body for `POST /api/v1/keys` and `PATCH /api/v1/keys/{hash}`.
 *
 * The field names here are the ones the API actually accepts. Two that read
 * naturally do not exist and were being sent silently ignored:
 * `include_usage` is really `include_byok_in_limit`, and `blocked` is really
 * `disabled`. An ignored field on a spend cap is worse than a type error,
 * because the UI would report a limit the server never stored.
 */
export interface KeyMutationInput {
  name?: string;
  /** USD spend cap. `null` means unlimited. */
  limit?: number | null;
  limit_reset?: 'daily' | 'weekly' | 'monthly' | null;
  include_byok_in_limit?: boolean;
  disabled?: boolean;
  /** Unix seconds. Only honoured on create; cannot be changed afterwards. */
  expires_at?: number | null;
  workspace_id?: string;
  external_user?: string;
}

function toKeyBody(input: KeyMutationInput): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (input.name !== undefined) body.name = input.name;
  if (input.limit !== undefined) body.limit = input.limit;
  if (input.limit_reset !== undefined) body.limit_reset = input.limit_reset;
  if (input.include_byok_in_limit !== undefined) {
    body.include_byok_in_limit = input.include_byok_in_limit;
  }
  if (input.disabled !== undefined) body.disabled = input.disabled;
  if (input.expires_at !== undefined) body.expires_at = input.expires_at;
  if (input.workspace_id !== undefined) body.workspace_id = input.workspace_id;
  if (input.external_user !== undefined) body.external_user = input.external_user;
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
  // No `idempotent` flag: this is the one POST whose replay would mint a
  // second live key. The client fails fast on a transient error instead.
  return requestTyped(
    { method: 'POST', path: '/keys', body: toKeyBody(input), signal },
    createdApiKeySchema
  );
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

/**
 * `DELETE /api/v1/keys/{hash}` — **Management key required.** Irreversible.
 *
 * Asserted *positively*: only `{ deleted: true }` counts as success. Testing
 * for an explicit `false` would report a 2xx carrying an unexpected body — a
 * 204, an empty object, a shape change — as a successful deletion, and a key
 * the user believes they deleted is worse than an error they can retry.
 */
export async function deleteApiKey(hash: string, signal?: AbortSignal): Promise<void> {
  const res = await request({
    method: 'DELETE',
    path: `/keys/${encodeURIComponent(hash)}`,
    signal,
  });
  const parsed = deleteKeyResponseSchema.safeParse(res);
  if (!parsed.success || parsed.data.deleted !== true) {
    throw new ApiError({
      kind: 'bad_request',
      message: 'OpenRouter did not confirm that key was deleted.',
      remedy: 'Try again. If it persists, delete it at openrouter.ai/settings/keys.',
    });
  }
}

/* ------------------------------------------------- catalog metadata ------ */

/** `GET /api/v1/providers` — public. Always use `slug`, never a derived one. */
export async function fetchProviders(signal?: AbortSignal): Promise<Provider[]> {
  const res = await requestTyped({ path: '/providers', auth: false, signal }, providerListSchema);
  return res.data;
}

/** `GET /api/v1/endpoints/zdr` — public, flat, and one call for every model. */
export async function fetchZdrEndpoints(signal?: AbortSignal): Promise<ZdrEndpoint[]> {
  const res = await requestTyped(
    { path: '/endpoints/zdr', auth: false, signal },
    zdrEndpointListSchema
  );
  return res.data;
}

/** `GET /api/v1/organization/members` — **Management key required.** */
export async function fetchOrganizationMembers(
  signal?: AbortSignal
): Promise<OrganizationMember[]> {
  const res = await requestTyped(
    { path: '/organization/members', signal },
    organizationMemberListSchema
  );
  return res.data;
}

/* ------------------------------------------------------------------ byok -- */

/**
 * `GET /api/v1/byok` — **Management key required.**
 *
 * `total_count` is a real field here, unlike `/keys`, so the list can say how
 * many credentials exist beyond the page it is showing.
 */
export async function fetchByokCredentials(
  params: { offset?: number; limit?: number; workspaceId?: string; provider?: string } = {},
  signal?: AbortSignal
): Promise<{ data: ByokCredential[]; totalCount: number }> {
  const res = await requestTyped(
    {
      path: '/byok',
      query: {
        offset: params.offset,
        limit: params.limit,
        workspace_id: params.workspaceId,
        provider: params.provider,
      },
      signal,
    },
    byokCredentialListSchema
  );
  return { data: res.data ?? [], totalCount: res.total_count };
}

export interface CreateByokInput {
  provider: string;
  /** The raw upstream provider key. Sent once; never returned again. */
  key: string;
  name?: string;
  workspace_id?: string;
  is_fallback?: boolean;
  is_required?: boolean;
  is_byok_only?: boolean;
  disabled?: boolean;
  declared_zdr?: boolean;
  allowed_models?: string[];
  allowed_api_key_hashes?: string[];
  allowed_user_ids?: string[];
}

export async function createByokCredential(
  input: CreateByokInput,
  signal?: AbortSignal
): Promise<ByokCredential> {
  const body: Record<string, unknown> = { provider: input.provider, key: input.key };
  for (const field of [
    'name',
    'workspace_id',
    'is_fallback',
    'is_required',
    'is_byok_only',
    'disabled',
    'declared_zdr',
    'allowed_models',
    'allowed_api_key_hashes',
    'allowed_user_ids',
  ] as const) {
    const value = input[field];
    if (value !== undefined) body[field] = value;
  }
  const res = await requestTyped(
    { method: 'POST', path: '/byok', body, signal },
    getByokResponseSchema
  );
  return res.data;
}

export async function updateByokCredential(
  id: string,
  input: Partial<Omit<CreateByokInput, 'provider'>>,
  signal?: AbortSignal
): Promise<ByokCredential> {
  const body: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) body[key] = value;
  }
  const res = await requestTyped(
    { method: 'PATCH', path: `/byok/${encodeURIComponent(id)}`, body, signal },
    getByokResponseSchema
  );
  return res.data;
}

/** Soft-deletes and wipes the key material. Irreversible. */
export async function deleteByokCredential(id: string, signal?: AbortSignal): Promise<void> {
  await request({ method: 'DELETE', path: `/byok/${encodeURIComponent(id)}`, signal });
}

/* ------------------------------------------------------------ workspaces -- */

/** `GET /api/v1/workspaces` — **Management key required.** */
export async function fetchWorkspaces(signal?: AbortSignal): Promise<Workspace[]> {
  const res = await requestTyped({ path: '/workspaces', signal }, workspaceListSchema);
  return res.data ?? [];
}

/**
 * `GET /api/v1/workspaces/{workspace_ref}/budgets` — **Management key required.**
 *
 * The path parameter is named `workspace_ref`, not `id`: OpenRouter accepts a
 * slug or a UUID there. The app passes a UUID, which is what `/workspaces`
 * returns, so this is a naming detail rather than a behavioural one — but the
 * two are not interchangeable in the route definition.
 */
export async function fetchWorkspaceBudgets(
  workspaceId: string,
  signal?: AbortSignal
): Promise<WorkspaceBudget[]> {
  return requestTyped(
    { path: `/workspaces/${encodeURIComponent(workspaceId)}/budgets`, signal },
    workspaceBudgetListSchema
  );
}

/** `PUT` the cap for one reset interval. `limit_usd` 0 clears it. */
export async function upsertWorkspaceBudget(
  workspaceId: string,
  interval: 'daily' | 'weekly' | 'monthly',
  limitUsd: number,
  signal?: AbortSignal
): Promise<WorkspaceBudget> {
  const res = await requestTyped(
    {
      method: 'PUT',
      path: `/workspaces/${encodeURIComponent(workspaceId)}/budgets/${interval}`,
      body: { limit_usd: limitUsd },
      signal,
    },
    workspaceBudgetEnvelopeSchema
  );
  return res.data;
}

/* ----------------------------------------------------------------- oauth -- */

/**
 * `POST /api/v1/auth/keys` — exchanges a PKCE authorization code for a real,
 * long-lived inference key. Unauthenticated by design: the code is the proof.
 *
 * **Not wired into any screen.** The PKCE half lives in `lib/auth/pkce.ts`,
 * which is tested and correct, but no screen in this build offers browser
 * sign-in: `callback_url` needs a verified universal-link domain the app does
 * not have. Left in place so wiring one up is a config change, not a rewrite.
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
