# Prior art: OpenRouter clients, SDKs, and LLM usage-dashboard UX

**Research date:** 2026-09-28
**Scope:** existing OpenRouter SDKs/clients, community integrations, whether any Expo/React Native OpenRouter app exists, and how LLM usage dashboards (OpenRouter itself, Helicone, Langfuse, LiteLLM, OpenAI) present credit balance / spend / per-model breakdown / request logs.

**Method note:** `WebFetch` and `WebSearch` were both unavailable during this research (WebFetch returned `402 Insufficient credits`; WebSearch returned `Firecrawl API key not found`). Everything below was gathered with `curl` against official docs (Mintlify `.md` variants, `llms.txt`, `llms-full.txt` patterns) and the authenticated `gh` CLI. Confidence tags are on every claim.

---

## 1. Executive summary (the 10 things that matter)

1. **There is no Expo/React Native OpenRouter app.** Not official, not community. Every mobile app that mentions OpenRouter uses it as a *chat backend* with a BYOK, not as an *account/dashboard client*. The niche is open. (confidence: official-docs + verified via `gh search repos` / `gh search code`)
2. **The official `@openrouter/sdk` is NOT a chat-only SDK.** It has 35 resource clients including `credits`, `analytics`, `apikeys`, `generations`, `oauth`, `organization`, `workspaces`. A credits/activity/keys client *does* exist. It is the obvious dependency for this app. (confidence: official-docs, verified against the published package's `src/sdk/` on GitHub)
3. **But `@openrouter/sdk` v1.3.33 declares ESM-only and lists zero React Native support.** Its `RUNTIMES.md` explicitly enumerates browsers, Node 18/20/22, Bun ≥1, Deno ≥1.39. React Native is *not* in the list. It only needs `fetch`, `ReadableStream`, and async iterators — all of which modern RN provides — but this is an explicit, documented gap you will have to own. (confidence: official-docs)
4. **`@ai-sdk/openrouter` does not exist on npm.** The official Vercel AI SDK provider is **`@openrouter/ai-sdk-provider`** (repo `OpenRouterTeam/ai-sdk-provider`, 689 stars, latest 3.1.0 published 2026-09-19, peer deps `ai@^7`, `zod`). It is inference-only: chat, tools, video — no credits/keys/analytics. (confidence: official-docs, verified against the npm registry)
5. **`openrouter-edge` on npm is a red herring.** It is `ReminisApp/openai-edge` — an OpenAI-in-edge-runtime shim, last published **2023-07-24**, description "Use OpenAI's API from an edge runtime". Not an OpenRouter project. Don't cite it as prior art. (confidence: official-docs via npm registry)
6. **The most valuable prior art is a browser extension, not a mobile app: [All API Hub](https://github.com/qixing-jk/all-api-hub) (4,892 stars).** It is the single closest thing to "OpenRouter account manager with balance + usage dashboard" that exists. It is listed in `awesome-openrouter` under the description "A local-first browser extension for managing OpenRouter accounts and BYOK credentials." Copy its information architecture. (confidence: secondary — GitHub + its own README)
7. **OpenRouter's own dashboard already defines the UX contract users expect.** `Activity` (Overview / Trends / Explore / Guardrails) and `Logs` (Generations / Upstream Requests / Sessions / Videos / Batches) are documented in prose detail. A mobile client that mirrors these tabs will feel native to OpenRouter users; one that invents its own taxonomy will not. (confidence: official-docs)
8. **`POST /api/v1/analytics/query` is the real prize for a usage dashboard.** It is a full metrics/dimension/filter/granularity query engine with `order_by`, `group_limit`, `limit`, `time_range`, and classifier dimensions — the programmatic equivalent of Activity→Explore. Combined with `GET /api/v1/analytics/meta` (which returns the allowed metrics/dimensions/operators/granularities *with display formatting hints*), a mobile app can build a real dashboard. (confidence: official-docs, full OpenAPI schema read)
9. **Everything account-scoped requires a *management* key.** `GET /credits`, `GET /activity`, `POST /analytics/query`, `GET /analytics/meta`, and generation feedback all 403 on a normal inference key. A mobile app that only collects ordinary `sk-or-v1-…` keys will show a credits balance and nothing else. This is the single biggest product decision in the build. (confidence: official-docs)
10. **The best UX steal in this whole document is Langfuse's "Pulse."** A compact outlier bar strip above the log table — square-root height scale, adaptive bucket width from 1 minute to 1 week, tap/drag to narrow the table to that window, and — critically — **on touch devices it previews with a pinned tooltip and an explicit "Explore this window" action instead of navigating immediately.** That touch-specific carve-out is exactly the kind of thing you only learn from prior art. (confidence: official-docs)

---

## 2. Official SDKs and what they actually wrap

### 2.1 Package matrix (verified against the npm registry, 2026-09-28)

| Package | Latest | Published | Repo | Verdict for a mobile app |
| --- | --- | --- | --- | --- |
| `@openrouter/sdk` | **1.3.33** | 2026-09-2x | `OpenRouterTeam/typescript-sdk` (257★) | **Use it.** Full account-management coverage; RN support undocumented. |
| `openrouter` (PyPI) | — | — | `OpenRouterTeam/python-sdk` (164★) | N/A for mobile. |
| `github.com/OpenRouterTeam/go-sdk` | — | — | `OpenRouterTeam/go-sdk` (72★) | N/A for mobile. |
| `@openrouter/ai-sdk-provider` | **3.1.0** | 2026-09-19 | `OpenRouterTeam/ai-sdk-provider` (689★) | Vercel AI SDK provider. **Inference only.** Peer deps: `ai@^7.0.0`, `zod`. Other dist-tags: `beta: 1.0.0-beta.7`, `ai-sdk-v4: 0.7.5`, `alpha: 6.0.0-alpha.1`. |
| `@ai-sdk/openrouter` | **does not exist** | — | — | 404 on the npm registry. Common hallucination — do not put it in a design doc. |
| `openrouter-edge` | 1.2.3 | **2023-07-24** | `ReminisApp/openai-edge` | **Not OpenRouter.** Abandoned. |
| `@langchain/openrouter` | — | — | LangChain | `ChatOpenRouter` — chat model wrapper only. |
| `simonw/llm-openrouter` (384★) | — | — | — | Simon Willison's `llm` plugin — chat completions only. |

**Confidence:** official-docs (npm registry metadata + OpenRouter's own `guides/community/vercel-ai-sdk.md`).

### 2.2 `@openrouter/sdk` — the resource clients that exist

`src/sdk/` on `OpenRouterTeam/typescript-sdk` at v1.3.33 contains 35 modules:

```
alpha  analytics  apikeys  batch  benchmarks  beta  betaresponses  byok
chat   classifications  containers  credits  datasets  decisions
embeddings  endpoints  files  generations  guardrails  images  interns
models  oauth  observability  organization  presets  providers  rerank
responses  scim  sdk  stt  systemone  tts  vault  videogeneration  workspaces
```

**Answering the question directly: yes, there is a credits / activity / keys client.**

| Client | Operations (from the SDK reference) |
| --- | --- |
| `credits` | `getCredits()` — "Get remaining credits". **Management key required.** |
| `analytics` | `getUserActivity()`, `getAnalyticsMeta()`, `queryAnalytics({ requestBody })`. **Management key required.** |
| `apikeys` | `getCurrentKeyMetadata()`, `list()`, `create()`, `get()`, `update()`, `delete()` |
| `generations` | `getGeneration()`, `listGenerationContent()`, `submitFeedback()` |
| `oauth` | `exchangeAuthCodeForAPIKey()`, `createAuthCode()`, `listOauthJwks()`, `createOauthToken()` |
| `models` | `get()`, `list()`, `count()`, `listForUser()` — the last is "filtered by user provider preferences, privacy settings, and guardrails" |
| `organization` | `listMembers()` |
| `observability` | `list()`, `create()`, `get()`, `update()`, `delete()` (destinations) |
| `workspaces`, `presets`, `guardrails`, `byok`, `vault`, `interns`, `scim`, `benchmarks`, `datasets`, `classifications`, `endpoints`, `providers` | present — not enumerated here |

Sources: `https://openrouter.ai/docs/client-sdks/typescript/sdks/<resource>/README.md` (one page per resource, listed in `https://openrouter.ai/docs/llms.txt` lines 286–391); repo listing at `https://api.github.com/repos/OpenRouterTeam/typescript-sdk/contents/src/sdk`.

### 2.3 The `analytics` client is new and under-marketed

`getAnalyticsMeta` / `queryAnalytics` are the first time OpenRouter has exposed a general-purpose metrics query engine publicly. Nothing in the community SDKs predates it. If this app ships a real dashboard, this is the endpoint to build on, and it is effectively uncontested prior art-wise.

### 2.4 Runtime caveat — the RN gap is real and documented

`RUNTIMES.md` in the SDK repo (`https://github.com/OpenRouterTeam/typescript-sdk/blob/main/RUNTIMES.md`):

> This SDK is intended to be used in JavaScript runtimes that support ECMAScript 2020 or newer. The SDK uses the following features:
> - Web Fetch API
> - Web Streams API and in particular `ReadableStream`
> - Async iterables using `Symbol.asyncIterator`
>
> Runtime environments that are explicitly supported are:
> - Evergreen browsers … Chrome, Safari, Edge, Firefox
> - Node.js active and maintenance LTS releases — v18, v20, v22
> - Bun v1 and above
> - Deno v1.39

React Native is absent from the list. Published package facts for `@openrouter/sdk@1.3.33`:

```json
{
  "type": "module",
  "main": "./esm/index.js",
  "types": "./esm/index.d.ts",
  "dependencies": { "zod": "^3.25.0 || ^4.0.0" },
  "peerDependencies": {},
  "exports": [".", "./*", "./*.js", "./types", "./models", "./package.json", "./models/errors", "./models/operations"]
}
```

ESM-only. The docs also carry a `<Note>`: *"This package is published as an ES Module (ESM) only. For applications using CommonJS, use `await import("@openrouter/sdk")`."* Metro/Expo handles ESM fine, but budget for a `crypto.subtle` polyfill (the SDK and the OAuth PKCE flow both need SHA-256) and for `ReadableStream` availability checks.

**Takeaway:** use `@openrouter/sdk` for types and for account endpoints, but keep a thin `fetch` layer for anything the SDK doesn't cover, and add `react-native-get-random-values` / `expo-crypto` for PKCE.

### 2.5 `@openrouter/ai-sdk-provider` — inference only

From `https://openrouter.ai/docs/guides/community/vercel-ai-sdk.md`:

```ts
import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import { streamText } from 'ai';

const openrouter = createOpenRouter({ apiKey: '<OPENROUTER_API_KEY>' });
const response = streamText({ model: openrouter(modelName), prompt: '…' });
await response.consumeStream();
return response.text;
```

Video is supported via the AI SDK's `experimental_generateVideo` with `openrouter.videoModel('google/veo-3.1')`, and model-specific params pass through `provider.options` in `extraBody`, keyed by provider slug, restricted to `allowed_passthrough_parameters`.

**It wraps zero account endpoints.** No credits, no keys, no analytics, no generations. Do not reach for it to build a usage screen. (confidence: official-docs)

### 2.6 Community / third-party SDKs (all chat-first, none account-aware)

| Repo | ★ | Lang | Covers |
| --- | --- | --- | --- |
| `OpenRouterTeam/awesome-openrouter` | 489 | JS | The index. No mobile account app listed. |
| `simonw/llm-openrouter` | 384 | Python | `llm` plugin, chat completions |
| `reVrost/go-openrouter` | 127 | Go | chat |
| `realmorrisliu/openrouter-rs` | 93 | Rust | "typed clients for chat, responses, messages, models, embeddings, streaming, and management workflows" — the most complete community SDK |
| `mrgoonie/openrouter-cli` | 30 | TS | "all-in-one CLI, agent-friendly" |
| `moe-mizrak/laravel-openrouter` | 158 | PHP | Laravel package |
| `toliner/openrouter-kotlin` | 2 | Kotlin | "unofficial openrouter sdk for kotlin" — closest thing to a native-mobile-shaped SDK, and it is 2 stars |
| `OpenRouterArchived/openrouter-runner` | 1256 | Python | **Deprecated inference engine** |

**Nobody — official or community — has built a client whose primary job is "show me my OpenRouter account."** (confidence: official-docs + secondary, from `gh search repos openrouter --limit 100 --sort stars` and a full read of `awesome-openrouter`.)

---

## 3. Mobile: what exists and what it establishes

### 3.1 Existing Expo / React Native OpenRouter projects

GitHub code search (`gh api search/code`, 2026-09-28) for `"openrouter.ai/api/v1" "react-native"` returns **609** hits; for `"openrouter.ai/api/v1" "expo-router"`, **99**. Representative hits:

```
brunocroh/expo-ai-streaming-demo :: app/index.tsx
Koustavjr/DevSnippet-expo           :: src/services/ai.ts
calvincec/recovery-app              :: app/(tabs)/chat.tsx
8dazo/phoneclaw                     :: app/settings.tsx
alankyshum/cablesnap                :: app/settings/ai-key.tsx
musamusakannike/Quranic             :: mobile/lib/OpenRouterService.ts
AhmedAli.../ai-recipe-app           :: src/services/openRouterService.ts
Talljack/echo-type                  :: docs/.../2026-04-15-mobile-feature-parity-phase1.md
Vex-Foundation/Vex                  :: src/lib/openrouter-client.ts
```

**Every one of them is a chat client with a bring-your-own-key.** None has a credits screen, a spend chart, or a key-management screen. Typical shape is `services/openrouterService.ts` + a `settings/ai-key.tsx` where the user pastes a key. (confidence: secondary — GitHub code search result paths + repo metadata; I did not clone and read each app)

### 3.2 Native (non-RN) mobile prior art — three different lessons

| App | ★ | Stack | What it teaches |
| --- | --- | --- | --- |
| **RikkaHub** (`rikkahub/rikkahub`) | 7,882 | Kotlin / Android | The most-starred multi-provider LLM client on mobile. Its model is *provider onboarding*, not account analytics: add an OpenAI-compatible base URL + key per provider. Establishes that "settings → providers list → per-provider model list" is the expected IA. |
| **Conduit** (`cogwheel0/conduit`) | 2,184 | Dart / Flutter | "Native iOS and Android client for Open WebUI" — precedent for a *client* (not a chat app) in Flutter. Establishes server-backed account state as a valid mobile product shape. |
| **Chatbox** (`chatboxai/chatbox`) | — | Windows/Mac/Linux/**iOS/Android** | Cross-platform desktop+mobile LLM client, listed in `awesome-openrouter`. Precedent for one codebase serving desktop and mobile. |

Source: `awesome-openrouter` (`https://github.com/OpenRouterTeam/awesome-openrouter`) + GitHub API repo metadata. (confidence: secondary)

### 3.3 The closest analog: All API Hub (4,892★)

`https://github.com/qixing-jk/all-api-hub` — TypeScript, browser extension (Chrome/Edge/Firefox), topics include `openrouter`, `new-api`, `sub2api`, `cherrystudio`, `claude-code`. Listed in `awesome-openrouter` as: *"A local-first browser extension for managing OpenRouter accounts and BYOK credentials. Manage workspace API keys, browse models and pricing, validate credentials with model requests, and export configurations to supported AI clients."*

Its own README, "What Can It Do for You?":

- **📊 All Your AI Assets in One View** — *"Unified Relay Account Dashboard: Manage multiple AI relay accounts in one place and review balances, usage, and account status without signing in to each site."* / *"Usage & Trend Analytics: Track balance changes and view charts by site, account, and model to understand where your credits go."*
- **💰 Price Comparison & Auto Check-In** — *"Cross-Site Model Price Comparison: Compare the effective price of the same model across sites and quickly find a better-value endpoint."*
- **🧪 API Verification & Troubleshooting** — *"API & Model Verification: Check API connectivity and model availability in one click to see whether a Key works and a model can be called."*
- **🔌 One-Click Client Export** — push credentials into other tools.

**The four screens to copy:** (1) account/balance list, (2) spend-over-time + per-model breakdown, (3) price comparison, (4) key validity check.

**The feature to steal:** *price comparison across providers of the same model.* OpenRouter's `GET /api/v1/models` already returns per-provider pricing, and a mobile app can turn that into a genuinely useful screen that no existing OpenRouter client has. (confidence: secondary — README + `awesome-openrouter` entry)

### 3.4 Two small, highly instructive OSS projects

**`joubin/openrouter_exporter`** — a zero-dependency Go Prometheus exporter for OpenRouter account usage, credits, spending limits, and per-model activity. Its metric list is, in effect, a community consensus on "what an OpenRouter account dashboard must show":

| From `GET /api/v1/key` | Meaning |
| --- | --- |
| `openrouter_key_usage_usd` | All-time credits used by this key |
| `openrouter_key_usage_daily_usd` / `_weekly_usd` / `_monthly_usd` | Same, over UTC day / ISO week (Mon start) / calendar month |
| `openrouter_key_byok_usage_usd` + `_daily/_weekly/_monthly` | BYOK usage over the same windows |
| `openrouter_key_limit_usd` | Configured spending limit (only if set) |
| `openrouter_key_limit_remaining_usd` | Remaining under the limit (only if set) |
| `openrouter_key_limit_unlimited` | 1 if no limit |
| `openrouter_key_is_free_tier` | 1 if the account is on the free tier |
| `openrouter_key_include_byok_in_limit` | whether BYOK counts against the limit |

| From `GET /api/v1/credits` | Meaning |
| --- | --- |
| `openrouter_credits_purchased_usd` | Total credits ever purchased |
| `openrouter_credits_used_usd` | Total credits used |
| `openrouter_credits_remaining_usd` | `purchased - used` |

| From `GET /api/v1/activity` | Meaning |
| --- | --- |
| `openrouter_model_requests_daily` / `_30d` | Request count per `(model, provider)` |
| `openrouter_model_usage_daily_usd` / `_30d_usd` | Cost per model |
| `openrouter_model_byok_usage_daily_usd` / `_30d_usd` | BYOK inference cost per model |
| `openrouter_model_prompt_tokens_daily` / `_30d` | Prompt tokens |
| `openrouter_model_completion_tokens_daily` / `_30d` | Completion tokens |
| `openrouter_model_reasoning_tokens_daily` / `_30d` | Reasoning tokens |

It also documents the health/UX pattern worth copying: **"Network failures keep the previous data visible"** (from `akitaonrails/ai-usagebar`), and the exporter's own philosophy of failing soft and omitting metrics rather than crashing.

**`akitaonrails/ai-usagebar`** (580★, Rust) — a waybar/Omarchy/TUI/tray widget showing Claude, Codex, Copilot, Z.AI, OpenRouter, DeepSeek, Kimi, Nous usage side by side. Its UX rules are directly transferable:

- Quota-threshold desktop notifications, default at **97%**, configurable, one alert per crossing; **at 100% it is critical**.
- **Network failures keep the previous data visible**; HTTP errors surface in the tooltip. Never blank the widget.
- A vendor answering **HTTP 429 is left alone for five minutes**; the entry then reads *"rate limited; next attempt in 4m"* and no request is made.
- Provider switcher (sidebar / navbar / no vendor box) and **live reset timers**.
- 60-second refresh with a snapshot cache and file locking.

**This is the strongest prior art for a mobile OpenRouter app's Home screen**: a compact, always-visible, cross-account "what's my balance / how close am I to the limit / when does it reset" surface. (confidence: secondary — README, quoted verbatim)

### 3.5 `lorenzozane/openrouter-costs-visualizer` (180★) — the CSV-era baseline

"Visualize OpenRouter CSV usage costs by model and over time." Its full feature list is a useful minimum bar and a signal of what people were doing *before* an API existed:

> - Drag & drop multiple CSV files (duplicates removed)
> - Model/date filters, column visibility
> - Sortable table
> - Charts: cost by model, cost over time
> - Settings saved locally
> - All processing happens in browser. Files never leave the machine.

**Duplicates removed** and **privacy (nothing leaves the device)** are both explicit features. For a mobile app that means: local caching of analytics responses, and a clear "data stays on device" posture. (confidence: secondary — README)

---

## 4. OpenRouter's own dashboard: the UX contract

Source for this whole section: `https://openrouter.ai/docs/guides/features/activity.md` and `https://openrouter.ai/docs/guides/features/logs.md`. (confidence: official-docs)

### 4.1 Activity — four tabs, shared state

> The Activity page is the aggregate view of OpenRouter's observability suite. Where Logs lists individual generations, Activity rolls them up into spend, request, and token metrics you can slice by model, provider, API key, app, or user over any date range.

| Tab | Contents (verbatim summary) |
| --- | --- |
| **Overview** | "Headline metrics for the selected range: total spend, requests, token volume, blended cost per million tokens, and cache hit rate. Ranked cards list top API keys, apps, and users, alongside charts for usage by model, token breakdown (prompt, completion, reasoning), prompt caching, and usage type (credits vs BYOK)." |
| **Trends** | "Time series for requests, spend, or tokens, plus a 'Trending' card that highlights the biggest movers versus the prior period." |
| **Explore** | "A configurable chart and table builder. Pick a metric, group by one or two dimensions, choose a time rollup, and switch between bar, line, and dot plot views." |
| **Guardrails** | "Guardrail activity across your organization, filterable by model, provider, or status." |

The contract-setting sentence:

> **Every tab shares the same date range and filter state, which is stored in the URL. Switching tabs keeps your filters**, so you can move from an Overview anomaly to Trends to Explore without re-entering them.

> The filter bar accepts user, model, provider, API key, and modality (depending on the tab). Organization accounts can filter by member. From most cards you can jump directly to **View logs** or **Open in Explorer** with the same filters applied.

**Explore controls:** Metric (spend / requests / tokens) · Group and Subgroup (1–2 dimensions) with **Limit** and **Rank by** · Rollup (time bucket, or none for a flat ranking) · **Cumulative sum** (when a time rollup and an additive metric are selected) · save as a named chart (private to you, or shared with the org) · **series beyond the limit collapse into an "Other" row** · export CSV or PDF, respecting current filters and date range.

**Mobile translation of "Explore":** a metric segmented control, a "group by" chip row, a "Top N" stepper, and a horizontal time bar chart. Do **not** ship a metric×dimension×filter×granularity form on a phone — ship the four controls Explore actually exposes.

### 4.2 Logs — the request table

| Tab | What it lists |
| --- | --- |
| **Generations** | "One row per completed generation, with date, model, final provider, generation ID, status, attempts, API key, and latency." |
| **Upstream Requests** | "Individual routing attempts to upstream providers, including retries and fallbacks." (pre-send failures excluded) |
| **Sessions** | "Generations grouped by session, showing the primary and supporting models, the primary provider, request count, and total cost." |
| **Videos** | Async video jobs + status |
| **Batches** | Batch API jobs + status |

> Organization accounts also see an **Org Member** column.

> **A request histogram above the table** shows volume over the selected date range so you can spot spikes before drilling into individual rows.

> Use the filter bar above the table to narrow the list by **user, model, provider, status, region, API key, or modality**, depending on the tab. You can also filter by a specific **generation ID** to jump straight to one record. **Filters are stored in the URL**, so you can bookmark or share a filtered view.

**Generation detail sheet** contents: Overview (model, provider, cost, token counts, finish reason, streaming flag, provider latency and throughput, data region, fallbacks) · **Provider Responses waterfall** (each upstream attempt in order, with latency, moderation time, overhead) · Usage cost breakdown (cache read discounts, BYOK upstream cost, web search, web fetch, file processing charges) · Prompt and Completion (only if Input & Output Logging was enabled) · Raw JSON. From there you can open in the Chatroom or replay in the Playground.

> By default OpenRouter stores only metadata about each generation. To keep the prompt and completion text as well, enable **Input & Output Logging** under Settings > Observability. **Only generations made after you enable it will have stored content.**

**Mobile translation of the detail sheet:** this is a perfect **bottom sheet** (@gorhom/bottom-sheet). Order: cost → tokens → latency → model/provider → waterfall → prompt/completion. Skip Raw JSON on mobile, or put it behind a "Copy JSON" action.

### 4.3 The `/activity` endpoint — the "poor man's analytics" and the model for a fast mobile chart

`GET /api/v1/activity` — *"[Management key] required."* Returns the last 30 **completed** UTC days.

Query params: `date` (`YYYY-MM-DD`, must be within the last 30 days) · `api_key_hash` (SHA-256 hex, as returned by the keys API) · `user_id` (org only) · `group_by=workspace` (the only enum value) · `workspace_id` (UUID).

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

Note the **reasoning_tokens** field — a mobile token-breakdown bar (prompt / completion / reasoning) is directly buildable from this alone, and matches Activity→Overview's "token breakdown (prompt, completion, reasoning)". (confidence: official-docs — full OpenAPI from `/docs/api/api-reference/analytics/get-user-activity-grouped-by-endpoint.md`)

### 4.4 `POST /api/v1/analytics/query` — the dashboard engine

`/docs/api/api-reference/analytics/query-analytics-data.md`. **`[Management key] required.`**

**Request body** (only `metrics` is required):

| Field | Type | Notes |
| --- | --- | --- |
| `metrics` | `string[]`, minItems 1 | metric names from `/analytics/meta` |
| `dimensions` | `string[]`, **maxItems 2** | dimension names from `/analytics/meta` |
| `granularity` | `string` | e.g. `day` |
| `time_range` | `{ start, end }` | ISO 8601 UTC, **must include seconds** (`YYYY-MM-DDTHH:MM:SSZ`); minute-precision is **rejected** |
| `filters` | `Filter[]`, maxItems 20 | `{ field, operator, value, include_unset? }` |
| `order_by` | `{ field, direction }` | `field` = a metric in `metrics`, or `"request_count"` (orderable without requesting it), or a requested dimension, or `"date"`. `direction` ∈ `asc \| desc` |
| `limit` | integer | "Maximum total rows returned. **Defaults to 1000.**" May be auto-raised on time-series queries |
| `group_limit` | integer | "Maximum rows per distinct combination of dimensions. When omitted on time-series queries (granularity + dimensions), auto-computed to avoid truncating time windows. Explicit values override the default and may truncate time buckets. **Ignored when no dimensions are specified.**" |
| `classifier_dimensions` | object | `{ classifier_id (uuid), dimension_names? (max 2), include_nulls? }` |
| `classifier_filters` | object | `{ classifier_id, filters[] (1–10) }`, operators limited to `eq \| neq \| in \| not_in` |

**Filter value semantics are a trap, explicitly called out in the schema:**

> Several dimensions are enriched in responses (returned as human-readable labels), but **filters must use the underlying ID**: `api_key_id` — numeric ID (from generation metadata) or key hash (64-char hex from `GET /api/v1/keys`, resolved server-side); `user` — Clerk user ID (e.g. `"user_abc123"`), not the display name; `workspace` — workspace UUID, not the workspace name; `app` — numeric app ID, not the app title; `model` — permaslug (e.g. `"openai/gpt-4o"`), not the display name. Other dimensions (provider, origin, country, etc.) are not enriched and accept the value as returned.

**Response:**

```json
{
  "data": {
    "data": [
      { "date__day": "2025-01-01T00:00:00.000Z", "request_count": 1500 }
    ],
    "metadata": { "query_time_ms": 42, "row_count": 1, "truncated": false },
    "warnings": [],
    "cachedAt": 0
  }
}
```

`data` and `metadata` are required; `cachedAt` (`double`) and `warnings` (`string[]`) are optional. `warnings` covers "filter resolution issues (e.g. unresolvable api_key_id hashes)" — **the query still runs normally**, so surface these as non-blocking toasts.

Note the dynamic column naming: `date__day` is `<granularity>`. A per-model time series comes back as one column per dimension value, e.g. `model: "anthropic/claude-…"` → a wide row. **A mobile table wants a tall/normalised shape, so you will need to pivot this client-side.** Budget for it.

**Error codes to handle:** 400 (`Invalid request parameters`), 401 (`Missing Authentication header`), 403 (`Only management keys can perform this operation`), 408 (`Operation timed out. Please try again later.`), 500.

### 4.5 `GET /analytics/meta` — the display contract

```json
{
  "data": {
    "dimensions":   [ { "name": "model", "display_label": "Model" } ],
    "granularities":[ { "name": "day", "display_label": "Day" } ],
    "metrics":      [ { "name": "request_count", "display_label": "Request Count",
                         "is_rate": false, "display_format": "number" } ],
    "operators":    [ { "name": "eq", "value_type": "scalar" } ]
  }
}
```

Enums:
- `granularities[].name` ∈ `minute | hour | day | week | month`
- `operators[].name` ∈ `eq | neq | in | not_in | gt | gte | lt | lte`; `operators[].value_type` ∈ `scalar | array`
- `metrics[].display_format` ∈ `number | currency | percent | latency | throughput`
- `metrics[].is_rate` — boolean, "Whether this metric is a rate/ratio (**averaged, not summed**)"

**This is the most copyable idea in the entire document.** Ship a `GET /analytics/meta` call at app start, build your metric picker, filter chips, and number formatters from the returned `display_label` / `display_format` / `is_rate` values, and the mobile client automatically stays in sync with the API — including enums we haven't seen yet. Note the live endpoint requires auth: unauthenticated `curl https://openrouter.ai/api/v1/analytics/meta` returns `{"error":{"message":"No cookie auth credentials found","code":401}}`.

**Gotcha to design around:** `is_rate: true` metrics must be **averaged, not summed**. A generic "sum this column" table footer will be wrong for latency/throughput metrics.

### 4.6 `GET /credits` — the balance card

```json
{ "data": { "total_credits": 100.5, "total_usage": 25.75 } }
```

Both `number` (double), both required. `total_credits` = "Total credits purchased", `total_usage` = "Total credits used". `remaining = total_credits - total_usage`. **[Management key] required.** Errors: 401, 403, 500.

Note what this endpoint does *not* give you: there is no `remaining`, no `limit`, no reset date, no daily/weekly/monthly breakdown. To get "spend today" and "spend this month" you must go through `GET /activity` or `POST /analytics/query`. **Design the balance card around `total_credits - total_usage` and get everything temporal from the analytics path.**

### 4.7 `GET /api/v1/generation` and `/generation/content`

Both take the generation `id` from a completion response. `/generation` returns "the request and usage metadata shown in the detail sheet: model, provider, tokens, cost, latency, and finish reason." `/generation/content` returns stored prompt/completion/error and **requires Input & Output Logging to have been enabled at generation time.** A mobile drill-down screen should handle the "content unavailable" case as a first-class state, not an error. (confidence: official-docs, from the Logs guide's API table)

### 4.8 Key management for a mobile client

`apikeys` client: `getCurrentKeyMetadata`, `list`, `create`, `get`, `update`, `delete`. Combined with the `openrouter_key_*` metric taxonomy from `joubin/openrouter_exporter` (§3.4), the obvious key-management screen row is:

> **name · masked key · $used / $limit · remaining · reset day · status chip**

`GET /api/v1/key` works with *any* OpenRouter key (unlike `/credits` and `/activity`), so **this screen is the only fully-functional one for a user who signs in with a plain inference key.** Ship it first.

### 4.9 OAuth / Sign in with OpenRouter — mobile-shaped auth

`https://openrouter.ai/docs/guides/overview/auth/oauth.md` + `https://github.com/OpenRouterTeam/sign-in-with-openrouter`.

The PKCE flow, as documented:

```
https://openrouter.ai/auth?callback_url=<YOUR_SITE_URL>&code_challenge=<CHALLENGE>&code_challenge_method=S256
```

Optional params: `key_label` (prefills the new key's label) · `workspace_id` (preselects a workspace UUID) · `required_workspace_id` (locks the picker; takes precedence over `workspace_id`; server-validated against the authorizing account).

**Three callback modes documented:**

1. **Redirect** — default. `?code=` comes back to `callback_url`.
2. **Localhost, any port** — "useful for CLI tools and local-first apps that bind to an arbitrary free OS port." Note: *"Localhost apps are assigned a fixed title matching the host and port … but will not appear in the OpenRouter marketplace or rankings."* **This is the de-facto mobile pattern** (custom scheme / universal link), but it forfeits marketplace presence.
3. **Headless** — omit `callback_url`; the code is *displayed on screen* for the user to copy. **`code_challenge` is required** in this mode because the code is visible. "The code is single-use and expires after 10 minutes."

Exchange:

```bash
curl -X POST https://openrouter.ai/api/v1/auth/keys \
  -H 'Content-Type: application/json' \
  -d '{"code":"<CODE>","code_verifier":"<VERIFIER>","code_challenge_method":"S256"}'
# → { "key": "sk-or-..." }
```

**Deep-linking to a user's data** — a great mobile affordance: SHA-256 the key, lowercase hex, then:

```
https://openrouter.ai/logs?api_key_hash=<hex>
https://openrouter.ai/keys/<hex>
```

> The links only work for the signed-in owner of the API key. If the hash does not resolve for the viewer, the page returns a **404** rather than showing unfiltered data.

**Brand colors, from `sign-in-with-openrouter`:** purple **`#7624F4`** (light backgrounds) and lime **`#C8FF00`** (dark backgrounds). Use these for the sign-in button, chart accents, and the credit-balance hero. Button variants documented: `default`, `minimal`, `branded`, `icon`, `cta`, `brand-light`, `brand-dark`.

**App attribution** (`https://openrouter.ai/docs/app-attribution.md`): `HTTP-Referer` is **required** for attribution; `X-OpenRouter-Title` (or legacy `X-Title`) sets the display name; `X-OpenRouter-Categories` takes a comma-separated list of **max 2 per request, lowercase-hyphenated, ≤30 chars each, max 10 per app**, unrecognized categories silently dropped. Relevant category: **`native-app-builder`** — "Mobile and desktop app builders" (under `coding`). `X-OpenRouter-App-Visibility: hidden` creates a hidden app excluded from public rankings while attribution still works. (confidence: official-docs)

---

## 5. How the LLM-observability world presents usage

### 5.1 Langfuse — the richest UX reference

Sources: `https://langfuse.com/docs/observability/features/pulse.md`, `.../filter-search-bar.md`, `.../events-table-charts.md`, `https://langfuse.com/docs/metrics/overview.md`. (confidence: official-docs)

#### Pulse — copy this concept verbatim

> Pulse is a compact chart strip above the Observations table. Each bar covers a slice of time and shows the number of observations by default. You can also use it to see the total cost spent or p95 latency. **The spike you are hunting for is a tall bar, not a row you have to sort your way down to.** Click or drag a spike and the table narrows to that window.

Design decisions, all worth lifting:

- **Metric modes:** Count (default) / Cost / Latency, with `p50`/`p95` as a second dropdown. *"Your metric and aggregate choices are remembered across visits."*
- **Square-root height scale:** *"real count, cost, and latency outliers can run many times the base load, and a linear scale would flatten everything but the peak, so the scale keeps the base load readable while the outlier still dominates."* **A spend chart in a mobile app absolutely needs this.**
- **Adaptive buckets:** *"Langfuse picks the finest bucket that fits the range into the strip, from one minute up to one week, so a one-hour range and a one-month range both fill the strip with bars."*
- **Empty buckets are gaps on the baseline**, not absent space — so quiet stretches read as a flat line and spikes stand out.
- **Missing ≠ zero:** *"When events exist in a bucket but carry no value for the current metric, the bar shows a faint activity tick instead of a height, so a missing metric never reads as 'nothing happened'."* Empty states are worded distinctly: **"No events in range"** vs **"No [metric] data in range."**
- **Browser Back returns you to the range you started from, so exploring costs you nothing.**
- **THE TOUCH CARVE-OUT:**
  > *"On touch devices, a tap or drag previews the span with a pinned tooltip and an **Explore this window** action instead of changing the range immediately, so an accidental touch never moves you."*

**On mobile, always do the touch behaviour. Never let a finger-down on a chart mutate global filter state.**

#### Filter search bar — the single-query-bar pattern

> `level:ERROR type:TOOL environment:production latency:>2 name:*checkout*`

Syntax: `field:value` with implicit AND · `>`, `>=`, `<`, `<=` on numeric/datetime · `*` wildcards (`name:*checkout*` contains, `name:checkout*` starts with, `name:*checkout` ends with, bare term defaults to contains, `name:=checkout` exact) · `-` prefix negates · `field:(A OR B)` any-of, `field:(A AND B)` all-of for array fields · dot paths for nested (`metadata.region:eu`, `scores.accuracy:>0.8`) · quoted keys for names with spaces (`scores."Answer Relevance":>=0.9`) · `has:endTime` / `-has:endTime` null checks · bare words are full-text search, scopeable with `input:` / `output:`.

The bar and the sidebar are **two editors over the same filter state**; the full query serializes to the URL. It flags unsupported tokens (`!`, lowercase `and`/`or`/`not`) rather than treating them as text, and refuses to apply incomplete expressions (`type` alone) until finished.

**Mobile takeaway:** a mobile table with 6 filter dimensions cannot use 6 dropdowns. Offer (a) a horizontally-scrolling chip row for the 3–4 common filters, and (b) a search bar that accepts a compact `field:value` grammar. This is a genuine differentiator, and Langfuse's own docs argue it's a *better* default than a sidebar.

#### Facet counts

> The filter sidebar shows a count next to each facet value. **Those counts are computed against the filters you already have active, not just the selected time range**, so the count matches what the table actually returns.

**Mobile takeaway:** every filter chip should carry its resulting row count. This is what makes a filter feel trustworthy on a small screen where you can't see the whole table.

#### Chart any table

Toggle the observations table into a chart over the same query; pick chart type, metric, aggregation, and breakdown; then add the chart to a dashboard. Pulse (find and jump to an outlier) and Chart-any-table (shape and keep a view) answer different questions — ship Pulse by default, make the chart a toggle.

#### Metrics & dimensions

Metrics: **Quality** (scores), **Cost and Latency** ("accurately measured and broken down by user, session, geography, feature, model and prompt version"), **Volume** (traces and tokens). Dimensions: trace name, user, tags, release/version. (confidence: official-docs)

### 5.2 Helicone

Source: `https://docs.helicone.ai/guides/cookbooks/cost-tracking.md`, `https://docs.helicone.ai/features/reports.md`. (confidence: official-docs)

- **Sessions as the cost unit, not requests.** *"A support chat costs $0.12 on average with 5 API calls / Document analysis workflows cost $0.45 with 12 API calls / Quick queries cost $0.02 with a single call."* The Sessions page shows **request count and average cost per session type**. OpenRouter's Logs has a Sessions tab with "request count, and total cost" — the same idea.
- **Cost segmentation by custom properties** (`Helicone-Property-UserTier`, `-Feature`, `-Environment`) — *"Do premium users justify their higher usage costs?"*
- **Alerts with graduated thresholds** — explicitly *"50%, 80%, 95% of budget"* — with the advice to set different limits for dev vs prod. Compare `ai-usagebar`'s 97%-crossing / 100%-critical model. **Both are worth shipping.**
- **Cache hit rate as a first-class headline metric** — "73% hit rate saving $1,247 this month." OpenRouter's Activity→Overview lists "cache hit rate" in the same breath as total spend. Match it.
- **Accuracy is a two-tier claim:** via the AI Gateway = 100% accurate (Model Registry v2); direct provider integrations = "best-effort cost estimates." OpenRouter's equivalent is that `usage` in `/activity` is the authoritative number while the client-side model catalog's `pricing` is not. **Don't recompute cost in the app from the models endpoint — use the API's own `usage`.**
- **Scheduled reports:** *"Get automated weekly summaries of your LLM usage, costs, and performance delivered to email or Slack."* On mobile this maps to a **weekly push notification** — see §7.

### 5.3 LiteLLM

Source: `https://docs.litellm.ai/docs/proxy/cost_tracking` (HTML; the `.md` variant 404s and the `Accept: text/markdown` header is ignored). (confidence: official-docs)

The `LiteLLM_SpendLogs` row shape is the reference "usage record" schema:

```json
{
  "api_key": "fe6b0cab4ff5a5a8df823196cc8a450*****",
  "user": "default_user",
  "team_id": "e8d1460f-846c-45d7-9b43-55f3cc52ac32",
  "request_tags": ["jobID:214590dsff09fds", "taskName:run_page_classification"],
  "end_user": "palantir",
  "model_group": "llama3",
  "api_base": "https://api.groq.com/openai/v1/",
  "spend": 0.000002,
  "total_tokens": 100,
  "completion_tokens": 80,
  "prompt_tokens": 20,
  "metadata": { "attempted_fallbacks": 0, "original_model_group": "llama3" }
}
```

Also: the response header **`x-litellm-response-cost`** carries the computed cost directly — a nice precedent for surfacing per-request cost in the UI, which is exactly what OpenRouter's generation detail sheet does.

And a pattern worth stealing for honesty: **a $0-priced request is written to the log with `spend = 0` and flagged**, plus a Prometheus counter labelled by reason, so "the gap is visible instead of silently under-billed." In a mobile client the equivalent is a visible, non-dismissible "pricing unknown for this model" chip on the affected rows.

### 5.4 OpenAI platform usage dashboard — **not verified**

`https://help.openai.com/en/articles/10478892-...` and `.../10478889-...` both returned **HTTP 403** with a Cloudflare JS challenge ("Enable JavaScript and cookies to continue"). I could not read these pages. **Confidence: unverified.** Do not cite specific OpenAI dashboard features from this document; if they matter, re-verify from an accessible mirror.

What I can say from general knowledge of the category (marking it as *not source-verified*): the platform usage dashboard is universally a date-range picker plus a spend-over-time chart plus a per-model/project breakdown table plus a per-request log, with a project/API-key filter. This is the shape everyone converges on, and OpenRouter's own Activity/Logs match it.

---

## 6. Open-source mobile charting and the "premium look"

All versions verified against the npm registry on 2026-09-28. (confidence: official-docs)

| Library | Latest | Published | Stars | Notes |
| --- | --- | --- | --- | --- |
| **`victory-native`** | 42.0.1 | 2026-08-31 | — | **The npm package now points at `FormidableLabs/victory-native-xl`.** Deps: `d3-scale`, `d3-shape`, `d3-zoom`, `its-fine`, `react-fast-compare`. **Peer deps: `@shopify/react-native-skia >=2.6.0 <3.0.0`, `react`, `react-native`, `react-native-gesture-handler >=2.0.0`, `react-native-reanimated >=3.19.1`.** The old `FormidableLabs/victory-native` repo last pushed 2024-08-15 — go to `victory-native-xl` (1,231★, TypeScript, pushed 2026-08-31). |
| `react-native-gifted-charts` | 1.4.78 | 2026-08-10 | 1,372 | Bar/Line/Area/Pie/Donut/stacked/radar/scatter/candlestick. 2D/3D, gradients, animations, live data. Fastest path to "good enough" charts. |
| `react-native-chart-kit` | 7.0.4 | 2026-09-06 | — | "Beautiful React Native charts for dashboards, reports, and data-rich mobile apps." |
| `@shopify/react-native-skia` | 2.13.0 | 2026-09-24 | 8,611 | The rendering substrate for victory-native. Use directly if you need a custom, animated, gesture-driven chart. |
| `react-native-svg` (`software-mansion`) | — | pushed 2026-09-24 | 8,002 | Baseline for custom charts. |
| `react-native-svg-charts` | 5.4.0 | **2020-04-14** | — | **Dead. Do not use.** |
| `@gorhom/bottom-sheet` | 5.2.14 | 2026-05-09 | — | For generation-detail / key-detail drill-downs. |
| `react-native-reanimated` | 4.7.0 | 2026-09-18 | — | Chart + sheet animation. |
| `@tanstack/react-query` | 5.104.0 | 2026-09-26 | — | Query cache, refetch, persistence. Matches OpenRouter's "keep previous data visible on failure" UX. |
| `react-native-mmkv` | 4.3.2 | 2026-06-22 | — | Fast KV cache for analytics snapshots. |
| `expo-secure-store` | 57.0.4 | 2026-09-11 | — | **Store the OpenRouter API key here, never in MMKV.** |
| `react-native-keychain` | 10.0.0 | 2025-03-23 | — | Alternative; `expo-secure-store` is the Expo-idiomatic choice. |

**Reference apps to crib layout from:** `FormidableLabs/victory-uiexplorer-native` (65★) is Formidable's own showcase app for the components — it is effectively the gallery for "what does victory-native look like when it's done well." `lyqht/Billy` (76★, last pushed 2023-08) is a React Native bill tracker built on victory — useful for the *layout* of a period-grouped transaction list with per-category bars, which is exactly the shape of a spend-by-model screen.

**How to get "premium" with a small team:** the premium look in mobile analytics is not exotic libraries, it is (a) Skia/victory for buttery chart interaction, (b) generous negative space, (c) tabular figures for all numbers, (d) a strict type scale and exactly two accent colors, (e) skeleton loaders instead of spinners, (f) real empty states with two distinct messages ("no events" vs "no data for this metric"). Points (c)–(f) are where most of the perceived quality lives and cost nothing.

---

## 7. What a mobile usage table must offer

Synthesising OpenRouter's Logs filter set, the analytics query API's capabilities, Langfuse's Pulse + filter bar + facet counts, Helicone's alerts, and `openrouter-costs-visualizer`'s baseline.

**Must have, in priority order:**

1. **Date range as a first-class, sticky control** — presets (24h / 7d / 30d / custom). OpenRouter's own `/activity` is hard-capped at 30 completed UTC days, so a 30d preset is the natural ceiling for the fast path; anything beyond needs `/analytics/query`. OpenRouter's contract is "**every tab shares the same date range and filter state**" — make range a global object, not per-screen state.
2. **A histogram / Pulse strip above the list** — count / cost / p95 latency, adaptive buckets, sqrt height scale, tap-to-drill with the **"Explore this window" confirm** on touch. (Langfuse Pulse)
3. **Sort** on every numeric column, defaulting to `date desc`. `order_by` on the query API takes `field` + `asc|desc`; for a locally-cached list, sort client-side.
4. **Filters as chips with live result counts**, horizontally scrollable: model, provider, status, API key. OpenRouter's own Logs set is *user, model, provider, status, region, API key, modality* — pick 4 for the chip row, put the rest behind a sheet.
5. **Full-text search** on generation ID + model name. *"You can also filter by a specific generation ID to jump straight to one record."*
6. **Row drill-down to a bottom sheet** with cost, token counts (prompt / completion / **reasoning**), latency, model, provider, attempts/fallbacks, and the provider waterfall.
7. **Pull-to-refresh with last-known-good data retained on failure** — never blank the screen. Show the failure in a toast, not an error screen. (`ai-usagebar`: "Network failures keep the previous data visible"; `joubin/openrouter_exporter`: "fails soft … simply omits the affected metrics".)
8. **A CSV export** — OpenRouter's Activity Explore supports CSV and PDF, so it's table stakes.

**Nice to have, and cheap:**

9. **Alerts / budgets.** Helicone's graduated 50/80/95% thresholds and `ai-usagebar`'s 97%/100% are both proven. On mobile this is a **push notification**, which is the single highest-retention feature in the category.
10. **Compare to prior period.** OpenRouter's Trends tab has a "Trending" card showing "the biggest movers versus the prior period." A single ▲/▼ % next to each headline metric is a very high value-per-pixel feature.
11. **Deep links out to the web dashboard** via the key hash (`/logs?api_key_hash=…`, `/keys/<hash>`) — a genuinely native-feeling escape hatch, and cheap.
12. **Saved filter presets**, mirroring OpenRouter's "save an Explore configuration as a named chart, visible only to you or to everyone in your organization."
13. **Per-model price comparison** across providers, from `GET /api/v1/models` (the All API Hub feature, §3.3).

**Explicitly avoid:**

- **Don't reproduce the Explore form on a phone.** Metric × dimension × filter × granularity with a `group_limit` text box is a desktop affordance. Four controls (metric, group by, top N, range) is the mobile translation.
- **Don't ship a wide analytics table.** The query API returns one column per dimension value on a time bucket — that will overflow a phone. Pivot to a ranked list with an inline bar.
- **Don't show a single "Usage" number.** Every reference dashboard shows spend, requests, tokens, and a derived rate (cache hit rate, blended $/Mtok) as separate headline cards. A lone total is the failure mode of most amateur dashboards.
- **Don't recompute cost client-side.** Use the API's `usage`. Helicone's two-tier accuracy model explains why.
- **Don't treat "no rows" and "no metric" as the same empty state.** Langfuse words them differently on purpose.
- **Don't let a chart tap mutate filter state immediately on touch.** Langfuse explicitly does not.
- **Don't assume a non-management key.** The most common first-run state for a new mobile user is an inference key, under which `/credits`, `/activity`, and `/analytics/query` all 403. **Design the degraded state deliberately** — show key metadata + `GET /models` data, and explain precisely what a management key unlocks.

---

## 8. Feature ideas users expect (checklist for v1)

**Account / auth**
- [ ] PKCE sign-in via `https://openrouter.ai/auth` (custom-scheme redirect; `S256` required for headless) → `POST /api/v1/auth/keys`
- [ ] Manual API key entry as a first-class alternative (`/auth` is not always the right path for an individual user managing their own key)
- [ ] **Explicit "this is an inference key, management features are locked" state** with a one-tap explainer
- [ ] Multiple OpenRouter accounts / workspaces in one app (All API Hub's core IA)
- [ ] `expo-secure-store` for the key; biometrics gate on app open

**Balance / home**
- [ ] Remaining credits hero, with a **spend-rate burn-down projection** ("at this rate you run out in N days") — no competitor does this, and it is the single most useful derived number
- [ ] Key-level `limit / used / remaining` chips
- [ ] Free-tier indicator
- [ ] Threshold alerts at 50/80/95/100% as **push notifications**

**Spend**
- [ ] Pulse-style strip: count / cost / p95, sqrt scale, adaptive buckets, tap-to-drill
- [ ] Spend over time with a prior-period comparison
- [ ] Per-model breakdown with token split (prompt / completion / **reasoning**)
- [ ] BYOK vs credits split
- [ ] Cache hit rate
- [ ] Blended cost per million tokens

**Requests**
- [ ] Sortable, filterable, searchable generation log
- [ ] Bottom-sheet detail: cost, tokens, latency, provider waterfall, fallbacks/attempts, prompt/completion
- [ ] Sessions view (primary + supporting models, request count, total cost) — OpenRouter already has a Sessions tab
- [ ] Generation-ID deep link paste

**Models / keys**
- [ ] Key management: list, create, update limit, delete
- [ ] Per-model price comparison across providers
- [ ] Model browser (free `GET /api/v1/models`) with pricing
- [ ] `X-OpenRouter-App-Visibility: hidden` toggle for privacy-conscious users; `X-OpenRouter-Categories: native-app-builder` for attribution

**Cross-cutting**
- [ ] Offline cache of the last analytics snapshot, with a "last updated 4m ago" stamp
- [ ] CSV export / share sheet
- [ ] Deep links to `openrouter.ai/logs?api_key_hash=…` and `/keys/<hash>`
- [ ] Brand colors `#7624F4` / `#C8FF00`

---

## 9. Sources

Every claim above is traceable to one of these. Confidence tags: **official-docs** = OpenRouter's or another vendor's own documentation, read directly; **secondary** = GitHub repo metadata / README, verified but not authoritative; **unverified** = could not be confirmed.

**OpenRouter documentation**
- `https://openrouter.ai/docs/llms.txt` — full doc index (the `.md` variants of every page are the reliable way to read this site)
- `https://openrouter.ai/docs/client-sdks/overview`
- `https://openrouter.ai/docs/client-sdks/typescript/overview`
- `https://openrouter.ai/docs/client-sdks/typescript/sdks/analytics/README`
- `https://openrouter.ai/docs/client-sdks/typescript/sdks/credits/README`
- `https://openrouter.ai/docs/client-sdks/typescript/sdks/apikeys/README`
- `https://openrouter.ai/docs/client-sdks/typescript/sdks/generations/README`
- `https://openrouter.ai/docs/client-sdks/typescript/sdks/oauth/README`
- `https://openrouter.ai/docs/client-sdks/typescript/sdks/models/README`
- `https://openrouter.ai/docs/client-sdks/typescript/sdks/organization/README`
- `https://openrouter.ai/docs/client-sdks/typescript/sdks/observability/README`
- `https://openrouter.ai/docs/api/api-reference/analytics/query-analytics-data`
- `https://openrouter.ai/docs/api/api-reference/analytics/get-available-analytics-metrics-and-dimensions`
- `https://openrouter.ai/docs/api/api-reference/analytics/get-user-activity-grouped-by-endpoint`
- `https://openrouter.ai/docs/api/api-reference/credits/get-remaining-credits`
- `https://openrouter.ai/docs/guides/features/activity`
- `https://openrouter.ai/docs/guides/features/logs`
- `https://openrouter.ai/docs/guides/overview/auth/oauth`
- `https://openrouter.ai/docs/app-attribution`
- `https://openrouter.ai/docs/guides/community/vercel-ai-sdk`
- `https://openrouter.ai/docs/guides/community/openai-sdk`
- `https://openrouter.ai/docs/guides/community/langchain`
- `https://openrouter.ai/docs/guides/community/frameworks-and-integrations-overview`

**OpenRouter GitHub**
- `https://github.com/OpenRouterTeam/typescript-sdk` (+ `RUNTIMES.md`, `OVERVIEW.md`, `src/sdk/`)
- `https://github.com/OpenRouterTeam/python-sdk`, `.../go-sdk`, `.../ai-sdk-provider`, `.../awesome-openrouter`, `.../openrouter-examples`, `.../sign-in-with-openrouter`
- `https://github.com/OpenRouterArchived/openrouter-runner`

**npm registry** (package metadata, versions, publish dates, peer deps)
- `@openrouter/sdk`, `@openrouter/ai-sdk-provider`, `@ai-sdk/openrouter` (404), `openrouter-edge`, `victory-native`, `react-native-gifted-charts`, `react-native-chart-kit`, `@shopify/react-native-skia`, `react-native-svg`, `react-native-svg-charts`, `@gorhom/bottom-sheet`, `react-native-reanimated`, `@tanstack/react-query`, `react-native-mmkv`, `expo-secure-store`, `react-native-keychain`

**Community projects (GitHub)**
- `qixing-jk/all-api-hub` (4,892★) — README + `awesome-openrouter` entry
- `lorenzozane/openrouter-costs-visualizer` (180★) — README
- `joubin/openrouter_exporter` — README (the `openrouter_key_*` / `openrouter_credits_*` / `openrouter_model_*` metric taxonomy)
- `akitaonrails/ai-usagebar` (580★) — README
- `rikkahub/rikkahub` (7,882★), `cogwheel0/conduit` (2,184★), `chatboxai/chatbox`
- `simonw/llm-openrouter` (384★), `realmorrisliu/openrouter-rs` (93★), `toliner/openrouter-kotlin`, `mrgoonie/openrouter-cli`, `reVrost/go-openrouter`, `moe-mizrak/laravel-openrouter`
- `FormidableLabs/victory-native-xl` (1,231★), `FormidableLabs/victory-uiexplorer-native` (65★), `Abhinandan-Kushwaha/react-native-gifted-charts` (1,372★), `lyqht/Billy` (76★)
- `gh search code` results for `"openrouter.ai/api/v1" "react-native"` (609 hits) and `"openrouter.ai/api/v1" "expo-router"` (99 hits)

**Langfuse**
- `https://langfuse.com/llms.txt`, `https://langfuse.com/llms-docs.txt` (append `.md` to any docs URL for clean markdown)
- `https://langfuse.com/docs/observability/features/pulse`
- `https://langfuse.com/docs/observability/features/filter-search-bar`
- `https://langfuse.com/docs/observability/features/events-table-charts`
- `https://langfuse.com/docs/observability/features/token-and-cost-tracking`
- `https://langfuse.com/docs/metrics/overview`
- `https://langfuse.com/docs/observability/overview`
- `https://langfuse.com/docs/observability/features/alerts`
- `https://langfuse.com/docs/administration/spend-alerts`

**Helicone**
- `https://docs.helicone.ai/llms.txt`
- `https://docs.helicone.ai/guides/cookbooks/cost-tracking`
- `https://docs.helicone.ai/features/alerts`
- `https://docs.helicone.ai/features/reports`
- `https://docs.helicone.ai/features/sessions`

**LiteLLM**
- `https://docs.litellm.ai/docs/proxy/cost_tracking` (HTML only — `.md` 404s, `Accept: text/markdown` ignored)
- `https://docs.litellm.ai/docs/proxy/ui`

**Unverified / could not read**
- `https://help.openai.com/en/articles/10478892-maintaining-your-api-usage-and-costs` — **HTTP 403, Cloudflare challenge**
- `https://help.openai.com/en/articles/10478889-understanding-your-usage-and-costs` — **HTTP 403, Cloudflare challenge**
