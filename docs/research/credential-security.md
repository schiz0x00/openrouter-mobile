# Credential Security for a Native Expo/React Native OpenRouter Client

**Research date:** 2026-09-28
**Scope:** Is a first-party mobile OpenRouter client viable, and if so what is the correct key hierarchy?
**Method:** Official OpenRouter docs (`openrouter.ai/docs/*.md` + `llms-full.txt` + OpenAPI YAML), live `curl` against the public API, and the actual source of `expo-secure-store` and `react-native-mmkv` on GitHub/npm. WebSearch was unavailable (Firecrawl key missing) and its "results" were model memory, so **nothing below rests on it** — every claim is traced to a file I actually fetched.

---

## 0. Headline decision (read this first)

**A mobile OpenRouter client is viable, and it does NOT need to ship a secret.**

The only safe architecture is: the app holds **the end user's own OpenRouter API key**, obtained at runtime via OAuth PKCE, stored in the platform keychain, capped by a per-key credit limit, and revocable by the user in one tap. The app binary contains **zero** credentials of any kind.

Three things kill the design if ignored, and all three are hard blockers:

| Blocker | Why it is fatal |
| --- | --- |
| A management/provisioning key in the app | A leaked management key can create, edit and delete every other API key in the account. It is account-takeover-equivalent. **Never ships to a client, ever.** ([Management API Keys](https://openrouter.ai/docs/guides/overview/auth/management-api-keys)) |
| Any key literal in the JS bundle | Expo/Metro ships your JS as a plaintext asset inside the `.app`/`.apk`. `strings` or `unzip` recovers it in seconds. It is public the moment you ship. |
| A key with no credit limit | "A key with no limit lets a leaked key or a runaway agent spend your entire balance, including any auto top-ups." ([Authentication](https://openrouter.ai/docs/api_reference/authentication)) |

---

## 1. OpenRouter's credential taxonomy (verified)

OpenRouter documents **three** auth methods ([FAQ](https://openrouter.ai/docs/faq)):

1. **Cookie-based** — web interface and chatroom only. Not usable in a mobile app, and a cookie credential in an app is worse than a bearer token (cookie theft is a first-class attack class).
2. **API keys** — Bearer tokens for `/chat/completions` and other core inference endpoints.
3. **Management API keys** — Bearer tokens for `/api/v1/keys` and the other key-management routes.

### 1.1 Regular API key

Format, from OpenRouter's own secret-detection table ([Detected Secret Formats](https://openrouter.ai/docs/guides/features/guardrails/secret-formats)):

> | OpenRouter API key | `sk-or-v1-` followed by 64 lowercase hexadecimal characters | `[SECRET:openrouter-api-key]` |

**Length: 9 + 64 = 73 characters.** This matters later — it is far below any storage limit, and it is trivially greppable in a bundle, which is exactly the point of the threat model.

Real example payload, from the [Create a new API key](https://openrouter.ai/docs/api/api-reference/api-keys/create-a-new-api-key) reference (201 response):

```json
{
  "data": {
    "label": "My New API Key",
    "name": "My New API Key",
    "hash": "f01d52606dc8f0a8303a7b5cc3fa07109c2e346cec7c0a16b40de462992ce943",
    "disabled": false,
    "limit": 50,
    "limit_remaining": 50,
    "limit_reset": "monthly",
    "include_byok_in_limit": true,
    "expires_at": "2027-12-31T23:59:59Z",
    "workspace_id": "0df9e665-d932-5740-b2c7-b52af166bc11",
    "external_user": null,
    "creator_user_id": "user_2dHFtVWx2n56w6HkM0000000000",
    "created_at": "2025-08-24T10:30:00Z",
    "updated_at": null,
    "usage": 0, "usage_daily": 0, "usage_weekly": 0, "usage_monthly": 0,
    "byok_usage": 0, "byok_usage_daily": 0, "byok_usage_weekly": 0, "byok_usage_monthly": 0
  },
  "key": "sk-or-v1-EXAMPLE_NOT_A_REAL_KEY_2"
}
```

> "The plaintext `key` is returned only in this response. Treat it as a write-only, sensitive value; it cannot be retrieved later."

**Design consequence:** the app can never re-read a key it created. It must either hold it in the keychain or discard it. The **`hash`** field (SHA-256 hex of the key) is the public, non-secret identifier and *is* safe to log, persist, and put in a URL.

### 1.2 Management API key — the nuclear one

Per [Management API Keys](https://openrouter.ai/docs/guides/overview/auth/management-api-keys):

> "Management keys cannot be used to make API calls to OpenRouter's completion endpoints - they are exclusively for administrative operations."

> "We recommend setting an expiration date on every management key. **A leaked management key could create, edit and delete the API keys in your account** other than those provisioned by a Connect client, and one with no expiration stays valid until you delete it."

> "The expiration is fixed when the key is created and cannot be changed afterwards. To extend access, create a new key and delete the old one."

> "Once a key's expiration passes, every request that uses it fails with `401 Unauthorized` and the message `API key expired`."

The full list of management-only routes is long (keys, BYOK, credits, guardrails, observability, org members, SCIM, workspaces/budgets, analytics). **A management key is a full account-admin credential. It must live in a server-side secret manager and nowhere else.**

**Unverified:** the exact string format of a management key. Every example in the docs uses the `sk-or-v1-` prefix, and there is no separate documented prefix. Do not write detection logic that assumes either way.

### 1.3 "Provisioning keys" and "Connect" — a real but undocumented concept

The management-keys doc references API keys "**provisioned by a Connect client**" as a class that a leaked management key does *not* control. The current docs elsewhere refer to "**provisioning keys**" as a distinct key class that is refused (`401`) on inference-adjacent routes — e.g. the Interns endpoints ([list interns](https://openrouter.ai/docs/api/api-reference/interns/list-interns)):

> | `401` | none | No valid API key, or a provisioning key. |

**However:** there is no public `Connect` documentation page. I probed `/docs/connect`, `/docs/guides/connect`, `/docs/guides/overview/auth/connect`, `/docs/connect/overview` — **all 404**, and no `Connect` entry exists in `llms.txt`. Confidence: **unverified**.

**This is the single most important thing to raise with OpenRouter before building.** "Connect" appears to be OpenRouter's first-party mechanism for a partner app to mint scoped, per-end-user keys. A first-party mobile client is exactly its use case. If it exists and is available to us, it changes the recommended design substantially — see §11.

### 1.4 The one *publicly documented* partner primitive: `external`

`POST /api/v1/keys` accepts an `external` object ([Create a new API key](https://openrouter.ai/docs/api/api-reference/api-keys/create-a-new-api-key)):

```jsonc
"external": {
  "user":  { "type": "string", "minLength": 1,  "maxLength": 512 },  // required
  "api_key": { "type": "string", "minLength": 32, "maxLength": 512 } // optional
}
```

- `external.user` — "Partner's end-user identifier for attribution."
- `external.api_key` — "Optional **partner-supplied** API key with a minimum length of 32 characters and sufficient entropy. **Stored as a SHA-256 hash and never returned.**"

**This is the mechanism to use** if the app ever needs to mint per-user keys server-side: the app generates a high-entropy per-install secret, hashes it via OpenRouter, and OpenRouter stores only the hash so it can look up the right key without ever holding a reversible copy. Full `POST /keys` request schema (all optional except `name`):

| Field | Type | Notes |
| --- | --- | --- |
| `name` | `string`, minLength 1 | **required** |
| `limit` | `number \| null` (double) | spending cap in **USD** |
| `limit_reset` | `"daily" \| "weekly" \| "monthly" \| null` | resets at midnight UTC; weeks Mon–Sun |
| `include_byok_in_limit` | `boolean` | default off |
| `expires_at` | `string \| null`, ISO 8601 UTC | **must include seconds** (`YYYY-MM-DDTHH:MM:SSZ`); minute precision is **rejected** |
| `workspace_id` | `string` (uuid) | defaults to the default workspace |
| `creator_user_id` | `string \| null` | org-owned keys only |
| `external` | object | see above |

---

## 2. OpenRouter's official guidance on key exposure

The Authentication reference ([link](https://openrouter.ai/docs/api_reference/authentication)) is unusually direct, and is the strongest normative source in this whole document:

> **Warning (API keys are powerful):** "API keys on OpenRouter are more powerful than keys used directly for model APIs. They allow users to set credit limits for apps, and they can be used in OAuth flows."

> **Warning (credit limits):** "We recommend setting a credit limit on every key. A key with no limit lets a leaked key or a runaway agent spend your entire balance, including any auto top-ups. **If you need a key without a limit, keep it out of client-side code** and rotate it promptly if you suspect it has been exposed."

> "You must protect your API keys and never commit them to public repositories."

> "OpenRouter is a GitHub secret scanning partner, and has other methods to detect exposed keys. **If we determine that your key has been compromised, you will receive an email notification.**"

> "If you receive such a notification or suspect your key has been exposed, immediately visit your key settings page to delete the compromised key and create a new one."

**"Keep it out of client-side code" is the closest thing to an official statement about shipping keys in clients.** There is **no** OpenRouter documentation page about native/mobile apps — I grepped all 4.8 MB of `llms-full.txt` for `mobile app|native app|react native|expo|ios app|android app` and got **zero** relevant hits. Treat the absence of mobile guidance as silence, not as permission.

### 2.1 Leak detection is a real, user-visible event

Because OpenRouter is a GitHub secret-scanning partner, a key committed to a public repo triggers an **email to the user**. The app should treat "the user got a compromise email" as a normal, expected event in its UX, and make revocation one tap away. This is an argument for the *user's own key* model: the blast radius and the notification path both terminate at a person who can act.

---

## 3. Attribution headers (verified — and the brief's header name is outdated)

Source: [App Attribution](https://openrouter.ai/docs/app-attribution), [Authentication](https://openrouter.ai/docs/api_reference/authentication), [Quickstart](https://openrouter.ai/docs/quickstart).

| Header | Status | Notes |
| --- | --- | --- |
| `HTTP-Referer` | **Required** for app attribution | "identifies your app's URL… **This header is required for app attribution.** Without it, no app page will be created." "Use your app's primary domain (e.g., `https://myapp.com`)" |
| `X-OpenRouter-Title` | Current canonical name | "sets or modifies your app's display name in rankings and analytics. **`X-Title` is still supported for backwards compatibility.** This header alone does not create an app page. It must be paired with `HTTP-Referer`." |
| `X-OpenRouter-Categories` | Optional | Comma-separated, max **2 per request**, lowercase-hyphenated, 30 chars each, must be from the recognized list. Unrecognized values are dropped silently. |
| `X-OpenRouter-App-Visibility` | Optional | `hidden` creates a **new** app unlisted from rankings/marketplace while keeping analytics working. Ignored for existing apps; cannot unhide. |

Across the full docs corpus: `X-OpenRouter-Title` appears 60×, `X-Title` only 3× (all in deprecation prose). **Send `X-OpenRouter-Title`.** The SDK constructor takes `httpReferer` / `appTitle` / `appCategories` and maps them for you.

Recognized categories relevant to a mobile client: `native-app-builder` (mobile/desktop builders), `general-chat`, `personal-agent`, `writing-assistant`, `roleplay`, `game`.

> **Mobile-specific warning the docs do not state:** `HTTP-Referer` becomes the app's *unique identifier*. A native app has no meaningful URL. **Use a stable public HTTPS URL (your marketing/docs page), not a deep link, and never a per-install or `localhost` value** — a varying referer would create a new app page per install and destroy your rankings data. The docs do warn that "Apps using `localhost` URLs must also include `X-OpenRouter-Title` to be tracked", which is a strong hint that URL stability matters.

```bash
curl https://openrouter.ai/api/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $OPENROUTER_API_KEY" \
  -H "HTTP-Referer: https://yourapp.com" \
  -H "X-OpenRouter-Title: Your App Name" \
  -d '{"model":"openai/gpt-5.2","messages":[{"role":"user","content":"Say this is a test"}]}'
```

---

## 4. Transport: is plain HTTP allowed? Any IP restrictions?

**HTTPS is enforced. Do not build an HTTP path.**

Live check:

```
$ curl -s -o /dev/null -w "http_code=%{http_code} redirect=%{redirect_url}\n" "http://openrouter.ai/api/v1/models"
http_code=301 redirect=https://openrouter.ai/api/v1/models
```

Plain HTTP 301-redirects to HTTPS at the Cloudflare edge. Note the OAuth error list also says `405 Method Not Allowed`: "Make sure you're using `POST` and `HTTPS` for your request" ([OAuth PKCE](https://openrouter.ai/docs/guides/overview/auth/oauth)).

The OpenAPI spec declares exactly one server: `https://openrouter.ai/api/v1`. Regional hostnames exist for enterprise in-region routing — `https://eu.openrouter.ai` and `https://us.openrouter.ai` ([Provider Logging](https://openrouter.ai/docs/guides/privacy/provider-logging)) — enterprise-only, by request.

**IP restrictions: none are documented.** I found no allowlist, CIDR, or IP-binding feature anywhere in the docs. Confidence: **unverified that none exists** (absence of docs is not proof), but there is nothing to configure, so **IP allowlisting is not an available control for a mobile client** — which is correct, since mobile clients roam.

**Observed CORS (live):**

```
$ curl -s -i https://openrouter.ai/api/v1/key | head -5
HTTP/2 401
access-control-allow-origin: *
cache-control: private, no-store
x-content-type-options: nosniff
{"error":{"message":"No cookie auth credentials found","code":401}}
```

`access-control-allow-origin: *` means the API is callable from any browser origin. **This matters for the threat model**: a key in a *web* bundle is exposed to every visitor; a key in a *React Native* bundle is exposed to everyone who unzips your app. Neither is safe, but the web case is worse and immediate. It also means **CORS is not a control you have** — never rely on it to protect a key.

**Live-confirmed auth failures** (useful for the app's error UX):

```
$ curl -s https://openrouter.ai/api/v1/keys                     → 401
$ curl -s -X POST https://openrouter.ai/api/v1/keys \
    -H 'Content-Type: application/json' -d '{"name":"x"}'
{"error":{"message":"Missing Authentication header","code":401}}
$ curl -s https://openrouter.ai/api/v1/key
{"error":{"message":"No cookie auth credentials found","code":401}}
```

Note the error `code` is the numeric HTTP status repeated in the body ([Errors and Debugging](https://openrouter.ai/docs/api_reference/errors-and-debugging)). App-side branch on `error.code`: `401` → key invalid/disabled/expired (re-auth prompt), `402` → credits (read `error.metadata.limit_source`), `403` → guardrail/moderation or workspace budget exceeded, `429` → rate limit (honor `Retry-After`).

---

## 5. expo-secure-store — verified current API

Verified against the source of truth: [`packages/expo-secure-store/src/SecureStore.ts`](https://github.com/expo/expo/blob/main/packages/expo-secure-store/src/SecureStore.ts) and [`docs/pages/versions/unversioned/sdk/securestore.mdx`](https://github.com/expo/expo/blob/main/docs/pages/versions/unversioned/sdk/securestore.mdx). Latest published version: **expo-secure-store 57.0.4** (Expo SDK 57), per the npm registry.

### 5.1 Functions

| Function | Signature | Returns |
| --- | --- | --- |
| `isAvailableAsync()` | `() => Promise<boolean>` | `true` on Android/iOS only. "Currently, this resolves `true` on Android and iOS only." |
| `setItemAsync` | `(key: string, value: string, options?: SecureStoreOptions) => Promise<void>` | rejects if value cannot be stored |
| `getItemAsync` | `(key: string, options?: SecureStoreOptions) => Promise<string \| null>` | `null` if no entry **or if the key has been invalidated**; rejects on error |
| `deleteItemAsync` | `(key: string, options?: SecureStoreOptions) => Promise<void>` | |
| `setItem` | `(key, value, options?) => void` | **synchronous — blocks the JS thread** |
| `getItem` | `(key, options?) => string \| null` | **synchronous — blocks the JS thread** |
| `canUseBiometricAuthentication()` | `() => boolean` | "Always returns false on tvOS." |

**Key format is validated:** `/^[\w.-]+$/` — alphanumeric, `.`, `-`, `_` only. An invalid key throws `Invalid key provided to SecureStore`. A non-string value throws `Invalid value provided to SecureStore. Values must be strings; consider JSON-encoding your values`.

**Use the async variants for the key path.** The sync ones block the JS thread, and with `requireAuthentication: true` the app is frozen until the user authenticates.

### 5.2 `SecureStoreOptions` — the current, complete field list

```ts
export type SecureStoreOptions = {
  keychainService?: string;              // Android: key-pair Alias. iOS: kSecAttrService.
                                         // "If the item is set with the keychainService option,
                                         //  it will be required to later fetch the value."
  requireAuthentication?: boolean;       // Android: setUserAuthenticationRequired(true) (API 23+)
                                         // iOS: kSecAccessControl biometryCurrentSet
  requireConfirmation?: boolean;         // ANDROID ONLY. default true
  authenticationPrompt?: string;         // custom message shown while prompting
  keychainAccessible?: KeychainAccessibilityConstant;  // iOS ONLY. default WHEN_UNLOCKED
  accessGroup?: string;                  // iOS ONLY
};
```

### 5.3 ⚠️ The brief's `authenticationType` gotcha is **outdated**

The task brief states: *"an entry created with `requireAuthentication` needs `authenticationType` on read."* **That is not true of current Expo.** There is no `authenticationType` field in `SecureStoreOptions` anymore. The historical `SecureStoreOptions.AuthenticationType` enum is gone; cross-checked the SDK-45-era source and found no trace in the current tree.

What the current source actually says, and it is a genuinely different cross-platform gotcha:

> "This option works slightly differently across platforms: **On Android, user authentication is required for all operations. On iOS, the user is prompted to authenticate only when reading or updating an existing value (not when creating a new one).**"

> "On Android: Equivalent of `setUserAuthenticationRequired(true)`… (requires API 23). iOS: Equivalent of `biometryCurrentSet`. **Complete functionality is unlocked only with a freshly generated key - this would not work in tandem with the `keychainService` value used for the others non-authenticated operations.**"

**So the real Android gotcha is the opposite of what the brief says: on Android there is nothing extra to pass on read — authentication is demanded on *every* operation, including the write.** And `requireAuthentication` is **incompatible with `keychainService`**. Design accordingly: do not combine them.

Additional current-API traps:

- **`requireAuthentication` is broken in Expo Go**: "This option is not supported in Expo Go when biometric authentication is available due to a missing `NSFaceIDUsageDescription` key." → requires a dev/production build + the config plugin.
- **Simulators lie**: "This library requires a real device for testing since emulators/simulators do not require biometric authentication when retrieving secrets, unlike real iOS devices."
- **Biometric changes invalidate the entry permanently**: "Keys are invalidated by the system when biometrics change, such as adding a new fingerprint or changing the face profile… **After a key has been invalidated, it becomes impossible to read its value.**" → `getItemAsync` returns `null`, and **you have lost the key**. The app must re-run OAuth. This is the strongest argument against `requireAuthentication` for a long-lived credential in a consumer app: it converts a routine user action (enrolling a new fingerprint) into a forced re-auth.
- **Prompt rejection ≠ corruption.** The current docs added a repeated note: a failed biometric prompt (cancel, no enrollment, lockout, timeout) rejects with the raw native message (`"User canceled the authentication"` on Android, `"User canceled the operation."` on iOS). "Wrap the call in `try/catch` and treat a rejection as an auth-flow outcome to retry or back out of, **not as data corruption**."

### 5.4 Platform backing

**iOS** — keychain services, `kSecClassGenericPassword`. `keychainAccessible` maps to `kSecAttrAccessible`. Constants exported:

| Constant | Semantics |
| --- | --- |
| `ALWAYS` / `ALWAYS_THIS_DEVICE_ONLY` | **both `@deprecated`** — "the least secure option" |
| `AFTER_FIRST_UNLOCK` | "cannot be accessed after a restart until the device has been unlocked once by the user" |
| `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY` | same, "not migrated to a new device when restoring from a backup" |
| `WHEN_UNLOCKED` | **the default** |
| `WHEN_UNLOCKED_THIS_DEVICE_ONLY` | default + no backup migration |
| `WHEN_PASSCODE_SET_THIS_DEVICE_ONLY` | "the user must have set a passcode in order to store an entry. **If the user removes their passcode, the entry will be deleted.**" |

**Android** — `SharedPreferences` encrypted with the Android Keystore. (The brief said "EncryptedSharedPreferences"; the current doc says Keystore-encrypted SharedPreferences — cite the current wording.)

**Recommendation for the key entry: `keychainAccessible: WHEN_UNLOCKED_THIS_DEVICE_ONLY`.** It is the default's security posture plus an explicit refusal to migrate the key into an iCloud backup, which directly closes the backup-extraction vector in §8. `ALWAYS` is deprecated and should never ship.

### 5.5 Size limits — the "2KB" rule, current status

The docs still carry a warning, but softened:

> "**Large payloads can be rejected by the underlying platform. Historically, some iOS releases refused values above roughly 2048 bytes. Expo does not enforce a limit, so make sure to handle native errors if you plan to store very large strings.**"

The changelog records `[iOS] Remove byte limit warning. (#40187)`, so the native-side enforcement was dropped. **Treat ~2KB as a legacy hazard, not a current hard limit** — but the doc still asks you to handle native errors, so do.

**This is a non-issue for this app:** an OpenRouter key is **73 bytes** (§1.1). Even a key + a PKCE verifier + refresh metadata is well under 1 KB. **Do not design around the 2KB limit; do not shard the key across SecureStore entries.** SecureStore is the right tool for a *small secret*, and that is exactly what an API key is.

### 5.6 Uninstall / backup behavior — genuinely different per platform

> "**On Android:** Data saved using `expo-secure-store` **will not be preserved upon app uninstallation**."
>
> "**On iOS:** Data saved using `expo-secure-store` **will persist across app uninstallations** if the app is reinstalled with the same bundle ID. This is due to how the iOS Keychain manages stored credentials. **Keep in mind that this is not guaranteed and you should never rely on this implementation detail.**"

**Design consequence — this is a security feature, not a bug.** On iOS, uninstalling and reinstalling the app does **not** clear the key. An attacker with brief physical access who installs a tampered build under the same bundle ID inherits the previous user's key. On Android, uninstall is a reliable revocation. **Never treat "I deleted the app" as "the key is gone," and never build account-switching logic that assumes otherwise.**

Also: "Each Expo project has a separate storage system and has no access to the storage of other Expo projects." — so a *development* build of your app cannot read the key from the *production* build. Budget for this in QA.

### 5.7 Android Auto Backup

> "The Auto Backup system has to be configured to exclude `expo-secure-store` shared preferences entries, as **it's impossible to decrypt them after restoring the backup** — app's entries are deleted from the Android Key Store when the app is uninstalled."

By default the config plugin does this for you (`configureAndroidBackup: true`). **If you ship a custom backup configuration, you must exclude `SecureStore` under the `sharedpref` domain and set `configureAndroidBackup: false`**, or you will get silent key loss on restore:

```xml
<data-extraction-rules>
  <cloud-backup>
    <include domain="sharedpref" path="."/>
    <exclude domain="sharedpref" path="SecureStore"/>
  </cloud-backup>
  <device-transfer>
    <include domain="sharedpref" path="."/>
    <exclude domain="sharedpref" path="SecureStore"/>
  </device-transfer>
</data-extraction-rules>
```

### 5.8 Export compliance

Apple asks about encryption at TestFlight/App Store submission. Set `ios.config.usesNonExemptEncryption: false` to answer it declaratively when using SecureStore.

---

## 6. What expo-secure-store does **NOT** do

Be explicit about this, because the name oversells it:

1. **It does not protect against an attacker with code execution on the device.** On a jailbroken/rooted device, the app's own process reads the key with a single native call. SecureStore protects against *other apps* and *at-rest file scraping*, not against a compromised runtime.
2. **It does not stop exfiltration from inside your own process.** Any JS running in your app can call `getItemAsync`. It is not a capability-gated secret store — there is no "only this module may read" boundary.
3. **It does not hide the key from your own bundle.** It stores the key; it does not stop a *different* secret from being compiled into JS.
4. **It is not a general-purpose store.** ~2KB legacy ceiling, string-only values, restricted key charset, and a blocking sync API.
5. **It does not survive biometric enrollment changes** (with `requireAuthentication`), and on iOS it survives app uninstall.
6. **It provides no integrity binding.** You cannot ask SecureStore "give me the value only if it still decrypts to something whose SHA-256 is X" — no AAD, no sealed boxes. You have to hash and compare yourself.
7. **No attestation.** It gives you no way to tell a genuine device from an emulator/hooked one. `canUseBiometricAuthentication()` reports capability, not integrity.

---

## 7. react-native-mmkv — assessment: **not worth it for a secret**

Verified: npm `react-native-mmkv` **latest is 4.3.2** (the brief's "v3" is out of date). 119 published versions.

### 7.1 What it is

- Tencent MMKV wrapped in React Native via JSI + **Nitro Modules**. `npm` peerDependencies: `{ react: "*", react-native: "*", "react-native-nitro-modules": "*" }`.
- Synchronous API, no Promises, no Bridge. `createMMKV()` (v4; `new MMKV()` is gone), `.delete()` → `.remove()`.
- "**~30x faster than AsyncStorage**."

### 7.2 Nitro / Expo compatibility — the brief's question, answered

The README's Expo instructions are exactly two commands ([README](https://github.com/mrousavy/react-native-mmkv)):

```sh
npx expo install react-native-mmkv react-native-nitro-modules
npx expo prebuild
```

**`expo prebuild` is mandatory.** MMKV is a compiled native module; it cannot run in Expo Go. There is **no Expo config plugin** in the package (checked the 4.3.2 npm manifest: no `expo`/`plugin` keys). The V4 upgrade guide adds: "Nitro requires **react-native 0.75.0** or higher" and the README's compatibility line says "react-native-mmkv V4 requires **react-native 0.76** or higher."

The V4 upgrade guide's one genuine benefit: "**Backwards compatible for old architecture** again thanks to Nitro."

**Verdict on compatibility:** yes it works under Expo, but only on a **development build** (`expo prebuild` / `expo run:ios` / EAS dev profile). That is a real cost: your whole team and every QA device must be on a dev build, and Expo Go is off the table for anyone testing without a build.

### 7.3 Is it encrypted with a keychain-held key? **No — not by default, and not automatically.**

This is the decisive point. From the README:

> `encryptionKey`: "The MMKV instance's encryption/decryption key. **By default, MMKV stores all key-values in plain text on file, relying on iOS's/Android's sandbox** to make sure the file is encrypted. Should you worry about information leaking, you can choose to encrypt MMKV."

> `encryptionType`: "By default, **AES-128** encryption will be used, but you can switch to **AES-256** for advanced security."

So:

- **Default = plaintext on disk.** The sandbox is the only control. That is *weaker* than SecureStore by default.
- The `encryptionKey` is **a plain JavaScript string you pass in**: `createMMKV({ encryptionKey: 'hunter2', encryptionType: 'AES-256' })`. There is no integration with the keychain.
- To get "AES-encrypted MMKV keyed by a keychain-held secret" you must hand-build it: generate a random key → `SecureStore.setItemAsync('mmkv.key', key)` → `getItemAsync` → pass to `createMMKV({ encryptionKey })`. At that moment **the key is a JS string in the JS heap**, resident in memory, reachable by anything that can read the heap. The composition is more complex and gives a *marginally* better at-rest story than SecureStore alone, at the cost of a second moving part.

### 7.4 Verdict

**Do not put the OpenRouter key in MMKV.** Reasons, in order:

1. It is 73 bytes. You are adding a native dependency, a prebuild requirement, and a dev-build constraint to store a value that fits in a keychain entry with room to spare.
2. Default-off encryption means an easy misconfiguration ships plaintext.
3. The "encrypted with a keychain-held key" pattern requires the key to be in JS memory anyway, so the marginal gain over `SecureStore` alone is small.
4. It cannot run in Expo Go, which will slow every engineer and every tester on the team.

**Where MMKV *is* the right tool:** large, hot, non-secret state — streamed message buffers, model catalog cache, draft text. Its ~30x speed advantage is real and worth having there. Keep it. Just never let the credential near it.

---

## 8. Threat model for a mobile OpenRouter client

The governing fact: **an Expo app's JavaScript is a plaintext asset in the shipping binary.** In a release build it is a Hermes bytecode bundle inside `main.jsbundle` in the `.app`/`.apk` — unzippable, greppable, and trivially decompiled back to readable JS by anyone with 5 minutes and Hermes tooling. There is no obfuscation that survives a determined attacker, and no "it's in native code" trick, because the JS is still there.

| # | Threat | Realistic? | Exposure | Control |
| --- | --- | --- | --- | --- |
| 1 | **Key shipped as a constant in the JS bundle** | **CRITICAL** | Total, permanent, zero-effort extraction by anyone with the app | **Hard prohibition.** CI grep for `sk-or-v1-[0-9a-f]{64}`. Metro/babel plugin that throws on the pattern. See §9. |
| 2 | **Key in SecureStore, attacker on a jailbroken/rooted device** | **High** on the compromised-device population, negligible in the general population | The key, indefinitely, until revoked | Keychain raises the *floor*; it does not stop code execution. Mitigate with: per-key credit limit, `expires_at` where possible, one-tap revoke, and `isPinOrFingerprintSet()` as a signal. |
| 3 | **A key that can MINT OTHER KEYS in a mobile app** | **Would be catastrophic** | Full account takeover; attacker provisions keys indefinitely | **Management/provisioning keys must never enter a client.** No exceptions, no debug builds, no "temporary" embed. OpenRouter's own warning: a leaked management key "could create, edit and delete the API keys in your account." |
| 4 | **Key in logs / crash reports / analytics** | **High and very common** | Key reaches a third party; unbounded lifetime in their retention | Redaction layer (§9); no third-party analytics SDK; scrub the `Authorization` header in any fetch interceptor and error serializer. Note §9's redaction is a *mitigation*, not a guarantee — a logger that runs in a release build is a liability. |
| 5 | **Key in the clipboard** | Medium — self-inflicted | Key persists in a **global, world-readable-by-other-apps** buffer, and syncs to iCloud/Google clipboard history and cross-device paste | `Clipboard.setStringAsync(key, { android: { isSensitive: true } })` — supported by `expo-clipboard`; it obfuscates keyboard previews and hides the Android 13+ paste overlay. Plus auto-clear (§9). **Best: never put a key in the clipboard — deep-link instead.** |
| 6 | **Key in a deep link or URL** | Medium | Deep links are logged by the OS, visible in app-switcher previews, forwarded by messengers, and captured by any app that registers the scheme | The only sanctioned key-adjacent URL is the **hash**: `https://openrouter.ai/keys/{sha256hex(key)}` and `https://openrouter.ai/logs?api_key_hash={hash}`. This is explicitly documented and safe ([OAuth PKCE](https://openrouter.ai/docs/guides/overview/auth/oauth)). **Use the hash in all deep links. Never the key.** |
| 7 | **OS-level backup extraction** | Medium | Encrypted iCloud/Google backups leave the device; a decrypted backup yields the keychain | Use `WHEN_UNLOCKED_THIS_DEVICE_ONLY` (blocks keychain migration). Exclude `SecureStore` from Android Auto Backup (§5.7). Note `ALWAYS` is deprecated and `AFTER_FIRST_UNLOCK*` without `_THIS_DEVICE_ONLY` **does** migrate. |
| 8 | **Key in a persisted JS store** (zustand/redux + AsyncStorage) | **Very common in practice** | Plaintext on disk in the app sandbox, readable by anyone who gets the device or the backup | **Never persist the key in any JS-level store.** It goes to SecureStore and nowhere else. A persisted `zustand-persist` of auth state must store a *boolean* (`isSignedIn`), never the token. |
| 9 | **Key in an error message / Sentry breadcrumb** | High | Same as #4 | Sanitize `Authorization` in your fetch wrapper **and** your error reporter's `beforeSend`. |
| 10 | **Key in a screenshot** | Low–Medium | User-initiated; ends up in Photos/photostream, indefinitely | `expo-screen-capture`'s `preventScreenCaptureAsync()` — but **only apply it to the key-reveal screen, if you have one at all.** See §9. |

### 8.1 On jailbreak/root detection as a "control"

**It is not a control, and in this ecosystem it barely exists as a library.**

I checked npm directly:

- `react-native-device-info` — **does not offer jailbreak/root detection.** It has `isEmulator()` and `isPinOrFingerprintSet()`, both `Promise<boolean>`. (A web search asserted it had `isJailBroken()`; that was hallucinated and is contradicted by the actual README method table.)
- `react-native-jailbreak-me` — **does not exist on npm.**
- `react-native-root-check` — **does not exist on npm.**
- `expo-device-check` — **does not exist on npm.**

So there is no first-party Expo module and no maintained community module. Whatever you wire up, you are writing native code.

**The honest position, and it should shape the design:**

1. **Root/jailbreak detection is trivially bypassed** on a device an attacker controls. It is a *signal*, not an enforcement boundary — it raises the attacker's cost, and must never be the only thing standing between a leaked key and unlimited spend.
2. It is **unreliable on emulators and dev builds**, which is most of your QA matrix, so it produces false positives that train your team to ignore it.
3. Apple discourages gating functionality on it, and broad detection can attract review scrutiny.
4. **The controls that actually work are server-side and OpenRouter-side**: the per-key credit limit and the ability to revoke. Both are in OpenRouter's hands, not the device's.

**Use these as the enforceable signals instead of root detection:**
- `DeviceInfo.isPinOrFingerprintSet()` — refuse to hold a long-lived credential on a device with no lock screen, and say why.
- `DeviceInfo.isEmulator()` — refuse in release builds; allow in debug.
- Optionally surface a "device security" badge in the UI that changes app behavior (e.g. shorter key lifetime, disable key reveal) **without** pretending to stop anything.

---

## 9. Mandatory hardening checklist

Ordered by how much they actually reduce risk.

### Blocking — the app is not shippable without these

- [ ] **No key literal anywhere in source.** CI gate: reject any file matching `sk-or-v1-[0-9a-f]{64}`. Add a babel/Metro transform that throws in dev if a `sk-or-` literal appears in a bundle. *(OpenRouter is a GitHub secret-scanning partner, so a leak is emailed to the user — but detection is not prevention.)*
- [ ] **No key in `app.json` / `expo.extra` / EAS environment variables consumed into the bundle.** Anything in `expo.extra` is a plain JS constant in the bundle. `EXPO_PUBLIC_*` is public by definition.
- [ ] **No key in a persisted zustand/redux store.** No `persist` middleware on any slice holding the token. Persist `{ isSignedIn: boolean }`; the token lives only in SecureStore.
- [ ] **No key in a URL, query param, or deep link.** Use `sha256hex(key)` — OpenRouter's own documented, non-secret identifier.
- [ ] **No key that can mint other keys.** No management key, ever, in any build, including internal/QA. If QA needs key management, they use the web dashboard.
- [ ] **Redaction in all logging.** One `redact()` helper applied at the fetch layer *and* the logger; scrub `Authorization`, `x-api-key`, and any `sk-or-v1-…` substring in **error objects and Sentry breadcrumbs**, not just request logs. Wire `beforeSend` in Sentry/whatever you use.
- [ ] **No third-party analytics SDK** in a build that holds a user credential. Segment, Amplitude, Mixpanel, Firebase Analytics, PostHog, Sentry — all of them can see request context depending on integration. This is a policy decision, not a technical one: **no third-party analytics in the authenticated app.** The safest posture is self-hosted or OpenTelemetry-to-your-own-collector.
- [ ] **Per-key credit limit is set at creation.** OpenRouter: "A key with no limit lets a leaked key or a runaway agent spend your entire balance, including any auto top-ups."
- [ ] **HTTPS only, and assert it.** Base URL is the literal constant `https://openrouter.ai/api/v1`. Add a runtime guard that refuses any base URL without `https://` — belt and braces against a misconfigured build flavor.

### Strongly recommended

- [ ] **`keychainAccessible: WHEN_UNLOCKED_THIS_DEVICE_ONLY`** on the key entry. Never `ALWAYS` (deprecated).
- [ ] **Never use `requireAuthentication` for the primary credential.** Adding a fingerprint silently destroys the key and forces a re-auth loop. Reserve it for a *secondary* unlock-gate on the settings screen.
- [ ] **`keychainService`** set to a stable, versioned string so a future migration can read old entries.
- [ ] **Verify the Android backup exclusion** is present in your merged manifest if you ship custom backup rules.
- [ ] **Clipboard hygiene.** Prefer **no clipboard at all**: deep-link to `https://openrouter.ai/keys/{hash}`. If you must copy: `Clipboard.setStringAsync(v, { android: { isSensitive: true } })`, and auto-clear after ~60s (guard against the app backgrounding — a naive `setTimeout` will not fire reliably in RN background).
- [ ] **Screenshot blocking scoped to one screen.** `ScreenCapture.preventScreenCaptureAsync()` only on the key-reveal surface, cleared on unmount. Blanking the whole chat UI is user-hostile and trains people to work around it. Note the Android 13-and-lower caveat: the screen-capture *callback* needs `READ_MEDIA_IMAGES`, but *blocking* needs no permission on Android 14+.
- [ ] **Key rotation UX.** One tap to the user's key page: `https://openrouter.ai/keys/{sha256hex(key)}` — delete/recreate is a two-tap flow for the user and the app does not need to hold anything. Surface OpenRouter's compromise email as a normal event: "If we determine that your key has been compromised, you will receive an email notification."
- [ ] **Handle `limit_remaining` exhaustion as a first-class screen**, not a toast. `GET /api/v1/key` gives you `limit`, `limit_reset`, `limit_remaining` — poll it and warn *before* the user is cut off mid-conversation.
- [ ] **`isAvailableAsync()` at startup**, with a real degraded-mode path. It "resolves `true` on Android and iOS only."
- [ ] **Never assume uninstall cleared the key** (iOS). On app start, if a stored key 401s, clear it and prompt re-auth rather than retrying.
- [ ] **Clear the in-memory key when backgrounded**, if the platform makes that cheap. Reduces the window for a memory-dump attack. Weigh against UX.
- [ ] **Pin the attribution headers to constants**: `HTTP-Referer: https://<yourdomain>` (stable, public, never a deep link) and `X-OpenRouter-Title: <App Name>`.

### Not controls — do not count these as security

- [ ] Jailbreak/root detection (unavailable as a library; bypassable; signal only)
- [ ] JS obfuscation / minification (raises cost by minutes)
- [ ] Certificate pinning (raises MITM cost; does nothing against a key already in memory)
- [ ] CORS (`access-control-allow-origin: *` — you have no control here at all)

---

## 10. Recommended user flow

```
┌──────────────────────────────────────────────────────────────────────┐
│  FIRST LAUNCH — no key exists anywhere                               │
│                                                                      │
│  App shows: "Connect your OpenRouter account"                        │
│  Button:   "Sign in with OpenRouter"                                 │
│                                                                      │
│  App generates a PKCE code_verifier (crypto.getRandomValues, 32B+)   │
│  Stores code_verifier in SecureStore, key "pkce_verifier"            │
│  Computes code_challenge = base64url(sha256(code_verifier))          │
│                                                                      │
│  Opens: https://openrouter.ai/auth                                   │
│      ?callback_url=<HTTPS universal link, not a custom scheme>       │
│      &code_challenge=<challenge>                                     │
│      &code_challenge_method=S256                                     │
│      &key_label=<App Name> on <platform>                             │
│      &workspace_id=<uuid>            (optional; preselect workspace)  │
│      &required_workspace_id=<uuid>   (optional; lock the picker)      │
│                                                                      │
│  User logs into OpenRouter in the browser and authorizes.            │
│  OpenRouter redirects to the universal link with ?code=<AUTH_CODE>   │
│                                                                      │
│  App reads code from the incoming URL.  *** CODE ONLY, NEVER THE ***  │
│  *** API KEY IS EVER PLACED IN A URL BY OPENROUTER — VERIFY THIS ***  │
│                                                                      │
│  POST https://openrouter.ai/api/v1/auth/keys                         │
│      { "code": "...", "code_verifier": "...",                       │
│        "code_challenge_method": "S256" }                             │
│  → 200 { "key": "sk-or-v1-<64 hex>", "user_id": "user_..." }         │
│                                                                      │
│  App: SecureStore.setItemAsync(                                       │
│         "or.apiKey", key,                                            │
│         { keychainService: "com.yourapp.openrouter.v1",               │
│           keychainAccessible: WHEN_UNLOCKED_THIS_DEVICE_ONLY })       │
│  App: overwrite pkce_verifier with the key-hash, never the key       │
│                                                                      │
│  ★ DECISIVE UX MOMENT — do not skip this: ★                         │
│  "Your key is now on this device. To cap the damage if this device   │
│   is ever compromised, set a spending limit on it."                  │
│   → deep-link https://openrouter.ai/keys/{sha256hex(key)}            │
│  The app CANNOT set this limit itself (see §11 constraint).           │
└──────────────────────────────────────────────────────────────────────┘

┌──────────────────────────────────────────────────────────────────────┐
│  EVERY REQUEST                                                      │
│                                                                      │
│  fetch("https://openrouter.ai/api/v1/chat/completions", {            │
│    headers: {                                                        │
│      Authorization: `Bearer ${await SecureStore.getItemAsync(key)}`, │
│      "HTTP-Referer": "https://yourapp.com",     // constant          │
│      "X-OpenRouter-Title": "Your App Name",     // constant          │
│      "Content-Type": "application/json",                             │
│    },                                                                │
│    // redacted before it reaches the logger or the crash reporter    │
│  })                                                                  │
│                                                                      │
│  App tracks limit_remaining from GET /api/v1/key; warns the user      │
│  at 80% consumed. On 401 → clear SecureStore entry, re-run OAuth.     │
│  On 402 with metadata.limit_source=openrouter_key_limit → "You've    │
│  reached the limit you set on this key" + link to raise it.           │
└──────────────────────────────────────────────────────────────────────┘

┌──────────────────────────────────────────────────────────────────────┐
│  SIGN OUT / ROTATE                                                   │
│                                                                      │
│  Optionally: DELETE /api/v1/keys/{hash}  (needs a MANAGEMENT key —  │
│  which the app does not have. So: deep-link to                        │
│  https://openrouter.ai/keys/{hash} and let the user delete there.)    │
│                                                                      │
│  App: SecureStore.deleteItemAsync("or.apiKey")                       │
│  App: clear in-memory copy, clear zustand {isSignedIn:false}         │
│  Reminder in UI: uninstalling does NOT erase the key on iOS.         │
└──────────────────────────────────────────────────────────────────────┘
```

### OAuth specifics, all verified

| Property | Value | Source |
| --- | --- | --- |
| Authorize URL | `https://openrouter.ai/auth` | [OAuth PKCE](https://openrouter.ai/docs/guides/overview/auth/oauth) |
| Code challenge | **optional but recommended**; `S256` for "maximum security" | same |
| Code TTL | **10 minutes**, single-use | same |
| Exchange endpoint | `POST https://openrouter.ai/api/v1/auth/keys` | same |
| Exchange body | `{ code, code_verifier?, code_challenge_method? }` | [Exchange ref](https://openrouter.ai/docs/api/api-reference/oauth/exchange-authorization-code-for-api-key) |
| `code_challenge_method` enum | `"S256" \| "plain" \| null` | same |
| Response | `{ "key": "sk-or-v1-…", "user_id": "user_…" }` | same |
| Optional authorize params | `key_label`, `workspace_id`, `required_workspace_id` | [OAuth PKCE](https://openrouter.ai/docs/guides/overview/auth/oauth) |
| Errors | `400 Invalid code_challenge_method`; `403 Invalid code or code_verifier`; `403 Authorization code expired`; `405 Method Not Allowed` | same |
| Key/activity deep links | `https://openrouter.ai/keys/{sha256hex(key)}`, `https://openrouter.ai/logs?api_key_hash={sha256hex(key)}` | same |
| `required_workspace_id` semantics | "Requires the new API key to be created in this workspace (UUID). The picker is locked to it… **validated server-side against the account the user authorizes with.**" | same |

**The `403 Authorization code expired` at 10 minutes is a mobile-specific trap.** A phone user can be interrupted by a call, a switch to the authenticator app, or an OS permission prompt. **Persist the pending PKCE state and the `code_challenge` in SecureStore, and offer "Resume sign-in"** — but note that once the code expires you must restart the flow, and the `code_verifier` alone is useless. Handle the resume path explicitly or you will accumulate a support burden.

**On the callback URL for a native app:** the docs describe web, `localhost` (any port), and headless flows. They do not document custom-scheme or universal-link callbacks. Use an **HTTPS App Link / Universal Link** (`https://yourapp.com/auth/callback`) — it is a real public URL, it satisfies the `callback_url` requirement, and it avoids registering a hijackable custom scheme. Confidence on OpenRouter *supporting* this: **unverified** — it should, since `callback_url` is described as "pointing back to your site" and a universal link is a valid HTTPS URL, but confirm in a spike. Note the doc also says a public URL (rather than `localhost`) is what earns you "full app attribution."

---

## 11. What the app UI must warn about

These are the honest, user-facing statements. Each maps to a documented fact.

1. **"Your OpenRouter API key is stored on this device."** — plus: *on Android, uninstalling removes it; on iOS, uninstalling does not reliably remove it, because iOS Keychain survives reinstall of the same bundle ID.* (Docs: "never rely on this implementation detail.")
2. **"Anyone with access to an unlocked, unpatched, or jailbroken/rooted device can read it."** SecureStore raises the bar; it does not create a boundary. Do not claim otherwise — overclaiming here is how a user decides their phone is "safe" when it isn't.
3. **"Set a spending limit on this key."** With a deep link to `https://openrouter.ai/keys/{hash}`. Explain *why*: "A key with no limit lets a leaked key or a runaway agent spend your entire balance, including any auto top-ups."
4. **"If OpenRouter emails you that your key was compromised, revoke it here immediately."** Normalize the panic — give them the two-tap path.
5. **"Sign out does not delete the key at the OpenRouter account level."** The app cannot delete it (no management key). Say: "To remove the key for good, delete it at the link above."
6. **"Prompt and response text goes to OpenRouter and to the model provider."** OpenRouter does not store prompts/responses unless the user opts in, and metadata (token counts, latency) **is** stored for reporting ([Data Collection](https://openrouter.ai/docs/guides/privacy/data-collection)). But individual providers have their own retention and training policies, and some **do** train on prompts — users can restrict this per-request via provider selection and account-wide in [privacy settings](https://openrouter.ai/settings/privacy). **A mobile app that is casual about this will get 1-star reviews and a privacy complaint; a mobile app that surfaces it earns trust.** This is a first-run consent decision, not a footer.
7. **Never display the key in full.** Show a masked form, e.g. `sk-or-v1-d355…855d`. If the user must see it, gate the reveal behind an explicit action and screenshot-block that one screen.

---

## 12. Open questions / things I could not verify

| Question | Status | Action |
| --- | --- | --- |
| **Does OpenRouter "Connect" exist and is it available to us?** Referenced once in the management-keys doc ("provisioned by a Connect client"); no public page (`/docs/connect` and 4 variants all 404, absent from `llms.txt`). | **unverified** | **Ask OpenRouter first.** If Connect exists and admits first-party clients, it may hand us per-install scoped keys and change §10 substantially. |
| **Does an OAuth-PKCE-minted key have a spend limit or expiry by default?** The exchange response returns only `{key, user_id}` — no limit fields, and `/auth` accepts no `limit`/`expires_at` params. Only onboarding keys are documented as capped ("$100 credit limit and expire after 180 days"). | **unverified** | **This is a real design constraint, not a detail.** The app *cannot* cap an OAuth-minted key on the user's behalf. Either the app deep-links the user to set the limit (§10 step ★), or you accept unbounded user-controlled spend. Resolve with OpenRouter. |
| **Does `https://yourapp.com/auth/callback` work as a PKCE `callback_url` for a native app?** Not documented; no universal-link example exists. | **unverified** | Spike it before committing to the flow. Fallback: a claimed HTTPS endpoint that redirects, or the headless flow. |
| **Do OpenRouter-supplied OAuth keys carry an expiry we could surface?** Nothing in the exchange response or the Key type suggests one. | **unverified** | Low priority; do not design around it. |
| **Is the iOS ~2KB value limit still enforced?** Docs retain a softened warning; changelog records "Remove byte limit warning." | **partially verified** | Moot for a 73-byte key. Handle native errors anyway. |
| **Management key string format** — is it `sk-or-v1-…` like a regular key, or distinct? | **unverified** | Never write detection logic that depends on the prefix. |
| **Any IP-allowlist / CIDR binding feature?** None found in the docs. | **unverified (absence of docs)** | Not a control we'd use anyway — mobile clients roam. |
| **Does OpenRouter have a native-app security policy or review process?** No mobile guidance exists in the docs at all. | **verified absence** | Ask. Especially re: the `X-OpenRouter-App-Visibility: hidden` header, which is a legitimate fit for an app not wanting public ranking. |
| **Current `react-native-nitro-modules` compatibility with our target RN/Expo SDK** | partially verified | MMKV 4.3.2 needs RN ≥ 0.76 and a dev build. Re-verify against the SDK the project actually pins. |

---

## Appendix A — Source URLs

**OpenRouter (all fetched 2026-09-28):**
- https://openrouter.ai/docs/api_reference/authentication
- https://openrouter.ai/docs/api_reference/limits
- https://openrouter.ai/docs/api_reference/errors-and-debugging
- https://openrouter.ai/docs/app-attribution
- https://openrouter.ai/docs/quickstart
- https://openrouter.ai/docs/faq
- https://openrouter.ai/docs/guides/overview/auth/management-api-keys
- https://openrouter.ai/docs/guides/overview/auth/oauth
- https://openrouter.ai/docs/guides/privacy/data-collection
- https://openrouter.ai/docs/guides/privacy/provider-logging
- https://openrouter.ai/docs/guides/features/workspaces/workspace-budgets
- https://openrouter.ai/docs/guides/features/guardrails/secret-formats
- https://openrouter.ai/docs/api/api-reference/api-keys/create-a-new-api-key
- https://openrouter.ai/docs/api/api-reference/api-keys/list-api-keys
- https://openrouter.ai/docs/api/api-reference/oauth/exchange-authorization-code-for-api-key
- https://openrouter.ai/docs/api/api-reference/oauth/create-authorization-code
- https://openrouter.ai/docs/llms.txt · https://openrouter.ai/docs/llms-full.txt
- https://openrouter.ai/openapi/openapi.yaml

**Expo / React Native:**
- https://github.com/expo/expo/blob/main/packages/expo-secure-store/src/SecureStore.ts
- https://github.com/expo/expo/blob/main/docs/pages/versions/unversioned/sdk/securestore.mdx
- https://github.com/expo/expo/blob/main/packages/expo-secure-store/CHANGELOG.md
- https://github.com/expo/expo/blob/main/docs/pages/versions/unversioned/sdk/screen-capture.mdx
- https://github.com/expo/expo/blob/main/docs/pages/versions/unversioned/sdk/clipboard.mdx
- https://github.com/mrousavy/react-native-mmkv/blob/main/README.md
- https://github.com/mrousavy/react-native-mmkv/blob/main/docs/V4_UPGRADE_GUIDE.md
- https://github.com/react-native-device-info/react-native-device-info/blob/master/README.md
- npm registry: `expo-secure-store` (57.0.4), `react-native-mmkv` (4.3.2)

## Appendix B — Corrections to the research brief

| Brief asserted | Reality (verified) |
| --- | --- |
| "an entry created with `requireAuthentication` needs `authenticationType` on read" | **`authenticationType` no longer exists** in `SecureStoreOptions`. The real cross-platform gotcha: on **Android** auth is required for *all* operations (nothing to pass on read); on **iOS** the prompt appears only on read/update, not create. Also `requireAuthentication` is incompatible with `keychainService`. |
| "the value size limit on iOS (roughly 2KB)" | Docs now say "**Historically**, some iOS releases refused values above roughly 2048 bytes. Expo does not enforce a limit." Changelog: "[iOS] Remove byte limit warning." Moot anyway — a key is 73 bytes. |
| "Android Keystore + **EncryptedSharedPreferences**" | Current wording: "`SharedPreferences`, encrypted with Android's Keystore system." |
| "react-native-mmkv **v3** with Nitro modules" | **v4.3.2** is latest. Nitro since v3, continues in v4; requires `react-native-nitro-modules`, RN ≥ 0.76, and **`expo prebuild`** (no Expo Go, no config plugin). |
| "is it encrypted with a keychain-held key?" | **No.** `encryptionKey` is a plain JS string you pass in, and **encryption is off by default** (plaintext on disk, sandbox-only). The keychain-held pattern is manual composition, not built in. |
| `X-Title` attribution header | Use **`X-OpenRouter-Title`**. `X-Title` is supported only "for backwards compatibility" (60 uses vs 3 across the docs). |
| "provisioning-key flow" as documented guidance | The "**provisioning key**" and "**Connect**" concepts appear in the docs but have **no public documentation page**. The documented, public partner primitive is the `external` object on `POST /api/v1/keys`. |
