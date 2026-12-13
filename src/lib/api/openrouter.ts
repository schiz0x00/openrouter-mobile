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
 * A function existing here is not a capability the app has. Several of these
 * are complete, correct, and **unreachable from any screen**:
 *
 *   - `exchangeAuthorizationCode` — OAuth PKCE sign-in. Unwired on purpose: the
 *     callback URL needs a universal-link domain the app does not have.
 *   - `fetchProviders`, `fetchZdrEndpoints` — public catalogue metadata with no
 *     surface. The per-model provider list on the model screen comes from
 *     `/models/{id}/endpoints`, not from either of these.
 *     `fetchProviders` *is* called, but by the BYOK screen's own query rather
 *     than by a hook here, because it is public and credential-scoped caching
 *     would be wrong for it.
 *   - `fetchUserModels` (and `useUserModels` in `hooks/queries.ts`) — `/models/user`
 *     adds per-user playground data that no screen renders.
 *   - `fetchModelCount`, `fetchByokCredential`, `fetchWorkspaceBudget`,
 *     `deleteWorkspaceBudget`, `fetchWorkspaceMembers`, `fetchAllKeyAssignments`,
 *     `fetchAllMemberAssignments`, `fetchGuardrail` — spec-verified routes with no
 *     surface. They exist so wiring one up is a screen change rather than a
 *     re-derivation of the field names. (`fetchGuardrails`, the list, *is*
 *     wired: the guardrails screen renders it.)
 *
 * Two claims in the earlier revision of this list were **wrong** and are
 * corrected here: a members screen *does* exist (`app/members.tsx`, consuming
 * `useOrganizationMembers`), and `fetchApiKey` is still uncalled because the
 * key detail screen reads the `useApiKeys` list cache rather than fetching per
 * hash — so there is no N+1 for it to prevent. They are kept because each is a
 * spec-verified wrapper and deleting one means re-deriving its field names
 * from the published spec. They must never be counted as features. If a screen
 * is added, the corresponding row in
 * `app-store/app-store-review-notes.md` §3 changes with it.
 *
 * The guardrail and workspace-lifecycle wrappers are a third category: they
 * are reached, by `app/guardrails.tsx` and the workspaces screen.
 */

import { request, requestTyped } from './client';
import { FRONTEND_BASE_URL } from '../catalog/vendorLogos';
import { ApiError } from './errors';
import {
  type ActivityItem,
  activitySchema,
  type AnalyticsMeta,
  analyticsMetaSchema,
  type AnalyticsQueryResponse,
  analyticsQuerySchema,
  type AnalyticsRow,
  type ApiKey,
  apiKeyEnvelopeSchema,
  apiKeyListSchema,
  assignedCountSchema,
  type ByokCredential,
  byokCredentialListSchema,
  type ContentFilterAction,
  type ContentFilterBuiltinSlug,
  type CreatedApiKey,
  createdApiKeySchema,
  type Credits,
  creditsSchema,
  deleteBudgetResponseSchema,
  deleteGuardrailResponseSchema,
  deleteKeyResponseSchema,
  deleteWorkspaceResponseSchema,
  type FrontendProvider,
  frontendProviderListSchema,
  type Generation,
  type GenerationContent,
  generationContentSchema,
  generationSchema,
  getByokResponseSchema,
  type Guardrail,
  type GuardrailDataRegion,
  guardrailEnvelopeSchema,
  guardrailListSchema,
  type KeyAssignment,
  keyAssignmentListSchema,
  type KeyInfo,
  keyInfoSchema,
  type MemberAssignment,
  memberAssignmentListSchema,
  memberListSchema,
  type Model,
  modelCountSchema,
  modelDetailSchema,
  type ModelEndpoint,
  modelEndpointsEnvelopeSchema,
  modelListSchema,
  normalizeOAuthExchange,
  type OrganizationMember,
  organizationMemberListSchema,
  type PromptInjectionScanScope,
  type Provider,
  providerListSchema,
  unassignedCountSchema,
  type Workspace,
  type WorkspaceBudget,
  workspaceBudgetEnvelopeSchema,
  workspaceBudgetListSchema,
  workspaceEnvelopeSchema,
  workspaceListSchema,
  workspaceMemberMutationSchema,
  workspaceMemberRemovalSchema,
  WorkspaceWriteFields,
  type ZdrEndpoint,
  zdrEndpointListSchema,
} from './schemas';

/**
 * The intervals the workspace-budget routes accept. **`lifetime` is
 * readable but not writable**: the path parameter allows it, while a lifetime
 * budget is represented on the record as `reset_interval: null`.
 */
export type BudgetInterval = 'daily' | 'weekly' | 'monthly' | 'lifetime';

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

/**
 * `GET /api/v1/models` — public, so it is fetched without a credential.
 *
 * **`output_modalities=all` is sent deliberately** and is not an
 * optimisation. The route *defaults* to `text` — 458 rows against the 628
 * `all` returns `[model-catalog §4.4]` — so a request that names no filter
 * silently omits every image, video, audio, embedding and rerank model from a
 * catalogue screen. Spec §7.2 requires exactly this: fetch `all` **once** and
 * filter client-side, because `/models/user` ignores every filter except
 * `offset`, `limit` and `output_modalities` and therefore can never back a
 * search UI.
 */
export async function fetchModels(signal?: AbortSignal): Promise<Model[]> {
  const res = await requestTyped(
    { path: '/models', auth: false, query: { output_modalities: 'all' }, signal },
    modelListSchema
  );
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
  const parts = modelId.split('/');
  for (const part of parts) {
    // Reject empty/dot segments: `..` would traverse out of /model (WHATWG
    // parsers treat %2E%2E as a dot segment too, so escaping does not help).
    if (part === '' || part === '.' || part === '..') {
      throw new Error(`Invalid model id segment in ${JSON.stringify(modelId)}`);
    }
  }
  return parts.map((part) => encodeURIComponent(part)).join('/');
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
 *
 * **Create and update accept different fields**, so the two input types are
 * separate rather than one union. `POST` additionally takes `creator_user_id`
 * and a nested `external: { user, api_key? }`; `PATCH` accepts none of those,
 * and rejects the whole request with `400 Invalid request field: expires_at`
 * if it is handed one. A single `KeyMutationInput` for both routes is what let
 * an update body carry a field the update route does not know.
 */
export interface KeyCreateInput {
  /**
   * **Required.** The create schema marks it `required`, `minLength: 1`
   * `[auth-keys-oauth §7.2]`, and the route answers `400` for a body without
   * it. It is optional here only because an optional field is what lets a
   * create form submit a nameless key and surface the server's rejection as a
   * generic error on the one screen that also *mints a live credential* — the
   * one failure here with a side effect the user cannot undo.
   */
  name: string;
  /** USD spend cap. `null` means unlimited. */
  limit?: number | null;
  limit_reset?: 'daily' | 'weekly' | 'monthly' | null;
  include_byok_in_limit?: boolean;
  /**
   * ISO-8601 UTC **with mandatory seconds** (`YYYY-MM-DDTHH:MM:SSZ`; minute
   * precision is rejected outright, and so is a Unix-seconds number — the
   * route answers `400 Invalid request field: expires_at` to both). Only
   * honoured on create; it cannot be changed afterwards.
   */
  expires_at?: string | null;
  workspace_id?: string;
  creator_user_id?: string | null;
  /**
   * Partner attribution, nested — the route takes `external: { user }`, not a
   * flat `external_user`. The read side reports the resulting value as the
   * flat `external_user`.
   */
  external?: { user: string; api_key?: string };
}

/**
 * `PATCH /api/v1/keys/{hash}`. `name` is optional here; `expires_at`,
 * `workspace_id`, `creator_user_id` and `external` are **not** part of the
 * update route and are therefore not representable in this type.
 */
export interface KeyUpdateInput {
  name?: string;
  limit?: number | null;
  limit_reset?: 'daily' | 'weekly' | 'monthly' | null;
  include_byok_in_limit?: boolean;
  disabled?: boolean;
}

function toKeyBody(input: KeyCreateInput): Record<string, unknown>;
function toKeyBody(input: KeyUpdateInput): Record<string, unknown>;
function toKeyBody(input: KeyCreateInput | KeyUpdateInput): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (input.name !== undefined) body.name = input.name;
  if (input.limit !== undefined) body.limit = input.limit;
  if (input.limit_reset !== undefined) body.limit_reset = input.limit_reset;
  if (input.include_byok_in_limit !== undefined) {
    body.include_byok_in_limit = input.include_byok_in_limit;
  }
  // Field presence is probed with `in` so each overload copies only the keys
  // its own route accepts. A `KeyUpdateInput` cannot name `expires_at` at
  // all, and an update route that rejects the field answers 400 for the whole
  // request — a spend cap that silently fails to save is worse than one that
  // is visibly refused.
  if ('disabled' in input && input.disabled !== undefined) body.disabled = input.disabled;
  if ('expires_at' in input && input.expires_at !== undefined) body.expires_at = input.expires_at;
  if ('workspace_id' in input && input.workspace_id !== undefined) {
    body.workspace_id = input.workspace_id;
  }
  if ('creator_user_id' in input && input.creator_user_id !== undefined) {
    body.creator_user_id = input.creator_user_id;
  }
  if ('external' in input && input.external !== undefined) body.external = input.external;
  return body;
}

/**
 * `POST /api/v1/keys` — **Management key required.**
 *
 * The returned `key` is the only time the raw secret is ever available, on any
 * OpenRouter surface. It is shown once in the UI and never persisted or logged.
 */
export async function createApiKey(
  input: KeyCreateInput,
  signal?: AbortSignal
): Promise<CreatedApiKey> {
  // No `idempotent` flag: this is the one POST whose replay would mint a
  // second live key. The client fails fast on a transient error instead.
  return requestTyped(
    { method: 'POST', path: '/keys', body: toKeyBody(input), signal },
    createdApiKeySchema
  );
}

/**
 * `GET /api/v1/keys/{hash}` — **Management key required.**
 *
 * Answers `{"data": <key object>}`, not a bare record `[auth-keys-oauth §7.3]`.
 */
export async function fetchApiKey(hash: string, signal?: AbortSignal): Promise<ApiKey> {
  const res = await requestTyped(
    { path: `/keys/${encodeURIComponent(hash)}`, signal },
    apiKeyEnvelopeSchema
  );
  return res.data;
}

/**
 * `GET /api/v1/models/count` — public. A cheap total for the catalog.
 *
 * The route honours **only** `output_modalities`; every other `/models`
 * filter is silently ignored here, so this client sends nothing but that one.
 *
 * Defaults to the **same** `all` that `fetchModels` requests, and that is the
 * point rather than a convenience: `/models` defaults the filter to `text`, so
 * a count taken at the route's own default reports 458 for a list of 628 and
 * the catalogue screen renders "showing N of 458" with every non-text model
 * missing and nothing saying why.
 */
export async function fetchModelCount(
  params: { outputModalities?: string } = {},
  signal?: AbortSignal
): Promise<number | null> {
  const res = await requestTyped(
    {
      path: '/models/count',
      auth: false,
      query: { output_modalities: params.outputModalities ?? 'all' },
      signal,
    },
    modelCountSchema
  );
  return res.data.count;
}

/** `GET /api/v1/byok/{id}` — **Management key required.** One credential. */
export async function fetchByokCredential(
  id: string,
  signal?: AbortSignal
): Promise<ByokCredential> {
  const res = await requestTyped(
    { path: `/byok/${encodeURIComponent(id)}`, signal },
    getByokResponseSchema
  );
  return res.data;
}

/**
 * `PATCH /api/v1/keys/{hash}` — **Management key required.**
 *
 * Answers `{"data": <key object>}` like the GET, and returns the record itself
 * rather than the wrapper `[auth-keys-oauth §7.4]`.
 */
export async function updateApiKey(
  hash: string,
  input: KeyUpdateInput,
  signal?: AbortSignal
): Promise<ApiKey> {
  const res = await requestTyped(
    { method: 'PATCH', path: `/keys/${encodeURIComponent(hash)}`, body: toKeyBody(input), signal },
    apiKeyEnvelopeSchema
  );
  return res.data;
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

/**
 * `GET /api/frontend/v1/all-providers` — the site's provider list, read for
 * its `icon.url`. Undocumented, so: unauthenticated (`auth: false` — the key
 * is never sent to a route OpenRouter has not published), and every caller
 * treats a failure as "no icons", never as an error the user sees.
 */
export async function fetchProviderIcons(signal?: AbortSignal): Promise<FrontendProvider[]> {
  const res = await requestTyped(
    { baseUrl: FRONTEND_BASE_URL, path: '/all-providers', auth: false, signal },
    frontendProviderListSchema
  );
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

/**
 * `GET /api/v1/organization/members` — **Management key required.**
 *
 * Returns `{ data, totalCount }` (`totalCount` null when the route does not
 * report one) so a truncated page is distinguishable from a complete
 * roster: returning the bare array made page-size counts read as roster
 * statistics.
 */
export async function fetchOrganizationMembers(
  signal?: AbortSignal
): Promise<{ data: OrganizationMember[]; totalCount: number | null }> {
  const res = await requestTyped(
    { path: '/organization/members', signal },
    organizationMemberListSchema
  );
  return { data: res.data, totalCount: res.total_count };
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
): Promise<{ data: ByokCredential[]; totalCount: number | null }> {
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

/**
 * `PATCH /api/v1/byok/{id}` accepts a **narrower** field set than `POST`: it
 * takes `key`, `name`, the three allowlists, `declared_zdr` and the three
 * behavioural flags, and neither `provider` nor `workspace_id`. Omitting the
 * second one here is the same reasoning as `KeyUpdateInput`: the two routes
 * differ, and a type that let a caller name a field this route does not know
 * is a silent no-op at best.
 */
export type ByokUpdateInput = Partial<Omit<CreateByokInput, 'provider' | 'workspace_id'>>;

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
  input: ByokUpdateInput,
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

/**
 * Copies only the fields the workspace write routes declare.
 *
 * The workspaces screen also *reads* flags this body cannot write
 * (`include_byok_in_budgets` is required on the write body but absent from the
 * spec's property list), so a screen that spread its whole `Workspace` record
 * into the body would send fields the route does not document. Naming them
 * keeps the write surface honest.
 */
function workspaceWriteBody(input: WorkspaceWriteFields): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const field of [
    'name',
    'slug',
    'description',
    'default_text_model',
    'default_image_model',
    'default_provider_sort',
    'disabled_server_tools',
    'io_logging_sampling_rate',
    'is_observability_io_logging_enabled',
    'is_observability_broadcast_enabled',
    'is_data_discount_logging_enabled',
    'io_logging_api_key_ids',
  ] as const) {
    if (input[field] !== undefined) body[field] = input[field];
  }
  return body;
}

/**
 * `GET /api/v1/workspaces` — **Management key required.**
 *
 * Returns `{ data, totalCount }` (`totalCount` null when unreported) for the
 * same reason as `fetchOrganizationMembers`: the bare array could not say
 * whether the workspace list was complete.
 */
export async function fetchWorkspaces(
  signal?: AbortSignal
): Promise<{ data: Workspace[]; totalCount: number | null }> {
  const res = await requestTyped({ path: '/workspaces', signal }, workspaceListSchema);
  return { data: res.data ?? [], totalCount: res.total_count };
}

/**
 * `POST /api/v1/workspaces` — **Management key required.**
 *
 * `name` **and** `slug` are both required, and the slug is what
 * `/workspaces/{workspace_ref}/budgets` will also accept, so a workspace
 * created with no slug would have no path the budget routes could address.
 *
 * Not replayed on a transient failure: a replay would create a second
 * workspace with a different auto-generated suffix rather than returning the
 * one that exists.
 */
/**
 * `name` and `slug` are **required** here rather than left as the optional
 * fields they are on `PATCH`. The spec marks both `required`, so the
 * `Pick<…, 'name' | 'slug'>` form above carried the *optional* version of both —
 * which let a caller omit them, and the route answers 400 for a body missing
 * either. The omission therefore surfaced as a server error rather than as a
 * type error, directly under a comment promising both were required. This is
 * the same create/update split `KeyCreateInput` / `KeyUpdateInput` makes for
 * the same reason.
 */
export interface CreateWorkspaceInput extends WorkspaceWriteFields {
  name: string;
  /** Also accepted by the budget routes in place of a UUID. */
  slug: string;
}

// Re-exported so consumers can type a workspace write body without reaching
// into the schema module for a type that belongs to this file's contract.
export type { WorkspaceWriteFields };

export async function createWorkspace(
  input: CreateWorkspaceInput,
  signal?: AbortSignal
): Promise<Workspace> {
  const res = await requestTyped(
    { method: 'POST', path: '/workspaces', body: workspaceWriteBody(input), signal },
    workspaceEnvelopeSchema
  );
  return res.data;
}

/** `PATCH /api/v1/workspaces/{id}` — **Management key required.** */
export async function updateWorkspace(
  id: string,
  input: WorkspaceWriteFields,
  signal?: AbortSignal
): Promise<Workspace> {
  const res = await requestTyped(
    {
      method: 'PATCH',
      path: `/workspaces/${encodeURIComponent(id)}`,
      body: workspaceWriteBody(input),
      signal,
    },
    workspaceEnvelopeSchema
  );
  return res.data;
}

/**
 * `DELETE /api/v1/workspaces/{id}` — **Management key required.** Irreversible.
 *
 * `confirm_default_workspace_deletion` must be sent to delete the account's
 * **default** workspace, and the route answers 400 without it. It is a
 * required parameter for that case rather than a convenience, so the caller
 * has to state that the user confirmed it.
 */
export async function deleteWorkspace(
  id: string,
  params: { isDefault?: boolean } = {},
  signal?: AbortSignal
): Promise<void> {
  const res = await request({
    method: 'DELETE',
    path: `/workspaces/${encodeURIComponent(id)}`,
    query: { confirm_default_workspace_deletion: params.isDefault ? 'true' : undefined },
    signal,
  });
  const parsed = deleteWorkspaceResponseSchema.safeParse(res);
  if (!parsed.success || parsed.data.deleted !== true) {
    throw new ApiError({
      kind: 'bad_request',
      message: 'OpenRouter did not confirm that the workspace was deleted.',
      remedy: 'Try again. If it persists, delete it at openrouter.ai.',
    });
  }
}

/** Adds members to a workspace. Answers the resulting roster, not a count. */
export async function addWorkspaceMembers(
  id: string,
  userIds: string[],
  signal?: AbortSignal
): Promise<{ addedCount: number; data: OrganizationMember[] }> {
  const res = await requestTyped(
    {
      method: 'POST',
      path: `/workspaces/${encodeURIComponent(id)}/members/add`,
      body: { user_ids: userIds },
      signal,
    },
    workspaceMemberMutationSchema
  );
  return { addedCount: res.added_count, data: res.data ?? [] };
}

/** Removes members from a workspace. Irreversible; answers a count only. */
export async function removeWorkspaceMembers(
  id: string,
  userIds: string[],
  signal?: AbortSignal
): Promise<number> {
  const res = await requestTyped(
    {
      method: 'POST',
      path: `/workspaces/${encodeURIComponent(id)}/members/remove`,
      body: { user_ids: userIds },
      // Every sibling in this file forwards `signal`. Omitting it here made
      // this the one route an unmounting screen could not cancel, so the
      // request outlived the member list it was meant to update.
      signal,
    },
    workspaceMemberRemovalSchema
  );
  return res.removed_count;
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
  const res = await requestTyped(
    { path: `/workspaces/${encodeURIComponent(workspaceId)}/budgets`, signal },
    workspaceBudgetListSchema
  );
  // The route answers the standard `{ data: [...] }` envelope; the bare-array
  // branch of the schema exists so an unwrapped list degrades to readable
  // rather than to an error, and is unwrapped here rather than pushed onto
  // the screen.
  return Array.isArray(res) ? res : res.data;
}

/**
 * `PUT` the cap for one reset interval.
 *
 * **`limit_usd` must be greater than 0.** The route documents that explicitly,
 * so the cap is cleared with `DELETE /budgets/{interval}` — which this module
 * already wraps as `deleteWorkspaceBudget` — rather than with a `PUT` of 0.
 * The old comment here said 0 clears the cap, and the Workspaces screen acted
 * on it: "Remove cap" issued a `PUT limit_usd: 0`, which is a request the
 * route is documented to reject, so the control that says it is clearing the
 * cap most likely left the cap exactly where it was.
 */
export async function upsertWorkspaceBudget(
  workspaceId: string,
  interval: BudgetInterval,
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

/**
 * `GET /api/v1/workspaces/{workspace_ref}/budgets/{interval}` — **Management
 * key required.**
 *
 * Distinct from the `PUT` above: the path `interval` accepts a **lifetime**
 * budget (`reset_interval: null` on the record), which the upsert route
 * cannot create. Reading one therefore needs its own call, and `0` here means
 * "no cap at this interval" rather than a zero-dollar cap.
 */
export async function fetchWorkspaceBudget(
  workspaceId: string,
  interval: BudgetInterval,
  signal?: AbortSignal
): Promise<WorkspaceBudget> {
  const res = await requestTyped(
    { path: `/workspaces/${encodeURIComponent(workspaceId)}/budgets/${interval}`, signal },
    workspaceBudgetEnvelopeSchema
  );
  return res.data;
}

/** `DELETE` the cap for one interval. Irreversible. Answers `{ deleted: true }`. */
export async function deleteWorkspaceBudget(
  workspaceId: string,
  interval: BudgetInterval,
  signal?: AbortSignal
): Promise<void> {
  const res = await request({
    method: 'DELETE',
    path: `/workspaces/${encodeURIComponent(workspaceId)}/budgets/${interval}`,
    signal,
  });
  const parsed = deleteBudgetResponseSchema.safeParse(res);
  if (!parsed.success || parsed.data.deleted !== true) {
    throw new ApiError({
      kind: 'bad_request',
      message: 'OpenRouter did not confirm that the budget was removed.',
      remedy: 'Try again. If it persists, edit the workspace at openrouter.ai.',
    });
  }
}

/**
 * `GET /api/v1/workspaces/{id}/members` — **Management key required.**
 *
 * The per-workspace roster, which is a different list from
 * `GET /api/v1/organization/members`: a workspace can hold a subset of the
 * organization. `total_count` is honoured here (unlike `/keys`, which is
 * offset-only), so the page is known to be a page and not the whole list.
 */
export async function fetchWorkspaceMembers(
  workspaceId: string,
  params: { offset?: number; limit?: number } = {},
  signal?: AbortSignal
): Promise<{ data: OrganizationMember[]; totalCount: number | null }> {
  const res = await requestTyped(
    {
      path: `/workspaces/${encodeURIComponent(workspaceId)}/members`,
      query: { offset: params.offset, limit: params.limit },
      signal,
    },
    memberListSchema
  );
  return { data: res.data, totalCount: res.total_count };
}

/* ----------------------------------------------------------- guardrails -- */

/**
 * `GET /api/v1/guardrails` — **Management key required.**
 *
 * A guardrail is the account's policy layer: it restricts which models,
 * providers and data regions a set of keys may reach, and can cap their spend.
 * This is the closest OpenRouter has to a hard containment boundary, so it is
 * the surface that makes this app a control panel rather than a dashboard.
 */
export async function fetchGuardrails(
  params: { offset?: number; limit?: number; workspaceId?: string } = {},
  signal?: AbortSignal
): Promise<{ data: Guardrail[]; totalCount: number | null }> {
  const res = await requestTyped(
    {
      path: '/guardrails',
      query: {
        offset: params.offset,
        limit: params.limit,
        workspace_id: params.workspaceId,
      },
      signal,
    },
    guardrailListSchema
  );
  return { data: res.data ?? [], totalCount: res.total_count };
}

/** `GET /api/v1/guardrails/{id}` — **Management key required.** */
export async function fetchGuardrail(id: string, signal?: AbortSignal): Promise<Guardrail> {
  const res = await requestTyped(
    { path: `/guardrails/${encodeURIComponent(id)}`, signal },
    guardrailEnvelopeSchema
  );
  return res.data;
}

/**
 * `POST` / `PATCH` body for a guardrail. The two routes take the same field
 * set, so one field type covers both; `name` is required on create and
 * optional on update, which the two input types express rather than a
 * nullable `name`.
 *
 * **Editable in this app vs web-only (for the guardrail editor):** the app
 * edits the name/description, the spend cap (`limit_usd`/`reset_interval`),
 * `include_byok_in_budgets`, and the zero-data-retention flags — the
 * per-provider `enforce_zdr_*` fields are the authority (the deprecated
 * `enforce_zdr` master is only a five-field shortcut). The allow/deny lists
 * (`allowed_*`/`ignored_*` models and providers), the training flags
 * (`enable_*_training`/`enable_free_model_publication`) and the content
 * filters (`content_filters`, `content_filter_builtins`) are **read-only
 * here and edited on the web**: the types below still model the full wire
 * write surface so a value read from the server can be echoed back
 * untouched, but the editor must not offer controls for them. The enum
 * fields typed here (`reset_interval`, `allowed_data_regions`, filter
 * actions/slugs/scopes) are the **narrow write choices** — a guardrail read
 * back with an unknown value (see `openReadEnum` in `schemas.ts`) must be
 * narrowed to one of these, or left unedited, before it is sent.
 */
export interface GuardrailWriteFields {
  description?: string | null;
  workspace_id?: string | null;
  /** USD cap. `null` means uncapped, as it does for a key or a workspace. */
  limit_usd?: number | null;
  reset_interval?: 'daily' | 'weekly' | 'monthly' | null;
  include_byok_in_budgets?: boolean;
  /**
   * `allowed_*` is an allow-list and `ignored_*` a deny-list. `null` inherits
   * OpenRouter's default; `[]` permits nothing. The two are different facts, so
   * both are representable and the UI must not collapse one into the other.
   */
  allowed_models?: string[] | null;
  ignored_models?: string[] | null;
  allowed_providers?: string[] | null;
  ignored_providers?: string[] | null;
  allowed_data_regions?: GuardrailDataRegion[] | null;
  /**
   * The **deprecated** master zero-data-retention switch.
   *
   * Deliberately typed as a set literal rather than `boolean`: when present it
   * is *copied into* every per-provider field the request did not name, so it
   * is a five-field write wearing one name. Omitting it leaves the
   * per-provider fields alone, which is what an edit to any other field on the
   * form has to do.
   */
  enforce_zdr?: boolean | null;
  /**
   * The per-provider zero-data-retention flags. These are the authority;
   * `enforce_zdr` is only a way to set all five at once.
   */
  enforce_zdr_openai?: boolean | null;
  enforce_zdr_anthropic?: boolean | null;
  enforce_zdr_google?: boolean | null;
  enforce_zdr_xai?: boolean | null;
  enforce_zdr_other?: boolean | null;
  enable_free_model_training?: boolean | null;
  enable_paid_model_training?: boolean | null;
  enable_free_model_publication?: boolean | null;
  content_filters?: { pattern: string; action: ContentFilterAction; label?: string | null }[];
  content_filter_builtins?: {
    slug: ContentFilterBuiltinSlug;
    action: ContentFilterAction;
    label?: string | null;
    scan_scope?: PromptInjectionScanScope | null;
  }[];
}

export interface GuardrailCreateInput extends GuardrailWriteFields {
  name: string;
}

export interface GuardrailUpdateInput extends GuardrailWriteFields {
  name?: string;
}

function guardrailWriteBody(input: GuardrailWriteFields): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) body[key] = value;
  }
  return body;
}

/** `POST /api/v1/guardrails` — **Management key required.** Not replayed. */
export async function createGuardrail(
  input: GuardrailCreateInput,
  signal?: AbortSignal
): Promise<Guardrail> {
  const res = await requestTyped(
    { method: 'POST', path: '/guardrails', body: guardrailWriteBody(input), signal },
    guardrailEnvelopeSchema
  );
  return res.data;
}

/** `PATCH /api/v1/guardrails/{id}` — **Management key required.** */
export async function updateGuardrail(
  id: string,
  input: GuardrailUpdateInput,
  signal?: AbortSignal
): Promise<Guardrail> {
  const res = await requestTyped(
    {
      method: 'PATCH',
      path: `/guardrails/${encodeURIComponent(id)}`,
      body: guardrailWriteBody(input),
      signal,
    },
    guardrailEnvelopeSchema
  );
  return res.data;
}

/** `DELETE /api/v1/guardrails/{id}` — **Management key required.** Irreversible. */
export async function deleteGuardrail(id: string, signal?: AbortSignal): Promise<void> {
  const res = await request({
    method: 'DELETE',
    path: `/guardrails/${encodeURIComponent(id)}`,
    signal,
  });
  const parsed = deleteGuardrailResponseSchema.safeParse(res);
  if (!parsed.success || parsed.data.deleted !== true) {
    throw new ApiError({
      kind: 'bad_request',
      message: 'OpenRouter did not confirm that the guardrail was deleted.',
      remedy: 'Try again. If it persists, delete it at openrouter.ai.',
    });
  }
}

/* ------------------------------------------------ guardrail assignments -- */

/** Page size for the bulk assignment walks below. */
const ASSIGNMENT_PAGE_SIZE = 100;
/**
 * Hard bound on bulk pages (100 × 100 = 10,000 assignments) so a route that
 * ignores `offset` cannot loop this walk forever.
 */
const ASSIGNMENT_MAX_PAGES = 100;

/**
 * Walks a paged assignment route to completion.
 *
 * The bulk counters (how many keys/members a guardrail governs, across the
 * whole account) are only honest over *every* page, so `fetchAll*` pages
 * until the server's `totalCount` is satisfied or a short page ends the
 * list. `totalCount` stays the server's word (`null` when unreported) —
 * never `data.length`, which would dress a truncated walk up as complete.
 */
async function collectAssignmentPages<T>(
  pageSize: number,
  identityOf: (row: T) => string,
  fetchPage: (offset: number) => Promise<{ data: T[]; totalCount: number | null }>
): Promise<{ data: T[]; totalCount: number | null }> {
  const data: T[] = [];
  const seen = new Set<string>();
  let totalCount: number | null = null;
  let complete = false;
  for (let page = 0; page < ASSIGNMENT_MAX_PAGES; page++) {
    const res = await fetchPage(data.length);
    totalCount = res.totalCount;
    // Dedupe across pages: a route that ignores `offset` returns the first
    // page repeatedly, and pushing it again inflates every downstream count
    // (and, with a null total, walks the whole page cap before stopping).
    let added = 0;
    for (const row of res.data) {
      const identity = identityOf(row);
      if (seen.has(identity)) continue;
      seen.add(identity);
      data.push(row);
      added += 1;
    }
    if (res.data.length > 0 && added === 0) {
      // No progress: the route is repeating itself. Returning what we have
      // would present a first-page-only cut as exact counts, so fail the
      // read and let the counts surface as unknown instead.
      throw new ApiError({
        kind: 'server',
        message: 'The assignment list did not page consistently, so its counts are unavailable.',
        remedy: 'Try again. If it persists, check assignments at openrouter.ai.',
      });
    }
    if (totalCount !== null ? data.length >= totalCount : res.data.length < pageSize) {
      complete = true;
      break;
    }
    if (res.data.length === 0) {
      complete = true;
      break;
    }
  }
  if (!complete) {
    throw new ApiError({
      kind: 'server',
      message:
        'The assignment list has more entries than one read can page through, so its counts are unavailable.',
      remedy: 'Try again. If it persists, check assignments at openrouter.ai.',
    });
  }
  return { data, totalCount };
}

/**
 * Every key assignment on the account, across all guardrails.
 *
 * With no `offset` this pages through the whole collection (bulk counts
 * consume it). An explicit `offset` keeps the original single-page read.
 */
export async function fetchAllKeyAssignments(
  params: { offset?: number; limit?: number } = {},
  signal?: AbortSignal
): Promise<{ data: KeyAssignment[]; totalCount: number | null }> {
  const fetchPage = (offset: number, limit?: number) =>
    requestTyped(
      {
        path: '/guardrails/assignments/keys',
        query: { offset, limit },
        signal,
      },
      keyAssignmentListSchema
    ).then((res) => ({ data: res.data ?? [], totalCount: res.total_count }));
  if (params.offset !== undefined) return fetchPage(params.offset, params.limit);
  return collectAssignmentPages(
    params.limit ?? ASSIGNMENT_PAGE_SIZE,
    // Identity: the assignment id, else guardrail+key (the same key can
    // legitimately be assigned to several guardrails, so bare key_hash
    // would collapse distinct assignments).
    (row) => row.id ?? `${row.guardrail_id ?? ''}:${row.key_hash}`,
    (offset) => fetchPage(offset, params.limit ?? ASSIGNMENT_PAGE_SIZE)
  );
}

/** Every member assignment on the account, across all guardrails. */
export async function fetchAllMemberAssignments(
  params: { offset?: number; limit?: number } = {},
  signal?: AbortSignal
): Promise<{ data: MemberAssignment[]; totalCount: number | null }> {
  const fetchPage = (offset: number, limit?: number) =>
    requestTyped(
      {
        path: '/guardrails/assignments/members',
        query: { offset, limit },
        signal,
      },
      memberAssignmentListSchema
    ).then((res) => ({ data: res.data ?? [], totalCount: res.total_count }));
  if (params.offset !== undefined) return fetchPage(params.offset, params.limit);
  return collectAssignmentPages(
    params.limit ?? ASSIGNMENT_PAGE_SIZE,
    (row) => row.id ?? `${row.guardrail_id ?? ''}:${row.user_id}:${row.organization_id ?? ''}`,
    (offset) => fetchPage(offset, params.limit ?? ASSIGNMENT_PAGE_SIZE)
  );
}

export async function fetchGuardrailKeyAssignments(
  guardrailId: string,
  params: { offset?: number; limit?: number } = {},
  signal?: AbortSignal
): Promise<{ data: KeyAssignment[]; totalCount: number | null }> {
  const res = await requestTyped(
    {
      path: `/guardrails/${encodeURIComponent(guardrailId)}/assignments/keys`,
      query: { offset: params.offset, limit: params.limit },
      signal,
    },
    keyAssignmentListSchema
  );
  return { data: res.data ?? [], totalCount: res.total_count };
}

export async function fetchGuardrailMemberAssignments(
  guardrailId: string,
  params: { offset?: number; limit?: number } = {},
  signal?: AbortSignal
): Promise<{ data: MemberAssignment[]; totalCount: number | null }> {
  const res = await requestTyped(
    {
      path: `/guardrails/${encodeURIComponent(guardrailId)}/assignments/members`,
      query: { offset: params.offset, limit: params.limit },
      signal,
    },
    memberAssignmentListSchema
  );
  return { data: res.data ?? [], totalCount: res.total_count };
}

/**
 * The four assignment writes.
 *
 * All four are POST over an id list. Every one is **idempotent** — assigning a
 * key that already carries the guardrail changes nothing and returns a count
 * of zero — so the client is told it may retry them. That matters more than it
 * usually would: an unretried transient failure on an assign leaves the user
 * unable to tell whether the policy they just turned on is actually in force,
 * and on a containment control that ambiguity is the expensive direction.
 * `assigned_count` / `unassigned_count` is the server's own word on what
 * changed, so the UI reports that rather than a locally computed guess.
 */
export async function assignKeysToGuardrail(
  guardrailId: string,
  keyHashes: string[],
  signal?: AbortSignal
): Promise<number> {
  const res = await requestTyped(
    {
      method: 'POST',
      path: `/guardrails/${encodeURIComponent(guardrailId)}/assignments/keys`,
      body: { key_hashes: keyHashes },
      signal,
      idempotent: true,
    },
    assignedCountSchema
  );
  return res.assigned_count;
}

export async function unassignKeysFromGuardrail(
  guardrailId: string,
  keyHashes: string[],
  signal?: AbortSignal
): Promise<number> {
  const res = await requestTyped(
    {
      method: 'POST',
      path: `/guardrails/${encodeURIComponent(guardrailId)}/assignments/keys/remove`,
      body: { key_hashes: keyHashes },
      signal,
      idempotent: true,
    },
    unassignedCountSchema
  );
  return res.unassigned_count;
}

export async function assignMembersToGuardrail(
  guardrailId: string,
  memberUserIds: string[],
  signal?: AbortSignal
): Promise<number> {
  const res = await requestTyped(
    {
      method: 'POST',
      path: `/guardrails/${encodeURIComponent(guardrailId)}/assignments/members`,
      body: { member_user_ids: memberUserIds },
      signal,
      idempotent: true,
    },
    assignedCountSchema
  );
  return res.assigned_count;
}

export async function unassignMembersFromGuardrail(
  guardrailId: string,
  memberUserIds: string[],
  signal?: AbortSignal
): Promise<number> {
  const res = await requestTyped(
    {
      method: 'POST',
      path: `/guardrails/${encodeURIComponent(guardrailId)}/assignments/members/remove`,
      body: { member_user_ids: memberUserIds },
      signal,
      idempotent: true,
    },
    unassignedCountSchema
  );
  return res.unassigned_count;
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
