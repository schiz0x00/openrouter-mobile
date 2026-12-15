# Android permissions audit

**Method: not a read of the config — an actual `expo prebuild --platform android` run** in a
throwaway copy of the project, and the resulting merged `android/app/src/main/AndroidManifest.xml`
read directly. Every permission claim below is what Gradle will actually merge, not what a manifest
looks like in theory. Run on 2026-09-28 against `app.json` as it stands, Expo SDK 57.0.25,
React Native 0.86.3.

Per the task's constraints, `app.json` and `eas.json` were not modified **at the time of the
original audit**. The recommended change has since been applied — see §9.

---

## 1. Headline answer

> **The app needs no runtime permission prompts at all. None. Zero.**

`INTERNET` and `VIBRATE` are both **normal**-protection-level permissions: the system grants them
at install time, they never appear in the dangerous-permission list, and `requestPermissions` is
never called. There is no camera, no location, no contacts, no storage, no microphone, no
notifications, no background, no overlay.

**But the build as configured today declares three permissions it does not use** — including one
that Google Play classifies as a *restricted* permission, which is enough on its own to push the
release into a review that takes weeks. Fix it before the first upload. Section 4.

---

## 2. What the build actually declares

Verbatim from the prebuild output:

```xml
<manifest xmlns:android="http://schemas.android.com/apk/res/android" xmlns:tools="...">
  <uses-permission android:name="android.permission.INTERNET"/>
  <uses-permission android:name="android.permission.READ_EXTERNAL_STORAGE"  android:maxSdkVersion="32" tools:replace="android:maxSdkVersion"/>
  <uses-permission android:name="android.permission.SYSTEM_ALERT_WINDOW"/>
  <uses-permission android:name="android.permission.VIBRATE"/>
  <uses-permission android:name="android.permission.WRITE_EXTERNAL_STORAGE" android:maxSdkVersion="32" tools:replace="android:maxSdkVersion"/>

  <queries>
    <intent>
      <action android:name="android.intent.action.VIEW"/>
      <category android:name="android.intent.category.BROWSABLE"/>
      <data android:scheme="https"/>
    </intent>
  </queries>
  ...
</manifest>
```

| # | Permission | Level | Needed? | Verdict |
|---|---|---|---|---|
| 1 | `INTERNET` | normal | **Yes** | **Keep** — automatic, granted at install, not user-visible |
| 2 | `READ_EXTERNAL_STORAGE` (maxSdk 32) | dangerous | No | **Remove** |
| 3 | `SYSTEM_ALERT_WINDOW` | signature\|special\|appop → **restricted** | No | **Remove — highest risk item** |
| 4 | `VIBRATE` | normal | **Yes** | **Keep** — `expo-haptics` is imported and used |
| 5 | `WRITE_EXTERNAL_STORAGE` (maxSdk 32) | dangerous | No | **Remove** |

There is also a `<queries>` block for `https` VIEW intents, which is what lets `Linking.openURL`
resolve a browser. That is not a permission and needs no declaration. It is correct: the app opens
`openrouter.ai` links, and package visibility on API 30+ would otherwise hide the browser.

---

## 3. Justification, permission by permission

### `INTERNET` — keep
Added automatically by Expo's manifest plugin. The app's entire function is HTTPS calls to
`https://openrouter.ai/api/v1` (`src/lib/api/client.ts:20`). Not user-visible, not promptable, and
explicitly out of scope for the Data safety "collection" definitions only in the sense that
declarations are about data, not permissions. Nothing to declare for it.

### `VIBRATE` — keep
Sourced from `expo-haptics` (`node_modules/expo-haptics/android/src/main/AndroidManifest.xml`).
`expo-haptics` **is** imported and used: `src/theme/ThemeProvider.tsx:2`. It is a **normal**
permission, granted at install, never prompted, and Play does not require a declaration for it.
Removing it would break the haptics feedback and cost nothing to keep.

### `READ_EXTERNAL_STORAGE` / `WRITE_EXTERNAL_STORAGE` — remove
Two independent sources, both unnecessary:

1. **Expo's own template injects them.** `@expo/config-plugins/build/plugins/withAndroidBaseMods.js`
   writes a hard-coded block into the main manifest, wrapped in a comment that says
   *"OPTIONAL PERMISSIONS, REMOVE WHATEVER YOU DO NOT NEED"*. They are on by default for every
   Expo app and are almost never audited until now.
2. **`expo-image` adds `READ_EXTERNAL_STORAGE` again**, via its Glide configuration
   (`node_modules/expo-image/android/src/main/AndroidManifest.xml`).

They are capped at `maxSdkVersion="32"`, so on API 33+ devices they grant nothing at runtime. That
is not the point: they still appear in the merged manifest, still show up in `aapt dump
permissions`, still appear on the store listing, and — critically — **`READ_EXTERNAL_STORAGE` is a
Dangerous permission, so Play's Permissions Declaration logic looks at the manifest, not at the
`maxSdkVersion` cap.** "We only declare it for API ≤ 32" is not a defence a reviewer will accept.

**The app never touches the filesystem outside its own sandbox.** `grep` across `src/` shows no
`expo-file-system`, no `expo-image-picker`, no `FileSystem`, no `MediaLibrary`, no `Sharing` import.
The only on-device writes are `expo-secure-store` (Keystore-backed `SharedPreferences`) and
AsyncStorage (the app's own SQLite database) — neither is governed by external-storage permissions,
and neither is backed up as a credential thanks to the exclusion rules in `app.json`'s
`configureAndroidBackup: true`.

### `SYSTEM_ALERT_WINDOW` — remove, and treat this as the priority

This one is the reason to do the audit at all.

- **It is a *special* permission.** Play's *Permissions and APIs that Access Sensitive Information*
  policy classifies special permissions as **restricted permissions**. Restricted permissions are
  personal and sensitive user data, require justification, and require the user to be directed to
  the system settings page rather than granted in-app. `SYSTEM_ALERT_WINDOW` — "draw over other
  apps" — is the permission most associated with overlay attacks and tapjacking, so it attracts
  scrutiny out of proportion to its technical role.
- **The app does not need it.** It was injected by the same Expo template block as the storage
  permissions. It is genuinely required only by the React Native **debug** build for the dev-menu
  overlay — and Expo's own template already declares it in `android/app/src/debug/AndroidManifest.xml`
  for exactly that reason. Its presence in `src/main` is a template artefact, not a requirement.
  Confirm with `aapt2 dump permissions app-release.apk` after the first release build; it should
  be absent once blocked.
- **The cost of leaving it in is measured in weeks.** Play's help is explicit: if a release's
  bundle requests a permission requiring a declaration, *"You cannot publish any changes to your
  app, including changes to your Store Presence … until you address this alert."* The Permissions
  Declaration Form additionally requires core-functionality checkboxes, reviewer instructions,
  and a **video demonstration**, with a review that *"may require up to several weeks to process."*
  For an app that needs no permission in the first place, that is an entirely self-inflicted delay.

---

## 4. The fix

`expo-secure-store`'s config plugin adds **no permissions** — verified by reading
`node_modules/expo-secure-store/plugin/build/withSecureStore.js`. It writes only
`NSFaceIDUsageDescription` (iOS) and the two Android backup-rule XML references. So there is nothing
to turn off there; no manifest permission is being added by the credential store, and storing a key
in the Keystore genuinely needs no permission.

Everything you need is Expo's `android.blockedPermissions`. Add to `app.json` (for whoever owns it):

```jsonc
"android": {
  "package": "github.schiz0x00.openrouter",
  // … existing adaptiveIcon / edgeToEdgeEnabled entries …
  "blockedPermissions": [
    "android.permission.SYSTEM_ALERT_WINDOW",
    "android.permission.READ_EXTERNAL_STORAGE",
    "android.permission.WRITE_EXTERNAL_STORAGE"
  ]
}
```

**Verified by re-running prebuild with exactly this block.** The merged manifest becomes:

```xml
<uses-permission android:name="android.permission.INTERNET"/>
<uses-permission android:name="android.permission.READ_EXTERNAL_STORAGE"  tools:node="remove"/>
<uses-permission android:name="android.permission.SYSTEM_ALERT_WINDOW"       tools:node="remove"/>
<uses-permission android:name="android.permission.VIBRATE"/>
<uses-permission android:name="android.permission.WRITE_EXTERNAL_STORAGE" tools:node="remove"/>
```

`tools:node="remove"` is a manifest-merge directive: the permissions are gone from the final merged
manifest that ships inside the AAB. Only `INTERNET` and `VIBRATE` remain.

### The one-liner to check it after the first real build
```bash
npx expo prebuild --platform android --clean
unzip -p app/build/outputs/bundle/release/app-release.aab base/manifest/AndroidManifest.xml
```
or, on an APK: `aapt2 dump permissions app-release.apk`. Expect exactly `INTERNET` and `VIBRATE`.

---

## 5. The other clean-up: unused native modules

`expo prebuild` autolinks **23 native modules**. Several are declared in `package.json` and
autolinked into the binary, but **imported nowhere in `src/`**:

| Package | Imported? | Consequence |
|---|---|---|
| `expo-image` | **No** | Pulls in Glide → `READ_EXTERNAL_STORAGE` + `ACCESS_NETWORK_STATE`. Also ships native image-decoding code the app never calls. |
| `expo-device` | **No** | Ships device-identifier APIs. The app never reads a device or advertising ID — which is what keeps `Device or other IDs` out of the Data safety form. Removing it makes that structurally guaranteed rather than merely true. |
| `@react-native-community/netinfo` | **No** | Declared in `package.json`; contributed **no** permission to the merged manifest, but it is dead weight and its `ACCESS_WIFI_STATE` declaration is one dependency bump away from mattering. |
| `expo-web-browser` | No | Kept deliberately — it is a listed config plugin in `app.json`, and `Connect`/`Settings` link out via `Linking.openURL` rather than an in-app browser. Harmless. |
| `expo-linear-gradient` | No | No permission impact. |
| `expo-font`, `expo-linking`, `expo-system-ui` | transitively | Used by `expo-router`, `@expo/vector-icons` and the splash screen. Keep. |

Removing `expo-image` and `expo-device` from `package.json` is a one-line change each and is worth
doing on principle — it shrinks the binary and removes a class of SDK that the Play Data safety
policy makes you responsible for (*"It's your responsibility to ensure that any such code used in
your app is compliant"*). It is not required for the manifest to come out clean once
`blockedPermissions` is set, because `blockedPermissions` wins at merge time either way.

Note `expo-device` is *not* the reason `Device or other IDs` is absent — that type is absent
because the app has no `expo-device` import and therefore never calls a device-identifier API. The
`Device` object existing in the bundle is harmless; calling it is not. The app does not.

---

## 6. Android configuration review (adjacent to permissions)

Two things surfaced during the prebuild that belong in the same review.

### Target API level — already compliant
**Expo SDK 57 defaults `targetSdkVersion = 36`.** Verified in
`expo-modules-core/expo-module-gradle-plugin/src/main/kotlin/expo/modules/plugin/ProjectConfiguration.kt`:

```kotlin
compileSdk = rootProject.extra.safeGet("compileSdkVersion") ?: logger.warnIfNotDefined("compileSdkVersion", 36),
minSdk     = rootProject.extra.safeGet("minSdkVersion")     ?: logger.warnIfNotDefined("minSdkVersion", 24),
targetSdk  = rootProject.extra.safeGet("targetSdkVersion")  ?: logger.warnIfNotDefined("targetSdkVersion", 36)
```

The generated `android/app/build.gradle` reads `targetSdkVersion` from `rootProject.ext` and does
not pin it, so it takes that default: **Android 16 / API 36**, which is exactly what Play requires.

Per Google's current policy, from **31 August 2026** — already in force, today is 28 September 2026 —
*"New apps and app updates must target Android 16 (API level 36) or higher to be submitted to
Google Play."* The extension deadline is 1 November 2026. **The app is compliant today with no
change.** Existing apps must also target API 35+ to stay available to new users on newer devices,
which this does.

Recommendation: pin it explicitly with `expo-build-properties` (`android.targetSdkVersion: 36`) so
a future SDK bump cannot silently move you off the required level and so the number is visible in
`app.json` rather than implied by a transitive default. This is hardening, not a fix.

### `edgeToEdgeEnabled` is a no-op
Prebuild warns:

```
» android: EDGE_TO_EDGE_PLUGIN: `edgeToEdgeEnabled` customization is no longer available
  — Android 16 makes edge-to-edge mandatory. Remove the `edgeToEdgeEnabled` entry from
  your app.json/app.config.js.
```

`app.json` still carries `"edgeToEdgeEnabled": true` under `android`. It is now inert and is
generating build noise. Whoever owns `app.json` should delete the key.

### `predictiveBackGestureEnabled` and the custom scheme
`"predictiveBackGestureEnabled": true` is fine and supported. The `github.schiz0x00.openrouter://` scheme
in the manifest comes from the `expo-router` plugin and is inert today — the PKCE flow that would
need a callback URL is deliberately not wired to any UI (`src/lib/auth/pkce.ts` documents this at
length). Harmless, but it is a registered deep link that resolves to a screen with no handler;
consider whether you want it at all.

The scheme is bundle-scoped (the same string as the bundle/package ids), not the bare brand name —
any app could claim `openrouter://`, and iOS hands a contested scheme to one claimant with no
chooser. Be precise about what that buys: **collision-odds reduction only, not proof of
ownership.** Any string scheme remains claimable by any other app; nothing about
`github.schiz0x00.openrouter://` verifies that this app is its owner.

The durable fix is a human/ops step, not a config edit that can be made blind: once a domain this
project controls can serve `/.well-known/apple-app-site-association` and
`/.well-known/assetlinks.json` for `github.schiz0x00.openrouter`, add `ios.associatedDomains:
['applinks:<domain>']` and an auto-verified Android `intentFilters` entry (VIEW / BROWSABLE /
DEFAULT for `https://<domain>`, limited to the `/connect` return path), then switch the
(currently unwired) PKCE `callback_url` in `src/lib/auth/pkce.ts` to that universal link. Until
that domain exists, do not document the custom scheme as ownership — see the matching pin and
comment in `src/__tests__/app-config.test.ts`.

---

## 7. Runtime permission prompts — the direct answer

**No. The app should not display a single runtime permission prompt, and it currently does not.**

Runtime prompts exist only for *dangerous* permissions (protection level `dangerous`): location,
camera, microphone, contacts, SMS/call log, storage, and media. After the fix in §4, the app
requests **none** of them. `INTERNET` and `VIBRATE` are `normal` and are granted silently at
install.

This matters beyond tidiness. Play's User Data policy requires a *prominent in-app disclosure*
immediately before requesting any sensitive permission, and the Permissions Declaration Form
triggers on restricted permissions alone. Requesting nothing removes an entire category of
pre-submission friction, and it is the single strongest signal to a reviewer that the app is
honest about what it touches. The app's Connect screen already carries the right prominent
disclosure for the *credential*, which is where the disclosure obligation actually lives.

---

## 8. Checklist before the first upload

**Applied on 2026-09-28** — see §9. **Still to do, because they need a real build:**

- [x] `android.blockedPermissions` added to `app.json` with the three permissions in §4.
- [x] The inert `edgeToEdgeEnabled` key removed from `app.json` (it made every prebuild warn).
- [ ] Re-run `npx expo prebuild --platform android --clean`.
- [ ] Confirm the merged manifest declares only `INTERNET` and `VIBRATE`.
- [ ] Build a release AAB and re-check with `aapt2 dump permissions` — not just the prebuild
      output, since the merge can differ.
- [ ] Remove `expo-image` and `expo-device` from `package.json` (optional but advisable).
- [ ] Confirm no Permissions Declaration Form appears under App content. If it does, do **not**
      submit it — something is still requesting a permission and should be removed first.
- [ ] Confirm `Settings → App content` shows no newly-requested permission alert.

---

## 9. What was applied, and what still has to be re-verified

**Applied to `app.json` on 2026-09-28, during the release-readiness pass:**

1. **`android.blockedPermissions`** now carries the three permissions from §4:

   ```json
   "blockedPermissions": [
     "android.permission.SYSTEM_ALERT_WINDOW",
     "android.permission.READ_EXTERNAL_STORAGE",
     "android.permission.WRITE_EXTERNAL_STORAGE"
   ]
   ```

   Verified against the resolved prebuild config
   (`npx expo config --type prebuild --json` → `.android.blockedPermissions` returns all
   three). **`tools:node="remove"` is emitted by the manifest merge, not by the config, so
   the merged manifest itself has NOT been re-inspected since the change.** The prebuild
   run in the original audit is what verified the merge behaviour; re-run it.

2. **`edgeToEdgeEnabled` removed.** Android 16 makes edge-to-edge mandatory and Expo's
   plugin now warns on every prebuild that the customization is gone. Leaving a key the
   platform has deprecated in place means a permanent build warning that trains people to
   ignore build warnings.

3. **`expo-secure-store`'s `faceIDPermission` set to `false`.** Not a permission change,
   but it was the last thing putting a string in the built Info.plist that described a
   capability the app does not have — the app never passes `requireAuthentication`, so it
   never shows a Face ID prompt. Verified: `.ios.infoPlist` now contains only
   `ITSAppUsesNonExemptEncryption`.

**Deliberately not done:** removing `expo-image` and `expo-device` from `package.json`.
Both are confirmed unimported anywhere in `src/`, and both are worth removing on principle
— `expo-image` is one of the two sources of the storage permissions, and `expo-device`
ships device-identifier APIs. But a dependency removal needs a fresh install and a fresh
native re-verification, which cannot be completed and re-validated in the same pass as the
config work. With `blockedPermissions` set, neither affects the shipped manifest. Do it as
its own change, with its own prebuild and build check.

**Still to verify, and it all needs a real build:**

- [ ] `npx expo prebuild --platform android --clean` → merged manifest declares only
      `INTERNET` and `VIBRATE`.
- [ ] `aapt2 dump permissions` on the release APK, or
      `unzip -p app/build/outputs/bundle/release/app-release.aab base/manifest/AndroidManifest.xml`.
- [ ] No Permissions Declaration Form under Play Console → App content.

---

## Sources

Retrieved 2026-09-28 by direct HTTP, plus a local `expo prebuild` run.

- Target API level requirement (Android 16 / API 36 from 31 Aug 2026) —
  <https://developer.android.com/google/play/requirements/target-sdk>
- Permissions and APIs that Access Sensitive Information — restricted permissions, `SYSTEM_ALERT_WINDOW`
  as a special permission — <https://support.google.com/googleplay/android-developer/answer/16558241>
- Declare permissions for your app — Permissions Declaration Form, video requirement, weeks-long
  review, publication block — <https://support.google.com/googleplay/android-developer/answer/9214102>
- App content declarations — <https://support.google.com/googleplay/android-developer/answer/9859455>
- User Data policy — <https://support.google.com/googleplay/android-developer/answer/10144311>
- Local: `node_modules/@expo/config-plugins/build/plugins/withAndroidBaseMods.js` (template permission
  block), `node_modules/expo-secure-store/plugin/build/withSecureStore.js` (adds no permissions),
  `node_modules/expo-haptics/android/src/main/AndroidManifest.xml`,
  `node_modules/expo-image/android/src/main/AndroidManifest.xml`,
  `node_modules/expo-modules-core/.../ProjectConfiguration.kt` (SDK 36 default)
