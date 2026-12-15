/**
 * Typed OpenRouter endpoint functions — one per route.
 *
 * Routes marked "Management key required" administer the account but cannot
 * run inference; a regular key is the reverse. Screens gate on
 * `lib/api/capabilities.ts` instead of discovering this via a 403.
 */

import type { z } from 'zod';

import { request, requestTyped } from './client';
import { FRONTEND_BASE_URL } from '../catalog/vendorLogos';
import { INTEGRATIONS_URL, KEYS_URL, MANAGEMENT_KEYS_URL, WORKSPACES_URL } from './capabilities';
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
  deleteByokResponseSchema,
  deleteGuardrailResponseSchema,
  deleteKeyResponseSchema,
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
  type Model,
  modelDetailSchema,
  type ModelEndpoint,
  modelEndpointsEnvelopeSchema,
  modelListSchema,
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
  workspaceListSchema,
} from './schemas';
import { encodeModelId } from './openrouterModelId';
import { collectAllPages, sanitizeTotalCount } from './openrouterPaging';

export { encodeModelId, isSafeIdentifier } from './openrouterModelId';

/** Reset intervals the workspace-budget routes accept. `lifetime` is
 * readable but not writable (it is stored as `reset_interval: null`). */
export type BudgetInterval = 'daily' | 'weekly' | 'monthly' | 'lifetime';

/* --------------------------------------------------------- key / account -- */

/** `GET /api/v1/key` — works with both credential classes, so it is how the
 * app discovers which it holds. Never returns the raw key, only a redacted
 * `label`. */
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

export interface AnalyticsQueryInput {
  metrics: string[];
  dimensions?: string[];
  timeRange?: { start: string; end: string };
  granularity?: string;
  filters?: {
    field: string;
    operator: string;
    value: string | number | (string | number)[];
    include_unset?: boolean;
  }[];
  orderBy?: { field: string; direction: 'asc' | 'desc' };
  groupLimit?: number;
  limit?: number;
}

/** `POST /api/v1/analytics/query` — **Management key required.** The only
 * route returning a server-side time series with grouping dimensions, so
 * spend-over-time and per-model/per-key breakdowns are one request each. */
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
    // A pure read over POST: replaying it cannot change server state.
    { method: 'POST', path: '/analytics/query', body, signal, idempotent: true },
    analyticsQuerySchema
  );
}

/** Convenience: unwrap the nested `data.data` row array. */
export function analyticsRows(response: AnalyticsQueryResponse): AnalyticsRow[] {
  return response.data.data;
}

/**
 * Deadline for the large-payload reads (`fetchActivity`, `fetchModels`,
 * `fetchGenerationContent`): triple the default. The catalog is ~1MB —
 * ~27s of transfer at 300kbps, past the 20s default on every attempt, and
 * timeouts are never retried — so on a slow link these could never load.
 * 60s still bounds a genuine hang. Not applied to `queryAnalytics`, whose
 * payload is caller-limit-driven.
 */
const LARGE_PAYLOAD_TIMEOUT_MS = 60_000;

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
      timeoutMs: LARGE_PAYLOAD_TIMEOUT_MS,
    },
    activitySchema
  );
  return res.data;
}

/* ---------------------------------------------------------------- models -- */

/**
 * `GET /api/v1/models` — public, fetched without a credential.
 * `output_modalities=all` is deliberate: the route defaults to `text`, which
 * silently omits every non-text model. Fetch `all` once and filter
 * client-side (`/models/user` ignores search filters and cannot back one).
 */
export async function fetchModels(signal?: AbortSignal): Promise<Model[]> {
  const res = await requestTyped(
    {
      path: '/models',
      auth: false,
      query: { output_modalities: 'all' },
      signal,
      timeoutMs: LARGE_PAYLOAD_TIMEOUT_MS,
    },
    modelListSchema
  );
  return res.data;
}

/** `GET /api/v1/model/{author}/{slug}` — singular; the plural form 404s. */
export async function fetchModel(modelId: string, signal?: AbortSignal): Promise<Model> {
  const res = await requestTyped(
    { path: `/model/${encodeModelId(modelId)}`, auth: false, signal },
    modelDetailSchema
  );
  return res.data;
}

/**
 * `GET /api/v1/models/{author}/{slug}/endpoints` — plural, unlike `fetchModel`.
 * The per-provider list (price/uptime per provider); latency/throughput
 * fields are null in practice, so screens compare price and uptime. The
 * response wraps the model and its endpoints in one envelope.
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

/* ------------------------------------------------------------ generation -- */

/** `GET /api/v1/generation?id=` — per-request metadata. Regular keys allowed. */
export async function fetchGeneration(id: string, signal?: AbortSignal): Promise<Generation> {
  const res = await requestTyped({ path: '/generation', query: { id }, signal }, generationSchema);
  return res.data;
}

/* `GET /api/v1/generation/content?id=` — stored prompt/completion/error.
 * Populated only when Input & Output Logging was on at generation time, so
 * an error here is an expected state for the UI, not a bug. */
export async function fetchGenerationContent(
  id: string,
  signal?: AbortSignal
): Promise<GenerationContent> {
  const res = await requestTyped(
    // Extended deadline as for the catalog (see LARGE_PAYLOAD_TIMEOUT_MS).
    { path: '/generation/content', query: { id }, signal, timeoutMs: LARGE_PAYLOAD_TIMEOUT_MS },
    generationContentSchema
  );
  return res.data;
}

/* ------------------------------------------------------------------ keys -- */

/* `GET /api/v1/keys` — **Management key required.** Offset-only pagination
 * (no `limit`, cursor or total). Disabled keys are omitted by default, so
 * callers that need them must ask explicitly. */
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

/* Every API key, walking `offset` to an empty/short page (deduped by hash).
 * `/keys` has no total or limit, so the server page size is observed from
 * page one and pages are speculated four-wide. Throws on no-progress or
 * runaway so page one is never presented as the whole roster. */
export async function fetchAllApiKeys(signal?: AbortSignal): Promise<ApiKey[]> {
  const res = await collectAllPages<ApiKey>({
    // `0` = unknown page size: the collector steps by the observed size.
    pageSize: 0,
    maxPages: 100,
    speculateWithoutTotal: true,
    // Hashless rows are page-relative, so a server ignoring `offset`
    // dedupes to a prompt no-progress rejection.
    identityOf: (row, indexInPage) =>
      row.hash ??
      `__nohash_${indexInPage}:${row.name ?? ''}|${row.label ?? ''}|${row.created_at ?? ''}|${row.creator_user_id ?? ''}`,
    fetchPage: async (offset) => ({
      data: await fetchApiKeys({ offset, includeDisabled: true }, signal),
      totalCount: null,
    }),
    noProgressMessage: 'Every key could not be read, so the full list is unavailable.',
    overflowMessage:
      'There are more keys than can be read at once, so the full list is unavailable.',
  });
  return res.data;
}

/* Body for `POST /api/v1/keys`. Create and update accept different fields,
 * so this type is separate from `KeyUpdateInput`: `PATCH` rejects unknown
 * fields (e.g. `expires_at`) with a 400 for the whole request. Note the real
 * wire names are `include_byok_in_limit` and `disabled` — an ignored field
 * on a spend cap would report a limit the server never stored. */
export interface KeyCreateInput {
  /** Required by the route (`minLength: 1`, else 400). Typed present so a
   * form can submit nameless and surface the rejection. */
  name: string;
  /** USD spend cap. `null` means unlimited. */
  limit?: number | null;
  limit_reset?: 'daily' | 'weekly' | 'monthly' | null;
  include_byok_in_limit?: boolean;
  /** ISO-8601 UTC with mandatory seconds (`YYYY-MM-DDTHH:MM:SSZ`); minute
   * precision or a Unix-seconds number is rejected. Create-only. */
  expires_at?: string | null;
  workspace_id?: string;
  creator_user_id?: string | null;
  /** Partner attribution, nested (`external: { user }`, not flat). */
  external?: { user: string; api_key?: string };
}

/** `PATCH /api/v1/keys/{hash}` fields. `expires_at`, `workspace_id`,
 * `creator_user_id` and `external` are not part of the update route. */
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
  // Probe with `in` so each overload copies only keys its route accepts.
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

/* `POST /api/v1/keys` — **Management key required.** The returned `key` is
 * the only time the raw secret is available; shown once, never persisted. */
export async function createApiKey(
  input: KeyCreateInput,
  signal?: AbortSignal
): Promise<CreatedApiKey> {
  // No `idempotent`: replaying would mint a second live key.
  return requestTyped(
    { method: 'POST', path: '/keys', body: toKeyBody(input), signal },
    createdApiKeySchema
  );
}

/** `GET /api/v1/keys/{hash}` — **Management key required.** */
export async function fetchApiKey(hash: string, signal?: AbortSignal): Promise<ApiKey> {
  const res = await requestTyped(
    { path: `/keys/${encodeURIComponent(hash)}`, signal },
    apiKeyEnvelopeSchema
  );
  return res.data;
}

/** `PATCH /api/v1/keys/{hash}` — **Management key required.** */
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
 * Only `{ deleted: true }` counts as success: any other 2xx body must not
 * report a deletion the user cannot retry. The remedy is class-aware
 * (`isManagementKey` from the caller's cache): the two key classes are
 * revoked on different settings pages, and an unknown class names both
 * pages with no link. This layer never guesses the class.
 */
export async function deleteApiKey(
  hash: string,
  signal?: AbortSignal,
  options?: { isManagementKey?: boolean | null }
): Promise<void> {
  const res = await request({
    method: 'DELETE',
    path: `/keys/${encodeURIComponent(hash)}`,
    signal,
  });
  const parsed = deleteKeyResponseSchema.safeParse(res);
  if (!parsed.success || parsed.data.deleted !== true) {
    const isManagementKey = options?.isManagementKey;
    throw new ApiError({
      kind: 'bad_request',
      message: 'OpenRouter did not confirm that key was deleted.',
      remedy:
        isManagementKey === true
          ? 'Try again. If it persists, delete it at openrouter.ai/settings/management-keys.'
          : isManagementKey === false
            ? 'Try again. If it persists, delete it at openrouter.ai/settings/keys.'
            : 'Try again. If it persists, delete it at openrouter.ai/settings/keys or openrouter.ai/settings/management-keys.',
      remedyUrl:
        isManagementKey === true
          ? MANAGEMENT_KEYS_URL
          : isManagementKey === false
            ? KEYS_URL
            : null,
    });
  }
}

/* ------------------------------------------------- catalog metadata ------ */

/** `GET /api/v1/providers` — public. Always use `slug`, never a derived one. */
export async function fetchProviders(signal?: AbortSignal): Promise<Provider[]> {
  const res = await requestTyped({ path: '/providers', auth: false, signal }, providerListSchema);
  return res.data;
}

/* `GET /api/frontend/v1/all-providers` — the site's provider list, read for
 * `icon.url`. Undocumented, so unauthenticated (never send the key to an
 * unpublished route); callers treat failure as "no icons". */
export async function fetchProviderIcons(signal?: AbortSignal): Promise<FrontendProvider[]> {
  const res = await requestTyped(
    { baseUrl: FRONTEND_BASE_URL, path: '/all-providers', auth: false, signal },
    frontendProviderListSchema
  );
  return res.data;
}

/* `GET /api/v1/organization/members` — **Management key required.** Returns
 * `{ data, totalCount }` so a truncated page is distinguishable from a
 * complete roster. */
export async function fetchOrganizationMembers(
  params: { offset?: number; limit?: number } = {},
  signal?: AbortSignal
): Promise<{ data: OrganizationMember[]; totalCount: number | null }> {
  const res = await requestTyped(
    {
      path: '/organization/members',
      query: { offset: params.offset, limit: params.limit },
      signal,
    },
    organizationMemberListSchema
  );
  return { data: res.data, totalCount: sanitizeTotalCount(res.total_count) };
}

/* Every organization member, paging to completion (deduped by member id;
 * id-less rows dedupe on content at their within-page index). Used by the
 * guardrail assignment picker, where a first-page cut would silently make
 * later members unassignable. */
export async function fetchAllOrganizationMembers(
  signal?: AbortSignal
): Promise<{ data: OrganizationMember[]; totalCount: number | null }> {
  return collectAllPages<OrganizationMember>({
    pageSize: 100,
    maxPages: 100,
    identityOf: (row, indexInPage) =>
      row.id ??
      `__noid_${indexInPage}:${(row.email ?? '').toLowerCase()}|${row.first_name ?? ''}|${row.last_name ?? ''}|${row.role ?? ''}`,
    fetchPage: (offset) => fetchOrganizationMembers({ offset, limit: 100 }, signal),
    noProgressMessage: 'Every member could not be read, so the full roster is unavailable.',
    overflowMessage:
      'There are more members than can be read at once, so the full roster is unavailable.',
  });
}

/* ------------------------------------------------------------------ byok -- */

/** `GET /api/v1/byok` — **Management key required.** Unlike `/keys`, this
 * route reports a real `total_count`. */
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
  return { data: res.data, totalCount: sanitizeTotalCount(res.total_count) };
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

/* `PATCH /api/v1/byok/{id}` accepts a narrower field set than `POST`:
 * neither `provider` nor `workspace_id`. */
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

/* `DELETE /api/v1/byok/{id}` — **Management key required.** Irreversible.
 * Only the documented `200 { deleted: true }` counts as confirmed; any
 * other 2xx must not close the sheet as "deleted". */
export async function deleteByokCredential(id: string, signal?: AbortSignal): Promise<void> {
  const res = await request({
    method: 'DELETE',
    path: `/byok/${encodeURIComponent(id)}`,
    signal,
  });
  const parsed = deleteByokResponseSchema.safeParse(res);
  if (!parsed.success || parsed.data.deleted !== true) {
    throw new ApiError({
      kind: 'bad_request',
      message: 'OpenRouter did not confirm that the BYOK credential was deleted.',
      remedy: 'Try again. If it persists, delete it at openrouter.ai/settings/integrations.',
      remedyUrl: INTEGRATIONS_URL,
    });
  }
}

/* ------------------------------------------------------------ workspaces -- */

/* `GET /api/v1/workspaces` — **Management key required.** Returns
 * `{ data, totalCount }` so completeness is distinguishable from a page. */
export async function fetchWorkspaces(
  params: { offset?: number; limit?: number } | AbortSignal = {},
  signal?: AbortSignal
): Promise<{ data: Workspace[]; totalCount: number | null }> {
  const isSignal = (v: unknown): v is AbortSignal =>
    typeof v === 'object' && v !== null && 'aborted' in v && 'addEventListener' in v;
  const query = isSignal(params) ? {} : params;
  const sig = isSignal(params) ? params : signal;
  const res = await requestTyped(
    { path: '/workspaces', query: { offset: query.offset, limit: query.limit }, signal: sig },
    workspaceListSchema
  );
  return { data: res.data, totalCount: sanitizeTotalCount(res.total_count) };
}

/* `GET /api/v1/workspaces/{workspace_ref}/budgets` — **Management key
 * required.** The parameter is `workspace_ref` (slug or UUID); the app
 * passes the UUID `/workspaces` returns. */
export async function fetchWorkspaceBudgets(
  workspaceId: string,
  signal?: AbortSignal
): Promise<WorkspaceBudget[]> {
  const res = await requestTyped(
    { path: `/workspaces/${encodeURIComponent(workspaceId)}/budgets`, signal },
    workspaceBudgetListSchema
  );
  // Unwrap here; the schema also tolerates a bare-array body.
  return Array.isArray(res) ? res : res.data;
}

/* `PUT` the cap for one reset interval. `limit_usd` must be > 0; clearing
 * a cap is a `DELETE` (`deleteWorkspaceBudget`), not a `PUT` of 0. */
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
      remedy: 'Try again. If it persists, edit the workspace at openrouter.ai/workspaces.',
      remedyUrl: WORKSPACES_URL,
    });
  }
}

/* ----------------------------------------------------------- guardrails -- */

/* `GET /api/v1/guardrails` — **Management key required.** The policy layer
 * restricting models/providers/regions and capping spend for a set of keys. */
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
  return { data: res.data, totalCount: sanitizeTotalCount(res.total_count) };
}

/* `POST`/`PATCH` body for a guardrail (same field set on both routes).
 * Models the full wire write surface so a read value can echo back untouched.
 * The app edits name/description, the spend cap, `include_byok_in_budgets`
 * and the per-provider ZDR flags; allow/deny lists, training flags and
 * content filters are read-only here (edited on the web) — the editor must
 * not offer controls for them. Enum fields are the narrow write choices: a
 * read-back unknown value must be narrowed before it is sent. */
interface GuardrailWriteFields {
  description?: string | null;
  workspace_id?: string | null;
  /** USD cap. `null` means uncapped, as it does for a key or a workspace. */
  limit_usd?: number | null;
  reset_interval?: 'daily' | 'weekly' | 'monthly' | null;
  include_byok_in_budgets?: boolean;
  /** `allowed_*` = allow-list, `ignored_*` = deny-list. `null` inherits the
   * default; `[]` permits nothing. The UI must not collapse one into the other. */
  allowed_models?: string[] | null;
  ignored_models?: string[] | null;
  allowed_providers?: string[] | null;
  ignored_providers?: string[] | null;
  allowed_data_regions?: GuardrailDataRegion[] | null;
  /** Deprecated master ZDR switch: when present it is copied into every
   * unnamed per-provider field — a five-field write. Omit for other edits. */
  enforce_zdr?: boolean | null;
  /** Per-provider ZDR flags — the authority; `enforce_zdr` sets all five. */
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
      // No web path is verified for guardrail deletion, so none is named.
      remedy: 'Try again. If it persists, contact OpenRouter support for help removing it.',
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

/* Walks a paged assignment route to completion. Bulk counters are only
 * honest over every page; `totalCount` stays the server's word, never
 * `data.length`. */
async function collectAssignmentPages<T>(
  pageSize: number,
  identityOf: (row: T) => string,
  fetchPage: (offset: number) => Promise<{ data: T[]; totalCount: number | null }>
): Promise<{ data: T[]; totalCount: number | null }> {
  return collectAllPages<T>({
    pageSize,
    maxPages: ASSIGNMENT_MAX_PAGES,
    identityOf: (row) => identityOf(row),
    fetchPage,
    noProgressMessage:
      'Every guardrail assignment could not be read, so assignment counts are unavailable.',
    overflowMessage:
      'There are more guardrail assignments than can be read at once, so assignment counts are unavailable.',
  });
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
  return collectAssignments(
    (offset, limit) =>
      requestTyped(
        { path: '/guardrails/assignments/keys', query: { offset, limit }, signal },
        keyAssignmentListSchema
      ).then((res) => ({ data: res.data, totalCount: sanitizeTotalCount(res.total_count) })),
    params,
    // Guardrail+key, not bare key_hash: one key can be in several guardrails.
    (row) => row.id ?? `${row.guardrail_id ?? ''}:${row.key_hash}`
  );
}

/** Every member assignment on the account, across all guardrails. */
export async function fetchAllMemberAssignments(
  params: { offset?: number; limit?: number } = {},
  signal?: AbortSignal
): Promise<{ data: MemberAssignment[]; totalCount: number | null }> {
  return collectAssignments(
    (offset, limit) =>
      requestTyped(
        { path: '/guardrails/assignments/members', query: { offset, limit }, signal },
        memberAssignmentListSchema
      ).then((res) => ({ data: res.data, totalCount: sanitizeTotalCount(res.total_count) })),
    params,
    (row) => row.id ?? `${row.guardrail_id ?? ''}:${row.user_id}:${row.organization_id ?? ''}`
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
  return { data: res.data, totalCount: sanitizeTotalCount(res.total_count) };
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
  return { data: res.data, totalCount: sanitizeTotalCount(res.total_count) };
}

/* Every key assignment of one guardrail, across all pages. The assign
 * picker subtracts this from the roster, so one page would offer keys
 * beyond page 1 for assignment again. */
export async function fetchAllGuardrailKeyAssignments(
  guardrailId: string,
  params: { offset?: number; limit?: number } = {},
  signal?: AbortSignal
): Promise<{ data: KeyAssignment[]; totalCount: number | null }> {
  return collectAssignments(
    (offset, limit) => fetchGuardrailKeyAssignments(guardrailId, { offset, limit }, signal),
    params,
    (row) => row.id ?? row.key_hash
  );
}

/** Every member assignment of one guardrail, across all pages. */
export async function fetchAllGuardrailMemberAssignments(
  guardrailId: string,
  params: { offset?: number; limit?: number } = {},
  signal?: AbortSignal
): Promise<{ data: MemberAssignment[]; totalCount: number | null }> {
  return collectAssignments(
    (offset, limit) => fetchGuardrailMemberAssignments(guardrailId, { offset, limit }, signal),
    params,
    (row) => row.id ?? `${row.user_id}:${row.organization_id ?? ''}`
  );
}

/** Single-page read when `offset` is explicit; otherwise walk to completion. */
async function collectAssignments<T>(
  fetchPage: (offset: number, limit?: number) => Promise<{ data: T[]; totalCount: number | null }>,
  params: { offset?: number; limit?: number },
  identityOf: (row: T) => string
): Promise<{ data: T[]; totalCount: number | null }> {
  if (params.offset !== undefined) return fetchPage(params.offset, params.limit);
  return collectAssignmentPages(params.limit ?? ASSIGNMENT_PAGE_SIZE, identityOf, (offset) =>
    fetchPage(offset, params.limit ?? ASSIGNMENT_PAGE_SIZE)
  );
}

/* The four assignment writes: POST over an id list, all idempotent
 * (re-assigning changes nothing) so the client may retry them. The returned
 * count is the server's word on what changed. */
export async function assignKeysToGuardrail(
  guardrailId: string,
  keyHashes: string[],
  signal?: AbortSignal
): Promise<number> {
  const res = await postAssignment(
    `/guardrails/${encodeURIComponent(guardrailId)}/assignments/keys`,
    { key_hashes: keyHashes },
    assignedCountSchema,
    signal
  );
  return res.assigned_count;
}

export async function unassignKeysFromGuardrail(
  guardrailId: string,
  keyHashes: string[],
  signal?: AbortSignal
): Promise<number> {
  const res = await postAssignment(
    `/guardrails/${encodeURIComponent(guardrailId)}/assignments/keys/remove`,
    { key_hashes: keyHashes },
    unassignedCountSchema,
    signal
  );
  return res.unassigned_count;
}

export async function assignMembersToGuardrail(
  guardrailId: string,
  memberUserIds: string[],
  signal?: AbortSignal
): Promise<number> {
  const res = await postAssignment(
    `/guardrails/${encodeURIComponent(guardrailId)}/assignments/members`,
    { member_user_ids: memberUserIds },
    assignedCountSchema,
    signal
  );
  return res.assigned_count;
}

export async function unassignMembersFromGuardrail(
  guardrailId: string,
  memberUserIds: string[],
  signal?: AbortSignal
): Promise<number> {
  const res = await postAssignment(
    `/guardrails/${encodeURIComponent(guardrailId)}/assignments/members/remove`,
    { member_user_ids: memberUserIds },
    unassignedCountSchema,
    signal
  );
  return res.unassigned_count;
}

async function postAssignment<S extends z.ZodType<any, any, any>>(
  path: string,
  body: Record<string, unknown>,
  schema: S,
  signal?: AbortSignal
): Promise<z.infer<S>> {
  return requestTyped({ method: 'POST', path, body, signal, idempotent: true }, schema);
}
