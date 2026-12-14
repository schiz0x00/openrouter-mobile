# Google Play — Store listing copy

Status: ready to transcribe into Play Console → **Grow users → Store presence → Main store listing**.

Character limits confirmed against Google's store-listing documentation on 2026-09-28:
**App name 30**, **Short description 80**, **Full description 4000**. Google notes the limits
*"apply to both full-width and half-width characters"*, so the counts below are verified
character-for-character (the full description is plain ASCII except the seven em dashes in
its WHAT YOU GET rows, each counted once).

---

## Blocker to resolve first: the app name

**Play has a Deceptive Behavior / Impersonation policy, and this listing walks straight into it.**
Google: *"Don't impersonate other apps, brands, or government entities"* and *"you cannot use
'Official' in a title without the necessary rights."*

Three facts put the name at risk:

1. **`app.json` now sets `"name": "OpenRouter Mobile"`** (was the bare brand `"OpenRouter"`, the
   exact name of a separate, unaffiliated company). The qualifier is a real mitigation, not a
   cosmetic one: it is the name every legal document in `app-store/` already refers to, so the
   store listing, the privacy policy and the terms all identify the same product. It does **not**
   make the app authorised — only an explicit right to the name does that.
2. **The package id is `ai.openrouter.mobile`** — reverse-DNS under a domain the publisher does not
   own. Play ties app identity to that namespace, and a reviewer comparing it to the real brand
   will notice. Changing it means a new package id, so it can only be done before the first
   publication.
3. **The app sends `HTTP-Referer: https://openrouter.ai/settings/keys`** as an attribution header
   (`src/lib/api/client.ts`). That is OpenRouter's own public ranking surface, populated by clients
   OpenRouter has not authorised.

None of that is automatically a violation — third-party clients for real services are legitimate
and common — but it only passes review if the listing is *obviously* an unofficial fan/client tool.
That is why the copy below leads with "Unofficial" in the first four words of both descriptions and
disclaims affiliation there. The recommended title itself carries no such disclaimer — neither
does the "OpenRouter Companion" fallback — so do not rely on the title alone. **Do not remove
those disclaimers to make the listing more appealing.** If review rejects the name, fall back to
the "OpenRouter Companion" variant given below.

The real fix is an explicit right to the name. If the publisher is not affiliated with OpenRouter,
the safest listing name does not contain the brand at all.

---

## App category and type

| Field | Value |
|---|---|
| Application type | **Application** (not a game) |
| App category | **Business** |
| Alternative | **Productivity** |

Google's full app-category list has **no "Developer Tools"** category, so do not go looking for one.
The categories are: Art and Design, Auto and Vehicles, Beauty, Books and Reference, Business,
Comics, Communications, Dating, Education, Entertainment, Events, Finance, Food & Drink, Health &
Fitness, House & Home, Libraries & Demo, Lifestyle, Maps & Navigation, Medical, Music & Audio,
News & Magazines, Parenting, Personalization, Photography, Productivity, Shopping, Social, Sports,
Tools, Travel & Local, Video Players and Editors, Weather.

**Business** is the best fit: Google's own examples for it are *"Document editor/reader, package
tracking, remote desktop, email management, job search"* — professional and operational tooling,
which is what a spend-analytics and key-management client is. **Tools** is *not* a good fit; Google
describes it as *"Tools for Android devices"*, i.e. device utilities.

**Tags** (up to five, from Play Console → Store settings → Manage tags): `Analytics`, `Developer
tools` (if offered), `API`, `AI`, `Finance`. Pick only tags a stranger could justify from the
listing; Google explicitly warns against stretching a tag to capture unrelated searches.

---

## App name

**Recommended (27 / 30 characters):**

```
OpenRouter: AI Spend & Keys
```

**Fallback if the name is challenged, or if the publisher has no affiliation (20 / 30):**

```
OpenRouter Companion
```

Note the ampersand in the recommended title is legal in Play titles. Do not use "Official",
"Unofficial by OpenRouter", or any OpenRouter logo in the icon or feature graphic.

---

## Short description

**74 / 80 characters:**

```
Unofficial client for your OpenRouter balance, spend, models and API keys.
```

Alternates, all within 80:

| Copy | Length |
|---|---|
| `Track OpenRouter spend, credits and API keys. Unofficial, open-source client.` | 77 |
| `Your OpenRouter credits, spend and keys, on your phone. Not by OpenRouter.` | 74 |
| `OpenRouter usage and key dashboard. Bring your own key. Not by OpenRouter.` | 74 |

---

## Full description

Copy this verbatim (verified: 3,689 characters joined with newlines, within
the 4,000 character limit — 311 spare; re-count after any edit — Google counts
full- and half-width characters alike, and this copy is plain ASCII except the
seven em dashes in the WHAT YOU GET rows, which count once each, so the count
is exact):

```
An unofficial, open-source Android client for OpenRouter. Not affiliated with, endorsed by, or supported by OpenRouter. Your account, your keys, your data.

Bring your own OpenRouter API key and see your balance, spend and per-model analytics on your phone. The app talks directly to OpenRouter's public API - no server, no account, no analytics of its own. Nothing about you ever reaches the developer.

CONNECT A KEY
Paste the API key you created at openrouter.ai/settings/keys. It is stored in the Android Keystore, encrypted, readable only while unlocked and excluded from backup. It is read at request time and never written to logs or a database.

Revoke it any time at openrouter.ai. Settings > Delete all local data erases only the app's copy; deleting the app does not revoke a key.

TWO CREDENTIAL CLASSES, NOT ONE
OpenRouter has two kinds of key, and a regular key cannot do everything:

  Regular key (sk-or-v1-...)
  - Runs completions
  - Sees its own usage and limits
  - Cannot read your account balance, activity, or other keys

  Management key
  - Reads credits, activity, and full analytics
  - Can create, edit, and delete every key on the account
  - Cannot run completions

The app detects which kind you supplied and unlocks only the screens it supports, so no empty dashboard leaves you guessing.

WHAT YOU GET
  Balance and credits — Credit balance and spend, refreshed when you open or pull; for management keys
  Analytics — Credits, spend, token counts and latency, broken down by model, by provider and by key
  Per-model breakdown — Which models you actually use, and what they cost
  30-day activity rollup — Spend, requests and tokens per completed UTC day, grouped by model and provider
  Request lookup — One request in full: cost, tokens, timings and the provider fallback chain, given its generation id
  Key inventory — The keys on your account, their limits and their spend
  Model catalog — The full model list with pricing, per-provider endpoints and context windows, browsable with no key

WHAT THIS APP CANNOT DO
  OpenRouter offers no endpoint listing requests, so there is no request log and none is faked. The activity view is a daily aggregate; one request is readable only given its generation id.

DESIGNED TO BE HONEST
A regular key cannot see your balance. Rather than showing zeros the app says which key class you connected and why the rest is empty. Any number the API does not report is a dash, never a zero, and a capped analytics query says so instead of understating spend. Settings is plain about its limits: it raises the bar against casual extraction, but anyone with your unlocked device can still read the Keystore. Set a spend cap and expiry with a Management key in the app, or at openrouter.ai for a regular key.

PRIVACY
  - Your API key is stored only on your device, in the Android Keystore.
  - It is sent only to openrouter.ai, over HTTPS, to run the request you asked for, plus two fixed attribution headers that contain nothing about you (and, only if you enable it in Settings, a marketplace-visibility header).
  - The developer collects nothing. No analytics SDK, no crash reporting; lab logos load via openrouter.ai's image proxy (Google favicons and provider icons), with no key or account data sent.
  - The app asks for no runtime permissions at all. There is no permission prompt, and it never asks for your location, contacts, camera, microphone, or files.
  - Uninstalling removes the stored key. Revoking it at openrouter.ai is what actually kills it.

Requires an OpenRouter account and API key. OpenRouter is a separate service with its own terms, pricing and privacy policy, available at openrouter.ai.
```

---

## Other listing fields

| Field | Value |
|---|---|
| **Email** | Your real, monitored developer contact address. Google publishes it on the listing. |
| **Website** | The repo or project site, if you have one. |
| **Phone** | Only if you are willing to publish it. Optional. |
| **Privacy policy URL** | **Mandatory.** Must be a live, public HTTPS page, specific to this app, and must name OpenRouter as the recipient of the transmitted API key. The app's Settings → LEGAL section already discloses the policy in-app (hosted rows once `LEGAL_DOMAIN` is set, otherwise the in-app summary); the hosted URL itself still has to be published and entered here. See `play-data-safety.md` §3. |
| **App category** | Business |
| **Tags** | Analytics, API, AI, Finance, Developer tools (if offered) |
| **Contact email in-app** | Optional, but recommended — Google's own guidance. |

### Store settings worth setting while you are in there
- **App or game:** Application
- **Contains ads:** No
- **In-app purchases:** No
- **App access:** All functionality is available without special access
- **Government app:** No · **News app:** No · **COVID app:** No

### Preview assets
- **Icon:** 512×512 PNG. Do not use the OpenRouter logo or a mark that reads as theirs.
- **Feature graphic:** 1024×500 PNG, no device frames required.
- **Phone screenshots:** at least 2, ideally 4. 1080×1920 or larger. Lead with Balance,
  Analytics, Models and Keys. Apply Play's 16:9 max-corner-radius mask. Show real (redacted) data —
  a screenshot with a real-looking balance and real model names is the difference between
  "understands the product" and "a wireframe".

---

## Accuracy notes — the claims that must stay true

Every sentence above was checked against the code. If any of these change, the listing must change
with them:

| Claim | Where it is true in the code |
|---|---|
| "talks directly to OpenRouter's public API — no server" | `API_BASE_URL` in `src/lib/api/client.ts` (line 40), a hard-coded `https://openrouter.ai/api/v1` |
| "two fixed attribution headers that contain nothing about you" | `ATTRIBUTION_HEADERS` in `src/lib/api/client.ts` (lines 62-65) — build-time constants, no device value. The conditional `X-OpenRouter-App-Visibility: hidden` header is sent only when the user enables it in Settings (in `attempt()` in `src/lib/api/client.ts`, gated on `appHiddenFromMarketplace`). Sent on API requests — account, public catalog and the connect check; logo loads send neither header |
| "The developer collects nothing" | Zero `console.*` in `src/`; no analytics or crash SDK in `package.json`; only 23 Expo first-party modules autolink |
| "asks for no runtime permissions at all" | `app.json` blocks `SYSTEM_ALERT_WINDOW`, `READ_EXTERNAL_STORAGE`, `READ_MEDIA_IMAGES` and `WRITE_EXTERNAL_STORAGE`. The release merged manifest (`android/app/build/intermediates/merged_manifest/release/processReleaseMainManifest/AndroidManifest.xml`, re-verified 2026-12-13) declares `INTERNET`, `VIBRATE`, `ACCESS_NETWORK_STATE`, `ACCESS_WIFI_STATE`, `DETECT_SCREEN_CAPTURE` (minSdk 34), `USE_BIOMETRIC`, `USE_FINGERPRINT` and the app's own signature-level `DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION`. **Confirm on the real artifact** with `aapt2 dump permissions app-release.apk` against that list. |
| "no runtime permissions" | Every permission in the release merged manifest is a normal, install-time permission, granted at install and never prompted for; the app never invokes a biometric prompt despite the library-declared `USE_BIOMETRIC`/`USE_FINGERPRINT` |
| "stored in the Android Keystore… excluded from backup" | `src/lib/storage/vault.ts`; `secure_store_backup_rules.xml` excludes the `SecureStore` prefs domain |
| "read at request time and never written to logs or a database" | `loadCredential()` at call time; `memorySecret` is module-local and cleared on disconnect |
| "Settings > Delete all local data erases the app's copy" | `src/app/(tabs)/settings.tsx`, **PRIVACY** section → `clearAllLocalData()` in `src/lib/storage/clearAll.ts` |
| "The app detects which kind you supplied" | `src/lib/api/capabilities.ts`, driven by `GET /api/v1/key` |
| "browsable with no key" | The model catalogue is fetched with `auth: false` |
| "no request log and none is faked" | `src/app/activity.tsx` states this in the UI; Settings → ABOUT repeats it. **A previous draft of this listing advertised an "Activity log — individual requests, with cost and status per call". OpenRouter has no list endpoint for generations, so that feature does not exist. It was removed. Do not reintroduce it.** |
| "any number the API does not report is a dash, never a zero" | `src/lib/format/numbers.ts` returns `'—'` for every null/undefined; `summarizeBalance` and `summarizeKeyUsage` carry `null` rather than coercing |
| "a capped analytics query says so on screen" | `metadata.truncated` is surfaced in `src/app/(tabs)/usage.tsx` and `src/app/(tabs)/index.tsx` |
| "Not affiliated with, endorsed by, or supported by OpenRouter" | Not true by default — this is the publisher's assertion. Do not print it unless it is. |

The "no request log" row is the one to keep watching. It is the single claim in this listing that
was once false, and it was false in the direction a reviewer can check in ten seconds: install the
app, look for the advertised log, and there is none.

---

## Sources

Retrieved 2026-09-28 by direct HTTP.

- Store listing fields and the 30 / 80 / 4000 character limits, plus the keyword-stuffing warning —
  <https://support.google.com/googleplay/android-developer/answer/9859152>
- App categories and tags —
  <https://support.google.com/googleplay/android-developer/answer/9859673>
- App content declarations (ads, access, privacy policy, news, COVID) —
  <https://support.google.com/googleplay/android-developer/answer/9859455>
- Deceptive Behavior policy: misleading claims, impersonation, "Official" in a title —
  <https://support.google.com/googleplay/android-developer/answer/9888077>
- Misrepresentation policy — <https://support.google.com/googleplay/android-developer/answer/9888689>
