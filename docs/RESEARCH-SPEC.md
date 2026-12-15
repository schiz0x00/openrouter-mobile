# RESEARCH-SPEC — OpenRouter mobile client implementation spec

**Date:** 2026-09-28 · **Repo:** `/home/makan/projects/personal/openrouter` · **Status:** binding for the build.

Synthesis of eleven research documents. Every claim below traces to one of them, named inline as
`[activity-generation]`, `[user-statistics]`, `[credits-billing]`, `[auth-keys-oauth]`,
`[credential-security]`, `[model-catalog]`, `[completion-errors]`, `[prior-art]`, `[expo-ecosystem]`,
`[charts]`, `[product-ux]`, plus the repo's own `package.json` / `app.json` / `tsconfig.json` /
`src/`.

**Two facts dominate everything else, and both invalidate parts of the original product concept:**

1. `GET /api/v1/activity` is **not** a per-request log. It is a pre-aggregated **daily rollup**, last
   **30 completed UTC days**, and it requires a **Management key**. `[activity-generation §1]`
   `[user-statistics §2.1]`
2. **Everything account-scoped** — `/credits`, `/activity`, `/analytics/*`, `/keys*` — requires a
   Management key, and a Management key is account-takeover-equivalent and must never ship in a
   client. `[auth-keys-oauth §0, §5] [credential-security §0, §1.2]`

---

## 1. Verdict on the product concept

**Can a pure-client mobile app deliver full account and usage analytics from the public OpenRouter
API? No — and the honest answer is a hard split, not a soft one.**

### 1.1 With a regular inference key (`sk-or-v1-…`, the only key a client may hold)

You get, and only this:

- **This key's spend** in four windows — `usage`, `usage_daily`, `usage_weekly`, `usage_monthly`,
  and the four `byok_usage*` mirrors. `[credits-billing §4]`
- **This key's cap** — `limit`, `limit_remaining`, `limit_reset`. No account balance field exists
  anywhere on this endpoint. `[credits-billing §4]`
- **Free-model daily counter** — `free_model_daily_requests.{used,limit,remaining}`.
- **The public model catalog** — `/models` (no auth), `/models/{id}/endpoints` (no auth).
- **Per-generation records for ids you already hold** — `GET /generation?id=`, and
  `/generation/content?id=` if Input & Output Logging was on at generation time.
  `[activity-generation §3, §4]`
- **Nothing else.** `/credits`, `/activity`, `/analytics/query`, `/analytics/meta` all return
  **403** — not 401 — to a regular key. `[user-statistics §2.2] [credits-billing §13]`

### 1.2 With a Management key

Full analytics: 365-day time series, per-model / per-key / per-user / per-workspace breakdowns,
latency and throughput percentiles, cache-hit rate, and the whole key-management surface.

**A Management key is a full account-admin credential.** OpenRouter: *"A leaked management key could
create, edit and delete the API keys in your account."* It cannot perform inference, so it is
useless as an app credential and catastrophic if extracted. `[auth-keys-oauth §1.2, §14]
[credential-security §0]`

### 1.3 The three hard limits, stated without softening

| # | Limit | Consequence |
|---|---|---|
| **L1** | No account analytics without a Management key; a Management key must not ship in a client. | **Full account analytics is not buildable as a pure client.** Either (a) a thin backend proxy holds the Management key, or (b) the user pastes one into the app at their own risk, opt-in, warned. |
| **L2** | `/activity` covers **30 completed UTC days** and excludes today. `/analytics/query` covers **365 days** for volume/cost, but **31 days** for latency/throughput and per-generation dimensions. | "Spend over time" has a hard 30-day floor on the free path and a 31-day ceiling on latency. Today is never visible. No history older than a year, ever, and no backfill. |
| **L3** | **There is no request-history list endpoint anywhere in the API.** `/generation` is `GET`-by-id only; no `/generations`, no `/logs`, no cursor. `[activity-generation §5] [user-statistics §2]` | A "recent requests" list can only be built from ids the app captured itself, or from ids the user pastes. Do not design a Logs clone. |

### 1.4 Ship decision

**Build Tier A completely; make Tier B an explicit, warned opt-in; do not promise a Balance screen.**

- **Tier A (default, no Management key).** This-key spend card, cap meter with reset countdown,
  free-model counter, model catalog with real prices, per-generation detail for ids the user pastes
  or the app itself made, and an honest onboarding state that names what a Management key would add.
  This is a genuinely useful app and it needs no secret from us.
- **Tier B (opt-in).** A second, clearly separate credential slot for a Management key, guarded by a
  consent screen listing exactly what it can do, stored in SecureStore like any other key, and
  revocable in one tap. `[product-ux §6.5]`
- **Rejected:** shipping our own Management key, "a backend" we don't have, or a Balance card backed
  by `/credits` presented as ordinary functionality.

**Do not oversell.** Copy that says "your OpenRouter balance" when the number came from
`/api/v1/key` is a lie. Label every per-key number **"this key"**. `[credits-billing §14]`

---

## 2. Endpoint table

Base URL: `https://openrouter.ai/api/v1` — the single server in the spec. HTTPS enforced; plain
HTTP 301s at the edge. `[auth-keys-oauth §1] [credential-security §4]`

Auth column: **public** (no key) · **KEY** (any inference or management key) · **MGMT** (Management
key required; a regular key gets **403**) · **none** (unauthenticated by design).

| Method | Path | Auth | Purpose | Key query/body params | Key response fields |
|---|---|---|---|---|---|
| GET | `/models` | public | Full catalog, 458 models. Search/sort/filter live here. | `q`, `offset`, `limit` (≤1000), `sort` (12 enum values), `output_modalities`, `input_modalities`, `arch`, `model_authors`, `context`, `min_price`/`max_price` ($/M), `zdr`, `region`, `category` (⚠ mutually exclusive with pagination) | `data[]`, `total_count`, `links.next`; per model: `id`, `canonical_slug`, `name`, `context_length`, `architecture`, `pricing`, `top_provider`, `supported_parameters`, `default_parameters`, `reasoning`, `benchmarks`, `alias_target` |
| GET | `/models/count` | public | Cheap total badge. Honors **only** `output_modalities`. | `output_modalities` | `data.count` |
| GET | **`/model/{author}/{slug}`** | public | Single-model detail. **Singular `/model/`.** | — | `data` = Model + `benchmarks` + `alias_target` |
| GET | `/models/{author}/{slug}/endpoints` | public | Per-provider endpoints for a model. **Plural.** | — | `data.{id,name,created,description,architecture,endpoints[]}`; per endpoint: `name`, `provider_name`, `tag`, `quantization`, `status`, `pricing`, `context_length`, `max_prompt_tokens`, `max_completion_tokens`, `supports_tool_choice`, `uptime_last_{5m,30m,1d}`, `latency_last_30m`, `throughput_last_30m`, `perf_last_30m_by_workload` (auth only) |
| GET | `/models/user` | KEY | Catalog filtered by this user's providers/privacy/guardrails. **Honors only `offset`, `limit`, `output_modalities`.** | `output_modalities` | same envelope; ⚠ `benchmarks` and `alias_target` are **absent** |
| GET | `/providers` | public | 110 providers, legal/ToS links. | — | `data[].{name,slug,privacy_policy_url,terms_of_service_url,status_page_url,headquarters,datacenters}` |
| GET | `/endpoints/zdr` | public | Flat 918-entry `PublicEndpoint[]` for all models; one call replaces N+1. | — | `data[]` (PublicEndpoint, no wrapper) |
| GET | `/key` | KEY | **The one call every screen depends on.** Detects tier. | — | `label` (redacted), `usage`/`_daily`/`_weekly`/`_monthly`, `byok_usage*` (4), `limit`, `limit_remaining`, `limit_reset`, `include_byok_in_limit`, `is_free_tier`, **`is_management_key`**, `creator_user_id`, `organization_id`, `workspace_id`, `allowed_data_regions`, `free_model_daily_requests{limit,remaining,used}`, `expires_at`; ⚠ `rate_limit` is **deprecated — do not render** |
| GET | `/credits` | **MGMT** | Account balance. Two numbers only. | none | `data.total_credits` (purchased, USD), `data.total_usage` (used, USD) |
| GET | `/activity` | **MGMT** | 30-day daily rollup. | `date` (`YYYY-MM-DD`, single day, last 30), `api_key_hash`, `user_id` (org), `group_by=workspace`, `workspace_id` — **that is all 5** | `data[]`: `date`, `model`, `model_permaslug`, `endpoint_id`, `provider_name`, `usage` (USD), `byok_usage_inference` (USD), `requests`, `prompt_tokens`, `completion_tokens`, `reasoning_tokens`, opt `workspace_id` |
| GET | `/analytics/meta` | **MGMT** | Canonical metric/dimension/operator/granularity list. | — | `data.{metrics[{name,display_label,display_format,is_rate}], dimensions[…], operators[{name,value_type}], granularities[…]}` |
| POST | `/analytics/query` | **MGMT** | **The stats engine.** Server-side time series + grouping. | body: `metrics` (req), `dimensions` (**max 2**), `time_range{start,end}` (**seconds required**), `granularity`, `filters` (≤20), `group_limit`, `limit` (default 1000), `order_by{field,direction}` | `data.data[]` (**dynamic columns; values may be strings**), `data.metadata{query_time_ms,row_count,truncated}`, opt `data.warnings[]`, opt `data.cachedAt` |
| GET | `/generation` | KEY | Per-request metadata. **Exactly one param.** | `id` (req, minLength 1) | 44 fields, 38 required, nearly all `T \| null`. Load-bearing: `id`, `usage` (= `total_cost`), `created_at`, `model`, `provider_name`, `latency`, `generation_time`, `moderation_latency`, `tokens_prompt/completion`, `native_tokens_*`, `finish_reason`, `cancelled`, `is_byok`, `api_type`, `data_region`, `provider_responses[]` (**nullable**), `request_id`, `session_id`, `response_cache_source_id` |
| GET | `/generation/content` | KEY | Stored prompt/completion/error. 404/empty is a **normal state**, not an error. | `id` (req) | `data.input` (**anyOf** `{prompt}` \| `{messages}`), `data.output{completion,reasoning}`, `data.error \| null` |
| GET | `/keys` | **MGMT** | List keys. Params: `include_disabled`, `offset` (offset-only, no `limit`), `workspace_id`. | `offset`, `include_disabled`, `workspace_id` | `data[].{hash,name,label,disabled,limit,limit_remaining,limit_reset,include_byok_in_limit,usage*,byok_usage*,created_at,updated_at,external_user,creator_user_id,workspace_id}` |
| POST | `/keys` | **MGMT** | Create. Returns **201**. Plaintext `key` shown **once**. | body: `name` (req), `limit`, `limit_reset` (`daily\|weekly\|monthly\|null`), `include_byok_in_limit`, `expires_at` (seconds precision), `workspace_id`, `creator_user_id`, `external{user,api_key?}` | `key` (the secret, once), `data` = key object |
| GET | `/keys/{hash}` | **MGMT** | One key. Path param is **`hash`**, not `key_id`. **No `key` field.** | — | key object |
| PATCH | `/keys/{hash}` | **MGMT** | Update. **`PATCH`, not `PUT`.** Body has no required props. | `name`, `limit`, `limit_reset`, **`disabled`**, `include_byok_in_limit` | key object |
| DELETE | `/keys/{hash}` | **MGMT** | Delete. | — | `{deleted: true}` |
| GET | `/organization/members` | **MGMT** | Org members — the only email source. | — | `data[].{id,first_name,last_name,email,role}`, `total_count` |
| POST | `/auth/keys` | **none** | **OAuth PKCE exchange.** Code is the proof. | body: `code` (req), `code_verifier`, `code_challenge_method` (`S256\|plain`) | `{key: "sk-or-v1-…", user_id: "user_…" \| null}` — no refresh token, no expiry, no scope |
| GET | `/datasets/rankings-daily` | KEY | Platform-wide trending models (not your usage). 30 rpm/key, 500 rpd/account. | `start_date`, `end_date`, `period`, `modality`, `context_bucket`, `category`, `language_type` | token totals for top 50 models/day + an `other` row |

**Headers on every authenticated request:** `Authorization: Bearer sk-or-v1-…`,
`HTTP-Referer: https://<stable-public-url>` (required for app attribution), `X-OpenRouter-Title:
<app name>`. Attribution headers are **cosmetic and client-controlled** — not a security boundary.
`[auth-keys-oauth §9]`

### 2.1 Excluded — do not build against any of these

| Excluded | Why |
|---|---|
| `GET /user`, `/user/statistics`, `/user/models` | **404.** `/user/statistics` is not in the spec, not in the 4.8 MB corpus, 404 live. Its `usage`/`rank`/`token_usage` fields are from a removed endpoint. `[user-statistics §1] [activity-generation §12]` |
| `GET /settings/*`, `/notifications` | 404. Privacy settings and alert config are **web-UI only**. `[user-statistics §8] [credits-billing §9]` |
| `GET /endpoint/{endpoint_id}` | 404. `endpoint_id` is a read-side column on `/activity`, never a routing path param. `[user-statistics §6]` |
| `POST /credits/coinbase` | **410 Gone, permanently removed.** No top-up API exists. Deep-link to `https://openrouter.ai/settings/credits`. `[credits-billing §3]` |
| `/referral`, `/rewards`, `/credit_grants` | Nothing exists in the spec or corpus. `[credits-billing §11]` |
| `POST /auth/keys/code` | In the spec, **404 live**. Use the browser `/auth` page. `[auth-keys-oauth §3.5]` |
| `GET /auth/key` | Live (401) but **undocumented**; a sibling of `/key`. Use `/key`. `[auth-keys-oauth §2.3]` |
| `/byok`, `/guardrails`, `/workspaces`, `/scim`, `/observability/*`, `/batches`, `/files`, `/interns`, `/vault` | All Management-key, all out of v1 scope. Listed so nobody re-discovers them. |
| `GET /api/frontend/v1/all-providers` | Undocumented frontend endpoint; 90 vs 110 entries vs `/providers`. Degrade to `/providers`. `[model-catalog §11.2]` |
| `POST /chat/completions` and friends | Not an analytics client. Keep the typed client available for a Playground screen; do not build one otherwise. |

---

## 3. The analytics data model

Two sources, and you need to know which one you are reading. `[activity-generation] [user-statistics §2]`

- **`ActivityItem[]`** — 30 days, daily, pre-aggregated, MGMT, no pagination.
- **`AnalyticsRow[]`** — arbitrary range, arbitrary grouping, MGMT, `limit` 1000 + `metadata.truncated`.

### 3.1 The `/activity` contract, exactly

**Date param:** `date=YYYY-MM-DD`. A **single** UTC date inside the last 30 days. It is **not** a
range, there is no `start,end` form, and the unfiltered call returns **all 30 completed UTC days at
once**. `[activity-generation §1.1]`

**Paging:** none. No `limit`, `page`, `offset`, `cursor`, `total_count`, or `has_more`. The whole
30-day window arrives as one array. Do not build an infinite scroller against it. `[activity-generation §1.4]`

**Row grain:** `(date, model, model_permaslug, endpoint_id, provider_name)`, plus `workspace_id` only
when `group_by=workspace`.

**History depth:** 30 completed UTC days. **Today is excluded** — the endpoint is scoped to
*completed* days, so the app will never show today's spend from this source.

### 3.2 Formulas — exact field paths

Let `rows: ActivityItem[]` be the unfiltered 30-day response.

**Spend over time**
```
group rows by r.date
series[date].openrouterUsd = Σ r.usage
series[date].byokUsd       = Σ r.byok_usage_inference
```
⚠ `byok_usage_inference` is an **estimate** at market rates and does not reflect provider discounts
`[activity-generation §8]`. **Render as two series, never as one total** — summing them is only
correct for accounts that want "true spend" and is the analytics `total_usage` convention
(`sum(usage) + sum(byok_usage_inference)`) `[user-statistics §2.1]`, not the `/activity` convention.
Decide once and label it.

**Per-model spend** — group by `r.model`, `Σ r.usage`. Use `r.model` for display (the sluggable
slug) and `r.model_permaslug` for `/analytics/query` filters, which resolve on the permaslug.
`[user-statistics §2.2]`

**Per-provider spend** — group by `r.provider_name`, `Σ r.usage`. ⚠ It is a **display name**, not a
slug. The enum is open (`x-speakeasy-unknown-values: allow`, ~160 values) — **never exhaustively
type-switch it**; render unknown as "Unknown provider". `[activity-generation §3.3, §9]`

**Per-key spend** — ❌ **not available from `/activity` in one call.** Two options:
1. `GET /activity?api_key_hash=<64-hex>` per key, driven by the hash list from `GET /keys` (MGMT).
   That is an N+1 over every key, and `/activity` has no `key_hash` column to return.
2. **`POST /analytics/query` with `dimensions: ["api_key_id"]`** — one call, returns a resolved
   label. **This is the right path.** `[user-statistics §2.2, §2.6]`

**Token totals**
```
promptTokens     = Σ r.prompt_tokens
completionTokens = Σ r.completion_tokens
reasoningTokens  = Σ r.reasoning_tokens   // ⚠ SUBSET of completion — never add it on top
tokensTotal      = promptTokens + completionTokens
```
`"Reasoning tokens are included in completion tokens for billing."` `[user-statistics §2.1]`

**Reasoning-token rate**
```
reasoningShare = reasoningTokens / completionTokens   // 0 when completionTokens === 0 → render "—"
```

**Cost per request / tokens per request**
```
costPerRequest   = Σ r.usage / Σ r.requests     // null when requests === 0, NEVER 0
tokensPerRequest = tokensTotal / Σ r.requests   // null when requests === 0
```

**Cache-hit rate** — ❌ **not derivable from `/activity`.** `ActivityItem` has no cached-token field.
Use the analytics metric **`cache_hit_rate`** (cached tokens ÷ prompt tokens, `is_rate: true`, 0–1) via
`/analytics/query`. Because it is a **rate**, it must be **averaged, never summed** — a generic
"sum this column" footer is wrong. `[user-statistics §2.4] [prior-art §4.5]`

**p50 / p95 latency** — ❌ **not available from `/activity`.** Use analytics metrics `avg_latency`,
`p50_latency`, **`p90_latency`**, `p99_latency`. ⚠ **There is no `p95_latency` metric** — the
percentile set is avg/p50/p90/p99. Ship p50 + p90 and label them exactly; do not relabel p90 as p95.
Latency metrics are **capped at a 31-day time range**. `[user-statistics §2.4, §2.5]`
Per-request, from `GET /generation`: `data.latency` (end-to-end ms), `data.generation_time`
(model-generation ms), `data.moderation_latency` — all nullable, all milliseconds.
`[activity-generation §3.2]`

**Error rate** — ❌ **no documented metric or dimension exists.** The analytics dimension list has
`finish_reason` (31-day only) but there is no `error_rate` metric and no `error` dimension anywhere in
`/analytics/meta`. The only honest sources are:
1. **Locally captured generations** — count rows the app itself made where the body/SSE chunk carried
   a top-level `error` or `finish_reason: "error"`. `[completion-errors §3.4]`
2. `GET /generation?id=…` per known id, checking `finish_reason` / `cancelled`.

**Ship an error *count* over the app's own local session, labelled as such. Never render a fabricated
account-wide error rate.** This is the single most likely thing to be invented by a generative build.

**Throughput** — analytics metrics `avg_throughput`, `p50_throughput`, `p90_throughput`,
`p99_throughput` (tokens/sec), also **capped at 31 days**. `[user-statistics §2.4]` For a single
request: `completion_tokens / (generation_time_ms / 1000)` — `generation_time` is the documented
divisor, and it is absent when no upstream request was dispatched.
`[completion-errors §1.6]`

### 3.3 The `/analytics/query` contract, exactly

- **Time bucket key is dynamic and has two prefixes.** Probe for **`date__<granularity>`** *and*
  **`created_at__<granularity>`** — different metrics resolve to different backing tables. Do not
  hardcode one. `[user-statistics §2.2]`
- **Values can be strings.** OpenRouter's own example returns `"request_count": "6"`,
  `"tokens_total": "6331"` alongside numeric `total_usage`. **Every metric read goes through a
  `num(v): number \| null` coercion that accepts `string \| number \| null`.** The spec's
  `data.items` is a bare `{type: "object"}` — OpenAPI will not protect you here.
  `[user-statistics §2.2]`
- **Unused `usage_*` components return `null`, not `0`.** `usage_data` is typically **negative**
  (a discount). `[credits-billing §4]`
- **`time_range` must include seconds** (`YYYY-MM-DDTHH:MM:SSZ`). Minute precision is **rejected**.
- **Max 2 dimensions**; a third returns 400 (`"dimensions: Too big: expected array to have <=2 items"`).
- **Always check `data.metadata.truncated`** before summing anything, and surface
  `data.warnings[]` non-blockingly. `[user-statistics §2.5]`
- **Filters use IDs, rows return labels.** `api_key_id` = numeric id or 64-hex key hash resolved
  server-side; `user` = Clerk id; `workspace` = UUID; `app` = numeric id; `model` = **permaslug**.
  `[user-statistics §2.2]`
- **`is_rate: true` metrics average, they do not sum.** `[prior-art §4.5]`

**Depth:** volume/cost up to **365 days** at daily granularity. **Latency/throughput metrics and
per-generation dimensions (`generation_id`, `provider`, `origin`, `country`, `finish_reason`,
`external_user`, `context_length_bucket`) are capped at 31 days.** `[user-statistics §2.5]`

### 3.4 Requested metrics (drive the picker from `/analytics/meta`, not from this list)

Volume `request_count` `tokens_total` `tokens_prompt` `tokens_completion` `reasoning_tokens`
`cached_tokens` · Cost `total_usage` `byok_usage` `credits_usage` `openrouter_usage` `usage_upstream`
`usage_cache` `usage_data` `usage_web` `usage_file` · Performance `avg_latency` `p50_latency`
`p90_latency` `p99_latency` `avg_throughput` `p50_throughput` `p90_throughput` `p99_throughput` ·
Rates `cache_hit_rate` `guardrail_invoked_rate` `response_cached_rate` `[user-statistics §2.4]`

**Call `/analytics/meta` on first launch and cache it.** Metric and dimension names are an open
`string[]` in the request schema — `/meta` is the only authority on what exists, and a picker driven
from it stays correct as the API grows. `[user-statistics §2.3]`

### 3.5 Cost semantics — the number you must not get wrong

**The user-visible charge for one request is `usage.cost` (chat completions) or
`GET /generation` → `data.usage` (identical to `data.total_cost`).** Everything under
`cost_details` is diagnostic:

- `cost_details.upstream_inference_cost` — what the **provider** charges OpenRouter. **Not** the
  user's charge. `[activity-generation §8]`
- `cost_details.server_tool_cost` — already **inside** the total. Do not add it. Absent ≠ free.
- `/activity` → `byok_usage_inference` — an external estimate, not an OpenRouter charge.

**Never recompute cost client-side from tokens × `/models` pricing.** Use the server number.
`/models` `pricing` is a *list* price; the user-scoped `/models/user` price can differ by ~4×, and
`pricing.overrides[]` applies conditional rates that a naive calculation overcharges by 2–3×.
`[prior-art §5.2] [model-catalog §3.3, §5.1]`

**"A null or omitted quantity is unavailable, not zero."** Render `—`, never `0`. `[activity-generation §9]`

---

## 4. Credential model

### 4.1 The hierarchy — exactly two classes, and they are not a subset relationship

| | Regular inference key | Management key |
|---|---|---|
| Format | `sk-or-v1-` + 64 lowercase hex (**73 chars**) | Same prefix in every doc example — **do not write prefix-detection logic** `[credential-security §1.2]` |
| Can do inference | ✅ | ❌ *"cannot be used to make API calls to OpenRouter's completion endpoints"* |
| Can read `/key`, `/generation`, `/generation/content` | ✅ | ✅ |
| Can read `/credits`, `/activity`, `/analytics/*`, `/keys*` | ❌ **403** | ✅ |
| Created by | OAuth PKCE, or the web dashboard | **Web dashboard only** — `https://openrouter.ai/settings/management-keys`. No API mints one. |
| Expiry | opt-in `expires_at` | recommended, **fixed at creation, unchangeable** |

Detect the tier at runtime from `GET /api/v1/key` → `data.is_management_key` (ignore the deprecated
`is_provisioning_key`). Gate every screen on that, not on a 403 discovered at render time.
`[auth-keys-oauth §2.2, §5]`

### 4.2 User flow

**Onboarding (Tier A).** Two equally-weighted entry points — never force OAuth:

1. **Sign in with OpenRouter (OAuth PKCE).** Generate a `code_verifier` ≥32 bytes →
   `code_challenge = base64url(sha256(verifier))`. Open
   `https://openrouter.ai/auth?code_challenge=…&code_challenge_method=S256&key_label=<App> on <OS>`
   and **also pass `limit`, `usage_limit_type`, `expires_at`** — these are documented optional
   authorize params and are the only server-enforced cap available without a Management key.
   `[auth-keys-oauth §3.1] [auth-keys-oauth §14.8]`
   Then `POST /api/v1/auth/keys` → `{key, user_id}`. **The key is shown once and is unrecoverable.**
2. **Paste a key you already have.** A first-class alternative, not a fallback.

**Callback — the highest-risk unknown.** The spec documents **https and localhost** callbacks. Custom
schemes are **not** documented and could not be verified. `[auth-keys-oauth §14, §16.1]`
Plan for a **claimed HTTPS universal link** (`https://<yourdomain>/auth/callback`) and implement
**headless mode** (omit `callback_url`; the user copies a displayed code; `code_challenge` is
**required** in that mode) as the guaranteed-to-work path. **Spike this before building anything
else about auth.** Codes are **single-use and expire in 10 minutes** — persist pending PKCE state and
offer "Resume sign-in", but plan on restart.

**PKCE in React Native:** Hermes has no `crypto.subtle` and no `Buffer.toString('base64url')`. Use
`expo-crypto` `digestStringAsync` + a hand-rolled base64url encoder. `[auth-keys-oauth §3.1]`

**Tier B opt-in.** A second, separately-labelled slot. Consent screen lists: can create, edit and
delete **every API key in the account**; cannot perform inference; fixed expiry; revocable in one tap.
Never prefill it, never ship one, never put it in `expo.extra`.

**Sign out.** `SecureStore.deleteItemAsync` + clear in-memory + `{isSignedIn: false}`. The app
**cannot** delete the key at the account level (no Management key by default) — deep-link to
`https://openrouter.ai/keys/<sha256hex(key)>` and say so. `[credential-security §10, §11.5]`

### 4.3 What is stored where

| Data | Store | Never |
|---|---|---|
| API key / Management key (73 bytes) | **`expo-secure-store`**, key `or.credential.v1`, options `{ keychainService: 'github.schiz0x00.openrouter.v1', keychainAccessible: WHEN_UNLOCKED_THIS_DEVICE_ONLY }` | Never AsyncStorage, never zustand-persist, never a URL, never `expo.extra`, never `EXPO_PUBLIC_*`, never a log |
| Key **hash** (`sha256hex`, lowercase), label, tier, `user_id`, `verifiedAt` | AsyncStorage | — |
| `isSignedIn` boolean | AsyncStorage (zustand persist) | Persist the **boolean**, never the token |
| Model catalog (458 rows, ~750 KB) | MMKV / AsyncStorage, strip `benchmarks` | — |
| Cached analytics snapshots | MMKV / AsyncStorage | — |
| Generation ids + cost/token/latency | Local store, one row per request the app made | — |

**Two hard prohibitions, both from `[credential-security §9]`:**
1. **No key literal anywhere in source.** CI gate rejecting `sk-or-v1-[0-9a-f]{64}`; a babel/Metro
   transform that throws in dev if the pattern reaches a bundle.
2. **No third-party analytics SDK in the authenticated app.** Segment/Amplitude/Mixpanel/PostHog/
   Sentry can all see request context. Redact `Authorization`, `x-api-key` and any `sk-or-v1-` run at
   the fetch layer **and** in the error reporter's `beforeSend`.

**Not controls — do not count these as security:** jailbreak/root detection (no maintained RN library
exists; trivially bypassed; noisy on emulators), JS obfuscation, certificate pinning, CORS
(`access-control-allow-origin: *` — you have no control over it at all).
`[credential-security §8.1, §9]`

### 4.4 Warnings the app must display (each maps to a documented fact)

1. **"Your key is stored on this device."** Android: removed on uninstall. **iOS: NOT reliably
   removed** — the keychain survives reinstall of the same bundle ID. Never tell the user uninstall
   revokes. `[credential-security §5.6]`
2. **"Anyone with access to an unlocked, unpatched, or jailbroken/rooted device can read it."**
   Keychain raises the floor; it creates no boundary. `[credential-security §11.2]`
3. **"Set a spending limit on this key"** with a deep link to
   `https://openrouter.ai/keys/<hash>`. *"A key with no limit lets a leaked key or a runaway agent
   spend your entire balance, including any auto top-ups."* `[credential-security §11.3]`
4. **"If OpenRouter emails you that your key was compromised, revoke it here."** OpenRouter is a
   GitHub secret-scanning partner, so this is a normal event, not an edge case. `[auth-keys-oauth §14.6]`
5. **"Sign out does not delete the key at OpenRouter."** `[credential-security §11.5]`
6. **"Prompts and responses go to OpenRouter and to the model provider."** OpenRouter stores prompts
   only if the user opts in, but individual providers have their own retention and training policies
   and some do train. **First-run consent, not a footer.** `[credential-security §11.6]`
7. **Never display the key in full.** Masked form only (`sk-or-v1-au7…890`, which is exactly what
   `/key` returns as `label`).

### 4.5 Platform secrets behaviour that changes the code

- ❌ **Do not use `requireAuthentication` for the primary credential.** Changing a fingerprint
  **permanently invalidates the entry** — `getItemAsync` returns `null` and the key is gone. It also
  **breaks in Expo Go** and **cannot be combined with `keychainService`**. Reserve it for a secondary
  unlock gate. `[credential-security §5.3, §9]`
- Use the **async** API. `getItem`/`setItem` block the JS thread.
- Treat a rejected biometric prompt as an **auth-flow outcome to retry, not data corruption**.
- `isAvailableAsync()` at startup with a real degraded path. It resolves `true` on Android/iOS only.
- `configureAndroidBackup: true` is already in `app.json` — **correct.** If you add custom backup
  rules you must exclude `sharedpref/SecureStore` *and* set it to `false`.
- ⚠ `app.json` uses `ios.infoPlist.ITSAppUsesNonExemptEncryption`; the **documented** key is
  `ios.config.usesNonExemptEncryption`. Verify which one Expo 57 reads and use the documented one.
  `[expo-ecosystem §7.8]`
- ⚠ **`SecureStore.getAllKeysAsync` does not exist.** It is in `jest.setup.ts` — delete it from the
  mock. `[expo-ecosystem §7.3]`
- **Do not use `react-native-mmkv` for the credential.** MMKV is **plaintext on disk by default**,
  the `encryptionKey` is a plain JS string you pass in, it requires RN ≥0.76 plus `expo prebuild`
  (no Expo Go), and a 73-byte value does not justify that. MMKV is right for the catalog cache and
  message buffers. `[credential-security §7]`

---

## 5. Platform decisions

### 5.1 Package set — as pinned, plus the four corrections

**Keep as-is** (verified compatible with the installed tree):

`expo ~57.0.25` · `react 19.2.3` · `react-dom 19.2.3` · `react-native 0.86.3` ·
`expo-router ~57.0.23` · `react-native-reanimated 4.5.1` · `react-native-worklets 0.10.1` ·
`react-native-svg 15.15.5` · `react-native-gesture-handler ~2.32.0` ·
`react-native-safe-area-context ~5.7.0` · `react-native-screens ~4.26.0` ·
`@tanstack/react-query 5.104.0` · `zustand 5.0.15` · `zod 4.6.5` ·
`expo-secure-store ~57.0.4` · `expo-blur ~57.0.3` · `expo-glass-effect ~57.0.4` ·
`expo-haptics ~57.0.3` · `expo-web-browser ~57.0.3` · `expo-web-browser` is already a **config
plugin** in `app.json` — required for OAuth. · `expo-symbols ~57.0.3` · `@expo/vector-icons ^15.1.1` ·
`expo-linear-gradient ~57.0.2` · `expo-constants` · `expo-image` · `expo-device` ·
`@react-native-community/netinfo 12.0.1` · `typescript ~6.0.3`

**Change (all four verified by `npx expo install --check`; none is a peer conflict):**

| Package | Now | Should be | Why |
|---|---|---|---|
| `@react-native-async-storage/async-storage` | `3.1.1` | **`2.2.0`** | 3.x is a major ahead of the SDK 57 matrix and untested. Peers `react-native >=0.65 <1.0` — satisfied. |
| `react-native-svg` | `15.15.5` | **`15.15.4`** | SDK 57 `bundledNativeModules.json` pin. Peers are `*`, so this is cosmetic. |
| `jest` | `^30.5.2` | **`~29.7.0`** | What `jest-expo@57.0.5` and RNTL 14 (`jest: ">=29.0.0"`) are tested against. |
| `@types/jest` | `^30.0.0` | **`^29.5.14`** | Same. |

**Add:**

- `devDependencies`: `"@react-native/jest-preset": "0.86.3"` — a **required peer of `jest-expo@57.0.5`**,
  currently resolving only via `auto-install-peers`. Declare it so `--frozen-lockfile` is deterministic.
- `dependencies` (optional): `"@expo/ui": "~57.0.20"` — native SwiftUI/Compose primitives including a
  real Swift Charts `Chart`, `Gauge`, and `DatePicker`. Already a transitive dep of `expo-router`;
  under pnpm's isolated linker you must declare it to import it. **Undocumented on docs.expo.dev
  (no page exists) — supported-but-undocumented.** `[expo-ecosystem §6]`
- `dependencies` (optional): `"@react-native-community/datetimepicker": "9.1.0"` for the date-range
  filter. In Expo Go, on the SDK 57 support matrix. `[expo-ecosystem §11.2]`

**Rejected — the charts decision. `victory-native@42.0.1` is Skia, not Reanimated+SVG.** Its
**mandatory** peer is `@shopify/react-native-skia >=2.6.0 <3.0.0` — a second large native rendering
engine (~30–40 MB binary growth) for five known chart shapes.
`react-native-gifted-charts@1.4.78` has an **open New-Architecture iOS tooltip bug (#1219)**, two
animation-path crash/infinite-render issues (#1221, #1200), and a **~96 % single-maintainer bus
factor**. `react-native-svg-charts` has been dead since 2020. **Hand-roll on
`react-native-svg` + Reanimated** — 150–250 lines per shape, and it is the only way to get the
threading contract in §6.7. Steal victory's *dependency set* only: **`d3-shape@3.2.0`** (and
`d3-scale@4.0.2`), both from 2023, finished and stable. `[charts §1, §1c]`

### 5.2 Router

**`expo-router`, file-based, `src/app/`.** `experiments.typedRoutes: true` and
`reactCompiler: true` are already on.

- Tabs: **`expo-router/unstable-native-tabs`** — *not* `expo-router/native-tabs`, which is **SDK 58
  only**. `[expo-ecosystem §0.1, §13.3]`
- **Hard limits:** **max 5 tabs on Android** (Material Tabs) — the existing 5-tab layout
  (Overview/Usage/Models/Keys/Settings) is exactly at the ceiling. All tab screens render eagerly;
  gate data fetches with `useFocusEffect`. FlatList tabs need `disableTransparentOnScrollEdge`.
  **iOS 26 ignores `backgroundColor`, `blurEffect`, `shadowColor`** — do not design the bar colour
  around them; the system draws Liquid Glass from the content behind it. `[expo-ecosystem §1.5]`
- Wrap the tabs layout in `<ThemeProvider value={DarkTheme}>` from `expo-router` to kill the iOS 26
  white flash on tab switch. `[expo-ecosystem §13.1.7]`
- ❌ **`Stack.Group` does not exist** in 57.0.23. ❌ **`Stack.Protected` has no `redirectTo`** in SDK 57
  — use it with `guard` only, and nest a second `Stack.Protected` for the key vault.
- `_layout.web.tsx` with `expo-router/ui` headless tabs for the static web export.
- `+not-found.tsx` exporting `Unmatched`.
- **Leave async routes off** (SDK 57 requires explicit opt-in and it breaks `unstable_settings`).
- Dynamic routes need `generateStaticParams`; the generation-detail screen is anonymous-by-design, so
  prefer a static route + query param over `[id].tsx`.

### 5.3 State

- **Server state:** `@tanstack/react-query@5.104.0`. `refetchInterval` 30 s on Usage, 60 s on
  credits, 5 min on keys. `refetchOnWindowFocus: true`. `staleTime` ~5 min on per-generation hydration.
  **Keep previous data visible on failure** — never blank a screen; show a one-line strip.
  `[product-ux §6.2] [prior-art §3.4]`
- **Client state:** `zustand@5.0.15` — theme, date range, selected filters, credential tier.
  **No `persist` middleware on any slice that could hold a token.**
- **Schemas:** `zod@4.6.5` at the network boundary. **Analytics rows are `Record<string,
  string | number | null>` and cannot be schema-typed** — coerce with `num()`.
- **Hydration concurrency cap** 3–5 with a queue; do not fan out N parallel `/generation` calls on a
  list render. Back off on 429. `[activity-generation §10.2]`

### 5.4 Peer risks and traps to encode now

| Risk | Rule |
|---|---|
| `react-native-reanimated@4.5.1` | Optionally bump to **`4.5.5`** — last patch of the 4.5 line, keeps `worklets` at `0.10.x`/`0.11.x` so the `0.10.1` pin resolves. **Do not jump to 4.6/4.7**: they force a `react-native-worklets` major bump (0.12/0.13). `[charts §2.3]` |
| Babel plugin | It is **`react-native-worklets/plugin`**, not `react-native-reanimated/plugin`, and must be **last**. Expo SDK 50+ already includes it — any CI grep for the old name is wrong. |
| New Architecture | SDK 55+ is New-Arch-only and **cannot be disabled** — `"newArchEnabled": true` in `app.json` is dead config. `react-native-screens@4.25+` no longer supports legacy arch. |
| `transformIgnorePatterns` | `nodeLinker: hoisted` is pinned in `pnpm-workspace.yaml`, so the current npm-style pattern works. **Make it linker-proof anyway** by adding the `.pnpm` alternative: `node_modules/(?!(.pnpm\|react-native\|@react-native\|@react-native-community\|expo\|@expo\|@expo-google-fonts\|react-navigation\|@react-navigation\|@sentry/react-native\|native-base\|standard-navigation\|react-native-svg\|react-native-reanimated\|react-native-worklets))` and **keep both do-not-transform lines.** `[expo-ecosystem §8.4]` |
| RNTL 14 | `render()` is **async** — `await render(...)`; `fireEvent`/`rerender`/`unmount` return Promises. **`expo-router/testing-library` is broken against it**: `expect(screen).toHavePathname()` and `testRouter.*` throw. Use `const r = await renderRouter(...); expect(r).toHavePathname('/x')`. `renderRouter` never restores fake timers — call `jest.useRealTimers()` in `afterEach`. `[expo-ecosystem §8.2, §8.3]` |
| SVG props vs styles | `cx`, `r`, `d`, `fill` are **props** — animate via `useAnimatedProps`, not `useAnimatedStyle`. `<Stop>` children cannot be animated; use Reanimated's `gradient={[…]}` prop. `transform: [{translateX}]` is **deprecated since 4.4.0** — use the flat form. `[charts §2.5, §2.1] [product-ux §7.3]` |
| RN 0.86 is out of active development | The RN docs banner for 0.86 says to see 0.87. Not a blocker; make the decision deliberately rather than by drift. `[product-ux App. note]` |
| Variable fonts | **Not supported on native in SDK 57**, and `fontVariationSettings` needs RN 0.88. Ship static OTF cuts, or — per §6.2 — use the system font and ship no font files at all. |
| `@expo/ui` | Undocumented; iOS-only for `swift-ui`. Expect `.ios/.android/.web` trios. Its `Chart` has **no `accessibilityLabel` prop** — wrap it. |

### 5.5 Existing-code defects to fix before building on top

| File | Defect | Fix |
|---|---|---|
| `src/lib/api/openrouter.ts` `fetchModel` | Calls **`/models/{author}/{slug}`** (plural) → **404 live** | **`/model/{author}/{slug}`** (singular). The plural form is only correct for `/endpoints`. `[model-catalog §1]` |
| `src/lib/api/openrouter.ts` `KeyMutationInput` | Sends **`include_usage`** and **`blocked`** — **neither field exists** | `include_byok_in_limit` and **`disabled`**. These are the exact names the auth doc names as corrections. `[auth-keys-oauth §11]` |
| `src/lib/storage/vault.ts` `saveCredential` | `setItemAsync(SECRET_KEY, secret)` with **no options**; the `SecureStoreLike` signature has no options param at all | Add `{ keychainService, keychainAccessible: WHEN_UNLOCKED_THIS_DEVICE_ONLY }` per §4.3 |
| `src/lib/analytics/rows.ts` `findBucketColumn` | Probes only `date__` and `date` | Also probe **`created_at__<granularity>`** `[user-statistics §2.2]` |
| `src/lib/api/capabilities.ts` `CREDITS_URL` | `https://openrouter.ai/credits` 308-redirects | Use `https://openrouter.ai/settings/credits` |
| `jest.setup.ts` | Mocks `getAllKeysAsync`, which does not exist | Delete it — it lets a typo ship |
| `src/theme/tokens.ts` | Light accent `#627406` conflicts with the design-system source (§6.1) | Change to **`#5C7500`** |
| `src/app/` | Only `_layout.tsx` + `(tabs)/_layout.tsx` exist; all five tab routes are missing | Build them (§7) |

---

## 6. Design system decisions

Source: `[product-ux §3–§5]` unless noted. **Every hex below was computed and contrast-verified
(`verified-computed`), not eyeballed.** Contrast gates from Apple HIG Accessibility: text ≤17 pt
**4.5:1**, text ≥18 pt **3:1**, any bold **3:1**, default control **44×44 pt**, minimum control
**28×28 pt**, **minimum type size 11 pt**, max text enlargement 200 %.

### 6.1 Colour — dark theme

| Token | Hex | vs `#03080A` |
|---|---|---|
| `background` | `#03080A` | — |
| `surface-0` (chrome) | `#050A0D` | 1.01 |
| `surface-1` (**card**) | `#080D0F` | 1.03 |
| `surface-2` (elevated) | `#0E1519` | 1.09 |
| `surface-3` (highest) | `#161F24` | 1.20 |
| `surface-sunken` (darker than bg) | `#010507` | 1.02 |
| `border-subtle` | `#121A1E` | 1.14 |
| `border-default` | `#1B252A` | 1.29 |
| `border-strong` | `#2A363C` | 1.62 |
| `separator` | `#0F171A` | 1.11 |
| `text-primary` | `#DFE1E2` | **15.35** |
| `text-secondary` | `#9BA3A7` | **7.85** |
| `text-tertiary` | `#788186` | **5.07** |
| `text-disabled` | `#525B60` | 2.90 *(exempt: inactive UI)* |
| `accent` | **`#C8FF00`** | **17.03** |
| `accent-hover` | `#D6FF66` | 17.60 |
| `accent-pressed` | `#A6D400` | 11.54 |
| `accent-container` | `#1C2708` | 1.29 |
| `on-accent` | `#03080A` | 17.03 |
| `accent-subtle` | `#151D06` | — |

**The surface ladder is monotonic and subtle by construction** — adjacent steps sit between 1.01 and
1.10, the band where a surface reads as "a layer" without reading as a card floating in space. Above
~1.3 per step it looks like a stack of stickers.

### 6.2 Colour — light theme

| Token | Hex | vs `#FCFCFE` |
|---|---|---|
| `background` | `#FCFCFE` | — |
| `surface-0` | `#F7F7F9` | 1.04 |
| `surface-1` (card) | `#FFFFFF` | 1.02 |
| `surface-2` | `#F4F4F5` | 1.07 |
| `surface-3` | `#E7E7EB` | 1.15 |
| `surface-sunken` | `#F0F0F3` | 1.11 |
| `border-subtle` | `#E4E4E7` | 1.24 |
| `border-default` | `#D4D4D8` | 1.44 |
| `border-strong` | `#A1A1AA` | 2.50 |
| `separator` | `#ECECEF` | 1.15 |
| `text-primary` | `#09090B` | **19.42** |
| `text-secondary` | `#52525B` | **7.54** |
| `text-tertiary` | `#6B7280` | **4.72** |
| `text-disabled` | `#9CA3AF` | 2.48 *(exempt)* |
| **`accent`** | **`#5C7500`** | **5.12** |
| `accent-hover` *(fill only, never text)* | `#6E8A00` | 3.87 |
| `accent-pressed` | `#465C00` | 7.34 |
| `accent-container` | `#E9EFD0` | 1.16 |
| `on-accent` | **`#FFFFFF`** | **5.12** |
| `accent-subtle` | `#F1F5E4` | — |

> #### ⚠ RESOLVED CONFLICT — three light-accent values exist across the sources
> - `[product-ux §5.3]` → **`#5C7500`** (OKLCH L 0.523, C 0.129, H 124), 5.12:1 — **with a full
>   6-step accent ramp anchored on it** and an `accent-container`/`on-container` pair.
> - `[charts §5a]` → `#5A7403`, 5.21:1 — one value, no ramp.
> - `src/theme/tokens.ts` (shipped) → `#627406`, 5.10:1.
>
> **All three measure within 0.11 of each other on contrast** (recomputed 2026-09-28), so this is a
> hue-consistency decision, not a legibility one. **`#5C7500` is canonical** — it is the designated
> design-system source, it is the darkest of the three against the near-black text ground
> (3.79:1 on `#09090B`, best of the three), and it is the only one with a documented ramp.
> **`src/theme/tokens.ts` must be changed from `#627406` → `#5C7500`** (and `accentPressed`
> `#4E5D05` → `#465C00`).
>
> **`on-accent` is theme-opposed and that is not a typo.** Dark: `#C8FF00` + `#03080A` = 17.03:1.
> Light: `#5C7500` + `#FFFFFF` = 5.12:1. Setting light `on-accent` to `#09090B` measures only
> **3.79:1 — a fail.** White it is.
>
> **OpenRouter's web light primary is `#7624F4` (violet) and this app does not use it.** Chartreuse
> is the brand; violet is the exact hue that makes a dashboard read as generic AI output. Violet is
> kept only as the **diverging negative pole** (§6.5).

### 6.3 Semantic colours — theme-panged, with the proof they must be

A single hex clearing 4.5:1 on **both** `#03080A` (relLum 0.0027) and `#FCFCFE` (relLum 0.9736) must
sit in a relative-luminance window of **0.1775–0.1872** — a ~5 % band. Four saturated hues in that band
all collapse to the same muddy olive. **Two sets, one per theme, both verified:**

| Role | Dark | on `#03080A` | Light | on `#FCFCFE` |
|---|---|---|---|---|
| `success` | `#3DD68C` | **10.73** | `#0F7A3D` | **5.29** |
| `warning` | `#F5B942` | **11.41** | `#8A5A00` | **5.78** |
| `danger` | `#FF7A7A` | **7.97** | `#C81E1E` | **5.60** |
| `info` | `#6BC8F5` | **10.74** | `#0B62A8` | **6.16** |

`success`/`danger` double as delta-up/delta-down **text**. `warning` is reserved for quota
thresholds. `info` is reserved for "this needs a Management key" and other neutral explanations.
**None is ever a chart series colour.** **Never colour alone** — every semantic state ships an icon
+ a text label (WCAG 1.4.1).

### 6.4 Chart surfaces and the categorical series palette

| Role | Dark | Light |
|---|---|---|
| Chart surface | `#0B1114` | `#FFFFFF` |
| Page plane behind the chart | `#03080A` | `#FCFCFE` |
| Gridline | `#162126` | `#ECECEF` |
| Baseline / zero line | `#5C6E75` | `#8E8E96` |
| Axis label ink | `#788186` | `#6B7280` |
| Crosshair | `#DFE1E2` @ 40 % | `#09090B` @ 24 % |

The chart surface is deliberately **one step off the card** (`#0B1114` vs `#080D0F`) so a chart
reads as an inset well, not a flat rectangle painted on a card.

**Categorical series — one hue order, both themes, so a series keeps its identity across a theme
switch ("colour follows the entity, never its rank"):**

| Slot | Hue | Dark | Light |
|---|---|---|---|
| 1 | **chartreuse (brand)** | `#C8FF00` | `#769800` |
| 2 | blue | `#3492ff` | `#0077e8` |
| 3 | magenta | `#ff2492` | `#dc007a` |
| 4 | orange | `#e06d00` | `#bd5b00` |
| 5 | teal | `#00a99b` | `#008e82` |
| 6 | red | `#ff3f44` | `#e50025` |
| 7 | violet | `#b461ff` | `#a517ff` |
| 8 | emerald | `#00af50` | `#009342` |

Validated against the dataviz skill's own `validate_palette.js` on the app's real surfaces: **light
mode passes every gate**; dark mode passes everything except one **deliberate, documented** deviation —
`#C8FF00` sits at OKLCH L 0.928, above the dark band ceiling of 0.67, at 16.08:1 on `#0B1114`. On a
surface twenty times darker than the reference palette's, that is the most legible thing on screen,
not a glare risk. **Shipping it.** A band-clean drop-in is `#7B9E00` (L 0.665, 6.10:1) if a
validator-clean set is ever needed.

**Sequential ramp (chartreuse, one hue, monotone lightness)** — dark `#16200A #28390E #3E5912 #5A7D16
#7B9E00 #A6D400 #C8FF00`; light `#EEF4DA #DEEAB8 #C7DA8C #A8C45C #86A92E #5C7500 #3B4C00`. Sequential
encoding may use the full 1→7 range; **ordinal encoding must start at step 4 dark / step 5 light** so
the step nearest the surface still clears 2:1.

**Diverging pair:** **chartreuse ↔ violet** with a neutral grey midpoint (`#E4E4E7` light / `#2A363C`
dark). Measured CVD ΔE 45.9 dark / 34.9 light — the safest pair in the system. **Rejected:**
chartreuse↔red (light CVD ΔE **3.7**, a hard fail) and chartreuse↔orange (4.3, fail).

**Rules that come with the palette:** assign slots in fixed order, **never cycle** — a 9th series
folds into an explicit **"Other"** row in `text-tertiary`, not a generated 9th hue. **All-pairs forms
(scatter, bubble) cap at 3 series.** A legend is present for ≥ 2 series; ≤ 4 are **also**
direct-labelled. **Text wears text tokens, never the series colour.** Every chart has a table view.

**Typeface:** system sans only — SF Pro on iOS, Roboto on Android. **No custom font.** The product-UX
doc's "brand stack is Geist" assumption is dropped: the ecosystem doc confirms the system faces ship
`tabular-nums`, variable fonts are **unsupported on native in SDK 57**, and shipping Geist on
Android is the #1 "this is an iOS port" tell. `[expo-ecosystem §12] [product-ux §2.2, §3.2]`

### 6.5 Type scale — 11 tokens, `lineHeight` set on every one

| Token | size | lineHeight | weight | letterSpacing | Use |
|---|---|---|---|---|---|
| `display` | 34 | 41 | 700 | `+0.40` | **The one hero number per screen.** Never two. |
| `title1` | 28 | 34 | 700 | `+0.38` | Screen title |
| `title2` | 22 | 28 | 700 | `+0.26` | Section header; sheet large title |
| `title3` | 20 | 25 | 600 | `−0.45` | Card title |
| `headline` | 17 | 22 | 600 | `−0.43` | Row emphasis; stat-tile value column |
| `body` | 17 | 22 | 400 | `−0.43` | Default prose |
| `callout` | 16 | 21 | 400 | `−0.31` | Long-form secondary; sheet body |
| `bodyDense` | 15 | 20 | 400 | `−0.23` | **The workhorse** — every table row, log cell, model row |
| `footnote` | 13 | 18 | 400 | `−0.08` | Helper text; the "updated 4m ago" line |
| `caption` | 12 | 16 | 400 | `0` | Axis ticks, column headers, timestamps |
| `micro` | 11 | 13 | 600 | `+0.06` | **Uppercase eyebrows only** |

**Nothing below 11 pt** (HIG minimum). Android: `includeFontPadding: false` **only** on `caption` and
`micro`.

**Tabular numerals — the load-bearing decision.** `fontVariant: ['tabular-nums']` is a first-class
RN 0.86 style prop (no platform badge) flowing through Fabric's `BaseTextProps`; it is **implemented
on Android** via `Paint.setFontFeatureSettings` mapping to OpenType `'tnum'`, verified in
`ReactTypefaceUtils.kt` at v0.86.3. `[expo-ecosystem §12.3]`

- **`tabular-nums`:** every column of money, token counts, chart axis ticks, the scrubber tooltip
  value, diff pills.
- **`proportional-nums`:** the **hero number**, stat-tile values, the donut centre value, and inline
  prose with a number. **This is deliberate and is the opposite of instinct** — tabular figures are
  visibly narrower per digit, which makes a 34 pt hero look gappy and cheap.

**Money formatting — one `formatMoney()`, snapshot-tested, never `toFixed()` in a component:**

| Input | Output |
|---|---|
| `0.0004` | `<$0.01` (never `$0.00` for a real spend) |
| `0.4821` | `$0.4821` (4 dp — sub-cent is where LLM pricing lives) |
| `12.3456` | `$12.35` |
| `1000` | `$1K` |
| `1284.3917` | `$1.28K` |
| `1284000` | `$1.28M` |
| axis ticks | **1 sig fig above the max**: `$0 / $2.5K / $5K` — never `$0 / $2,500 / $5,000` |

`—` for null/NaN, `proportional-nums` for hero, `tabular-nums` for everything in a column.

### 6.6 Spacing, radius, elevation

`spacing: 0, 2, 4, 8, 12, 16, 20, 24, 32, 40, 48, 64` — 4 pt base. Screen gutter 16, card padding
12 (dense) / 16 (KPI), between list rows 0 (rows use padding, not margins), chart plot inset left 12
/ bottom 8, between sections 32, min gap between bezeled controls 12, between un-bezeled 24.
`radius: 0, 4, 8, 12, 16, 20, 28, 999` — **chart data-ends 4, cards/containers 16, KPI/chart
container 20, sheet top corners 28, tooltip 8, pill 999.** A near-superset of M3's shape scale
(`4/8/12/16/24`), so Android muscle memory is almost right.

**Elevation — three mechanisms, one per platform:**

| Level | iOS | Android |
|---|---|---|
| 0 flush | `surface-1`, no border | `surface-1` |
| 1 card | `surface-1` + `border-subtle` 1px + `shadow-1` | `surface-1` + `border-subtle` 1px, **no shadow** |
| 2 popover/menu | `surface-2` + `shadow-2` + `border-default` | `surface-3` + tonal elevation, no shadow |
| 3 sheet | `surface-1` body + glass header + `shadow-3` | `surface-2` + scrim `rgba(0,0,0,0.32)` + `shadow-3` |
| sunken | `surface-sunken` + inset hairline | same |

`shadow-1: offsetY 1, radius 2, #00000014` · `shadow-2: offsetY 4, radius 12, #00000024` ·
`shadow-3: offsetY 12, radius 28, #00000038`. **Never combine a shadow with a blur.** Dark-theme
separators are **lighter** than the surface, never darker — that is why the tokens are opaque hexes
rather than alphas. List separators are **inset** to the text start (`marginLeft: 16`) — full-bleed
separators are the strongest "web page squeezed into a phone" signal there is.

### 6.7 Glass — exactly three surfaces, and the Android rules

Apple: *"Don't use Liquid Glass in the content layer."* · *"Use Liquid Glass effects sparingly."*
Glass is a **functional layer for controls and navigation that floats above content.**

| # | Surface | Variant | Note |
|---|---|---|---|
| 1 | **Floating tab bar** | `regular`, `isInteractive`, **no tint** | HIG names tab bars explicitly. Tint only the *selected* icon, in `text-primary`. |
| 2 | **Transient sheet header** | `regular`, `isInteractive` on the drag handle only | Title + Cancel/Done |
| 3 | **Chart scrubber tooltip** | `regular` (light) / `clear` (dark) | The one carve-out Apple names: a transient, activated, in-content-layer control |

**A build review that finds a fourth glass surface should reject the PR.** Not on cards, not on the
whole sheet body, not on buttons, not on section headers, list rows, avatars, badges, the segmented
control, or the search field. **Not on anything that is not touch-driven** — a static glass card is
just a blurry rectangle.

**Implementation rules that will otherwise break silently:**
- **Gate on `isGlassEffectAPIAvailable()`** — some iOS 26 betas crash without it.
- **Pair with `AccessibilityInfo.isReduceTransparencyEnabled()`** — `isLiquidGlassAvailable()` can be
  `true` with Reduce Transparency on, and the fallback must then be an opaque `surface-2` +
  `border-subtle`, **not** just a blur.
- **Never set `opacity: 0` on a `GlassView` or any ancestor** — it kills the effect entirely. Use
  `glassEffectStyle={{ style, animate: true, animationDuration }}`.
- **`borderRadius` is a *style* prop on `GlassView`, not a `cornerRadius` prop.**
- **Android: render the `BlurTargetView`/`BlurView` AFTER the `FlatList`.** *"The blur effect does not
  update when `BlurView` is rendered before dynamic content."* A silent, ship-it-broken bug in an
  analytics app. Set `blurMethod="dimezisBlurViewSdk31Plus"`; it degrades to `'none'` below API 31,
  in which case ship an **opaque `surface-2` bar** rather than a janky blur. **No value renders the
  blur alone — every tint adds a colour layer, so a fallback colour is mandatory.**
- `expo-glass-effect` is **Apple-only**; its non-iOS build is literally `<View {...props} />`.

### 6.8 Motion — four meaningful animations, and one accessibility trap

**Ship exactly four:** chart data crossfade (150 ms opacity, **not** a path morph), scrubber tooltip
follow (1:1, no spring), sheet present (`translateY` 24→0 + opacity, spring), row reorder
(`LinearTransition`). **Everything else is a 120 ms opacity fade or nothing.**

```
duration:  instant 0 · fast 120 · base 200 · slow 320 · deliberate 480
easing:    standard bezier(0.32,0.72,0,1) · emphasized bezier(0.2,0,0,1) · exit bezier(0.4,0,1,1)
charts:    one curve app-wide, Easing.bezier(0.22,1,0.36,1) — 420ms grow, 520ms donut,
           900ms draw-on, 240ms sparkline, 180ms cross-fade
```

**The trap:** `useReducedMotion()` *"doesn't cause your components to rerender"* when the setting
changes. A user who enables Reduce Motion mid-session keeps getting animations until they relaunch.
**You must also subscribe to `AccessibilityInfo.addEventListener('reduceMotionChanged', …)`.**

**What "reduced motion" means here — it is not "turn everything off":** chart swap becomes instant;
sheet present drops the translate but keeps the scrim; row reorder becomes instant **plus a 1-frame
`accent` left-edge flash** so the change stays perceivable; skeleton pulse becomes a static 0.5; the
**scrubber still follows the finger** (it is direct manipulation — removing it breaks the
interaction); ripple and glass squish **stay** (haptics and ripple are the non-motion channel).

`<ReducedMotionConfig mode={ReduceMotion.System}>` at the root. **Never `ReduceMotion.Never`** — that
is a direct accessibility violation.

### 6.9 Loading, empty, error, stale, partial

| State | Component | Copy |
|---|---|---|
| First load | **Skeleton** shaped like the real content at the real height | — (never a centred spinner) |
| Refresh with data on screen | **2 px `accent` line pinned to the top inset edge.** No blocking UI | — |
| Pull-to-refresh | `RefreshControl`, `tintColor={textTertiary}` (**never the accent**), `title="Updated 3m ago"` | — |
| Empty — never populated | Icon 28 px + `title3` + `callout` + one primary action | **What's missing**, then **how to make it appear.** Never "No data." |
| Empty — filtered to zero | Inline `footnote` + "Clear filters". No icon, no card | "No models match these filters." |
| Error — first load | `danger` icon + `title3` + `callout` naming the **actual cause** + one filled retry | "Couldn't load your activity." |
| Error — refresh failed, cache valid | **1-line `footnote` strip above the content. Do not replace the data.** | "Couldn't refresh · showing data from 4m ago" |
| Stale | `footnote` under the screen title, **not dismissible**; switches to `warning` past 15 min | "Updated 4m ago" |
| Offline | One-line strip **replacing** the "Updated…" line, not stacking on it | "Offline · showing data from 4m ago" |
| Partial | Render what loaded, mark the gap **inline**, never a modal | "4 models failed to load · Retry" |
| **403 from a regular key** | **Not an error — an onboarding state.** A full-width explanatory card with a docs link | **"Usage analytics needs a management key."** + [Create a management key] [Paste a different key] |

**Skeleton height = real height, always.** A skeleton of a different size than its content is worse
than a spinner, because you promised a layout and then broke the promise.

**Haptics — a four-event allowlist:** `selectionAsync()` on segment/time-range change and on each
scrubber index change; `impactAsync(Light)` once at the pull-to-refresh threshold;
`impactAsync(Medium)` on sheet-dismiss commit; `notificationAsync(Success/Warning/Error)` on primary
action success, destructive confirm, and network failure. **Never** on tab switches, scrolling, list
cells, chart animations, or Android keyboard input. Haptics are best-effort (iOS Taptic is a no-op in
Low Power Mode) — **never make them the only channel for information.**

---

## 7. Screen inventory

### 7.1 Navigation tree

```
src/app/
  _layout.tsx                       root Stack · providers · <ThemeProvider value={DarkTheme}>
                                     · <ReducedMotionConfig mode={ReduceMotion.System}>
  (tabs)/
    _layout.tsx                     NativeTabs (5 — Android max) · _layout.web.tsx (expo-router/ui)
    index.tsx                       Overview      sf=house.fill        md=home
    usage.tsx                       Usage         sf=chart.bar.fill    md=bar_chart
    models.tsx                      Models        sf=cube.fill         md=inventory_2
    keys.tsx                        Keys          sf=key.fill          md=key
    settings.tsx                    Settings      sf=gearshape.fill    md=settings
                                     ⚠ NEVER `gear.fill` — that symbol does not exist
  usage/
    table.tsx                       ?view=table — the mandatory table twin of the spend chart
  models/[id].tsx                   model detail + provider table  (or ?model=<id> to avoid
                                     generateStaticParams under static web export)
  generation/[id].tsx               per-generation detail
  (auth)/                           Stack.Protected { guard } — sign-in / key-entry
  +not-found.tsx                    export { Unmatched } from 'expo-router'
```

`Stack.Protected` takes **`guard` only** in SDK 57 — there is no `redirectTo`. Nest a second
`Stack.Protected` for the vault. 5 tabs is the Android ceiling, so **Credits and Analytics live
inside a stack on Usage, not as tabs.**

### 7.2 Screens, data, and the unavailable-data behaviour

Every screen is one of three states: **full** (Management key), **key-scoped** (regular key), or
**onboarding** (no key). The state is derived from `GET /api/v1/key` → `is_management_key`, never
discovered via a 403 mid-render.

**`(tabs)/index.tsx` — Overview**
- Full: balance hero (only place a balance number may appear, and only ever labelled with its
  Management-key provenance), `usage_daily` + delta vs yesterday, `limit_remaining` meter with
  `limit_reset` countdown, free-model counter, spend sparkline, top-3 models.
- Key-scoped: **no balance card at all.** This-key spend (`usage_daily` / `_weekly` / `_monthly`),
  cap meter, free-model counter, and a single line: *"Account balance and history need a Management
  key."* with a link.
- No key: the onboarding card from §4.2.
- **Never** label `limit_remaining` as "balance" — they are different quantities and conflating them
  is the failure mode the credits doc names explicitly.

**`(tabs)/usage.tsx` — Usage**
- One filter row above everything it scopes: presets **7 / 30 / 90 days** (30 = the `/activity`
  ceiling; 90 = the analytics ceiling) then custom. Every chart, stat, and table re-renders against
  the same slice, so the numbers always agree.
- Full: KPI row (spend, requests, tokens, cache hit rate), `AreaTimeSeries` of daily spend, ranked
  bars of top models, ranked bars of top providers, `DonutRing` of credits vs BYOK, plus a
  "Top N by key" section.
- Key-scoped: the whole analytics block is replaced by the Management-key onboarding card. **Do not
  render a chart frame with an empty state that implies zero data** — say what is missing and why.
- Empty: *"No requests in this period."* — and a distinct *"No spend recorded in this period."*
  Langfuse words these differently on purpose; conflating them misleads.

**`usage/table.tsx` — the table twin.** Every chart has one. A real navigable table of the *same*
query, `fontVariant: ['tabular-nums']`, `accessibilityRole="header"` on the header row, virtualised
past ~12 rows. This is the screen-reader path, the CVD path, the print path and the `forced-colors`
path at once — shipping it is what makes sub-3:1 palette slots legal.

**`models.tsx` + `models/[id]` — Models**
- Public, works with **any** key and with none. Fetch `/models?output_modalities=all` once
  (628 rows) and **filter client-side** — `/models/user` silently ignores every filter except
  `offset`, `limit`, `output_modalities`, so it can never back a search UI.
- Join `/models/user` on `id` for the user's **real** price; the public price is a list price that can
  overstate by ~4×.
- Detail: pricing with `overrides[]` resolved, context, and the provider table — **de-duplicated by
  `tag`**, because duplicate and even synthetic (`FakeProvider`) entries are real. `tag` is the slug
  you pass to `provider.order` / `only` / `ignore`; **never derive a slug from a display name.**
- Latency/throughput columns require an authenticated request (`perf_last_30m_by_workload` is `null`
  anonymously). Degrade to a "sign in to see live performance" row.
- ⚠ Detail route is **`/model/{author}/{slug}`** — singular.

**`keys.tsx` — Keys**
- Regular key: **this is the only fully functional screen**, and it should ship first. One card for
  the connected key: masked label, `usage` / `limit` / `limit_remaining`, `limit_reset` with a live
  countdown, `include_byok_in_limit`, `expires_at`, `free_model_daily_requests`. Plus a warning to set
  a limit, and a deep link to `https://openrouter.ai/keys/<hash>`.
- Management key: the full list from `GET /keys` — `name · masked label · used/limit · remaining ·
  reset · disabled chip` — with create / update / delete. **Create returns 201 and shows the plaintext
  key exactly once**, behind an explicit reveal action, with `preventScreenCaptureAsync()` on that
  one surface and `Clipboard.setStringAsync(v, {android:{isSensitive:true}})` + auto-clear if copied.
  Update field names are `name`, `limit`, `limit_reset`, **`disabled`**, `include_byok_in_limit`.
- No key: onboarding.
- ⚠ `GET /keys` is **offset-only** — there is no `limit` param and no documented page size. Treat the
  page size as 100 and say it is unverified.

**`generation/[id]` — Generation detail**
- Works with a **regular key** — one of only three such surfaces.
- Order: cost → tokens (prompt / completion / **reasoning**, with reasoning shown as a subset, never
  added) → latency → model/provider → `provider_responses[]` waterfall → prompt/completion.
- **`provider_responses` is `null` even in the spec's own example** — null-guard or `map()` crashes.
- Missing content from `/generation/content` is a **first-class state**, not an error: Input &
  Output Logging is off by default and there is no backfill.
- `upstream_inference_cost` is `0` or `null` on every non-BYOK request — render `—`, never `$0.00`.

**`settings.tsx` — Settings**
- Credential section: connected key, tier chip, **add a Management key** (Tier B, with the full
  §4.4 warning set), sign out, and the "uninstalling does not erase the key on iOS" reminder.
- Data & privacy: retention posture, the prompt/response disclosure, deep links to
  `openrouter.ai/settings/privacy`, `/settings/notifications`, `/settings/credits`.
- Every money action is a **`Linking.openURL`**. No purchase form, ever — there is no top-up API and
  `POST /credits/coinbase` is a permanent 410.
- App attribution status (`HTTP-Referer` / `X-OpenRouter-Title`) and the `X-OpenRouter-App-Visibility:
  hidden` toggle.

---

## 8. Risks and open questions

**Highest risk first.**

| # | Risk | Status | Action |
|---|---|---|---|
| **R1** | **The PKCE callback URL for a native app is unverified.** The spec documents https and localhost only; custom schemes are undocumented. `POST /auth/keys/code` is spec-only and **404 live**. | **unverified** | **Spike this before building anything else.** Implement a claimed HTTPS universal link and keep headless mode as the guaranteed path. `[auth-keys-oauth §14, §16.1]` |
| **R2** | **A Management key on a phone is a real security exposure**, and the product wants account analytics. | by design | Never ship one. Tier B is opt-in + warned + revocable. If the product later wants Tier B off-device, the only answer is a backend proxy. |
| **R3** | **`/credits` → `total_usage` sign convention is undocumented.** The spec example is positive (`25.75`); a negative wire value is representable and widely claimed. | **unverified** | Write `Math.abs(total_usage)` for *spend*. **Do not render a derived balance at all** until a live response pins the sign. `[credits-billing §2]` |
| **R4** | **No authenticated payload for `/activity`, `/analytics/*`, `/keys` was ever captured.** All examples are from the spec and the cookbook. | **secondary** | Re-validate `/analytics/query` against a real Management key before building the analytics screen. The `date__` vs `created_at__` prefix and the string-counts behaviour both come from prose. |
| **R5** | **`react-native-svg` `links.details` points at `canonical_slug`, but `fetchModel` in this repo uses the plural route and `id`.** | live-verified conflict | Fix the route to singular `/model/` (§5.5). For endpoints, follow `links.details` verbatim. `[model-catalog §2.6]` |
| **R6** | **`EndpointStatus` semantics are unpublished.** Enum `[0,-1,-2,-3,-5,-10]`, no legend. | **unverified** | Treat `0` as healthy, render any negative as "degraded". **No user-facing label per code.** `[model-catalog §7.2]` |
| **R7** | **`/organization/members` auth class conflicts between docs.** `auth-keys-oauth §5` and `credits-billing §1` list it as Management-only; `user-statistics §3.11` labels it INFER. | **conflict** | Assume **Management** (the authoritative management-keys route table is the newer, more specific source) and handle 403 as "not available". |
| **R8** | **`/api/v1/keys` page size is undocumented** (guide says "most recent 100", no `limit` param). | **unverified** | Treat 100 as the page size; do not build infinite scroll on it. |
| **R9** | **OAuth-minted keys have no documented `limit` or `expires_at` default.** The MCP flow shows 7 days / $10; the PKCE guide says nothing. | **unverified** | **Pass `limit`, `usage_limit_type`, and `expires_at` on the `/auth` URL** — they are documented optional params and are the only server-enforced cap available without a Management key. |
| **R10** | **"Connect" may be OpenRouter's first-party partner-key mechanism and would change the credential design.** Referenced exactly once; `/docs/connect` and four variants all 404. | **unverified** | **Ask OpenRouter.** This is the single highest-value open question for the product. `[credential-security §1.3, §12]` |
| **R11** | **Activity gap semantics** — is a missing day zero-spend or a break? | unresolved | Decide per chart: **spend → treat missing as zero; latency → break the path.** Never interpolate silently. `[charts §4d]` |
| **R12** | **No documented rate limit** for `/generation`, `/activity`, `/analytics/query`, or any catalog route. 429s carry `Retry-After`. | **unverified** | Generic exponential backoff on 5xx; concurrency-cap the `/generation` fan-out at 3–5. |
| **R13** | **RN `fetch` streaming support is inconsistent**; the spec calls the `X-Generation-Id` header unreliable to read mid-stream. | **unverified** | Capture the id from the **first parsed SSE chunk**; treat the header as best-effort. Use `XMLHttpRequest`/`react-native-sse`/`expo/fetch` for streaming. `[completion-errors §2.6] [user-statistics §7.2]` |
| **R14** | `ios.config.usesNonExemptEncryption` vs `ios.infoPlist.ITSAppUsesNonExemptEncryption` | **unverified** | Use the documented key; verify at prebuild. |
| **R15** | **RN 0.86 is out of active development** (0.87 is current). | verified | Make the upgrade call deliberately. |

---

## 9. Prior art takeaways

`[prior-art]` — nobody, official or community, has built a client whose primary job is "show me my
OpenRouter account." The niche is open; the patterns to copy are borrowed from adjacent products.

**Copy these:**

1. **Langfuse Pulse.** A compact outlier bar strip above the table, **above** the time series — the
   spike you are hunting is a tall bar, not a row you have to sort down to. Three decisions:
   **square-root height scale** (a linear scale flattens everything but the peak); **adaptive
   buckets** from 1 minute to 1 week so any range fills the strip; **empty buckets are gaps on the
   baseline**, not absent space. **And the touch carve-out: on touch devices a tap/drag *previews*
   the window with a pinned tooltip and an explicit "Explore this window" action — it does not
   mutate global filter state.** Never let a finger-down on a chart move the user.
2. **Langfuse facet counts.** Every filter chip carries its resulting row count, computed against
   the *active filters*, not just the range. On a phone where you cannot see the whole table, this
   is what makes a filter feel trustworthy.
3. **Helicone's graduated thresholds** (50 / 80 / 95 % of budget) and **`ai-usagebar`'s**
   97 %-crossing / 100 %-critical. Both proven. On mobile, the highest-retention feature in the
   category is a push notification at these thresholds.
4. **Helicone's cache-hit rate as a first-class headline metric** — *"73 % hit rate saving $1,247
   this month."* OpenRouter's own Activity Overview lists it beside total spend. Match it.
5. **OpenRouter's own Activity/Logs taxonomy is the UX contract.** Overview / Trends / Explore /
   Guardrails, and Generations / Upstream Requests / Sessions. *"Every tab shares the same date
   range and filter state."* Mirror it; inventing a new taxonomy will read as foreign.
6. **"Network failures keep the previous data visible"** (`ai-usagebar`) and the `joubin/
   openrouter_exporter` metric taxonomy — its `openrouter_key_*` / `openrouter_credits_*` /
   `openrouter_model_*` list is a de-facto community consensus on what an account dashboard must show.
7. **The mobile translation of "Explore":** four controls (metric · group by · top N · range), **not**
   a metric×dimension×filter×granularity form. `group_limit` is a desktop affordance.
8. **The key row anatomy:** `name · masked key · used/limit · remaining · reset day · status chip`.
9. **Burn-down projection** — *"at this rate you run out in N days."* No competitor does it, it is
   derivable from `usage_daily` + `limit_remaining`, and it is the most useful single derived number
   on the Overview screen.
10. **Deep links by key hash** — `https://openrouter.ai/keys/<sha256hex>` and
    `/logs?api_key_hash=<hex>`. Officially documented, work only for the signed-in owner, and are
    the only sanctioned escape hatch to the web dashboard.
11. **`@openrouter/sdk@1.3.33`** has real `credits`, `analytics`, `apikeys`, `generations`, and
    `oauth` clients. It is **ESM-only and lists no React Native support** (`RUNTIMES.md` enumerates
    browsers, Node, Bun, Deno). It only needs `fetch`, `ReadableStream`, and async iterators, all of
    which modern RN provides. **Use it for types; keep a thin `fetch` layer for what it does not
    cover, and budget for a `crypto.subtle` polyfill.**
12. **All API Hub** (4,892 ★) — the closest existing thing to an OpenRouter account manager. Its four
    screens are the right IA: account/balance list, spend-over-time + per-model breakdown, **price
    comparison across providers**, key validity check. **The price-comparison screen is the steal** —
    `/models` already returns per-provider pricing and no existing OpenRouter client uses it.
13. **`openrouter-costs-visualizer`** (180 ★) — "duplicates removed" and "files never leave the
    machine" are both explicit features. That is the local-cache-and-show-nothing-leaves posture.

**Avoid:**

- ❌ **Do not ship a wide analytics table.** `/analytics/query` returns one column per dimension
  value on a time bucket — it will overflow a phone. **Pivot to a ranked list with an inline bar.**
- ❌ **Do not show a single "Usage" number.** Every reference dashboard shows spend, requests, tokens
  and a derived rate as separate headline cards. A lone total is the amateur failure mode.
- ❌ **Do not recompute cost client-side** from `/models` pricing.
- ❌ **Do not treat "no rows" and "no metric" as the same empty state** (Langfuse words them
  differently on purpose).
- ❌ **Do not assume a non-management key** — it is the most common first-run state, and it has to be
  designed deliberately, not survived.

---

## 10. Anti-goals — what a reviewer must reject

Fabrications. Each of these is a plausible-looking thing a generative build produces, and each is
**false against the live API**:

| # | Reject | Why |
|---|---|---|
| **A1** | `include_usage` as a key field | **Does not exist.** It appears exactly once in the entire doc corpus and is an unrelated deprecated *chat-completions* parameter. The only boolean limit knob is `include_byok_in_limit`. `[auth-keys-oauth §11]` |
| **A2** | `blocked` as a key field | **Does not exist.** It is **`disabled`** (`boolean`), set via `PATCH`. `[auth-keys-oauth §11]` |
| **A3** | `PUT /api/v1/keys/{key_id}` | It is **`PATCH /api/v1/keys/{hash}`**. The path param is `hash`; there is no `key_id` and no `PUT` in the spec. |
| **A4** | `GET /api/v1/user` or `/user/statistics` | **404**, and `/user/statistics` is absent from the spec and from the 4.8 MB corpus. Its `usage` / `rank` / `token_usage` fields belong to a **removed** endpoint. If a legacy type in this repo references them, delete it. |
| **A5** | Any `/api/v1/activity` field outside the 11 (`id`, `total_tokens`, `app_url`, `api_key_id`, `created_at`, `throughput`, `is_moderation`, `usage_cost`, a `start,end` date range, a `per_request` mode, pagination) | **None exist.** `/activity` takes exactly **5** query params and returns exactly **11** required fields. The legacy page `/docs/api-reference/activity` is a 404. |
| **A6** | `alternatives[]` on a generation | **Replaced** by `provider_responses[]`. Zero occurrences in the docs. |
| **A7** | `is_queued`, `settings`, `prompt`, `response`, `output[]`, `error` on `GET /generation` | **All gone.** Content moved to `/generation/content`. |
| **A8** | An **account-wide error rate** metric | **No such metric or dimension exists** in `/analytics/meta`. Only `finish_reason` (31-day) as a dimension. Any rendered "error rate" over the account is fabricated. |
| **A9** | A **p95 latency** metric | The published set is `avg` / `p50` / **`p90`** / `p99`. Do not relabel p90 as p95. |
| **A10** | A **"Balance" screen** backed by `/api/v1/key` | There is **no balance field on `/key`.** `limit_remaining` is this key's cap, not the account's wallet. Labeling it "balance" is the specific lie the credits doc names. |
| **A11** | A **credit-purchase / top-up form** | No purchase API exists. `POST /credits/coinbase` is a **permanent 410**. Every money action is `Linking.openURL('https://openrouter.ai/settings/credits')`. |
| **A12** | A **request-history list** from the API | No list endpoint exists. Only ids the app captured itself or the user pasted. |
| **A13** | A **management key compiled in**, in `expo.extra`, or in an `EXPO_PUBLIC_*` var | Hard prohibition. It is account-takeover-equivalent. |
| **A14** | `SecureStore.getAllKeysAsync` | Does not exist in SDK 57. |
| **A15** | `expo-router/native-tabs`, `Stack.Group`, `Stack.Protected`'s `redirectTo`, `fontVariationSettings`, a native variable font, `gear.fill` | All SDK 58+, removed, or non-existent. SDK 57 is the target. |
| **A16** | Glass on cards / a 4th glass surface / glass on every button | *"Don't use Liquid Glass in the content layer."* Exactly three glass surfaces. |
| **A17** | A success toast, count-up numbers, a centred spinner, a gradient-everything screen, ghost-button soup, vague copy ("Something went wrong") | The five anti-generic rules. A row flashes; numbers render instantly; skeletons are shaped like the content; one gradient in the app; one primary button per screen; every error names its cause and next action. |
| **A18** | A dual-axis chart (tokens left, dollars right) | *"The #1 chart mistake."* Two charts, or index both to 100 — with real values in the table view. |
| **A19** | A hardcoded metric/dimension list | `/analytics/meta` is canonical. Metrics evolve; drive the picker from it. |
| **A20** | Treating a **null** as **0** | *"A null or omitted quantity is unavailable, not zero."* Render `—`. Applies to `provider_responses`, `upstream_inference_cost`, `cache_discount`, unused `usage_*` components, and `server_tool_cost` absent. |

---

### Build order (dependency-corrected from `[product-ux §11]`)

1. `src/theme/tokens.ts` — **every** hex/radius/duration, with a `__DEV__` loop that recomputes WCAG
   contrast for all ~30 text/semantic pairs and `console.error`s on any pair below its gate. Change
   the light accent to `#5C7500` (§6.2).
2. Fix the five code defects in §5.5 — they are cheap now and expensive later.
3. `Typography.tsx` — 11 styles + `tabular`/`proportional`, `lineHeight` on every one.
4. `GlassSurface.tsx` — `isGlassEffectAPIAvailable()` gate, `isReduceTransparencyEnabled()` fallback,
   `BlurTargetView`-last ordering.
5. `MotionPreference.tsx` — mount at the root, before anything animates.
6. `Skeleton` / `EmptyState` / `ErrorState` / `StaleNotice` — before any screen, so no screen invents
   its own.
7. `Money.ts` — the one formatter, snapshot-tested against the six bands in §6.5.
8. `ChartFrame.tsx` — the a11y summary node + the table-view route, on **every** chart, from day one.
   Retrofitting a table view onto eight charts is two days; building it in is two hours.
9. Screens in the order in §7. **Keys first** — it is the only fully functional screen for a regular
   key, and shipping it makes the product real before the Management-key question is settled.
