# OpenRouter: Completion Endpoints, Streaming, Errors, Rate Limits

Research date: **2026-09-28**. All schemas below are transcribed from the official OpenRouter
docs (markdown variants) and the OpenAPI spec embedded in the API-reference pages, plus live
`curl` probes against `https://openrouter.ai`. Source URL is given next to every section.

**How to reproduce the spec locally** (the docs site is Next.js; the markdown variants work
directly, and each API-reference page embeds the OpenRouter OpenAPI YAML for its own path):

```bash
# every doc page, as markdown
curl -s https://openrouter.ai/docs/llms.txt                      # index of all pages
curl -s https://openrouter.ai/docs/llms-full.txt                 # whole docs corpus, ~4.9 MB
curl -s https://openrouter.ai/docs/api_reference/errors-and-debugging.md
curl -s https://openrouter.ai/docs/api_reference/limits.md
curl -s https://openrouter.ai/docs/api_reference/streaming.md
curl -s https://openrouter.ai/docs/api_reference/parameters.md
curl -s https://openrouter.ai/docs/api/api-reference/chat/create-a-chat-completion.md

# extract the embedded OpenAPI YAML for one endpoint out of its markdown page
python3 - <<'EOF'
import re
s = open('create-a-chat-completion.md').read()
m = re.search(r'````yaml[^\n]*\n(.*?)\n````', s, re.S)
open('/tmp/chat-openapi.yaml', 'w').write(m.group(1))
EOF
```

Note: the task brief's suggested URLs `/docs/api/guides/error-handling`,
`/docs/api/guides/overview/limits`, and `/docs/api/guides/keys/api-keys` do **not** resolve.
The canonical pages are under `/docs/api_reference/*` and `/docs/guides/*`. See
[Open questions](#open-questions).

---

## 1. `POST /api/v1/chat/completions` — the core endpoint

Source: <https://openrouter.ai/docs/api/api-reference/chat/create-a-chat-completion>
(server: `https://openrouter.ai/api/v1`, `operationId: sendChatCompletionRequest`)

### 1.1 Minimum viable request

```bash
curl https://openrouter.ai/api/v1/chat/completions \
  -H "Authorization: Bearer $OPENROUTER_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "openai/gpt-4o",
    "messages": [
      { "role": "system",    "content": "You are a helpful assistant." },
      { "role": "user",      "content": "What is the capital of France?" }
    ],
    "temperature": 0.7,
    "max_tokens": 150
  }'
```

Only `messages` is `required` in the OpenAPI schema (`ChatRequest.required: [messages]`).
`model` is **not** in `required` in the spec, but is required in practice — the compact
"count tokens" API-reference page at the top of the parameters corpus is written as if it were.
Sending no model yields a 400 from the server. Treat `model` (or `models`) as mandatory.

### 1.2 Full request body schema (`ChatRequest`)

Every property, its type, and its enum, straight from the OpenAPI `components.schemas.ChatRequest`.
**Every property is optional; every one is nullable unless noted.**

| Field | Type | Notes / enum |
|---|---|---|
| `messages` | `ChatMessages[]`, `minItems: 1`, **required** | Discriminated on `role`: `system` \| `user` \| `developer` \| `assistant` \| `tool` |
| `model` | `string` (`ModelName`) | e.g. `"openai/gpt-4o"` |
| `models` | `string[]` (`ChatModelNames`) | **Fallback list** — see §1.3 |
| `stream` | `boolean`, default `false` | |
| `stream_options` | `{ include_usage?: boolean }` | `include_usage` is **deprecated and has no effect** — usage is always sent |
| `temperature` | `number` | 0–2, conventional default 1.0 |
| `max_tokens` | `integer` | **Deprecated**, use `max_completion_tokens`. "some providers enforce a minimum of 16" |
| `max_completion_tokens` | `integer` | |
| `top_p` | `number` | 0–1, default 1.0 |
| `top_k` | `integer` | ≥0, default 0 (disabled) |
| `top_a` | `number` | 0–1, default 0.0. Not all providers support it |
| `min_p` | `number` | 0–1, default 0.0. Not all providers support it |
| `frequency_penalty` | `number` | −2.0 to 2.0 |
| `presence_penalty` | `number` | −2.0 to 2.0 |
| `repetition_penalty` | `number` | 0.0 to 2.0, default 1.0. Not all providers support it |
| `stop` | `string` \| `string[]` (maxItems 4) \| `null` | |
| `seed` | `integer` | Deterministic sampling; not guaranteed for all models |
| `logprobs` | `boolean` | |
| `top_logprobs` | `integer` | 0–20; requires `logprobs: true` |
| `logit_bias` | `Record<string, number>` | token-id → −100..100 |
| `response_format` | discriminated on `type` | `text` \| `json_object` \| `json_schema` \| `grammar` \| `python` |
| `tools` | `ChatFunctionTool[]` | OpenAI function-tool shape + `cache_control` |
| `tool_choice` | `"none"` \| `"auto"` \| `"required"` \| `ChatNamedToolChoice` \| `ChatServerToolChoice` | |
| `parallel_tool_calls` | `boolean` \| `null` | documented default `true` |
| `prediction` | `{ type: "content", content: string \| PredictionContentText[] }` | static predicted output |
| `reasoning` | `{ effort?: …, summary?: … }` | `effort` enum: `max` \| `xhigh` \| `high` \| `medium` \| `low` \| `minimal` \| `none` \| `null`; `summary` = `ChatReasoningSummaryVerbosityEnum` (starts `auto`, low/medium/high) |
| `reasoning_effort` | same enum as above | Shorthand for `reasoning.effort`; cannot be combined with a differing `reasoning.effort` |
| `provider` | `ProviderPreferences` | **routing** — see §1.4 |
| `plugins` | discriminated on `id` | `auto-beta-router`, `auto-router`, `context-compression`, `file-parser`, `fusion`, `moderation`, `pareto-router`, `response-healing`, `switchyard-router`, `web`, `web-fetch` — see §1.5 |
| `modalities` | `("text" \| "image" \| "audio")[]` | output modalities for the response |
| `metadata` | `Record<string,string>` | max 16 pairs, 64-char keys, 512-char values |
| `user` | `string` | per-end-user identifier for abuse isolation. If omitted, requests use an **account-level** identity, so provider policy blocks hit the whole account |
| `session_id` | `string`, `maxLength: 256` | Sticky routing key — all requests in a session go to the same provider to maximize prompt cache hits. Body value beats the `x-session-id` header |
| `service_tier` | `auto` \| `default` \| `fast` \| `flex` \| `priority` \| `scale` \| `null` | `fast` is an alias for `priority` |
| `cache_control` | `{ type: "ephemeral", ttl?: … }` | top-level = auto cache breakpoint on last cacheable block |
| `prompt_cache_key` | `string` | |
| `prompt_cache_options` | `{ mode: "explicit", ttl?: string }` | OpenAI GPT-5.6+ only |
| `stop_server_tools_when` | `StopServerToolsWhen[]` (minItems 1) | OR-logic halt conditions for the server-tool agent loop |
| `image_config` | `Record<string, string\|number\|any[]>` | provider-specific image config |
| `trace` | `TraceConfig` | observability trace metadata |
| `debug` | `{ echo_upstream_body?: boolean }` | **streaming only**, dev only — see §1.7 |
| `route` | `fallback` \| `sort` \| `null` | **DEPRECATED** alias for `provider.sort.partition` |
| `web_search_options` | `map` | Documented on the Parameters page for *native* provider web search. **Not present in the OpenAPI `ChatRequest` schema** |
| `include_reasoning` | `boolean` | **Deprecated alias** for `reasoning.exclude`. Documented on the Parameters page, **not in the OpenAPI schema** |
| `structured_outputs` | `boolean` | Documented on the Parameters page, **not in the OpenAPI schema** |
| `verbosity` | `low`\|`medium`\|`high`\|`xhigh`\|`max`, default `medium` | Parameters page; Anthropic maps to `output_config.effort` |
| `usage: { include: true }` | — | **Not found anywhere in the current docs.** Do not send it. Cost is returned in `usage.cost` by default |
| `suffix` | — | **Not found in the current docs or the OpenAPI schema** |

Params page: <https://openrouter.ai/docs/api_reference/parameters>
OpenAPI schema: <https://openrouter.ai/docs/api/api-reference/chat/create-a-chat-completion>

Important default-handling note (Parameters page, verbatim intent): *"When a sampling parameter is
absent from your request, OpenRouter omits it upstream rather than substituting a hardcoded value,
so the provider applies its own default."* Sending `temperature: 1.0` explicitly **is** forwarded
and can change provider-side cache keys. For a mobile client that wants stable output, omit
sampling params rather than pinning them.

### 1.3 `models` — automatic model fallback

Source: <https://openrouter.ai/docs/guides/routing/model-fallbacks>

`models` is an ordered array of model IDs. If the primary errors, OpenRouter tries the next.
With the OpenAI SDK you send `model` (first entry) plus `models` in `extra_body`.

```bash
curl https://openrouter.ai/api/v1/chat/completions \
  -H "Authorization: Bearer $OPENROUTER_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "~anthropic/claude-sonnet-latest",
    "models": ["~anthropic/claude-sonnet-latest", "gryphe/mythomax-l2-13b"],
    "messages": [{ "role": "user", "content": "What is the meaning of life?" }]
  }'
```

- By default **any** error can trigger a fallback, including: context-length validation errors,
  moderation flags on filtered models, rate limiting, downtime.
- **Pricing follows the model that was actually used** — read `model` in the response body.
- Anthropic Messages equivalent: `fallbacks: [{ model: "…" }]`, max 3 entries, `model` field only
  (per-attempt overrides like `max_tokens`/`thinking` are rejected with 400). `fallbacks` cannot be
  combined with `models` (400 if both sent).
- Failover **stops once partial output has reached you** (see §3.4).

### 1.4 `provider` — routing preferences

Source: <https://openrouter.ai/docs/guides/routing/provider-selection>,
schema `ProviderPreferences` in the chat-completion OpenAPI. `additionalProperties: false`.

| Field | Type | Meaning |
|---|---|---|
| `allow_fallbacks` | `boolean` | default `true`. `false` = use only the primary/ordered provider and surface the upstream error. (Note: the TS SDK spells this `allowFallbacks`.) |
| `order` | `string[]` | Ordered provider slugs; router tries them in order, falls back down the list. Setting `order` **disables load balancing**. |
| `only` | `string[]` | Allowed provider slugs. Merged with account-wide allowed providers (request list narrows within the account ceiling; no match ⇒ **404**). |
| `ignore` | `string[]` | Provider slugs to skip. Merged with account-wide ignore list. |
| `data_collection` | `"allow"` \| "deny"` | `deny` = only providers that don't store user data. No match ⇒ error. |
| `zdr` | `boolean` | Restrict to Zero-Data-Retention endpoints |
| `enforce_distillable_text` | `boolean` | Only models whose author allows distillation |
| `require_parameters` | `boolean` | If omitted/`false`, providers receive only the params they support and ignore the rest. `true` filters to providers supporting **all** params you sent. |
| `sort` | `"price"` \| `"throughput"` \| `"latency"` \| `"exacto"` \| `{ by, partition }` | `partition`: `"model"` (default; fallback models stay fallbacks) or `"none"` (sort all endpoints together). Disables load balancing. |
| `quantizations` | `("int4"\|"int8"\|"fp4"\|"mxfp4"\|"nvfp4"\|"fp6"\|"fp8"\|"mxfp8"\|"fp16"\|"bf16"\|"fp32"\|"unknown")[]` | |
| `max_price` | `{ prompt?, completion?, image?, audio?, request? }` all `string` | USD per million tokens / per image / per audio unit / per request |
| `preferred_min_throughput` | `number` \| `PercentileThroughputCutoffs` | tokens/sec |
| `preferred_max_latency` | `number` \| `PercentileLatencyCutoffs` | seconds |
| `options` | `ProviderOptions` | provider-specific passthrough (large schema) |

Default load-balancing strategy (Provider Routing guide, verbatim order):
1. Prioritize providers with no significant outage in the last 30 seconds.
2. Among stable providers, pick lowest-cost, **weighted by inverse square of price**.
3. Remaining providers become fallbacks.

Also: "When you send a request with `tools` or `tool_choice`, OpenRouter makes a best effort to
route to providers known to support tool use. Similarly, if you set a `max_tokens`, then
OpenRouter will only route to providers that support a response of that length."

### 1.5 `plugins` — server-side features

Discriminated on `id`. The `web` plugin replaces the old top-level `plugins:[{id:"web"}]` shape:

```json
{ "id": "web", "enabled": true, "max_results": 5, "engine": "…", "mode": "…",
  "include_domains": ["example.com"], "exclude_domains": ["*.substack.com"],
  "max_uses": 5, "search_prompt": "…", "user_location": { "type": "approximate", "city": "…" },
  "x_search": { … } }
```

`web-fetch`: `{ id, max_uses, max_content_tokens, allowed_domains, blocked_domains }`.
Others: `auto-router`, `auto-beta-router`, `pareto-router`, `switchyard-router`, `fusion`,
`context-compression`, `file-parser`, `moderation`, `response-healing`.

Batch caveat (Batch guide): per request, the `web` plugin, `web_search_options` (except on OpenAI
models that run it natively), and web search tools with an `engine` other than `auto`/`native` are
**rejected**; an `:online` model variant is rejected synchronously with **422**.

### 1.6 Non-streaming response (`ChatResult`)

```json
{
  "id": "chatcmpl-123",
  "object": "chat.completion",
  "created": 1677652288,
  "model": "openai/gpt-4o",
  "system_fingerprint": "fp_44709d6fcb",
  "service_tier": "default",
  "choices": [
    { "index": 0, "finish_reason": "stop",
      "message": { "role": "assistant", "content": "The capital of France is Paris." },
      "logprobs": null }
  ],
  "usage": { "completion_tokens": 15, "prompt_tokens": 10, "total_tokens": 25 }
}
```

`ChatFinishReasonEnum`: `tool_calls` | `stop` | `length` | `content_filter` | `error` | `null`.

`openrouter_metadata` is present **only** when you send `X-OpenRouter-Metadata: enabled` (legacy
header `X-OpenRouter-Experimental-Metadata` also accepted; enum `disabled` | `enabled`). Shape:

```json
{
  "openrouter_metadata": {
    "requested": "openai/gpt-4o",
    "strategy": "direct",              // direct|auto|free|latest|alias|fallback|pareto|bodybuilder|fusion
    "region": "iad",
    "summary": "available=1, selected=OpenAI",
    "attempt": 1,
    "attempts": [ { "provider": "OpenAI", "model": "openai/gpt-4o", "status": 200 } ],
    "is_byok": false,
    "generation_time": 2016,            // ms, dispatch → response body end
    "endpoints": { "total": 3, "available": [ { "provider": "OpenAI", "model": "openai/gpt-4o", "selected": true } ] },
    "params": { "quality_floor": 0.8, "throughput_floor": 100, "version_group": "anthropic/claude-sonnet-4" },
    "pipeline": [ { "type": "guardrail", "name": "…", "summary": "…", "data": {}, "cost_usd": 0.001,
                    "guardrail_id": "grd_abc", "guardrail_scope": "api-key" } ]
  }
}
```

`PipelineStage.type` enum: `guardrail` | `plugin` | `server_tools` | `response_healing` | `context_compression`.
`generation_time` is the number to divide `completion_tokens` by for tokens/sec. It is absent when
no upstream request was dispatched. **This is the single most useful field for a mobile client to
show "which provider answered me and how fast."**

### 1.7 The `usage` object (chat completions)

`ChatUsage` — the *only* place cost is reported. No `total_cost` field; use `cost`.

```json
{
  "prompt_tokens": 10,
  "completion_tokens": 15,
  "total_tokens": 25,
  "cost": 0.0012,                       // number, USD
  "is_byok": false,                     // served with your own provider keys
  "prompt_tokens_details": {
    "cached_tokens": 2,
    "cache_write_tokens": 0,            // only for models with explicit cache-write pricing
    "audio_tokens": 0,
    "video_tokens": 0
  },
  "completion_tokens_details": {
    "reasoning_tokens": 5,
    "audio_tokens": null,
    "accepted_prediction_tokens": null, // from `prediction`
    "rejected_prediction_tokens": null
  },
  "cost_details": {
    "upstream_inference_prompt_cost": 0.0008,
    "upstream_inference_completions_cost": 0.0004,
    "upstream_inference_cost": null,    // total, when upstream reports it
    "server_tool_cost": null            // metered server-tool (e.g. shell sandbox) USD
  },
  "server_tool_use_details": {
    "tool_calls_requested": 2,
    "tool_calls_executed": 2,
    "web_search_requests": 2
  }
}
```

Required: `prompt_tokens`, `completion_tokens`, `total_tokens`. Everything else is nullable/optional.
`server_tool_use_details.web_search_requests` and `tool_calls_requested` **must not be summed**
(provider-native search reports only the former).

`cost` is present by default — there is no `usage: { include: true }` gate in the current API.

### 1.8 `debug` (dev only)

`debug: { echo_upstream_body: true }` emits a **first chunk with `choices: []`** carrying the
transformed upstream body. Works on `/chat/completions` (chunk) and `/responses`
(`response.debug` SSE event). **Streaming only** (ignored when `stream: false`).
With provider fallbacks, one debug chunk is emitted **per attempted provider**. Docs warn:
*"should not be used in production environments… may potentially return sensitive information."*

---

## 2. Streaming

Source: <https://openrouter.ai/docs/api_reference/streaming>

### 2.1 SSE framing

- Content type `text/event-stream`; terminal sentinel is `data: [DONE]`.
- OpenRouter sends **SSE comments as keep-alives**: `: OPENROUTER PROCESSING`.
  **A hand-rolled parser that `JSON.parse`s every `data:` line without first skipping `:`-prefixed
  lines will throw and kill the stream.** This is the #1 streaming bug in mobile clients.
- Buffers must be split on `\n`; partial lines are normal on mobile networks.
- Recommended clients: `eventsource-parser`, `@openai/openai` (or `openai-node`), Vercel AI SDK.
  The OpenRouter `@openrouter/sdk` returns a `ReadableStream` you can `for await` over.

### 2.2 Event types on `/api/v1/chat/completions`

| Event | `data:` payload |
|---|---|
| Debug chunk (only if `debug.echo_upstream_body`) | `ChatStreamChunk` with `choices: []` and a `debug` field |
| Content chunk | `ChatStreamChunk` with `choices[0].delta` (`content`, `role`, `tool_calls`, `reasoning`, `audio`, …) |
| Terminal content chunk | `choices[0].finish_reason` set (`stop` \| `tool_calls` \| `length` \| `content_filter`) plus `native_finish_reason` |
| **Usage chunk** | one choice, content-free delta, `finish_reason` repeated, **plus `usage`** |
| **Error chunk** | top-level `error` + `choices[0].finish_reason: "error"`; stream terminates |
| Sentinel | `data: [DONE]` |

### 2.3 The final usage chunk — and the deliberate OpenAI deviation

OpenAI's spec emits usage with `choices: []`, which crashes many clients that do
`choices[0].delta.content`. OpenRouter intentionally sends **one choice** with an empty delta:

```text
data: {"id":"gen-abc123",...,"choices":[{"index":0,"delta":{"content":"","role":"assistant"},"finish_reason":"stop","native_finish_reason":"stop"}]}
data: {"id":"gen-abc123",...,"choices":[{"index":0,"delta":{"content":"","role":"assistant"},"finish_reason":"stop","native_finish_reason":"stop"}],"usage":{...}}
data: [DONE]
```

Consequences for a client:
- The terminal `finish_reason` appears **twice**. Treat the usage chunk as an accounting frame, not
  a second terminal event — otherwise you will render a duplicate "stop".
- `stream_options.include_usage` is deprecated and a no-op; usage always comes.

Other skins differ: `/responses` reports usage in `response.completed`; `/messages` reports it in
`message_delta` before `message_stop`.

### 2.4 `generation_id`

**Source of truth for a generation id: the `X-Generation-Id` response header**, present on all
endpoints (chat completions, completions, responses, messages). The `id` field in the body serves
the same purpose (`gen-…` in examples, but the OpenAPI examples still show `chatcmpl-123`).
**Expo's `fetch` on iOS/Android does not reliably expose arbitrary response headers**, so plan to
read the id from the first SSE chunk's `id` field and fall back to the header where the platform
allows (e.g. via `XMLHttpRequest`).

### 2.5 Stream cancellation

Abort the request (`AbortController`). For supported providers this stops generation *and billing*.
The docs explicitly list which providers support it — worth checking against your model of choice.

- **Supported:** OpenAI, Azure, Anthropic, Fireworks, Mancer, Recursal, AnyScale, Lepton, OctoAI,
  Novita, DeepInfra, Together, Cohere, Hyperbolic, Infermatic, Avian, XAI, Cloudflare, SFCompute,
  Nineteen, Liquid, Friendli, Chutes, DeepSeek.
- **Not supported:** AWS Bedrock, Groq, Modal, Google, Google AI Studio, Minimax, HuggingFace,
  Replicate, Perplexity, Mistral, AI21, Featherless, Lynn, Lambda, Reflection, SambaNova, Inflection,
  ZeroOneAI, AionLabs, Alibaba, Nebius, Kluster, Targon, InferenceNet.

⚠️ For unsupported providers **you are still billed for the full response** even if the user
navigated away. On mobile this is a real money bug: cancel-then-navigate is common.

### 2.6 Streaming and Expo/RN specifics

- `fetch` in React Native does **not** support streaming response bodies on all versions. Use
  `XMLHttpRequest` with `onprogress`, or `react-native-sse`, or `expo/fetch` (which is built on
  `whatwg-fetch` with streaming support via `XMLHttpRequest` polyfill). Verify before shipping.
- Always attach the auth header — SSE from `EventSource` cannot set headers, so use
  `XMLHttpRequest`/`fetch`-based SSE clients, not the browser `EventSource` constructor.

---

## 3. Errors

Sources: <https://openrouter.ai/docs/api_reference/errors-and-debugging>,
<https://openrouter.ai/docs/api_reference/responses/error-handling>

### 3.1 The error envelope

```ts
type ErrorResponse = {
  error: {
    code: number;                       // == the HTTP status
    message: string;
    metadata?: Record<string, unknown>;
  };
};
```

Live confirmation (no key / bogus key):

```bash
$ curl -s -X POST https://openrouter.ai/api/v1/chat/completions \
    -H "Content-Type: application/json" -H "Authorization: Bearer sk-or-v1-invalid" -d '{}'
{"error":{"message":"User not found.","code":401}}

$ curl -s -X POST https://openrouter.ai/api/v1/chat/completions \
    -H "Content-Type: application/json" -d '{}'
{"error":{"message":"No cookie auth credentials found","code":401}}
```

Note the field **order** differs from the docs (`message` before `code`); do not rely on ordering.

### 3.2 HTTP status → documented meaning

The `StatusCode` component in the Limits page is the canonical short table; the OpenAPI spec adds
413/422/524/529. Combining all sources:

| Status | Meaning (Limits page / OpenAPI) | Mobile client should… |
|---|---|---|
| **200** | Success. *For streaming, errors after this status arrive as SSE events.* | Still check for a top-level `error` field or an empty `content` |
| **400** | Bad Request — invalid/missing params, malformed input, or blocked by CORS | Show a developer-facing message; do **not** retry. Surface `error.metadata.raw` if present |
| **401** | Unauthorized — API key missing, invalid, disabled, or OAuth session expired | Force re-auth / re-enter key. Never retry blindly |
| **402** | Payment Required — account or key out of credits. **Three distinct sub-cases**, see §3.7 | Branch on `error.metadata.limit_source` |
| **403** | Forbidden — insufficient permissions, **guardrail block**, or moderation flag | Show "this message was blocked" with the reason; do **not** auto-retry, a retry will be blocked again |
| **404** | Not found — model/resource doesn't exist, or no provider satisfies `provider.only` ∩ account allowlist | Usually a bad model id; show a model-picker |
| **408** | Request timeout | Retry with backoff (bounded) |
| **413** | Payload too large (OpenAPI) | Trim context; tell the user to shorten |
| **422** | Unprocessable entity — semantic validation failure (OpenAPI). Also used for batch-rejected `:online` variants | Developer error; no retry |
| **429** | Too Many Requests — platform limit (free-model caps, DDoS) **or** upstream provider | Backoff + honor `Retry-After`; check `error.metadata.provider_code` to tell the two apart |
| **500** | Internal server error. `message` is masked generic; `error_type: "server"`; `provider_code` omitted | Retry with backoff, max ~2 attempts, then show error |
| **502** | Bad Gateway — model down or provider returned an invalid/empty response | Retry; consider fallback model |
| **503** | Service Unavailable — no provider meets your routing requirements | Relax `provider` constraints or add fallback models; honor `Retry-After` |
| **504** | Gateway Timeout — provider did not respond in time (OpenAPI, on embeddings/stt) | Retry with backoff |
| **524** | Edge network timeout — provider request timed out at the edge (OpenAPI) | Retry with backoff |
| **529** | **Provider Overloaded** — a distinct OpenRouter status, its own `ProviderOverloadedResponse` schema | Retry after a short delay; enable `allow_fallbacks` |

The prose "Error codes" list on the errors page names only 400, 401, 402, 403, 408, 429, 502, 503.
**500, 504, 524 and 529 are real and appear in the OpenAPI spec** — treat all of 5xx as retryable.

### 3.3 `error_type` — the field to actually branch on

`error.metadata.error_type` is a canonical, stable enum identical across all three API skins.
Full list (OpenAPI `ApiErrorType`):

```
context_length_exceeded, max_tokens_exceeded, token_limit_exceeded, string_too_long,
authentication, permission_denied, payment_required,
rate_limit_exceeded, provider_overloaded, provider_unavailable,
invalid_request, invalid_prompt, not_found, precondition_failed, payload_too_large, unprocessable,
content_policy_violation, refusal,
invalid_image, image_too_large, image_too_small, unsupported_image_format, image_not_found, image_download_failed,
server, timeout, unmapped
```

| `error_type` | HTTP | Meaning |
|---|---|---|
| `context_length_exceeded` | 400 | input+output exceed the model's context window |
| `max_tokens_exceeded` | 400 | generation stopped at `max_tokens`/`max_completion_tokens` |
| `token_limit_exceeded` | 400 | an OpenRouter-enforced token budget (e.g. credit-based cap) was hit |
| `string_too_long` | 400 | a single string field exceeded the provider's per-field char limit |
| `authentication` | 401 | key missing, invalid, or revoked |
| `permission_denied` | 403 | valid key, no permission, or blocked by a guardrail |
| `payment_required` | 402 | account or key out of credits |
| `rate_limit_exceeded` | 429 | request- or token-level limit hit. Honor `Retry-After` |
| `provider_overloaded` | 503 | upstream temporarily overloaded; retry after a short delay |
| `provider_unavailable` | 502 | upstream returned an invalid/empty response |
| `invalid_request` | 400 | malformed or missing parameter |
| `invalid_prompt` | 400 | a message in `messages` is invalid (bad role, empty content) |
| `not_found` | 404 | model/file does not exist |
| `precondition_failed` | 412 | an `If-Match`-style precondition header was not satisfied |
| `payload_too_large` | 413 | body exceeds max size |
| `unprocessable` | 422 | syntactically valid, semantically not processable |
| `content_policy_violation` | 403 | input/output flagged by a filter outside the model (e.g. Gemini `SAFETY`) |
| `refusal` | 403 | provider reported a model refusal **as an error** |
| `invalid_image` | 400 | image corrupt/unreadable |
| `image_too_large` / `image_too_small` | 400 | exceeds provider max / below provider min dimensions |
| `unsupported_image_format` | 400 | format unsupported by provider |
| `image_not_found` | 404 | image URL or file id could not be resolved |
| `image_download_failed` | 400 | OpenRouter could not fetch the image (DNS, timeout, non-200) |
| `server` | 500 | unexpected internal error; message masked |
| `timeout` | 504 | provider did not respond in time |
| `unmapped` | 500 | upstream error that maps to nothing known; `provider_code` may hold the original |

**Content policy nuance that will bite a mobile UI:** a *model* refusal delivered as a successful
response is **not** an error — Chat Completions returns `message.refusal` with
`finish_reason: "content_filter"`; the Responses API returns `status: "completed"` with a `refusal`
content part. Only a *provider-reported* refusal is `error_type: "refusal"` / 403. Check
`message.refusal` before showing a generic error.

**Error code transformation (Responses API, and documented generally):** these four are converted
into a *successful* completion with `finish_reason: "length"` rather than a failure:
`context_length_exceeded`, `max_tokens_exceeded`, `token_limit_exceeded`, `string_too_long`.

**500 masking:** for `500`, `message` is replaced with a generic string and both `provider_code` and
`openrouter_metadata` are omitted. `error_type` is still `server`.

### 3.4 The error object inside a `200`

**This is the single most important behavior for a mobile streaming client.** OpenRouter commits
`200 OK` + headers as soon as the provider accepts the request — *before the first token*. An HTTP
status is final once sent. So:

- **Non-streaming:** you can get `200 OK` whose body contains only an `error` object and **no
  `choices`**. Its `id` is the generation id. **Check for `error` even on 200.**
- **Non-streaming, partial:** the error is embedded in the choice alongside partial content:

```json
{
  "choices": [{
    "message": { "role": "assistant", "content": "partial output..." },
    "finish_reason": "error",
    "error": { "code": 502, "message": "Provider disconnected mid-stream",
               "metadata": { "error_type": "provider_unavailable" } }
  }]
}
```

- **Streaming:** an SSE event with a **top-level `error`** plus `choices[0].finish_reason: "error"`.

Docs, verbatim: *"treat a `200` carrying an `error` chunk with no content as a failure, not a
success."*

Mid-stream error shape:

```ts
type MidStreamError = {
  id: string;
  object: 'chat.completion.chunk';
  created: number;
  model: string;
  provider: string;
  error: {
    code: number;               // HTTP status the error maps to (400, 429, 502, …)
    message: string;
    metadata?: {
      error_type: string;       // canonical typed code
      provider_code?: string;   // original upstream code (omitted on 500s)
    };
  };
  choices: [{ index: 0; delta: { content: '' }; finish_reason: 'error'; native_finish_reason?: string }];
};
```

```text
data: {"id":"gen-abc123","object":"chat.completion.chunk","created":1234567890,"model":"openai/gpt-4o","provider":"OpenAI","error":{"code":429,"message":"Rate limit exceeded","metadata":{"error_type":"rate_limit_exceeded","provider_code":"rate_limited"}},"choices":[{"index":0,"delta":{"content":""},"finish_reason":"error"}]}
```

Verbatim from the docs:
```text
data: {"id":"gen-abc123","object":"chat.completion.chunk","created":1234567890,"model":"openai/gpt-4o","provider":"OpenAI","error":{"code":429,"message":"Rate limit exceeded","metadata":{"error_type":"rate_limit_exceeded"}},"choices":[{"index":0,"delta":{"content":""},"finish_reason":"error"}]}
```

Pre-stream vs mid-stream:

| | Pre-stream (response not committed) | Mid-stream (response committed) |
|---|---|---|
| Transport | HTTP 4xx/5xx + JSON `{error:{…}}` | `200` + SSE `data:` event with top-level `error` |
| Provider failover | **Yes** — OpenRouter silently retries other providers | **No** — stops once output reached you |
| Applicable to | bad key, malformed request, connection error, non-2xx upstream at connect time, all providers exhausted | provider disconnect, provider timeout, token limit mid-generation, output content filter, provider overload mid-stream |

### 3.5 Per-skin error wire formats

`error_type` is the stable field; the **location** differs per skin.

**Chat Completions** — `error.metadata.error_type`, on both the mid-stream chunk and the
non-streaming body.

**Responses (`/api/v1/responses`)** — the native `error.code` vocabulary is lossy; the canonical
value rides at the **top level** as `error_type`:

| internal `error_type` | Responses `error.code` |
|---|---|
| `rate_limit_exceeded` | `rate_limit_exceeded` |
| `context_length_exceeded`, `invalid_request`, `refusal` | `invalid_prompt` |
| `content_policy_violation` | `image_content_policy_violation` |
| `authentication`, `provider_overloaded`, `provider_unavailable`, `timeout`, `server` | `server_error` |
| everything else (incl. `invalid_prompt`) | `server_error` |

```json
{ "id": "resp_abc123", "status": "failed",
  "error": { "code": "server_error", "message": "Invalid credentials" },
  "error_type": "authentication" }
```

Streaming errors are three SSE event types:
1. `{"type":"response.failed","response":{…,"status":"failed","error":{…},"error_type":"…"}}` — terminal
2. `{"type":"response.error","error":{"code":"rate_limit_exceeded","message":"…"}}`
3. `{"type":"error","error":{"code":"invalid_api_key","message":"Invalid API key provided"}}`

**Anthropic Messages (`/api/v1/messages`)** — the canonical value is **inside** `error`, as
`error_type`, alongside the Anthropic-native `error.type`:

| internal `error_type` | Anthropic `error.type` |
|---|---|
| `authentication` | `authentication_error` |
| `permission_denied` | `permission_error` |
| `payment_required` | `billing_error` |
| `not_found`, `image_not_found` | `not_found_error` |
| `rate_limit_exceeded` | `rate_limit_error` |
| `provider_overloaded` | `overloaded_error` |
| `timeout` | `timeout_error` |
| `context_length_exceeded`, `content_policy_violation`, `refusal`, `invalid_request`, … | `invalid_request_error` |
| `provider_unavailable`, `server`, `unmapped`, … | `api_error` |

```json
{ "type": "error",
  "error": { "type": "authentication_error", "message": "Invalid credentials", "error_type": "authentication" },
  "request_id": null }
```

`request_id` is `null` for pre-Router errors (auth) and a `gen-…` id for post-Router errors.
Live confirmation of this exact skin:

```bash
$ curl -s -X POST https://openrouter.ai/api/v1/messages -H "Authorization: Bearer sk-or-v1-invalid" -d '{}'
{"type":"error","error":{"type":"authentication_error","message":"User not found.","error_type":"authentication"},"request_id":null}
```

### 3.6 `Retry-After`

On **429**, **503**, and on **402** whose `error.metadata.limit_source` is
`openrouter_in_flight_budget`, OpenRouter may send a standard `Retry-After` header (seconds).

```http
HTTP/1.1 429 Too Many Requests
Retry-After: 60
```

```ts
const res = await fetch('https://openrouter.ai/api/v1/chat/completions', { ... });
if (res.status === 429 || res.status === 503 || res.status === 402) {
  const retryAfter = Number(res.headers.get('Retry-After'));
  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    await new Promise((r) => setTimeout(r, retryAfter * 1000));
    // retry
  }
}
```

The OpenAI / Anthropic / Vercel AI / OpenRouter SDKs already honor it for the statuses they retry.
**None of them retries a 402** — handle the in-flight-budget 402 yourself.

### 3.7 402 Payment Required — three sub-cases

Branch on `error.metadata.limit_source`, never on the message text.

| `limit_source` | `reason` | Retry? |
|---|---|---|
| `openrouter_in_flight_budget` | `in_flight_budget_exhausted` | **Yes** — wait for `Retry-After` and retry. Transient; can happen with nothing running while recent costs settle |
| `openrouter_key_limit` | (per-key credit cap exhausted) | No, until `limit_reset` |
| `openrouter_credits` | `weight_exceeds_budget` (this single request is larger than your whole budget) or balance too low | No — lower `max_tokens`/prompt size, or add credits |

Every 402 that carries a `limit_source` also carries a human-readable `remedy_hint` (**for humans
reading logs — branch on `limit_source`, not the hint**).

```json
{
  "error": {
    "code": 402,
    "message": "This request would exceed your available credits given your current in-flight requests. Retry after in-flight requests settle, or add credits.",
    "metadata": {
      "reason": "in_flight_budget_exhausted",
      "limit_source": "openrouter_in_flight_budget",
      "remedy_hint": "Retry after your in-flight requests settle (see the Retry-After header). Adding credits at https://openrouter.ai/settings/credits raises your in-flight budget, up to a capped ceiling."
    }
  }
}
```

The in-flight budget: OpenRouter estimates each paid request's cost up front (input tokens + the
`max_tokens`-permitted completion tokens, up to a fixed per-request cap) and holds it against your
balance while it runs. Total holdable = a fraction of your balance up to a fixed ceiling. Token
prices only — per-request fees, plugin charges, and image pricing are excluded. Applies to prepaid
accounts below a balance threshold and newer accounts; **not** to free-model requests, pure-BYOK
requests with no paid plugins, or enterprise/subscription/invoice accounts.

### 3.8 Moderation and guardrail error metadata

```ts
type ModerationErrorMetadata = {
  reasons: string[];         // why the input was flagged
  flagged_input: string;     // the flagged text segment, truncated to 100 chars (middle-truncated with "...")
  provider_name: string;
  model_slug: string;
};
```

Guardrail block on `/chat/completions` and `/responses`:

```json
{ "error": { "code": 403,
  "message": "Request blocked: prompt injection patterns detected",
  "metadata": { "patterns": ["ignore all previous instructions"] } } }
```

With `X-OpenRouter-Experimental-Metadata: enabled` (or `X-OpenRouter-Metadata: enabled`) the 403 also
carries the full `openrouter_metadata` with a `pipeline` array naming the guardrail stage
(`type: "guardrail"`, `name: "regex_pi_detection"`, `guardrail_id`, `guardrail_scope`, `data.engines`).
On `/messages` the block is an Anthropic `permission_error` envelope with `openrouter_metadata` at
the top level when opted in.

### 3.9 "When no content is generated"

Causes: cold-start model warm-up; system scaling up; or **a reasoning model spent the entire
`max_tokens` budget on reasoning** — that last one returns a `200` with `finish_reason: "length"`,
empty `content`, and `usage.completion_tokens_details.reasoning_tokens` close to
`usage.completion_tokens`. **Retrying does not help; raise `max_tokens` or cap reasoning.**

You may still be charged the prompt cost even when nothing is generated. Warm-ups range from
seconds to minutes.

### 3.10 Documented retry policy (summary)

- **429:** retry with **exponential backoff**; honor `Retry-After`. On free variants, buy ≥10 credits
  to raise the daily limit or switch to the paid variant. For provider-side limits, add fallback
  models or relax routing preferences.
- **402 in-flight budget:** honor `Retry-After`, retry.
- **408/500/502/503/504/524/529:** bounded retry with backoff (docs don't give a numeric policy for
  these; the "Handling 429" bullet and the errors page both say retry + back off).
- **400/401/403/404/422/413:** **do not retry.** Fix the request or the credentials.
- The OpenRouter SDK's `runAgentWithRetry` wrapper retries transient errors with exponential backoff
  **but only if no tool calls have executed yet** (avoids double-executing side effects) — a good
  pattern to copy for an agentic mobile client.

---

## 4. Rate limits and credit limits

Source: <https://openrouter.ai/docs/api_reference/limits>

### 4.1 Two independent systems

| Limit type | Governs | Error | Where to check |
|---|---|---|---|
| **Credit limits** | how much you can spend (account balance, per-key caps, in-flight budget) | **402** | `GET /api/v1/key` → `limit_remaining`; `error.metadata.limit_source` |
| **Rate limits** | how many requests you can make (free-model caps, DDoS protection) | **429** | `X-RateLimit-*` headers on the error response |

### 4.2 Per-key or per-account?

**Neither, exactly — limits are governed globally.** The Limits page states verbatim:

> *"Making additional accounts or API keys will not affect your rate limits, as we govern capacity
> globally. We do however have different rate limits for different models, so you can share the load
> that way if you do run into issues."*

So: **not per-key, not per-account.** Credit caps are per-account and per-key; request-count limits
are global/platform-level and differ per model.

### 4.3 `X-RateLimit-*` headers

The **only** three documented, and the important caveat:

> *"Successful inference responses do not include `X-RateLimit-*` headers. When OpenRouter itself
> returns a 429 error for a platform limit, the error response carries `X-RateLimit-Limit`,
> `X-RateLimit-Remaining`, and `X-RateLimit-Reset` headers describing the limit that was hit. When
> every attempted provider returned a retry hint, the error response also carries a `Retry-After`
> header."*

| Header | Meaning |
|---|---|
| `X-RateLimit-Limit` | the limit that was hit |
| `X-RateLimit-Remaining` | remaining in the window |
| `X-RateLimit-Reset` | when the window resets |
| `Retry-After` | seconds to wait (429 / 503 / in-flight-budget 402) |

**You cannot poll remaining quota from successful responses.** To monitor before hitting a limit,
call `GET /api/v1/key`.

### 4.4 Free-tier limits

Applies to free model variants (id ends in `:free`):

| All-time credits purchased | Requests per minute | Requests per day |
|---|---|---|
| < 10 credits | **20** | **50** |
| ≥ 10 credits | **20** | **1000** |

- The per-day counter/ceiling is exposed as `free_model_daily_requests: { used, limit, remaining }`
  on `GET /api/v1/key`. **The per-minute limit is not reported there.**
- The `limit` tier is chosen by **all-time credits purchased**, independent of `is_free_tier`.
- The higher daily ceiling is granted starting **one credit below the threshold** (i.e. at 9 credits)
  to absorb rounding/top-up fees; an account with fewer may report `is_free_tier: false` alongside
  the lower daily ceiling.
- Exempt: accounts/endpoints not subject to free-model limits, and BYOK requests. For those,
  `remaining` reflects tier policy rather than an enforced ceiling.
- Paid variants of the same model have **no platform-level request cap**.
- **DDoS protection:** Cloudflare blocks requests that dramatically exceed reasonable usage.
- A negative credit balance causes 402s **even for free models**; topping back above zero restores them.

There is **no credit-based "requests per minute" formula** in the current docs. Older
OpenRouter docs had a formula of the form "limit = 1 request per $X of credits" — that is **not
present in the current documentation**; treat any recollection of it as stale and unverified.

### 4.5 `GET /api/v1/key`

Live: `GET https://openrouter.ai/api/v1/key` with a bogus key returns
`{"error":{"message":"User not found.","code":401}}` (i.e. the route is real).

```ts
type Key = {
  data: {
    label: string;
    limit: number | null;            // credit limit for the key, null = unlimited
    limit_reset: string | null;      // reset cadence, null = never resets
    limit_remaining: number | null;  // remaining credits, null = unlimited
    include_byok_in_limit: boolean;

    usage: number;                   // all-time credits
    usage_daily: number;             // current UTC day
    usage_weekly: number;            // current UTC week (from Monday)
    usage_monthly: number;

    byok_usage: number;
    byok_usage_daily: number;
    byok_usage_weekly: number;
    byok_usage_monthly: number;

    is_free_tier: boolean;           // whether the user has ever paid

    free_model_daily_requests: { used: number; limit: number; remaining: number };
    // rate_limit: { ... }   // DEPRECATED object, safe to ignore
  };
};
```

### 4.6 429 sources

A 429 can come from (a) OpenRouter's platform limits, or (b) the upstream provider. In case (b),
`error.metadata.provider_code` carries the provider's original code, and **fallback routing retries
other providers automatically** before the error reaches you.

```json
{ "error": { "code": 429, "message": "Rate limit exceeded",
             "metadata": { "error_type": "rate_limit_exceeded" } } }
```

Mid-stream rate limits arrive as an SSE event with `finish_reason: "error"`, not as an HTTP 429,
because the 200 was already committed.

---

## 5. Other completion routes — which are real

Every row below was **verified live** by POSTing with a deliberately invalid key: `401` (or a
400 ZodError for routes that validate the body before auth) means the route exists; `404` means it
does not.

| Route | Real? | Doc | Notes |
|---|---|---|---|
| `POST /api/v1/chat/completions` | ✅ 401 | [chat/create-a-chat-completion](https://openrouter.ai/docs/api/api-reference/chat/create-a-chat-completion) | §1 |
| `POST /api/v1/completions` | ✅ 401 | **no dedicated API-reference page.** Legacy OpenAI text-completions. Referenced in the streaming page ("chat completions, completions, responses, and messages" all return `X-Generation-Id`) | Low confidence on the exact schema; treat as legacy |
| `POST /api/v1/responses` | ✅ 401 | [responses/create-a-response](https://openrouter.ai/docs/api/api-reference/responses/create-a-response), [basic-usage](https://openrouter.ai/docs/api_reference/responses/basic-usage), [error-handling](https://openrouter.ai/docs/api_reference/responses/error-handling) | §5.1 |
| `POST /api/v1/messages` | ✅ 401 | [anthropic-messages/create-a-message](https://openrouter.ai/docs/api/api-reference/anthropic-messages/create-a-message) | §5.2 |
| `POST /api/v1/beta/chat/completions` | ❌ **404** | — | **Does not exist.** Use `/api/v1/chat/completions` |
| `POST /api/v1/embeddings` | ✅ 401 | [embeddings/submit-an-embedding-request](https://openrouter.ai/docs/api/api-reference/embeddings/submit-an-embedding-request) | §5.3 |
| `POST /api/v1/images` | ✅ 400 (Zod) | [images/generate-an-image](https://openrouter.ai/docs/api/api-reference/images/generate-an-image) | The documented path is `/images` |
| `POST /api/v1/images/generations` | ✅ 400 (Zod) | — | Legacy alias, still live; not the documented path |
| `POST /api/v1/audio/transcriptions` | ✅ 401 | [stt/create-transcription](https://openrouter.ai/docs/api/api-reference/stt/create-transcription) | multipart/form-data |
| `POST /api/v1/audio/speech` | ✅ 400 (Zod) | [tts/create-speech](https://openrouter.ai/docs/api/api-reference/tts/create-speech) | returns `audio/*` |
| `POST /api/v1/moderations` | ❌ **404** | — | **Does not exist.** `plugins: [{id:"moderation"}]` is the in-band equivalent |
| `POST /api/v1/rerank` | ✅ 401 | [rerank/submit-a-rerank-request](https://openrouter.ai/docs/api/api-reference/rerank/submit-a-rerank-request) | |
| `POST /api/v1/videos` | ✅ 400 (Zod) | [video-generation/submit-a-video-generation-request](https://openrouter.ai/docs/api/api-reference/video-generation/submit-a-video-generation-request) | path is `/videos`, **not** `/videos/generations` (that 404s) |
| `GET /api/v1/key` | ✅ 401 | [api-keys/get-current-api-key](https://openrouter.ai/docs/api/api-reference/api-keys/get-current-api-key) | §4.5 |
| `GET /api/v1/credits` | ✅ 401 | [credits/get-remaining-credits](https://openrouter.ai/docs/api/api-reference/credits/get-remaining-credits) | |
| `GET /api/v1/models` | ✅ public, no key | [models/list-all-models-and-their-properties](https://openrouter.ai/docs/api/api-reference/models/list-all-models-and-their-properties) | |
| `POST /api/v1/batch` | documented | [batch/*](https://openrouter.ai/docs/api/api-reference/batch/create-a-batch) | Async batches |

### 5.1 Responses API — `POST /api/v1/responses`

**Stateless only.** `store: true` or a non-null `previous_response_id` are rejected with **400** —
you must send the full conversation each time.

```bash
curl -X POST https://openrouter.ai/api/v1/responses \
  -H "Authorization: Bearer $OPENROUTER_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"openai/o4-mini","input":"What is the meaning of life?","max_output_tokens":9000}'
```

```json
{
  "id": "resp_1234567890", "object": "response", "created_at": 1234567890,
  "model": "openai/o4-mini", "status": "completed",
  "output": [{ "type": "message", "id": "msg_abc123", "status": "completed", "role": "assistant",
               "content": [{ "type": "output_text", "text": "…", "annotations": [] }] }],
  "usage": { "input_tokens": 12, "output_tokens": 45, "total_tokens": 57 }
}
```

SSE event types observed in the docs: `response.created`, `response.output_item.added`,
`response.content_part.added`, `response.content_part.delta`, `response.completed` (carries usage),
`response.debug`, plus the three error events in §3.5. The spec also documents `fallbacks` and
`models` equivalents and server tools.

Error codes for this skin: `invalid_prompt` (400), `rate_limit_exceeded` (429),
`image_content_policy_violation` (403), `server_error` (500+) — plus the top-level `error_type`.

### 5.2 Anthropic Messages — `POST /api/v1/messages`

Required: `model`, `messages`. Other fields: `max_tokens`, `system`, `stop_sequences`, `stream`,
`temperature`, `top_p`, `top_k`, `thinking`, `tools`, `tool_choice`, `service_tier`, `speed`,
`metadata`, `cache_control`, `context_management`, `output_config`, `plugins`, `provider`,
`route`, `safeguards`, `session_id`, `stop_server_tools_when`, `trace`, `user`, `user`… plus
**OpenRouter extras**: `models` and `fallbacks`.

Note: **no 402 response is documented for `/messages`** (documented responses are
200/400/401/403/404/429/500/503/529).

```json
{ "id": "msg_abc123", "type": "message", "role": "assistant", "model": "anthropic/claude-sonnet-4",
  "content": [{ "type": "text", "text": "…", "citations": [] }],
  "stop_reason": "end_turn", "stop_sequence": null, "stop_details": null, "container": null }
```

Streaming: named SSE events (`event: content_block_delta`) with `message_delta` before `message_stop`.

### 5.3 Embeddings — `POST /api/v1/embeddings`

Required: `input`, `model`. Optional: `dimensions`, `encoding_format` (`float` | `base64`),
`input_type` (e.g. `search_query`, `search_document`), `provider`, `session_id`, `trace`, `user`.
**No streaming** ("Unlike chat completions, embeddings are returned as complete responses").
Documented statuses: 200, 400, 401, 402, 403, 404, 408, 413, 429, 500, 502, 503, 504, 524, 529.

```json
{ "id": "embd-1234567890", "object": "list", "model": "openai/text-embedding-3-small",
  "data": [ { "object": "embedding", "index": 0, "embedding": [0.0023064255, -0.009327292, 0.015797347] } ],
  "usage": { "prompt_tokens": 8, "total_tokens": 8, "cost": 0.0 } }
```

Guide-level error notes: 400 bad input format; 401 bad key; 402 no credits; 404 model isn't an
embedding model; 429 back off and retry; **529 provider overloaded → enable `allow_fallbacks: true`**.

### 5.4 Images — `POST /api/v1/images`

Required: `model`, `prompt`. Optional: `aspect_ratio` (25 enum values incl. `auto`),
`background` (`auto` | `transparent` | `opaque`), `quality` (`auto` | `low` | `medium` | `high` |
`xhigh` | `max`), `resolution` (`512` | `768` | `1K` | `2K` | `4K`), `output_format`
(`png` | `jpeg` | `webp` | `svg`), `output_compression` (0–100), `n` (1–10), `seed`, `size`,
`stream`, `input_references`, `provider`, `session_id`, `trace`, `user`.

```json
{ "created": 1748372400, "data": [ { "b64_json": "<base64-encoded-image>" } ],
  "usage": { "prompt_tokens": 0, "completion_tokens": 4175, "total_tokens": 4175, "cost": 0.04 } }
```

Streaming partial images arrive as SSE events
`{"data":{"b64_json":"…","partial_image_index":0,"type":"image_generation.partial_image"}}`.

### 5.5 Audio

**STT** `POST /api/v1/audio/transcriptions` (multipart/form-data). Required `file`, `model`.
Optional `language` (ISO-639-1), `temperature`, `response_format` (`json` | `verbose_json`),
`timestamp_granularities[]` (`word`, …), `session_id`, `user`, `trace`.

```json
{ "text": "Hello, this is a test of OpenAI speech-to-text transcription.",
  "usage": { "input_tokens": 83, "output_tokens": 30, "total_tokens": 113, "seconds": 9.2, "cost": 0.000508 } }
```

**TTS** `POST /api/v1/audio/speech`. Required `model`, `input`. Optional `voice`,
`response_format` (`mp3` | `pcm`), `speed`, `input_references` (voice cloning/design),
`provider`, `session_id`, `user`, `trace`. Returns raw `audio/*` bytes — not JSON.

---

## 6. What a mobile client should surface

Not from the docs directly; this is the operational reading of the above.

1. **Never trust the HTTP status on a chat request.** Check for a top-level `error` on `200`
   bodies and for a top-level `error` in every SSE chunk. Render "failed" rather than an empty
   assistant bubble.
2. **Branch on `error.metadata.error_type`, not on the message.** The messages are generic, masked
   on 500, and the same string can appear on different statuses.
3. **One error-message component with these buckets:**
   - *You* — invalid key (401), out of credits (402 / non-in-flight-budget), request too big (413),
     bad params (400/422), blocked by safety (403 + `content_policy_violation`/`refusal`).
   - *Them, try again* — 429 (with countdown from `Retry-After`), 408, 502, 503, 529, 500, 524.
   - *Silently recover, tell nobody* — provider failover, `finish_reason: "length"` from a small
     `max_tokens`, and the in-flight-budget 402 (retry transparently).
4. **Show the provider.** With `X-OpenRouter-Metadata: enabled` you get `openrouter_metadata.strategy`,
   `.endpoints.available[].provider`, `.attempts[]`, and `.generation_time`. On mobile, "answered by
   X in 1.2s" builds trust and explains quality variance between turns.
5. **Cap automatic retries at 2**, exponential backoff with full jitter, cap ~30s, honor
   `Retry-After` first. Do not retry 400/401/403/404/413/422.
6. **Use `models` for graceful degradation** on a free-tier-only client: `["~primary", "~cheap", "~free"]`.
   Read the actual `model` back from the response to label the message.
7. **Stream cancellation on user navigation is a billing event** for unsupported providers. If the
   user hits Stop, either keep the connection and discard the text, or warn.
8. **Never send your account API key from a shipped app.** OpenRouter has OAuth
   (`/api/guides/keys/oauth` territory) and provisioning keys; the auth guide lives at
   `/docs/api_reference/authentication`. Route mobile credentials through your own backend.
9. **Track credits proactively** via `GET /api/v1/key` (`limit_remaining`,
   `free_model_daily_requests.remaining`, `usage_daily`) rather than waiting for a 402.
10. **SSE parsing must skip `:`-prefixed comment lines** and buffer partial lines. Use
    `XMLHttpRequest`/`react-native-sse` in RN since `fetch` streaming support is inconsistent.
11. **On a `200` with `finish_reason: "length"` and empty content**, the fix is to raise
    `max_tokens` or cap reasoning — retrying the identical request will produce the same empty answer.

---

## 7. URL corrections for the research brief

The brief suggested these URLs; the working ones are:

| Suggested | Status | Working URL |
|---|---|---|
| `/docs/api-reference/list-keys` | ✗ 404 | `/docs/api/api-reference/api-keys/list-api-keys` |
| `/docs/api-reference/info` | ✗ | `/docs/api/api-reference/credits/get-remaining-credits` (and `/key`) |
| `/docs/api-reference/credits` | ✗ | `/docs/api/api-reference/credits/get-remaining-credits` |
| `/docs/api-reference/activity` | ✗ | `/docs/api/api-reference/analytics/query-analytics-data`, `.../get-user-activity-grouped-by-endpoint` |
| `/docs/api-reference/generation` | ✗ | `/docs/api/api-reference/generations/...` |
| `/docs/api-reference/list-models` | ✗ | `/docs/api/api-reference/models/list-all-models-and-their-properties` |
| `/docs/api-reference/user-models` | ✗ | `/docs/api/api-reference/models/list-models-filtered-by-user-provider-preferences-privacy-settings-and-guardrails` |
| `/docs/api-reference/model-endpoints` | ✗ | `/docs/api/api-reference/endpoints/list-all-endpoints-for-a-model` |
| `/docs/api-reference/retrieval` | ✗ | `/docs/api/api-reference/embeddings/submit-an-embedding-request` (+ `rerank`) |
| `/docs/api-reference/chat-completion` | ↪️ 308 redirect | `/docs/api/api-reference/chat/create-a-chat-completion` |
| `/docs/api-reference/errors` | ↪️ 308 redirect | `/docs/api_reference/errors-and-debugging` |
| `/api/guides/overview/authentication` | ✗ | `/docs/api_reference/authentication` (verified 200) |
| `/api/guides/keys/api-keys`, `/api/guides/keys/provisioning-keys`, `/api/guides/keys/oauth` | ✗ | `/docs/guides/overview/auth/byok`, `/docs/guides/overview/auth/management-api-keys`, `/docs/guides/overview/auth/oauth`, `/docs/guides/overview/auth/workload-identity-federation` |
| `/api/guides/overview/limits` | ✗ (404 page) | `/docs/api_reference/limits` |
| `/api/guides/keys/api-keys` | ✗ | `/docs/api/api-reference/api-keys/*` |
| `/api/guides/error-handling` | ✗ | `/docs/api_reference/errors-and-debugging` |
| `/docs/llms.txt` | ✅ | works |
| `/docs/llms-full.txt` | ✅ | works (~4.9 MB) |

**Note the two parallel URL families:** `/docs/api/<area>/api-reference/<tag>/<slug>.md` for the
generated OpenAPI pages, versus `/docs/api_reference/<page>.md` and `/docs/guides/<path>.md` for the
hand-written guides. Both serve markdown by appending `.md`.
