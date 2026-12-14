# Google Play — Data Safety form answers

Status: ready to transcribe into Play Console → **App content → Data safety**.
Every claim below was verified against the code on 2026-09-28; the network destinations
and the Android permission list were re-verified against the release merged manifest on
2026-12-13. Sources are listed at the bottom.

---

## 0. Correction to the brief: there is no "credentials" data type

The task asked for a "credentials" data type. **Google Play's Data safety form does not have one.**
I pulled the current data-type table from Google's own help page
(<https://support.google.com/googleplay/android-developer/answer/10787469>) and the complete set is:

| Category | Data types |
|---|---|
| Location | Approximate location, Precise location |
| **Personal info** | Name, Email address, **User IDs**, Address, Phone number, Race and ethnicity, Political or religious beliefs, Sexual orientation, Other info |
| Financial info | User payment info, Purchase history, Credit score, Other financial info |
| Health and fitness | Health info, Fitness info |
| Messages | Emails, SMS or MMS, Other in-app messages |
| Photos and videos | Photos, Videos |
| Audio files | Voice or sound recordings, Music files, Other audio files |
| Files and docs | Files and docs |
| Calendar | Calendar events |
| Contacts | Contacts |
| App activity | App interactions, In-app search history, Installed apps, Other user-generated content, Other actions |
| Web browsing | Web browsing history |
| App info and performance | Crash logs, Diagnostics, Other app performance data |
| **Device or other IDs** | Device or other IDs |

There is no "Credentials", no "Passwords", and no "Sensitive info" category. Searching the page
returns the word "credentials" exactly once, in an unrelated example about *verifying* credentials.

**The correct declaration for this app is `Personal info → User IDs`**, whose definition is
*"Identifiers that relate to an identifiable person. For example, an account ID, account number, or
account name."* An OpenRouter API key is precisely that: the bearer form of the account's key
identifier, and `GET /api/v1/key` resolves it to an account id. Do not invent a category, and do not
reach for `Device or other IDs` — that category is for *hardware/app* identifiers (IMEI, GAID,
installation IDs), which this app never touches.

---

## 1. What the code actually does (the audit this form is asserting)

| Fact | Evidence |
|---|---|
| Account requests go to `https://openrouter.ai/api/v1` | `src/lib/api/client.ts` — `API_BASE_URL` is a hard-coded constant; no base-URL setting exists anywhere in `src/` |
| Lab logos load from `openrouter.ai` only (device-side): hosted icons at `/images/icons/…`, favicons and provider logo/favicon URLs through `https://openrouter.ai/api/frontend/v1/image-proxy`, which retrieves them upstream from Google's `t0.gstatic.com/faviconV2` or proxies the public source directly — in every case using only a lab's public logo/favicon URL (https only) | `src/lib/catalog/vendorLogos.ts` + `src/components/VendorLogo.tsx` (`expo-image`, `User-Agent: OpenRouterMobile/1.0`, no `Authorization` header). No API key or account data is sent on a logo request, and the logo/favicon URL is public catalog data, not user data — so logos add **no** data type to this form |
| Release merged-manifest permissions are `INTERNET`, `VIBRATE`, `ACCESS_NETWORK_STATE`, `ACCESS_WIFI_STATE`, `DETECT_SCREEN_CAPTURE` (minSdk 34), `USE_BIOMETRIC`, `USE_FINGERPRINT` and the app's own signature-level `DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION` | `android/app/build/intermediates/merged_manifest/release/processReleaseMainManifest/AndroidManifest.xml` (re-verified 2026-12-13). All normal/install-time; none prompts at runtime. `USE_BIOMETRIC`/`USE_FINGERPRINT` are declared by merged libraries — the app never invokes a biometric prompt. `SYSTEM_ALERT_WINDOW`, `READ_EXTERNAL_STORAGE`, `READ_MEDIA_IMAGES`, `WRITE_EXTERNAL_STORAGE` are blocked in `app.json` and absent from the release merged manifest |
| Only credential-free public data is persisted to disk: the `models` catalog and `providers` (incl. provider icons) queries, plus the logo image cache | `src/lib/storage/queryCache.ts` — an allow-list predicate on query keys; balances, spend and the key list are never written |
| The user's OpenRouter API key is sent there as a bearer token | `headers.Authorization = \`Bearer ${secret}\`` in `attempt()`, `src/lib/api/client.ts` line 647 |
| The key is stored in the Android Keystore | `src/lib/storage/vault.ts:775-786` — `expo-secure-store` `setItemAsync`, with `keychainAccessible: WHEN_UNLOCKED_THIS_DEVICE_ONLY` |
| The Keystore entry is excluded from backup | `app.json` sets `configureAndroidBackup: true`; the plugin writes `secure_store_backup_rules.xml` / `secure_store_data_extraction_rules.xml`, both of which contain `<exclude domain="sharedpref" path="SecureStore"/>` |
| Theme preference goes to AsyncStorage and stays on the device | `src/theme/ThemeProvider.tsx:26` — key `or.theme.v1`. Never transmitted. |
| Marketplace-visibility preference goes to AsyncStorage and is sent to OpenRouter only as the `X-OpenRouter-App-Visibility: hidden` header | `src/lib/storage/preferences.ts` — key `or.appVisibility.v1` (the stored value is the literal `'hidden'`; absent means visible). Transmitted only as that header, and it never identifies the user: it carries no account id, key or device identifier, so it declares no additional data type below |
| The credential *profile* (redacted label, tier, user id) goes to AsyncStorage | `src/lib/storage/vault.ts:53`, key `or.credentialProfile.v1`. Contains the **masked** key (`sk-or-v1-0e6f…1c96`) via `maskSecret`, never the raw secret, plus `creator_user_id` from `GET /api/v1/key`. That identifier is the "User ID" declared below. |
| The raw key also lives in a module-level in-memory variable | `src/lib/storage/vault.ts` `memorySecret` — never serialised, cleared on disconnect and on credential change |
| Nothing is logged | `grep -rn "console\." src/` returns **zero** matches outside tests; `no-console` is an ESLint error-grade guard across `src/` |
| The Zustand credential store is not persisted | `src/state/credential.ts` — no `persist` middleware, no AsyncStorage backing |
| There is no analytics, crash-reporting, or ad SDK | No such package in `package.json`; the 23 autolinked native modules are all Expo first-party UI/crypto modules |
| The only external links open the system browser at openrouter.ai | `Linking.openURL(...)` exists only in `src/lib/external.ts` (`openExternal`); every caller goes through its helpers: `openExternalOrSay` in `src/app/activity.tsx`, `src/app/generation/[id].tsx`, `src/app/byok.tsx`, `src/app/key/[hash].tsx`, `src/app/model/[id].tsx` and `src/app/(tabs)/keys.tsx`; `useOpenExternal` in `src/app/connect.tsx` and `src/app/(tabs)/settings.tsx`; `useSingleFlightExternalOpen` in `src/app/(tabs)/index.tsx`, `src/app/workspaces.tsx` and `src/components/ManagementGate.tsx` (rendered e.g. by `src/app/guardrails.tsx`); direct `openExternal` in `src/components/ui/States.tsx` (`ErrorState` remedy link). Every destination is an `https://openrouter.ai/…` URL (the `*_URL` constants in `src/lib/api/capabilities.ts`, `modelPageUrl` there, and the few screen-local constants of the same form) — these are open-web navigation, not an app-controlled webview |
| OAuth/PKCE is implemented and tested but **not reachable from the UI** | `src/lib/auth/pkce.ts` — the module documents that no callback domain is available, so the Connect screen offers paste-a-key only. |

### What this means for the form

- **Collection exists**: Play defines *"Collect" = "transmitting data from your app off a user's
  device."* The key is transmitted off the device. This counts.
- **On-device data is out of scope**: Play states *"User data accessed by your app that is only
  processed locally on the user's device and not sent off device does not need to be disclosed."*
  The theme preference and the credential profile therefore need no declaration at all. Do **not**
  declare them. The one nearby exception to "on-device only" is the marketplace-visibility
  preference: when set, the literal value `hidden` leaves the device as the
  `X-OpenRouter-App-Visibility: hidden` header — but that value identifies no one (no account id,
  key or device identifier), so it likewise declares no data type.
- **Data fetched *from* OpenRouter is not collection.** The analytics payload is read, not
  transmitted. Nothing you render is sent anywhere.
- **Logo requests send no user data.** The only value a logo/favicon lookup carries off the
  device is a lab's public logo/favicon URL (https only) (to OpenRouter's image-proxy, which
  fetches the favicon from `t0.gstatic.com` upstream or proxies the public https URL); there
  is no key, account id or identifier in it, so it declares no additional data type below.

---

## 2. The answers

### Section 1 — Overview
**Q: Does your app collect or share any of the required user data types?**
> **Yes**

(You must answer Yes to continue; the key is transmitted off the device.)

### Section 2 — Data types and purposes

| Field | Answer |
|---|---|
| Data type | **Personal info → User IDs** |
| Is this data collected? | **Yes** |
| Is this data shared? | **Yes** — see the note below |
| Purpose | **App functionality** |
| Is collection optional or required? | **Required** |
| Where is it stored, and for how long? | On the user's device in the Android Keystore (the key) and in app storage (the redacted label and account id), until the user deletes all local data, disconnects, or uninstalls. The copy held by OpenRouter is subject to OpenRouter's own retention. |
| Data encryption in transit | **Yes** |
| Can the user request deletion? | **No** — see *Note on the deletion question*. The app has an in-app wipe, but no developer-held account to delete on request. |

Nothing else is ticked. Every other row — Location, Financial info, Health and fitness, Messages,
Photos and videos, Audio files, Files and docs, Calendar, Contacts, App activity, Web browsing,
App info and performance, Device or other IDs — is left blank.

#### Note on the "shared" answer (make this call deliberately)

OpenRouter is a third party relative to *you*, the Play developer, so on a plain reading of
*"Sharing refers to transferring user data collected from your app to a third party"* the key **is**
shared. There is a counter-argument — Play exempts *"User-initiated action… where the user
reasonably expects the data to be shared"* — and a user pasting their OpenRouter key into an
OpenRouter client does reasonably expect exactly that.

**Recommendation: answer Yes.** Over-declaring is never a policy violation; a mismatched
declaration is (see *User Data policy*: *"Don't under-declare"*). Declaring Yes also forces the
privacy policy to name OpenRouter as a recipient, which it must do anyway. If the publisher
documents OpenRouter in the privacy policy as a processor acting on the user's instruction, the
"user-initiated action" exemption becomes a defensible alternative — but make that call on the
record, not by omission.

If you do answer Yes, the "shared with" field should name **OpenRouter** as the third party.

#### Note on "required" vs "optional"

The app *is* usable without a credential — it falls back to the public model catalogue. But Play
says: *"If your app's primary functionality requires the data type, you should declare that data as
'required'."* The app's primary functionality is showing **your** OpenRouter balance, spend,
per-model analytics and key inventory. Without a key there is no such thing. **Required** is the
honest answer.

### Section 3 — Data handling and security

| Question | Answer | Why |
|---|---|---|
| **Is the data encrypted in transit?** | **Yes** | Every request the app makes goes to `https://openrouter.ai` over TLS, and the image-proxy retrieves favicons from `https://t0.gstatic.com` over TLS. There is no `http://` endpoint and no cleartext fallback anywhere in `src/`. |
| **Do you provide a way for users to request that their data be deleted?** | **No** | Read this one carefully — see below. |
| Have you committed to follow the Play Families Policy? | **No** | The app is not directed at children (target audience: 18 and over). See `play-content-rating.md`. |
| Has your app been independently validated against a global security standard (MASA)? | **No** | Optional and paid. Nothing to claim. |
| Do you offer the UPI badge? | **No** | Not applicable. |

#### Note on the deletion question

The app has two in-app controls that delete local data. **Settings → Privacy → Delete all
local data** is the complete wipe — keychain entry, every `or.*` app-storage key (theme,
credential profile and `or.appVisibility.v1` included), the query and mutation caches, the
on-disk public catalog and logo caches, and copies of the key on the clipboard
that this app registered — including, where it captured one, a copy of the
connected key (`clearAllLocalData()` in `src/lib/storage/clearAll.ts`), reporting
per-surface success. A copy still on your clipboard from elsewhere, which this
app cannot identify, may remain — clear it from your clipboard app.
**Settings → Disconnect** is the narrower one: it removes the keychain entry and the stored
profile (`clearCredential()` in `src/lib/storage/vault.ts`), copies of the key on
the clipboard that this app registered — including, where it captured one, a
copy of the connected key (a copy from elsewhere may remain — clear it from
your clipboard app) — and the in-memory account cache — and resets the
marketplace-visibility preference
(or.appVisibility.v1) to off, but it leaves the theme preference and the
on-disk public catalog/logo caches in place; the full wipe above removes those too.
Neither is in the DATA section of the Settings screen; DATA holds "Refresh account data".

Both are *deleting local data*, not a *deletion request mechanism*, and neither can reach the
copy OpenRouter holds — the app has no account with the developer to delete.

**Answer No.** The app holds no user accounts and no server-side data, so there is nothing for the
developer to delete on request. The privacy policy says so in plain words and points the user at
`openrouter.ai/settings/keys` to revoke a key, which is the only real deletion path. (The
Settings screen already links there.) This is a genuine judgement call, not an oversight: the
control exists and is stronger than most apps that answer Yes.

### Section 4 — Prominent disclosure and consent (what must be true in the app, not just here)

Play's User Data policy requires a prominent in-app disclosure *before* the data leaves the device,
where "prominent" means it is in normal app usage and not buried in a menu or a privacy policy.

The app satisfies this: `src/app/connect.tsx` is a dedicated, first-run screen that states, before
the key is entered, exactly what the key is, where it will be sent, and what it can do. Above the
paste field it shows, verbatim on native: "Only to openrouter.ai to verify; stored here."
(`DESTINATION_DISCLOSURE` in `connect.tsx`.) On web, where storage is ephemeral, it shows instead,
verbatim: "Only to openrouter.ai to verify; stored only in memory for this browsing session — any script on this origin could read it."
(`DESTINATION_DISCLOSURE_EPHEMERAL` in `connect.tsx`.) And whenever the
on-screen guidance is the Management tier, it additionally shows above the field, verbatim: "A Management key can create, edit and delete every key. Add a spend limit and expiry before pasting it." (`MANAGEMENT_CONSEQUENCE` in `connect.tsx`.) The pasting of the key is the affirmative action.
Keep that screen text intact — it is a policy artifact, not decoration.

**This form and the Apple App Privacy label now agree.** An earlier draft of this file answered
"Collected: Yes, Shared: Yes" while `privacy-nutrition-label.md` answered "No data collected".
Both are defensible readings of two different definitions, but two store declarations from one
codebase that contradict each other are a worse position than either alone. The Apple label has
been brought round to this form's answer — one data type, app functionality, not tracking — and
the privacy policy and review notes were updated with it. **Re-answer both together if the app's
network behaviour ever changes.**

---

## 3. The privacy policy URL you must supply

The Data safety form cannot be completed without a live privacy policy URL, and the **store listing
requires one regardless of data handling** (Google: *"even apps that do not access any personal or
sensitive user data must still submit a privacy policy"*). It must be publicly reachable at an
active HTTPS URL, must be specific to this app, and must name the parties data is shared with —
i.e. OpenRouter.

An in-app privacy disclosure **does** exist: Settings → **LEGAL** carries either the
hosted Privacy policy / Terms of service rows (once `LEGAL_DOMAIN` in
`src/lib/legal.ts` is configured) or, while it is unset, a "Privacy & terms — shown in
app" row that expands the policy's substance (`buildDataSummary(isEphemeralStorage())` in
`src/lib/legal.ts`, called from Settings with the vault's ephemeral-storage fact, not
`Platform.OS`) without leaving the app.
What is still missing is only the **hosted public URL** itself — there is no `app.json`
link and `LEGAL_DOMAIN` is still empty, so there is no live `https://…/privacy` to paste
into Play Console until the developer publishes `privacy-policy.md` on a domain they own
(see `docs/RELEASE-CHECKLIST.md` §2). The release build requests no sensitive/runtime
permissions (see the manifest row in §1), but Play still requires the URL regardless.

---

## 4. Checklist before you hit Save

- [ ] `Personal info → User IDs` is the **only** data type ticked.
- [ ] **Collected: Yes**, **Shared: Yes**, **Purpose: App functionality**, **Required**.
- [ ] Third party named under sharing: **OpenRouter**.
- [ ] Theme preference, credential profile and marketplace-visibility preference are **not**
      declared (on-device only; `or.appVisibility.v1` is transmitted only as the non-identifying
      `X-OpenRouter-App-Visibility: hidden` header).
- [ ] No `Device or other IDs` — no advertising ID, no installation ID, no IMEI is read anywhere.
- [ ] No `App activity` — the app reads analytics *from* OpenRouter; it does not send usage anywhere.
- [ ] Logo requests declare nothing: a logo/favicon lookup sends only a lab's public logo/favicon URL (https only)
      to OpenRouter's image-proxy (`t0.gstatic.com` upstream for favicons), with no key or account data.
- [ ] Permission answers still match the release merged manifest in §1 (no runtime/sensitive
      permissions; `USE_BIOMETRIC`/`USE_FINGERPRINT` are library-declared and never prompted).
- [ ] **Encryption in transit: Yes.**
- [ ] **Deletion request mechanism: No**, and the privacy policy explains why.
- [ ] Families Policy badge: No. MASA badge: No. UPI badge: No.
- [ ] Re-answer this form whenever the code changes its network behaviour. It is a standing
      declaration, and Play treats drift from it as a policy violation.

---

## Sources

Retrieved 2026-09-28 by direct HTTP (the WebFetch tool was unavailable; pages were fetched and
text-extracted locally).

- Data safety form, data types, collection/sharing/ephemeral definitions, encryption in transit,
  deletion mechanism, security practices —
  <https://support.google.com/googleplay/android-developer/answer/10787469>
- App content page, privacy policy requirement (including the "even apps that access no personal or
  sensitive user data must still submit a privacy policy" line) —
  <https://support.google.com/googleplay/android-developer/answer/9859455>
- User Data policy: prominent disclosure and consent, account deletion, security measures —
  <https://support.google.com/googleplay/android-developer/answer/10144311>
- Permissions and APIs that Access Sensitive Information (restricted permissions) —
  <https://support.google.com/googleplay/android-developer/answer/16558241>
- Target API level requirement —
  <https://developer.android.com/google/play/requirements/target-sdk>
