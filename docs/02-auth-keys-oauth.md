# OpenRouter — Authentication, API Keys, Management Keys, OAuth

Research date: 2026-09-28. All claims carry a source URL. Anything I could not confirm on an
official OpenRouter page or a live probe is explicitly marked **unverified**.

Primary sources used:
- `https://openrouter.ai/docs/llms.txt` (doc index, 473 pages)
- `https://openrouter.ai/docs/llms-full.txt` (4.85 MB concatenated corpus)
- `https://openrouter.ai/openapi.json` (the full 2.37 MB OpenAPI 3.1 spec — 97 paths)
- `https://openrouter.ai/api/v1/*` live probes via `curl`

---

## 0. Executive summary for a mobile client

| Question | Answer |
|---|---|
| Does OpenRouter have OAuth for third-party clients? | **Yes.** OAuth 2.0 PKCE. The exchange returns a real, long-lived `sk-or-v1-…` API key, not a refreshable access token. |
| Is there a refresh token / refresh grant? | **No.** No refresh, no revoke, no `/oauth/introspect`, no token-revocation endpoint anywhere in the 97-path spec. |
| Can a mobile app list/create/delete API keys? | **No.** Every `/api/v1/keys*` route requires a **Management key**, which the docs say is dashboard-only to create and **cannot be used for inference**. |
| Can a mobile app store a Management key? | No. It is a full account-admin credential (create/edit/delete every key in the account). Never ship one in a client app. |
| Is the raw key secret ever returned after creation? | **No.** Quoted verbatim in §4. |
| Are `HTTP-Referer` / `X-Title` required? | **No.** Optional; they only affect public leaderboard attribution. Cosmetic and client-controlled. |

The net design: **OAuth PKCE for onboarding (get a user-controlled inference key), no key-management
surface at all in the mobile app.** The app shows `GET /api/v1/key` (balance/limits) and, if the user
wants, a deep link to `openrouter.ai/keys/<sha256hex(key)>` to manage the key on the web.

---

## 1. Bearer authentication

Every authenticated request is a bearer token.

```
Authorization: Bearer sk-or-v1-<64 hex chars>
```

Source: OpenAPI `components.securitySchemes` (`apiKey` and `bearer`, both `type: http, scheme: bearer`),
description *"API key as bearer token in Authorization header"*.
`https://openrouter.ai/openapi.json` · docs: <https://openrouter.ai/docs/api/api-reference/api-keys/get-current-api-key>

Key prefix format, from the documented examples: `sk-or-v1-` followed by 64 hex characters
(e.g. `sk-or-v1-EXAMPLE_NOT_A_REAL_KEY_1`).
<https://openrouter.ai/docs/api/api-reference/oauth/exchange-authorization-code-for-api-key>

The `Authorization` header is the only auth scheme. The OpenAPI document declares a single top-level
`security: [{apiKey: []}]`. There is no cookie/bearer distinction in the spec — but the live error
messages reveal a secondary cookie session path (see §2.3).

---

## 2. Key classes

There are exactly **two** key classes in the current API.

### 2.1 Regular (inference) keys

Prefix `sk-or-v1-…`. Used for all inference and for `GET /api/v1/key`. Cannot manage other keys.

### 2.2 Management keys (formerly "provisioning keys")

Management keys are the **only** credential that can call `/api/v1/keys`, `/api/v1/credits`,
`/api/v1/activity`, `/api/v1/byok`, `/api/v1/guardrails`, `/api/v1/scim`, `/api/v1/organization/members`,
`/api/v1/observability`, and `/api/v1/workspaces`.

> "Management keys cannot be used to make API calls to OpenRouter's completion endpoints - they are
> exclusively for administrative operations."
> — <https://openrouter.ai/docs/guides/overview/auth/management-api-keys>

**How you get one: the web dashboard only.** There is no API that mints a management key.

> "To use the key management API, you first need to create a Management API key:
> 1. Go to the [Management API Keys page](https://openrouter.ai/settings/management-keys)
> 2. Click 'Create New Key'
> 3. Enter a name and choose an expiration
> 4. Copy the key when it is shown. You will not be able to see it again"
> — <https://openrouter.ai/docs/guides/overview/auth/management-api-keys>

Note the same page contradicts the normal path: **management keys are exempt from the `key` lifetime
rules of the regular key surface** — *"Deleting [the default workspace] permanently disables the
account's unscoped inference API keys (management/provisioning keys are retained)"*
<https://openrouter.ai/docs/guides/features/workspaces/overview> (via llms-full.txt).

#### Expiration (management keys)

- Expiration is fixed at creation and **cannot be changed afterwards**. To extend: create a new one, delete the old.
- After expiry, every request fails `401 Unauthorized` with message `API key expired`.
- Expired keys remain listed on the settings page until deleted.
- Docs explicitly recommend setting an expiration: *"A leaked management key could create, edit and
  delete the API keys in your account other than those provisioned by a Connect client, and one with
  no expiration stays valid until you delete it."*
- Warning: *"Automations that call the key management API with an expiring management key must be
  given a new key before the old one expires, or they will start receiving `401 API key expired`
  responses."*
- <https://openrouter.ai/docs/guides/overview/auth/management-api-keys>

> "Connect client" is referenced once here and nowhere else in the 473-page doc index. I could not
> find any documentation for a "Connect" product. **unverified**

#### `is_provisioning_key` is deprecated

`GET /api/v1/key` returns **both** flags. In the OpenAPI schema, `is_provisioning_key` carries
`deprecated: true` with the description *"Whether this is a management key"* (i.e. it is a renamed
alias of the new field).

```jsonc
"is_management_key":  { "description": "Whether this is a management key", "type": "boolean" },
"is_provisioning_key": { "deprecated": true,
                         "description": "Whether this is a management key", "type": "boolean" }
```
<https://openrouter.ai/docs/api/api-reference/api-keys/get-current-api-key>

**Migration rule for the app: read `is_management_key`; ignore `is_provisioning_key`.**

### 2.3 There is a second, undocumented surface: `/api/v1/auth/*`

Live probes show cookie-session aliases that are **not** in the OpenAPI spec:

```bash
# no credentials at all
curl -i https://openrouter.ai/api/v1/key
# HTTP/2 401
# {"error":{"message":"No cookie auth credentials found","code":401}}

curl -i https://openrouter.ai/api/v1/auth/key
# HTTP/2 401
# {"error":{"message":"No cookie auth credentials found","code":401}}
```

With a syntactically-valid but non-existent key:

```bash
curl -i -H "Authorization: Bearer sk-or-v1-<64 zeros>" https://openrouter.ai/api/v1/key
# HTTP/2 401
# {"error":{"message":"User not found.","code":401}}

curl -i -H "Authorization: Bearer sk-or-v1-<64 zeros>" https://openrouter.ai/api/v1/keys
# HTTP/2 401
# {"error":{"message":"Invalid API key","code":401}}
```

**Two distinct 401 messages, and the distinction is a reliable client-side signal:**

| `error.message`                  | Meaning |
|---|---|
| `Missing Authentication header`  | No `Authorization` header at all, on a bearer-only route (`/api/v1/keys`). |
| `No cookie auth credentials found` | Route also accepts a browser session cookie; none present. |
| `Invalid API key`                | Header present, key shape rejected/unknown (`/api/v1/keys`). |
| `User not found.`                | Header present and key-shaped, but no such user (cookie-or-bearer routes: `/key`, `/auth/key`, `/credits`, `/activity`). |

`/api/v1/auth/key` is a live alias of `/api/v1/key`. It is **not** in `openapi.json` (97 paths, none
match `/auth/key`). Use the documented `/api/v1/key`.

---

## 3. OAuth 2.0 PKCE — the answer to "does OpenRouter have OAuth"

**Yes, definitively.** <https://openrouter.ai/docs/guides/overview/auth/oauth>

This is a *partial* OAuth: it is the authorization-code + PKCE grant, and the token endpoint hands you
a **plain OpenRouter API key**, not a scoped access token. There is no refresh and no revocation
endpoint — you delete the key on the web dashboard instead.

### 3.1 Step 1 — send the user to the authorize URL

```
https://openrouter.ai/auth?callback_url=<YOUR_SITE_URL>&code_challenge=<CODE_CHALLENGE>&code_challenge_method=S256
```

The page is a web page, not a redirect-to-OAuth-server endpoint. The user logs in to OpenRouter in a
browser, authorizes, and is redirected back to `callback_url` with a `code` query parameter.

Query parameters (from the guide and the `POST /auth/keys/code` schema):

| Parameter | Type | Required | Notes |
|---|---|---|---|
| `callback_url` | `string` (uri) | in the API schema: **yes**; in the browser flow: optional | Guide: *"If your app runs where a localhost callback can't be reached (an SSH session, a remote dev box, a container), omit `callback_url` entirely"*. |
| `code_challenge` | `string` | optional in browser flow; **required** in headless (no-callback) mode | base64url of SHA-256 of `code_verifier` for S256. |
| `code_challenge_method` | enum `S256` \| `plain` | optional | Guide strongly recommends `S256`. |
| `key_label` | `string`, `maxLength: 100` | optional | Prefills the label of the API key that will be created. Max 100 chars. |
| `workspace_id` | `string` (uuid) | optional | Preselects the workspace for the new key; user can still change it. |
| `required_workspace_id` | `string` (uuid) | optional | Locks the picker. Takes precedence over `workspace_id`. |
| `limit` | `number` (double) | optional | Credit limit for the key to be created. |
| `usage_limit_type` | enum `daily` \| `weekly` \| `monthly` | optional | Reset interval for that limit. |
| `expires_at` | `string` (date-time) \| `null` | optional | ISO 8601 UTC. **Must include seconds** (`YYYY-MM-DDTHH:MM:SSZ`, fractional allowed); minute-precision is rejected. |
| `spawn_agent`, `spawn_cloud` | `string` | optional | Telemetry only (`x-fern-ignore`, `x-speakeasy-ignore`). |

Guide text on the optional URL params: *"Workspace IDs are validated server-side against the account
the user authorizes with. A workspace the user cannot access is rejected, regardless of what the URL
asked for."*
<https://openrouter.ai/docs/guides/overview/auth/oauth>

#### Localhost callbacks

> "Localhost callbacks are supported on **any port**. This is useful for CLI tools and local-first
> apps that bind to an arbitrary free OS port for the OAuth callback (e.g.
> `http://localhost:51423/callback`)."
> "Localhost apps are assigned a fixed title matching the host and port (e.g. `localhost:3000`) but
> will not appear in the OpenRouter marketplace or rankings. If you want a custom app name and
> marketplace presence, use a public URL as the callback instead."
> "When moving to production, replace the localhost callback URL with a public URL (your project
> website or a GitHub repo link) to get full app attribution."

#### Headless mode (no callback)

```
https://openrouter.ai/auth?code_challenge=<CODE_CHALLENGE>&code_challenge_method=S256&key_label=<YOUR_APP_NAME>
```

> "After the user authorizes, the page displays the authorization code on screen instead of
> redirecting. The user copies it and pastes it into your app… A `code_challenge` is **required** in
> this mode: because the code is displayed on screen, PKCE ensures it is useless to anyone without
> your app's `code_verifier`. The code is single-use and expires after 10 minutes."

**This is the mode a mobile app without a registered HTTPS callback would use.** 10-minute expiry,
single use, PKCE-bound.

#### Generating the code challenge (S256)

```typescript
import { Buffer } from 'buffer';

async function createSHA256CodeChallenge(input: string) {
  const encoder = new TextEncoder();
  const data = encoder.encode(input);
  const hash = await crypto.subtle.digest('SHA-256', data);
  return Buffer.from(hash).toString('base64url');
}

const codeVerifier = 'your-random-string';
const generatedCodeChallenge = await createSHA256CodeChallenge(codeVerifier);
```
<https://openrouter.ai/docs/guides/overview/auth/oauth>

> **Expo/RN caveat:** React Native's Hermes has no `crypto.subtle` and no `Buffer.from(...).toString('base64url')`.
> Use `expo-crypto` (`Crypto.digestStringAsync`) plus a hand-rolled base64url encode, or `react-native-quick-base64`.
> There is no in-repo precedent; this is a known RN platform gap, not an OpenRouter constraint.

### 3.2 Step 2 — exchange the code for an API key

`POST https://openrouter.ai/api/v1/auth/keys` — **unauthenticated** (no bearer required).

Verified live: with no `Authorization` header and a bogus code, the response is
`400 {"error":{"message":"Invalid code","code":400}}` — i.e. it reached validation, it did not 401.

Request body (`application/json`), schema from the OpenAPI spec:

| Field | Type | Required | Description |
|---|---|---|---|
| `code` | `string` | **yes** | The authorization code from the redirect. |
| `code_verifier` | `string` | conditional | Required if `code_challenge` was used. |
| `code_challenge_method` | `"S256"` \| `"plain"` \| `null` | conditional | Must match what was used in step 1. |

Example request:

```bash
curl https://openrouter.ai/api/v1/auth/keys \
  -H "Content-Type: application/json" \
  -d '{
    "code": "auth_code_abc123def456",
    "code_verifier": "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
    "code_challenge_method": "S256"
  }'
```

Success — **HTTP 200**, documented response body:

```json
{
  "key": "sk-or-v1-EXAMPLE_NOT_A_REAL_KEY_1",
  "user_id": "user_2yOPcMpKoQhcd4bVgSMlELRaIah"
}
```

`key` is `string`, required. `user_id` is `["string","null"]` but required — **always present, may be
`null`**. There is **no** `expires_in`, no `refresh_token`, no `scope`, no `token_type`.
<https://openrouter.ai/docs/api/api-reference/oauth/exchange-authorization-code-for-api-key>

Documented errors: `400` (`BadRequestResponse`), `403` (`ForbiddenResponse` — example message
`"Only management keys can perform this operation"`), `500`.

### 3.3 OAuth error codes (guide section "Error Codes")

| Code | Meaning |
|---|---|
| `400 Invalid code_challenge_method` | You used a different `code_challenge_method` in step 2 than in step 1. |
| `403 Invalid code or code_verifier` | User not logged in, or `code_verifier`/`code_challenge_method` wrong. |
| `403 Authorization code expired` | Codes expire **10 minutes** after issuance. |
| `405 Method Not Allowed` | Use `POST` and `HTTPS`. |

<https://openrouter.ai/docs/guides/overview/auth/oauth>

**Net effect for the app:** the only "session" concept is a `sk-or-v1-…` key. Treat it like a
password: store it in the platform secure store (`expo-secure-store` → Keychain / EncryptedSharedPreferences),
never in AsyncStorage, never in Redux persisted state, never in logs.

### 3.4 Deep-linking to the key's settings page

SHA-256 the key, lowercase hex, then:

```typescript
async function sha256Hex(value: string) {
  const data = new TextEncoder().encode(value);
  const hash = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hash), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

const keyHash = await sha256Hex(key);
const logsUrl    = `https://openrouter.ai/logs?api_key_hash=${keyHash}`;
const settingsUrl = `https://openrouter.ai/keys/${keyHash}`;
```

> "The links only work for the signed-in owner of the API key. If the hash does not resolve for the
> viewer, the page returns a `404` rather than showing unfiltered data."

This is the **only** supported way to hand a user "manage/rotate your key" from inside a mobile app:
deep link to `settingsUrl`. There is no in-app key management API.
<https://openrouter.ai/docs/guides/overview/auth/oauth>

**Consequence for the key `hash` field:** `GET /api/v1/keys` returns `hash`, and the OAuth guide says
`hash` is `sha256hex(key)`. I could not execute a hash comparison (an automated-safety control blocked
running the documented example keys through a hasher), so the correspondence between the spec's
example `hash` and example `key` pair is **unverified** — but the guide's derivation is explicit.

### 3.5 `POST /api/v1/auth/keys/code` — documented but not live

The OpenAPI spec documents `POST /auth/keys/code` (`operationId: createAuthKeysCode`) which returns
`{"data": {"id": "auth_code_xyz789", "app_id": 12345, "created_at": "2025-08-24T10:30:00Z"}}`.

Live probe:

```bash
curl -i -X POST https://openrouter.ai/api/v1/auth/keys/code \
  -H "Content-Type: application/json" \
  -d '{"callback_url":"https://example.com/cb","code_challenge":"abc","code_challenge_method":"S256"}'
# HTTP/2 404
# {"error":{"message":"Not Found","code":404}}
```

Also 404 with a bearer key present, and 404 for `GET /api/v1/auth/keys` and `GET /api/v1/auth/keys/code`.
**Do not build against this endpoint.** Use the browser `/auth` page instead.
<https://openrouter.ai/docs/api/api-reference/oauth/create-authorization-code> + live probe

### 3.6 What does NOT exist in OpenRouter OAuth

Confirmed absent from all 97 paths in `openapi.json` and from the entire `llms-full.txt` corpus:

- No refresh token, no `grant_type=refresh_token`
- No token revocation endpoint (`/oauth/revoke`)
- No token introspection (`/oauth/introspect`)
- No `client_id` / `client_secret` / dynamic client registration
- No scope request in the PKCE flow (scopes exist only in workload identity federation, and only `inference`)
- No separate `access_token` / `id_token` in the PKCE flow

**Key revocation = `DELETE /api/v1/keys/{hash}` (management key) or the dashboard at
`https://openrouter.ai/settings/keys`.** Community rotation tooling (Infisical) is documented at
<https://openrouter.ai/docs/guides/community/infisical>.

---

## 4. The raw key is returned exactly once

From the create-key OpenAPI `description`, verbatim:

> "Create a new API key for the authenticated user. The plaintext `key` is returned only in this
> response. Treat it as a write-only, sensitive value; it cannot be retrieved later. Authenticate with
> a [management key](https://openrouter.ai/docs/guides/overview/auth/management-api-keys)."

And on the response field itself:

```yaml
key:
  description: The actual API key string (only shown once)
  example: sk-or-v1-EXAMPLE_NOT_A_REAL_KEY_1
  type: string
```

<https://openrouter.ai/docs/api/api-reference/api-keys/create-a-new-api-key>

Corroborated elsewhere:
- Management key creation (dashboard) — *"Copy the key when it is shown. You will not be able to see it again"* <https://openrouter.ai/docs/guides/overview/auth/management-api-keys>
- BYOK credentials — *"The raw key is encrypted at rest and never returned in API responses."* <https://openrouter.ai/docs/guides/overview/auth/byok>
- `GET /api/v1/keys`, `GET /api/v1/keys/{hash}` and `PATCH /api/v1/keys/{hash}` response schemas have
  **no `key` field at all** — only `label`, which is the redacted form `sk-or-v1-0e6...1c96`.

**The one place a client can ever obtain a raw key is `POST /api/v1/auth/keys` (OAuth exchange) or
`POST /api/v1/keys` (management key only).**

---

## 5. `GET /api/v1/key` — the client-safe key introspection

This is the **only** key-related endpoint a mobile app can call with a regular user key.

`GET https://openrouter.ai/api/v1/key`
Alias (live, undocumented): `GET https://openrouter.ai/api/v1/auth/key`
Spec: <https://openrouter.ai/docs/api/api-reference/api-keys/get-current-api-key>

**It does NOT echo the raw key.** It returns `label` — the redacted display form `sk-or-v1-au7...890`.

Documented 200 response:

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
    "rate_limit": { "interval": "1h", "note": "This field is deprecated and safe to ignore.", "requests": 1000 },
    "usage": 25.5,
    "usage_daily": 25.5,
    "usage_monthly": 25.5,
    "usage_weekly": 25.5,
    "workspace_id": "0df9e665-d932-5740-b2c7-b52af166bc11"
  }
}
```

### `GET /api/v1/key` field reference (all marked `required` by the spec)

| Field | Type | Notes |
|---|---|---|
| `label` | `string` | Redacted key display form, e.g. `sk-or-v1-au7...890`. **Not the key.** |
| `limit` | `number \| null` | Per-key USD spend cap; `null` = unlimited. |
| `limit_remaining` | `number \| null` | Remaining cap; `null` = unlimited. |
| `limit_reset` | `"daily" \| "weekly" \| "monthly" \| null` | `null` = never resets. |
| `include_byok_in_limit` | `boolean` | Whether external BYOK usage counts against the cap. |
| `usage` | `number` | All-time OpenRouter USD spend on this key. |
| `usage_daily` | `number` | Current **UTC** day. |
| `usage_weekly` | `number` | Current UTC week, **Monday–Sunday**. |
| `usage_monthly` | `number` | Current UTC month. |
| `byok_usage` / `_daily` / `_weekly` / `_monthly` | `number` | Same four windows, for BYOK spend. |
| `is_free_tier` | `boolean` | *"Whether this is a free tier API key"* — per the limits guide this means "the user has paid for credits before". |
| `is_management_key` | `boolean` | **Use this.** Replaces `is_provisioning_key`. |
| `is_provisioning_key` | `boolean` | **`deprecated: true`.** Alias of the above. |
| `limit_remaining` | `number \| null` | See above. |
| `creator_user_id` | `string \| null` | The member who created the key (org keys), else the user's own id. |
| `organization_id` | `string \| null` | Owning org, `null` for individual accounts. |
| `workspace_id` | `string \| null` | *"The ID of the workspace this API key spends in, or `null` when no active workspace resolved for it, for example because the key's workspace was deleted."* |
| `allowed_data_regions` | `("global"\|"europe"\|"us")[]` | Permitted regions per guardrail policy + entitlement. Empty when none permitted. *"Reflects region policy only: other key restrictions, such as management keys being blocked from inference, still apply."* |
| `free_model_daily_requests` | `{limit:int, remaining:int, used:int}` | Free-model (`:free`) daily quota. Resets at UTC midnight. |
| `expires_at` | `string(date-time) \| null` | Key expiry. |
| `rate_limit` | `{requests:int, interval:string, note:string}` | **`deprecated: true`** — *"Legacy rate limit information about a key. Will always return `-1`."* Ignore. |

`free_model_daily_requests` semantics, from the schema description:
> "Free-model (`:free` variant) daily request quota for the account that owns the key. Reports the
> same counter and tier limit that free-model enforcement reads… the counter resets at UTC
> midnight. Accounts and endpoints exempt from free-model limits, and BYOK requests, are not gated by
> it, so `remaining` is the tier policy rather than an enforced ceiling for them."

`free_model_daily_requests.limit` is *"the ceiling depends on total credits purchased and is
independent of `is_free_tier`"*.
<https://openrouter.ai/docs/api_reference/limits>

### The limits guide's simplified `Key` type

<https://openrouter.ai/docs/api_reference/limits> shows a looser (non-exhaustive) view:

```typescript
type Key = {
  data: {
    label: string;
    limit: number | null;          // null = unlimited
    limit_reset: string | null;    // null = never resets
    limit_remaining: number | null;// null = unlimited
    include_byok_in_limit: boolean;
    usage: number;                 // all time
    usage_daily: number;           // current UTC day
    usage_weekly: number;          // current UTC week, starting Monday
    usage_monthly: number;         // current UTC month
    byok_usage: number;            // same four, external BYOK
    byok_usage_daily: number;
    byok_usage_weekly: number;
    byok_usage_monthly: number;
    is_free_tier: boolean;         // whether the user has paid for credits before
    free_model_daily_requests: { used: number; limit: number; remaining: number; };
    // rate_limit: { ... }         // deprecated, safe to ignore
  };
};
```

### Exhaustive list of routes requiring a Management key

<https://openrouter.ai/docs/guides/overview/auth/management-api-keys>

> "The following documented routes reject regular API keys and must be called with a Management API key."

| Group | Routes |
|---|---|
| Analytics | `GET /api/v1/activity`, `GET /api/v1/analytics/meta`, `POST /api/v1/analytics/query` |
| API Keys | `GET/POST /api/v1/keys`, `GET/PATCH/DELETE /api/v1/keys/{hash}` |
| BYOK | `GET/POST /api/v1/byok`, `GET/PATCH/DELETE /api/v1/byok/{id}` |
| Credits | `GET /api/v1/credits` |
| Generations | `POST /api/v1/generation/feedback` |
| Guardrails | 13 routes under `/api/v1/guardrails` |
| Observability | `GET/POST /api/v1/observability/destinations`, `GET/PATCH/DELETE .../{id}` |
| Organization | `GET /api/v1/organization/members` |
| SCIM | 9 routes under `/api/v1/scim` |
| Workspaces | 13 routes under `/api/v1/workspaces` |

The docs' own 403 example message on these routes is
`"Only management keys can perform this operation"`.
The interns docs confirm a provisioning key gets `401` on inference: *"No valid API key, or a
provisioning key."* (<https://openrouter.ai/docs/guides/ori/intern-chat>)

---

## 6. `GET /api/v1/credits`

`GET https://openrouter.ai/api/v1/credits` — **Management key required.**
<https://openrouter.ai/docs/api/api-reference/credits/get-remaining-credits>

```json
{ "data": { "total_credits": 100.5, "total_usage": 25.75 } }
```

| Field | Type | Description |
|---|---|---|
| `data.total_credits` | `number` (double) | Total credits purchased. required |
| `data.total_usage` | `number` (double) | Total credits used. required |

Responses: `401 Missing Authentication header`, `403 Only management keys can perform this operation`, `500`.

> **Mobile app implication:** a user with a regular key **cannot** read their total account balance.
> `GET /api/v1/key` gives *key-scoped* usage and limits only. Showing "remaining balance" in a mobile
> app is only possible if the key is unlimited (`limit: null`) — then `limit_remaining` is `null` too,
> and you have no balance figure at all. Design the UI around per-key spend, not account balance.

---

## 7. The `/api/v1/keys` surface

Base path `/api/v1/keys`. **Management key required for all five routes.**
Guide: <https://openrouter.ai/docs/guides/overview/auth/management-api-keys>

| Method | Path | Path param name | operationId |
|---|---|---|---|
| `GET` | `/api/v1/keys` | — | `list` |
| `POST` | `/api/v1/keys` | — | `createKeys` |
| `GET` | `/api/v1/keys/{hash}` | `hash` | `getKey` |
| `PATCH` | `/api/v1/keys/{hash}` | `hash` | `updateKeys` |
| `DELETE` | `/api/v1/keys/{hash}` | `hash` | `deleteKeys` |

⚠️ **The path parameter is `hash`, not `key_id`.** ⚠️ **Update is `PATCH`, not `PUT`.**
There is no `PUT /keys/{...}` in the spec.

### 7.1 `GET /api/v1/keys` — list

Query parameters:

| Name | in | Type | Required | Description |
|---|---|---|---|---|
| `include_disabled` | query | `string` (x-openrouter-type: boolean) | no | Whether to include disabled keys. Example `"false"`. |
| `offset` | query | `integer \| null`, `minimum: 0` | no | Keys to skip. **Pagination is offset-only; no `limit` param.** |
| `workspace_id` | query | `string` (uuid) | no | *"Filter API keys by workspace ID. By default, keys in the default workspace are returned."* |

Guide note: *"List the most recent 100 API keys"* — the page size is 100 (from the guide's example
comment), but the parameter is not in the schema. **unverified** as a hard contract.

Response `200`: `{"data": [ <key object>, ... ]}`. Errors: `400`, `401`, `429`, `500`.
<https://openrouter.ai/docs/api/api-reference/api-keys/list-api-keys>

### 7.2 `POST /api/v1/keys` — create

Request body, from the OpenAPI schema:

| Field | Type | Required | Default | Description |
|---|---|---|---|---|
| `name` | `string`, `minLength: 1` | **yes** | — | Name for the new API key. |
| `limit` | `number` (double) \| `null` | no | `null` | Optional spending limit in USD. |
| `limit_reset` | `"daily"` \| `"weekly"` \| `"monthly"` \| `null` | no | `null` | *"Resets happen automatically at midnight UTC, and weeks are Monday through Sunday."* |
| `include_byok_in_limit` | `boolean` | no | — | Whether to include BYOK usage in the limit. |
| `expires_at` | `string` (date-time) \| `null` | no | `null` | ISO 8601 UTC. **Must include seconds**; minute-precision is rejected. |
| `workspace_id` | `string` (uuid) | no | default workspace | *"The workspace to create the API key in. Defaults to the default workspace if not provided."* |
| `creator_user_id` | `string \| null`, `minLength: 1` | no | — | *"Only meaningful for organization-owned keys where a specific member is creating the key."* |
| `external` | `{ user: string, api_key?: string }` | no | — | Partner integration. `user` required, `1..512` chars. `api_key` `32..512` chars, *"Stored as a SHA-256 hash and never returned."* |

Documented example request body:

```json
{
  "name": "My New API Key",
  "limit": 50,
  "limit_reset": "monthly",
  "include_byok_in_limit": true,
  "expires_at": "2027-12-31T23:59:59Z"
}
```

Response — **HTTP 201** (note: 201, not 200):

```json
{
  "key": "sk-or-v1-EXAMPLE_NOT_A_REAL_KEY_2",
  "data": {
    "byok_usage": 0,
    "byok_usage_daily": 0,
    "byok_usage_monthly": 0,
    "byok_usage_weekly": 0,
    "created_at": "2025-08-24T10:30:00Z",
    "creator_user_id": "user_2dHFtVWx2n56w6HkM0000000000",
    "disabled": false,
    "expires_at": "2027-12-31T23:59:59Z",
    "external_user": null,
    "hash": "f01d52606dc8f0a8303a7b5cc3fa07109c2e346cec7c0a16b40de462992ce943",
    "include_byok_in_limit": true,
    "label": "My New API Key",
    "limit": 50,
    "limit_remaining": 50,
    "limit_reset": "monthly",
    "name": "My New API Key",
    "updated_at": null,
    "usage": 0,
    "usage_daily": 0,
    "usage_monthly": 0,
    "usage_weekly": 0,
    "workspace_id": "0df9e665-d932-5740-b2c7-b52af166bc11"
  }
}
```

`key` is `string`, required — the one and only time you see it. `data` is required.
Errors: `400`, `401 Missing Authentication header`, `403 Only management keys can perform this operation`, `429`, `500`.
<https://openrouter.ai/docs/api/api-reference/api-keys/create-a-new-api-key>

> **There is no `include_usage`, no `is_provisioning_key`, no `blocked`, and no user-supplied custom
> `key` field in the create schema.** See §11 for the full list of corrections to the brief.

### 7.3 `GET /api/v1/keys/{hash}`

`hash` (path, required, `string`) — *"The hash identifier of the API key to retrieve"*.
Response `200`: `{"data": <key object>}`. **No `key` field.**
Errors: `401`, `404 Resource not found`, `429`, `500`.
<https://openrouter.ai/docs/api/api-reference/api-keys/get-a-single-api-key>

### 7.4 `PATCH /api/v1/keys/{hash}` — update

Request body:

| Field | Type | Description |
|---|---|---|
| `name` | `string` | New name. |
| `limit` | `number` (double) \| `null` | New spending limit in USD. |
| `limit_reset` | `"daily"\|"weekly"\|"monthly"\|null` | *"Resets happen automatically at midnight UTC, and weeks are Monday through Sunday."* |
| `disabled` | `boolean` | Whether to disable the API key. **This is the "blocked" concept.** |
| `include_byok_in_limit` | `boolean` | Whether to include BYOK usage in the limit. |

The body is `required: true` but has **no required properties** — send at least one field.
Response `200`: `{"data": <key object>}`. Errors: `400`, `401`, `404`, `429`, `500`.
<https://openrouter.ai/docs/api/api-reference/api-keys/update-an-api-key>

### 7.5 `DELETE /api/v1/keys/{hash}`

Response `200`:
```json
{ "deleted": true }
```
`deleted` is `boolean` with `const: true` and is required. Errors: `401`, `404`, `429`, `500`.
<https://openrouter.ai/docs/api/api-reference/api-keys/delete-an-api-key>

---

## 8. The key object shape

Two variants exist. The spec marks every one of these `required`; all timestamps are ISO 8601.

### 8.1 Management-surface key object

`GET /keys`, `GET /keys/{hash}`, `PATCH /keys/{hash}`, and `data` in `POST /keys`.

```json
{
  "byok_usage": 17.38,
  "byok_usage_daily": 17.38,
  "byok_usage_monthly": 17.38,
  "byok_usage_weekly": 17.38,
  "created_at": "2025-08-24T10:30:00Z",
  "creator_user_id": "user_2dHFtVWx2n56w6HkM0000000000",
  "disabled": false,
  "expires_at": "2027-12-31T23:59:59Z",
  "external_user": null,
  "hash": "f01d52606dc8f0a8303a7b5cc3fa07109c2e346cec7c0a16b40de462992ce943",
  "include_byok_in_limit": false,
  "label": "sk-or-v1-0e6...1c96",
  "limit": 100,
  "limit_remaining": 74.5,
  "limit_reset": "monthly",
  "name": "My Production Key",
  "updated_at": "2025-08-24T15:45:00Z",
  "usage": 25.5,
  "usage_daily": 25.5,
  "usage_monthly": 25.5,
  "usage_weekly": 25.5,
  "workspace_id": "0df9e665-d932-5740-b2c7-b52af166bc11"
}
```

| Field | Type | Required | Description |
|---|---|---|---|
| `hash` | `string` | ✔ | Unique hash identifier. This is the path param for get/patch/delete. |
| `name` | `string` | ✔ | Name of the API key. |
| `label` | `string` | ✔ | Human-readable label. Example is the redacted key form `sk-or-v1-0e6...1c96`. |
| `disabled` | `boolean` | ✔ | Whether the API key is disabled. |
| `limit` | `number \| null` | ✔ | Spending limit in USD. |
| `limit_remaining` | `number \| null` | ✔ | Remaining spending limit in USD. |
| `limit_reset` | `string \| null` | ✔ | Reset type. |
| `include_byok_in_limit` | `boolean` | ✔ | Whether BYOK usage counts toward the cap. |
| `usage` | `number` | ✔ | Total OpenRouter USD usage. |
| `usage_daily` | `number` | ✔ | Current UTC day. |
| `usage_weekly` | `number` | ✔ | Current UTC week, Mon–Sun. |
| `usage_monthly` | `number` | ✔ | Current UTC month. |
| `byok_usage` | `number` | ✔ | Total external BYOK usage in USD. |
| `byok_usage_daily` | `number` | ✔ | Current UTC day. |
| `byok_usage_weekly` | `number` | ✔ | Current UTC week, Mon–Sun. |
| `byok_usage_monthly` | `number` | ✔ | Current UTC month. |
| `created_at` | `string` | ✔ | ISO 8601 creation timestamp. |
| `updated_at` | `string \| null` | ✔ | ISO 8601 last-update timestamp. `null` until first PATCH. |
| `external_user` | `string \| null` | ✔ | Partner end-user identifier for attribution. |
| `creator_user_id` | `string \| null` | ✔ | Member who created it (org) or the user's own id. |
| `workspace_id` | `string` | ✔ | Workspace the key belongs to. |
| `expires_at` | `string(date-time) \| null` | — | Present in examples and schema; **not** in the `required` list. |

**Not present on this variant:** `is_free_tier`, `is_management_key`, `is_provisioning_key`,
`allowed_data_regions`, `free_model_daily_requests`, `organization_id`, `rate_limit`. Use
`GET /api/v1/key` for those.

### 8.2 `GET /api/v1/key` variant

Documented separately in §5. Superset in some ways, missing `hash`/`name`/`disabled`/`created_at`/
`updated_at`/`external_user`.

> **The two shapes do not overlap cleanly.** A mobile app calling only `GET /api/v1/key` never sees
> `hash`, `name`, `created_at`, or `disabled`. Model them as two distinct types.

### 8.3 The guide's simplified response (matches the spec's `required` list)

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
<https://openrouter.ai/docs/guides/overview/auth/management-api-keys>

---

## 9. `HTTP-Referer`, `X-OpenRouter-Title`, and app attribution

**Both are optional.** They are not required for any endpoint to work, including `/api/v1/keys`
(cf. the working curl examples in the management-keys guide, which set only `Authorization` and
`Content-Type`).

Quickstart, verbatim:
> "In the examples below, the OpenRouter-specific headers are optional. Setting them allows your app
> to appear on the OpenRouter leaderboards."
> — <https://openrouter.ai/docs/quickstart>

OpenAPI shared parameters (`components.parameters`):

| Component | Header name | SDK name | Description in spec |
|---|---|---|---|
| `AppIdentifier` | `HTTP-Referer` | — | *"The app identifier should be your app's URL and is used as the primary identifier for rankings. This is used to track API usage per application."* |
| `AppDisplayName` | `X-OpenRouter-Title` | `appTitle` | *"The app display name allows you to customize how your app appears in OpenRouter's dashboard."* |
| `AppCategories` | `X-OpenRouter-Categories` | `appCategories` | *"Comma-separated list of app categories (e.g. \"cli-agent,cloud-agent\"). Used for marketplace rankings."* |

### 9.1 `HTTP-Referer`

App Attribution page, headed **"HTTP-Referer (required)"**:
> "The `HTTP-Referer` header identifies your app's URL and is used as the primary identifier for
> rankings. **This header is required for app attribution.** Without it, no app page will be created
> and your usage will not appear in rankings. Your app's URL becomes its unique identifier in the system."

Read this carefully: **required for attribution, not required for the API.** The warning underneath
repeats it in the same frame:
> "`HTTP-Referer` is **required** to create an app page and appear in rankings. Setting only
> `X-OpenRouter-Title` without a URL will not create an app entry. Apps using `localhost` URLs must
> also include `X-OpenRouter-Title` to be tracked."

<https://openrouter.ai/docs/app-attribution>

### 9.2 `X-OpenRouter-Title` (and legacy `X-Title`)

> "The `X-OpenRouter-Title` header sets or modifies your app's display name in rankings and
> analytics. `X-Title` is still supported for backwards compatibility. This header alone does not
> create an app page. It must be paired with `HTTP-Referer`."

`X-Title` still works. Prefer `X-OpenRouter-Title`; keep `X-Title` only if you must talk to an old gateway.

### 9.3 `X-OpenRouter-Categories`

> "assigns your app to one or more marketplace categories. Pass a comma-separated list of up to
> `MAX_CATEGORIES_PER_REQUEST` (**2**) categories per request. Categories must be lowercase,
> hyphen-separated, and each category is limited to **30 characters**. Only recognized categories
> from the list below are accepted; OpenRouter drops unrecognized ones without an error. Categories
> are merged with any existing ones (up to `MAX_CATEGORIES_PER_APP` = **10** total)."

Recognized categories: `cli-agent`, `ide-extension`, `cloud-agent`, `programming-app`,
`native-app-builder`, `creative-writing`, `video-gen`, `image-gen`, `audio-gen`, `writing-assistant`,
`general-chat`, `personal-agent`, `legal`, `roleplay`, `game`.

**There is a literal bug in the source**: the doc page exports `export const MAX_CATEGORIES_PER_REQUEST = 2;`
as JS constants and the prose interpolates `{MAX_CATEGORIES_PER_REQUEST}` — the `.md` variant of the
page you get from `llms-full.txt` will contain the unrendered braces. Read the constants at the top
of <https://openrouter.ai/docs/app-attribution>.

### 9.4 `X-OpenRouter-App-Visibility`

> "controls whether a **new** app is listed publicly. Send `hidden` to create the app hidden: it is
> excluded from the public rankings, the app marketplace, and public app pages, while attribution
> keeps working and the app's usage still shows in your own analytics. Any other value, or no header
> at all, creates a public app."
> "`hidden` applies only when the request creates a brand-new app… The header is ignored on every
> later request, so it cannot list a hidden app publicly, and a caller of somebody else's app cannot
> hide it. To change an app that already exists, contact support."

### 9.5 Are these headers meaningful from a mobile app?

**No — they are cosmetic and fully client-controlled.** They only decide whether the app appears on
`https://openrouter.ai/rankings` and in the marketplace, under a name you choose. They are not
authenticated, not rate-limit-relevant, not permission-relevant, and are not a security boundary.
Any client can claim any `HTTP-Referer`; OpenRouter attributes the public app page to that URL.

Concretely, for a mobile app:
- `HTTP-Referer` must be an **https URL of a site you control** (the OAuth guide: *"use a public URL
  (your project website or a GitHub repo link) to get full app attribution"*). A `localhost` URL
  produces a fixed `localhost:<port>` title and no marketplace presence.
- Ship them as a constant. There is no per-user attribution — **all** users of your app roll up into
  one app page keyed by the URL.
- `X-OpenRouter-App-Visibility: hidden` is worth knowing about if you do not want an Expo app
  appearing in the public marketplace.
- The OAuth `/auth` flow's `key_label` is a *different* mechanism: it sets the **API key's** label,
  not the app's display name.

---

## 10. Other authentication mechanisms

### 10.1 Workload identity federation (server-side only, Business/Enterprise)

<https://openrouter.ai/docs/guides/overview/auth/workload-identity-federation>
Spec: <https://openrouter.ai/docs/api/api-reference/oauth/exchange-a-workload-identity-token>

RFC 8693 token exchange. `POST https://openrouter.ai/api/v1/oauth/token`.

```bash
curl https://openrouter.ai/api/v1/oauth/token \
  -d grant_type=urn:ietf:params:oauth:grant-type:token-exchange \
  -d subject_token_type=urn:ietf:params:oauth:token-type:jwt \
  -d federation_policy_id="$FEDERATION_POLICY_ID" \
  -d subject_token="$IDP_JWT"
```

Live-verified error with an empty body:
```json
{
  "error": "invalid_request",
  "error_description": "grant_type, subject_token, subject_token_type (urn:ietf:params:oauth:token-type:jwt), and federation_policy_id (a UUID) are required."
}
```
**Note the flat `{error, error_description}` shape** — this is RFC 6749 §5.2, *not* OpenRouter's
usual `{"error":{"code","message"}}` envelope. Special-case it in the client.

Success body:
```json
{
  "access_token": "<short-lived JWT>",
  "issued_token_type": "urn:ietf:params:oauth:token-type:access_token",
  "token_type": "Bearer",
  "expires_in": 900,
  "scope": "inference"
}
```

- `application/x-www-form-urlencoded`, body < 32 KB, `subject_token` < 16 KB.
- `scope` must be `inference`; `requested_token_type` must be `...:access_token`. `audience`/`resource` accepted and ignored.
- Access tokens live **at most 15 minutes** and never outlive the source JWT.
- Subject token must be **ES256 or RS256**, carry `iss`/`sub`/`aud`/`exp`.
- **"Acts as API key" must be a workspace API key owned by your organization. Personal keys and
  management keys cannot be targeted."**
- **Plan-gated: "available on Business and Enterprise plans."**
- Revocation is by deleting/pausing the policy — already-issued tokens stay valid up to 15 min.
  *"To cut off inference within that window, disable or delete the API key the policy targets: key
  state is checked on every request."*

**Not viable for a mobile client** — it requires your own IdP and a Business/Enterprise contract. Note
it as the *server* pattern if you later add a backend that holds keys.

#### `GET /api/v1/oauth/jwks` — public, live-verified

```bash
curl https://openrouter.ai/api/v1/oauth/jwks
```
```json
{"keys":[{"kty":"EC","crv":"P-256","kid":"prod-2026-09","x":"...","y":"...","alg":"ES256","use":"sig"}]}
```
Access tokens are JWTs with `typ: at+jwt`, signed **ES256**. `kid` is date-stamped
(`prod-2026-09` as of 2026-09-28) — **do not pin a `kid`; fetch and cache the set.**
Spec: <https://openrouter.ai/docs/api/api-reference/oauth/openrouter-access-token-signing-keys>

### 10.2 BYOK (bring your own provider keys)

<https://openrouter.ai/docs/guides/overview/auth/byok>. Management-key-only CRUD under `/api/v1/byok`.
*"The raw key is encrypted at rest and never returned in API responses."* Restrictable per OpenRouter
key via `allowed_api_key_hashes`, per model via `allowed_models`, per user via `allowed_user_ids`.
Not a mobile concern.

### 10.3 OpenRouter MCP

<https://openrouter.ai/docs/guides/overview/mcp-server>. Relevant because it describes the same PKCE
mechanism from the client side:
> "An unauthenticated request returns a `401` that points your client to OpenRouter's OAuth
> authorization server. The client registers, you approve the consent page, and a token is issued via
> PKCE."
> "**Dedicated key.** The issued token is a standard OpenRouter API key labeled `OpenRouter MCP: <app
> name>`, minted with a 7-day expiry and a `$10` default spend limit so you can find and revoke it
> from your dashboard."

Confirms: **the OAuth-issued credential is an ordinary API key** — same class as one you'd create by
hand, just with a default label/expiry/limit.

### 10.4 Per-key restrictions — guardrails (organization-only)

There is **no per-key model allowlist, provider allowlist, or model blocklist on the key object
itself.** The only per-key restriction primitives are:
1. `limit` / `limit_reset` / `limit_remaining` — spend cap.
2. `disabled` — on/off.
3. `expires_at` — hard expiry.
4. `workspace_id` — scoping.
5. **Guardrails**, assigned to API keys.

<https://openrouter.ai/docs/guides/features/guardrails>

> "Guardrails let organizations control how their members and API keys can use OpenRouter. You can
> set spending limits, restrict which models and providers are available, and enforce data privacy policies."
> "If you're using an organization account, you must be an organization admin to create and manage guardrails."

Guardrail settings: budget limit (daily/weekly/monthly USD, `include_byok_in_budgets`), model
allowlist, provider allowlist, Zero Data Retention enforcement per provider, `allowed_data_regions`
(`global`/`europe`/`us` — **requires Business or Enterprise**), prompt-injection regex, sensitive-info
detection, custom regex content filters.

Hierarchy and enforcement:
- Member assignments set the baseline for all of a member's keys; API key assignments layer on top.
- *"Only one guardrail can be directly assigned to a user or key."*
- Stricter rules always win (intersection semantics on models/providers/regions).
- Budgets are enforced **per-user and per-key independently**; a request counts against both.
- Individual key limits still apply alongside guardrail budgets — *"The lower limit wins."*
- A guardrail enforces nothing until assigned; each workspace also has a **default guardrail**
  (`Workspace <uuid> Default`) that applies to all its traffic.

**Bottom line: an individual (non-org) user has exactly four levers — `limit`, `disabled`,
`expires_at`, `workspace_id`. There is no per-key "allowed models" for a normal user.** Design the
mobile app's model picker as a client-side courtesy, not an enforced boundary, and say so in the UI.

---

## 11. Corrections to fields named in the research brief

Verified absent from the create/update schemas, the key objects, and the 97-path OpenAPI spec:

| Brief said | Reality | Source |
|---|---|---|
| `PUT /api/v1/keys/{key_id}` | **`PATCH /api/v1/keys/{hash}`** | <https://openrouter.ai/docs/api/api-reference/api-keys/update-an-api-key> |
| path param `key_id` | path param is **`hash`** | same |
| `GET /api/v1/keys/{key_id}` | `GET /api/v1/keys/{hash}` | <https://openrouter.ai/docs/api/api-reference/api-keys/get-a-single-api-key> |
| `GET /api/v1/auth/key` | Documented path is **`GET /api/v1/key`**. `/api/v1/auth/key` is a live but undocumented alias (verified 401, not in spec). | <https://openrouter.ai/docs/api/api-reference/api-keys/get-current-api-key> + live probe |
| create field `include_usage` | **Does not exist.** The only boolean limit knob is `include_byok_in_limit`. `include_usage` appears exactly once in the whole doc corpus, and it is an unrelated deprecated *chat-completions* parameter. | `https://openrouter.ai/openapi.json` |
| create field `is_provisioning_key` | **Does not exist in the create schema.** On `GET /api/v1/key` it exists but is `deprecated: true`; use `is_management_key`. | <https://openrouter.ai/docs/api/api-reference/api-keys/get-current-api-key> |
| key field `blocked` | **Does not exist.** It is **`disabled`** (`boolean`), set via `PATCH`. | <https://openrouter.ai/docs/api/api-reference/api-keys/update-an-api-key> |
| create field `key` (custom user-chosen key) | **Does not exist** in the create schema. You cannot choose your own key value. | <https://openrouter.ai/docs/api/api-reference/api-keys/create-a-new-api-key> |
| "provisioning keys can create/manage other keys" | **True but renamed.** They are now **management keys**; the term survives only as the deprecated `is_provisioning_key` field and in the interns docs. They are created **only in the dashboard**. | <https://openrouter.ai/docs/guides/overview/auth/management-api-keys> |
| key object has `is_provisioning_key` | Only on `GET /api/v1/key` (deprecated). **Not** on the `/api/v1/keys` object. | §8 |
| "OAuth does NOT exist" | **False.** OAuth 2.0 PKCE is fully documented and live. | <https://openrouter.ai/docs/guides/overview/auth/oauth> |

Undocumented extras the brief did not mention, all worth handling: `expires_at`, `workspace_id`,
`creator_user_id`, `external`, `byok_usage*` (4 fields), `external_user`, `include_byok_in_limit`,
`allowed_data_regions`, `free_model_daily_requests`, `organization_id`, `is_management_key`.

---

## 12. Endpoints that do NOT exist (verified `404` on live probe)

The brief asked about these. None are real:

```bash
$ curl -s https://openrouter.ai/api/v1/user
{"error":{"message":"Not Found","code":404}}

$ curl -s https://openrouter.ai/api/v1/settings/privacy
{"error":{"message":"Not Found","code":404}}

$ curl -s https://openrouter.ai/api/v1/referral
{"error":{"message":"Not Found","code":404}}

$ curl -s https://openrouter.ai/api/v1/referral/code
{"error":{"message":"Not Found","code":404}}

$ curl -s https://openrouter.ai/api/v1/settings
{"error":{"message":"Not Found","code":404}}
```

There is **no** `/api/v1/user`, **no** `/api/v1/settings/*` (privacy settings are dashboard-only at
<https://openrouter.ai/settings/privacy>), and **no** `/api/v1/referral` in the 97-path spec.

**`GET /api/v1/activity` does exist** (management key required) —
<https://openrouter.ai/docs/api/api-reference/analytics/get-user-activity-grouped-by-endpoint>.
Also `/api/v1/analytics/meta` and `POST /api/v1/analytics/query`.

**`POST /api/v1/auth/keys/code` exists in the spec but is `404` live.** See §3.5.

---

## 13. Error handling

Envelope for all `/api/v1` routes:

```json
{ "error": { "code": 401, "message": "Missing Authentication header" } }
```

> "For errors, OpenRouter returns a JSON response with the following shape… The HTTP Response will
> have the same status code as `error.code`"
> — <https://openrouter.ai/docs/api_reference/errors-and-debugging>

`error` is required; `error.metadata` (`object | null`) and `user_id` (`string | null`) are optional
siblings. `error.code` is `integer`, `error.message` is `string`, `error.metadata` is `object | null`.

### Auth-relevant typed codes

| `error_type` | HTTP | Meaning |
|---|---|---|
| `authentication` | 401 | *"The API key is missing, invalid, or revoked."* |
| `permission_denied` | 403 | *"The key is valid but lacks the required permission or the request was blocked by a guardrail."* |

<https://openrouter.ai/docs/api_reference/errors-and-debugging>

So: **401 = key is bad, 403 = key is fine but insufficient (wrong class, or guardrail block).** A
management key calling inference will 403; a regular key calling `/api/v1/keys` will 403.

### 402 — credit limit reached

`error.metadata.limit_source` is the field to branch on:

| `limit_source` | Meaning | Retry? |
|---|---|---|
| `openrouter_key_limit` | The API key's own credit limit is exhausted. | No — raise `limit` or wait for `limit_reset`. |
| `openrouter_credits` | Account balance can't cover it, or one request exceeds the in-flight budget. | Add credits; or shrink the request. |
| `openrouter_in_flight_budget` | Running + settling requests fill the in-flight budget. | **Yes** — read `Retry-After` and retry. |

Every 402 with a `limit_source` also carries `remedy_hint` (*"a one-line human-readable next step…
It is meant for people reading logs; branch on `limit_source`, not on the hint text"*).
`Retry-After` appears on 429, 503, and on 402s with `limit_source: openrouter_in_flight_budget`.
<https://openrouter.ai/docs/api_reference/limits>

### Mid-stream errors (SSE)

On a streaming request that has already emitted tokens, the HTTP status stays **200** and the error
arrives as an SSE `chat.completion.chunk` carrying a top-level `error` object plus a `choices` array
with `finish_reason: "error"`. `error.metadata.error_type` is the stable field.

```text
data: {"id":"gen-abc123","object":"chat.completion.chunk","created":1234567890,"model":"openai/gpt-4o","provider":"OpenAI","error":{"code":429,"message":"Rate limit exceeded","metadata":{"error_type":"rate_limit_exceeded"}},"choices":[{"index":0,"delta":{"content":""},"finish_reason":"error"}]}
```

Non-streaming can also return **200 with only an `error` object and no `choices`**. *"Check the body
for an `error` field even on a `200`, rather than relying on the status alone."*
<https://openrouter.ai/docs/api_reference/errors-and-debugging>

---

## 14. Key rotation & security practices the docs recommend

1. **Expiration on every management key.** *"We recommend setting an expiration date on every
   management key. A leaked management key could create, edit and delete the API keys in your
   account."* <https://openrouter.ai/docs/guides/overview/auth/management-api-keys>
2. **Rotation before expiry.** *"Automations that call the key management API with an expiring
   management key must be given a new key before the old one expires… Schedule rotation ahead of the
   expiration date shown next to the key."* same
3. **Rotation is fixed at creation — no extension.** *"The expiration is fixed when the key is created
   and cannot be changed afterwards. To extend access, create a new key and delete the old one."* same
4. **Rotate regularly.** *"Rotating API keys regularly helps protect your applications by limiting
   the window of exposure if a key is compromised, meeting compliance requirements for credential
   management, enabling clean audit trails of key usage, and allowing you to revoke access for former
   team members or deprecated systems."* <https://openrouter.ai/docs/guides/community/infisical>
5. **Zero-downtime rotation pattern** (documented for Infisical, generalizable): *"rotations will
   create a new key, switch the active secret to it, then revoke the previous key."* same
6. **Leak response.** *"If a key does leak, revoke and rotate it at
   https://openrouter.ai/settings/keys."* <https://openrouter.ai/docs/guides/best-practices/overview>
7. **Don't put keys in shell profiles / dotfiles.** Same page recommends OS keychain storage
   (`security find-generic-password -s openrouter -w`) over a plaintext env var.
8. **`expires_at` on regular keys.** Not mentioned as a best practice, but supported on both
   `POST /keys` and the OAuth `/auth` URL. The MCP flow uses it: 7-day expiry + `$10` default cap
   (<https://openrouter.ai/docs/guides/overview/mcp-server>). **A mobile app should request an
   `expires_at` on the OAuth-minted key** — it is the only server-enforced control that works
   without a management key.
9. **Monitor before you hit the wall.** *"Call `GET /api/v1/key` … to track `limit_remaining` and usage
   before requests start failing."* <https://openrouter.ai/docs/api_reference/limits>

### Mobile-specific posture

- **Never ship a management key.** It is account-admin-equivalent and cannot call inference anyway —
  it is useless in a mobile app and catastrophic if extracted. There is no way for a client to mint
  one.
- **The `sk-or-v1-` key is the whole security model.** Store it in `expo-secure-store` (iOS Keychain /
  Android EncryptedSharedPreferences). Never AsyncStorage. Never in a Redux-persisted store. Redact
  `sk-or-v1-` in any log sink and in Sentry breadcrumbs.
- **Deep links, not in-app management.** Route "rotate / revoke / raise limit" to
  `https://openrouter.ai/keys/<sha256hex(key)>` in the system browser; the user must be signed in to
  OpenRouter there. Confirmed: *"The links only work for the signed-in owner of the API key."*
- **Do not attempt PKCE with a custom URL scheme callback.** The schema says `callback_url` *"Supports
  https URLs and localhost/127.0.0.1 URLs on any port for local CLI tools."* Custom schemes
  (`myapp://`) are not documented. I probed `/auth` with `myapp://callback` and
  `com.example.app:/oauth2redirect` — both returned `307 → /sign-up?redirect_url=…` (unauthenticated,
  so `callback_url` is not validated at that stage) and I cannot determine downstream acceptance
  without a logged-in session. **Plan for headless mode (no `callback_url`, user copies a code) or a
  claimed HTTPS universal-link domain, and test the custom-scheme path early.** Marked **unverified**.
- **Attribution headers are attacker-controlled.** Don't treat a submitted `HTTP-Referer` as identity.

---

## 15. curl cookbook

```bash
# ── Public, no key ────────────────────────────────────────────────
curl -s https://openrouter.ai/api/v1/models | head -c 400
curl -s https://openrouter.ai/api/v1/oauth/jwks

# ── OAuth PKCE, step 2 (NO Authorization header) ─────────────────
curl -s https://openrouter.ai/api/v1/auth/keys \
  -H "Content-Type: application/json" \
  -d '{"code":"<CODE>","code_verifier":"<VERIFIER>","code_challenge_method":"S256"}'
# -> {"key":"sk-or-v1-...","user_id":"user_..."}

# ── Client-safe key introspection (regular key) ───────────────────
curl -s https://openrouter.ai/api/v1/key \
  -H "Authorization: Bearer $OR_KEY"
# -> {"data":{"label":"sk-or-v1-au7...890","usage":...,"limit_remaining":...,
#             "is_free_tier":false,"is_management_key":false,
#             "free_model_daily_requests":{...}, ...}}

# ── Key management (MANAGEMENT KEY ONLY) ──────────────────────────
BASE=https://openrouter.ai/api/v1/keys
AUTH="Authorization: Bearer $OR_MANAGEMENT_KEY"

curl -s "$BASE" -H "$AUTH"                                   # list (most recent 100)
curl -s "$BASE?offset=100" -H "$AUTH"                        # page 2
curl -s "$BASE?include_disabled=true" -H "$AUTH"
curl -s "$BASE?workspace_id=0df9e665-d932-5740-b2c7-b52af166bc11" -H "$AUTH"

curl -s -X POST "$BASE" -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"name":"Customer Instance Key","limit":1000,"limit_reset":"monthly"}'
# -> 201 {"key":"sk-or-v1-...","data":{...}}   <-- key shown ONCE

curl -s "$BASE/$HASH" -H "$AUTH"                              # get one (no `key` field)

curl -s -X PATCH "$BASE/$HASH" -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"name":"Updated Key Name","disabled":true,"limit_reset":"daily"}'

curl -s -X DELETE "$BASE/$HASH" -H "$AUTH"                    # -> {"deleted":true}

# ── Credits (MANAGEMENT KEY ONLY) ───────────────────────────────
curl -s https://openrouter.ai/api/v1/credits -H "$AUTH"
# -> {"data":{"total_credits":100.5,"total_usage":25.75}}

# ── Inference with attribution (regular key) ─────────────────────
curl -s https://openrouter.ai/api/v1/chat/completions \
  -H "Authorization: Bearer $OR_KEY" \
  -H "Content-Type: application/json" \
  -H "HTTP-Referer: https://example.com" \
  -H "X-OpenRouter-Title: My App" \
  -H "X-OpenRouter-Categories: general-chat" \
  -H "X-OpenRouter-App-Visibility: hidden" \
  -d '{"model":"openai/gpt-4o-mini","messages":[{"role":"user","content":"Hello"}]}'
```

---

## 16. Open questions

1. **Does OpenRouter accept custom-scheme `callback_url` values** (`myapp://`, `com.example.app:/…`)
   in the PKCE flow? The schema says https + localhost only; I could not verify downstream
   acceptance. **Highest-risk unknown for the mobile design.** Test with a real signed-in session
   before committing to an approach.
2. **What is the page size of `GET /api/v1/keys`?** The guide comment says "most recent 100" but
   there is no `limit` query parameter and no documented page size. **unverified.**
3. **Is `expires_at` mutable on an existing key via `PATCH /keys/{hash}`?** It is not in the
   update schema, so apparently not — but `PATCH` is not documented as a full replace, so I cannot
   rule it out. **unverified.**
4. **What is the "Connect client"?** Named once in the management-keys guide as a thing that
   provisions keys a leaked management key cannot touch. Zero other documentation. **unverified.**
5. **Are the OAuth-issued keys' `limit`/`expires_at` defaults applied when the `/auth` URL does not
   specify them?** The MCP docs show a 7-day/$10 default for *that* flow; the PKCE guide says
   nothing about defaults. **unverified** — a mobile app should not assume unlimited spend.
6. **Is `POST /api/v1/auth/keys` rate-limited?** No documented limit; unauthenticated and mintable
   per-user. **unverified.**
7. **Can a regular key read `GET /api/v1/credits` via a session cookie?** The 401 message
   `No cookie auth credentials found` on `/credits` proves a cookie path exists, but the documented
   requirement is a management key. **unverified.**
