# OpenRouter: Credits, Balance, Limits, Billing, Top-ups, Spend Control

Research date: 2026-09-28. Every schema below was extracted from the **live authoritative OpenAPI spec** at
`https://openrouter.ai/openapi.json` (2.37 MB, `openapi: 3.1.0`, 97 paths, server `https://openrouter.ai/api/v1`),
cross-checked against the rendered docs pages (`https://openrouter.ai/docs/**/*.md`), the docs corpus
`https://openrouter.ai/docs/llms-full.txt` (4.85 MB), the official TypeScript SDK source
(`OpenRouterTeam/typescript-sdk`), the `https://openrouter.ai/pricing` JSON-LD block, and live `curl` probes.

> ### The single most important finding for this build
>
> **There is no public API for buying credits, and no public API for reading the account balance with a normal
> inference key.** The entire published OpenAPI surface contains exactly **two** credit paths: `GET /credits`
> and the corpse of `POST /credits/coinbase` (410 Gone). `/credits` requires a **Management API key**, which a
> mobile app can never obtain for itself.
>
> **The app must deep-link to the web for every money action.** `https://openrouter.ai/credits` 308-redirects
> to `https://openrouter.ai/settings/credits`, which 307-redirects to `/sign-in` for an unauthenticated client.
> The only in-app balance signal available to a third-party client holding an ordinary `sk-or-v1-…` key is
> `GET /api/v1/key`, which reports **per-key** usage and limits but contains **no account balance field at all**.
> Design implication: do not build a "Balance" screen that calls `/api/v1/credits`; build a "this key's spend"
> screen from `/api/v1/key` and a "Add credits / Manage billing" button that opens the browser.

---

## Table of contents

1. [Endpoint inventory — the exhaustive answer](#1-endpoint-inventory--the-exhaustive-answer)
2. [`GET /api/v1/credits` — exact shape, units, and the sign question](#2-get-apiv1credits--exact-shape-units-and-the-sign-question)
3. [Is buying credits API-accessible? (top-up)](#3-is-buying-credits-api-accessible-top-up)
4. [`GET /api/v1/key` — the only thing a normal key can read about money](#4-get-apiv1key--the-only-thing-a-normal-key-can-read-about-money)
5. [Per-key credit limits and daily/weekly/monthly resets](#5-per-key-credit-limits-and-dailyweeklymonthly-resets)
6. [Credit limits: the three kinds, and 402 handling](#6-credit-limits-the-three-kinds-and-402-handling)
7. [Rate limits vs credit limits (and why the free-model table looks empty in .md)](#7-rate-limits-vs-credit-limits-and-why-the-free-model-table-looks-empty-in-md)
8. [BYOK billing behavior](#8-byok-billing-behavior)
9. [Spend control surfaces: workspace budgets, guardrails, notifications](#9-spend-control-surfaces-workspace-budgets-guardrails-notifications)
10. [Per-request cost accounting (`usage.cost`)](#10-per-request-cost-accounting-usagecost)
11. [Referral / rewards](#11-referral--rewards)
12. [Currency and units — the full precision picture](#12-currency-and-units--the-full-precision-picture)
13. [What a third-party mobile client can actually do — the availability matrix](#13-what-a-third-party-mobile-client-can-actually-do--the-availability-matrix)
14. [Recommended app architecture](#14-recommended-app-architecture)
15. [Sources](#15-sources)

---

## 1. Endpoint inventory — the exhaustive answer

Machine-filtered over all 97 paths in `https://openrouter.ai/openapi.json` for
`credit|billing|payment|refer|reward|limit|quota|subscri|invoice|top`:

```text
['/credits', '/credits/coinbase']
```

```jsonc
// $ curl -s https://openrouter.ai/openapi.json | jq -r '.paths | keys[]' | grep -i credit
/credits
/credits/coinbase
```

Live probes, unauthenticated and with a syntactically valid but nonexistent key, **2026-09-28**:

```bash
curl -s -o /dev/null -w "%{http_code} %{url_effective}\n" https://openrouter.ai/api/v1/credits/topup      # 404
curl -s -o /dev/null -w "%{http_code} %{url_effective}\n" https://openrouter.ai/api/v1/credits/purchase   # 404
curl -s -o /dev/null -w "%{http_code} %{url_effective}\n" https://openrouter.ai/api/v1/credits/stripe     # 404
curl -s -o /dev/null -w "%{http_code} %{url_effective}\n" https://openrouter.ai/api/v1/referral            # 404
curl -s -o /dev/null -w "%{http_code} %{url_effective}\n" https://openrouter.ai/api/v1/billing             # 404
curl -s -o /dev/null -w "%{http_code} %{url_effective}\n" https://openrouter.ai/api/v1/limits              # 404
curl -s -o /dev/null -w "%{http_code} %{url_effective}\n" https://openrouter.ai/api/v1/quota               # 404
curl -s -o /dev/null -w "%{http_code} %{url_effective}\n" https://openrouter.ai/api/v1/rewards             # 404
curl -s -o /dev/null -w "%{http_code} %{url_effective}\n" https://openrouter.ai/api/v1/credit_grants       # 404

# real, live 410:
curl -s -X POST -H "Authorization: Bearer sk-or-v1-dummy" -d '{}' https://openrouter.ai/api/v1/credits/coinbase
# {"error":{"code":410,"message":"The Coinbase APIs used by this endpoint have been deprecated, so the Coinbase Commerce credits API has been removed. Use the web credits purchase flow instead."}}
```

`GET /api/v1/credits` live, unauthenticated:

```json
{"error":{"message":"No cookie auth credentials found","code":401}}
```

`GET /api/v1/credits` live, `Authorization: Bearer sk-or-v1-dummy` (nonexistent key):

```json
{"error":{"message":"User not found.","code":401}}
```

Note the two distinct 401 messages: with **no** `Authorization` header at all the router rejects on
"no cookie auth credentials"; with a bogus bearer it reaches key lookup and returns "User not found."
A **valid non-management** key is documented to return **403**, not 401 — see §2.

### Management-key-only routes (the full list)

From `https://openrouter.ai/docs/guides/overview/auth/management-api-keys#routes-that-require-a-management-key`
— "The following documented routes reject regular API keys and must be called with a Management API key":

| Group | Routes |
| --- | --- |
| Analytics | `GET /api/v1/activity`, `GET /api/v1/analytics/meta`, `POST /api/v1/analytics/query` |
| API keys | `GET/POST /api/v1/keys`, `GET/PATCH/DELETE /api/v1/keys/{hash}` |
| BYOK | `GET/POST /api/v1/byok`, `GET/PATCH/DELETE /api/v1/byok/{id}` |
| **Credits** | **`GET /api/v1/credits`** |
| Generations | `POST /api/v1/generation/feedback` |
| Guardrails | `/api/v1/guardrails…` (11 routes) |
| Observability | `/api/v1/observability/destinations…` |
| Organization | `GET /api/v1/organization/members` |
| SCIM | `/api/v1/scim…` |
| Workspaces | `/api/v1/workspaces…` incl. `/api/v1/workspaces/{id}/budgets` |

Credits is the **only** money route in that table. There is no `POST /api/v1/credits` anywhere in the spec.

---

## 2. `GET /api/v1/credits` — exact shape, units, and the sign question

Source of truth: `paths./credits.get` in `https://openrouter.ai/openapi.json`; rendered at
`https://openrouter.ai/docs/api/api-reference/credits/get-remaining-credits`.
Guide cross-ref: `https://openrouter.ai/docs/guides/overview/auth/management-api-keys#credits`.

**Spec description (verbatim):** "Get total credits purchased and used for the authenticated user.
[Management key](/docs/guides/overview/auth/management-api-keys) required."
`operationId: getCredits`. No query parameters. No `HTTP-Referer` / `X-Title` relevance.

### Response shape

```json
{
  "data": {
    "total_credits": 100.5,
    "total_usage": 25.75
  }
}
```

Full JSON Schema as published:

```jsonc
{
  "type": "object",
  "required": ["data"],
  "properties": {
    "data": {
      "type": "object",
      "required": ["total_credits", "total_usage"],
      "properties": {
        "total_credits": { "type": "number", "format": "double", "description": "Total credits purchased", "example": 100.5 },
        "total_usage":   { "type": "number", "format": "double", "description": "Total credits used",       "example": 25.75 }
      }
    }
  }
}
```

| Field | Type | Units | Meaning |
| --- | --- | --- | --- |
| `data.total_credits` | JSON **number**, `format: double` | **USD** | Lifetime total credits *purchased* (not current balance) |
| `data.total_usage` | JSON **number**, `format: double` | **USD** | Lifetime total credits *used* |

Both are required. There are no other keys, no `balance`, no `currency`, no timestamps, no per-key breakdown.

### Error responses (from the spec)

| Status | Example body |
| --- | --- |
| 401 | `{"error":{"code":401,"message":"Missing Authentication header"}}` |
| 403 | `{"error":{"code":403,"message":"Only management keys can perform this operation"}}` |
| 500 | `{"error":{"code":500,"message":"Internal Server Error"}}` |

The 403 body is the load-bearing one: **a valid inference key gets 403 here, not 401.** Branch on 403 to show
"this key can't read balance", not "log in again".

### The sign convention — stated honestly

**No official OpenRouter source documents a negative `total_usage`.** I checked and it is not stated in:

- the OpenAPI spec description, schema, or example (`total_usage: 25.75`, positive),
- the TypeScript SDK source (`OpenRouterTeam/typescript-sdk`, `src/models/operations/getcredits.ts`),
  which types it as `totalUsage: number` with the doc comment `/** Total credits used */` and no sign note,
- the rendered docs page, the guides, or the `llms-full.txt` corpus (`total_credits` appears **zero times**
  in the 4.85 MB full-docs corpus; the endpoint is documented only in its own reference page).

The **published example is positive**: `total_usage: 25.75` alongside `total_credits: 100.5`, which reads as
"bought $100.50, spent $25.75", implying **balance = `total_credits - total_usage`**.

**This is a genuine open question and I am marking it `unverified`.** The wire format is a `double`, so a
negative value is representable and the API could legitimately return `-25.75`. Widely-repeated third-party
claims that "usage comes back negative" are **not** traceable to any official page I could reach (WebSearch
and WebFetch were both unavailable this session — the search backend returned
`402 Insufficient credits. Add more using https://openrouter.ai/settings/credits`).

**Engineering recommendation — do not depend on either sign.** Write the parser defensively:

```ts
// Total lifetime spend, sign-agnostic. Handles both documented-positive and
// negative-usage wire formats without a round trip.
const lifetimeSpend = Math.abs(credits.total_usage);
// Same, but only valid if usage is documented-positive; wrong if usage is negative.
const balanceIfPositive = credits.total_credits - credits.total_usage;
// Same, but only valid if usage is negative; wrong if usage is positive.
const balanceIfNegative = credits.total_credits + credits.total_usage;
```

If a live management-key response can be captured during integration, pin the formula to the observed value
and delete the other branch. Until then, `Math.abs()` on `total_usage` is the safe display of *spend*, and the
app should not attempt to display a derived balance at all (see §13).

### curl

```bash
curl -s https://openrouter.ai/api/v1/credits \
  -H "Authorization: Bearer $OPENROUTER_MANAGEMENT_KEY"
```

---

## 3. Is buying credits API-accessible? (top-up)

**No. Top-up is web-only.** Evidence, in order of strength:

1. **The OpenAPI spec has no purchase route.** Full-text path scan of all 97 paths finds only `/credits`
   (GET) and `/credits/coinbase` (POST, deprecated). There is no payment-intent, checkout-session, or
   topup operation anywhere.
2. **`POST /api/v1/credits/coinbase` is removed and returns 410 Gone.** Spec entry, verbatim:
   `deprecated: true`, `operationId: createCoinbaseCharge`, `security: []`, `x-fern-ignore: true`,
   `"This endpoint is deprecated and will never return a 200 response."` Live 410 body quoted in §1.
   Guide: `https://openrouter.ai/docs/cookbook/administration/crypto-api` — "Use the web credits purchase flow
   on your credits page. OpenRouter now uses Coinbase Business Checkouts for active Coinbase credit purchases."
3. **The docs consistently redirect humans, never integrations.** Every 402 in the docs links to
   `https://openrouter.ai/credits` or `https://openrouter.ai/settings/credits`; the 402
   `remedy_hint` string literally says "Adding credits at https://openrouter.ai/settings/credits raises your
   in-flight budget".
4. **Live redirect chain, verified 2026-09-28:**
   ```
   GET https://openrouter.ai/credits            -> 308 -> https://openrouter.ai/settings/credits
   GET https://openrouter.ai/settings/credits   -> 307 -> https://openrouter.ai/sign-in?redirect_url=https%3A%2F%2Fopenrouter.ai%2Fsettings%2Fcredits
   ```
5. **Card / USDC purchase is Stripe-backed and undocumented as an API.** Payment provider is Stripe
   (`https://openrouter.ai/docs/guides/overview/billing-tax` area of the FAQ, "OpenRouter uses Stripe for
   payments and tax handling"), and "Go to `openrouter.ai/settings/credits` and click **Add Credits**" is the
   only documented path. There is no published Stripe integration surface for third parties.

### What the web flow does (from `https://openrouter.ai/pricing` JSON-LD, verbatim)

- Payment methods: "Standard and Business: credit and debit cards, AliPay, and crypto (USDC). Enterprise:
  invoicing and purchase orders through sales."
- Purchase fee: "OpenRouter's fee is charged when you buy credits, **5.5% on Standard and 8% on Business**,
  never on individual requests."
- Auto top-up exists: "you buy credits, **manually or with auto top-up**, and each request deducts its cost
  from your balance." Configuring it is a web-UI action; no API.
- Taxes: "Prices are exclusive of applicable taxes. Where required, VAT/GST may be added on invoices."
  Tax IDs are attached to the Stripe customer record from `https://openrouter.ai/settings/credits`.
- Refunds (FAQ): "Refunds for unused Credits may be requested within twenty-four (24) hours from the time the
  transaction was processed… use the refund button on the Credits page… platform fees are non-refundable.
  Note that cryptocurrency payments are never refundable."
- Expiry (FAQ): "Per our terms, we reserve the right to expire unused credits after one year of purchase."

### Verdict for the mobile client

**Deep-link to the web. There is no native top-up flow and there is no way to build one against a public
endpoint.** Use `Linking.openURL('https://openrouter.ai/settings/credits')`. Do not attempt a Stripe
integration — there is no public session-creation endpoint, and the crypto path that once existed is a 410.

---

## 4. `GET /api/v1/key` — the only thing a normal key can read about money

Source: `paths./key.get` (`operationId: getCurrentKey`) in `https://openrouter.ai/openapi.json`;
guide: `https://openrouter.ai/docs/api_reference/limits#checking-your-limits`.
**This endpoint works with an ordinary inference key.** It is the app's only money-adjacent read.

```bash
curl -s https://openrouter.ai/api/v1/key -H "Authorization: Bearer $OPENROUTER_API_KEY"
```

Documented 200 body (exact spec example):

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
    "organization_id": null,
    "rate_limit": { "interval": "1h", "requests": 1000, "note": "This field is deprecated and safe to ignore." },
    "usage": 25.5,
    "usage_daily": 25.5,
    "usage_monthly": 25.5,
    "usage_weekly": 25.5,
    "workspace_id": "0df9e665-d932-5740-b2c7-b52af166bc11"
  }
}
```

Required fields per the spec: `label`, `limit`, `usage`, `usage_daily`, `usage_weekly`, `usage_monthly`,
`byok_usage`, `byok_usage_daily`, `byok_usage_weekly`, `byok_usage_monthly`, `is_free_tier`,
`is_management_key`, `is_provisioning_key`, `limit_remaining`, `limit_reset`, `include_byok_in_limit`,
`creator_user_id`, `organization_id`, `workspace_id`, `allowed_data_regions`, `free_model_daily_requests`,
`rate_limit`. Optional: `expires_at`. (`is_provisioning_key` is marked `deprecated: true`.)

Field semantics, straight from the spec descriptions (all USD, all `format: double`):

| Field | Type | Spec description |
| --- | --- | --- |
| `usage` | `number` | "Total OpenRouter credit usage (in USD) for the API key" |
| `usage_daily` | `number` | "OpenRouter credit usage (in USD) for the current UTC day" |
| `usage_weekly` | `number` | "…for the current UTC week (Monday-Sunday)" |
| `usage_monthly` | `number` | "…for the current UTC month" |
| `byok_usage*` | `number` | same four, "External BYOK usage (in USD)" |
| `limit` | `number \| null` | "Spending limit for the API key in USD" (`null` = unlimited) |
| `limit_remaining` | `number \| null` | "Remaining spending limit in USD" (`null` = unlimited) |
| `limit_reset` | `"daily" \| "weekly" \| "monthly" \| null` | reset cadence, midnight UTC |
| `include_byok_in_limit` | `boolean` | "Whether to include external BYOK usage in the credit limit" |
| `is_free_tier` | `boolean` | "Whether this is a free tier API key" |
| `is_management_key` | `boolean` | useful to detect the 403-in-advance case on `/api/v1/credits` |
| `free_model_daily_requests` | object | see §7 |
| `rate_limit` | object | **deprecated**, "safe to ignore" — do not render |
| `workspace_id` | `string \| null` | workspace the key spends in |

**There is no `balance`, `credits`, or `total_credits` field here.** This endpoint tells you what *this key*
spent and what *this key* may still spend — not what is left in the account. For a single-key, single-user app
these are close, but they are different quantities and the UI must not label `limit_remaining` as "balance".

Also note: the limits page's TypeScript block describes `usage*` as "Number of credits used" while the
OpenAPI descriptions say "in USD" — treat them as the same USD figure; the limits page is the looser prose.

### The other balance-adjacent reads (all management-key-only)

`GET /api/v1/activity` — 30 completed UTC days, grouped by date × model × endpoint:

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

Query params: `date` (`YYYY-MM-DD`, last 30 days), `api_key_hash`, `user_id` (org accounts only),
`workspace_id` (UUID), `group_by=workspace`. `usage` and `byok_usage_inference` are **positive** USD
quantities (this endpoint's sign is unambiguous — it is a rollup of charges, not a ledger balance).

`POST /api/v1/analytics/query` — the real stats engine. Spend metrics are in USD, token metrics in native
tokens, `cache_hit_rate` is a 0–1 ratio. Known metric names:
`total_usage`, `usage_upstream`, `usage_cache`, `usage_data`, `usage_web`, `usage_file`, `request_count`,
`tokens_prompt`, `tokens_completion`, `tokens_total`, `reasoning_tokens`, `cache_hit_rate`.
Granularity enum: `minute | hour | day | week | month`. Unused component metrics come back as **`null`, not 0**
— e.g. `usage_data` ("discounts") is **typically negative**. `GET /api/v1/analytics/meta` returns the live
metric/dimension/operator/granularity lists; `metrics` in the query body is an open `string[]`, so the meta
endpoint is the only authority on what exists. Note the analytics API has **no "balance"** — it is spend over
a `time_range`, not a wallet. Guide:
`https://openrouter.ai/docs/cookbook/administration/analytics-cost-control`.

---

## 5. Per-key credit limits and daily/weekly/monthly resets

These are the only *actionable* spend controls OpenRouter exposes, and they are **write-only for a third-party
mobile client** (they require a management key to set).

`PATCH /api/v1/keys/{hash}` request body (exact spec schema, `operationId: updateKeys`):

```jsonc
{
  "name": "Updated API Key Name",   // string
  "disabled": false,                // boolean
  "limit": 75,                      // number|null — "New spending limit for the API key in USD"
  "limit_reset": "daily",           // enum: "daily" | "weekly" | "monthly" | null
  "include_byok_in_limit": true     // boolean
}
```

`limit_reset` spec description, verbatim: "New limit reset type for the API key (daily, weekly, monthly, or
null for no reset). **Resets happen automatically at midnight UTC, and weeks are Monday through Sunday.**"

`POST /api/v1/keys` accepts `name` and `limit` (create); the create response is the only place the full
`sk-or-v1-…` secret string is returned. List/get responses carry the masked label only.

`GET /api/v1/keys` example row (from the management-keys guide):

```json
{
  "data": [
    {
      "created_at": "2025-02-19T20:52:27.363244+00:00",
      "updated_at": "2025-02-19T21:24:11.708154+00:00",
      "hash": "<YOUR_KEY_HASH>",
      "label": "sk-or-v1-abc...123",
      "name": "Customer Key",
      "disabled": false,
      "limit": 10,
      "limit_remaining": 10,
      "limit_reset": null,
      "include_byok_in_limit": false,
      "usage": 0,
      "usage_daily": 0,
      "usage_weekly": 0,
      "usage_monthly": 0,
      "byok_usage": 0,
      "byok_usage_daily": 0,
      "byok_usage_weekly": 0,
      "byok_usage_monthly": 0
    }
  ]
}
```

`hash` is a SHA-256 hex string and is the path parameter for get/update/delete.

Security guidance from the docs: "We recommend setting a credit limit on every key. A key with no limit lets
a leaked key or a runaway agent spend your entire balance, including any auto top-ups."

---

## 6. Credit limits: the three kinds, and 402 handling

Source: `https://openrouter.ai/docs/api_reference/limits` (rendered in the repo as
`https://openrouter.ai/docs/api_reference/limits.md`).

The docs' own summary table:

| Limit type | Governs | Error | Where to check |
| --- | --- | --- | --- |
| Credit limits | how much you can spend | 402 | `GET /api/v1/key` → `limit_remaining`; `error.metadata.limit_source` |
| Rate limits | how many requests you can make | 429 | `X-RateLimit-*` headers **on the error response** |

### The three credit limits

1. **Account balance** — "If your account has a negative credit balance, you may see 402 errors, **including
   for free models**." (Free-model gating restated on the pricing page: "a negative balance blocks free
   models until you add credits.")
2. **Per-key credit limits** — `limit` / `limit_reset` / `limit_remaining` on the key.
3. **In-flight spending budget** — a hold on the *estimated* cost of in-flight paid requests, "a fraction of
   your current credit balance, up to a fixed ceiling". Estimation is "the input tokens, plus the completion
   tokens allowed by `max_tokens` up to a fixed per-request cap". "Only token prices are estimated; per-request
   fees, plugin charges, and image pricing are not part of the estimate." Applies only to prepaid accounts
   whose balance is below a threshold and (during rollout) newer accounts; **exempt**: free models,
   entirely-BYOK requests, enterprise / paid-subscription / invoice-billed accounts.

### The 402 error body

`https://openrouter.ai/docs/api_reference/limits#in-flight-spending-budget`:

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

The docs are emphatic: "**branch on `limit_source`, not on the hint text**" — the hint is a human-readable
log line and is not a stable contract; the hint text also hard-codes a web URL.

### `limit_source` values

| `metadata.limit_source` | Meaning | Client action |
| --- | --- | --- |
| `openrouter_credits` | balance can't cover it, **or** `"reason": "weight_exceeds_budget"` (this single request exceeds the whole budget) | show "Add credits" → deep-link `/settings/credits`; offer to lower `max_tokens` |
| `openrouter_key_limit` | the key's `limit` is exhausted | offer to raise the key's limit (management key required) or wait for `limit_reset` |
| `openrouter_in_flight_budget` | `"reason": "in_flight_budget_exhausted"` — transient | read `Retry-After` and retry; **no** user action |

`Retry-After` is set on 429, 503, and on 402 **only** when `limit_source == openrouter_in_flight_budget`.
"A 402 without the header is not a wait-and-retry case." No SDK retries 402 on its own.

`error_type` for 402 is `payment_required`; on the `/api/v1/messages` (Anthropic skin) it maps to
`billing_error`. Status code blurb: "Your account or API key has insufficient credits. Add credits to bring
your balance above zero, or check per-key credit limits."

Also relevant: `token_limit_exceeded` (400) is "a token budget enforced by OpenRouter (e.g. credit-based
cap) was exceeded" — and it is *transformed into a successful completion* with `finish_reason: "length"`
rather than returned as an error, along with `context_length_exceeded`, `max_tokens_exceeded`, and
`string_too_long`.

---

## 7. Rate limits vs credit limits (and why the free-model table looks empty in .md)

**There is no plan-based rate limit on paid models.** From `https://openrouter.ai/pricing` (JSON-LD):
"OpenRouter sets no plan-based rate limit on paid models. A limit you hit there normally comes from the
provider… only very high burst traffic is rejected by OpenRouter's own DDoS protection with a 429."

Free `:free` variant caps (two independent sources agree):

| Credits purchased (all time) | Requests / minute | Requests / day |
| --- | --- | --- |
| Less than **$10** | 20 | 50 |
| At least **$10** | 20 | 1,000 |

Sources: `https://openrouter.ai/pricing` — "Free models are capped at 20 requests per minute and 50 per day,
rising to 1,000 per day once your account has bought at least $10 of credits. Failed attempts count toward
that daily cap, and a negative balance blocks free models until you add credits." Corroborated by the
`https://openrouter.ai/docs/api_reference/limits.md` page source, which exports the constants
`FREE_MODEL_RATE_LIMIT_RPM = 20`, `FREE_MODEL_NO_CREDITS_RPD = 50`, `FREE_MODEL_HAS_CREDITS_RPD = 1000`,
`FREE_MODEL_CREDITS_THRESHOLD = 10`. (These numbers render as blanks in the `.md` text version because the
page interpolates them as MDX components — read them from the page source constants, not the markdown.)

`free_model_daily_requests` schema (`components.schemas.FreeModelDailyRequests`):

```json
{
  "limit": 50,       // integer, "Free-model requests the account may make per UTC day; the ceiling depends
                     // on total credits purchased and is independent of is_free_tier"
  "remaining": 38,   // integer
  "used": 12         // integer
}
```

All three are required. Counter resets at UTC midnight. Caveat from the schema description: "Accounts and
endpoints exempt from free-model limits, and BYOK requests, are not gated by it, so `remaining` reflects the
tier policy rather than an enforced ceiling for them." **The per-minute limit is not reported anywhere.**

`X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset` appear **only on 429 responses** — "Successful
inference responses do not include `X-RateLimit-*` headers." There is no endpoint that reports the account's
rate limit or quota; `GET /api/v1/key` is the closest and it does not expose the RPM ceiling.

Data API (public datasets under `/api/v1/datasets`, `/api/v1/rankings`, `/api/v1/apps`) is gated by any
valid API key and has its own documented caps: "30 requests/minute per key, 500 requests/day per account."

---

## 8. BYOK billing behavior

Source: `https://openrouter.ai/docs/guides/overview/auth/byok`; FAQ
`https://openrouter.ai/docs/faq#credit-and-billing-systems`; pricing page.

- **Model: prepaid credits.** Every account buys credits up front; each request deducts its cost. Standard and
  Business differ only in the purchase fee. Enterprise is "prepaid credits and annual commitments, with
  invoicing" by contract.
- **BYOK fee.** OpenRouter charges **5%** of what the same model/provider would cost normally on OpenRouter,
  **deducted from your OpenRouter credits**. The page source constants are
  `BYOK_FEE_PERCENTAGE = '5'`, `BYOK_PAYG_MONTHLY_LIST_PRICE_THRESHOLD_USD = '$25,000'`,
  `BYOK_ENTERPRISE_MONTHLY_LIST_PRICE_THRESHOLD_USD = '$200,000'`.
- **Free allowance, measured in list-price inference cost per month, not request count:** $25,000/month on
  Standard and Business, $200,000/month on Enterprise. Above the allowance the 5% fee applies.
- **BYOK requests still move through OpenRouter's billing plumbing** unless shared capacity is disabled, so
  they can still produce 402s and are still tracked in `byok_usage*` on `/api/v1/key` and
  `byok_usage_inference` on `/api/v1/activity`.
- **"Shared capacity fallback"** decides whether a BYOK request that falls back to an OpenRouter endpoint
  spends OpenRouter credits. Levels, weakest to strongest: *Use shared capacity* (default);
  *Never use shared capacity for models this key applies to*; *Never use shared capacity for any model on
  this provider*. Manage in `https://openrouter.ai/settings/integrations` — web UI only.
- **BYOK ordering is not configurable**: "OpenRouter **always** prioritizes BYOK endpoints first, regardless of
  where that provider appears in your specified order… There is currently no way to change this behavior."
- **BYOK spend is excluded from budgets and guardrails by default.** Opt in with
  `include_byok_in_limit` (per key) or `include_byok_in_budgets` (per workspace). The included amount is "the
  amount OpenRouter would have charged had the request not used your own provider key".
- **BYOK management is management-key-only**: `/api/v1/byok` CRUD. Manage keys at
  `https://openrouter.ai/integrations` in the web UI.

---

## 9. Spend control surfaces: workspace budgets, guardrails, notifications

### Workspace budgets — the closest thing to a "daily spend limit" API

Source: `https://openrouter.ai/docs/guides/features/workspaces/workspace-budgets`. **Enterprise plan only**,
and **Organization Administrators only** may create/edit/delete (members can read).

Intervals and reset semantics:

| Interval | Resets | Use case |
| --- | --- | --- |
| `daily` | midnight UTC | runaway single-day spend |
| `weekly` | Monday midnight UTC | weekly bursts |
| `monthly` | 1st of month, midnight UTC | fixed monthly allocation |
| `lifetime` | never | hard cap |

Ordering rule: **strictly decreasing as scope narrows** — `lifetime > monthly > weekly > daily`. Violations
return `400 Bad Request`.

Enforcement error is **`403 Forbidden`**, not 402:

```
Workspace monthly budget of $500.00 exceeded. Contact your org admin.
```

"The error names the broadest exceeded interval so users know which limit triggered the block."
"In-flight requests that were already dispatched will complete, so actual spend may slightly exceed the budget
limit."

API (management key, account-level):

```bash
curl https://openrouter.ai/api/v1/workspaces/$WORKSPACE_ID/budgets \
  -H "Authorization: Bearer $MANAGEMENT_KEY"

curl -X PUT https://openrouter.ai/api/v1/workspaces/$WORKSPACE_ID/budgets/monthly \
  -H "Authorization: Bearer $MANAGEMENT_KEY" -H "Content-Type: application/json" \
  -d '{"limit_usd": 1000, "include_byok_in_budgets": true}'

curl -X DELETE https://openrouter.ai/api/v1/workspaces/$WORKSPACE_ID/budgets/monthly \
  -H "Authorization: Bearer $MANAGEMENT_KEY"
```

List response:

```json
{
  "data": [
    {
      "id": "770e8400-e29b-41d4-a716-446655440000",
      "workspace_id": "880e8400-e29b-41d4-a716-446655440000",
      "limit_usd": 1000,
      "reset_interval": "monthly",
      "created_at": "2025-08-24T10:30:00Z",
      "updated_at": "2025-08-24T15:45:00Z"
    }
  ],
  "include_byok_in_budgets": false
}
```

`include_byok_in_budgets` sits **alongside** `data`, applies workspace-wide, and **must be omitted to leave it
unchanged** — sending `false` explicitly turns inclusion off. It is also returned on `GET
/api/v1/workspaces/{id}`.

`limit_usd` is a JSON **number** in USD (not a string). Delete is idempotent: `{"deleted": true}`.

### Guardrail budgets

Same mechanics on the guardrail resource (`include_byok_in_budgets` on guardrails too). "By default, BYOK
inference spend does **not** count toward guardrail budgets… a budget limit can appear far from its cap even
after significant BYOK usage." All `/api/v1/guardrails*` routes are management-key-only.

### Notifications — web UI only, email only

`https://openrouter.ai/docs/guides/features/notifications` → configured at
`https://openrouter.ai/settings/notifications`. Three relevant alerts:
**Low balance alert** ("A dollar amount, $100 by default. The alert fires when the balance drops below it. A
balance hovering near the line does not re-alert"), **Workspace budget limit** (percentage, Enterprise), and
**API key spend limit** (percentage of an already-configured limit; per key on the key's page, Enterprise).
Slack and custom-webhook delivery are "part of the Enterprise private preview." **There is no API to read or
set notification preferences** — treat as web-only.

---

## 10. Per-request cost accounting (`usage.cost`)

The only money figure a mobile client can get **without any extra endpoint**: it's in every chat-completion
response. Source: `https://openrouter.ai/docs/cookbook/administration/usage-accounting`.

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

TypeScript (from the API reference, verbatim):

```ts
type ResponseUsage = {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details?: { cached_tokens: number; cache_write_tokens?: number; audio_tokens?: number; video_tokens?: number };
  completion_tokens_details?: { reasoning_tokens?: number; audio_tokens?: number; image_tokens?: number };
  cost?: number;                 // "Cost in credits (optional)" — USD
  is_byok?: boolean;             // "Whether request used Bring Your Own Key"
  cost_details?: {
    upstream_inference_cost?: number;
    upstream_inference_prompt_cost: number;
    upstream_inference_completions_cost: number;
    server_tool_cost?: number | null;  // "Metered server-tool execution cost (e.g. shell sandbox time), billed in USD"
  };
  server_tool_use?: { web_search_requests?: number };
};
```

`cost` is the user-visible charge; `cost_details.upstream_inference_cost` is what the upstream provider charged
OpenRouter. `cost`, `cost_details`, and `is_byok` are all **optional** — a BYOK-served request may omit them,
so the app must treat "no cost field" as "billed by your provider" rather than "free".

`usage: { include: true }` and `stream_options: { include_usage: true }` are **deprecated and have no effect** —
usage is always returned. For streaming, usage arrives exactly once in the final chunk before `[DONE]`.

Failed/fallback attempts: "An attempt that errors is not charged for its model tokens, so with fallback you pay
only for the run that answers" — but "auxiliary services that already ran, such as web search or file parsing,
may still be billed" (Zero Completion Insurance).

---

## 11. Referral / rewards

**Nothing exists.** `grep -i referral` over the 4.85 MB `llms-full.txt` corpus returns **zero hits**. The path
scan of all 97 OpenAPI paths finds nothing matching `refer|reward`. Live probes:

```text
GET/POST /api/v1/referral          -> 404 {"error":{"message":"Not Found","code":404}}
GET/POST /api/v1/rewards           -> 404
GET/POST /api/v1/referral/code     -> 404
GET/POST /api/v1/credit_grants     -> 404
```

If OpenRouter has a referral program, it is not in the docs corpus and not in the public API. Do not build a
referral surface. If it exists in the web UI, link out like any other money action.

---

## 12. Currency and units — the full precision picture

| Surface | Encoding | Unit | Precision risk |
| --- | --- | --- | --- |
| `GET /api/v1/models` → `pricing.*` | **strings**, e.g. `"0.000004"` | USD per token (per request / per image etc.) | must `parseFloat`; never use as a number directly |
| `GET /api/v1/credits` → `total_credits`, `total_usage` | **JSON numbers** (`format: double`) | USD | IEEE-754; safe to a couple of decimal places at account scale |
| `GET /api/v1/key` → `usage*`, `byok_usage*`, `limit*` | **JSON numbers** (`format: double`) | USD | same |
| `GET /api/v1/activity` → `usage`, `byok_usage_inference` | JSON numbers | USD | same |
| `POST /api/v1/analytics/query` → `total_usage`, `usage_*` | JSON numbers; **unused components are `null`, not 0** | USD | `usage_data` (discounts) is **typically negative** |
| `PATCH/POST /api/v1/keys` → `limit` | JSON number \| null | USD | same |
| `.../budgets` → `limit_usd` | JSON number | USD | same |
| chat completion → `usage.cost`, `usage.cost_details.*` | JSON numbers, **optional** | USD | absent on BYOK-served requests |

**Direct answer to the question asked: `/api/v1/credits` is NOT stringified like `/api/v1/models` pricing.**
Credits/usage/limit figures are `type: number, format: double`. Only the *per-token model pricing* catalog is
stringified. Confirmed both ways: spec schemas above, and live `/api/v1/models` (already-established ground
truth) where `pricing.prompt` is `"0.000004"`.

Base currency is **USD**. "OpenRouter uses a credit system where the base currency is US dollars. All of the
pricing on our site and API is denoted in dollars" (`https://openrouter.ai/docs/faq#credit-and-billing-systems`).
No currency field, no multi-currency support in any documented API.

---

## 13. What a third-party mobile client can actually do — the availability matrix

Assumption: the app holds an ordinary `sk-or-v1-…` inference key, obtained either by the user pasting it or
via the OAuth PKCE flow (`https://openrouter.ai/docs/guides/overview/auth/oauth`, which returns a **normal**
key — there is no documented management-key scope for OAuth).

| Capability | Endpoint | Normal key | Management key | Web UI only |
| --- | --- | --- | --- | --- |
| **Account credit balance** | `GET /api/v1/credits` | ❌ **403** | ✅ | — |
| **Lifetime credits purchased / used** | same | ❌ 403 | ✅ | — |
| Buy / top up credits | — | ❌ | ❌ | ✅ **only** (`/settings/credits`) |
| Configure auto top-up | — | ❌ | ❌ | ✅ only |
| Set a Stripe tax ID | — | ❌ | ❌ | ✅ only |
| Request a refund (24h) | — | ❌ | ❌ | ✅ only (button on Credits page) |
| Crypto / USDC purchase | `POST /api/v1/credits/coinbase` | ❌ | ❌ | ❌ **410 Gone, permanently removed** |
| This key's spend (total/day/week/month) | `GET /api/v1/key` | ✅ | ✅ | — |
| This key's spend cap + remaining | `GET /api/v1/key` | ✅ read | ✅ read+write | ✅ |
| Set a key's credit limit / `limit_reset` | `PATCH /api/v1/keys/{hash}` | ❌ 403 | ✅ | ✅ |
| List / create / delete keys | `/api/v1/keys` | ❌ 403 | ✅ | ✅ |
| 30-day usage rollup | `GET /api/v1/activity` | ❌ 403 | ✅ | ✅ (`/activity`) |
| Arbitrary spend analytics | `POST /api/v1/analytics/query` | ❌ 403 | ✅ | ✅ |
| Free-model daily request counter | `GET /api/v1/key` → `free_model_daily_requests` | ✅ | ✅ | — |
| Rate-limit headers / RPM quota | `X-RateLimit-*` on 429 only | ✅ (error path only) | ✅ | — |
| Workspace daily/weekly/monthly/lifetime budgets | `/api/v1/workspaces/{id}/budgets` | ❌ 403 | ✅ **Enterprise + org admin** | ✅ |
| Guardrail budgets | `/api/v1/guardrails*` | ❌ 403 | ✅ | ✅ |
| Balance/spend email alerts | — | ❌ | ❌ | ✅ only |
| Referral / rewards | — | ❌ | ❌ | ❌ **nothing exists** |
| Per-request cost | `usage.cost` in the completion response | ✅ | ✅ | — |

**The distinction, stated plainly:** *read your own key's counters → API. Read the account's wallet → management
key only. Move money → web browser only.*

Three implications for the build:

1. **A "Balance" screen is not buildable against the public API.** If the product promises a balance, it must
   either (a) ask the user for a management key (bad: it can create/delete every key in the account, and the
   docs strongly discourage shipping one in client-side code), or (b) show key-scoped numbers from
   `/api/v1/key` and label them honestly ("this key", not "your account").
2. **Every purchase, refund, tax-ID, and auto-top-up affordance is a `Linking.openURL` to
   `https://openrouter.ai/settings/credits`.** There is no alternative, and `POST /api/v1/credits/coinbase`
   is a dead end that will never return 200 again.
3. **A negative balance blocks even free models**, so the 402 path is not a paid-tier edge case. Handle 402 as
   a first-class state on every request, with a "Add credits" button, not as a generic error toast.

---

## 14. Recommended app architecture

```ts
// 1. The one call you can always make.
type KeyInfo = {
  data: {
    usage: number; usage_daily: number; usage_weekly: number; usage_monthly: number;
    byok_usage: number; byok_usage_daily: number; byok_usage_weekly: number; byok_usage_monthly: number;
    limit: number | null; limit_remaining: number | null;
    limit_reset: 'daily' | 'weekly' | 'monthly' | null;
    include_byok_in_limit: boolean;
    is_free_tier: boolean; is_management_key: boolean;
    free_model_daily_requests: { used: number; limit: number; remaining: number };
    // NOTE: no balance field. do not invent one.
  };
};

// 2. 402 handling — branch on limit_source, never on message text.
type Error402 = {
  error: {
    code: 402;
    message: string;
    metadata?: {
      reason?: 'in_flight_budget_exhausted' | 'weight_exceeds_budget';
      limit_source?: 'openrouter_credits' | 'openrouter_key_limit' | 'openrouter_in_flight_budget';
      remedy_hint?: string;   // unstable, human-facing, do not parse
    };
  };
};

function on402(e: Error402, res: Response) {
  const src = e.error.metadata?.limit_source;
  if (src === 'openrouter_in_flight_budget') return retryAfter(res);          // transient, honor Retry-After
  if (src === 'openrouter_key_limit')        return offerRaiseKeyLimit();    // needs a management key
  return deepLink('https://openrouter.ai/settings/credits');                // openrouter_credits
}

// 3. Optional balance probe — expect 403 for a normal key; treat that as "unknown", not "error".
async function tryBalance(managementKey?: string) {
  if (!managementKey) return { kind: 'unavailable' as const };
  const r = await fetch('https://openrouter.ai/api/v1/credits', {
    headers: { Authorization: `Bearer ${managementKey}` },
  });
  if (r.status === 403) return { kind: 'not-a-management-key' as const };
  if (!r.ok)            return { kind: 'error' as const };
  const { data } = await r.json();
  return {
    kind: 'ok' as const,
    purchased: data.total_credits,
    // Sign-agnostic: the spec example is positive, the wire may be negative. See §2.
    spent: Math.abs(data.total_usage),
  };
}
```

UI guidance that follows directly from the availability matrix:

- Label per-key numbers as **"this key"**, never as **"your balance"**.
- Use `limit_reset` to render a countdown to the next reset (midnight UTC; weeks start Monday).
- Render `rate_limit` as nothing — the spec says "deprecated and safe to ignore".
- Treat `free_model_daily_requests.remaining` as tier policy, not a hard guarantee (BYOK and exempt accounts
  bypass it).
- Never present a hardcoded credits-purchase form; always open the browser.
- On `usage.cost === undefined`, show "billed by your provider" (BYOK), not "$0.00".

---

## 15. Sources

Primary (fetched live 2026-09-28):

- `https://openrouter.ai/openapi.json` — 2.37 MB, `openapi: 3.1.0`, 97 paths. `paths./credits.get`,
  `paths./credits/coinbase.post`, `paths./key.get`, `paths./activity.get`, `paths./keys/{hash}.patch`,
  `components.schemas.FreeModelDailyRequests`. Server `https://openrouter.ai/api/v1`; global security
  `[{ "apiKey": [] }]` (bearer, `components.securitySchemes.apiKey`).
- `https://openrouter.ai/docs/llms.txt` — 365-page index.
- `https://openrouter.ai/docs/llms-full.txt` — 4.85 MB full corpus.
- `https://openrouter.ai/pricing` — JSON-LD `FAQPage` block; source of the 5.5%/8% purchase fee, $25,000/
  $200,000 BYOK allowances, 5% BYOK fee, 20 RPM / 50→1,000 RPD free caps at the $10 threshold, payment methods,
  and the "negative balance blocks free models" statement.
- `https://openrouter.ai/docs/api/api-reference/credits/get-remaining-credits.md` — credits reference page.
- `https://openrouter.ai/docs/cookbook/administration/crypto-api.md` — Coinbase 410 deprecation.
- `https://openrouter.ai/docs/api_reference/limits.md` — credit vs rate limits, in-flight budget, `limit_source`,
  402 handling, and the exported constants `FREE_MODEL_RATE_LIMIT_RPM=20`,
  `FREE_MODEL_NO_CREDITS_RPD=50`, `FREE_MODEL_HAS_CREDITS_RPD=1000`, `FREE_MODEL_CREDITS_THRESHOLD=10`.
- `https://openrouter.ai/docs/api_reference/errors-and-debugging.md` — `error_type` tables, `payment_required`
  → 402, `Retry-After` semantics, Anthropic-skin mapping to `billing_error`.
- `https://openrouter.ai/docs/guides/overview/auth/management-api-keys.md` — management-key route table, key
  CRUD shapes, "The only billing difference…" fee text.
- `https://openrouter.ai/docs/guides/overview/auth/byok.md` — `BYOK_FEE_PERCENTAGE='5'`,
  `BYOK_PAYG_MONTHLY_LIST_PRICE_THRESHOLD_USD='$25,000'`,
  `BYOK_ENTERPRISE_MONTHLY_LIST_PRICE_THRESHOLD_USD='$200,000'`.
- `https://openrouter.ai/docs/guides/overview/auth/oauth.md` — PKCE; no management-key scope.
- `https://openrouter.ai/docs/guides/features/workspaces/workspace-budgets.md` — budget intervals, ordering
  rule, 403 enforcement message, `limit_usd` / `include_byok_in_budgets` semantics.
- `https://openrouter.ai/docs/guides/features/notifications.md` — low balance / budget / key-spend alerts.
- `https://openrouter.ai/docs/cookbook/administration/analytics-cost-control.md` — analytics API metrics and
  the `usage_*` component breakdown.
- `https://openrouter.ai/docs/cookbook/administration/data-api.md` — Data API rate limits (30 rpm/key,
  500 rpd/account).
- `https://openrouter.ai/docs/guides/features/activity.md` — Activity dashboard.
- `https://openrouter.ai/docs/cookbook/administration/usage-accounting.md` — `usage.cost`, `cost_details`,
  deprecated `usage: { include: true }`.
- `https://openrouter.ai/docs/faq.md` — credit/billing FAQ (top up + auto top up, 1-year expiry, Stripe
  credits delay, 24-hour refund policy).
- `https://github.com/OpenRouterTeam/typescript-sdk` — `src/models/operations/getcredits.ts`:
  `GetCreditsData = { totalCredits: number; totalUsage: number }`, doc comments "Total credits purchased" /
  "Total credits used", no sign note.

Unverified (explicitly flagged, not asserted):

- The **sign convention of `total_usage`**. No official source states it; the published spec example is
  positive. Treat with `Math.abs()`.
- Whether a **valid non-management** key truly receives `403` (not `401`) on `/api/v1/credits` — documented in
  the spec, not executed (requires a real key pair).
- The **minimum top-up amount** and any auto-top-up threshold defaults — not present in the docs or in the
  pricing page's machine-readable content; presumably a web-UI-only constraint.
- The rendered `.md` versions of `limits.md`, `byok.md`, and `faq.md` **interpolate numeric literals as MDX
  components and drop them from the text output**. The values quoted here were recovered from those pages'
  exported JS constants and from the pricing page's JSON-LD, not from the prose.
