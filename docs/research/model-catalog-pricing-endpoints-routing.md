# OpenRouter — Model catalog, pricing, per-user metadata, endpoints, provider routing

Research date: **2026-09-28**. All payloads below were confirmed against the live API
(`https://openrouter.ai/api/v1/...`) unless explicitly marked otherwise.

Primary sources:
- https://openrouter.ai/docs/api/api-reference/models/list-all-models-and-their-properties
- https://openrouter.ai/docs/api/api-reference/models/get-a-model-by-its-slug
- https://openrouter.ai/docs/api/api-reference/models/get-total-count-of-available-models
- https://openrouter.ai/docs/api/api-reference/models/list-models-filtered-by-user-provider-preferences-privacy-settings-and-guardrails
- https://openrouter.ai/docs/api/api-reference/endpoints/list-all-endpoints-for-a-model
- https://openrouter.ai/docs/api/api-reference/providers/list-all-providers
- https://openrouter.ai/docs/guides/overview/models
- https://openrouter.ai/docs/guides/routing/model-variants/overview
- https://openrouter.ai/docs/guides/routing/provider-selection
- https://openrouter.ai/docs/guides/privacy/provider-logging
- https://openrouter.ai/docs/api_reference/limits

Markdown variants work at the `.md` suffix of any doc URL (e.g.
`https://openrouter.ai/docs/guides/overview/models.md`). The full index is at
https://openrouter.ai/docs/llms.txt and the whole corpus at
https://openrouter.ai/docs/llms-full.txt. The raw OpenAPI bundle is at
`https://openrouter.ai/openapi/openapi.yaml` (it is **not** valid YAML as served — column 7731
fails to parse — so parse the per-operation YAML out of the `.md` pages instead).

---

## 1. Endpoint inventory

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| GET | `/api/v1/models` | none (auth ignored) | Full catalog + server-side search/filter/sort |
| GET | `/api/v1/models/user` | **required** | Same models, scoped to this user's providers/privacy/guardrails |
| GET | `/api/v1/models/count` | none | `{data:{count}}`; honors **only** `output_modalities` |
| GET | `/api/v1/model/{author}/{slug}` | none | Single-model detail. **Singular `/model/`** |
| GET | `/api/v1/models/{author}/{slug}/endpoints` | none (auth enriches perf) | Per-provider endpoint list for one model |
| GET | `/api/v1/endpoints/zdr` | none | Flat list of every ZDR-eligible endpoint, all models |
| GET | `/api/v1/providers` | none | 110 providers: legal/ToS links, HQ, datacenters |
| GET | `/api/frontend/v1/all-providers` | none | **Undocumented frontend** endpoint, richer data-policy fields (see §9) |

> **The single biggest trap: the detail route is `/api/v1/model/{author}/{slug}` (singular
> `model`), not `/api/v1/models/...`.** `GET /api/v1/models/anthropic/claude-sonnet-4.5`
> returns `{"error":{"message":"Not Found","code":404}}`. Only the `/endpoints` sub-route uses
> the plural `models`. Verified live 2026-09-28.

There is **no** model search endpoint separate from `GET /models` (search is query params on it),
and **no** model metadata *update* endpoint — the catalog is entirely read-only to clients.

---

## 2. `GET /api/v1/models` (public)

```bash
curl -s https://openrouter.ai/api/v1/models | jq '.data[0]'
```

No auth required. **Sending an `Authorization` header changes nothing** — I diffed the full
authed vs anon responses and the diff was empty. Use `/models/user` for personalization.

Response envelope (schema `ModelsListResponse`):

```jsonc
{
  "data": [ /* Model[] */ ],
  "total_count": 458,          // total matching the query (not the page)
  "links": { "next": null }    // relative path, or null on last page
}
```

`links.next` is a **path, not a URL** — prefix the origin yourself:
`"/api/v1/models?q=claude&offset=3&limit=3"`.

### 2.1 The `Model` object

Field set confirmed by unioning keys across all 458 live entries and cross-checked against the
`Model` schema in the OpenAPI block of the docs page.

| Field | Type | Notes |
| --- | --- | --- |
| `id` | string | The routable permaslug, `"vendor/model"`. Use this for inference. |
| `canonical_slug` | string | May differ from `id`; used for aliases. See §2.4. |
| `hugging_face_id` | string \| null | `""` when absent (empty string, **not** null — live). |
| `name` | string | Display name, `"Anthropic: Claude Sonnet 4.5"`. |
| `created` | integer | Unix seconds. |
| `description` | string | Markdown, **truncated** (~200 chars + `"..."`). Not full text. |
| `context_length` | integer \| null | Max context in tokens. |
| `architecture` | object | See §2.2. |
| `pricing` | object | See §3. |
| `top_provider` | object | See §2.3. |
| `per_request_limits` | object \| null | `{prompt_tokens:number, completion_tokens:number}`. **`null` for all 458 live models.** |
| `supported_parameters` | string[] | 26-value enum, see §2.5. |
| `default_parameters` | object \| null | See §2.3. |
| `supported_voices` | string[] \| null | TTS voices. `null` for non-TTS. |
| `knowledge_cutoff` | string \| null | ISO 8601 `YYYY-MM-DD`. |
| `expiration_date` | string \| null | ISO 8601 `YYYY-MM-DD`; after this the model may be removed. |
| `links` | object | `{details: string}` — see the gotcha in §2.6. |
| `reasoning` | object \| null | See §2.7. |
| `benchmarks` | object | **Public list only** — see §2.8. |
| `alias_target` | object | **Public list only**, `~`-prefixed ids only — see §2.4. |

Required per the `Model` schema: `id, canonical_slug, name, created, pricing, context_length,
architecture, top_provider, per_request_limits, supported_parameters, default_parameters,
supported_voices, links`. Everything else is optional/nullable.

Real example (`anthropic/claude-sonnet-4.5`, from `/models/user`):

```json
{
  "id": "anthropic/claude-sonnet-4.5",
  "canonical_slug": "anthropic/claude-4.5-sonnet-20250929",
  "hugging_face_id": "",
  "name": "Anthropic: Claude Sonnet 4.5",
  "created": 1759161676,
  "description": "Claude Sonnet 4.5 is Anthropic’s most advanced Sonnet model to date, optimized for real-world agents and coding workflows. It delivers state-of-the-art performance on coding benchmarks such as SWE-bench Verified, with...",
  "context_length": 1000000,
  "architecture": {
    "modality": "text+image+file->text",
    "input_modalities": ["text", "image", "file"],
    "output_modalities": ["text"],
    "tokenizer": "Claude",
    "instruct_type": null
  },
  "pricing": {
    "prompt": "0.000003",
    "completion": "0.000015",
    "web_search": "0.01",
    "input_cache_read": "0.0000003",
    "input_cache_write": "0.00000375",
    "input_cache_write_1h": "0.000006",
    "overrides": [
      {
        "min_prompt_tokens": 200000,
        "prompt": "0.000006",
        "completion": "0.0000225",
        "input_cache_read": "0.0000006",
        "input_cache_write": "0.0000075",
        "input_cache_write_1h": "0.000012"
      }
    ]
  },
  "top_provider": { "context_length": 1000000, "max_completion_tokens": 64000, "is_moderated": true },
  "per_request_limits": null,
  "supported_parameters": ["include_reasoning","max_completion_tokens","max_tokens","reasoning","response_format","stop","structured_outputs","temperature","tool_choice","tools","top_k","top_p"],
  "default_parameters": {
    "temperature": 1, "top_p": 1, "top_k": null,
    "frequency_penalty": null, "presence_penalty": null, "repetition_penalty": null
  },
  "supported_voices": null,
  "knowledge_cutoff": "2025-01-31",
  "expiration_date": null,
  "links": { "details": "/api/v1/models/anthropic/claude-4.5-sonnet-20250929/endpoints" },
  "reasoning": { "mandatory": false }
}
```

### 2.2 `architecture`

- `modality`: string, `"<inputs>>-<outputs>"` joined by `+` and `->`, e.g.
  `"text+image+file+audio+video->text"`. Often `null` (schema allows it).
- `input_modalities`: `InputModality[]` — enum `["text","image","file","audio","video"]` (5).
- `output_modalities`: `OutputModality[]` — enum `["text","image","embeddings","audio","video","rerank","decisions","speech","transcription"]` (9).
- `tokenizer`: `ModelGroup | null` — enum of 20: `Router, Media, Other, GPT, Claude, Gemini,
  Gemma, Grok, Cohere, Nova, Qwen, Yi, DeepSeek, Mistral, Llama2, Llama3, Llama4, PaLM, RWKV, Qwen3`.
- `instruct_type`: enum of 22 + null: `none, airoboros, alpaca, alpaca-modif, chatml, claude,
  code-llama, gemma, llama2, llama3, mistral, nemotron, neural, openchat, phi3, rwkv, vicuna,
  zephyr, deepseek-r1, deepseek-r1.1, qwq, qwen3`.

### 2.3 `top_provider` and `default_parameters`

`top_provider` (schema `TopProviderInfo`) — the *top* provider, not an aggregate:

```jsonc
{ "context_length": 1000000, "max_completion_tokens": 64000, "is_moderated": true }
```

Only `is_moderated` is required; the other two are `integer | null` (routers/aggregators return
null, e.g. `typesafe/jev-router`). **`is_moderated` is provider-specific and can differ between
`/models` and `/models/user`** — `openai/gpt-6-astra` reports `true` publicly and `false` for my
key. Treat it as advisory, not a policy guarantee.

`default_parameters` (schema `DefaultParameters`, `additionalProperties: false`):
`temperature`, `top_p` (double|null), `top_k` (integer|null), `frequency_penalty`,
`presence_penalty`, `repetition_penalty` (double|null). The whole object can be `null`.

Input and output tokens **share** the context window — `max_completion_tokens` is a ceiling on
output, further limited by context remaining after the prompt. (models guide)

### 2.4 Aliases: `~` ids and `canonical_slug`

Entries whose `id` starts with `~` are rolling aliases (e.g. `~openai/gpt-astra-latest`). The
public list gives their target:

```json
{ "id": "~deepseek/deepseek-pro-latest",
  "alias_target": { "name": "DeepSeek: DeepSeek V4 Pro 0813", "slug": "deepseek/deepseek-v4-pro-0813" } }
```

18 live entries have `alias_target`. `alias_target.slug` matches the target row's `id`; the
target's `name` may not (e.g. "V4 Pro 0813" vs the id segment `v4-pro-0813`). The single-model
route also resolves aliases server-side, so `GET /api/v1/model/anthropic/claude-3-5-sonnet`
returns the canonical `anthropic/claude-3.5-sonnet` data.

### 2.5 `supported_parameters` enum (26)

`temperature, top_p, top_k, min_p, top_a, frequency_penalty, presence_penalty,
repetition_penalty, max_tokens, max_completion_tokens, logit_bias, logprobs, top_logprobs,
prediction, seed, response_format, structured_outputs, stop, tools, tool_choice,
parallel_tool_calls, include_reasoning, reasoning, reasoning_effort, web_search_options, verbosity`

### 2.6 `links.details` uses `canonical_slug`, not `id` — and the single-model route is `/model/`

For `anthropic/claude-sonnet-4.5`, `links.details` is
`/api/v1/models/anthropic/claude-4.5-sonnet-20250929/endpoints` (the canonical slug). Following
it works. But the *detail* route built from the same slug, `/api/v1/model/anthropic/claude-4.5-sonnet-20250929`,
**404s** — I confirmed both `/api/v1/model/<id>` and `/api/v1/model/<canonical_slug>` 404 for
Claude Sonnet 4.5, while `/api/v1/model/anthropic/claude-sonnet-4.5` (the `id`) returns 200. The
docs example for `links.details` is itself inconsistent (its own example has `id: "openai/gpt-4"`,
`canonical_slug: "openai/gpt-4"`, and `details: ".../gpt-5.4/endpoints"`).

**Client rule: use `id` for the single-model lookup; use `links.details` verbatim for endpoints.**

### 2.7 `reasoning` (schema `ModelReasoning`)

Omitted for non-reasoning models and dynamic routers. Fields:

- `mandatory` (bool) — when true, reasoning cannot be disabled and `effort:"none"` is rejected.
- `default_enabled` (bool) — default when the client doesn't set `reasoning.enabled`.
- `default_effort` (`ReasoningEffort`) — maps to `reasoning.effort`.
- `supported_efforts` (array|null) — descending effort order. `null` = no allowlist.
- `supports_max_tokens` (bool) — true when the model accepts `reasoning.max_tokens`.

`ReasoningEffort` enum: `["max","xhigh","high","medium","low","minimal","none", null]`.

Live examples show the shape varies a lot — some models declare only `{"mandatory": false}`:

```json
{ "id": "fireworks/ember-1",
  "reasoning": { "mandatory": false, "default_enabled": true,
                 "supported_efforts": ["max","high","low"], "default_effort": "max" } }
```

Treat every field except `mandatory` as optional.

### 2.8 `benchmarks` (public `/models` only)

Present only on evaluated models. Two independent keys, both may be present:

```json
"benchmarks": {
  "design_arena": [ { "arena": "models", "category": "website", "elo": 1385.2, "rank": 5, "win_rate": 62.5 } ],
  "artificial_analysis": { "intelligence_index": 37.3, "coding_index": null, "agentic_index": null }
}
```

Live counts across 458 text models: `design_arena` on 251, `artificial_analysis` on 189.
`arena` ∈ {`models`, `builders`, `agents`}; `category` is per-arena (observed: `3d, asciiart,
codecategories, dataviz, gamedev, svg, uicomponent, website, ...`). Rank is computed among models
listed on OpenRouter, not the full external leaderboard. Models with no data **omit the field
entirely** (not `null`). These same three AA indices back the `min_/max_intelligence_index`,
`min_/max_coding_index`, `min_/max_agentic_index` filters.

---

## 3. Pricing

### 3.1 Units: decimal **strings**, USD **per token**

Every scalar price is a JSON **string** in USD **per token** (schema `PublicPricing`). I verified
all 1,634 scalar pricing values in the live catalog are strings and all match `^-?[0-9.]+$`;
the only non-string values in a `pricing` object are the `overrides` arrays.

- `prompt` (required) — USD per input token.
- `completion` (required) — USD per output token.
- `request` — USD per request (flat). Spec example shows `"0"`.
- `image` — USD per **input image**; `image_output` per output image; `image_token` per image token.
- `audio` — USD per audio **input** token; `audio_output` per audio **output** token.
- `input_audio_cache` — USD per cached audio input token.
- `input_cache_read` — USD per cached input token (read).
- `input_cache_write` — USD per cache-write token. For providers with multiple TTLs (Anthropic)
  this is the default 5-minute rate.
- `input_cache_write_1h` — USD per 1-hour cache-write token. Only for providers that price an
  extended TTL separately.
- `internal_reasoning` — USD per internal reasoning token.
- `web_search` — USD per web search (e.g. `"0.01"`).
- `discount` — **number, not string**: fractional discount, price is multiplied by `(1 - discount)`
  (`0` = none, `1` = free). Present on per-endpoint pricing.
- `overrides` — array of `PricingOverride`, see §3.3.

### 3.2 Computing cost

`cost_usd = tokens × parseFloat(priceString)`, so:

```
price_per_1M_usd = parseFloat(price) * 1_000_000
```

`"0.000003"` → **$3.00 / 1M prompt tokens**. `"0.000015"` → **$15.00 / 1M completion tokens.**

The $/1M convention is official and consistent across the API: the `/models` price filters are
documented as "Minimum/Maximum **prompt price in $/M tokens**", and `provider.max_price` is
documented as "the value `{"prompt": 1, "completion": 2}` will route to any provider with a price
of **<= $1/m** prompt tokens". I confirmed this live: `max_price=1&q=claude` returns 4 models,
all with `pricing.prompt <= "0.000001"`, while `max_price=5&q=claude` returns 26.

Full request cost for a text call:

```
promptTokens     * parseFloat(pricing.prompt)
+ completionTokens * parseFloat(pricing.completion)
+ cachedPromptTokens * parseFloat(pricing.input_cache_read)   // if any
+ cacheWriteTokens  * parseFloat(pricing.input_cache_write)   // if you wrote a cache entry
```

Always check `pricing.overrides` first — for long-context models the effective rate is not the
base rate (§3.3). And note the tokenizers differ per model, so the same text costs different
amounts on different models (models guide).

### 3.3 `pricing.overrides[]` — conditional pricing

`PricingOverride`: "An entry applies only when all of its condition fields match the request;
among applicable entries, later entries win per price key; price keys absent from an entry inherit
the base price." The top-level keys always reflect default conditions.

Condition fields:

- `min_prompt_tokens` (number) — applies when total prompt tokens are **strictly greater than** this.
- `utc_start` / `utc_end` (number) — HHMM clock number, inclusive start / exclusive end, half-open
  `[utc_start, utc_end)`, may wrap past midnight when `utc_start > utc_end` (e.g. `400` = 04:00).
- `utc_days` (string[]) — enum of weekday names `monday..sunday`; scopes the window (or the whole
  UTC day if no window). Absent = every day.

Override price keys: `prompt, completion, audio, input_cache_read, input_cache_write,
input_cache_write_1h, input_audio_cache`.

**A client cost calculator must implement this.** A naive `tokens * pricing.prompt` overcharges
by 2-3x on long-context Sonnet requests.

### 3.4 Sentinel values

- `pricing.prompt == "0"` — 21 live models (free tier / `:free`).
- **Negative prices** (`"-1"`) — 6 live models, all dynamic routers: `openrouter/auto`,
  `openrouter/auto-beta`, `openrouter/fusion`, `openrouter/pareto-code`, `openrouter/bodybuilder`,
  `typesafe/jev-router`. Price is only known from the actual response `usage`. **Guard against
  rendering "-$1.00" to a user.**

### 3.5 Numeric precision hazard

The longest live price string has **22 decimal places**:
`google/gemini-2.5-flash` → `pricing.input_cache_write = "0.0000000833333333333333"`.
Distribution of decimal places across the catalog: 0–12 and 22. **Parse as
`number`/decimal, never as a fixed-precision float with ≤12 dp assumptions, and never round for
display before computing.** Cache-write rates in particular are repeating fractions.

---

## 4. Search, filter, sort on `GET /api/v1/models`

There is no separate search endpoint — it's query params. All verified live.

### 4.1 Pagination

| Param | Type | Default | Notes |
| --- | --- | --- | --- |
| `offset` | integer\|null | `0` | min 0 |
| `limit` | integer | `500` | min 1, **max 1000** |

Omitting **both** returns the full list. `total_count` is the full match count, not the page size.

### 4.2 Text search

`q` — free-text over model name or slug. Live: `q=claude` → `total_count: 31`.
`search=` is **not** a valid param and is silently ignored (returns the unfiltered 458).

### 4.3 `sort` (enum, 12 values)

`most-popular`, `newest`, `top-weekly`, `pricing-low-to-high`, `pricing-high-to-low`,
`context-high-to-low`, `throughput-high-to-low`, `latency-low-to-high`,
`intelligence-high-to-low`, `coding-high-to-low`, `agentic-high-to-low`,
`design-arena-elo-high-to-low`

Per the models guide, `pricing-*` is a **weighted average of prompt, completion, request, and
web_search pricing**; `most-popular` = most tokens processed in the last week (`top-weekly` is a
synonym); `throughput-*`/`latency-*` use p50 from routing heuristics. **Models lacking data for
the sort dimension sort last.** Omitting `sort` preserves default ordering.

> `sort` is **not** an array and `pricing` alone is not a valid value. An invalid value returns
> `0` results with **no** `total_count`, not a 400.

### 4.4 Filters

| Param | Format | Live result |
| --- | --- | --- |
| `output_modalities` | CSV of the 9 `OutputModality` values, or `all`. **Defaults to `text`** | `image`→57, `video`→29, `audio`→4, `speech`→21, `transcription`→24, `embeddings`→37, `rerank`→7, `decisions`→6, `all`→**628** |
| `input_modalities` | CSV of `text,image,audio,file` | works |
| `supported_parameters` | CSV of the 26 `Parameter` values | `tools,structured_outputs`→314 |
| `arch` | model family, e.g. `GPT`, `Claude`, `Gemini`, `Llama` | `claude`→27 |
| `model_authors` | CSV of author slugs | `anthropic,openai`→136 |
| `providers` | CSV of provider names | see gotcha §4.6 |
| `context` | **integer, minimum** context length in tokens (min 1) — *not* a range | `1000000`→175 |
| `min_price` / `max_price` | number, **$/M tokens**, prompt price | `max_price=1&q=claude`→4 |
| `min_output_price` / `max_output_price` | number, **$/M tokens**, completion price | `0.5..1`→63 |
| `zdr` | enum `["true"]` — only ZDR models | `true`→326 |
| `region` | enum `["eu","us"]` | `eu`→66 |
| `distillable` | enum `["true","false"]` | `true`→126 |
| `min_age_days` / `max_age_days` | integer days since `created` | — |
| `min_/max_intelligence_index`, `min_/max_coding_index`, `min_/max_agentic_index` | number (AA indices) | — |
| `min_/max_tool_success_rate` | number in [0,1] | `0.9`→260 |
| `category` | enum, 12 values — see gotcha §4.5 | `programming`→20 |
| `use_rss` | string; `true` returns `application/rss+xml` | verified via content-type |

Most filters **compose** — e.g. `sort=throughput-high-to-low&supported_parameters=tools` is the
documented example.

### 4.5 Gotcha: `category` is mutually exclusive with pagination and caps at 20

`category` enum: `programming, roleplay, marketing, marketing/seo, technology, science,
translation, legal, finance, health, trivia, academia`.

- `?category=programming` → 20 results. `?category=programming&limit=2` → **0 results, no
  `total_count`**. Same with `&limit=500` and `&offset=0&limit=2`. Verified for all three.
- Every category returns exactly 20 — it is a browse feed, not a filter.

If your UI needs category search, fetch `?category=X` (no pagination) and treat it as a
fixed-size list, or filter client-side from `output_modalities=all`.

### 4.6 Gotcha: `providers=` and unknown params fail silently

`providers=Amazon` returned the unfiltered 458 (no filtering applied) — provider names in that
param must match OpenRouter's `provider_name` values exactly (113-value `ProviderName` enum, e.g.
`"Amazon Bedrock"`, `"Claude Platform on AWS"`, `"Z.AI"`, not `"Amazon"`). Use
`/api/v1/providers` or the endpoints list to get exact names.

### 4.7 Unknown/invalid params are ignored, not rejected

A misspelled filter returns the **unfiltered** list with a normal 200. There is no error to catch.
Validate filter names client-side against §4.4.

---

## 5. `GET /api/v1/models/user` (auth required) — what actually changes

```bash
curl -s -H "Authorization: Bearer $OPENROUTER_API_KEY" \
  https://openrouter.ai/api/v1/models/user -o models-user.json
```

Unauthenticated returns `{"error":{"message":"Unauthorized","code":401}}`.

Official description: "List models filtered by user provider preferences, privacy settings, and
guardrails. Returns text-output models by default... If requesting through a regional hostname,
the results will be filtered to models that satisfy in-region routing for that region."

### 5.1 It is NOT a superset — it returns *different values*

Same envelope (`data`, `total_count`, `links`). Same 458 ids, no adds or removes. I diffed all 458
objects field-by-field; **283 models differ**. Field diff counts:

| Field | Models differing |
| --- | --- |
| `benchmarks` | 251 (always `null` here) |
| `top_provider` | 70 |
| `pricing` | 49 |
| `alias_target` | 18 (always absent here) |
| `expiration_date` | 7 |
| `supported_parameters` | 1 |

`alias_target` and `benchmarks` are **not returned at all** by `/models/user` — you lose alias
resolution and benchmark data by using it.

The important part is that `pricing`, `top_provider`, and `supported_parameters` reflect **this
user's actual routing**, not the base model. Concretely, `z-ai/glm-5.3`:

| Source | `pricing.prompt` | `pricing.completion` |
| --- | --- | --- |
| `GET /models` (public) | `0.0000014` ($1.40/M) | `0.0000044` |
| `GET /models/user` (my key) | `0.0000003556` ($0.356/M) | `0.0000011176` |
| cheapest of its 38 endpoints (Baidu, `discount: 0.746`) | `0.0000003556` | `0.0000011176` |

The public price equals the *most common / list* price (Mistral, Together, Fireworks, Z.AI all at
`0.0000014`). The user price equals the **cheapest eligible endpoint** (Baidu, discounted 74.6%:
`0.0000014 × (1 − 0.746) = 0.0000003556`). So the public catalog overstates what a typical user
pays by ~4x on this model, and the user-scoped price is the one to show in a cost estimate.

Other divergences observed:
- `openai/gpt-6-astra`: `is_moderated` `true` (public) → `false` (user).
- `xiaomi/mimo-v2.6-pro`: `top_provider.context_length` `1050000`→`1050000` but
  `max_completion_tokens` `128000`→`945000`.
- `x-ai/grok-4.6`: `supported_parameters` swapped `tools` for `top_p` — the params a *provider*
  accepts differ, and the user list reflects the reachable one.

### 5.2 Gotcha: `/models/user` only honors `offset`, `limit`, `output_modalities`

Every other `/models` param is **silently ignored** — I tested all of them authed and `total_count`
stayed pinned at 458 with `typesafe/jev-router` first:

| Sent to `/models/user` | Result |
| --- | --- |
| `output_modalities=all` | 628 ✅ |
| `output_modalities=image` | 57 ✅ |
| `q=claude&limit=3` | 458, first `typesafe/jev-router` ❌ |
| `sort=pricing-low-to-high&limit=2` | 458 ❌ |
| `min_price=1&limit=2` | 458 ❌ |
| `category=programming` | 458 ❌ |
| `supported_parameters=tools&limit=2` | 458 ❌ |

**Client rule: `/models/user` is fetch-all-and-filter-client-side. Do not build a search UI on
`/models/user` query params — they silently no-op.** Options: (a) use the public `/models` for
search/sort, then cross-reference ids against a periodic `/models/user` refresh for the user's
real prices; or (b) fetch `output_modalities=all` (628 entries) once, cache, filter locally.

### 5.3 Caching

| Endpoint | `cache-control` |
| --- | --- |
| `GET /models` (public) | `public, max-age=120, stale-while-revalidate=3600, stale-if-error=3600` |
| `GET /models/user` | `private, no-store` |

The public list is CDN-cacheable for 2 min with a 1-hour SWR window — safe to cache aggressively
on device. `/models/user` must never be shared-cached; store it in the user's private store.

---

## 6. `GET /api/v1/model/{author}/{slug}` (single model)

```bash
curl -s "https://openrouter.ai/api/v1/model/anthropic/claude-sonnet-4.5"
```

Public. Accepts variant suffixes and resolves aliases server-side (see §8).

Returns `{data: Model}` — the same `Model` object as the list, **plus `benchmarks` and
`alias_target`**, and **without** an `endpoints` array.

> **There is no `supported_endpoints[]` field.** The single-model response and the
> `/endpoints` response are two separate calls. (`PublicEndpoint[]` is the schema name for the
> entries inside the endpoints response, which is where `status`, `quantization`, uptime etc.
> live — see §7.)

Confirmed live keys on `GET /api/v1/model/anthropic/claude-sonnet-4.5`:
`architecture, benchmarks, canonical_slug, context_length, created, default_parameters,
description, expiration_date, hugging_face_id, id, knowledge_cutoff, links, name,
per_request_limits, pricing, reasoning, supported_parameters, supported_voices, top_provider`.

Not found → `{"error":{"message":"Model not found: <id>","code":404}}`.

---

## 7. `GET /api/v1/models/{author}/{slug}/endpoints` (plural — per-provider)

```bash
curl -s "https://openrouter.ai/api/v1/models/anthropic/claude-4.5-sonnet-20250929/endpoints"
```

Public. Accepts the `canonical_slug` here (this is what `links.details` gives you).

### 7.1 Envelope — a nested object, not a bare array

```jsonc
{
  "data": {
    "id": "anthropic/claude-sonnet-4.5",
    "name": "Anthropic: Claude Sonnet 4.5",
    "created": 1759161676,
    "description": "...",
    "architecture": { "tokenizer":"Claude","instruct_type":null,
                      "modality":"text+image+file->text",
                      "input_modalities":["text","image","file"],
                      "output_modalities":["text"] },
    "endpoints": [ /* PublicEndpoint[] */ ]
  }
}
```

`ListEndpointsResponse` requires `id, name, created, description, architecture, endpoints`.
A model with no available endpoints returns **`200` with `"endpoints": []`** (verified with
`openai/gpt-5.2:free`) — not a 404. That asymmetry vs the single-model route (which 404s) is
specified in the variants overview: "Treat either as an unavailable model, not as a signal to
retry with the base slug."

### 7.2 `PublicEndpoint` — the per-provider entry

Verified union of live keys across 39 endpoints for `anthropic/claude-sonnet-4.5`, cross-checked
against the `PublicEndpoint` schema. Required: `name, model_id, model_name, context_length,
pricing, provider_name, tag, quantization, max_completion_tokens, max_prompt_tokens,
supported_parameters, supports_tool_choice, uptime_last_30m, uptime_last_5m, uptime_last_1d,
supports_implicit_caching, latency_last_30m, throughput_last_30m`.

```json
{
  "name": "Claude Platform on AWS | anthropic/claude-4.5-sonnet-20250929",
  "model_id": "anthropic/claude-sonnet-4.5",
  "model_name": "Anthropic: Claude Sonnet 4.5",
  "context_length": 1000000,
  "pricing": {
    "prompt": "0.000003", "completion": "0.000015",
    "web_search": "0.01",
    "input_cache_read": "0.0000003", "input_cache_write": "0.00000375",
    "input_cache_write_1h": "0.000006",
    "discount": 0,
    "overrides": [ { "min_prompt_tokens": 200000, "prompt": "0.000006", "completion": "0.0000225",
                     "input_cache_read": "0.0000006", "input_cache_write": "0.0000075",
                     "input_cache_write_1h": "0.000012" } ]
  },
  "provider_name": "Claude Platform on AWS",
  "tag": "claude-on-aws",
  "quantization": "unknown",
  "max_completion_tokens": 64000,
  "max_prompt_tokens": null,
  "supported_parameters": ["max_tokens","top_p","temperature","stop","reasoning",
                          "include_reasoning","tool_choice","tools","structured_outputs",
                          "top_k","response_format"],
  "supports_tool_choice": { "none": true, "auto": true, "required": true, "function": true },
  "status": 0,
  "uptime_last_30m": 99.97993378147888,
  "uptime_last_5m": 100,
  "uptime_last_1d": 99.98720879145326,
  "supports_implicit_caching": false,
  "supports_voice_cloning": false,
  "supports_multiple_audio_references": false,
  "supports_image_reference": false,
  "latency_last_30m": null,
  "throughput_last_30m": null
}
```

Field notes for a "cheapest / fastest provider" UI:

- `tag` — **this is the provider slug you pass to the `provider` routing object** (§9). It is
  `provider/quantization` shaped, e.g. `baidu/fp8`, `google-vertex/us-east5`, `openai/fast`,
  `claude-on-aws`. A bare provider slug in `order`/`only`/`ignore` matches **all** of that
  provider's endpoints including regional ones, but does **not** match service-tier endpoints
  (e.g. `openai/fast`) — those need explicit opt-in via `service_tier` or the tier-suffixed slug.
- `quantization` — single string, nullable. Enum `Quantization` (12): `int4, int8, fp4, mxfp4,
  nvfp4, fp6, fp8, mxfp8, fp16, bf16, fp32, unknown`. **There is no `quantization_level` field
  and no `quantizations[]` array** on the endpoint; the plural `quantizations` exists only as a
  *request* filter (§9).
- `status` — `EndpointStatus` integer enum: **`[0, -1, -2, -3, -5, -10]`**. The published schema
  gives **no per-value meaning** — I could not find a legend on any official page. **Confidence:
  unverified for the semantics.** Safe handling: treat `0` as healthy (every live endpoint I
  sampled had `status: 0`), and render any negative value as "degraded" without asserting a
  specific cause. Do not build a user-facing label per code.
- `context_length` (not `context_limit`) and `max_prompt_tokens` (nullable) are separate: the
  former is total context, the latter caps input specifically.
- `supports_tool_choice` — schema `ToolChoiceSupport`, keys `auto`, `function`, `none`,
  `required` (all boolean). "Per-variant `tool_choice` support. `tool_choice` in
  `supported_parameters` only says the parameter is accepted; these flags say which of its values
  passed testing." A better tool-calling filter than `supported_parameters` contains
  `tool_choice`.
- `supports_implicit_caching`, `supports_voice_cloning`, `supports_multiple_audio_references`,
  `supports_image_reference` — booleans, default `false`. The three "supports_*_reference(s)" and
  `voice_cloning` are TTS/image routing constraints: "Requests carrying an image reference are
  only routed to endpoints where this is true."
- `uptime_last_5m / _30m / _1d` — percentage, "successful / (successful + error) * 100.
  **Rate-limited requests are excluded.** Returns null if insufficient data."
- `latency_last_30m` / `throughput_last_30m` — `PercentileStats` `{p50, p75, p90, p99}` or `null`.
  **Latency is in milliseconds, time to first token; throughput is tokens/sec.** The percentile
  arrays are *not* monotonic in throughput (p99 is the **slowest**): live example
  `{"p50":56,"p75":77,"p90":93,"p99":112}`.
- `perf_last_30m_by_workload` — **auth-only** (returns `null` unauthenticated). Keyed by workload
  kind (`text_generation, image_generation, embeddings, ...`), each
  `{latency: PercentileStats, throughput: PercentileStats, request_count: number|null}`. For
  image/video generation, `latency` is **full end-to-end generation time** (ms), not TTFT;
  `throughput` is `null` for non-text workloads.

Auth-gated perf, confirmed live with a key on `z-ai/glm-5.3`:

```json
"perf_last_30m_by_workload": {
  "text_generation": {
    "latency":    { "p50": 1884, "p75": 3294, "p90": 5125.2, "p99": 16334.48 },
    "throughput": { "p50": 56,   "p75": 77,   "p90": 93,    "p99": 112 },
    "request_count": 3873
  }
}
```

Anonymously the same endpoint returns `"perf_last_30m_by_workload"` absent, and
`latency_last_30m` / `throughput_last_30m` as `null`. **A latency/throughput column in a mobile
UI requires an authenticated request.**

### 7.3 Not present on endpoints

There is no `is_real_provider` field. `z-ai/glm-5.3` returns 39 entries including duplicate
`provider_name: "BaseTen"` with identical `tag: "baseten/fp4"` and identical prices, and
`ProviderName` includes a literal `"FakeProvider"` — so duplicates and synthetic entries are
real. **De-duplicate by `(tag, context_length, max_completion_tokens)` or by `tag` alone** before
rendering a provider picker. Dedupe key choice is mine, not specified by OpenRouter.

---

## 8. Model ID routing syntax

Source: https://openrouter.ai/docs/guides/routing/model-variants/overview

A model ID is `vendor/model[:variant[:variant]...]`. **There are two kinds of variant and they
behave completely differently** — this is the thing most clients get wrong.

### 8.1 Catalog variants (appear as their own entry in `/models`)

| Suffix | Status | Meaning |
| --- | --- | --- |
| `:free` | Active | Free-tier version, own rate limits and endpoints, own (zero) pricing, possibly a **shorter** context window than base. |
| `:batch` | Active | Batch-priced version, served by the Batch API. |
| `:thinking` | **Deprecated** | Use the `reasoning` parameter. |
| `:extended` | **Deprecated** | No model currently offers it. |

### 8.2 Routing variants (never in the catalog; change routing only)

| Suffix | Status | Effect |
| --- | --- | --- |
| `:nitro` | Active | Sorts providers by throughput, admits priority-tier endpoints. |
| `:floor` | Active | Sorts providers by price, admits flex-tier endpoints. |
| `:exacto` | Active | Sorts by quality signals tuned for tool-calling reliability. |
| `:online` | **Deprecated** | Use the `openrouter:web_search` server tool. |

> **Corrections to commonly-repeated claims:** the suffix is **`:exacto`**, not `:exact`. There is
> **no `:auto` suffix** — Auto is a router *model slug*, `openrouter/auto` (and `openrouter/auto-beta`),
> configured via the `auto-router` plugin id. `:thinking`, `:extended`, `:online` are deprecated.

Because `:nitro`/`:floor` can select a service-tier endpoint, **the charged price can differ from
the base entry's `pricing`**; the response reports the serving tier.

### 8.3 Combining and precedence

Suffixes combine in any order, colon-separated; at most one catalog variant and any number of
routing variants:

```text
poolside/laguna-s-2.1:free:nitro
openai/gpt-5.2:nitro:exacto
```

When more than one sorting variant (`:nitro`, `:floor`, `:exacto`) is present, **the last one in
the ID wins the sort**.

The docs are explicit: "Only the suffixes listed on this page are variants. Do not rely on any
other suffix."

### 8.4 Resolving an ID to its catalog entry

1. Split on `:`. First segment is the base slug.
2. Keep the catalog variant (`:free`, `:batch`, `:thinking`, `:extended`) if present.
3. Drop every routing variant (`:nitro`, `:floor`, `:exacto`, `:online`).

```text
openai/gpt-5.2:nitro             -> openai/gpt-5.2
openai/gpt-5.2:nitro:exacto      -> openai/gpt-5.2
poolside/laguna-s-2.1:free       -> poolside/laguna-s-2.1:free
poolside/laguna-s-2.1:free:nitro -> poolside/laguna-s-2.1:free
```

**Do not strip every suffix** — stripping `:free` resolves to the paid entry, which can report a
larger context window and non-zero pricing, neither of which describes the entry that will serve
the request.

The server applies this for you on both lookups, so pass the requested ID through unchanged —
verified live:

```bash
curl "https://openrouter.ai/api/v1/model/openai/gpt-5.2:nitro"              # -> id: openai/gpt-5.2
curl "https://openrouter.ai/api/v1/model/openai/gpt-5.2:nitro:exacto"       # -> id: openai/gpt-5.2
curl "https://openrouter.ai/api/v1/model/poolside/laguna-s-2.1:free"        # -> id: ...:free
curl "https://openrouter.ai/api/v1/model/poolside/laguna-s-2.1:free:nitro"  # -> id: ...:free
curl "https://openrouter.ai/api/v1/models/openai/gpt-5.2:nitro/endpoints"   # -> id: openai/gpt-5.2, 4 endpoints
```

### 8.5 Gotcha: unknown suffixes resolve silently — you cannot validate a model ID this way

`GET /api/v1/model/openai/gpt-5.2:exact` → `200`, `id: openai/gpt-5.2`.
`GET /api/v1/model/openai/gpt-5.2:auto` → `200`, `id: openai/gpt-5.2`.
`GET /api/v1/model/openai/gpt-5.2:online` → `200`, `id: openai/gpt-5.2`.

Every unrecognized suffix is stripped. A 200 from the model lookup therefore proves only that the
**base** model exists. Do not use it to validate user-entered model IDs; only a `:catalog` variant
with no entry (`:free`) yields a 404, and even that is a no-fallback signal, not a typo signal.

### 8.6 Offering routing variants in a picker

They are not in `/models`, so derive them: every model entry accepts `:nitro`, `:floor`, `:exacto`.
`GET /api/v1/models/{author}/{slug}/endpoints` lists the providers each sort will apply to.

---

## 9. Provider routing at request time

Source: https://openrouter.ai/docs/guides/routing/provider-selection

Two ways to target a provider — **the two routes the task asked about**:

1. **By base provider slug** — pass `"google-vertex"` in `order`/`only`/`ignore`. Matches **all**
   of that provider's endpoints including regional variants (`google-vertex/us-east5`,
   `google-vertex/us-central1`, …). Does **not** match service-tier endpoints
   (`openai/fast`, `google-vertex/flex`) — those need `service_tier` or the tier-suffixed slug.
2. **By exact endpoint tag** — pass the `tag` verbatim from the endpoints list
   (e.g. `"google-vertex/us-east5"`, `"baidu/fp8"`). The docs say to use the copy button next to
   the provider name on the model detail page to get the exact slug; **that value is `tag` in the
   `/endpoints` response.** This is the only way to pin a specific quantization or region.

### 9.1 The `provider` object

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `order` | string[] | – | Provider slugs to try in order. |
| `allow_fallbacks` | boolean | `true` | |
| `require_parameters` | boolean | `false` | Only providers supporting **all** request params. |
| `data_collection` | `"allow"` \| `"deny"` | `"allow"` | Filter providers that may store data. |
| `zdr` | boolean | – | Restrict to Zero Data Retention endpoints. |
| `enforce_distillable_text` | boolean | – | Restrict to models allowing text distillation. |
| `only` | string[] | – | Allow-list. |
| `ignore` | string[] | – | Skip-list. |
| `quantizations` | string[] | – | Filter by quantization level. |
| `sort` | string \| object | – | `"price"` \| `"throughput"` \| `"latency"`, or `{by, partition}`. |
| `preferred_min_throughput` | number \| object | – | tokens/sec; object form takes p50/p75/p90/p99 cutoffs. |
| `preferred_max_latency` | number \| object | – | seconds; same object form. |
| `max_price` | object | – | `{"prompt":1,"completion":2}` in **$/M**. Also `request`, `image`. |

`provider.quantizations` enum (12): `int4, int8, fp4, mxfp4, nvfp4, fp6, fp8, mxfp8, fp16, bf16,
fp32, unknown` — note `fp4` includes `mxfp4`/`nvfp4` and `fp8` includes `mxfp8`.

### 9.2 Default strategy (price-weighted load balancing)

1. Deprioritize providers with significant outages in the last 30 seconds.
2. Among stable ones, pick lowest-cost weighted by **inverse square** of price.
3. Remaining providers become fallbacks.

Worked example from the docs: at $1/$2/$3 per M, Provider A is 9x more likely to be picked than
Provider C (`(1/3)² = 1/9`). **Setting `sort` or `order` disables load balancing entirely** — the
router then tries providers strictly in order.

Also, free-effort routing: with `tools`/`tool_choice` set, OpenRouter best-effort routes to
providers known to support tool use; setting `max_tokens` restricts to providers that can return
a response that long.

### 9.3 The provider→routing-field mapping, verified

`/api/v1/providers` returns 110 providers; the `ProviderName` enum in the spec has 113. Slugs are
lowercased and hyphenated (`Cerebras`→`cerebras`), but not always a simple transform of the name
(`Z.AI`→`z-ai`, `GMICloud`→`gmicloud`, `Io Net`→`io-net`). **Use `tag` from `/endpoints`, or
`slug` from `/providers`, and never derive a slug from the display name.**

---

## 10. `GET /api/v1/endpoints/zdr` — undocumented in the guide, useful

`https://openrouter.ai/docs/api/api-reference/endpoints/preview-the-impact-of-zdr-on-the-available-endpoints`
describes `GET /endpoints/zdr`, "Preview the impact of ZDR on the available endpoints". No
parameters, no per-model form (`/models/{slug}/endpoints/zdr` **404s**).

```bash
curl -s https://openrouter.ai/api/v1/endpoints/zdr | jq '.data | length'   # 918
```

Public, no auth, and returns a **flat `PublicEndpoint[]` array** in `data` (no
`{id, name, endpoints}` wrapper — different envelope from §7.1). Each entry is the same
`PublicEndpoint` shape. This is the cheapest way to build a global "cheapest ZDR-eligible
provider for model X" view without N+1 `/endpoints` calls.

---

## 11. Providers

### 11.1 `GET /api/v1/providers` (documented, public)

110 entries. The spec publishes **no response schema** (only error schemas) — the shape below is
live-verified.

```json
{
  "name": "Cerebras",
  "slug": "cerebras",
  "privacy_policy_url": "https://www.cerebras.ai/privacy-policy",
  "terms_of_service_url": "https://www.cerebras.ai/terms-of-service",
  "status_page_url": "https://status.cerebras.ai/",
  "headquarters": "US",
  "datacenters": null
}
```

`datacenters` is `string[] | null` (e.g. `Morph` → `["US"]`, `Cerebras` → `null`).
`status_page_url` is nullable.

### 11.2 `GET /api/frontend/v1/all-providers` — unofficial, richer

The provider-selection and provider-logging doc pages both fetch this from client-side React, so
it is OpenRouter's own frontend API but **not** a documented public API. 90 entries (a different
snapshot from `/providers`' 110). Adds exactly what a privacy-aware mobile UI wants:

```json
{
  "name": "Cerebras", "displayName": "Cerebras", "slug": "cerebras",
  "adapterName": "CerebrasAdapter", "baseUrl": "https://api.cerebras.ai/v1",
  "dataPolicy": {
    "training": false, "trainingOpenRouter": false,
    "retainsPrompts": false, "canPublish": false,
    "termsOfServiceURL": "...", "privacyPolicyURL": "...",
    "requiresUserIDs": false
  },
  "headquarters": "US",
  "hasChatCompletions": true, "hasCompletions": true, "isAbortable": true,
  "moderationRequired": false, "statusPageUrl": "...",
  "byokEnabled": true, "sendClientIp": false,
  "pricingStrategy": "openai_chat_completions",
  "icon": { "url": "..." }
}
```

`dataPolicy` has no published retention-days field here, but the docs' own rendering code reads
`policy.retentionDays` and `policy.retainsPrompts`, so `retentionDays` exists on some entries
(`formatRetention` renders "Retained for N days" / "Zero retention" / "Unknown retention
policy"). **Confidence: secondary** — inferred from the page's own JSX, not from a schema.
Treat as a nice-to-have and degrade to `/api/v1/providers` if the call 404s.

Note the account-level privacy settings that gate this: whether to allow providers that may
train on prompts (separate toggles for paid vs free models), and a data-policy filter. These
are account settings, so they surface in `/models/user` results, not as a field you can read.

---

## 12. `GET /api/v1/models/count`

```bash
curl -s "https://openrouter.ai/api/v1/models/count"   # {"data":{"count":458}}
```

Honors **only** `output_modalities`. `q=claude`, `sort=newest`, `category=programming`, and
`limit=5` all still returned `458`. Use it as a cheap total-modality-count badge; use
`total_count` on `/models` for filtered counts.

```bash
curl -s "https://openrouter.ai/api/v1/models/count?output_modalities=all"   # {"data":{"count":628}}
```

---

## 13. Rate limits on these endpoints

**There is no documented per-minute rate limit for any `/models`, `/model`, `/endpoints`, or
`/providers` endpoint.** The Limits page documents exactly two rate-limit regimes, neither of
which is the catalog:

1. **Free-model inference limits** (source constants in the doc): 20 requests/minute; 50
   requests/day under `FREE_MODEL_CREDITS_THRESHOLD` (10) credits purchased all-time, else 1000/day.
   Applies only to model IDs ending `:free`.
2. **DDoS protection** — Cloudflare blocks requests that "dramatically exceed reasonable usage."

The catalog endpoints carry **no `X-RateLimit-*` headers at all** (verified: public `/models`
returns only `cache-control`, `access-control-expose-headers`, `x-content-type-options`;
`/models/user` returns `content-type`, `cache-control: private, no-store`,
`x-content-type-options`). `X-RateLimit-Limit` / `-Remaining` / `-Reset` appear **only on 429
error responses** to inference calls. **Confidence: official-docs** for the absence of a
documented limit; the practical behaviour under load is **unverified**.

Practical guidance for a mobile client:
- Cache the public `/models` aggressively — it is `max-age=120, stale-while-revalidate=3600`.
- Fetch it on a long interval (hours), not per app foreground.
- Avoid the N+1 pattern: use `GET /endpoints/zdr` (one call, 918 endpoints, all models) or
  `sort=throughput-high-to-low` / `latency-low-to-high` on `/models` instead of fetching
  `/endpoints` for every model in a list.
- Expect no `Retry-After` and no rate-limit signal from these endpoints; use generic
  exponential backoff on 5xx.

---

## 14. Recommended client shape

1. **Bootstrapping the catalog:** `GET /models?output_modalities=all` (628) or the default text
   list (458). Cache publicly; the response is ~750 KB for 458 text models (benchmarks included)
   and ~600 KB for `/models/user`. Consider stripping `benchmarks` before persisting unless you
   render leaderboards — it is the bulk of the payload.
2. **Search/filter/sort:** server-side on `/models` (it works, §4). Never on `/models/user`.
3. **Personalized prices:** `GET /models/user?output_modalities=all`, stored privately, refreshed
   on a long interval; join on `id` with the public list.
4. **Model detail page:** `GET /model/{id}` (singular) for metadata + `benchmarks`, plus
   `GET /models/{canonical_slug or id}/endpoints` for the provider table. Skip the detail call
   entirely if the public list is fresh — `/model` only adds `benchmarks` and `alias_target`.
5. **Provider table columns:** name (`provider_name`), exact slug (`tag`), price
   (`pricing.prompt`/`completion` + `overrides`), context (`context_length`,
   `max_prompt_tokens`, `max_completion_tokens`), quantization, uptime (`uptime_last_30m`),
   TTFT/tps (`latency_last_30m.p50` / `throughput_last_30m.p50` — **requires auth**).
   De-duplicate by `tag`. Sort client-side; `status` has no documented legend.
6. **Cost estimation:** always resolve `pricing.overrides` first; treat `"-1"` as unknown; prefer
   `/models/user` prices.
7. **Model ID handling:** never string-suffix-strip in the app if you can pass the ID to
   `/model/...` and let the server resolve. Strip only for display/analytics. Never assume a 200
   validates the ID.
8. **Guards:** `pricing` scalars are strings → parse as decimal; up to 22 dp; `hugging_face_id`
   is `""` not null; `benchmarks` omitted not null; `/endpoints` 200-with-`[]` means unavailable;
   `/model` 404 means unavailable; unknown query params on `/models` and all-but-3 on
   `/models/user` silently no-op.

## 15. Unverified / could not confirm

- **`EndpointStatus` semantics.** Enum `[0, -1, -2, -3, -5, -10]` is official; the meaning of each
  negative value is published nowhere I could find. `0` = healthy is inferred from 100% of
  sampled live endpoints.
- **`dataPolicy.retentionDays`.** Inferred from the provider-logging page's own JSX renderer, not
  from a schema.
- **`/api/frontend/v1/all-providers` stability.** Undocumented; the 90-vs-110 mismatch with
  `/api/v1/providers` suggests different snapshots. Do not hard-depend on it.
- **Why exactly `/models/user` prices differ from `/models`.** The docs only say "filtered by user
  provider preferences, privacy settings, and guardrails". The evidence (user price == the
  cheapest eligible endpoint, `discount`-adjusted) is consistent with "the endpoint OpenRouter
  will actually route this user to", but the exact selection rule (cheapest? highest discount?
  preference order?) is not documented.
- **Whether `category` will ever be combinable with pagination.** Currently returns 0 whenever
  combined; unclear whether intentional.
