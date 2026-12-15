# App Privacy (Privacy Nutrition Label) — exact App Store Connect answers

**App:** OpenRouter Mobile · **Bundle id:** `github.schiz0x00.openrouter` · **Date prepared:** 28 September 2026 (network and Android-manifest evidence re-verified 13 December 2026)

This file is the literal set of answers to enter in **App Store Connect → App Privacy**.
It is a legal declaration. Every answer below is traceable to a specific fact in the
codebase; the "Why" column is the evidence, not a justification to argue from.

> **CHANGED 2026-09-28 — these answers now say "Yes, one data type".**
> An earlier draft of this file answered **"Data Not Collected"**. That answer is
> defensible on Apple's wording and indefensible next to `play-data-safety.md`, which
> answers **"Collected: Yes, Shared: Yes"** for the same app, the same build and the
> same key. Two store declarations from one codebase that contradict each other are a
> worse position than either one alone: a reviewer who reads both, or who is shown
> one after having signed the other, concludes the developer is not tracking its own
> app. The conservative answer is adopted here, and the wording in the Privacy Policy
> and the review notes has been brought into line with it.
>
> **If the publisher disagrees and wants the "Data Not Collected" reading**, it must be
> changed in *all four* files at once — this one, `privacy-policy.md` §2,
> `play-data-safety.md`, `app-store-review-notes.md` §5 and §8 — and the reasoning
> recorded in the review notes. A partial revert re-creates the contradiction.

---

## Summary table

| App Store Connect question | Answer |
| --- | --- |
| Does this app collect data? | **Yes** |
| Data type | **Identifiers → User ID** |
| Purposes | **App Functionality** |
| Linked to the user's identity | **Yes** |
| Used to track the user | **No** |
| Does the app use tracking domains? | **No** |
| Is the app part of a Kids category? | No |
| Does the app use sign-in with Apple? | No — it does not do social login at all |
| Does the app have an account-creation / sign-up flow? | **No** |
| Does the app request an App Tracking Transparency prompt? | **No** — and it must not, because it does not track |

Nothing else is ticked. No Contact Info, no Health & Fitness, no Financial Info, no
Browsing History, no User Content, no Identifiers of the advertising kind. The app reads
the account's balance, spend and analytics *from* OpenRouter and renders them; reading a
third party's data at the user's instruction, and returning nothing to the developer, is
not itself a declaration.

---

## The judgement call, stated openly

Apple defines *collect* as:

> "Collect" refers to transmitting data off the device in a way that allows you and/or
> your third-party partners to access it for a period longer than what is necessary to
> service the transmitted request in real time.
> — developer.apple.com/app-store/app-privacy-details/

The App **does** transmit data off the device: the OpenRouter API key, in an
`Authorization` header, to `https://openrouter.ai/api/v1`. The strongest argument for
answering "No" is:

1. **The recipient is the user's own existing OpenRouter account, not the developer and
   not a third-party partner the developer integrated.** The App has no sign-up. It
   cannot create an account. The user holds an account with OpenRouter and uses a
   credential OpenRouter issued to them. The App is the client in that exchange; the
   Developer is not a party to it and has no visibility into it.
2. **The Developer cannot access the transmitted data.** There is no backend of the
   Developer's own, no relay, and no log of request bodies or headers.
   The authenticated account requests go through `attempt()` in
   `src/lib/api/client.ts`, with one deliberate exception: the connect/verify
   probe (`probeKey` in `src/state/credential.ts`) sends its own bare
   authenticated `GET https://openrouter.ai/api/v1/key` fetch, bypassing
   `attempt()` because a candidate key must be probed before it reaches the
   vault — carrying the same `Authorization: Bearer` credential and the same
   attribution/visibility headers. Those are the only two authenticated
   account network paths in the app, and both contact only `openrouter.ai`.
   Lab-logo images load through `expo-image` from `openrouter.ai` only — hosted icons
   directly, favicons through OpenRouter's `image-proxy` (which retrieves them from
   Google's `t0.gstatic.com` faviconV2 using only the lab's public homepage URL), and
   public https lab/provider icon URLs from OpenRouter's provider list through the same
   proxy (only public https URLs are proxied — literal-IP (including non-canonical spellings a WHATWG fetcher would normalise to one), localhost and metadata-host
   targets are rejected by the app before fetching (syntactic checks only, no DNS
   resolution); whether the proxy refuses targets resolving to private addresses is
   OpenRouter server behaviour not verified by the app) — with no `Authorization` header, so no key or
   account data rides a logo request.
3. **Apple's own data-type list has no "credential" or "API key" category.** The closest
   is "User ID", and the OpenRouter user id is exactly that — `GET /api/v1/key` returns
   `creator_user_id`, and the app stores it (see below).

The argument against is narrower and, on balance, decisive: **the app persists an account
identifier on the device, and transmits the API key that resolves to that account to a
service the developer did not choose.** `src/lib/storage/vault.ts` writes
`creator_user_id` into AsyncStorage alongside the key label and tier — stored only
on-device, never sent anywhere; what leaves the device is the key, which OpenRouter
resolves to the account server-side. Whatever the correct reading of the
real-time-servicing clause, an app that stores an account identifier and sends the
credential for that account to a third-party host should say so.

The answers above are the conservative ones. **Over-declaring is not a policy violation;
under-declaring is.** The cost of being wrong in this direction is a rejection. The cost
of being wrong in the other direction is a slightly over-inclusive label on an app that
collects nothing for anyone but the user.

### What the declaration does and does not say

- It says the app transmits the account's API key to OpenRouter for app functionality
  (the User ID declaration rests on that transmission; the account identifier itself
  is received from OpenRouter, stored only on-device, and never sent anywhere).
- It does **not** say the developer receives, stores, sells or shares anything. It does not.
- It does **not** say the app tracks. Tracking remains **No**, and because of that the app
  still must not present an App Tracking Transparency prompt — presenting one without
  tracking is itself a violation.
- It says nothing about the balance, spend, activity or generation data the App displays.
  That is read from OpenRouter on the user's instruction and never transmitted onward.
- It does **not** require an "account deletion" flow: the app creates no account, and
  Guideline 5.1.1(v)'s account-deletion clause is about accounts the app itself owns. The
  credential clause *is* engaged, and `clearAllLocalData` is the in-app mechanism — see
  `app-store-review-notes.md` §7.5.

---

## Evidence for every claim above

### The developer holds nothing

| Claim | Evidence in the repository |
| --- | --- |
| No backend of any kind | The device contacts one host: `openrouter.ai` — account requests to `https://openrouter.ai/api/v1` (`attempt()` in `src/lib/api/client.ts`, plus the connect/verify `probeKey` fetch in `src/state/credential.ts` — see point 2 above), the provider-icon list and logo image-proxy under `https://openrouter.ai/api/frontend/v1`, and hosted logos under `https://openrouter.ai/images/icons/` (`src/lib/catalog/vendorLogos.ts`). The image-proxy is OpenRouter's own route; it retrieves favicons upstream from Google's `t0.gstatic.com/faviconV2` using only the lab's public homepage URL, and it likewise proxies public https lab/provider icon URLs from OpenRouter's provider list through the same proxy — only public https URLs are proxied, and literal-IP (including non-canonical spellings a WHATWG fetcher would normalise to one), localhost and metadata-host targets are rejected by the app before fetching (syntactic checks only, no DNS resolution); whether the proxy refuses targets resolving to private addresses is OpenRouter server behaviour not verified by the app. Logo requests carry no API key or account data. |
| No analytics SDK | `package.json` dependencies contain no analytics or crash package. No `@react-native-firebase`, no `sentry`, no `segment`, no `posthog`, no `mixpanel`, no `amplitude`, no `expo-analytics`. |
| No crash reporter | No crash SDK in dependencies; no unhandled-error reporting call in `src/`. Errors are surfaced in the UI as typed `ApiError` values (`src/lib/api/errors.ts`). |
| No advertising | No ad SDK in dependencies; no ad surfaces in the UI. |
| No tracking / no IDFA | No `expo-ads`, no `AdSupport`, no `ASIdentifierManager`, no `idfa` in `src/` or in any dependency's native source. `NSPrivacyTracking` is `false` in `assets/PrivacyInfo.xcprivacy` and `NSPrivacyTrackingDomains` is empty. |
| No ATT prompt | `AppTrackingTransparency` is never requested; there is no `requestTrackingAuthorization` call site. Correct, because presenting the prompt without tracking is a guideline violation. |
| No runtime permissions requested | The app prompts for no runtime permission, on either platform. On iOS: `ITSAppUsesNonExemptEncryption: false` is not a permission, and it is the **only** privacy-adjacent Info.plist key the build produces — `expo-secure-store`'s `NSFaceIDUsageDescription` is explicitly disabled (`"faceIDPermission": false`), because the app never requests a Face ID prompt. On Android, the **release merged manifest** (`android/app/build/intermediates/merged_manifest/release/processReleaseMainManifest/AndroidManifest.xml`, re-verified 2026-12-13) declares `INTERNET`, `VIBRATE`, `ACCESS_NETWORK_STATE`, `ACCESS_WIFI_STATE`, `DETECT_SCREEN_CAPTURE` (minSdk 34), `USE_BIOMETRIC`, `USE_FINGERPRINT`, and the app's own signature-level `DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION` — all normal, install-time permissions that never prompt. `USE_BIOMETRIC`/`USE_FINGERPRINT` are declared by merged libraries; the app itself never invokes a biometric prompt. `app.json` blocks `SYSTEM_ALERT_WINDOW`, `READ_EXTERNAL_STORAGE`, `READ_MEDIA_IMAGES` and `WRITE_EXTERNAL_STORAGE`, and none of them is in the release merged manifest. No location, contacts, photos, files, camera or microphone permission is declared. |
| Nothing is logged | `grep -rn "console\." src/` returns zero matches outside tests; the ESLint config sets `no-console` to error in app code (warn/error calls allowed; the rule is off only in scripts and tests). |

### What is stored, and where

| Value | Storage | Source |
| --- | --- | --- |
| OpenRouter API key | iOS Keychain / Android Keystore, `keychainAccessible: WHEN_UNLOCKED_THIS_DEVICE_ONLY` | `src/lib/storage/vault.ts:741-748` |
| Redacted key label + tier + user id | `AsyncStorage`, key `or.credentialProfile.v1` | `src/lib/storage/vault.ts:52` |
| Theme preference | `AsyncStorage`, key `or.theme.v1` | `src/theme/ThemeProvider.tsx:26` |
| Marketplace-visibility preference | `AsyncStorage`, key `or.appVisibility.v1` (literal `'hidden'` when on) | `src/lib/storage/preferences.ts` |

The credential profile is the row that makes the "Identifiers → User ID" answer the
honest one: `creator_user_id` comes back on `GET /api/v1/key` and is written to
`or.credentialProfile.v1`, where it stays — it is never sent anywhere. What is sent
on every authenticated request is the API key itself (`Authorization: Bearer …`,
via `attempt()` in `src/lib/api/client.ts` line 426, and via the connect/verify
`probeKey` fetch in `src/state/credential.ts` for that one pre-vault check), from
which OpenRouter derives the account server-side.

The theme and marketplace-visibility preferences are not account data and are not
declared — the visibility preference's only transmission is the literal `hidden` header
value when on (see "What is transmitted" below). Account figures (balance, activity,
analytics, generation detail) are held in the in-memory TanStack Query cache only. The
one persisted slice is credential-free public data — the `models` catalog and
`providers` (incl. provider icons) queries, allow-listed in
`src/lib/storage/queryCache.ts`; nothing account-derived is ever written to disk.
Settings → Disconnect leaves the theme preference and the public catalog/logo caches
in place, and resets the marketplace-visibility preference to off (so a `hidden` choice
made under one account is not inherited by the next account connected on this device);
Settings → Privacy → Delete all local data sweeps every `or.*` key — theme and
`or.appVisibility.v1` included — together with the public catalog files and the lab-logo
image cache.

### What is transmitted

Two fixed attribution headers, none of which contains information about the user, plus
the user's own API key on authenticated account requests. `ATTRIBUTION_HEADERS` in
`src/lib/api/client.ts` lines 33-36:

```
HTTP-Referer:       https://openrouter.ai/settings/keys
X-OpenRouter-Title: OpenRouter Mobile
```

These are OpenRouter's public app-ranking attribution fields. They are set to constants at
build time; there is no per-user value, and they are not read from device state. One
further header is conditional, not constant: `X-OpenRouter-App-Visibility: hidden` is
sent only when the user turns on the marketplace-visibility toggle in Settings
(`appHiddenFromMarketplace` in `attempt()` in `src/lib/api/client.ts` line 371). Sent on every
client API request — account, public catalog, provider lists and the connect check.
Logo image loads themselves send neither header.

Logo requests are separate and carry none of the above: no `Authorization` header and no
attribution headers, only `User-Agent: OpenRouterMobile/1.0`. A favicon lookup sends the
lab's public homepage URL — nothing about the user — as the `url` parameter to
`openrouter.ai`'s image-proxy, which fetches the image from Google's `t0.gstatic.com`
faviconV2 service. A provider-list icon lookup likewise sends only that icon's public
https URL — nothing about the user — as the `url` parameter to the same image-proxy:
public https lab/provider icon URLs from OpenRouter's provider list are fetched through
that proxy, and only public https URLs are proxied (literal-IP (including non-canonical spellings a WHATWG fetcher would normalise to one), localhost and
metadata-host targets are rejected by the app before fetching (syntactic checks
only, no DNS resolution); whether the proxy refuses targets resolving to
private addresses is OpenRouter server behaviour not verified by the app). Neither lookup is a
tracking domain: no identifier is sent to either, and neither is used to profile the
user across apps or sites.

### Where OpenRouter's own data goes

OpenRouter. Their privacy policy: <https://openrouter.ai/privacy>. The App is not a
"third party" the Developer integrated — the user chose OpenRouter and already has an
account there. That is the basis for declaring *nothing else*: the developer is not a
recipient of anything, and the single declared type goes to OpenRouter for the user's
own account.

---

## Required Reason API declaration (`assets/PrivacyInfo.xcprivacy`)

This is a separate declaration from the App Privacy label, but App Review checks both
against the same binary. The manifest declares:

| Category | Reason | Why |
| --- | --- | --- |
| `NSPrivacyAccessedAPICategoryFileTimestamp` | `C617.1` | AsyncStorage and expo-file-system read metadata of files inside the app container. |
| `NSPrivacyAccessedAPICategorySystemBootTime` | `35F9.1` | Request timeouts, retry backoff and in-app chart animation measure elapsed time between in-app events. |
| `NSPrivacyAccessedAPICategoryDiskSpace` | `E174.1` | expo-file-system is autolinked and its disk-space calls compile into the app binary. |
| `NSPrivacyAccessedAPICategoryUserDefaults` | `CA92.1` | expo-constants (`EXConstantsInstallationIdProvider.m`), expo-system-ui, and react-native's own settings modules (`RCTSettingsManager.mm`, `RCTBundleURLProvider.mm`, `RCTDevSettings.mm`, `RCTI18nUtil.m`) read the app's own `NSUserDefaults` domain. **AsyncStorage is not one of the call sites** — it writes JSON files under the app container, which is what the FileTimestamp/C617.1 row above covers. An earlier draft of this table credited AsyncStorage here, which contradicted the manifest's own header. |

`NSPrivacyAccessedAPICategoryActiveKeyboards` is **not** declared: there is no call site
of `UITextInputMode.activeInputModes` anywhere in the app or its dependencies.

`NSPrivacyCollectedDataTypes` declares **two** data types in the shipped
`assets/PrivacyInfo.xcprivacy`, and `NSPrivacyTracking` is `false`:

| `NSPrivacyCollectedDataType` | Linked | Tracking | Purpose |
| --- | --- | --- | --- |
| `NSPrivacyCollectedDataTypeCredentials` (the OpenRouter API key the user pastes in) | Yes | No | App Functionality |
| `NSPrivacyCollectedDataTypeUserID` (the OpenRouter account user id) | Yes | No | App Functionality |

**One thing a reviewer will notice, and which direction it runs matters.** The shipped
privacy manifest declares **two** collected data types (Credentials and User ID) while
this App Privacy label declares **one** (Identifiers → User ID) — so, on this point, the
manifest is the *more* inclusive of the two statements, not the less. An earlier draft
of this section claimed the manifest's list was empty and instructed the publisher not
to "fix" the manifest to match the label; that was backwards against the shipped plist
and has been removed. These are different instruments — the manifest describes what the
binary collects for Apple's required-reason and tracking analysis, and OpenRouter is the
account holder; the App Store Connect label describes what *the developer* collects —
but App Review cross-checks the two against the same binary, so the mismatch must be
described as it is, not smoothed over.

**Decision recorded (2026-12-14): the shipped manifest is the source of truth and its
two declarations stay.** The publisher must close the remaining gap deliberately at the
next App Store Connect filing — either declare Credentials in the label as well (keeping
the manifest as shipped), or, if App Store Connect offers no Credentials category to
declare, narrow the manifest to User ID only in the same change set as this file,
`privacy-policy.md`, `play-data-safety.md` and `app-store-review-notes.md`. Until that
election is made in App Store Connect, do not strip a type from the manifest on its own:
an undocumented, one-sided edit is exactly how the manifest and the label came to
disagree in the first place. The current direction (manifest declares more than the
label) over-declares rather than under-declares, which is the safe side to be wrong on.

---

## If the answer changes

If a future version adds any telemetry — a crash reporter, an analytics SDK, a server of
the Developer's own — this file must be rewritten before that build is submitted, and
the App Privacy answers must change with it. A privacy manifest that under-declares is
a rejection; a nutrition label that under-declares is a compliance violation. Neither is
worth the convenience of not measuring anything.
