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
 *   - `fetchModelCount`, `fetchByokCredential`, `fetchWorkspaceBudget`,
 *     `deleteWorkspaceBudget`, `fetchAllKeyAssignments`,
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
 * The guardrail wrappers are a third category: they are reached by
 * `app/guardrails.tsx`. Workspace lifecycle writes (create/update/delete a
 * workspace, its membership) have no surface and were deleted rather than
 * left as epoch-rewritten dead code; the budget wrappers the Workspaces
 * screen uses remain.
 */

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
  workspaceListSchema,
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
 * Deadline for the large-payload reads (`fetchActivity`, `fetchModels`,
 * `fetchGenerationContent`), triple the default per-attempt timeout. The
 * catalog is ~1MB: at 300kbps it needs ~27s of body transfer, past the 20s
 * default on every attempt, and a timeout is never auto-retried — so on a
 * slow link the models tab could never load at all, however many times the
 * user retried. `fetchActivity` has the identical shape: one unpaged
 * request returning a row per (date × model × endpoint) over 30 completed
 * days, with no `limit` to shrink, so an active account's rollup likewise
 * exceeds 20s of body transfer on every attempt at 300kbps. 60s still
 * bounds a genuine hang; it just stops the deadline, rather than the
 * connection, deciding. Deliberately **not** applied to `queryAnalytics`,
 * whose payload is caller-limit-driven.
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

/**
 * Whether a model id (or a provider routing tag, which has the same
 * `author/slug`-plus-dots shape) is safe to fetch with, echo, copy, and build
 * URLs from: a bounded plain identifier — never whitespace/control/BiDi/
 * zero-width or other format characters, ill-formed (lone-surrogate) strings,
 * backslash/`%`/`#`/`?`, and no empty
 * or dot segments. This is the one shared
 * validity check: `encodeModelId` (hence `fetchModel`/`fetchModelEndpoints`)
 * enforces it before any request is built, and the model screen's decode and
 * provider-tag sanitising, plus `modelPageUrl` in `capabilities.ts`, are
 * expected to agree with it rather than re-derive their own notion of a safe
 * id. A rejected id here never reaches a query key, a clipboard write, or an
 * echoed error string.
 */
/**
 * Whether a string is well-formed UTF-16 (no unpaired surrogates) \u2014 the same
 * rejection the mirrors of {@link isSafeIdentifier} already apply
 * (`isSafeModelIdentifier` in `./schemas`, `isCatalogModelId` in the Models
 * tab). A lone surrogate passes every
 * character-class check, then throws `URIError: URI malformed` the first
 * time anything percent-encodes it. `String.prototype.isWellFormed`
 * (ES2024) where the engine has it, with a surrogate-pair scan as the
 * fallback for older Hermes.
 */
function isWellFormedString(value: string): boolean {
  const candidate = value as string & { isWellFormed?: () => boolean };
  if (typeof candidate.isWellFormed === 'function') return candidate.isWellFormed();
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

export function isSafeIdentifier(value: string): boolean {
  if (!value || value.length > 256) return false;
  if (!isWellFormedString(value)) return false;
  // U+200B\u2013U+200F (zero-width space/joiners + LRM/RLM) and U+2060\u2013U+206F
  // (word joiner + deprecated format chars) are contiguous ranges: a set
  // naming only the BiDi members (200E/200F, 2066\u20132069) let invisible
  // format characters ride through every surface that shares this check.
  if (/[\s\u0000-\u001F\u007F\u061C\u200B-\u200F\u202A-\u202E\u2060-\u206F\\%#?]/.test(value))
    return false;
  return value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/**
 * Encodes a model id segment-wise for a path: ids are `author/slug`, the
 * author segment may carry a colon variant, and each segment is escaped on
 * its own so the `/` separators survive. Validity is {@link isSafeIdentifier}
 * — the same check the decode, fetch, page-URL and provider-tag paths share —
 * so an id one surface accepts is accepted by every other. Rejecting
 * empty/dot segments matters beyond tidiness: `..` would traverse out of
 * `/model` (WHATWG parsers treat `%2E%2E` as a dot segment too, so escaping
 * would not have helped), and `%` itself is refused rather than decoded a
 * second time into a traversal.
 */
export function encodeModelId(modelId: string): string {
  if (!isSafeIdentifier(modelId)) {
    throw new ApiError({ kind: 'bad_request', message: 'That model id is not valid.' });
  }
  try {
    return modelId
      .split('/')
      .map((part) => encodeURIComponent(part))
      .join('/');
  } catch {
    // Belt-and-braces for the `isSafeIdentifier` gate above: on an engine
    // whose well-formedness scan ever disagreed with its encoder, a raw
    // `URIError: URI malformed` must not escape as anything but the
    // documented bad-request ApiError callers already handle.
    throw new ApiError({ kind: 'bad_request', message: 'That model id is not valid.' });
  }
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
    // Large stored payloads get the same extended deadline as the catalog
    // (see `LARGE_PAYLOAD_TIMEOUT_MS`): a slow link must not make a big
    // generation's content unreadable on every retry.
    { path: '/generation/content', query: { id }, signal, timeoutMs: LARGE_PAYLOAD_TIMEOUT_MS },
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
 * Every API key on the account, walking `offset` to an empty or short page
 * (deduped by hash, no-progress guarded). Picker-scoped for guardrail
 * assignment: `/keys` reports no total and takes no limit, so the server
 * chooses the page size and an empty/short page is the honest terminator.
 * Pages after the first are speculated four-wide (see `collectAllPages`),
 * and one terminator fetch past the 100th data page is allowed, so a roster
 * of exactly 100 pages is complete rather than an overflow. Throws on
 * no-progress/runaway so a first page is never presented as the whole roster.
 */
export async function fetchAllApiKeys(signal?: AbortSignal): Promise<ApiKey[]> {
  const res = await collectAllPages<ApiKey>({
    // No `limit` on this route: the page size is whatever the server sends,
    // observed from page one. `0` marks "unknown" — the collector steps by
    // the observed size instead of a requested one.
    pageSize: 0,
    maxPages: 100,
    speculateWithoutTotal: true,
    // Hashless rows are page-relative: the same row repeated by a server
    // that ignores `offset` lands at the same within-page index with the
    // same content, so it dedupes to a prompt no-progress rejection instead
    // of minting fresh identities until the page bound. Distinct hashless
    // rows keep distinct content, so they are not collapsed with each other.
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

/** Options for {@link deleteApiKey}'s unconfirmed-delete remedy. */
export interface DeleteApiKeyOptions {
  /**
   * The class of the row being deleted, as the server reported it
   * (`is_management_key` on the `/keys` record): `true` for a Management
   * key, `false` for a regular key, and `null`/`undefined` when the class
   * is unknown — no cached row, or a row whose flag the server did not
   * report (the schema admits the flag as `softBool.nullish()`, so absent
   * is a real state, not `false`). The caller resolves this from its cache
   * (see `useDeleteApiKey` in `hooks/queries.ts`); this layer never guesses.
   */
  isManagementKey?: boolean | null;
}

/**
 * `DELETE /api/v1/keys/{hash}` — **Management key required.** Irreversible.
 *
 * Asserted *positively*: only `{ deleted: true }` counts as success. Testing
 * for an explicit `false` would report a 2xx carrying an unexpected body — a
 * 204, an empty object, a shape change — as a successful deletion, and a key
 * the user believes they deleted is worse than an error they can retry.
 *
 * The unconfirmed-delete remedy is class-aware, because the two key classes
 * are revoked on different pages: a Management key lives under
 * Settings → Management Keys, a regular key under Settings → API Keys, and
 * sending the user (with a tappable link) to the regular-keys page for a
 * Management key strands them on a page that does not list the key they are
 * trying to delete. When the class is unknown the remedy names *both*
 * pages and carries no link (`remedyUrl: null`) — two destinations cannot
 * share one link row, and a wrong link is worse than none.
 */
export async function deleteApiKey(
  hash: string,
  signal?: AbortSignal,
  options?: DeleteApiKeyOptions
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
 * A server total is only usable as a walk target when it is a non-negative
 * integer. The numeric schema admits any finite number, so a negative or
 * fractional `total_count` would otherwise make `data.length >= total`
 * trivially true on page one and declare a truncated roster complete;
 * anything unusable degrades to "unknown total" (`null`) and the walk
 * terminates on page shape (empty/short) instead.
 */
function sanitizeTotalCount(value: number | null | undefined): number | null {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= 0
    ? value
    : null;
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

/**
 * Bounded-parallel page collector.
 *
 * Three walks share the honesty rules that a truncated or duplicated roster
 * must never be declared complete:
 *
 *  - **Known total.** Speculates the remaining offsets four-wide, then
 *    requires the deduped rows to number *exactly* the server total (and the
 *    raw rows fetched to number exactly it too). Fewer means a page repeated
 *    or vanished; more means duplicates under a stale/shrinking total. Either
 *    way the sequential walk re-reads and rejects rather than returning a
 *    miscounted roster. A negative or fractional total is sanitised to
 *    "unknown" before any of this, so it cannot make the first page pass.
 *  - **Unknown total, sequential.** Stepping is by *rows received*, and with
 *    no total a page shorter than the full pages before it (or an empty
 *    page) terminates. The first page sets the observed page size, so a
 *    server capping pages below the requested `limit` does not end the walk
 *    after page one. With a total, short pages do not terminate: the walk
 *    continues by offset until the total is met exactly (or an empty page /
 *    overshoot rejects it).
 *  - **Unknown total, speculated** (`speculateWithoutTotal`, for routes with
 *    no `limit` at all such as `/keys`). After page one the observed page
 *    size steps offsets four-wide; an empty or short page ends the walk and
 *    anything fetched past it in the same batch is ignored. One terminator
 *    fetch is allowed past the `maxPages`-th data page, so a roster of
 *    exactly `maxPages` pages (followed by an empty page) is complete, not
 *    an overflow. Any anomaly falls back to the sequential walk, which
 *    rejects a repeated page as no-progress instead of inflating the roster.
 *
 *  - **Seeded fallback.** An anomaly or a failed speculative batch never
 *    discards work already fetched: batches settle with `allSettled`, each
 *    page is validated as it is accepted, and the sequential fallback is
 *    seeded with every *leading complete* page (the consecutive validated
 *    pages before the first anomaly/failure), so it re-fetches only from
 *    the first gap. Seeded pages run through the sequential walk's own
 *    dedupe/total/short-page checks, so seeding cannot smuggle a duplicate
 *    or truncated page past them. A batch failure therefore surfaces only
 *    if the serial continuation of the gap page fails too (a first-page
 *    failure, or a cancellation, throws at once). No partial roster is
 *    ever returned: the continuation either completes the walk honestly
 *    or the whole walk throws.
 *
 * `identityOf` receives the row's index *within its page*. Content-based
 * identities (assignments, id-less members, hash-less keys) therefore see
 * the same value for the same row when a server ignoring `offset` repeats
 * page one, and dedupe fires; position-only identities minted from a running
 * global offset never would.
 */
async function collectAllPages<T>(opts: {
  /** Requested page size, or `0` when the route takes no `limit` and the server chooses. */
  pageSize: number;
  maxPages: number;
  identityOf: (row: T, indexInPage: number) => string;
  fetchPage: (offset: number) => Promise<{ data: T[]; totalCount: number | null }>;
  /** Speculate four-wide even without a server total (stepping by the observed page size). */
  speculateWithoutTotal?: boolean;
  noProgressMessage: string;
  overflowMessage: string;
}): Promise<{ data: T[]; totalCount: number | null }> {
  const { pageSize, maxPages, identityOf } = opts;
  const noProgress = () =>
    new ApiError({ kind: 'server', message: opts.noProgressMessage, remedy: null });
  const overflow = () =>
    new ApiError({ kind: 'server', message: opts.overflowMessage, remedy: null });

  type Page = { data: T[]; totalCount: number | null };
  const fetchAnchoredPage = async (offset: number): Promise<Page> => {
    const res = await opts.fetchPage(offset);
    return { data: res.data, totalCount: sanitizeTotalCount(res.totalCount) };
  };
  const dedupeInto = (page: Page, data: T[], seen: Set<string>): number => {
    let added = 0;
    page.data.forEach((row, indexInPage) => {
      const identity = identityOf(row, indexInPage);
      if (seen.has(identity)) return;
      seen.add(identity);
      data.push(row);
      added += 1;
    });
    return added;
  };

  // A cancelled walk must not "continue": the continuation would only
  // re-issue requests against an aborted signal (or, worse, a screen the
  // user has left). Cancellation is the one batch failure that throws
  // immediately instead of resuming serially from the gap.
  const isCancelled = (err: unknown): boolean =>
    err instanceof ApiError && err.kind === 'cancelled';

  /**
   * The sequential walk, optionally seeded with already-fetched leading
   * pages. Seeded pages are consumed through exactly the same checks as
   * fetched ones (dedupe/no-progress, exact total, short-page termination)
   * in seeded order — only the network fetch is skipped — and paging then
   * continues by rows received from the first unseeded offset, so an
   * anomaly/failure fallback never re-walks pages that were already read
   * complete and in order.
   */
  const sequentialFrom = async (seedPages: readonly Page[] = []): Promise<Page> => {
    const data: T[] = [];
    const seen = new Set<string>();
    let totalCount: number | null = null;
    let offset = 0;
    let observedPageSize: number | null = null;
    let complete = false;
    const seeds = seedPages.map((page) => ({
      data: page.data,
      totalCount: sanitizeTotalCount(page.totalCount),
    }));
    let seedIndex = 0;
    // `page === maxPages` is the terminator-only iteration: exactly
    // `maxPages` data pages may still prove complete with one empty fetch,
    // while a further data page there is a genuine overflow.
    for (let page = 0; page <= maxPages && !complete; page++) {
      const seed = seedIndex < seeds.length ? seeds[seedIndex++] : undefined;
      const res = seed ?? (await fetchAnchoredPage(offset));
      if (res.totalCount !== null) totalCount = res.totalCount;
      if (res.data.length === 0) {
        // An empty page before the server total is met is a truncated
        // roster, not a terminator — declaring it complete would present a
        // partial list as the whole one.
        if (totalCount !== null && data.length !== totalCount) throw noProgress();
        complete = true;
        break;
      }
      const added = dedupeInto(res, data, seen);
      if (added === 0) throw noProgress();
      offset += res.data.length;
      const previousObserved = observedPageSize;
      if (previousObserved === null || res.data.length > previousObserved) {
        observedPageSize = res.data.length;
      }
      if (page === maxPages) throw overflow();
      if (totalCount !== null) {
        if (data.length > totalCount) throw noProgress();
        if (data.length === totalCount) {
          complete = true;
          break;
        }
        continue;
      }
      // No total to aim at: a page short against the full pages before it is
      // the last one. The first page only *sets* the observed size, so a
      // server capping below the requested limit keeps paging by offset.
      if (previousObserved !== null && res.data.length < previousObserved) {
        complete = true;
        break;
      }
    }
    if (!complete) throw overflow();
    return { data, totalCount };
  };

  const first = await fetchAnchoredPage(0);

  // No server total: speculate by observed page size only where the caller
  // opted in (routes with no `limit`); otherwise walk sequentially, which
  // now tracks the observed size and so survives a capped page size.
  if (first.totalCount === null) {
    if (!opts.speculateWithoutTotal || first.data.length === 0) {
      return sequentialFrom([first]);
    }
    const data: T[] = [];
    const seen = new Set<string>();
    // Every accepted page is retained so an anomaly/failure fallback can
    // seed the sequential walk with the leading complete pages instead of
    // re-reading the whole roster one page at a time.
    const pages: Page[] = [first];
    dedupeInto(first, data, seen);
    const observed = first.data.length;
    let dataPages = 1;
    let nextOffset = observed;
    for (;;) {
      if (dataPages >= maxPages) {
        let terminator: Page;
        try {
          terminator = await fetchAnchoredPage(nextOffset);
        } catch (err) {
          // Resume serially from the gap (the terminator offset); the
          // seeded walk throws that same failure only if its own fetch of
          // the page fails too. A cancellation never resumes.
          if (isCancelled(err)) throw err;
          return sequentialFrom(pages);
        }
        if (terminator.data.length === 0) return { data, totalCount: null };
        const probe: T[] = [];
        const probeSeen = new Set(seen);
        if (dedupeInto(terminator, probe, probeSeen) === 0) return sequentialFrom(pages);
        throw overflow();
      }
      const batchCount = Math.min(4, maxPages - dataPages);
      const batchOffsets = Array.from({ length: batchCount }, (_, i) => nextOffset + i * observed);
      const results = await Promise.allSettled(
        batchOffsets.map((offset) => fetchAnchoredPage(offset))
      );
      let terminated = false;
      for (const result of results) {
        if (result.status === 'rejected') {
          // Keep only the leading complete pages (`pages` holds exactly
          // those accepted before this gap — fulfilled pages after it were
          // speculatively anchored past the failure and are discarded) and
          // continue serially from the gap. The walk throws only if that
          // continuation fails; a cancellation throws at once.
          if (isCancelled(result.reason)) throw result.reason;
          return sequentialFrom(pages);
        }
        const res = result.value;
        if (res.totalCount !== null) return sequentialFrom(pages);
        if (res.data.length === 0) {
          terminated = true;
          break;
        }
        if (res.data.length > observed) return sequentialFrom(pages);
        if (dedupeInto(res, data, seen) === 0) return sequentialFrom(pages);
        pages.push(res);
        dataPages += 1;
        nextOffset += res.data.length;
        if (res.data.length < observed) {
          terminated = true;
          break;
        }
      }
      if (terminated) return { data, totalCount: null };
    }
  }

  // Known total. Only speculate when the server proved it honours `limit`
  // (a full first page); a short first page goes sequential, where the
  // total (not the page shape) decides completion.
  if (first.data.length < pageSize) {
    return sequentialFrom([first]);
  }
  // Non-null: the no-total branch above returns on every path.
  const total = first.totalCount!;
  const pageCount = Math.ceil(total / pageSize);
  if (pageCount > maxPages) throw overflow();
  if (pageCount <= 1) return sequentialFrom([first]);
  const pages: Page[] = [first];
  const offsets: number[] = [];
  for (let i = 1; i < pageCount; i++) offsets.push(i * pageSize);
  for (let start = 0; start < offsets.length; start += 4) {
    const batch = offsets.slice(start, start + 4);
    const results = await Promise.allSettled(batch.map((offset) => fetchAnchoredPage(offset)));
    for (let bi = 0; bi < results.length; bi++) {
      const result = results[bi]!;
      const pageIndex = start + bi + 1;
      if (result.status === 'rejected') {
        // Keep the leading complete pages and continue serially from the
        // first gap; fulfilled pages after the failure in this batch were
        // anchored past the gap and are discarded, not trusted. The walk
        // throws only if the continuation itself fails — a cancellation
        // throws at once instead of resuming against an aborted signal.
        if (isCancelled(result.reason)) throw result.reason;
        return sequentialFrom(pages);
      }
      const res = result.value;
      // Validate each page as it is accepted — the expected lengths sum
      // exactly to `total`, so this subsumes the old whole-walk raw-rows
      // count. The first page that drifts (total or shape) is the gap:
      // it and everything speculatively fetched past it are re-read by the
      // seeded sequential walk, at offsets stepped by rows received.
      const expected = pageIndex < pageCount - 1 ? pageSize : total - (pageCount - 1) * pageSize;
      if (res.totalCount !== total || res.data.length !== expected) {
        return sequentialFrom(pages);
      }
      pages.push(res);
    }
  }
  const data: T[] = [];
  const seen = new Set<string>();
  for (const pg of pages) dedupeInto(pg, data, seen);
  // Exactly the total, never "at least": more deduped rows than the total
  // (duplicates under a stale total) is as much an anomaly as fewer. Every
  // page individually validated above, so the only remaining suspect is
  // cross-page duplication — the seeded walk re-runs its dedupe checks
  // over these same pages (rejecting a repeated page as no-progress) and
  // probes one page past them rather than re-walking the roster.
  if (data.length !== total) return sequentialFrom(pages);
  return { data, totalCount: total };
}

/**
 * Every organization member, paging to completion (deduped by member id).
 * Used picker-scoped by the guardrail assignment picker, where a first-page
 * cut would silently make members beyond page one unassignable. Id-less rows
 * dedupe on content (email/name/role at their within-page index) rather than
 * a running position, so a server repeating page one cannot mint a fresh
 * identity per row and walk past the no-progress guard as a "complete"
 * duplicated roster. Terminates at `totalCount` or a short/empty page;
 * throws on no-progress / runaway paging so callers surface a load failure
 * instead of presenting page one as complete.
 */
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

/**
 * `DELETE /api/v1/byok/{id}` — **Management key required.** Soft-deletes and
 * wipes the key material. Irreversible.
 *
 * Asserted *positively* like the key/budget/guardrail deletes: the route's
 * documented success is `200 { "deleted": true }` (`DeleteBYOKKeyResponse`,
 * `deleted` required and constrained to `true`), and only that shape counts
 * as a confirmed deletion. A bare 2xx — a 204 with no body, an empty object,
 * a refusal-shaped body — must not be reported as a successful irreversible
 * deletion and close the sheet as "deleted" before the refetch brings the
 * row back. Validated through `deleteByokResponseSchema`, exactly like its
 * key/budget/guardrail siblings.
 */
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

/**
 * `GET /api/v1/workspaces` — **Management key required.**
 *
 * Returns `{ data, totalCount }` (`totalCount` null when unreported) for the
 * same reason as `fetchOrganizationMembers`: the bare array could not say
 * whether the workspace list was complete.
 */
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
      remedy: 'Try again. If it persists, edit the workspace at openrouter.ai/workspaces.',
      remedyUrl: WORKSPACES_URL,
    });
  }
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
  return { data: res.data, totalCount: sanitizeTotalCount(res.total_count) };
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
      // No web path is named: none is verified for guardrail deletion, and a
      // bare-domain remedy strands the user on the homepage re-navigating.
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
  const fetchPage = (offset: number, limit?: number) =>
    requestTyped(
      {
        path: '/guardrails/assignments/keys',
        query: { offset, limit },
        signal,
      },
      keyAssignmentListSchema
    ).then((res) => ({ data: res.data, totalCount: sanitizeTotalCount(res.total_count) }));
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
    ).then((res) => ({ data: res.data, totalCount: sanitizeTotalCount(res.total_count) }));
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

/**
 * Every key assignment of one guardrail, across all pages.
 *
 * The per-guardrail detail read is what the assign picker subtracts from the
 * roster, so one page would present keys beyond page 1 as unassigned and
 * offer them for assignment again. Walking this route (100 a page, bounded
 * by `collectAssignmentPages`) is still far cheaper than fetching the whole
 * account's assignments per expansion; `totalCount` stays the server's word.
 * An explicit `offset` keeps the single-page read, as in `fetchAll*`.
 */
export async function fetchAllGuardrailKeyAssignments(
  guardrailId: string,
  params: { offset?: number; limit?: number } = {},
  signal?: AbortSignal
): Promise<{ data: KeyAssignment[]; totalCount: number | null }> {
  const fetchPage = (offset: number, limit?: number) =>
    fetchGuardrailKeyAssignments(guardrailId, { offset, limit }, signal);
  if (params.offset !== undefined) return fetchPage(params.offset, params.limit);
  return collectAssignmentPages(
    params.limit ?? ASSIGNMENT_PAGE_SIZE,
    (row) => row.id ?? row.key_hash,
    (offset) => fetchPage(offset, params.limit ?? ASSIGNMENT_PAGE_SIZE)
  );
}

/** Every member assignment of one guardrail, across all pages. */
export async function fetchAllGuardrailMemberAssignments(
  guardrailId: string,
  params: { offset?: number; limit?: number } = {},
  signal?: AbortSignal
): Promise<{ data: MemberAssignment[]; totalCount: number | null }> {
  const fetchPage = (offset: number, limit?: number) =>
    fetchGuardrailMemberAssignments(guardrailId, { offset, limit }, signal);
  if (params.offset !== undefined) return fetchPage(params.offset, params.limit);
  return collectAssignmentPages(
    params.limit ?? ASSIGNMENT_PAGE_SIZE,
    (row) => row.id ?? `${row.user_id}:${row.organization_id ?? ''}`,
    (offset) => fetchPage(offset, params.limit ?? ASSIGNMENT_PAGE_SIZE)
  );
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
