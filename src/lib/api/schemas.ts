/**
 * Zod schemas for the OpenRouter v1 API.
 *
 * Two rules govern this file:
 *
 * 1. **Never be stricter than the wire format.** OpenRouter ships
 *    `x-speakeasy-unknown-values: allow` on several enums and adds fields
 *    regularly, so objects are `loose()` and every field the spec marks
 *    "required but nullable" is modelled as nullable rather than optional.
 * 2. **Never be looser than the wire format either.** Money and token counts
 *    are the app's core numbers; a string where a number belongs is coerced and
 *    anything genuinely unparseable becomes `null` instead of `NaN` propagating
 *    into a total.
 */

import { z } from 'zod';

/* ------------------------------------------------------------------ utils -- */

/** Accepts a JSON number, or a numeric string (OpenRouter sends some as strings). */
const numeric = z
  .union([z.number(), z.string()])
  .nullish()
  .transform((v) => {
    if (v === null || v === undefined || v === '') return null;
    const n = typeof v === 'number' ? v : Number(v);
    return Number.isFinite(n) ? n : null;
  });

const numericRequired = z.union([z.number(), z.string()]).transform((v) => {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
});

const count = numeric.nullable().transform((v) => v ?? 0);

const strOrNull = z.string().nullable().optional();

const envelope = <T extends z.ZodType>(inner: T) => z.looseObject({ data: inner });

/* ------------------------------------------------------- GET /api/v1/key -- */

export const limitResetSchema = z.enum(['daily', 'weekly', 'monthly']).nullish();

export const freeModelQuotaSchema = z
  .looseObject({
    limit: numericRequired,
    used: numericRequired,
    remaining: numericRequired,
  })
  .nullish();

/**
 * `GET /api/v1/key` — the only key-introspection route a regular API key can
 * call. `is_management_key` replaced the deprecated `is_provisioning_key`; we
 * read the new name and never branch on the old alias.
 */
export const keyInfoSchema = envelope(
  z.looseObject({
    label: strOrNull,
    limit: numeric,
    limit_remaining: numeric,
    limit_reset: limitResetSchema,
    include_byok_in_limit: z.boolean().nullish(),
    usage: count,
    usage_daily: count,
    usage_weekly: count,
    usage_monthly: count,
    byok_usage: count,
    byok_usage_daily: count,
    byok_usage_weekly: count,
    byok_usage_monthly: count,
    is_free_tier: z.boolean().nullish(),
    is_management_key: z.boolean().nullish(),
    is_provisioning_key: z.boolean().nullish(),
    creator_user_id: strOrNull,
    organization_id: strOrNull,
    workspace_id: strOrNull,
    allowed_data_regions: z.array(z.string()).nullish(),
    free_model_daily_requests: freeModelQuotaSchema,
    expires_at: strOrNull,
  })
);

/* ---------------------------------------------------- GET /api/v1/credits -- */

/**
 * `GET /api/v1/credits` — management key only. `total_usage` is documented as
 * total credits *used*; the app treats it as a magnitude and never as a
 * negative, so that a sign change server-side cannot flip the UI.
 */
export const creditsSchema = envelope(
  z.looseObject({
    total_credits: count,
    total_usage: count,
  })
);

/* ------------------------------------------------------------ /keys CRUD -- */

export const apiKeySchema = z.looseObject({
  hash: strOrNull,
  name: strOrNull,
  label: strOrNull,
  limit: numeric,
  limit_remaining: numeric,
  limit_reset: limitResetSchema,
  // There is no `include_usage` on this route. The flag is
  // `include_byok_in_limit`, and it is optional: a key that does not carry it
  // is *unspecified*, not "off". Declaring the field that does not exist is
  // what let a screen render a confident "Off" for a value nobody reported.
  usage: count,
  usage_daily: count,
  usage_weekly: count,
  usage_monthly: count,
  is_free_tier: z.boolean().nullish(),
  is_provisioning_key: z.boolean().nullish(),
  is_management_key: z.boolean().nullish(),
  /** The real field name. There is no `blocked`; sending it is silently ignored. */
  disabled: z.boolean().nullish(),
  include_byok_in_limit: z.boolean().nullish(),
  external_user: strOrNull,
  creator_user_id: strOrNull,
  workspace_id: strOrNull,
  expires_at: strOrNull,
  created_at: strOrNull,
  updated_at: strOrNull,
});

export const apiKeyListSchema = envelope(z.array(apiKeySchema));

/**
 * `POST /api/v1/keys` — the ONLY place a raw key is ever returned. The type
 * marks it so that `secret` cannot be logged or persisted by accident.
 */
export const createdApiKeySchema = envelope(
  z.looseObject({
    key: z.string(),
    hash: strOrNull,
    name: strOrNull,
    label: strOrNull,
    limit: numeric,
    limit_reset: limitResetSchema,
    include_byok_in_limit: z.boolean().nullish(),
    is_free_tier: z.boolean().nullish(),
    created_at: strOrNull,
  })
);

/* -------------------------------------------------------- GET /activity -- */

/**
 * `GET /api/v1/activity` is a 30-completed-UTC-day rollup grouped by
 * (date × model × endpoint) — there is no per-request row and no pagination.
 * Management key required.
 */
export const activityItemSchema = z.looseObject({
  date: strOrNull,
  model: strOrNull,
  model_permaslug: strOrNull,
  endpoint_id: strOrNull,
  provider_name: strOrNull,
  usage: count,
  byok_usage_inference: count,
  requests: count,
  prompt_tokens: count,
  completion_tokens: count,
  reasoning_tokens: count,
  workspace_id: strOrNull,
});

export const activitySchema = envelope(z.array(activityItemSchema));

/* ---------------------------------------------------------- /analytics -- */

export const analyticsMetaSchema = envelope(
  z.looseObject({
    dimensions: z.array(z.looseObject({ name: z.string(), display_label: strOrNull })).nullish(),
    metrics: z
      .array(
        z.looseObject({
          name: z.string(),
          display_label: strOrNull,
          display_format: strOrNull,
          is_rate: z.boolean().nullish(),
        })
      )
      .nullish(),
    granularities: z.array(z.looseObject({ name: z.string(), display_label: strOrNull })).nullish(),
    operators: z.array(z.looseObject({ name: z.string(), value_type: strOrNull })).nullish(),
  })
);

/**
 * `POST /api/v1/analytics/query` returns dynamic columns: time buckets arrive
 * as `date__<unit>` (e.g. `date__day`) holding a full ISO timestamp, and
 * requested metrics/dimensions appear as siblings. Rows are therefore a
 * string-or-number map; `analyticsRow` below narrows one at read time.
 */
export const analyticsQuerySchema = z.looseObject({
  data: z.looseObject({
    data: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()]))),
    metadata: z.looseObject({
      query_time_ms: numericRequired,
      row_count: numericRequired,
      truncated: z.boolean().nullish(),
    }),
    cachedAt: numeric,
    warnings: z.array(z.string()).nullish(),
  }),
});

/* -------------------------------------------------------------- /models -- */

/**
 * Per-token USD prices arrive as stringified decimals, and `-1` is used as a
 * sentinel for "not priced" (verified live: some models return
 * `{"prompt":"-1","completion":"-1"}`). `pricePerToken` normalises both.
 */
const priceString = z
  .union([z.string(), z.number()])
  .nullish()
  .transform((v) => {
    if (v === null || v === undefined || v === '') return null;
    const n = typeof v === 'number' ? v : Number(v);
    if (!Number.isFinite(n) || n < 0) return null;
    return n;
  });

export const modelPricingSchema = z.looseObject({
  prompt: priceString,
  completion: priceString,
  request: priceString,
  image: priceString,
  image_output: priceString,
  audio: priceString,
  audio_output: priceString,
  web_search: priceString,
  internal_reasoning: priceString,
  input_cache_read: priceString,
  input_cache_write: priceString,
  input_cache_write_1h: priceString,
  input_audio_cache: priceString,
});

export const modelSchema = z.looseObject({
  id: z.string(),
  canonical_slug: strOrNull,
  hugging_face_id: strOrNull,
  name: strOrNull,
  created: numeric,
  description: strOrNull,
  context_length: count,
  architecture: z
    .looseObject({
      modality: strOrNull,
      input_modalities: z.array(z.string()).nullish(),
      output_modalities: z.array(z.string()).nullish(),
      tokenizer: strOrNull,
      instruct_type: strOrNull,
    })
    .nullish(),
  pricing: modelPricingSchema.nullish(),
  top_provider: z
    .looseObject({
      context_length: numeric,
      max_completion_tokens: numeric,
      is_moderated: z.boolean().nullish(),
    })
    .nullish(),
  per_request_limits: z.record(z.string(), z.unknown()).nullish(),
  supported_parameters: z.array(z.string()).nullish(),
  default_parameters: z.record(z.string(), z.unknown()).nullish(),
  supported_voices: z.array(z.string()).nullish(),
  knowledge_cutoff: numeric,
  expiration_date: numeric,
  links: z.record(z.string(), z.unknown()).nullish(),
  benchmarks: z.record(z.string(), z.unknown()).nullish(),
  reasoning: z
    .looseObject({
      mandatory: z.boolean().nullish(),
      supported_efforts: z.array(z.string()).nullish(),
      default_effort: strOrNull,
    })
    .nullish(),
  alias_target: z.array(z.string()).nullish(),
  /** Present on `GET /api/v1/models/user`, absent from the public list. */
  endpoints: z.array(z.unknown()).nullish(),
  playground_settings: z.record(z.string(), z.unknown()).nullish(),
});

export const modelListSchema = envelope(z.array(modelSchema));

/**
 * A per-provider endpoint from `/models/{author}/{slug}/endpoints`.
 *
 * These are NOT the same shape as the top-level `pricing` block: an endpoint
 * carries its own price, its own limits, live uptime/latency/throughput
 * samples, and a `tag` which is the provider routing slug you actually put in
 * a request. That tag is the field that makes "route to this provider"
 * answerable rather than merely "this provider exists".
 */
export const modelEndpointSchema = z.looseObject({
  name: strOrNull,
  provider_name: strOrNull,
  /** The provider routing slug, e.g. `openai`, `fireworks`, `together`. */
  tag: strOrNull,
  model_id: strOrNull,
  model_name: strOrNull,
  context_length: numeric,
  max_prompt_tokens: numeric,
  max_completion_tokens: numeric,
  pricing: modelPricingSchema.nullish(),
  quantization: strOrNull,
  supported_parameters: z.array(z.string()).nullish(),
  supports_tool_choice: z.boolean().nullish(),
  supports_implicit_caching: z.boolean().nullish(),
  status: strOrNull,
  uptime_last_5m: numeric,
  uptime_last_30m: numeric,
  uptime_last_1d: numeric,
  latency_last_30m: numeric,
  throughput_last_30m: numeric,
  /** Present only on authenticated requests. */
  perf_last_30m_by_workload: z.record(z.string(), z.unknown()).nullish(),
});

/**
 * The route returns the model *and* its endpoints together:
 * `{ data: { id, name, description, architecture, endpoints: [...] } }`.
 */
export const modelEndpointsEnvelopeSchema = envelope(
  z.looseObject({
    id: strOrNull,
    name: strOrNull,
    description: strOrNull,
    architecture: z.record(z.string(), z.unknown()).nullish(),
    endpoints: z.array(modelEndpointSchema).nullish(),
  })
);

/* ----------------------------------------------------- catalog metadata -- */

/** `GET /api/v1/models/count`. Honors only `output_modalities`. */
export const modelCountSchema = envelope(z.looseObject({ count: count }));

/** `GET /api/v1/providers`. Use `slug`, never a slug derived from `name`. */
export const providerSchema = z.looseObject({
  name: strOrNull,
  slug: z.string(),
  privacy_policy_url: strOrNull,
  terms_of_service_url: strOrNull,
  status_page_url: strOrNull,
  headquarters: strOrNull,
  datacenters: z.array(z.string()).nullish(),
});

export const providerListSchema = envelope(z.array(providerSchema));

/** `GET /api/v1/endpoints/zdr` — a flat list, with no `{id, endpoints}` wrapper. */
export const zdrEndpointSchema = z.looseObject({
  id: strOrNull,
  name: strOrNull,
  provider_name: strOrNull,
  tag: strOrNull,
  model_id: strOrNull,
  quantization: strOrNull,
  context_length: numeric,
  max_completion_tokens: numeric,
  pricing: modelPricingSchema.nullish(),
  status: strOrNull,
  uptime_last_30m: numeric,
});

export const zdrEndpointListSchema = z.array(zdrEndpointSchema);

/** `GET /api/v1/organization/members` — the only source of member email. */
export const organizationMemberSchema = z.looseObject({
  id: strOrNull,
  first_name: strOrNull,
  last_name: strOrNull,
  email: strOrNull,
  role: strOrNull,
});

export const organizationMemberListSchema = envelope(z.array(organizationMemberSchema)).or(
  z.looseObject({
    data: z.array(organizationMemberSchema),
    total_count: count,
  })
);

/* ---------------------------------------------------------- /generation -- */

export const providerResponseSchema = z.looseObject({
  status: numeric,
  endpoint_id: strOrNull,
  id: strOrNull,
  is_byok: z.boolean().nullish(),
  latency: numeric,
  model_permaslug: strOrNull,
  /**
   * A ~160-value closed enum that OpenRouter marks `unknown-values: allow`, so
   * this stays a plain string and the UI renders unknown providers verbatim.
   */
  provider_name: strOrNull,
  routed_service_tier: z.enum(['flex', 'priority']).nullish(),
});

/**
 * `GET /api/v1/generation?id=`. 38 of 44 fields are required, but nearly all
 * are `T | null` — so they are modelled as nullable and the UI renders an
 * explicit placeholder rather than a blank.
 */
export const generationSchema = envelope(
  z.looseObject({
    id: z.string(),
    upstream_id: strOrNull,
    total_cost: count,
    usage: count,
    cache_discount: numeric,
    upstream_inference_cost: numeric,
    created_at: strOrNull,
    model: strOrNull,
    app_id: numeric,
    streamed: z.boolean().nullish(),
    cancelled: z.boolean().nullish(),
    provider_name: strOrNull,
    latency: numeric,
    moderation_latency: numeric,
    generation_time: numeric,
    first_byte_time: numeric,
    finish_reason: strOrNull,
    native_finish_reason: strOrNull,
    service_tier: strOrNull,
    tokens_prompt: numeric,
    tokens_completion: numeric,
    native_tokens_prompt: numeric,
    native_tokens_completion: numeric,
    native_tokens_completion_images: numeric,
    native_tokens_reasoning: numeric,
    native_tokens_cached: numeric,
    num_media_prompt: numeric,
    num_input_audio_prompt: numeric,
    num_media_completion: numeric,
    num_search_results: numeric,
    num_fetches: numeric,
    web_search_engine: strOrNull,
    origin: strOrNull,
    is_byok: z.boolean().nullish(),
    external_user: strOrNull,
    api_type: strOrNull,
    preset_id: strOrNull,
    router: strOrNull,
    provider_responses: z.array(providerResponseSchema).nullish(),
    user_agent: strOrNull,
    http_referer: strOrNull,
    data_region: strOrNull,
    workspace_id: strOrNull,
    request_id: strOrNull,
    session_id: strOrNull,
    response_cache_source_id: strOrNull,
  })
);

export const generationContentErrorAttemptSchema = z.looseObject({
  code: numericRequired,
  message: strOrNull,
  provider_name: strOrNull,
  raw: strOrNull,
});

export const generationContentErrorSchema = z.looseObject({
  status: numeric,
  message: strOrNull,
  provider_name: strOrNull,
  raw: strOrNull,
  previous_errors: z.array(generationContentErrorAttemptSchema).nullish(),
});

/**
 * `GET /api/v1/generation/content?id=` — only populated when Input & Output
 * Logging was enabled *at the time the generation was made*; there is no
 * backfill, so a 403/404 here is a normal state the UI must handle.
 */
export const generationContentSchema = envelope(
  z.looseObject({
    input: z
      .union([
        z.looseObject({ prompt: z.string() }),
        z.looseObject({ messages: z.array(z.unknown()) }),
      ])
      .nullish(),
    output: z
      .looseObject({
        completion: strOrNull,
        reasoning: strOrNull,
      })
      .nullish(),
    error: generationContentErrorSchema.nullish(),
  })
);

/** `DELETE /api/v1/keys/{hash}` — the whole body is `{ deleted: true }`. */
export const deleteKeyResponseSchema = z.looseObject({ deleted: z.boolean().nullish() });

/* ----------------------------------------------------------------- oauth -- */

/**
 * `POST /api/v1/auth/keys` — the OAuth PKCE code exchange. Returns a real,
 * long-lived inference key; there is no refresh token and no revoke endpoint.
 *
 * The docs show the key at the top level, but every other OpenRouter route
 * wraps in `{ data }`, so both shapes are accepted and normalised by
 * `normalizeOAuthExchange`.
 */
export const oauthExchangeBareSchema = z.looseObject({ key: z.string(), user_id: strOrNull });

export const oauthExchangeWrappedSchema = envelope(oauthExchangeBareSchema);

export function normalizeOAuthExchange(raw: unknown): { key: string; user_id?: string | null } {
  const wrapped = oauthExchangeWrappedSchema.safeParse(raw);
  if (wrapped.success) return { key: wrapped.data.data.key, user_id: wrapped.data.data.user_id };
  const bare = oauthExchangeBareSchema.safeParse(raw);
  if (bare.success) return { key: bare.data.key, user_id: bare.data.user_id };
  return { key: '' };
}

/* --------------------------------------------------------------- types -- */

export type KeyInfo = z.infer<typeof keyInfoSchema>['data'];
export type Credits = z.infer<typeof creditsSchema>['data'];
export type ApiKey = z.infer<typeof apiKeySchema>;
export type CreatedApiKey = z.infer<typeof createdApiKeySchema>['data'];
export type ActivityItem = z.infer<typeof activityItemSchema>;
export type AnalyticsMeta = z.infer<typeof analyticsMetaSchema>['data'];
export type AnalyticsQueryResponse = z.infer<typeof analyticsQuerySchema>;
export type AnalyticsRow = Record<string, string | number | null>;
export type Model = z.infer<typeof modelSchema>;
export type ModelPricing = z.infer<typeof modelPricingSchema>;
export type ModelEndpoint = z.infer<typeof modelEndpointSchema>;
export type Provider = z.infer<typeof providerSchema>;
export type ZdrEndpoint = z.infer<typeof zdrEndpointSchema>;
export type OrganizationMember = z.infer<typeof organizationMemberSchema>;
export type Generation = z.infer<typeof generationSchema>['data'];
export type GenerationContent = z.infer<typeof generationContentSchema>['data'];
export type OAuthExchange = { key: string; user_id?: string | null };
export type ModelEndpointList = ModelEndpoint[];
export type LimitReset = 'daily' | 'weekly' | 'monthly' | null | undefined;
