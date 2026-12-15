# Privacy Policy — OpenRouter Mobile

**Last updated:** 15 December 2026
**Applies to:** OpenRouter Mobile for iOS and Android (bundle id / package `github.schiz0x00.openrouter`)
**Contact:** makan.midyaty@gmail.com

---

## The short version

This app has no server, and the person who made it never receives any of your data.
It talks to one service — `openrouter.ai` — using a credential you supply yourself, and
it keeps that credential in your device's own keychain. Lab logos also load from
`openrouter.ai`: hosted icons directly, favicons through its `image-proxy` (which
retrieves them from Google's `t0.gstatic.com` faviconV2 service using only a lab's
public homepage URL), and public https lab/provider icon URLs from OpenRouter's
provider list through the same proxy. Only public https icon URLs are proxied —
literal-IP (including non-canonical spellings a WHATWG fetcher would normalise to one), localhost and metadata-host targets are rejected by the app before
fetching (syntactic checks only, no DNS resolution); whether the proxy refuses
targets resolving to private addresses is OpenRouter server behaviour not
verified by the app. No account data or API key is sent on a logo request.
There is no analytics, no crash reporting, no advertising, and no tracking of
any kind.

---

## 1. Who this app is

OpenRouter Mobile is an **unofficial** third-party client. It is not affiliated with,
endorsed by, or operated by OpenRouter. It is a native app that calls OpenRouter's
public API so you can view your own account information — balance, spend, analytics,
API keys and the model catalog — on your phone.

You must already have an OpenRouter account. The app cannot create one, cannot use one
without your credential, and has no account of its own.

## 2. What the app collects

**The developer of this app collects no personal data of any kind.** There is no backend,
no server, and no channel through which anything could reach the developer.

What the app *does* transmit is covered in section 3: your OpenRouter API key, sent to
`openrouter.ai` — your own service — and to nowhere else. Your OpenRouter account
identifier is different: OpenRouter returns it when it reports on your key, the app
stores it on the device only, and it is never sent anywhere (see section 3).

Because the credential leaves the device, each store instrument declares it in its own
terms — they do not all declare the same thing:

- **Google Play Data Safety** declares **one** type: **Personal info → User IDs**,
  collected and shared for app functionality. Play has no "Credentials" category, so
  the API key — the bearer form of the account's key identifier, resolved server-side
  to your account — is declared there as User IDs.
- **Apple's App Privacy label** (App Store Connect) currently declares **one** type:
  **Identifiers → User ID**, linked to you, for app functionality, not used to track
  you.
- **Only the shipped Apple privacy manifest** (`PrivacyInfo.xcprivacy` in the binary)
  declares **two** types: **Credentials** (the API key itself) and **Identifiers →
  User ID** (the OpenRouter account id), both linked to you, for app functionality,
  not used to track you.

The User ID declaration rests on what actually leaves the device — the API key, which
OpenRouter resolves to your account server-side — and on the account identifier the app
holds on-device against that real account, even though the identifier itself is never
transmitted. That the manifest declares two types while the App Privacy label declares
one is a known, recorded gap: the pending election — declare Credentials in the label
as well, or narrow the manifest to User ID only, at the next App Store Connect filing —
is documented in `privacy-nutrition-label.md`, and until it is made the manifest stays
as shipped; declaring more is the safe side to be wrong on.

That is deliberately the conservative answer. The stricter reading — that the developer
collects nothing at all, so nothing is declared — is arguable, and was the original
answer here. It was dropped because it contradicted the Google Play Data safety form,
which has no "credentials" category and requires the same value declared as *Personal
info → User IDs, Collected, Shared*. A reviewer shown declarations that appear to
disagree concludes the developer is not tracking its own app. Over-declaring is never a
rejection; under-declaring is. **The developer still receives none of it either way.**

Category by category:

- **No data is collected by the developer.** The app has no backend. There is no server
  operated by the developer that your usage, your balance, or your keys pass through.
- **No analytics or telemetry.** The app contains no analytics SDK, no crash reporter,
  no error-reporting service and no session-recording tool. Nothing measures how you
  use the app, how often you open it, or which screens you visit. The app logs nothing:
  there is not a single log statement in it.
- **No advertising and no advertising identifiers.** The app contains no advertising
  SDK, does not display ads, and never reads the device advertising identifier (IDFA).
  Because it does not track, it never shows an App Tracking Transparency prompt and
  does not need one.
- **No contacts, photos, location, microphone, camera, health, or Bluetooth access.**
  The app requests none of these permissions and declares none of them. It also does not
  use Face ID or any other biometric prompt, and asks for no protected-resource usage
  description.

## 3. What the app sends, and to whom

The app contacts one host from the device: **`openrouter.ai`**, over HTTPS. Its account
requests go to **`https://openrouter.ai/api/v1`** using the API key you provide. That is
your own OpenRouter account, reached with your own credential. It is not the developer's
service, and the developer has no access to it.

Lab logos are the one other request. Hosted icons are fetched from
`https://openrouter.ai/images/icons/…` directly; a lab's favicon is fetched through
OpenRouter's image-proxy (`https://openrouter.ai/api/frontend/v1/image-proxy`), which
retrieves it from Google's faviconV2 service on `t0.gstatic.com` using only the lab's
public homepage URL. The same proxy also fetches public https lab/provider icon URLs
from OpenRouter's provider list, retrieving those images from the provider hosts
that serve them. Only public https icon URLs are proxied — literal-IP (including non-canonical spellings a WHATWG fetcher would normalise to one), localhost
and metadata-host targets are rejected by the app before fetching (syntactic
checks only, no DNS resolution); whether the proxy refuses targets resolving
to private addresses is OpenRouter server behaviour not verified by the app.
The device itself still contacts only `openrouter.ai` for logos; the retrievals
above happen server-side at the proxy. Logo requests carry no `Authorization` header — only a
`User-Agent` naming the app — so no account data or API key is sent to a logo host.

Every authenticated account request sends your OpenRouter API key in the
`Authorization` header, because that is how OpenRouter authenticates you. Two kinds of
request carry no key: logo requests (above), and the public catalog reads (models,
model endpoints, providers), which are made unauthenticated. Sent on every client API
request — account, public catalog, provider lists and the connect check; logo image
loads themselves send neither header. The two fixed attribution headers, which
contain no information about you, are:

| Header | Value | Why |
| --- | --- | --- |
| `HTTP-Referer` | `https://openrouter.ai/settings/keys` | OpenRouter attributes public app rankings. It points at an OpenRouter page, not at the developer. |
| `X-OpenRouter-Title` | `OpenRouter Mobile` | The app's display name. |

One further header is conditional, never constant: if — and only if — you turn on the
marketplace-visibility toggle in Settings, account requests and public API requests
alike also send `X-OpenRouter-App-Visibility: hidden`, which keeps a newly created app
unlisted in OpenRouter's marketplace. The connect/verify probe sends the same two
attribution headers — and the same conditional visibility header when the toggle is on —
alongside `Accept` and `Authorization`.

Nothing else about you is transmitted. The app does not send your device model, your
IP-derived location, your contacts, or any identifier of its own. Your OpenRouter
account identifier, which OpenRouter returns when it reports on your key, is stored
on the device only and is never sent anywhere — no header, body or query carries it;
OpenRouter derives your account from the API key itself.

Your balance, spend, activity rows, analytics and generation records are **read** from
OpenRouter at your request and rendered. They are never transmitted onward by this app.

**OpenRouter's own privacy policy governs that data.** Once your key leaves the device
it is handled by OpenRouter under their terms. See
<https://openrouter.ai/privacy>. This policy covers only what this app does on your
device, and the developer is not a party to that exchange.

## 4. What the app stores on your device

All local. Account-derived items are the first two rows; the preferences below them are yours, not account data:

| What | Where | Notes |
| --- | --- | --- |
| Your OpenRouter API key | iOS Keychain / Android Keystore, via the system secure store | The only secret. Marked *this device only*, so it is not carried over by a backup to another device. On iOS it is readable only while your device is unlocked; on Android it is stored in the Android Keystore and readable by the app after first unlock (no biometric prompt is used). |
| A redacted key label, key type, and your OpenRouter account id | On-device app storage (`AsyncStorage`) | For example `sk-or-v1-au7…890`, whether it is a regular or a Management key, and the account id OpenRouter reports. No secret material. This is the account identifier the app's store listing declares. Native builds only: the web build holds this profile in memory for the browsing session and never writes it to storage (theme and marketplace-visibility preferences are stored on web). |
| Your light / dark / system theme choice | On-device app storage (`AsyncStorage`, key `or.theme.v1`) | Not account data, and not declared. |
| Your marketplace-visibility choice (whether newly created apps are hidden from OpenRouter's marketplace) | On-device app storage (`AsyncStorage`, key `or.appVisibility.v1`, storing the literal `hidden` when on) | Not account data. This is the one preference that is ever transmitted: when on, account and public API requests send `X-OpenRouter-App-Visibility: hidden` (see section 3). It is not declared as collected data because the value itself never identifies you, and no third party receives it. |
| The public model catalog and provider-icon list | On-device app files, plus the image cache for lab logos | Credential-free public data (`GET /api/v1/models` needs no key), kept so the catalog opens instantly on the next launch. Native builds only: the web build holds the public catalog and provider logos in memory for the browsing session and never persists them to disk. Nothing account-derived is written there, and the in-app wipe removes it. |
| Cross-tab coordination markers (`or.credentialCleared.v1`, `or.credentialWipe.v1`) | Browser `localStorage` (web build only) | Not account data and not secret: a random nonce plus a timestamp, and an epoch-millisecond timestamp, written when the credential is cleared or all local data is wiped so other open tabs of the web build learn of the wipe/disconnect and drop the same session. Neither value contains the key, your account id, or any other account data. |

Account figures you see — balance, spend, activity — are **not** stored to disk. They
are held in memory for the life of the app process and are gone when the app closes or
is terminated. Only the credential-free public catalog and provider icons above are
persisted to disk, and only on native builds: on the web they are held in memory for
the browsing session (see below).

**No biometric gate.** The app does not use Face ID, Touch ID or any other biometric
prompt, and asks for no protected-resource permission. The key is protected by the
platform keychain/keystore and, on iOS, by the device lock, nothing more.

**The web build is different, on purpose.** If you run the web version in a browser,
there is no system keychain available, so the app refuses to persist your key at all and
holds it in memory for that browsing session only. It does not fall back to
`localStorage`, because any script on the page could read that. The public model
catalog and provider logos are kept in memory only on the web — for the browsing
session — and are never persisted to disk. The one credential-derived
item ever written in the web build is not the key: when you copy your key, the app stores a
one-way SHA-256 hash of it (never the key itself) in sessionStorage, solely so the
clipboard copy can still be cleared after a page reload once its 60-second deadline passes.
The hash is deleted when the clipboard copy is cleared and when you delete all local data.
Two further web-only keys are coordination markers, not credential-derived and not
secret: `or.credentialCleared.v1` holds a random nonce and a timestamp, and
`or.credentialWipe.v1` holds an epoch-millisecond timestamp, each written when the
credential is cleared or all local data is wiped so that other open tabs of the web
build learn of the wipe/disconnect and drop the same session. Neither value contains
the key, your account id, or any other account data.

## 5. Third parties

No third-party analytics, advertising, attribution or crash-reporting company receives
anything from this app. There are none in it.

OpenRouter is the one service your account data reaches. It is a service **you** chose and
already have an account with, not a third party the developer added to the app. The
developer has no relationship with, and no visibility into, that traffic. The other
recipients of anything from this app are reached only through OpenRouter's
image-proxy, server-side: Google's favicon service (`t0.gstatic.com`), only with a
lab's public homepage URL, and the provider hosts serving public https lab/provider
icon URLs from OpenRouter's provider list — only public https icon URLs are proxied,
and literal-IP (including non-canonical spellings a WHATWG fetcher would normalise to one), localhost and metadata-host targets are rejected by the app before
fetching (syntactic checks only, no DNS resolution); whether the proxy refuses
targets resolving to private addresses is OpenRouter server behaviour not verified
by the app. No user data is sent to any of them.

## 6. How to delete your data

**Delete everything the app holds on this device (recommended):**
Open the app, go to **Settings → Privacy → Delete all local data**, and confirm. This is
the complete wipe. It removes the key from your device's keychain and any copies of the
key on the clipboard that this app registered — including, where it captured one, a
copy of the connected key — removes the stored key label, key type and account id,
clears every cached account figure from memory, resets your theme preference and your
marketplace-visibility preference, removes the credential-free public catalog files held
on disk (native builds — the web build holds the catalog in memory only) and the
lab-logo disk cache (expo-image), and then tells you exactly what it
removed. A copy still on your clipboard from elsewhere, which this app cannot
identify, may remain — clear it from your clipboard app. If any part of that fails,
the app says so rather than reporting a clean sweep.

**Delete just the key from this app:**
**Settings → Disconnect** removes the key from your device's keychain, the stored key
label and account id, copies of the key on the clipboard that this app registered —
including, where it captured one, a copy of the connected key — and every cached
account figure from memory, and resets your marketplace-visibility preference to off
— but it is not the complete wipe. It leaves your theme preference and the public
caches described below in place. A copy still on your clipboard from elsewhere,
which this app cannot identify, may remain — clear it from your clipboard app.

**Revoke the key entirely:**
Neither of the above cancels the key at OpenRouter. To make it genuinely dead, delete
or revoke it at <https://openrouter.ai/settings/keys>.

**Delete your OpenRouter account:**
That is an OpenRouter action, not an app action. See
<https://openrouter.ai/settings>.

**What stays behind after Disconnect:** two things, none of them the key or any
account figure. (1) Your theme preference (light / dark / system), changeable at any time
in **Settings → Appearance**. (2) On native builds, the credential-free
public catalog files and lab-logo image cache (see section 4): public model/provider data
and logos only, kept so the catalog opens instantly, with nothing account-derived in
them. The web build holds the catalog and logos in memory for the browsing session
instead, so none of it is persisted there to stay behind. None of these is account
data and none is linked to you. Your
marketplace-visibility preference (`or.appVisibility.v1`) does not stay behind:
Disconnect resets it to off, so a hidden choice made under one account is not inherited
by the next account you connect on this device. The full wipe in
Settings → Privacy removes both of the items above as well as the key, and resets
your theme and marketplace-visibility preferences.

**On iOS specifically:** the Keychain can survive deleting and reinstalling the app
under the same bundle identifier, because the keychain entry belongs to the bundle
identifier rather than to the app. "Delete the app" is therefore not always a revoke.
Use **Settings → Privacy → Delete all local data** first, or revoke the key at
OpenRouter, if you want to be certain it is gone.

## 7. Children

The app is not directed at children and is not intended for users under 13. The
developer collects no data from anyone, of any age, because the developer collects no
data at all. It does display a user's own financial figures, which is why the store
listings target an adult audience.

## 8. Your rights

Depending on where you live you may have rights to access, correct, export, erase or
port your personal data, or to object to its processing. Because **the developer of this
app holds none of your data**, there is nothing for the developer to access, correct,
export or erase. Requests about your OpenRouter account data should go to OpenRouter,
who are the party that actually hold it: <https://openrouter.ai/privacy>.

To have the app forget everything it has on your device, use
**Settings → Privacy → Delete all local data** and then delete the app.

## 9. Security

The API key is stored in the platform's secure store (iOS Keychain / Android
Keystore) and never written to app storage, a log line, or a URL. It is held in memory
only for the life of the app process. Every request the app makes goes to `openrouter.ai`
over HTTPS; favicon images are retrieved by its image-proxy from Google's `t0.gstatic.com`
faviconV2 service (using only a lab's public homepage URL), and public https
lab/provider icon URLs from OpenRouter's provider list are proxied the same way —
only public https icon URLs are proxied, with literal-IP (including non-canonical spellings a WHATWG fetcher would normalise to one), localhost and
metadata-host targets rejected by the app before fetching (syntactic checks
only, no DNS resolution), and whether the proxy refuses targets resolving to
private addresses is OpenRouter server behaviour not verified by the app. No
API key or account data is sent on a logo request.

Two further facts, because a security section that only reassures is not a security
section. There is no biometric prompt: the key is protected by the keychain and the
device lock, so anyone who can unlock the device can read it. And the app logs nothing —
there is no log statement anywhere in it — so a crash report from the OS cannot carry
your key.

## 10. Changes to this policy

If this policy changes, the "Last updated" date at the top changes with it, and the new
version is published at the URL recorded in the app's App Store Connect listing before
the app is updated. Material changes will be described in the app's release notes.

## 11. Contact

Questions about this policy: **makan.midyaty@gmail.com**

This app is provided as-is, with no warranty. See `terms-of-service.md`, which is
incorporated here by reference.
