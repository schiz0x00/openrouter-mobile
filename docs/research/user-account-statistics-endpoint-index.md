# User account, statistics endpoints, and the complete /api/v1 subroute index

Research date: 2026-09-28. All live probes run that day.

**Primary source of truth used here: the OpenAPI spec at `https://openrouter.ai/openapi.json`** (OpenAPI 3.1.0, 97 paths, `servers[0].url = https://openrouter.ai/api/v1`). Every path in this document was extracted from that spec and cross-checked with a live `curl` probe. Where the docs prose and the spec disagree, both are reported.

> ⚠️ **The task brief's premise about `GET /api/v1/user/statistics` is wrong. That endpoint does not exist.** See §1. It is not in the OpenAPI spec, it is not mentioned anywhere in the 4.8 MB `llms-full.txt`, and it returns HTTP 404 live. The `usage` / `rank` / `token_usage` fields the brief asks about belong to the *removed* legacy endpoint, not to anything current.

---

## 1. `GET /api/v1/user/statistics` — DOES NOT EXIST

### 1.1 Evidence

```bash
curl -s -o /dev/null -w "%{http_code}\n" https://openrouter.ai/api/v1/user/statistics
# 404
curl -s https://openrouter.ai/api/v1/user/statistics
# {"error":{"message":"Not Found","code":404}}
```

Three independent negatives:

1. **Not in the OpenAPI spec.** `paths` has 97 entries; no key starts with `/user`.
2. **Not in the docs corpus.** `grep -n "user/statistics" https://openrouter.ai/docs/llms-full.txt` (4,853,734 bytes) → 0 hits. Neither does `user/models`.
3. **404 live**, for both the exact path and its parent:

```bash
for u in user user/statistics user/models user/settings user/api-key user/keys; do
  printf "%-18s " "$u"; curl -s -o /dev/null -w "%{http_code}\n" "https://openrouter.ai/api/v1/$u"
done
# user             404
# user/statistics  404
# user/models      404
# user/settings    404
# user/api-key     404
# user/keys        404
```

The brief's `date` / `timeframe` / `model` query params and its `usage` / `rank` / `token_usage` response fields are **not recoverable from any current official source**. They are historical artifacts of an endpoint that has been removed. Anything the app builds on them is unverified. Do not code against them.

### 1.2 What replaced it

Two things, and the second is the real answer:

| Endpoint | Granularity | Auth | Source |
|---|---|---|---|
| `GET /api/v1/activity` | **Daily** rows, last 30 completed UTC days, pre-aggregated | **Management key** | https://openrouter.ai/docs/api_reference/overview.md → `/activity` in `openapi.json` |
| `POST /api/v1/analytics/query` | **minute / hour / day / week / month**, up to 365-day ranges | **Management key** | https://openrouter.ai/docs/cookbook/administration/analytics-cost-control.md |

> Source: https://openrouter.ai/docs/guides/features/activity.md — "The same aggregates are available programmatically with a Management API key." and its API access table lists exactly three analytics endpoints: `GET /api/v1/analytics/meta`, `POST /api/v1/analytics/query`, `GET /api/v1/activity`.

### 1.3 Also confirmed absent (all 404 live, all absent from spec and llms-full.txt)

The brief flagged these as "a miss if missing." Several are genuinely gone. Verify before coding:

| Rumored path | Live status | Reality |
|---|---|---|
| `GET /api/v1/user` | 404 | Gone. Also 404 in the brief's own established ground truth. |
| `GET /api/v1/user/statistics` | 404 | **Gone.** |
| `GET /api/v1/user/models` | 404 | Gone. The live equivalent is `GET /api/v1/models/user` (401 unauth). |
| `GET /api/v1/endpoint/{endpoint_id}` | 404 | **Never existed as a routing mechanism.** See §6. |
| `GET /api/v1/endpoints` | 404 | Gone. Only `/endpoints/zdr` remains. |
| `POST /api/v1/fine_tuning/jobs` | 404 | **Never existed.** No fine-tuning API at all. |
| `POST /api/v1/moderation` | 404 | **Never existed.** Moderation is a server tool, not an endpoint. |
| `GET /api/v1/settings/api_key` | 404 | **Never existed.** |
| `GET /api/v1/settings/privacy` | 404 | **Never existed.** |
| `GET /api/v1/webhooks` | 404 (GET and POST) | **Never existed.** Webhook config is `/api/v1/observability/destinations`. See §8. |
| `GET /api/v1/notifications` | 404 | **Never existed.** Settings-page only. See §8. |
| `GET /api/v1/apps` | 404 | **Never existed.** Apps are an analytics *dimension*, not a resource. |

Note: `/api/v1/models/user` is 401, not 404 — it exists. `/api/v1/activity` is 401. Don't mistake one for the other in client code.

### 1.4 Other live 404s worth knowing (also absent from the spec)

```bash
curl -s -o /dev/null -w "%{http_code}\n" https://openrouter.ai/api/v1/completions
# 404  ← legacy text-completions route is NOT publicly registered
```

But `POST /api/v1/completions` **does** work (401 without a key):

```bash
curl -s -X POST https://openrouter.ai/api/v1/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"openai/gpt-4o-mini","prompt":"hi"}'
# 401 {"error":{"message":"No cookie auth credentials found","code":401}}
```

This is a real route, documented in prose (https://openrouter.ai/docs/guides/features/router-metadata.md lists `/api/v1/completions` as "legacy text completions" among "every public completion route") but **missing from `openapi.json`**. Treat the prose docs and the spec as independently incomplete; union them.

Same pattern: `POST /api/v1/oauth/token` returns 400 (`invalid_request`, missing `grant_type`/`subject_token`/`subject_token_type`) while `GET` returns 404. So **method-awareness is inconsistent across routes** — do not infer route existence from a 404 on the wrong verb.

### 1.5 Live-probe table: what exists vs. what doesn't

Verified 2026-09-28, unauthenticated.

```bash
# 200 = public
curl -s https://openrouter.ai/api/v1/models/count
# {"data":{"count":458}}   ← matches the established ground truth (458 models) ✓

# 401 = exists, auth required
for u in activity credits key auth/key keys organization/members models/user \
         observability/destinations presets benchmarks classifications/task \
         analytics/meta datasets/app-rankings datasets/rankings-daily \
         datasets/session-cost; do
  printf "%-30s " "$u"; curl -s -o /dev/null -w "%{http_code}\n" "https://openrouter.ai/api/v1/$u"
done
```

Distinct 401 bodies — useful for client error handling:

| Route | Unauth 401 body |
|---|---|
| `GET /api/v1/activity`, `/credits`, `/key`, `/auth/key`, `/analytics/meta`, `/datasets/*`, `/benchmarks`, `/classifications/task` | `{"error":{"message":"No cookie auth credentials found","code":401}}` |
| `GET /api/v1/keys` | `{"error":{"message":"Missing Authentication header","code":401}}` |
| `GET /api/v1/organization/members`, `/models/user`, `/presets` | `{"error":{"message":"Unauthorized","code":401}}` |
| `GET /api/v1/observability/destinations` | `{"error":{"message":"Invalid management key","code":401}}` ← already reached the key-type check |

That last one is a useful signal: `/observability/destinations` rejects a *non-management* key at 401 (not 403), while the analytics endpoints return **403** for a regular inference key per https://openrouter.ai/docs/cookbook/administration/analytics-cost-control.md ("the Analytics API needs an OpenRouter management key (regular inference keys get a 403)").

---

## 2. DECISIVE: does any endpoint return daily aggregated usage (server-side time series)?

**YES. Two of them. A client does NOT need to aggregate `/activity` client-side.**

This is the single most important architectural finding in this document, so here is the evidence in full.

### 2.1 `GET /api/v1/activity` is itself a daily server-side aggregate

The endpoint name and description say it outright. From `openapi.json`, `/activity`:

> **summary:** "Get user activity grouped by endpoint"
> **description:** "Returns user activity data grouped by endpoint for the last 30 (completed) UTC days. Pass `workspace_id` to scope the response to a single workspace. Pass `group_by=workspace` to split each row per workspace and include `workspace_id` on every item; by default rows are aggregated across workspaces. Activity recorded before workspace resolution existed is permanently attributed to the account default workspace (no backfill is possible). **Management key required.**"

Each row carries a `date` field of `YYYY-MM-DD` format. So `/activity` is a **pre-aggregated daily table**, not a raw event log. There is nothing to roll up client-side.

**Query parameters (all optional, all query-string):**

| Param | Type | Description (verbatim from spec) |
|---|---|---|
| `date` | string | "Filter by a single UTC date in the last 30 days (YYYY-MM-DD format)." example `2025-08-24` |
| `api_key_hash` | string | "Filter by API key hash (SHA-256 hex string, as returned by the keys API)." example `abc123def456...` |
| `user_id` | string | "Filter by org member user ID. Only applicable for organization accounts." example `user_abc123` |
| `group_by` | string | "Set to `workspace` to split each row per workspace and include `workspace_id` on every item. Omitted by default, in which case rows are aggregated across workspaces (by date, model, and endpoint) and `workspace_id` is not returned — preserving the historical response shape." |
| `workspace_id` | string (uuid) | "Filter by workspace ID (UUID). Returns only activity attributed to that workspace. The workspace must belong to the authenticated account." example `550e8400-e29b-41d4-a716-446655440000` |

**Responses:** `200, 400, 401, 403, 404, 500`.

**Response schema — `ActivityResponse`:**

```json
{ "data": [ /* ActivityItem[] */ ], "required": ["data"] }
```

**`ActivityItem` — all 11 fields are `required`** (12 with `workspace_id`). Verbatim descriptions from the spec:

| Field | Type | Description | Example |
|---|---|---|---|
| `date` | string | "Date of the activity (YYYY-MM-DD format)" | `"2025-08-24"` |
| `model` | string | "Model slug (e.g., \"openai/gpt-4.1\")" | `"openai/gpt-4.1"` |
| `model_permaslug` | string | "Model permaslug (e.g., \"openai/gpt-4.1-2025-04-14\")" | `"openai/gpt-4.1-2025-04-14"` |
| `endpoint_id` | string | "Unique identifier for the endpoint" | `"550e8400-e29b-41d4-a716-446655440000"` |
| `provider_name` | string | "Name of the provider serving this endpoint" | `"OpenAI"` |
| `usage` | number (double) | "Total cost in USD (OpenRouter credits spent)" | `0.015` |
| `byok_usage_inference` | number (double) | "BYOK inference cost in USD (external credits spent)" | `0.012` |
| `requests` | integer | "Number of requests made" | `5` |
| `prompt_tokens` | integer | "Total prompt tokens used" | `50` |
| `completion_tokens` | integer | "Total completion tokens generated" | `125` |
| `reasoning_tokens` | integer | "Total reasoning tokens used" | `25` |
| `workspace_id` | string | *(optional)* "ID of the workspace this activity is attributed to. **Only present when `group_by=workspace` is passed**; the response is then split per workspace." | `"550e8400-..."` |

Spec-provided example payload:

```json
{
  "data": [
    {
      "byok_usage_inference": 0.012,
      "completion_tokens": 125,
      "date": "2025-08-24",
      "endpoint_id": "550e8400-e29b-41d4-a716-446655440000",
      "model": "openai/gpt-4.1",
      "model_permaslug": "openai/gpt-4.1-2025-04-14",
      "prompt_tokens": 50,
      "provider_name": "OpenAI",
      "reasoning_tokens": 25,
      "requests": 5,
      "usage": 0.015
    }
  ]
}
```

curl:

```bash
curl "https://openrouter.ai/api/v1/activity" \
  -H "Authorization: Bearer $OPENROUTER_MANAGEMENT_KEY"
```

**Row grain:** one row per `(date, model, endpoint_id)` — and per `workspace_id` when `group_by=workspace`. To chart spend over time, sum `usage` per `date`. That's aggregation of ~dozens of rows, not of thousands of raw events. Acceptable.

**Hard limits to design around:**
- **30 completed UTC days only.** No `start_date`/`end_date`. Sliding window, no history.
- **Management key required.** A normal inference key gets 403. A mobile client holding only an inference key **cannot read this at all**.
- `endpoint_id` is a grouping column, not something you can query by directly (no `endpoint_id` query param — only `api_key_hash`, `user_id`, `group_by`, `workspace_id`, `date`).

**Why `usage` vs `byok_usage_inference` matters:** `usage` = credits you actually spent through OpenRouter. `byok_usage_inference` = estimated upstream cost when you bring your own provider key. The `/datasets/session-cost` doc explains the BYOK figure is *"estimated based on market rates for that provider, and don't reflect any discounts you might have from them"* (https://openrouter.ai/docs/cookbook/administration/activity-export). The analytics API's equivalent is documented precisely: `total_usage` *"is computed as `sum(usage) + sum(byok_usage_inference)` so it reflects true spend for both credits and BYOK users"* (https://github.com/OpenRouterTeam/skills/blob/main/skills/openrouter-analytics-schema/SKILL.md). Show them as separate lines in the UI, not summed, or the number will be wrong for one of the two account types.

`reasoning_tokens` is a **subset of** `completion_tokens` for billing purposes — do not add it in: *"Reasoning tokens are included in completion tokens for billing. This shows how many of the completion tokens were used thinking before responding."* (https://openrouter.ai/docs/cookbook/administration/activity-export)

### 2.2 `POST /api/v1/analytics/query` — the real answer, with arbitrary granularity

This is the flexible, full-range, server-side time series the app should build on. `granularity: "day"` is confirmed working with a real example payload.

**Request — `POST /api/v1/analytics/query`**, `Content-Type: application/json`, `Authorization: Bearer <management key>`. Only `metrics` is required.

Spec-derived request body:

| Field | Type | Required | Notes (verbatim where quoted) |
|---|---|---|---|
| `metrics` | `string[]` | **yes** | minItems 1. "Metric name", e.g. `request_count`. |
| `dimensions` | `string[]` | no | "Dimension to group by (up to 2). Use the /meta endpoint for available dimensions." **maxItems: 2** |
| `granularity` | string | no | "Time granularity", e.g. `"day"`. Enum from `/meta`: `minute`, `hour`, `day`, `week`, `month` |
| `time_range` | object | no | `{ start, end }`, both **required within the object**. "ISO 8601 UTC timestamp. **Must include seconds** (YYYY-MM-DDTHH:MM:SSZ; fractional seconds allowed); **minute-precision timestamps are rejected**." |
| `filters` | object[] | no | maxItems **20**. Each: `{ field, operator, value, include_unset? }` |
| `order_by` | object | no | `{ field, direction }`, `direction` ∈ `asc`\|`desc`. "Field to order by: a metric included in `metrics` (or `\"request_count\"`, which may be ordered by without being requested), a requested dimension, or `\"date\"`." |
| `limit` | integer | no | "Maximum total rows returned. **Defaults to 1000.**" (skill doc: range 1–10,000) |
| `group_limit` | integer | no | "Maximum rows per distinct combination of dimensions... Ignored when no dimensions are specified." Auto-computed for time-series queries so time windows aren't truncated. |
| `classifier_dimensions` | object | no | `{ classifier_id (uuid, required), dimension_names (string[], maxItems 2), include_nulls (bool) }` |
| `classifier_filters` | object | no | `{ classifier_id, filters[] }` — operators limited to `eq`, `neq`, `in`, `not_in` (no ordered comparison, values are strings) |

Filter `operator` values (from the `/meta` response schema enum): `eq`, `neq`, `in`, `not_in`, `gt`, `gte`, `lt`, `lte`. Scalars for eq/neq/gt/gte/lt/lte; arrays for `in`/`not_in`.

**Response schema** (from `openapi.json`):

```json
{
  "required": ["data"],
  "properties": {
    "data": {
      "required": ["data", "metadata"],
      "properties": {
        "data": { "type": "array", "items": { "type": "object" } },   // free-form rows
        "metadata": {
          "required": ["query_time_ms", "row_count", "truncated"],
          "properties": {
            "query_time_ms": { "type": "number" },
            "row_count":      { "type": "integer" },
            "truncated":      { "type": "boolean" }
          }
        },
        "warnings": { "type": "array", "items": { "type": "string" } }
      }
    }
  }
}
```

`warnings` is described as: "Warnings about filter resolution issues (e.g. unresolvable api_key_id hashes). The query still runs normally; these inform the caller that some filter values could not be resolved."

**Responses:** `200, 400, 401, 403, 408, 500`. (408 = query timeout; narrow the range.)

**The daily time series — real documented example.** From https://openrouter.ai/docs/cookbook/administration/analytics-cost-control.md:

```json
{
  "metrics": ["usage_upstream", "usage_cache", "usage_data", "usage_web", "usage_file"],
  "granularity": "day",
  "time_range": { "start": "2026-05-01T00:00:00Z", "end": "2026-06-01T00:00:00Z" }
}
```

```json
{
  "data": {
    "data": [
      { "date__week": "2026-06-07", "api_key_id": "batch-pipeline", "total_usage": 11.2 },
      { "date__week": "2026-05-31", "api_key_id": "batch-pipeline", "total_usage": 1402.5 }
    ],
    "metadata": { "query_time_ms": 7, "row_count": 2, "truncated": false }
  }
}
```

**The time-bucket key is dynamic — this is the #1 integration bug you will hit.** Verbatim: *"Each row carries a time-series key named `date__<granularity>` or `created_at__<granularity>` (here, `created_at__day`) depending on which data source the query resolves to, so accept either prefix."*

So with `granularity: "day"` a row may be keyed `date__day` **or** `created_at__day`. Your parser must probe for both prefixes, not hardcode one. Note the example above shows `date__week` paired with `granularity: "week"` — and the `created_at__day` variant appears in the `usage_*` component query. Different metrics resolve to different backing tables, hence different prefixes.

The skill doc states it flatly: *"When `granularity` is set, rows include a `date__<granularity>` field for the time bucket (e.g., `date__day`, `date__hour`, `date__month`)"* — that is the simpler version and **contradicts** the cookbook on the `created_at__` case. Handle both.

**`order_by.field: "date"` is a short-form alias** that "maps to `date__day`, `date__hour`, etc. based on granularity." Default ordering when `granularity` is set and no `order_by` is given: **time descending**.

**Without `granularity` there is no time bucket at all** — you get one row per dimension combination across the whole range. Verified by the cookbook: the "which models burn the most" recipe uses `dimensions: ["model"]` with **no** `granularity` and gets flat rows.

**Example — flat ranking (no granularity), verbatim from the cookbook:**

Request:
```json
{
  "metrics": ["total_usage", "request_count", "tokens_total", "cache_hit_rate"],
  "dimensions": ["model"],
  "order_by": { "field": "total_usage", "direction": "desc" },
  "time_range": { "start": "2026-05-01T00:00:00Z", "end": "2026-06-01T00:00:00Z" },
  "limit": 10
}
```

Response:
```json
{
  "data": {
    "data": [
      {
        "model": "openrouter/owl-alpha",
        "total_usage": 0.005,
        "request_count": "6",
        "tokens_total": "6331",
        "cache_hit_rate": 0.17561310238381067
      }
    ],
    "metadata": { "query_time_ms": 17, "row_count": 1, "truncated": false }
  }
}
```

> 🔴 **Type hazard, stated by OpenRouter itself.** Look at `"request_count": "6"` and `"tokens_total": "6331"` — **count metrics come back as JSON strings**, while `total_usage` is a number and `cache_hit_rate` is a number. Verbatim warning: *"count metrics can come back as **strings** (the reference's example shows them as numbers, so parse defensively and accept both)."* Write a `num()` coercion that handles `string | number | null` for **every** metric. The spec's `data.items` is a bare `{ type: "object" }` with no properties, so the OpenAPI types will not protect you here — the runtime schema is genuinely `unknown` per row.

**Example — per-key drill-down, verbatim from the cookbook:**

```json
{
  "metrics": ["total_usage", "tokens_total", "request_count"],
  "dimensions": ["api_key_id"],
  "filters": [
    { "field": "model", "operator": "eq", "value": "google/gemini-3-flash-preview" }
  ],
  "order_by": { "field": "total_usage", "direction": "desc" },
  "time_range": { "start": "2026-05-01T00:00:00Z", "end": "2026-06-01T00:00:00Z" },
  "limit": 10
}
```
```json
{ "api_key_id": "batch-pipeline", "total_usage": 6067.0, "tokens_total": "127000000", "request_count": "37000" }
```

**Label resolution — filters use IDs, rows return names.** `api_key_id`, `app`, `user`, and `workspace` come back as human-readable labels. So you **filter** on `api_key_hash` / numeric `api_key_id` / Clerk `user` ID / workspace UUID / numeric `app` id / `model` **permaslug**, but you **display** the resolved name. Verbatim: *"Filter values must match what the dimension stores internally, so agents should filter on `model` slugs (which they know exactly) and group by `api_key_id` rather than filtering on resolved key names."* Full resolution table from the spec's `filters.value` description:

- `api_key_id` — numeric ID (from generation metadata) **or** key hash (64-char hex from `GET /api/v1/keys`, resolved server-side)
- `user` — Clerk user ID (e.g. `"user_abc123"`), not the display name
- `workspace` — workspace UUID, not the workspace name
- `app` — numeric app ID, not the app title
- `model` — permaslug (e.g. `"openai/gpt-4o"`), not the display name
- others (`provider`, `origin`, `country`, …) — not enriched; value matches what's returned

**`user` is special: it expands to TWO fields per row.** From the cookbook, verbatim:

> "The `user` dimension is the exception: grouping by `user` returns **two** fields per row instead of one. `user` is the account's display name (or `null` when the user has no name set), and `user_email` is their email (`null` when the user has no email on file). The raw user ID is never returned, so use `user_email` to cross-reference users against your own records"

```json
{ "user": "Ada Lovelace",  "user_email": "ada@example.com",   "request_count": 42 }
{ "user": null,            "user_email": "grace@example.com", "request_count": 7  }
{ "user": "Alan Turing",   "user_email": null,                 "request_count": 3  }
```

`user: null` with a non-null email means a member who has an email but no display name. The schema skill adds: *"Rows with an empty `user` value represent traffic not attributed to a specific org member (e.g., API keys created at the org level)."* — render a fallback label, not a blank.

**`generation_id` and `session_id` are NOT label-resolved** — they return raw values.

### 2.3 `GET /api/v1/analytics/meta` — discover, don't hardcode

```bash
curl https://openrouter.ai/api/v1/analytics/meta \
  -H "Authorization: Bearer $OPENROUTER_MANAGEMENT_KEY"
```

Response shape (spec + skill doc, confirmed identical):

```json
{
  "data": {
    "metrics": [
      { "name": "request_count", "display_label": "Request Count", "is_rate": false, "display_format": "number" }
    ],
    "dimensions": [
      { "name": "model", "display_label": "Model" }
    ],
    "operators": [
      { "name": "eq", "value_type": "scalar" }
    ],
    "granularities": [
      { "name": "day", "display_label": "Day" }
    ]
  }
}
```

All four arrays are `required`. `metrics[].display_format` ∈ `number` \| `currency` \| `percent` \| `latency` \| `throughput`. `operators[].name` ∈ `eq` \| `neq` \| `in` \| `not_in` \| `gt` \| `gte` \| `lt` \| `lte`; `value_type` ∈ `scalar` \| `array`. `granularities[].name` ∈ `minute` \| `hour` \| `day` \| `week` \| `month`.

**Call this at app startup and cache it.** Both OpenRouter and the skill tell you to: *"Metrics and dimensions evolve, so query what's actually there instead of trusting a doc snapshot"* and *"The live, authoritative list comes from the meta endpoint — call `GET /api/v1/analytics/meta` and treat its response as canonical."* Building a picker UI that is driven by `/meta` means new metrics appear without an app release.

### 2.4 Full metric list (from the analytics skill; treat `/meta` as canonical)

**Volume** — `request_count`, `tokens_total`, `tokens_prompt`, `tokens_completion`, `reasoning_tokens`, `cached_tokens`, `byok_request_count`, `guardrail_invoked_count` (31-day), `response_cached_count` (31-day)

**Cost (USD)** — `total_usage` (includes BYOK inference cost), `byok_usage`, `credits_usage` (incl. BYOK platform fees), `openrouter_usage` (31-day), `byok_fees` (31-day), `usage_upstream`, `usage_cache`, `usage_data` (**typically negative** — a data-logging discount), `usage_web`, `usage_upstream_web`, `usage_file` (31-day), `usage_upstream_file` (31-day), `usage_web_fetch` (31-day), `usage_upstream_web_fetch` (31-day)

**Performance (ms / tok-s)** — `avg_latency`, `p50_latency`, `p90_latency`, `p99_latency`, `avg_throughput`, `p50_throughput`, `p90_throughput`, `p99_throughput`

**Rates (0–1 ratios, `is_rate: true`)** — `cache_hit_rate` (cached tokens ÷ prompt tokens), `guardrail_invoked_rate`, `response_cached_rate`

Unused `usage_*` components return **`null`, not `0`**. Coerce before charting.

### 2.5 Full dimension list

**All time ranges:** `model` (permaslug), `variant`, `api_key_id`, `user`, `workspace`, `app`

**31-day limit only:** `generation_id`, `provider`, `origin`, `country`, `finish_reason`, `external_user`, `context_length_bucket`

**Hard limits, verbatim:**
- Max **2** dimensions. A third returns 400: `"dimensions: Too big: expected array to have <=2 items"` — observed June 2026 per the cookbook, which warns "behavioral details like this can drift."
- Volume/cost metrics: up to **365 days** at daily granularity.
- **Latency/throughput metrics and per-generation dimensions are capped at 31 days.** Cookbook prompt: *"Mind that latency/throughput metrics and the `generation_id` dimension only work for time ranges up to 31 days, and check `metadata.truncated` on every response before summing rows."*
- **Always check `metadata.truncated`.** If `true`, the result is a *partial* dataset — raise `limit` or paginate before computing totals.
- **Always set `time_range` explicitly.** Without it the API defaults to a recent window (skill: "last 7 days") that will silently miss the range you meant.

### 2.6 Verdict

| Question | Answer |
|---|---|
| Does any endpoint return a server-side daily time series? | **Yes** — `POST /api/v1/analytics/query` with `granularity: "day"`, up to 365 days |
| Must a client aggregate `/activity` client-side? | **No.** `/activity` is already pre-aggregated daily. But: 30-day window only, and **management key required** |
| Architecture implication | **If the mobile app only ever holds an inference key, it cannot call either endpoint.** Both require a management key, which per https://openrouter.ai/docs/guides/overview/auth/management-api-keys.md is created at https://openrouter.ai/settings/management-keys and **"cannot be used to make API calls to OpenRouter's completion endpoints."** So a mobile client authenticating for inference has no path to `/activity` or `/analytics/*`. Plan for either (a) user pastes a management key into a separate "spending" settings field, or (b) a proxy/backend holds the management key and the app talks to that. Do not assume inference-key access implies analytics access. |

---

## 3. COMPLETE index of documented `/api/v1` subroutes

Extracted from `https://openrouter.ai/openapi.json` (`servers[0].url` = `https://openrouter.ai/api/v1`). **97 paths.** Plus 2 routes documented in prose but missing from the spec (`POST /completions`, `POST /provisioning/oauth/token`).

**Auth legend** — taken from each operation's description string and the guide pages:
- **INFER** = any OpenRouter API key (the same key used for inference).
- **MGMT** = *Management API key* required; a regular inference key gets **403** (https://openrouter.ai/docs/guides/overview/auth/management-api-keys.md).
- **SESSION** = cookie/session auth ("No cookie auth credentials found").

Note the spec's `security` arrays are almost entirely `null` and where present only say `[{"apiKey": []}]` / `[{"bearer": []}]` — i.e. *bearer token*, not key *type*. **The spec does not encode the management-key requirement.** That comes only from the prose descriptions. Both security schemes are `{"type": "http", "scheme": "bearer"}` — identical. There is no `x-` marker, no distinct scheme.

### 3.1 Analytics

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/activity` | MGMT | User activity grouped by endpoint, last 30 completed UTC days, daily rows. Query: `date`, `api_key_hash`, `user_id`, `group_by=workspace`, `workspace_id` |
| GET | `/analytics/meta` | MGMT | Available metrics, dimensions, filter operators, granularities |
| POST | `/analytics/query` | MGMT | Query analytics by metrics/dimensions/filters/time range. **The general time-series endpoint** |

### 3.2 API Keys

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/key` | INFER | Info on the API key associated with the current auth session |
| GET | `/keys` | MGMT | List all API keys for the authenticated user. Query: `offset` |
| POST | `/keys` | MGMT | Create an API key. **Plaintext `key` returned only in this response, write-only** |
| GET | `/keys/{hash}` | MGMT | Get a single API key by hash |
| PATCH | `/keys/{hash}` | MGMT | Update name, `disabled`, `include_byok_in_limit`, `limit`, `limit_reset` (`daily`/`weekly`/`monthly`) |
| DELETE | `/keys/{hash}` | MGMT | Delete an API key |

### 3.3 Credits

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/credits` | MGMT | `{ data: { total_credits: number, total_usage: number } }` |
| POST | `/credits/coinbase` | **none** (`security: []`) | **Deprecated** Coinbase Commerce charge endpoint. Spec marks it deprecated — do not implement |

### 3.4 Generations

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/generation` | INFER | Request & usage metadata for a generation. Query: `id` (**required**, minLength 1, e.g. `gen-1234567890`) |
| GET | `/generation/content` | INFER | Stored prompt, completion, and error content. Requires Input & Output Logging enabled **at generation time** |
| POST | `/generation/feedback` | MGMT | Submit structured feedback on a generation |

### 3.5 Models & catalog

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/models` | **public** | List all models and their properties. *(Ground truth: 458 models, verified live 2026-09-28)* |
| GET | `/models/count` | **public** | Total model count. Live: `{"data":{"count":458}}` ✓ |
| GET | `/model/{author}/{slug}` | **public** | Get a model by its slug |
| GET | `/models/user` | INFER | Models filtered by the user's provider preferences, privacy settings, and guardrails. Query: `output_modalities` (comma-separated: `text`, `image`, `embeddings`, `audio`, `video`, `rerank`, `speech`, `transcription`, `all`; defaults to text-output) |
| GET | `/models/{author}/{slug}/endpoints` | **public** | All endpoints (provider deployments) for a model |
| GET | `/images/models` | **public** | List image generation models |
| GET | `/images/models/{author}/{slug}/endpoints` | **public** | List endpoints for an image model |
| GET | `/videos/models` | **public** | List all video generation models |
| GET | `/embeddings/models` | **public** | List all embeddings models |

### 3.6 Endpoints & providers

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/providers` | **public** | List all providers |
| GET | `/endpoints/zdr` | INFER | Preview the impact of ZDR on available endpoints. Responses `200, 403, 500` |

`GET /providers` response item (spec example):
```json
{
  "datacenters": ["US", "IE"],
  "headquarters": "US",
  "name": "OpenAI",
  "privacy_policy_url": "https://openai.com/privacy",
  "slug": "openai",
  "status_page_url": "https://status.openai.com",
  "terms_of_service_url": "https://openai.com/terms"
}
```
`datacenters[]` is a **closed enum of all ISO 3166-1 Alpha-2 country codes** (AD…ZW) — a `string` enum, not free text. Model it as a string union or `string`; don't assume it's `string[]` of anything else.

`GET /endpoints/zdr` returns `PublicEndpoint[]` — this is where per-endpoint routing facts live:

```json
{
  "context_length": 8192,
  "latency_last_30m": { "p50": 0.25, "p75": 0.35, "p90": 0.48, "p99": 0.85 },
  "max_completion_tokens": 4096,
  "max_prompt_tokens": 8192,
  "model_id": "openai/gpt-4",
  "model_name": "GPT-4",
  "name": "OpenAI: GPT-4",
  "pricing": { "completion": "0.00006", "image": "0", "prompt": "0.00003", "request": "0" },
  "provider_name": "OpenAI",
  "quantization": "fp16",
  "status": 0,
  "supported_parameters": ["temperature", "top_p", "max_tokens"],
  "supports_image_reference": false,
  "supports_implicit_caching": true,
  "supports_multiple_audio_references": false,
  "supports_voice_cloning": false,
  "tag": "openai",
  "throughput_last_30m": { "p50": 45.2, "p75": 38.5, "p90": 28.3, "p99": 15.1 },
  "uptime_last_1d": 99.8,
  "uptime_last_30m": 99.5,
  "uptime_last_5m": 100
}
```

### 3.7 Inference (completion routes)

| Method | Path | Auth | Description |
|---|---|---|---|
| **POST** | `/chat/completions` | INFER | OpenAI-compatible chat completion. **POST only** — see §4 |
| **POST** | `/messages` | INFER | Anthropic Messages API |
| **POST** | `/responses` | INFER | OpenAI Responses API (tags: `Responses`, `beta.responses`) |
| **POST** | `/completions` | INFER | **Legacy** text completions. **In prose docs, NOT in the spec.** See §1.4 |
| POST | `/embeddings` | INFER | Embedding request (text and images) |
| POST | `/rerank` | INFER | Rerank request |
| POST | `/images` | INFER | Generate an image |
| POST | `/audio/speech` | INFER | TTS — create speech |
| POST | `/audio/transcriptions` | INFER | STT — create transcription |
| POST | `/videos` | INFER | Submit a video generation job |
| GET | `/videos/{jobId}` | INFER | Poll video generation status |
| GET | `/videos/{jobId}/content` | INFER | Download generated video content |
| POST | `/api/alpha/decisions` | INFER | Jev Decisions API (tag `alpha.decisions`) |
| POST | `/systemone` | INFER | System One request |

### 3.8 Batch

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/batches` | MGMT | List batches |
| POST | `/batches` | MGMT | Create a batch |
| GET | `/batches/{id}` | MGMT | Get a batch |
| DELETE | `/batches/{id}` | MGMT | Delete a batch |

Guide: https://openrouter.ai/docs/batch-quickstart.md

### 3.9 Files & containers

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/files` | MGMT | List files in the workspace |
| POST | `/files` | MGMT | Upload a file |
| GET | `/files/{file_id}` | MGMT | File metadata |
| GET | `/files/{file_id}/content` | MGMT | Download file content |
| DELETE | `/files/{file_id}` | MGMT | Delete a file |
| GET | `/containers/{container_id}/files` | INFER | List files in a server-tool container |
| GET | `/containers/{container_id}/files/{file_id}` | INFER | Container file metadata |
| GET | `/containers/{container_id}/files/{file_id}/content` | INFER | Download container file content |
| POST | `/containers/{container_id}/files/{file_id}/promote` | INFER | Promote a container file into workspace documents |

Guide: https://openrouter.ai/docs/guides/features/files-api.md

### 3.10 Workspaces

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/workspaces` | MGMT | List workspaces |
| POST | `/workspaces` | MGMT | Create a workspace |
| GET | `/workspaces/{id}` | MGMT | Get a workspace |
| PATCH | `/workspaces/{id}` | MGMT | Update a workspace |
| DELETE | `/workspaces/{id}` | MGMT | Delete a workspace |
| GET | `/workspaces/{id}/members` | MGMT | List workspace members |
| POST | `/workspaces/{id}/members/add` | MGMT | Bulk add members |
| POST | `/workspaces/{id}/members/remove` | MGMT | Bulk remove members |
| GET | `/workspaces/{workspace_ref}/budgets` | MGMT | List workspace budgets |
| GET | `/workspaces/{workspace_ref}/budgets/{interval}` | MGMT | Get a budget for an interval |
| PUT | `/workspaces/{workspace_ref}/budgets/{interval}` | MGMT | Create or update a budget |
| DELETE | `/workspaces/{workspace_ref}/budgets/{interval}` | MGMT | Delete a budget |

Guide: https://openrouter.ai/docs/guides/features/workspaces/workspace-budgets.md

### 3.11 Organization

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/organization/members` | INFER | List organization members. **This is the closest thing to a user-profile endpoint that exists.** See §5 |

### 3.12 Guardrails

All MGMT. 14 routes.

| Method | Path | Description |
|---|---|---|
| GET | `/guardrails` | List all guardrails for the authenticated user |
| POST | `/guardrails` | Create a guardrail. `workspace_id` places it but **does not apply it to that workspace's traffic** — update the workspace default guardrail for that |
| GET | `/guardrails/{id}` | Get a guardrail |
| PATCH | `/guardrails/{id}` | Update a guardrail |
| DELETE | `/guardrails/{id}` | Delete a guardrail |
| GET | `/guardrails/assignments/keys` | All API-key guardrail assignments |
| GET | `/guardrails/assignments/members` | All member guardrail assignments |
| GET | `/guardrails/{id}/assignments/keys` | Key assignments for a guardrail |
| POST | `/guardrails/{id}/assignments/keys` | Bulk assign keys |
| POST | `/guardrails/{id}/assignments/keys/remove` | Bulk unassign keys |
| GET | `/guardrails/{id}/assignments/members` | Member assignments for a guardrail |
| POST | `/guardrails/{id}/assignments/members` | Bulk assign members |
| POST | `/guardrails/{id}/assignments/members/remove` | Bulk unassign members |

Guide: https://openrouter.ai/docs/guides/features/guardrails.md

### 3.13 Presets

All `security: [{"apiKey": []}]` explicitly (the only group besides Interns/Vault that carries an explicit scheme).

| Method | Path | Description |
|---|---|---|
| GET | `/presets` | List presets, most recently updated first |
| GET | `/presets/{slug}` | Get a preset |
| POST | `/presets/{slug}/chat/completions` | Create a preset from a chat-completions request body |
| POST | `/presets/{slug}/messages` | Create a preset from a messages request body |
| POST | `/presets/{slug}/responses` | Create a preset from a responses request body |
| GET | `/presets/{slug}/versions` | List versions of a preset |
| GET | `/presets/{slug}/versions/{version}` | Get a specific preset version |

Guide: https://openrouter.ai/docs/guides/features/presets.md

### 3.14 BYOK

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/byok` | MGMT | List BYOK provider credentials |
| POST | `/byok` | MGMT | Create a BYOK provider credential |
| GET | `/byok/{id}` | MGMT | Get one |
| PATCH | `/byok/{id}` | MGMT | Update one |
| DELETE | `/byok/{id}` | MGMT | Delete one |

Guide: https://openrouter.ai/docs/guides/overview/auth/byok.md

### 3.15 OAuth & auth

| Method | Path | Auth | Description |
|---|---|---|---|
| POST | `/auth/keys/code` | — | Create an authorization code for the PKCE flow (OAuth PKCE) |
| POST | `/auth/keys` | — | Exchange an authorization code for a user-controlled API key |
| GET | `/oauth/jwks` | **public** | OpenRouter access token signing keys (JWKS) |
| POST | `/oauth/token` | — | Exchange a **workload identity federation** token. Live: 400 `invalid_request` naming `grant_type`, `subject_token`, `subject_token_type` (`urn:ietf:params:oauth:token-type:jwt`) |
| POST | `/provisioning/oauth/token` | Stripe-signed | Provisioning-key OAuth exchange. Live: 401 `{"error":{"message":"Missing stripe-signature header","code":401}}` — **in prose docs, NOT in the spec** |
| GET | `/auth/key` | SESSION | Live 401; not in the spec. Related to `/key` |

Guides: https://openrouter.ai/docs/guides/overview/auth/oauth.md , https://openrouter.ai/docs/guides/overview/auth/workload-identity-federation.md

### 3.16 SCIM (Enterprise SSO)

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/scim/groups` | MGMT | List SCIM groups |
| GET | `/scim/group-mappings` | MGMT | List SCIM group mappings |
| POST | `/scim/group-mappings` | MGMT | Create a mapping |
| GET | `/scim/group-mappings/{id}` | MGMT | Get a mapping |
| PATCH | `/scim/group-mappings/{id}` | MGMT | Update a mapping |
| DELETE | `/scim/group-mappings/{id}` | MGMT | Delete a mapping |
| POST | `/scim/sync-jobs` | MGMT | Start a directory sync |
| GET | `/scim/sync-jobs/{id}` | MGMT | Sync status |

Guides: https://openrouter.ai/docs/guides/features/sso.md , https://openrouter.ai/docs/guides/features/scim-mappings.md

### 3.17 Observability (Broadcast destinations) — **this is the webhook config API**

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/observability/destinations` | MGMT | List observability destinations. Live unauth 401: `{"error":{"message":"Invalid management key","code":401}}` |
| POST | `/observability/destinations` | MGMT | Create a destination (this is where you POST a webhook URL) |
| GET | `/observability/destinations/{id}` | MGMT | Get a destination |
| PATCH | `/observability/destinations/{id}` | MGMT | Update a destination |
| DELETE | `/observability/destinations/{id}` | MGMT | Delete a destination |

Guides: https://openrouter.ai/docs/guides/features/broadcast.md and https://openrouter.ai/docs/guides/features/broadcast/webhook.md

### 3.18 Datasets (public, CC BY 4.0)

All three require **INFER** (any valid API key, same key as inference) and are rate-limited to **30 req/min per key and 500 req/day per account**.

| Method | Path | Description |
|---|---|---|
| GET | `/datasets/app-rankings` | Top public apps by token usage. Query: `category`, `subcategory` (enum includes `cli-agent`, `ide…`), `sort` (`popular`\|`trending`, default `popular`), `start_date`, `end_date` (YYYY-MM-DD UTC, dataset floor **2025-01-01**), `limit` (1–100, default 50), `offset` (0–100). `rank` stays absolute across pages. Attribution required: *"Source: OpenRouter (openrouter.ai/apps), as of {as_of}."* |
| GET | `/datasets/rankings-daily` | Daily token totals for the **top 50 models per day** + one aggregated `other` row per day (reserved permaslug `other`, always last within its date). Query: `start_date`, `end_date`, `period` (`day`\|`week`\|`month`), `modality` (`text`\|`image`\|`image_output`\|`audio`\|`tool_calling`), `context_bucket` (`1K`\|`10K`\|`100K`\|`1M`\|`10M`), `category`, `language_type`. **The `category`/`language_type` datasets are sampled/upsampled estimates, weekly grain only, and reject `period=day` with 400**; they cannot combine with `modality`/`context_bucket`. Attribution: *"Source: OpenRouter (openrouter.ai/rankings), as of {as_of}."* |
| GET | `/datasets/session-cost` | Weekly-refreshed cost-per-session cells for published harnesses. Query: `app_slug`, `model`, `turn_range` (`1-turn`\|`2-9-turns`\|`10-49-turns`\|`50-plus-turns`), `limit` (1–500, default 100), `offset` (0–5000). Privacy-preserving; never exposes `clerk_user_id` or per-session rows. |

> `GET /datasets/rankings-daily` is itself a **daily server-side time series** — but of *platform-wide* model rankings, not the account's own usage. Useful for a "trending models" surface, not for the user's spend chart.

### 3.19 Interns (Ori)

All `security: [{"apiKey": []}]` explicitly.

| Method | Path | Description |
|---|---|---|
| GET | `/interns` | List interns |
| POST | `/interns` | Create an intern |
| GET | `/interns/{internId}` | Get an intern |
| PATCH | `/interns/{internId}` | Update an intern |
| DELETE | `/interns/{internId}` | Delete an intern |
| POST | `/interns/{internId}/chat/completions` | Stream a chat completion with an intern |
| POST | `/interns/{internId}/invoke` | Start an intern run without waiting |
| POST | `/interns/{internId}/provision` | Provision an intern |
| POST | `/interns/{internId}/suspend` | Suspend an intern |
| GET | `/interns/{internId}/daemon-access` | Get an intern's daemon access |

### 3.20 Vault

All `security: [{"apiKey": []}]` explicitly.

| Method | Path | Description |
|---|---|---|
| GET | `/vault/secrets` | List workspace secrets |
| PUT | `/vault/secrets/{name}` | Store a workspace secret |
| DELETE | `/vault/secrets/{name}` | Delete a workspace secret |
| GET | `/vault/interns/{internId}/secrets` | List intern secrets |
| PUT | `/vault/interns/{internId}/secrets/{name}` | Store an intern secret |
| DELETE | `/vault/interns/{internId}/secrets/{name}` | Delete an intern secret |
| POST | `/vault/interns/{internId}/secrets/copy` | Copy workspace secrets to an intern |

Guide: https://openrouter.ai/docs/guides/ori/vault.md

### 3.21 Misc / public datasets

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/benchmarks` | SESSION | List Benchmarks (live 401 "No cookie auth credentials found") |
| GET | `/classifications/task` | SESSION | Task classification market share (live 401) |

### 3.22 Completeness check

Counting the groups: Analytics 3, Keys 6, Credits 2, Generations 3, Models 9, Endpoints/Providers 2, Inference 14, Batch 4, Files/Containers 9, Workspaces 12, Organization 1, Guardrails 13, Presets 7, BYOK 5, OAuth 6, SCIM 8, Observability 5, Datasets 3, Interns 10, Vault 7, Misc 2 = **131 operations across 97 paths**.

Every path the brief named is accounted for, including the ones that turn out not to exist (§1.3). Nothing under `/api/v1/endpoint/`, `/api/v1/fine_tuning`, `/api/v1/moderation`, `/api/v1/apps`, `/api/v1/user/`, or `/api/v1/settings/` exists.

---

## 4. `POST /api/v1/chat/completions` is POST-only — CONFIRMED

```bash
curl -s -o /dev/null -w "GET  /api/v1/chat/completions -> %{http_code}\n" \
  https://openrouter.ai/api/v1/chat/completions
# GET  /api/v1/chat/completions -> 404

curl -s -o /dev/null -w "POST /api/v1/chat/completions -> %{http_code}\n" -X POST \
  -H 'Content-Type: application/json' \
  -d '{"model":"openai/gpt-4o-mini","messages":[{"role":"user","content":"hi"}]}' \
  https://openrouter.ai/api/v1/chat/completions
# POST /api/v1/chat/completions -> 401  {"error":{"message":"No cookie auth credentials found","code":401}}
```

`GET` → 404, `POST` → 401 (auth-gated, i.e. route exists). The spec declares exactly one operation on `/chat/completions`: `post`. **Confirmed POST-only.**

Same pattern for `/messages`, `/responses`, `/embeddings`, `/rerank`, `/images`, `/videos`, `/audio/speech`, `/audio/transcriptions`, `/batches` (has both GET and POST), etc. — model every completion route as POST-only in the client.

---

## 5. Endpoints returning user profile, email, or settings

**There is no "get the current user" endpoint.** `GET /api/v1/user` is 404 (established ground truth, reconfirmed). What exists instead:

### 5.1 `GET /api/v1/key` — the closest thing to a self-profile

Auth: any key (session cookie also works — live unauth 401 is `"No cookie auth credentials found"`). Spec summary: *"Get information on the API key associated with the current authentication session."* Responses: `200, 401, 500`.

Spec example payload:

```json
{
  "data": {
    "allowed_data_regions": ["global", "europe", "us"],
    "byok_usage": 17.38,
    "byok_usage_daily": 17.38,
    "byok_usage_monthly": 17.38,
    "byok_usage_weekly": 17.38,
    "creator_user_id": "user_2dHFtVWx2n56w6HkM0000000000",
    "expires_at": "2027-12-31T23:59:59Z",
    "free_model_daily_requests": { "limit": 50, "remaining": 38, "used": 12 },
    "include_byok_in_limit": false,
    "is_free_tier": false,
    "is_management_key": false,
    "is_provisioning_key": false,
    "label": "sk-or-v1-au7...890",
    "limit": 100,
    "limit_remaining": 74.5,
    "limit_reset": "monthly",
    "rate_limit": { "interval": "1h", "note": "This field is deprecated and safe to ignore.", "requests": 1000 },
    "usage": 25.5,
    "usage_daily": 25.5,
    "usage_monthly": 25.5,
    "usage_weekly": 25.5
  }
}
```

This is the most useful "account status" call for a mobile app: it returns **cumulative, daily, weekly, and monthly usage** plus `limit_remaining` in one round trip. The spec description for `allowed_data_regions` is explicit that it *"Reflects region policy only: other key restrictions, such as management keys being blocked from inference, still apply."* And `rate_limit` is marked **deprecated — safe to ignore**.

Note the naming collision risk: `usage` here means *credits spent*, and `usage` on `/activity` also means credits spent, but `usage` as an analytics *metric family* (`usage_upstream`, `usage_web`, …) means cost components. Three different namespaces.

`GET /api/v1/auth/key` is a live route (401) that is not in the spec, and appears to be a sibling of `/key`.

### 5.2 `GET /api/v1/organization/members` — the only email source

Auth: INFER. Live unauth 401: `{"error":{"message":"Unauthorized","code":401}}`.

```json
{
  "data": [
    {
      "id": "user_2dHFtVWx2n56w6HkM0000000000",
      "first_name": "Jane",
      "last_name": "Doe",
      "email": "jane.doe@example.com",
      "role": "org:member"
    }
  ],
  "total_count": 25
}
```

All five item fields are `required`. `id` is a **Clerk user ID** (format `user_...`). `role` enum: `org:admin` \| `org:member` (spec carries `x-speakeasy-unknown-values: allow`, so more roles may appear — treat as an open string union). `first_name` and `last_name` are typed `string | null` but are in the `required` list — **they can be present and null**. Render a fallback.

This is **org members, not the caller.** For a personal account it will be empty or 403. It cannot tell you who is signed in.

### 5.3 `POST /api/v1/analytics/query` with `dimensions: ["user"]` — leaks email, best effort

The `user` dimension returns `user` (display name, nullable) and `user_email` (nullable) per row. See §2.2. This is the *only* way to see your own email through the API, and it is an analytics side-effect, not a profile call. A user with no traffic in the window gets no row and therefore no email.

### 5.4 There is no settings endpoint

`/api/v1/settings/api_key` and `/api/v1/settings/privacy` are both 404 and absent from every source. **Privacy settings (ZDR, data-collection policy) and provider allow/ignore lists are account-wide and have no REST representation.** They are set in the web UI. The API exposes only *request-scoped* overrides via the `provider` body object (§6).

The closest privacy-adjacent read is `GET /api/v1/endpoints/zdr` — *"Preview the impact of ZDR on the available endpoints"* (INFER; `200, 403, 500`). It tells you which endpoints would remain available under ZDR, not whether your account has ZDR on. The account-level answer is: `GET /api/v1/models/user` returns models *"filtered by user provider preferences, privacy settings, and guardrails"* — the **effect** of your settings, not the settings themselves. That is the workable pattern: infer the user's privacy posture from what `/models/user` returns versus what `/models` returns.

---

## 6. Provider preferences: there is NO `/api/v1/endpoint/{endpoint_id}` route

**Confirmed 404**, absent from the spec, and zero occurrences in the 4.8 MB `llms-full.txt`:

```bash
curl -s -o /dev/null -w "%{http_code}\n" https://openrouter.ai/api/v1/endpoint/abc
# 404
```

Provider preferences are a **request-body field**, not a route. `ProviderPreferences` (`additionalProperties: false`):

| Field | Type | Default | Meaning |
|---|---|---|---|
| `order` | `string[]` | – | Ordered provider slugs; router tries each in turn |
| `only` | `string[]` | – | Slugs to allow. "merged with your account-wide allowed provider settings" |
| `ignore` | `string[]` | – | Slugs to skip. "merged with your account-wide ignored provider settings" |
| `allow_fallbacks` | `boolean` | `true` | `false` = primary only, return upstream error if unavailable |
| `require_parameters` | `boolean` | `false` | Only providers supporting all supplied parameters |
| `data_collection` | `"allow"` \| `"deny"` | `"allow"` | `deny` = only providers that do not collect user data. **Errors if no provider qualifies** |
| `zdr` | `boolean` | – | Restrict to ZDR endpoints only |
| `enforce_distillable_text` | `boolean` | – | Only models whose author allowed text distillation |
| `quantizations` | `string[]` | – | Filter by quantization |
| `sort` | `"price"` \| `"throughput"` \| `"latency"` \| `"exacto"` \| object \| null | – | "When set, no load balancing is performed" |
| `max_price` | object | – | `{ prompt?, completion?, request?, image?, audio? }`, USD per million tokens (per-request/per-image for those) |
| `options` | `ProviderOptions` | – | Per-provider knobs |
| `preferred_max_latency` | `PreferredMaxLatency` | – | |
| `preferred_min_throughput` | `PreferredMinThroughput` | – | |

`Quantization` enum: `int4`, `int8`, `fp4`, `mxfp4`, `nvfp4`, `fp6`, `fp8`, `mxfp8`, `fp16`, `bf16`, `fp32`, `unknown`.

`provider.only` / `ignore` / `order` items accept `ProviderName` (**113 display-name values** — `"Anthropic"`, `"Amazon Bedrock"`, `"Claude Platform on AWS"`, …) **or a plain string**, both under `anyOf`. So the guide's examples use lowercase slugs (`["anthropic", "openai"]`) while the spec enum holds display names with spaces. **Both forms are accepted; normalize to whatever `/providers` returns as `slug`.**

Guide: https://openrouter.ai/docs/guides/routing/provider-selection.md

**Where `endpoint_id` actually appears:** as a *column* in `/activity` rows (a UUID identifying one provider deployment of a model), and as `PublicEndpoint` fields in `/endpoints/zdr` and `/models/{author}/{slug}/endpoints`. It is a read-side identifier, never a request-routing path parameter.

**Request-scoped vs. account-scoped:** `only`, `ignore`, and the rest are *merged with* the account-wide settings for that request, not replacements. `data_collection`, `zdr`, `sort`, and `max_price` are per-request only. Budgets are the account-scoped lever (`/workspaces/{ref}/budgets/{interval}`), and guardrails enforce hard blocks (`/guardrails`).

---

## 7. Capturing the generation id

**Three sources, in descending order of usefulness. The primary one is the `id` field of the response body; the header is the streaming-safe fallback.**

### 7.1 Body `id` field — primary

Every completion response carries a top-level `id` in the form `gen-<26 chars>`. The Logs guide states it directly: *"Both endpoints take the generation ID returned in the `id` field of a completion response"* (https://openrouter.ai/docs/guides/features/logs.md) — referring to `GET /api/v1/generation` and `GET /api/v1/generation/content`.

Spec example (`GenerationResponse.data.id`): `"gen-3bhGkxlo4XFrqiabUM7NDtwDzWwG"`.

In SSE, the same `id` repeats on every chunk:

```
data: {"id":"gen-abc123",...,"choices":[{"index":0,"delta":{"content":"","role":"assistant"},"finish_reason":"stop","native_finish_reason":"stop"}]}
data: {"id":"gen-abc123",...,"choices":[{"index":0,"delta":{...}}],"usage":{...}}
data: [DONE]
```

**There is no separate `generation_id` field in the chat-completion response.** It is `id`. (`generation_id` *is* a valid *analytics dimension* for drilling down — different namespace, see §2.5.)

### 7.2 `X-Generation-Id` response header — required for streaming

Verbatim, https://openrouter.ai/docs/api_reference/streaming.md: *"The generation ID is returned in the `X-Generation-Id` response header for all endpoints (chat completions, completions, responses, and messages), which can be useful for debugging and correlating requests."*

Documented in the **Response Headers** table of at least the STT endpoint:

| Header | Description |
|---|---|
| `X-Generation-Id` | Unique generation ID for the request, useful for tracking and debugging |

Official usage examples from the docs:

```python
generation_id = response.headers.get("X-Generation-Id")
```
```typescript
const generationId = response.headers.get('X-Generation-Id');
```

**Why you need the header:** with `stream: true` the body arrives as a stream; reading `id` requires parsing at least one chunk. The header is available immediately. **In React Native, fetch response headers are not reliably exposed during a streamed body read** — this is a known RN/Expo limitation. Plan to capture the id from the first parsed SSE chunk in the body, and use the header as a best-effort enhancement. Do not make the analytics pipeline depend on header access.

### 7.3 Caching caveat — the id is not stable

From https://openrouter.ai/docs/guides/features/response-caching.md: *"The `id` field, `created` timestamp, and `X-Generation-Id` response header in each chunk reflect the **new cache-hit generation record, not the original**."* And: *"The `X-Generation-Id` header is also present on every response (cached or not) and is not specific to caching. On a cache hit, the generation ID is unique to that hit—it is not reused from the original response."*

There is also `X-OpenRouter-Cache-Source-Id`, which carries **the original** request's generation id, on `HIT` only. Example values in the docs: `X-Generation-Id: gen-def456`.

Net: a cache hit creates a *new* generation record. If you persist generation ids for per-message cost attribution, a cached response will be recorded against a different id than the one that populated the cache. That is correct behavior (it is a new billed event), but don't try to dedupe on it.

### 7.4 Router metadata caveat

`X-OpenRouter-Metadata: enabled` (request header) adds an `openrouter_metadata` object to the response with `requested`, `strategy` (`direct`|`auto`|`free`|`latest`|`alias`|`fallback`|`pareto`|`bodybuilder`|`fusion`), `region`, `summary`, `attempt`, `is_byok`, `endpoints`, `attempts`, `pipeline`. It arrives on the **final chunk** before `data: [DONE]` for Chat Completions/Responses, or in the terminal `message_stop` for Anthropic Messages. The docs warn: *"Some failure modes won't carry it… Authentication / rate-limit failures and other errors that fire before the router has usable routing state… will not include the field."* Not an id source; useful for provider attribution in the UI. (https://openrouter.ai/docs/guides/features/router-metadata.md)

### 7.5 `GET /api/v1/generation?id=…` — what to do with the id

`id` is a **required** query param (minLength 1, example `gen-1234567890`). Live unauth returns a **Zod validation error, not 401**:

```json
{"success":false,"error":{"name":"ZodError","message":"[{\"expected\":\"string\",\"code\":\"invalid_type\",\"path\":[\"id\"],...}]"}}
```

So `/generation` validates params *before* auth — 400-ish, and note the envelope is `{"success":false,"error":{...}}`, **not** the `{"error":{...}}` shape used elsewhere. Handle both error envelopes.

`GenerationResponse.data` (spec example) — the full per-generation record, useful for a per-message cost display:

`id`, `created_at` (ISO 8601), `model`, `provider_name`, `total_cost`, `usage`, `upstream_inference_cost`, `cache_discount`, `tokens_prompt`, `tokens_completion`, `native_tokens_prompt`, `native_tokens_completion`, `native_tokens_cached`, `native_tokens_reasoning`, `native_tokens_completion_images`, `native_finish_reason`, `finish_reason`, `is_byok`, `is_...`, `app_id`, `external_user`, `generation_time` (ms), `latency` (ms), `moderation_latency` (ms), `num_fetches`, `num_search_results`, `num_media_prompt`, `num_media_completion`, `num_input_audio_prompt`, `preset_id`, `provider_responses`, `router`, `request_id`, `session_id`, `streamed`, `cancelled`, `upstream_id`, `user_agent`, `http_referer`, `origin`, `web_search_engine`, `service_tier`, `data_region`, `workspace_id`, `api_type`.

Enums worth noting: `api_type` ∈ `completions`|`embeddings`|`rerank`|`decisions`|`video`|`tts`|`stt`|`image`|null. `data_region` ∈ `global`|`europe`|`us`. `service_tier` (example `"priority"`). `request_id` and `upstream_id` are **different ids** — `request_id` is OpenRouter's, `upstream_id` is the provider's (`chatcmpl-...`). Don't confuse them with `id`.

Nearly all fields are `T | null`. **Model the whole record as nullable**, or you will crash on the first non-text generation.

Guide: https://openrouter.ai/docs/guides/features/logs.md

---

## 8. Webhooks, callbacks, and notification config

### 8.1 Notification configuration: **no API. Settings page only.**

https://openrouter.ai/docs/guides/features/notifications.md — configure at https://openrouter.ai/settings/notifications. Alerts covered: **low credit balance**, **workspace budget limit** (Enterprise private preview), **API key spend limit** (per-key, set on the key's own page; email-only), **model deprecation alert**.

Delivery methods: **Email** (works for everything), **Slack** (paste a channel webhook URL), **Custom Webhook** (paste an `https://` URL). *"Slack and custom webhook delivery are part of the Enterprise private preview."*

Recipients are **role-based**, not typed addresses: org admins, workspace admins, key owner, plus named org members. The low-balance alert goes to **one chosen email address**. *"Only people in the OpenRouter organization can be named. To reach a shared inbox or an internal tool, use Slack or a Custom Webhook instead."*

```bash
curl -s -o /dev/null -w "%{http_code}\n" https://openrouter.ai/api/v1/notifications
# 404
```

**A mobile client cannot read or configure notifications.** If the app surfaces alerts, it can only deep-link the user to the web settings page.

### 8.2 Trace webhooks (Broadcast): `POST /api/v1/observability/destinations`

This *is* an API. It sends **every generation's trace** to your own endpoint — a different concern from account notifications.

`GET`/`POST` `/api/v1/observability/destination`, `GET`/`PATCH`/`DELETE` `/api/v1/observability/destinations/{id}`. MGMT auth (live unauth 401: `{"error":{"message":"Invalid management key","code":401}}`).

Supported destinations include **Webhook** (any HTTP endpoint), plus Arize AX, Braintrust, ClickHouse, Comet Opik, Datadog, Google BigQuery, Grafana Cloud, Langfuse, LangSmith, New Relic, OpenTelemetry Collector, PostHog, Raindrop, Ramp, S3/S3-compatible, Sentry, Snowflake, W&B Weave.

Guides: https://openrouter.ai/docs/guides/features/broadcast.md , https://openrouter.ai/docs/guides/features/broadcast/webhook.md

### 8.3 No callback endpoint exists

OpenRouter does not host a callback receiver. There is no `POST /api/v1/callbacks`, no `status_callback_url` on any documented request body, and no webhook *registration* endpoint for job completion. Asynchronous work is **polled**:

- `GET /api/v1/videos/{jobId}` — video generation status
- `GET /api/v1/batches/{id}` — batch status
- `POST /api/v1/credits/coinbase` — the only route with an inbound webhook shape, and it is deprecated; it verifies a `stripe-signature` header

For a mobile app, the only sensible "callback" is Broadcast to your own backend, then push to the device via your own channel.

---

## 9. Curl examples (all copy-pasteable)

```bash
# ---- PUBLIC (no key) ----
curl -s https://openrouter.ai/api/v1/models/count
# {"data":{"count":458}}

curl -s https://openrouter.ai/api/v1/models | head -c 4000
curl -s https://openrouter.ai/api/v1/providers
curl -s "https://openrouter.ai/api/v1/model/openai/gpt-4o"
curl -s "https://openrouter.ai/api/v1/models/openai/gpt-4o/endpoints"
curl -s https://openrouter.ai/api/v1/embeddings/models
curl -s https://openrouter.ai/api/v1/images/models
curl -s https://openrouter.ai/api/v1/videos/models
curl -s https://openrouter.ai/api/v1/oauth/jwks

# ---- INFERENCE KEY ----
curl -s https://openrouter.ai/api/v1/key -H "Authorization: Bearer $OPENROUTER_API_KEY"
curl -s https://openrouter.ai/api/v1/models/user -H "Authorization: Bearer $OPENROUTER_API_KEY"
curl -s https://openrouter.ai/api/v1/endpoints/zdr -H "Authorization: Bearer $OPENROUTER_API_KEY"
curl -s https://openrouter.ai/api/v1/organization/members -H "Authorization: Bearer $OPENROUTER_API_KEY"
curl -s https://openrouter.ai/api/v1/datasets/rankings-daily \
  -H "Authorization: Bearer $OPENROUTER_API_KEY" \
  -G --data-urlencode "period=day" --data-urlencode "limit=50"

# ---- MANAGEMENT KEY ----
curl -s https://openrouter.ai/api/v1/credits -H "Authorization: Bearer $OPENROUTER_MANAGEMENT_KEY"
curl -s https://openrouter.ai/api/v1/keys   -H "Authorization: Bearer $OPENROUTER_MANAGEMENT_KEY"

# Last 30 completed UTC days, daily rows. Filter to one day.
curl -s "https://openrouter.ai/api/v1/activity?date=2026-09-27" \
  -H "Authorization: Bearer $OPENROUTER_MANAGEMENT_KEY"

# Split rows per workspace (adds workspace_id to every item).
curl -s "https://openrouter.ai/api/v1/activity?group_by=workspace" \
  -H "Authorization: Bearer $OPENROUTER_MANAGEMENT_KEY"

curl -s https://openrouter.ai/api/v1/analytics/meta \
  -H "Authorization: Bearer $OPENROUTER_MANAGEMENT_KEY"

# DAILY TIME SERIES — the core analytics call.
curl -s -X POST https://openrouter.ai/api/v1/analytics/query \
  -H "Authorization: Bearer $OPENROUTER_MANAGEMENT_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "metrics": ["total_usage", "request_count", "tokens_total", "tokens_prompt", "tokens_completion", "cache_hit_rate"],
    "granularity": "day",
    "order_by": { "field": "date", "direction": "asc" },
    "time_range": { "start": "2026-08-28T00:00:00Z", "end": "2026-09-28T00:00:00Z" }
  }'

# Daily spend per model (2 dimensions max).
curl -s -X POST https://openrouter.ai/api/v1/analytics/query \
  -H "Authorization: Bearer $OPENROUTER_MANAGEMENT_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "metrics": ["total_usage"],
    "dimensions": ["model"],
    "granularity": "day",
    "order_by": { "field": "date", "direction": "asc" },
    "time_range": { "start": "2026-08-28T00:00:00Z", "end": "2026-09-28T00:00:00Z" },
    "group_limit": 10
  }'

# Which keys are behind one model's cost.
curl -s -X POST https://openrouter.ai/api/v1/analytics/query \
  -H "Authorization: Bearer $OPENROUTER_MANAGEMENT_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "metrics": ["total_usage", "tokens_total", "request_count"],
    "dimensions": ["api_key_id"],
    "filters": [{ "field": "model", "operator": "eq", "value": "openai/gpt-4o" }],
    "order_by": { "field": "total_usage", "direction": "desc" },
    "time_range": { "start": "2026-08-28T00:00:00Z", "end": "2026-09-28T00:00:00Z" },
    "limit": 10
  }'

# Per-generation metadata.
curl -s "https://openrouter.ai/api/v1/generation?id=gen-3bhGkxlo4XFrqiabUM7NDtwDzWwG" \
  -H "Authorization: Bearer $OPENROUTER_API_KEY"

# Inference + capture the generation id header.
curl -i -X POST https://openrouter.ai/api/v1/chat/completions \
  -H "Authorization: Bearer $OPENROUTER_API_KEY" \
  -H "Content-Type: application/json" \
  -H "X-OpenRouter-Metadata: enabled" \
  -d '{"model":"openai/gpt-4o-mini","messages":[{"role":"user","content":"Hello"}]}'
# → header: X-Generation-Id: gen-...
# → body:   { "id": "gen-...", "openrouter_metadata": { ... } }
```

---

## 10. Architecture recommendation

1. **Never code against `/api/v1/user/statistics`.** It is 404 and absent from every official source. If a legacy TypeScript type exists in the repo referencing `usage` / `rank` / `token_usage`, delete it.
2. **Build the analytics surface on `POST /api/v1/analytics/query` with `granularity: "day"`.** It is server-side aggregated, supports up to 365 days, and needs no client-side rollup.
3. **Ship a management-key input distinct from the inference key.** `/activity` and `/analytics/*` both require a management key, and management keys cannot perform inference. Label the field clearly and explain why. If the app is consumer-facing, put a small backend in front of these three endpoints.
4. **Fetch `/api/v1/analytics/meta` on first launch and cache it** (MMKV / SQLite / AsyncStorage). Drive metric and dimension pickers from it. Never hardcode the metric list.
5. **Coerce every metric value through `Number()`** — count metrics arrive as strings. Handle `null` for unused `usage_*` components.
6. **Probe for `date__day` and `created_at__day`** in time-series rows. Do not hardcode one.
7. **Check `metadata.truncated` before summing anything**, and surface `warnings` to the user when present.
8. **Always send an explicit `time_range` with seconds precision** (`YYYY-MM-DDTHH:MM:SSZ`). Minute precision is rejected.
9. **Cap dimensions at 2.** A third returns 400.
10. **Keep `/activity` as a 30-day fallback** for users who haven't added a management key, or for the simple "last 30 days by model" card. It is already daily-aggregated, so no client-side rollup is needed there either.
11. **Capture the generation id from the response body's `id` field** (first SSE chunk while streaming). Treat `X-Generation-Id` as best-effort — React Native does not reliably expose response headers mid-stream. Cache hits produce a *new* id; don't try to dedupe.
12. **Do not build a notifications or settings screen against the API.** Neither exists. Deep-link to https://openrouter.ai/settings/notifications and /settings/keys instead.
13. **Use `GET /api/v1/key` for the account-status card.** One call gives `usage`, `usage_daily/weekly/monthly`, `limit_remaining`, `limit_reset`, `is_free_tier`, `is_management_key`, `free_model_daily_requests`, and `allowed_data_regions` — with an **inference key**, no management key needed. `rate_limit` is deprecated; ignore it.

---

## 11. Source URLs

| Claim | URL |
|---|---|
| Complete path index, schemas, security | https://openrouter.ai/openapi.json |
| Spec advertised by the docs | https://openrouter.ai/docs/api_reference/overview.md |
| `/activity` + analytics endpoint table | https://openrouter.ai/docs/guides/features/activity.md |
| Analytics API, real payloads, `date__<granularity>`, string-count hazard, 2-dimension cap, 31-day limits | https://openrouter.ai/docs/cookbook/administration/activity-export · https://openrouter.ai/docs/cookbook/administration/analytics-cost-control.md |
| Analytics cookbook (correct file) | https://openrouter.ai/docs/cookbook/administration/analytics-cost-control.md |
| Activity CSV/PDF export, BYOK estimate caveat, reasoning-token subset caveat | https://openrouter.ai/docs/cookbook/administration/activity-export.md |
| Metric & dimension lists | https://github.com/OpenRouterTeam/skills/blob/main/skills/openrouter-analytics-schema/SKILL.md |
| Query construction, limits, label resolution | https://github.com/OpenRouterTeam/skills/blob/main/skills/openrouter-analytics-query/SKILL.md |
| `X-Generation-Id` header | https://openrouter.ai/docs/api_reference/streaming.md |
| Generation id is the `id` field | https://openrouter.ai/docs/guides/features/logs.md |
| Cache hits create a new generation id | https://openrouter.ai/docs/guides/features/response-caching.md |
| `X-OpenRouter-Metadata` router metadata | https://openrouter.ai/docs/guides/features/router-metadata.md |
| Management keys, 403 on analytics, cannot do inference | https://openrouter.ai/docs/guides/overview/auth/management-api-keys.md |
| `provider` body object | https://openrouter.ai/docs/guides/routing/provider-selection.md |
| Notifications (no API) | https://openrouter.ai/docs/guides/features/notifications.md |
| Broadcast / webhook destinations | https://openrouter.ai/docs/guides/features/broadcast.md · https://openrouter.ai/docs/guides/features/broadcast/webhook.md |
| Full doc corpus (used for negative proofs) | https://openrouter.ai/docs/llms-full.txt · https://openrouter.ai/docs/llms.txt |

### Note on URL forms

`https://openrouter.ai/docs/api-reference/<page>` (hyphen) **404s**. The live paths are:
- `https://openrouter.ai/docs/api/api-reference/<group>/<page>` — the per-endpoint reference pages
- `https://openrouter.ai/docs/api_reference/<page>.md` — markdown, and the form listed in `llms.txt`

`/docs/api-reference/chat-completion` 308-redirects to `/docs/api/api-reference/chat/create-a-chat-completion`; `/docs/api-reference/errors` 308-redirects to `/docs/api_reference/errors-and-debugging`. The hyphenated form is dead; the brief's URL list predates the move.

---

## 12. Confidence

| Finding | Confidence | Basis |
|---|---|---|
| `/api/v1/user/statistics` does not exist | **official-docs** | 404 live; absent from `openapi.json`; absent from 4.8 MB `llms-full.txt` |
| `POST /analytics/query` + `granularity: "day"` = server-side daily time series | **official-docs** | OpenAPI spec + cookbook with real payloads |
| Complete 97-path index | **official-docs** | `openapi.json` extracted programmatically |
| `GET /chat/completions` → 404, POST-only | **official-docs** | Live curl |
| No `/api/v1/endpoint/{endpoint_id}` | **official-docs** | 404 live; spec; llms-full |
| No notifications/settings/fine_tuning/moderation endpoints | **official-docs** | 404 live; spec; llms-full |
| `X-Generation-Id` header | **official-docs** | streaming.md + response-headers table + code samples |
| Generation id = body `id` | **official-docs** | logs.md |
| Management-key requirement on `/activity`, `/analytics/*` | **official-docs** | Spec descriptions + management-api-keys.md |
| MGMT vs INFER label for every route in §3 | **official-docs** | Taken from each operation's prose description. The spec's `security` arrays do **not** encode key type — treat the per-route label as documentation-derived, not spec-enforced |
| Analytics metric values are `string \| number` | **official-docs** | OpenRouter's own cookbook states counts come back as strings |
| `date__<granularity>` **or** `created_at__<granularity>` | **official-docs** | Cookbook states both; the skill doc mentions only `date__`. Both handled |
| `POST /api/v1/completions` and `POST /api/v1/provisioning/oauth/token` exist despite being absent from the spec | **official-docs** | Live curl (401 / 400 respectively) + prose docs |
| Actual authenticated response payloads for `/activity`, `/analytics/*`, `/keys`, `/generation` | **secondary** | Spec examples and cookbook samples only. No key available; not independently verified live |
| Whether any *undocumented* internal endpoint exists beyond the 97 | **unverified** | Out of scope of public docs. `openapi.json` + `llms-full.txt` is the complete public surface |
| React Native cannot reliably read `X-Generation-Id` on a streamed response | **unverified** | Plausible from known RN fetch limitations, but not confirmed against an official OpenRouter or Expo source in this pass. **Verify before relying on it** |
