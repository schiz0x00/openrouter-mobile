# App Store Review notes — OpenRouter Mobile

Paste the "Notes for Review" sections below into **App Store Connect → App Information →
App Review Information**, and paste the "App Review details" into the corresponding
fields. Supporting documents in this directory:

- `privacy-policy.md` — must be published at an HTTPS URL the developer owns
- `terms-of-service.md` — same
- `privacy-nutrition-label.md` — the literal App Privacy answers
- `../assets/PrivacyInfo.xcprivacy` — the privacy manifest
- `../eas.json` — build and submit profiles

---

## 1. What this app is

OpenRouter Mobile is a native iOS/Android client for the OpenRouter API. It lets a user
view their **own** OpenRouter account on their phone: account balance, spend analytics by
model and by key, a 30-day activity rollup, per-key usage, the model catalog with
per-provider endpoints and pricing, and management of the account's API keys.

It is an **unofficial** third-party client. It is not affiliated with, endorsed by, or
operated by OpenRouter.

**The app has no server backend of its own.** There is no developer-operated API, no
proxy, no database, and no telemetry. From the device the app contacts one host,
`openrouter.ai`: account requests to `https://openrouter.ai/api/v1` — the user's own
OpenRouter account, authenticated with the user's own API key — plus lab-logo images
(hosted icons directly, favicons through OpenRouter's `image-proxy`, which retrieves
them from Google's `t0.gstatic.com` faviconV2 using only the lab's public homepage URL,
and public https lab/provider icon URLs from OpenRouter's provider list through the
same proxy, retrieving from provider hosts).
Logo requests carry no API key or account data. The developer never receives any user data.

---

## 2. No demo account is required

**The app does not require a login, and no demo account is being supplied.**

Please note explicitly:

- The app has **no sign-up, no account, and no authentication of its own**. There is no
  username, password, or email field anywhere in the app.
- The app requires **no Apple ID, no social login, and no Sign in with Apple.** It does
  not integrate any third-party login service. Guideline 4.8 is not engaged.
- The app creates no accounts on the user's behalf, so Guideline 5.1.1(v)'s
  "supports account creation → must offer account deletion" clause is not engaged.

### 2.1 What the app does instead

The user supplies their own OpenRouter API key, which they must already have. The app
validates it against `GET /api/v1/key` **before** storing it, and refuses to store a key
that fails validation. The key is held in the iOS Keychain / Android Keystore, marked
*this device only*, and is never written to app storage, a log line, or a URL.

Because the app is fully browsable and useful **without** any credential, this is the
"let people use it without a login" case in 5.1.1(v): the public model catalog, every
model's per-provider endpoint list, pricing and uptime, and the provider/lab logo icons
rendered in Models are all readable with no key connected. Those are the three
unauthenticated surfaces the app actually renders. `GET /providers` is called by the
BYOK screen (a Management-gated screen, under `lib/api/openrouter.ts`'s
`fetchProviders`), so its data is only fetched and shown in that gated context; the
provider-icon list it also feeds is what renders unauthenticated in Models.
`GET /endpoints/zdr` exists as a typed-but-uncalled wrapper (`fetchZdrEndpoints`) and is
not part of what a reviewer can see.

### 2.2 How to test the app without spending the developer's money

Reviewers should create their own free OpenRouter account and their own throwaway keys:

- Regular key: <https://openrouter.ai/settings/keys>
- Management key: <https://openrouter.ai/settings/management-keys>

No paid plan is required to exercise the app's read paths. **The app never creates an
OpenRouter key that is then used for inference** — with a Management key connected it can
create keys, but it does not run completions, so connecting a key costs nothing. (OpenRouter
rejects a Management key on `/chat/completions` regardless.)

---

## 3. Which screens need which credential tier

OpenRouter issues two classes of credential and **they are not a subset relationship**.
The app detects which is connected and gates screens on the result; it does not assume a
full dataset.

| Screen | Route | Regular `sk-or-v1-…` key | Management key | No key |
| --- | --- | --- | --- | --- |
| Connect | `/connect` | — | — | **Yes** (this is the entry point) |
| Overview | `/` (tab 1) | Partial — balance and analytics are gated, this key's own spend and limits are shown | Full | **Yes** — public catalog only |
| Usage | `/usage` (tab 2) | **Gated in full** — the whole screen is one "needs a Management key" panel | Full | Connect prompt |
| Models | `/models` (tab 3) | **Yes** | **Yes** | **Yes** |
| Keys | `/keys` (tab 4) | **No** — whole tab is gated | Create / edit / delete | No |
| Settings | `/settings` (tab 5) | **Yes** | **Yes** | **Yes** |
| Request lookup + 30-day activity | `/activity` | Partial — lookup works, the rollup is gated | Full | No |
| One generation by id | `/generation/[id]` | **Yes** | **Yes** | No — shows a "connect an account" panel; the record is per-key data |
| Model detail | `/model/[id]` | **Yes** | **Yes** | **Yes** |
| Key detail | `/key/[hash]` | **No** | **Yes** | No |
| Bring-your-own-key | `/byok` | **No** | List / create / enable / disable / delete | No |
| Workspaces + spend caps | `/workspaces` | **No** | Read-only list; set or clear a spend cap. Workspaces are created and edited at openrouter.ai | No |
| Organization members | `/members` | **No** | Read-only | No |
| Guardrails | `/guardrails` | **No** | List / create / edit / delete; assign keys and members | No |

Endpoint-level detail, in case App Review needs it:

| Endpoint | Regular | Management |
| --- | --- | --- |
| `GET /models`, `GET /models/{id}/endpoints` | Works (unauthenticated) — **both rendered by the app** | Works (unauthenticated) |
| `GET /api/frontend/v1/all-providers` (provider icons) | Works (unauthenticated) — **rendered by the app** (lab/provider logos in Models and model detail, with no key) | Works (unauthenticated) |
| `GET /providers` | Works (unauthenticated) at the API level, but the app only calls it from the Management-gated BYOK screen | Same; rendered there |
| `GET /endpoints/zdr` | Works (unauthenticated) — **typed in the client, called by no screen** | Same |
| `GET /key` | Yes — own usage and limits | Yes |
| `GET /generation`, `GET /generation/content` | Yes | Yes |
| `GET /credits` | **403** — this is the single most important constraint | Yes |
| `GET /activity` | **403** | Yes |
| `POST /analytics/query` | **403** | Yes |
| `GET`/`POST`/`PATCH`/`DELETE /keys` | **403** | Yes |
| `GET`/`POST`/`PATCH`/`DELETE /byok[/{id}]` | **403** | Yes |
| `GET`/`POST`/`PATCH`/`DELETE /workspaces[/{id}]` | **403** | Yes |
| `GET`/`PUT`/`DELETE /workspaces/{ref}/budgets[/{interval}]` | **403** | Yes |
| `GET`/`POST` workspace members | **403** | Yes |
| `GET`/`POST`/`PATCH`/`DELETE /guardrails[/{id}]` | **403** | Yes |
| `GET`/`POST` guardrail assignments | **403** | Yes |
| `GET /organization/members` | **403** | Yes |

**A regular key cannot read the account balance.** The app is built around that, and every
screen that needs balance data says so plainly rather than rendering an error or an empty
state as if the account had no activity. Reviewers testing with a regular key will see
fewer populated screens; that is correct behaviour, not a defect.

**There is no request log, and the app says so on screen.** OpenRouter exposes no
endpoint that lists generations. `/activity` is a 30-completed-UTC-day rollup by
day × model × endpoint, and a single request is readable only by id. The Activity screen
states this in its first paragraph, and Settings → ABOUT repeats it. No screen, listing
or review note in this submission claims otherwise.

**Suggested reviewer walkthrough (5 minutes, no spend):**

1. Launch with no key. Lands on Connect. Tap past it — Models and model detail, and the
   public parts of Overview, all work with no credential at all.
2. Create a free OpenRouter account, create a regular key, paste it on Connect, tap
   Connect. The app probes `GET /key`, identifies the tier, and persists the key to the
   keychain.
3. Overview, Models and Settings populate. Overview's balance, activity and analytics
   sections, the whole Usage tab, and the whole Keys tab each show an explicit "needs a
   Management key" state.
4. Settings → Disconnect. Key removed from the keychain, cached account data cleared,
   app returns to Connect.
5. Repeat with a Management key to see the analytics and key-management surfaces.

**Account-administration walkthrough (Management key, no spend required).** Settings →
ORGANIZATION lists the four account-admin surfaces, each gated on its own capability so a
regular key sees a stated reason rather than a 403:

- **Workspaces and budgets** — read each workspace's default model, provider order and logging
  flags, and set or clear its daily / weekly / monthly spend cap.
- **Bring-your-own-key** — list, add, enable/disable and remove upstream provider credentials. The
  raw provider key is encrypted at rest by OpenRouter and never returned, so there is no
  reveal-once step and the app only ever displays a masked label.
- **Organization members** — read-only. Membership is changed in OpenRouter or via workspace
  member management, so this screen has no write control that could not work.
- **Guardrails** — create, edit and delete policy, and assign keys and members to it. A
  guardrail restricts which models, providers and data regions a set of keys may reach, and can
  enforce zero-data-retention. **OpenRouter enforces it; the app only writes the policy.** A
  guardrail with no assignments is inert, and the app says so on the card rather than implying
  it is active.

---

## 4. Account deletion / data removal

Guideline 5.1.1(v) applies to this app through the **credential** clause:

> "An app may not store credentials or tokens to social networks off of the device and
> may only use such credentials or tokens to directly connect to the social network from
> the app itself while the app is in use."

Two in-app mechanisms exist, and the first is the one to point a reviewer at.

**Settings → Privacy → Delete all local data** is the complete wipe. It removes the key
from the Keychain / Keystore, removes every `or.*` app-storage key, clears the in-memory
query and mutation caches holding every account-derived figure, resets the theme and
marketplace-visibility preferences, clears the on-disk public model catalog and logo
caches, and then reports exactly what it removed and what it could not. A partial
failure is reported as a failure, with the specific surface named — the app does not
report a clean sweep it did not achieve. The section also states, above the confirmation
and below it, that it cannot delete the OpenRouter account or the key itself, and links
to `https://openrouter.ai/settings/keys` to do that.

**Settings → Disconnect** is the narrower control. It removes the key from the Keychain /
Keystore, removes the stored key profile, and clears the in-memory query cache. It is a
dedicated section on the Settings screen that is shown whenever a key is connected (with
no key connected there is nothing to disconnect, so the section does not render), sits
above the PRIVACY section, and is labelled with an explicit warning that it removes the
key **from this device** and does not revoke it at OpenRouter. **Delete all local data**
below it is always available, connected or not, and does the wider wipe.

What survives a Disconnect is the light/dark/system theme preference and the
credential-free public caches — the on-disk public model catalog and the cached
lab/provider logo images. Disconnect also resets the marketplace-visibility
preference (`or.appVisibility.v1`) to off, so a hidden choice under one account is
not inherited by the next. None of what survives is account data: the theme
preference is not linked to the user and is changeable in Settings, and the
catalog/logo caches hold only public, unauthenticated content. The full wipe
removes all of them: it resets the theme **and** visibility preferences, removes
every `or.*` key, and clears the catalog and logo caches. On iOS the
reinstall-survival point sits in neither removal control: it is stated in the
Security section — the 'Uninstalling is not a revoke' fact says deleting the app
doesn't reliably remove the key, and 'The full security picture' disclosure adds
that the Keychain survives reinstalling under the same bundle id, so "delete the
app" is not a revoke. Disconnect and Delete all local data each state only that
they remove the copy on this device and do not revoke the key at OpenRouter.

---

## 5. Privacy

- **No data is collected by the developer.** No backend, no analytics SDK, no crash
  reporter, no advertising SDK, no attribution SDK, and the IDFA is never read. The app
  does not track and does not present an App Tracking Transparency prompt.
- The only host contacted from the device is `openrouter.ai`: `https://openrouter.ai/api/v1`
  with the user's own key for account requests, and logo images (hosted icons, plus
  favicons via its `image-proxy` from `t0.gstatic.com`, and public https lab/provider
  icon URLs from OpenRouter's provider list through the same proxy, retrieving from
  provider hosts) with no key or account data.
- Two fixed attribution headers are sent on client requests (`HTTP-Referer`,
  `X-OpenRouter-Title` — `ATTRIBUTION_HEADERS` in `src/lib/api/client.ts` lines
  63-66). They are build-time constants containing no user information; they exist
  because OpenRouter attributes public app rankings. One further header is
  conditional: `X-OpenRouter-App-Visibility: hidden` is sent only when the user
  turns on the marketplace-visibility toggle in Settings. Sent on every client
  API request — account, public catalog, provider lists and the connect check.
  Logo image loads themselves send neither header.
- The app logs nothing: there is no log statement anywhere in it, and ESLint's `no-console`
  rule is an error in app code (`warn`/`error` calls allowed; the rule is off only in
  scripts and tests).
- `ITSAppUsesNonExemptEncryption` is set to `false` in the app config: the app uses only
  standard HTTPS and OS cryptography and declares no custom encryption, so no export
  compliance document is required.

**App Privacy answers: one data type — Identifiers → User ID, for App Functionality,
linked to the user, not used to track.** Full reasoning and the evidence table are in
`privacy-nutrition-label.md`. If App Review wants the reasoning rather than the
conclusion, the one fact worth stating up front is: the app stores the OpenRouter account
identifier that `GET /api/v1/key` returns **on the device only — it is never sent
anywhere**; what leaves the device is the API key, which OpenRouter resolves to the
account server-side, so the User ID type is declared on that transmission and on the
stored identifier; and the developer has no visibility into that traffic and receives
nothing.

**This answer is deliberately the conservative one, and it matches the Google Play Data
safety form.** An earlier draft of this document answered "No data collected" while
`play-data-safety.md` answered "Collected: Yes, Shared: Yes" for the same build. Two
store declarations from one codebase that contradict each other are a worse position than
either alone. If the publisher wants the "Data Not Collected" reading, it must be changed
in all four files at once — this section, §8 below, `privacy-policy.md` §2, and
`privacy-nutrition-label.md` — and the reasoning recorded here.

The app also ships a valid `PrivacyInfo.xcprivacy` declaring the four required reason API
categories its dependency tree actually uses. See the manifest's header comment for the
audit that produced it. That manifest's `NSPrivacyCollectedDataTypes` declares **two**
collected data types — Credentials (the API key) and User ID (the account id) — each
linked, not used for tracking, for App Functionality — while the App Privacy label
declares **one** (Identifiers → User ID), so the manifest is the *more* inclusive of the
two statements, not the less. It is a different instrument from the App Privacy label,
but App Review cross-checks both against the same binary. Decision recorded
2026-12-14 in `privacy-nutrition-label.md`: the shipped manifest stays as it is; at the
next App Store Connect filing the publisher must either declare Credentials in the label
as well (keeping the manifest as shipped), or narrow the manifest to User ID only — in
one change set across all four declarations (`privacy-nutrition-label.md`,
`privacy-policy.md`, `play-data-safety.md` and this file) — and must not strip a type
from the manifest on its own in the meantime. Full reasoning is in
`privacy-nutrition-label.md`, "Required Reason API declaration".

---

## 6. Permissions and entitlements

The app requests **no runtime permissions** and declares no protected-resource usage
descriptions. It does not use the camera, microphone, photos, contacts, location,
Bluetooth, HealthKit, Speech Recognition, the local network, or any biometric prompt.

`ITSAppUsesNonExemptEncryption: false` is the only privacy-adjacent Info.plist key the
build produces. `expo-secure-store`'s config plugin emits an `NSFaceIDUsageDescription`
by default; this app sets `"faceIDPermission": false` in `app.json`, which makes the
plugin **remove** the key rather than write a default string, because the app never
requests a Face ID prompt — `requireAuthentication` is not passed to any `SecureStore`
call. Verified against the resolved prebuild config: `ios.infoPlist` contains
`ITSAppUsesNonExemptEncryption` and nothing else.

---

## 7. Blocking items — must be resolved before submission

These are the things that need a developer account, a domain, or a decision by the app
owner. Listed in severity order.

### 7.1 A domain is required, and it is the top blocker

App Store Connect requires **HTTPS URLs** for both the privacy policy and the terms, and
Guideline 5.1.1(i) additionally requires the privacy policy to be reachable **inside the
app**, in an easily accessible place. None of that can be produced without a domain and a
web host. The developer must:

1. Choose a domain (e.g. `example.dev`) and a static host.
2. Publish `privacy-policy.md` and `terms-of-service.md` at stable HTTPS URLs, e.g.
   `https://<domain>/privacy` and `https://<domain>/terms`.
3. Enter them in **App Store Connect → App Privacy → Privacy Policy URL** and
   **App Information → App Review Information → Terms of Service URL** (or the equivalent
   fields under the app's age rating / legal section).
4. Point the in-app links at them. The **LEGAL** section already exists in
   `src/app/(tabs)/settings.tsx`: once `LEGAL_DOMAIN` in `src/lib/legal.ts` is set, its
   Privacy policy and Terms of service rows open the hosted URLs via `Linking.openURL`.
   While no domain is configured it instead shows a "Privacy & terms — shown in app" row
   expanding the policy's substance (`buildDataSummary(isEphemeralStorage())` in
   `src/lib/legal.ts`, called from Settings with the vault's ephemeral-storage fact,
   not `Platform.OS`), so the in-app disclosure is never a
   dead link. What remains is publishing the documents and setting `LEGAL_DOMAIN`.

A GitHub Pages or Netlify deploy of the two markdown files is sufficient. The URL does not
need to be pretty, but it must not change between submissions, and it must not require a
login.

### 7.2 ~~The privacy manifest does not yet reach the iOS bundle~~ — RESOLVED

**Resolved.** `assets/PrivacyInfo.xcprivacy` is the single source of truth and now ships.
`plugins/withPrivacyManifest.js` is registered in `app.json`'s `plugins` array; it reads the
plist, validates that all four required-reason categories are still declared, and hands the
result to Expo's own `IOSConfig.PrivacyInfo.withPrivacyInfo`, which copies it into the target
and merges it with whatever the pods produced.

Three things this deliberately does **not** do, each of which was a way for the shipped
manifest and the written one to drift apart:

- It does not also set `expo.ios.privacyManifests`. `mergePrivacyInfo` unions rather than
  overwrites, so a hand-written duplicate would only be a second thing to keep in sync.
- It does not swallow a missing or malformed plist. Both throw at prebuild, because a
  submission rejection discovered three hours later is worse than a failed build now.
- It does not trust that the parser's output is usable as config. `@expo/plist` returns
  null-prototype objects, and Expo's config serializer calls `value.hasOwnProperty()` on
  everything it walks — so the parsed manifest is round-tripped through JSON to rebuild
  ordinary prototypes. Skipping that step crashed every `expo` command with
  `val.hasOwnProperty is not a function`.

To confirm after `npx expo prebuild -p ios --clean`:

```bash
# The Xcode target directory is Expo's sanitizedName(expo.name) — "OpenRouter Mobile"
# with the space stripped. The globs below do not depend on that, so they keep working
# if the app name ever changes.
find ios -name PrivacyInfo.xcprivacy -maxdepth 2 || echo "MISSING app-level manifest"
grep -c "PrivacyInfo.xcprivacy in Resources" ios/*.xcodeproj/project.pbxproj
find ios -name PrivacyInfo.xcprivacy -maxdepth 2 -exec plutil -lint {} \;
```

The expected paths today are `ios/OpenRouterMobile/PrivacyInfo.xcprivacy` and
`ios/OpenRouterMobile.xcodeproj/project.pbxproj`. The `project.pbxproj` grep must return
≥1 — in the Resources *build phase*, not merely on disk — and `plutil` must report OK.
Then confirm the built product after `eas build -p ios --profile production`:

```bash
unzip -l <archive>/Products/Applications/OpenRouter.app | grep PrivacyInfo
```

Missing required-reason declarations cause the upload to be **rejected** by App Store
Connect, not merely flagged: since 1 May 2024, apps that do not describe their required
reason API use are not accepted. Apple emails the specific missing reasons within minutes of
a TestFlight upload, so the fastest confirmation is to build, upload to TestFlight, and wait
for that email.

### 7.3 App Store Connect identifiers for `eas.json` — placeholders removed, values still yours

`eas.json` no longer contains `REPLACE_WITH_*` literals, which meant `eas submit` failed the
moment it was run. The three fields are now shell-variable references:

| Field | Where to get it |
| --- | --- |
| `$APPLE_ID` (`submit.production.ios.appleId`) | The Apple ID email used for the paid developer account |
| `$ASC_APP_ID` (`submit.production.ios.ascAppId`) | App Store Connect → your app → App Information → General Information → **Apple ID** (a numeric string, *not* the bundle id) |
| `$APPLE_TEAM_ID` (`submit.production.ios.appleTeamId`) | Developer.apple.com → Membership → **Team ID** (10 alphanumeric characters) |

Set them in the EAS environment rather than in the repo:

```
eas env:create --environment production --name APPLE_ID      --value you@example.com
eas env:create --environment production --name ASC_APP_ID    --value 1234567890
eas env:create --environment production --name APPLE_TEAM_ID --value ABCDE12345
```

Inlining real values would have put an Apple ID and a Team ID in a committed file, so
`.env*` and `*.xcconfig` are now gitignored as well. An EAS project id is still required
(`eas init`); `eas build` creates one interactively on first run.

> An earlier draft of this document carried a second, also-numbered 7.3 that still
> described `REPLACE_WITH_*` literals and a `submit.production.android.applicationId`
> field. Neither exists in `eas.json` any more, and the duplicate has been removed.
> There is one 7.3, and it describes what is actually in the file.

### 7.4 Remaining App Store Connect metadata

None of these are code, and none can be filled in without the account:

- App name, subtitle, promotional text, description, keywords, category, age rating
  (4+ is the correct rating: no user content, no web browsing, no unrestricted access).
- **Screenshots** — required for iPhone. Note the app uses iOS 26 native tab bars and a
  custom dark-first visual design; the existing design-system code is screenshot-ready but
  no captures exist in the repo.
- **Support URL and marketing URL** — both require the domain from 7.1.
- **Export compliance** — already answered in the app config
  (`ITSAppUsesNonExemptEncryption: false`); no document needed.
- **Demo account fields** — leave **empty**. There is no account to give.
- **Encryption / banking / health / kids declarations** — all "No".

### 7.5 Account deletion — implemented

`clearAllLocalData(queryClient)` in `src/lib/storage/clearAll.ts` wipes the keychain entry,
every `or.*` AsyncStorage key, and the query and mutation caches, and reports per-surface
success. It **is** wired: **Settings → PRIVACY → "Delete all local data"**, behind a
confirmation that spells out what goes. (It is not in the DATA section — that section
holds "Refresh account data". Section 4 above and the privacy policy both name the
correct location.)

Two properties a reviewer will test for under 5.1.1(v), both implemented and unit-tested:

- **Partial failure is reported as failure.** `ok` is false if any surface threw, and the
  screen says what specifically could not be deleted.
- **The result is honest about counts.** The AsyncStorage inventory is captured *before* any
  deletion, so the number of settings reported removed is the number that were on the device.
  A wipe that found nothing reports zero, not a hard-coded "2 settings removed". The profile
  key is removed by the keychain step on its way through, so enumerating afterwards would
  have under-counted by one.

The credential store is reconciled on the *keychain* result rather than the aggregate one, so
a failure in some unrelated step (AsyncStorage, the query cache) cannot leave Settings showing
a connected key that was already deleted from the device.

### 7.6 Also worth knowing

- **Sign in with Apple (4.8) is not engaged.** The app has no social login of any kind.
- **Browser-based sign-in is deliberately not shipped, and is not half-shipped either.**
  `src/lib/auth/pkce.ts` implements a complete, tested OAuth 2.0 PKCE flow for OpenRouter,
  but the Connect screen does not offer it, because the redirect needs a callback URL that
  lands back in the app, and that needs a domain serving `apple-app-site-association`. The
  screen has **no OAuth section at all** — the earlier build carried a permanently disabled
  button under copy claiming the app "implements" the flow, which is a fabricated capability
  and exactly the kind of thing a reviewer rejects under Guideline 2.1 (completeness). The
  module and `exchangeAuthorizationCode` remain in the library, each carrying an explicit
  "not wired into any screen" note, so shipping it later is a config change rather than a
  rewrite. Nothing in the app imports them.
- **Guideline 5.1.1(v) and browser sign-in.** Even had the browser flow shipped, Apple's
  guidance is explicit that linking out to a browser to sign in "provides a poor user
  experience and is not appropriate" — which is the second reason it is disabled.
- **Trademark.** The app is clearly presented as unofficial in the Settings → ABOUT
  section, links to openrouter.ai rather than impersonating it, and does not use
  OpenRouter's logo as its own icon.
- **Hermes.** `hermes` appears on Apple's "SDKs that require a privacy manifest and
  signature" list. EAS builds Hermes from source rather than linking a signed binary, so no
  signature is required; if a build ever links a prebuilt `hermes-engine` XCFramework, that
  binary must be signed.

---

## 8. Copy-paste: App Review Information → "Notes for Review"

> OpenRouter Mobile is an unofficial third-party client for the OpenRouter API. It is not
> affiliated with or endorsed by OpenRouter.
>
> NO DEMO ACCOUNT IS REQUIRED. The app has no login, no sign-up, and no account of its
> own, and it has no server backend. From the device it contacts one host, openrouter.ai:
> account requests to https://openrouter.ai/api/v1, plus lab-logo images (hosted icons,
> favicons through its image-proxy from Google's t0.gstatic.com faviconV2, and public
> https lab/provider icon URLs from OpenRouter's provider list through the same proxy,
> retrieving from provider hosts) with no
> key or account data sent.
>
> The app is fully usable with no credential at all — the public model catalog (including
> the provider/lab logo icons shown in Models), and each model's per-provider endpoints,
> pricing and uptime, all work unauthenticated. To
> exercise the account features, a reviewer should create a free OpenRouter account and
> paste their own key into the Connect screen: regular key at
> https://openrouter.ai/settings/keys, Management key at
> https://openrouter.ai/settings/management-keys. No paid plan is needed and the app never
> runs a completion, so connecting a key costs nothing.
>
> OpenRouter issues two credential classes that are NOT a subset relationship. A REGULAR
> key can run completions and read its own usage, but returns 403 for the account balance
> (/credits), the 30-day activity rollup (/activity), analytics (/analytics/query), and key
> management (/keys). A MANAGEMENT key can read all of those and manage keys, but is
> rejected for /chat/completions. The app detects the tier on connect and gates each screen
> on it, showing an explicit "needs a Management key" state rather than an error. Testing
> with a regular key will therefore show fewer populated screens; that is correct behaviour.
>
> PLEASE NOTE: OpenRouter has no endpoint that lists individual requests, so this app has
> no request log and does not pretend to. The Activity screen is a 30-completed-UTC-day
> rollup by day, model and endpoint, plus a lookup for a single request by its generation id. The
> app says so in its own UI (Activity screen, and Settings > About). If you are looking for
> a per-request list, it does not exist because the API does not expose one.
>
> The key is validated against GET /api/v1/key before it is stored, then held in the iOS
> Keychain / Android Keystore, marked this-device-only, and never written to app storage, a
> log, or a URL. No biometric prompt is used or requested.
>
> PRIVACY: the developer collects no data. No backend, no analytics SDK, no crash reporter,
> no advertising, no attribution, and the advertising identifier is never read. The app logs
> nothing. It does not track and does not present an App Tracking Transparency prompt. App
> Privacy is submitted as one data type — Identifiers > User ID, for App Functionality,
> linked to the user, not used to track — because the app stores the OpenRouter account
> identifier returned by GET /api/v1/key on the device only (it is never sent anywhere;
> OpenRouter resolves the account from the API key server-side), and the key itself is
> transmitted to OpenRouter. This matches the Google Play Data safety form. The only
> account data leaving the device is that key, plus two fixed attribution headers
> (HTTP-Referer, X-OpenRouter-Title) sent to openrouter.ai, and — only when the user
> enables it in Settings — X-OpenRouter-App-Visibility: hidden; logo requests send
> only a lab's public logo/favicon URL and public https lab/provider icon URLs from
> OpenRouter's provider list (https only) to its image-proxy, which retrieves those
> images from the provider hosts that serve them.
> Account figures are held in memory only and are never written to disk (only the public
> model catalog and provider icons are persisted). The
> app ships a valid PrivacyInfo.xcprivacy. Full policy: <PRIVACY_POLICY_URL>
>
> ACCOUNT DELETION / DATA REMOVAL: Settings > Privacy > Delete all local data is the
> complete in-app wipe. It removes the stored key from the keychain, removes the stored key
> profile, clears every cached account response from memory, resets the theme and
> marketplace-visibility preferences, and clears the credential-free public model catalog
> and logo caches, and then reports exactly what it removed and what it could not — a
> partial failure is reported as a failure. Settings > Disconnect is the narrower control
> and does the same for the key and the cache, and resets the marketplace-visibility
> preference (`or.appVisibility.v1`) to off, but leaves the theme preference and the
> public catalog/logo caches in place; it is shown whenever a key is connected, while
> Delete all local data is always available. Both controls state that they remove
> the key from this device but do not revoke it at OpenRouter; Delete all local
> data also carries a "Revoke the key at openrouter.ai" link row above its
> confirmation. Neither control mentions iOS reinstall survival — that point is
> in Settings > Security, where the "Uninstalling is not a revoke" fact and "The
> full security picture" disclosure note that on iOS the Keychain survives
> reinstall under the same bundle id, so deleting the app is not a revoke. The
> app does not create accounts, so the
> account-creation deletion clause does not apply; the credential clause is what is
> engaged, and the wipe above is the mechanism.
>
> PERMISSIONS: the app requests no runtime permissions and declares no protected-resource
> usage descriptions. No camera, microphone, photos, contacts, location, Bluetooth, or
> HealthKit. The only privacy-adjacent Info.plist key is ITSAppUsesNonExemptEncryption=false.
> No Sign in with Apple or other social login is integrated, so Guideline 4.8 is not engaged.
>
> A full API endpoint-by-endpoint capability matrix per credential tier is in the
> review-notes document supplied with this submission.

---

## 9. Copy-paste: "Contact information" and "Sign-in required"

| App Review Information field | Value |
| --- | --- |
| First name | *(developer supplies)* |
| Last name | *(developer supplies)* |
| Phone | *(developer supplies)* |
| Email | makan.midyaty@gmail.com |
| Demo account required | **No — leave empty** |
| Demo account username / password | **Leave empty** |
| Notes for review | Section 8 above |
