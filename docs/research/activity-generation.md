# OpenRouter: Activity, Generation Stats, and Per-Request Accounting

Research date: 2026-09-28. All schemas below were extracted from the **live, authoritative OpenAPI spec** at
`https://openrouter.ai/openapi.json` (2.37 MB, `openapi: 3.1.0`, server `https://openrouter.ai/api/v1`), cross-checked
against the rendered docs pages and live `curl` probes.

> **The single most important finding for this build:** the per-request history feed that `/api/v1/activity` used to be
> **no longer exists**. In today's spec `GET /api/v1/activity` is an **aggregate rollup** (one row per
> *day × model × endpoint*) that requires a **Management API key**. The per-request view is now **`GET /api/v1/generation?id={id}`**
> — and it takes **exactly one id, with no list endpoint anywhere in the API.** Details in §1 and §5.

---

## Table of contents

1. [`GET /api/v1/activity` — what it actually is now](#1-get-apiv1activity--what-it-actually-is-now)
2. [`POST /api/v1/analytics/query` — the real stats engine](#2-post-apiv1analyticsquery--the-real-stats-engine)
3. [`GET /api/v1/generation?id=` — per-request metadata](#3-get-apiv1generationid--per-request-metadata)
4. [`GET /api/v1/generation/content?id=` — stored prompt/completion/error](#4-get-apiv1generationcontentid--stored-promptcompletionerror)
5. [Pagination, listing, and the "no history" problem](#5-pagination-listing-and-the-no-history-problem)
6. [Where a `gen-…` id comes from](#6-where-a-gen--id-comes-from)
7. [Per-request `usage` object (chat completions)](#7-per-request-usage-object-chat-completions)
8. [Cost semantics: which number is the user-visible charge](#8-cost-semantics-which-number-is-the-user-visible-charge)
9. [Nullable / omitted fields and what to render](#9-nullable--omitted-fields-and-what-to-render)
10. [Rate limits and auth](#10-rate-limits-and-auth)
11. [Errors](#11-errors)
12. [Legacy fields that no longer exist](#12-legacy-fields-that-no-longer-exist)
13. [Worked example payloads](#13-worked-example-payloads)
14. [Recommended app architecture](#14-recommended-app-architecture)
15. [Sources](#15-sources)

---

## 1. `GET /api/v1/activity` — what it actually is now

Source: `https://openrouter.ai/docs/api/api-reference/analytics/get-user-activity-grouped-by-endpoint.md`
(spec path: `paths./activity.get`, operationId `getUserActivity`)
Guide: `https://openrouter.ai/docs/guides/features/activity.md#api-access`

**Summary (verbatim):** "Returns user activity data grouped by endpoint for the last 30 (completed) UTC days. Pass
`workspace_id` to scope the response to a single workspace. Pass `group_by=workspace` to split each row per workspace
and include `workspace_id` on every item; by default rows are aggregated across workspaces and `workspace_id` is not
returned. Activity recorded before workspace resolution existed is permanently attributed to the account default
workspace (no backfill is possible). **Management key required.**"

### 1.1 The complete parameter list (5 query params — that is all of them)

The spec declares `x-speakeasy-max-method-params: 5`. Verified count: **5**.

| # | Name | Type | Required | Default | Allowed values / format | Description |
|---|------|------|----------|---------|----------------------|-------------|
| 1 | `date` | `string` | no | none — returns last 30 completed UTC days | **`YYYY-MM-DD`**, a *single* UTC date, within the last 30 days | "Filter by a single UTC date in the last 30 days (YYYY-MM-DD format)." Example: `2025-08-24` |
| 2 | `api_key_hash` | `string` | no | none | SHA-256 hex string, as returned by the keys API. Example: `abc123def456...` | "Filter by API key hash" |
| 3 | `user_id` | `string` | no | none | Clerk user ID. Example: `user_abc123` | "Filter by org member user ID. Only applicable for organization accounts." |
| 4 | `group_by` | `string` | no | omitted (aggregate across workspaces) | **enum, single value: `["workspace"]`** | Split each row per workspace and include `workspace_id` on every item |
| 5 | `workspace_id` | `string` | no | none | UUID. Example: `550e8400-e29b-41d4-a716-446655440000` | "Filter by workspace ID (UUID). Returns only activity attributed to that workspace. The workspace must belong to the authenticated account." |

**Path-level (header) parameters** also apply to this operation (`paths./activity.parameters`):

| Header | Type | Description |
|--------|------|-------------|
| `HTTP-Referer` | `string` | "The app identifier should be your app's URL and is used as the primary identifier for rankings. This is used to track API usage per application." |
| `X-OpenRouter-Title` | `string` | "The app display name allows you to customize how your app appears in OpenRouter's dashboard." |
| `X-OpenRouter-Categories` | `string` | Comma-separated list of app categories (e.g. `"cli-agent,cloud-agent"`). Used for marketplace rankings. |

> **`date` is NOT a range.** It is a single `YYYY-MM-DD` day. There is no `start,end` seconds-string form, and the
> unfiltered call returns **all 30 completed UTC days at once**. The current day is excluded because it is not
> "completed" — so the app will never see today's spend from this endpoint.

### 1.2 Response shape — `ActivityResponse`

Schema `components.schemas.ActivityResponse`; `data` is the only property and is `required`.

```ts
type ActivityResponse = {
  data: ActivityItem[];   // required
};

type ActivityItem = {
  // ---- required (11) ----
  date:                string;   // "YYYY-MM-DD"
  model:               string;   // e.g. "openai/gpt-4.1"   (the *sluggable* slug, not the permaslug)
  model_permaslug:     string;   // e.g. "openai/gpt-4.1-2025-04-14"
  endpoint_id:         string;   // UUID identifying the endpoint this row is grouped by
  provider_name:       string;   // e.g. "OpenAI"  (display name, not a slug)
  usage:               number;   // double — Total cost in USD (OpenRouter credits spent)
  byok_usage_inference:number;   // double — BYOK inference cost in USD (external credits spent)
  requests:            number;   // integer — Number of requests made
  prompt_tokens:       number;   // integer
  completion_tokens:   number;   // integer
  reasoning_tokens:    number;   // integer — subset of completion_tokens

  // ---- optional (1) ----
  workspace_id?:       string;   // UUID — ONLY present when group_by=workspace
};
```

Note the **granularity**: this is a *rollup*, so there is no `id`, no `session_id`, no latency, no per-request
breakdown, and no cache/audio token detail. A row is `(date, model, model_permaslug, endpoint_id, provider_name)`
— and `reasoning_tokens` is a **subset of** `completion_tokens` (confirmed by
`https://openrouter.ai/docs/cookbook/administration/activity-export.md`: "Reasoning tokens are included in completion
tokens for billing.").

### 1.3 curl

```bash
# All 30 completed UTC days, aggregated across workspaces
curl https://openrouter.ai/api/v1/activity \
  -H "Authorization: Bearer $OPENROUTER_MANAGEMENT_KEY"

# One specific day
curl "https://openrouter.ai/api/v1/activity?date=2025-08-24" \
  -H "Authorization: Bearer $OPENROUTER_MANAGEMENT_KEY"

# One API key, split per workspace
curl "https://openrouter.ai/api/v1/activity?api_key_hash=abc123def456&group_by=workspace" \
  -H "Authorization: Bearer $OPENROUTER_MANAGEMENT_KEY"

# Scope to a single workspace
curl "https://openrouter.ai/api/v1/activity?workspace_id=550e8400-e29b-41d4-a716-446655440000" \
  -H "Authorization: Bearer $OPENROUTER_MANAGEMENT_KEY"
```

### 1.4 Response codes

`200, 400, 401, 403, 404, 500`. The `403` example is
`{"error":{"code":403,"message":"Only management keys can perform this operation"}}`.

Live probe (no key), confirmed 2026-09-28:
```
$ curl -s https://openrouter.ai/api/v1/activity
{"error":{"message":"No cookie auth credentials found","code":401}}
```

**Pagination: there is none.** No `limit`, `page`, `offset`, `cursor`, no total count, no `has_more`. You get the whole
result set for the 30-day window. With `group_by=workspace` on a large org this can get big — the app should be
prepared to receive a large array and should aggregate client-side. `https://openrouter.ai/docs/api/api-reference/analytics/get-user-activity-grouped-by-endpoint.md`
documents no result cap.

---

## 2. `POST /api/v1/analytics/query` — the real stats engine

For anything beyond the 30-day rollup, this is the endpoint the app actually wants. It is the programmatic equivalent
of the Activity dashboard's "Explore" tab (`https://openrouter.ai/docs/guides/features/activity.md`).

- Docs: `https://openrouter.ai/docs/api/api-reference/analytics/query-analytics-data.md`
- **Management key required** (confirmed in the management-keys route table).

### 2.1 Request body

Only `metrics` is required. `dimensions` max 2 items.

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `metrics` | `string[]` | **yes** (`minItems: 1`) | Metric names. Fetch the valid list from `/analytics/meta`. e.g. `request_count` |
| `dimensions` | `string[]` | no | Group-by dimension names, **max 2**. e.g. `["model"]` |
| `time_range` | `{start: string, end: string}` | no | ISO 8601 UTC. **Must include seconds** (`YYYY-MM-DDTHH:MM:SSZ`); minute-precision timestamps are **rejected**. Both `start` and `end` required within the object. |
| `filters` | `Filter[]` | no | max 10, min 1. Each `{field, operator, value, include_unset?}`. `value` is `string \| number \| (string\|number)[]` (array for `in`/`not_in`). `include_unset` applies only to `in`/`not_in`. |
| `granularity` | `string` | no | e.g. `"day"`. Values come from `/analytics/meta`. |
| `group_limit` | `integer` | no | Max rows per distinct dimension combination. Auto-computed for time-series queries when omitted. Ignored when `dimensions` is empty. |
| `limit` | `integer` | no | **Defaults to 1000.** Max total rows. May be auto-raised server-side for time-series queries with dimensions. |
| `order_by` | `{field: string, direction: "asc"\|"desc"}` | no | `field` may be a metric in `metrics`, or `request_count` even if not requested, or a requested dimension, or `"date"`. |
| `classifier_filters` | `{classifier_id: uuid, filters: Filter[]}` | no | max 10. Operators limited to `eq`, `neq`, `in`, `not_in` (values are strings). |
| `classifier_dimensions` | `{classifier_id: uuid, dimension_names?: string[], include_nulls?: boolean}` | no | `dimension_names` max 2. |

> **Filter gotcha (verbatim from the spec):** "Several dimensions are enriched in responses (returned as
> human-readable labels), but filters must use the underlying ID: `api_key_id` — numeric ID (from generation metadata)
> **or key hash (64-char hex from `GET /api/v1/keys`, resolved server-side)**; `user` — Clerk user ID (e.g.
> `user_abc123`), not the display name; `workspace` — workspace UUID, not the workspace name."

### 2.2 Response

```ts
type AnalyticsQueryResponse = {
  data: {
    data: Array<Record<string, string | number>>;   // columns are dynamic: date__day, model, request_count, ...
    metadata: {
      query_time_ms: number;   // required
      row_count:     number;   // required
      truncated:     boolean;  // required — TRUE means results were cut off
    };
    cachedAt?: number;   // double
    warnings?: string[]; // e.g. "unresolvable api_key_id hashes"
  };
};
```

Column naming: time buckets come back as **`date__<unit>`** — e.g. `date__day`, and the value is a full ISO timestamp
(`"2025-01-01T00:00:00.000Z"`), not a bare date. Requested metrics and dimensions appear as sibling columns.
**Always check `metadata.truncated` and `metadata.row_count` before rendering totals.**

### 2.3 `GET /api/v1/analytics/meta`

Docs: `https://openrouter.ai/docs/api/api-reference/analytics/get-available-analytics-metrics-and-dimensions.md`.
Management key required. Returns `data.dimensions[]` (`{name, display_label}`), `data.metrics[]`
(`{name, display_label, display_format, is_rate}`), `data.granularities[]` (`{name, display_label}`), and
`data.operators[]` (`{name, value_type}` — e.g. `{name: "eq", value_type: "scalar"}`).

**Build against this at runtime** rather than hardcoding metric/dimension names — the spec ships no closed enum for them.

### 2.4 curl

```bash
curl https://openrouter.ai/api/v1/analytics/query \
  -X POST \
  -H "Authorization: Bearer $OPENROUTER_MANAGEMENT_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "metrics": ["request_count"],
    "dimensions": ["model"],
    "granularity": "day",
    "limit": 100,
    "time_range": {
      "start": "2025-01-01T00:00:00Z",
      "end":   "2025-01-08T00:00:00Z"
    }
  }'
```

Response:
```json
{
  "data": {
    "data": [
      { "date__day": "2025-01-01T00:00:00.000Z", "request_count": 1500 }
    ],
    "metadata": { "query_time_ms": 42, "row_count": 1, "truncated": false }
  }
}
```

---

## 3. `GET /api/v1/generation?id=` — per-request metadata

- Docs: `https://openrouter.ai/docs/api/api-reference/generations/get-request-&-usage-metadata-for-a-generation.md`
- Guide: `https://openrouter.ai/docs/guides/features/logs.md#api-access`
- Spec: `paths./generation.get`, operationId summary "Get request & usage metadata for a generation"

**Query parameter — exactly one:**

| Name | Type | Required | Constraints | Example |
|------|------|----------|-------------|---------|
| `id` | `string` | **yes** | `minLength: 1` | `gen-1234567890` |

That is the **only** parameter. There is no `limit`, no `page`, no `offset`, no `session_id`, no `key_hash`.

### 3.1 Auth: available on ordinary API keys

`GET /api/v1/generation` and `GET /api/v1/generation/content` are **absent** from the
"Routes That Require a Management Key" table in `https://openrouter.ai/docs/guides/overview/auth/management-api-keys.md`.
Under the Generations heading that table lists **only** `POST /api/v1/generation/feedback`.

Correspondingly, the spec's response-code sets differ in a telling way:

| Endpoint | Documented response codes |
|----------|--------------------------|
| `GET /generation` | `200, 401, 402, 404, 429, 500, 502, 524, 529` — **no 403** |
| `GET /generation/content` | `200, 401, **403**, 404, 429, 500, 502, 524, 529` — **has 403** |
| `GET /activity` | `200, 400, 401, **403**, 404, 500` — 403 = management key required |

> `confidence: official-docs` for "a normal API key works on `/generation`" (route table omission). The `403` on
> `/generation/content` is ambiguous — its spec example is the generic "Only management keys can perform this
> operation", while the Logs guide says content "Requires Input & Output Logging to have been enabled when the
> generation was made." Treat 403 there as *"not permitted for this key/account"* and surface a clear message.
> `confidence: unverified` on the precise trigger.

### 3.2 The full `GenerationResponse` — every field

`{ data: { … } }` where `data` has **44 properties, 38 of them `required`** (present-but-null counts as present).
Because 38 fields are required, **all 38 keys are always present in the JSON** — but most are `type: ["…","null"]`,
so a non-nullable TypeScript model is wrong here. Model them all as `T | null`.

| Field | Type | Req? | Description (from spec) |
|-------|------|------|-------------------------|
| `id` | `string` | ✅ | Unique generation identifier, e.g. `gen-3bhGkxlo4XFrqiabUM7NDtwDzWwG` |
| `upstream_id` | `string \| null` | ✅ | Upstream provider's identifier, e.g. `chatcmpl-791bcf62-…` |
| `total_cost` | `number` (double) | ✅ | **Total cost of the generation in USD** — non-nullable |
| `usage` | `number` (double) | ✅ | **Usage amount in USD** — non-nullable. Equals `total_cost` (see §8) |
| `cache_discount` | `number \| null` | ✅ | Discount applied due to caching |
| `upstream_inference_cost` | `number \| null` | ✅ | Cost charged by the upstream provider |
| `created_at` | `string` | ✅ | ISO 8601 timestamp, e.g. `2024-07-15T23:33:19.433273+00:00` |
| `model` | `string` | ✅ | Model used |
| `app_id` | `integer \| null` | ✅ | ID of the app that made the request |
| `streamed` | `boolean \| null` | ✅ | Whether the response was streamed |
| `cancelled` | `boolean \| null` | ✅ | Whether the generation was cancelled |
| `provider_name` | `string \| null` | ✅ | Name of the provider that served the request |
| `latency` | `number \| null` | ✅ | Total latency in **milliseconds** |
| `moderation_latency` | `number \| null` | ✅ | Moderation latency in **milliseconds** |
| `generation_time` | `number \| null` | ✅ | Time taken for generation in **milliseconds** |
| `finish_reason` | `string \| null` | ✅ | Reason the generation finished |
| `native_finish_reason` | `string \| null` | ✅ | Native finish reason as reported by the provider |
| `service_tier` | `string \| null` | ✅ | Service tier the upstream provider reported running on, or null |
| `tokens_prompt` | `integer \| null` | ✅ | OpenRouter-accounted prompt tokens |
| `tokens_completion` | `integer \| null` | ✅ | OpenRouter-accounted completion tokens |
| `native_tokens_prompt` | `integer \| null` | ✅ | Native prompt tokens as reported by the provider |
| `native_tokens_completion` | `integer \| null` | ✅ | Native completion tokens as reported by provider |
| `native_tokens_completion_images` | `integer \| null` | ✅ | Native completion image tokens |
| `native_tokens_reasoning` | `integer \| null` | ✅ | Native reasoning tokens |
| `native_tokens_cached` | `integer \| null` | ✅ | Native cached tokens |
| `num_media_prompt` | `integer \| null` | ✅ | Media items in the prompt |
| `num_input_audio_prompt` | `integer \| null` | ✅ | Audio inputs in the prompt |
| `num_media_completion` | `integer \| null` | ✅ | Media items in the completion |
| `num_search_results` | `integer \| null` | ✅ | Search results included |
| `num_fetches` | `integer \| null` | ✅ | Web fetches performed |
| `web_search_engine` | `string \| null` | ✅ | Resolved web search engine, e.g. `exa`, `firecrawl`, `parallel` |
| `origin` | `string` | ✅ | Origin URL of the request (your app URL) |
| `is_byok` | `boolean` | ✅ | Whether this used bring-your-own-key |
| `external_user` | `string \| null` | ✅ | The `user` field you passed on the request |
| `api_type` | `enum \| null` | ✅ | `completions` \| `embeddings` \| `rerank` \| `decisions` \| `video` \| `tts` \| `stt` \| `image` \| `null`. Spec carries `x-speakeasy-unknown-values: allow` — **new values will be added**, so keep a fallback branch. |
| `preset_id` | `string \| null` | ✅ | UUID of the preset used, null if none |
| `router` | `string \| null` | ✅ | Router used, e.g. `openrouter/auto` |
| `provider_responses` | `ProviderResponse[] \| null` | ✅ | **The fallback/retry waterfall** — all upstream attempts, including fallbacks. This replaces the old `alternatives[]`. |
| `user_agent` | `string \| null` | ✅ | User-Agent header |
| `http_referer` | `string \| null` | ✅ | Referer header |
| `data_region` | `enum` | ✅ | `global` \| `europe` \| `us` (also `x-speakeasy-unknown-values: allow`) |
| `workspace_id` | `string` | ✅ | UUID |
| `request_id` | `string \| null` | ❌ optional | Unique id grouping **all generations from a single API request**, e.g. `req-1727282430-aBcDeFgHiJkLmNoPqRsT` |
| `session_id` | `string \| null` | ❌ optional | Groups multiple generations in the same session |
| `response_cache_source_id` | `string \| null` | ❌ optional | If served from response cache, the **original** generation id. Null otherwise. |

> **There is no `total_tokens`, no `usage` *object*, no `settings`, no `prompt`, no `response`, no `output[]`, no
> `error`, no `is_moderation`, and no `is_queued` on this schema.** Those either moved (§4) or never existed in the
> current spec — see §12.

### 3.3 `ProviderResponse` (the `provider_responses[]` waterfall)

| Field | Type | Req? | Description |
|-------|------|------|-------------|
| `status` | `integer \| null` | ✅ (only required field) | HTTP status code from the provider, e.g. `200` |
| `endpoint_id` | `string` | ❌ | Internal endpoint identifier, e.g. `ep_abc123` |
| `id` | `string` | ❌ | Upstream provider response identifier, e.g. `chatcmpl-abc123` |
| `is_byok` | `boolean` | ❌ | Whether the attempt used BYOK |
| `latency` | `number` (double) | ❌ | Response latency in **milliseconds** |
| `model_permaslug` | `string` | ❌ | Canonical model slug |
| `provider_name` | `string` | ❌ | **A large closed enum** (≈160 values incl. `OpenAI`, `Anthropic`, `Google`, `Azure`, `Amazon Bedrock`, `Together`, `Fireworks`, `xAI`, `Z.AI`, `FakeProvider`, …) with `x-speakeasy-unknown-values: allow`. **Do not exhaustively type-switch on it in the app** — render `unknown` as a fallback. |
| `routed_service_tier` | `enum \| null` | ❌ | `flex` \| `priority`. "The tier actually applied and billed is determined by the provider response and may differ." |

Example (spec `ProviderResponse.example`):
```json
{
  "endpoint_id": "ep_abc123",
  "id": "chatcmpl-abc123",
  "is_byok": false,
  "latency": 1200,
  "model_permaslug": "openai/gpt-4",
  "provider_name": "OpenAI",
  "status": 200
}
```

### 3.4 curl

```bash
curl "https://openrouter.ai/api/v1/generation?id=gen-3bhGkxlo4XFrqiabUM7NDtwDzWwG" \
  -H "Authorization: Bearer $OPENROUTER_API_KEY"
```

---

## 4. `GET /api/v1/generation/content?id=` — stored prompt/completion/error

- Docs: `https://openrouter.ai/docs/api/api-reference/generations/get-stored-prompt,-completion,-and-error-content-for-a-generation.md`
- Guide: `https://openrouter.ai/docs/guides/features/logs.md#api-access`

Same single `id` query param (`minLength: 1`).

**Requires [Input & Output Logging](https://openrouter.ai/docs/guides/features/input-output-logging) to have been
enabled *when the generation was made*.** From the Logs guide: "By default OpenRouter stores only metadata about each
generation… Only generations made after you enable it will have stored content." There is no backfill.

```ts
type GenerationContentResponse = {
  data: GenerationContentData;   // required
};

type GenerationContentData = {
  input:                            // required — anyOf: { prompt: string } | { messages: any[] }
    | { prompt: string }
    | { messages: unknown[] };
  output: {                         // required
    completion: string | null;      // required
    reasoning:  string | null;      // required
  };
  error: GenerationContentError | null;   // required (the key is present; the value is null on success)
};

type GenerationContentError = {            // itself nullable: type ["object","null"]
  status:        number | null;   // required — HTTP status returned to the client
  message:       string | null;   // required
  provider_name: string | null;   // required
  raw:           string | null;   // required — raw error body behind the returned error, when stored
  previous_errors: GenerationContentErrorAttempt[];  // required — every earlier failed attempt, in order
};

type GenerationContentErrorAttempt = {
  code:          number;         // required — HTTP status returned by THIS attempt
  message:       string;         // required
  provider_name: string | null;  // required
  raw:           string | null;  // required
};
```

Note `input` is a **`anyOf`** — you must feature-detect `'prompt' in input` vs `'messages' in input`.

```bash
curl "https://openrouter.ai/api/v1/generation/content?id=gen-3bhGkxlo4XFrqiabUM7NDtwDzWwG" \
  -H "Authorization: Bearer $OPENROUTER_API_KEY"
```

Response:
```json
{
  "data": {
    "error": null,
    "input": { "messages": [ { "content": "What is the meaning of life?", "role": "user" } ] },
    "output": {
      "completion": "The meaning of life is a philosophical question...",
      "reasoning": null
    }
  }
}
```

### 4.1 `POST /api/v1/generation/feedback` — management key only

Docs: `https://openrouter.ai/docs/api/api-reference/generations/submit-feedback-for-a-generation.md`

```ts
type SubmitGenerationFeedbackRequest = {
  generation_id: string;   // required, minLength 1
  category:                // required, enum, x-speakeasy-unknown-values: allow
    | "latency" | "incoherence" | "incorrect_response"
    | "formatting" | "billing" | "api_error" | "other";
  comment?: string;        // optional, maxLength 1000
};
// → { "data": { "success": true } }   // success is `const: true`
```

```bash
curl https://openrouter.ai/api/v1/generation/feedback \
  -X POST -H "Authorization: Bearer $OPENROUTER_MANAGEMENT_KEY" \
  -H "Content-Type: application/json" \
  -d '{"generation_id":"gen-3bhGkxlo4XFrqiabUM7NDtwDzWwG","category":"incorrect_response","comment":"Repeated the same paragraph three times."}'
```

---

## 5. Pagination, listing, and the "no history" problem

I enumerated all **97 paths** in the OpenAPI spec. There is:

- **no** `/generations` (list), **no** `/logs`, **no** `/activity` list mode, **no** `/sessions`, **no** cursor.
- `/generation` and `/generation/content` are **`GET`-by-id only**. One id in, one record out.
- `/activity` has **zero** pagination parameters and returns a bare `{ data: [...] }` with **no total count and no
  next cursor**.
- `/analytics/query` is the only endpoint with real pagination, and it uses `limit` (default **1000**) +
  `group_limit` + `metadata.truncated`, not a cursor.

**Practical max page sizes:** `/analytics/query.limit` defaults to 1000 and has **no documented maximum**; the server
may raise it for time-series queries. `/activity` has no documented cap on the returned array size. `/generation` is
N/A.

**Consequence for the mobile client (important).** There is no server-side "show me my last 50 requests" call. The
app must:

1. **Persist every `gen-…` id locally** the moment a request is made (see §6), keyed by time.
2. Render the local list from that store, and use `GET /generation?id=` per row (or `/generation/content` for the
   detail pane) to hydrate authoritative cost/token/latency numbers.
3. Use `/activity` + `/analytics/query` (management key) for **aggregate** charts — spend over time, tokens by model,
   top keys — never for a request list.
4. Expect a large cold-start N+1 problem: hydrate lazily, per-row, with a stale-while-revalidate cache keyed on id.

**Management key on a phone is a security problem.** `/activity` and `/analytics/query` require a management key,
which "could create, edit and delete the API keys in your account" and cannot be scoped down
(`https://openrouter.ai/docs/guides/overview/auth/management-api-keys.md`). **Do not ship a management key in an
Expo client.** Route aggregates through your own backend, or show only what a normal key can see
(`GET /api/v1/key`, `GET /api/v1/credits`, and locally-persisted generations).

---

## 6. Where a `gen-…` id comes from

**Prefix convention:** the spec and docs use `gen-` for generation ids — e.g. `gen-3bhGkxlo4XFrqiabUM7NDtwDzWwG`,
`gen-abc123`, `gen-def456`, `gen-1234567890`. Companion prefixes seen in the spec: **`req-…`** for `request_id`
(`req-1727282430-aBcDeFgHiJkLmNoPqRsT`) and **`ep_…`** for `ProviderResponse.endpoint_id` (`ep_abc123`). There is
**no documented id-format or length guarantee** beyond the `gen-` prefix in examples — `confidence: official-docs`
for the examples, `unverified` for any strict length/charset rule. **Treat the id as an opaque string.**

Three ways to obtain it, all confirmed:

1. **Response body `id` field.** "The ID is returned in the API response under the `id` field (e.g. `gen-3bhGk…`)"
   (`https://openrouter.ai/docs/guides/features/submit-feedback.md`). In streaming, every chunk carries the same
   `"id":"gen-abc123"`. It is available **on the first chunk**, so persist it immediately — do not wait for `[DONE]`.
2. **`X-Generation-Id` response header.** "The generation ID is returned in the `X-Generation-Id` response header for
   all endpoints (chat completions, completions, responses, and messages), which can be useful for debugging and
   correlating requests." (`https://openrouter.ai/docs/api_reference/streaming.md`). Confirmed live: OpenRouter sends
   `access-control-expose-headers: X-Generation-Id,X-Provider-Name,request-id` on API responses. **This is the most
   reliable capture point in React Native** — `fetch` in RN does not surface response headers on some paths, so also
   read `id` off the first parsed SSE chunk.
3. **The Logs dashboard** — "click a row to open its detail panel, where it's listed as **Generation ID**."

**Failure modes without an id** (verbatim from `https://openrouter.ai/docs/guides/routing/provider-selection.md`):
"Some failure modes won't carry it. Authentication / rate-limit failures and other errors that fire before the router
has usable routing state (for example, validation rejections at the API edge) will not include the field. If you need
post-mortem routing context for a request that completed past the API edge but before the router materialised state,
fetch the generation record via `GET /api/v1/generation` using the `X-Generation-Id` response header."

Also note the error envelope: "Non-streaming error envelope (pre-Router errors such as authentication failures carry a
`null` `request_id`; post-Router errors carry the `gen-` generation ID)".

**Response caching caveat:** "On a cache hit, the generation ID is unique to that hit — it is not reused from the
original response." and "the `id` field, `created` timestamp, and `X-Generation-Id` response header in each chunk
reflect the new cache-hit generation record, not the original." A cache hit is still billed as a generation
(`response_cache_source_id` links back to the original). `https://openrouter.ai/docs/guides/features/response-caching.md`

---

## 7. Per-request `usage` object (chat completions)

This is what the app should read for a request it just made. Schema `components.schemas.ChatUsage`.
Source: `https://openrouter.ai/docs/cookbook/administration/usage-accounting.md` and the spec.

> **Deprecated:** the `usage: { include: true }` and `stream_options: { include_usage: true }` parameters are
> **deprecated and have no effect**. "Full usage details are now always included automatically in every response."

```ts
type ChatUsage = {
  prompt_tokens:     number;      // required
  completion_tokens: number;      // required
  total_tokens:      number;      // required
  cost:              number | null;   // ← THE amount charged to the user, in USD
  is_byok:           boolean;
  cost_details?:     CostDetails | null;
  prompt_tokens_details?:     { cached_tokens: number; cache_write_tokens?: number; audio_tokens: number; video_tokens?: number } | null;
  completion_tokens_details?: { reasoning_tokens?: number|null; audio_tokens?: number|null;
                                image_tokens?: number|null;
                                accepted_prediction_tokens?: number|null;
                                rejected_prediction_tokens?: number|null } | null;
  server_tool_use_details?:  ServerToolUseDetails | null;
};
```

`CostDetails` (schema `CostDetails`, `type: ["object","null"]`):
```ts
type CostDetails = {
  upstream_inference_prompt_cost:      number;        // required
  upstream_inference_completions_cost: number;        // required
  upstream_inference_cost?:            number | null;
  server_tool_cost?:                   number | null; // metered server-tool execution (e.g. shell sandbox time) in USD.
                                           // 0 when a metered tool ran but settled at $0; ABSENT when none ran.
};
```

`ServerToolUseDetails` (schema `ServerToolUseDetails`, all nullable):
```ts
type ServerToolUseDetails = {
  web_search_requests?:  number | null;
  tool_calls_requested?: number | null;  // OpenRouter server-orchestrated tool calls, across all types.
                                          // Provider-native tools are NOT counted here.
  tool_calls_executed?:  number | null;  // ...that executed and produced a result.
};
```
> "For server-orchestrated tool calls a web search is also counted in `tool_calls_requested`; provider-native web
> search may report `web_search_requests` only. **Do not sum the two.**"

### 7.1 Streaming: where usage appears

From `https://openrouter.ai/docs/api_reference/streaming.md` (verbatim):

> "On the Chat Completions endpoint (`/api/v1/chat/completions`), every stream ends with an extra chunk that carries
> the `usage` object for the request, sent just before the `[DONE]` message. OpenAI's spec emits this chunk with an
> empty `choices` array, but many clients crash when accessing `choices[0].delta` on it, so OpenRouter intentionally
> deviates: the usage chunk contains one choice with a content-free `delta` that repeats the `finish_reason` (and
> `native_finish_reason`) of the stream."

```text
data: {"id":"gen-abc123",...,"choices":[{"index":0,"delta":{"content":"","role":"assistant"},"finish_reason":"stop","native_finish_reason":"stop"}]}
data: {"id":"gen-abc123",...,"choices":[{"index":0,"delta":{"content":"","role":"assistant"},"finish_reason":"stop","native_finish_reason":"stop"}],"usage":{...}}
data: [DONE]
```

> "This means the terminal `finish_reason` appears **twice**: once on the last content-bearing chunk and again on the
> usage chunk. Clients that validate streams should treat the usage chunk as an **accounting frame** rather than a
> second terminal event." — **This is a real bug source.** A naive app that calls `setState({done:true})` on
> `finish_reason` will fire twice and possibly drop the usage frame.

Other endpoints differ: the **Responses API** (`/api/v1/responses`) reports usage in the `response.completed` event;
the **Messages API** (`/api/v1/messages`) reports it in the `message_delta` event before `message_stop`.

### 7.2 Example payload (verbatim from the Usage Accounting guide)

```json
{
  "object": "chat.completion.chunk",
  "usage": {
    "completion_tokens": 2,
    "completion_tokens_details": { "reasoning_tokens": 0 },
    "cost": 0.95,
    "cost_details": { "upstream_inference_cost": 19 },
    "prompt_tokens": 194,
    "prompt_tokens_details": { "cached_tokens": 0, "cache_write_tokens": 100, "audio_tokens": 0 },
    "total_tokens": 196
  }
}
```

> Note: the guide's own example shows `cost: 0.95` with `upstream_inference_cost: 19` and `cache_write_tokens: 100` —
> these numbers are **illustrative placeholders, not internally consistent billing**. Do not use them as fixtures or
> as a basis for any client-side price computation.

`cached_tokens` = tokens **read** from cache. `cache_write_tokens` = tokens **written** to cache ("only returned for
models with explicit caching and cache write pricing").

### 7.3 Other API types use different usage shapes

- **Responses API** (`OpenAIResponsesUsage` + extras): `input_tokens`, `input_tokens_details.cached_tokens`,
  `input_tokens_details.cache_write_tokens`, `output_tokens`, `output_tokens_details.reasoning_tokens`,
  `total_tokens`, plus `cost`, `is_byok`, `cost_details` (`upstream_inference_input_cost` / `…_output_cost` — note
  **input/output**, not prompt/completion), and `server_tool_use_details`.
  ```json
  { "cost": 0.0012,
    "cost_details": { "upstream_inference_cost": null,
                      "upstream_inference_input_cost": 0.0008,
                      "upstream_inference_output_cost": 0.0004 },
    "input_tokens": 10, "input_tokens_details": { "cached_tokens": 0 },
    "output_tokens": 25, "output_tokens_details": { "reasoning_tokens": 0 },
    "total_tokens": 35 }
  ```
- **Image generation** (`ImageGenerationUsage`): `prompt_tokens`, `completion_tokens`, `total_tokens`, `cost`,
  `is_byok`, `cost_details`, `iterations`, `cache_creation`, and `completion_tokens_details.{reasoning_tokens,
  audio_tokens, image_tokens}`. Example: `{completion_tokens: 4175, cost: 0.04, prompt_tokens: 0, total_tokens: 4175}`.
- **Video** (`VideoGenerationUsage`): only `{ cost: number|null, is_byok: boolean }`. Example: `{cost: 0.5, is_byok: false}`.
- **STT** (`STTUsage`): `{ input_tokens, output_tokens, total_tokens, seconds, cost }` (cost non-nullable).
  Example: `{cost: 0.000508, input_tokens: 83, output_tokens: 30, seconds: 9.2, total_tokens: 113}`.
- **TTS**: no `usage` object; the charge is tracked only via `X-Generation-Id` → `GET /generation`.

**Recommendation:** normalize all of these into one internal `NormalizedUsage` in the app, keyed off `api_type`.

---

## 8. Cost semantics: which number is the user-visible charge

This is the part most likely to produce a wrong number in the UI. Precedence, highest authority first.

| Field | Meaning | User-visible charge? |
|-------|---------|---------------------|
| `usage.cost` (chat completions) | "Cost of the completion" | **YES — this is the authoritative per-request charge.** |
| `GET /generation` → `usage` | "Usage amount in USD", non-nullable | **YES** |
| `GET /generation` → `total_cost` | "Total cost of the generation in USD", non-nullable | **YES** — and it is **the same number** as `usage`. Broadcast: "`usage` — The OpenRouter charge, matching the generation's total cost." Treat as one value. |
| `cost_details.upstream_inference_cost` | "The actual cost charged by the upstream AI provider" | **NO.** This is what the *provider* charges OpenRouter, not what OpenRouter charges the user. OpenRouter's margin is the difference. |
| `cost_details.upstream_inference_prompt_cost` / `…_completions_cost` | Prompt / completion portions of the upstream inference cost | **NO** — the prompt+completion split of the upstream cost. |
| `cost_details.server_tool_cost` | Metered server-tool execution (e.g. shell sandbox time) in USD; "Matches the billed checkpoint and settlement amounts exactly." | **Part of the charge** — but it is a *component*, and per the Broadcast docs `totalCost` is "The total OpenRouter charge in USD, **including applicable fees and plugin charges**." So do **not** add it to `usage`/`total_cost`; it is already inside. |
| `byok_usage_inference` (`/activity`) | "BYOK inference cost in USD (external credits spent)" | **NO.** Activity Export: "Dollars spent for external BYOK usage is **estimated** based on market rates for that provider, and don't reflect any discounts you might have from them." Broadcast: "Reference inference cost for BYOK, **not an additional OpenRouter charge or your provider's invoice amount**." |
| `upstream_inference_cost` on `GET /generation` | "Cost charged by the upstream provider" | **NO.** And: "When obtaining usage information via generation ID, the `upstream_inference_cost` field is **only available for BYOK** requests. For all other requests it will be 0 or null." |
| `cache_discount` (`GET /generation`) | "Discount applied due to caching" | A negative adjustment already reflected in the charge. Show as informational, never add it. |
| `GET /credits` → `data.total_usage` | "Total credits used" — **account lifetime** | Account-level, not per-request. |
| `GET /key` → `usage` / `usage_daily` / `usage_weekly` / `usage_monthly` | Per-key spend (lifetime + UTC day / week / month) | Key-level rollup. |
| `GET /key` → `byok_usage*` | Same four windows for BYOK | Key-level BYOK rollup. |

**Rule for the app:** the user-visible charge for one request is `usage.cost` (or `GET /generation` → `usage` /
`total_cost`). Everything under `cost_details` is diagnostic. **Never recompute cost client-side from tokens ×
price** — use the server number.

**Cache / reasoning accounting:**
- Reasoning tokens are **included in** completion tokens for billing (`activity-export.md`).
- `cached_tokens` are billed at a discount; the discount shows up in `cache_discount` and is already netted out.
- OpenRouter's `tokens_prompt` / `tokens_completion` on a generation record are **OpenRouter's own accounting-layer
  counts** ("normally derived from provider-reported usage… can contain fallback estimates"), whereas
  `native_tokens_*` are the provider's raw counters. **Display the `tokens_*` pair; use `native_tokens_*` only in a
  debug/provider-comparison view.** (Broadcast, `https://openrouter.ai/docs/guides/features/broadcast.md`)

---

## 9. Nullable / omitted fields and what to render

The spec uses `x-speakeasy-unknown-values: allow` on `api_type`, `data_region`, and `ProviderResponse.provider_name`
— meaning **OpenRouter will add enum members without a breaking change**. Any exhaustive `switch` in the app must
have a `default` arm.

Guidance, keyed to official statements where they exist:

- **"A null or omitted quantity is unavailable, not zero."** (Broadcast) — render `—` or an em-dash placeholder, never
  `0`. This is the single most important rendering rule: a stored `0` and a missing value mean different things.
- `cost_details.server_tool_cost`: "0 when a metered server tool ran but settled at zero dollars; **absent** when no
  metered server tool ran." So absent ≠ free.
- `upstream_inference_cost`: `0` or `null` for all non-BYOK requests. Do not render a misleading `$0.00`.
- `cache_discount`: `null` on the spec's own example. Render nothing rather than `$0.00`.
- `provider_responses`: `null` on the spec's own example even though the field is `required`. Render "no fallback
  recorded" / hide the waterfall, and **do not** `map()` over it without a null guard — this will crash a naive
  client.
- `finish_reason` / `native_finish_reason`: `null` when the stream was cut. Pair with `cancelled: true` to show
  "Cancelled".
- `latency`, `generation_time`, `moderation_latency`: **milliseconds**, and all nullable. `latency` is end-to-end;
  `generation_time` is the model-generation portion; `moderation_latency` is guardrail time. Show
  `latency` prominently, and `latency − generation_time − moderation_latency` as "overhead" if you want a waterfall.
- `created_at`: ISO 8601 with microseconds and a `+00:00` offset — e.g.
  `2024-07-15T23:33:19.433273+00:00`. **This is a valid `new Date()` input, but keep the string for display fidelity
  and sort on the parsed epoch.**
- `web_search_engine`, `num_search_results`, `num_fetches`: nullable. Show a "Web search" row only when non-null.
- `data.usage` (`/activity`): `number` double, always present — it is the primary spend number for that row.

---

## 10. Rate limits and auth

### 10.1 Auth

| Endpoint | Key type |
|----------|----------|
| `GET /api/v1/generation` | **Regular API key** |
| `GET /api/v1/generation/content` | Regular API key (may 403 — see §3.1) |
| `POST /api/v1/generation/feedback` | **Management key** |
| `GET /api/v1/activity` | **Management key** |
| `GET /api/v1/analytics/meta` | **Management key** |
| `POST /api/v1/analytics/query` | **Management key** |
| `GET /api/v1/credits` | **Management key** |

Source: `https://openrouter.ai/docs/guides/overview/auth/management-api-keys.md#routes-that-require-a-management-key`.

"Management keys cannot be used to make API calls to OpenRouter's completion endpoints - they are exclusively for
administrative operations."

### 10.2 Rate limits

**There is no documented rate limit for `/generation`, `/generation/content`, `/activity`, or `/analytics/query`.**
The Limits page (`https://openrouter.ai/docs/api_reference/limits.md`) documents only:

1. **Free-model limits** — for model ids ending in `:free`. With `FREE_MODEL_CREDITS_THRESHOLD = 10`,
   `FREE_MODEL_RATE_LIMIT_RPM = 20`, `FREE_MODEL_NO_CREDITS_RPD = 50`, `FREE_MODEL_HAS_CREDITS_RPD = 1000`:

   | Credits purchased (all time) | Requests per minute | Requests per day |
   |------------------------------|---------------------|------------------|
   | < 10                         | 20                  | 50               |
   | ≥ 10                         | 20                  | 1000             |

   "To absorb rounding and top-up fees, the higher daily ceiling is granted starting one credit below the table's
   threshold (currently 9 credits); an account that has purchased fewer credits than that reports `is_free_tier:
   false` together with the lower daily ceiling." The current counter is reported in
   `GET /api/v1/key` → `data.free_model_daily_requests` (`{limit, remaining, used}`).
2. **DDoS protection** — "Cloudflare's DDoS protection will block requests that dramatically exceed reasonable usage."

`/generation` and `/generation/content` **do** document a `429` response code in the spec
(`{"error":{"code":429,"message":"Rate limit exceeded"}}`), but **no numeric limit is published**. The generic
handling guidance applies: "Retry with exponential backoff and honor the `Retry-After` header when present"
(`https://openrouter.ai/docs/api_reference/limits.md`).

"Successful inference responses do not include `X-RateLimit-*` headers. When OpenRouter itself returns a `429` for a
platform limit, the error response carries `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and `X-RateLimit-Reset`."

**App implication:** back off on 429, and do not fan out N parallel `/generation` calls on a list render. Hydrate
lazily with a concurrency cap (3–5) and a queue.

---

## 11. Errors

Standard envelope everywhere: `{ "error": { "code": <int>, "message": <string>, "metadata"?: <object> } }`.
`metadata` carries `raw` (provider's raw error), `provider_name`, and `provider_code` where relevant.

Documented status codes relevant to this topic:

| Code | Meaning (verbatim example message) | Notes |
|------|-----------------------------------|-------|
| 400 | "Invalid request parameters" | `/activity` only |
| 401 | "Missing Authentication header" | |
| 402 | "Insufficient credits. Add more using https://openrouter.ai/credits" | `/generation` |
| 403 | "Only management keys can perform this operation" | `/activity`, `/generation/content` |
| 404 | "Resource not found" | generation id unknown **or** content not stored |
| 429 | "Rate limit exceeded" | |
| 500 | "Internal Server Error" | |
| 502 | "Provider returned error" | |
| 524 | "Request timed out. Please try again later." | edge-network timeout |
| 529 | "Provider returned error" | provider overloaded |

**Live probes (2026-09-28, invalid key):**
```console
$ curl -s -H "Authorization: Bearer sk-or-v1-invalid" "https://openrouter.ai/api/v1/generation?id=gen-abc"
{"error":{"message":"User not found.","code":401}}

$ curl -s -H "Authorization: Bearer sk-or-v1-invalid" "https://openrouter.ai/api/v1/generation"
{"success":false,"error":{"name":"ZodError","message":"[\n  {\n    \"expected\": \"string\",\n    \"code\": \"invalid_type\",\n    \"path\": [\n      \"id\"\n    ],\n    \"message\": \"Invalid input: expected string, received undefined\"\n  }\n]"}}

$ curl -s -H "Authorization: Bearer sk-or-v1-invalid" "https://openrouter.ai/api/v1/credits"
{"error":{"message":"User not found.","code":401}}
```
Note the **missing-`id` case is a 200-level body with `success: false` and a `ZodError`**, not a clean 400. Parse
defensively; do not assume `res.ok` implies a well-formed payload.

Full reference: `https://openrouter.ai/docs/api_reference/errors-and-debugging.md`

---

## 12. Legacy fields that no longer exist

My task brief described a much richer `/activity` and `/generation` than exist today. I checked every one of these
names against the full docs corpus (`https://openrouter.ai/docs/llms-full.txt`, 4.85 MB) and the live OpenAPI spec.
**They are not present.** Treat any design built on them as invalid.

| Legacy field from the brief | Status in the current API |
|---------------------------|--------------------------|
| `/activity` → `per_request`, `order`, `sort`, `page`, `limit`, `offset`, `direction`, `session_uuid`, `model`, `provider`, `tokens`, `cost`, `app_url` | **Not in the spec.** `/activity` takes 5 params total (§1.1). |
| `/activity` → `date` as a `"start,end"` seconds range | **No.** It is a single `YYYY-MM-DD` day within the last 30 completed UTC days. |
| `/activity` item → `id`, `upstream_id`, `total_tokens`, `prompt_tokens`(item), `completion_tokens`, `app_url`, `api_key_id`, `user_id`, `created_at`, `stream`, `is_byok`, `throughput`, `first_byte_time`, `is_debug`, `errors`, `is_moderation`, `usage_due_provider*`, `usage_cost` | **None of these exist** on `ActivityItem`, which has 12 fields (§1.2). |
| `/generation` → `alternatives[]` | **Replaced** by `provider_responses[]` (§3.3). Zero occurrences in the docs. |
| `/generation` → `is_queued` | **Gone.** Zero occurrences in the docs. |
| `/generation` → `settings`, `prompt`, `response`, `output[]` | **Gone from `/generation`.** Prompt/completion now live on the **separate** `GET /generation/content` (§4). |
| `/generation` → `error`, `moderation` | **Gone.** Error content moved to `/generation/content` → `data.error` (§4). |
| `cost_details.reasoning_cost`, `web_search_cost`, `tool_call_cost`, `api_billing_cost` | **Zero occurrences in the docs.** `CostDetails` has exactly 4 properties (§7). |
| `usage.prompt_tokens_details.cache_creation` | Not on `ChatUsage`. It **is** on `ImageGenerationUsage` (as `cache_creation`, schema `AnthropicCacheCreation`) and appears in Broadcast metadata. |
| `usage.completion_tokens_details.image_tokens` | **Yes, this one exists** on `ChatUsage` and `ImageGenerationUsage`. |

The legacy page `https://openrouter.ai/docs/api-reference/activity` now returns **HTTP 404** (verified 2026-09-28).
The spec lives under `https://openrouter.ai/docs/api/api-reference/...` (note `api/api-reference`, and `.md` variants
use **underscores**: `.../get-user-activity-grouped-by-endpoint.md`). The `/docs/api-reference/...` paths from the
brief are all dead.

---

## 13. Worked example payloads

### 13.1 One `ActivityItem`

Real shape, values composed from the spec's field descriptions and examples:

```json
{
  "date": "2025-08-24",
  "model": "openai/gpt-4.1",
  "model_permaslug": "openai/gpt-4.1-2025-04-14",
  "endpoint_id": "550e8400-e29b-41d4-a716-446655440000",
  "provider_name": "OpenAI",
  "usage": 0.015,
  "byok_usage_inference": 0.0,
  "requests": 5,
  "prompt_tokens": 50,
  "completion_tokens": 125,
  "reasoning_tokens": 25
}
```
With `?group_by=workspace`, one extra optional key appears:
```json
{ "…": "…", "workspace_id": "550e8400-e29b-41d4-a716-446655440000" }
```

### 13.2 One `GenerationResponse`

The spec's own `GenerationResponse.example`, verbatim:

```json
{
  "data": {
    "api_type": "completions",
    "app_id": 12345,
    "cache_discount": null,
    "cancelled": false,
    "created_at": "2024-07-15T23:33:19.433273+00:00",
    "data_region": "global",
    "external_user": "user-123",
    "finish_reason": "stop",
    "generation_time": 1200,
    "http_referer": "https://openrouter.ai/",
    "id": "gen-3bhGkxlo4XFrqiabUM7NDtwDzWwG",
    "is_byok": false,
    "latency": 1250,
    "model": "sao10k/l3-stheno-8b",
    "moderation_latency": 50,
    "native_finish_reason": "stop",
    "native_tokens_cached": 3,
    "native_tokens_completion": 25,
    "native_tokens_completion_images": 0,
    "native_tokens_prompt": 10,
    "native_tokens_reasoning": 5,
    "num_fetches": 0,
    "num_input_audio_prompt": 0,
    "num_media_completion": 0,
    "num_media_prompt": 1,
    "num_search_results": 5,
    "origin": "https://openrouter.ai/",
    "preset_id": "a9e8d400-592a-494f-908c-375efa66cafd",
    "provider_name": "Infermatic",
    "provider_responses": null,
    "request_id": "req-1727282430-aBcDeFgHiJkLmNoPqRsT",
    "router": "openrouter/auto",
    "service_tier": "priority",
    "session_id": null,
    "streamed": true,
    "tokens_completion": 25,
    "tokens_prompt": 10,
    "total_cost": 0.0015,
    "upstream_id": "chatcmpl-791bcf62-080e-4568-87d0-94c72e3b4946",
    "upstream_inference_cost": 0.0012,
    "usage": 0.0015,
    "user_agent": "Mozilla/5.0",
    "web_search_engine": "exa",
    "workspace_id": "550e8400-e29b-41d4-a716-446655440000"
  }
}
```
Note `response_cache_source_id` is absent here (it's one of the 6 optional fields), and `provider_responses` is
explicitly `null` — a live reminder to null-guard the waterfall.

---

## 14. Recommended app architecture

1. **Capture the id first, always.** On `fetch`, read `X-Generation-Id`; in the SSE loop, take `id` from the first
   chunk. Write `{id, requestedAt, model, sessionId, appLabel}` to local storage *before* awaiting the response.
   Group by `request_id` when a single API call produced several generations.
2. **Local list = your store.** The "request history" screen reads local storage, ordered by `requestedAt` desc. No
   network call to list.
3. **Hydrate per row.** `GET /generation?id=` fills in cost/tokens/latency/provider/finish_reason. Use
   `@tanstack/react-query` (already in `package.json`) per id, `staleTime` ~5 min, `enabled` on row expansion.
   Concurrency-capped; back off on 429.
4. **Detail pane** lazily calls `GET /generation/content?id=`; handle "not stored" (404 / empty) as a first-class
   state, not an error — Input & Output Logging is off by default and there's no backfill.
5. **Charts** come from `/activity` (30-day rollup, cheap) and/or `/analytics/query` (arbitrary range/group-by) —
   **through a backend proxy holding the management key.** Never embed a management key in the Expo bundle.
6. **Balance/limits chips** come from `GET /api/v1/key` (`limit_remaining`, `usage_daily`, `free_model_daily_requests`)
   and `GET /api/v1/credits` (`total_credits`, `total_usage`) — but note **both `credits` and `analytics/*` and
   `activity` need a management key; `GET /api/v1/key` works with a normal key**, so key-level chips are safe
   client-side, account-level credits are not.
7. **Type the enums as open.** `api_type`, `data_region`, and `provider_name` all carry
   `x-speakeasy-unknown-values: allow`. Use `string` with a known-values set for labels/icons, never a closed union.
8. **Render "—" for null**, never `0`. See §9.

---

## 15. Sources

- OpenAPI spec (authoritative, 2.37 MB): `https://openrouter.ai/openapi.json`
- Activity API reference: `https://openrouter.ai/docs/api/api-reference/analytics/get-user-activity-grouped-by-endpoint.md`
- Activity guide: `https://openrouter.ai/docs/guides/features/activity.md`
- Analytics query: `https://openrouter.ai/docs/api/api-reference/analytics/query-analytics-data.md`
- Analytics meta: `https://openrouter.ai/docs/api/api-reference/analytics/get-available-analytics-metrics-and-dimensions.md`
- Generation metadata: `https://openrouter.ai/docs/api/api-reference/generations/get-request-&-usage-metadata-for-a-generation.md`
- Generation content: `https://openrouter.ai/docs/api/api-reference/generations/get-stored-prompt,-completion,-and-error-content-for-a-generation.md`
- Generation feedback: `https://openrouter.ai/docs/api/api-reference/generations/submit-feedback-for-a-generation.md`
- Logs guide: `https://openrouter.ai/docs/guides/features/logs.md`
- Management API keys: `https://openrouter.ai/docs/guides/overview/auth/management-api-keys.md`
- Usage accounting: `https://openrouter.ai/docs/cookbook/administration/usage-accounting.md`
- Activity export: `https://openrouter.ai/docs/cookbook/administration/activity-export.md`
- Limits: `https://openrouter.ai/docs/api_reference/limits.md`
- Streaming: `https://openrouter.ai/docs/api_reference/streaming.md`
- Errors and debugging: `https://openrouter.ai/docs/api_reference/errors-and-debugging.md`
- Broadcast (cost/token field semantics): `https://openrouter.ai/docs/guides/features/broadcast.md`
- Provider selection (`X-Generation-Id` failure modes): `https://openrouter.ai/docs/guides/routing/provider-selection.md`
- Response caching (generation-id-on-cache-hit): `https://openrouter.ai/docs/guides/features/response-caching.md`
- Input & Output Logging: `https://openrouter.ai/docs/guides/features/input-output-logging.md`
- Full docs corpus: `https://openrouter.ai/docs/llms-full.txt` · index: `https://openrouter.ai/docs/llms.txt`
- Legacy dead path (verified 404): `https://openrouter.ai/docs/api-reference/activity`
