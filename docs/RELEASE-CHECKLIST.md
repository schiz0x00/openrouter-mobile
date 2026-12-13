# Release checklist — OpenRouter Mobile

Everything a developer must do before submitting `1.0.0` to the App Store and Google Play,
and everything that cannot be verified from this repository without an account, a domain
or a device.

Read this alongside:

- `app-store/app-store-review-notes.md` — the endpoint/tier matrix and the "Notes for
  Review" text to paste into App Store Connect
- `app-store/privacy-nutrition-label.md` — the literal App Privacy answers
- `app-store/play-data-safety.md` — the literal Play Data safety answers
- `app-store/play-store-listing.md` — the literal Play listing copy
- `app-store/play-content-rating.md` — the IARC answers and target audience
- `app-store/privacy-policy.md`, `app-store/terms-of-service.md` — the documents to publish
- `docs/PERFORMANCE.md` — the performance pass

**The four compliance documents now tell one story.** They did not during the release pass:
the Apple label answered "No data collected" while the Play Data safety form answered
"Collected: Yes, Shared: Yes" for the same build. The Apple label was changed to match the
conservative reading. If you change the network behaviour, re-answer all four together.

---

## 0. Where the build stands today

Run all five, in this order, from the repository root:

```bash
pnpm exec tsc --noEmit                  # clean
pnpm exec eslint .                      # clean (whole repo, not just src/)
pnpm exec jest                          # all suites green
pnpm exec prettier --check .            # clean
pnpm exec expo export --platform web    # exit 0; it prints the static route list
```

`pnpm validate` runs the first four through the package scripts and is the gate to run
before every build.

(The test command's expected output used to be written here as a count — "10 suites, 144
tests" — which was true once and then wrong, and every reader of a stale count has to
decide whether the *count* is wrong or the *run* is. Nothing gates on the number, so it is
not printed: green is the property, and the command says so itself.)

---

## 1. Accounts, identities and identifiers

- [ ] **Apple Developer Program membership** ($99/yr). Nothing in this repository can be
      submitted without it. Personal vs Organisation is a business decision, not a
      technical one — but see §6 on the bundle identifier before you pick.
- [ ] **Google Play Console developer account** ($25 one-off). **A new personal account
      must publish to the internal testing track first**, with a closed test of at least 12
      testers opted in for 14 days, before it can publish to production. Budget that wall
      clock. `eas.json` already submits to `internal` for this reason.
- [ ] **EAS project id** — `eas init`. `eas build` will create one interactively on first
      run if you skip it.
- [ ] **EAS `production` environment variables** (from `eas.json`'s `submit` profile):

  ```bash
  eas env:create --environment production --name APPLE_ID      --value you@example.com
  eas env:create --environment production --name ASC_APP_ID    --value 1234567890
  eas env:create --environment production --name APPLE_TEAM_ID --value ABCDE12345
  ```

  `ASC_APP_ID` is the numeric **Apple ID** from App Store Connect → your app → App
  Information → General Information. It is *not* the bundle id. `APPLE_TEAM_ID` is on
  developer.apple.com → Membership. These are shell-variable references in `eas.json`, not
  literals, and `.env*` / `*.xcconfig` are gitignored, so nothing secret is in the repo.
- [ ] **App Store Connect record** for `ai.openrouter.mobile`, created before the first
      build so `eas submit` has an `ascAppId` to point at.
- [ ] **Google Play app record** for `ai.openrouter.mobile`, created before the first
      `app-bundle` upload.

## 2. The domain — the top blocker

Nothing below can be produced without a domain and a static host.

- [ ] **Choose a domain and a host.** GitHub Pages or Netlify is enough.
- [ ] **Publish the privacy policy** at a stable HTTPS URL, e.g.
      `https://<domain>/privacy`. Content: `app-store/privacy-policy.md`, verbatim or
      trimmed of its markdown table headers. It must be reachable **without a login**.
- [ ] **Publish the terms of service** at `https://<domain>/terms`, from
      `app-store/terms-of-service.md`.
- [ ] **Enter the privacy policy URL** in App Store Connect → App Privacy, **and** in the
      Play Console → App content → App privacy. Both stores require one; Play requires it
      even for apps that access no personal data.
- [ ] **Enter the terms URL** in App Store Connect → App Information → App Review
      Information → Terms of Service.
- [ ] **Point the in-app links at both, in the app itself.** Guideline 5.1.1(i) wants the
      policy reachable *inside* the app, and a reviewer who cannot find it will ask. The
      code is already in place: Settings → **LEGAL** (`src/app/(tabs)/settings.tsx`) shows
      Privacy policy / Terms of service rows opening the hosted URLs once `LEGAL_DOMAIN`
      in `src/lib/legal.ts` is set, and until then a "Privacy & terms — shown in app" row
      expanding `DATA_SUMMARY` in-app — never a dead link. What remains is publishing the
      documents above and setting `LEGAL_DOMAIN`. The Play store listing, in contrast,
      needs the URL in the listing only; no in-app link is required there.
- [ ] **The URLs must not change between submissions.** Re-pointing a policy URL after
      review has seen it is how listings get pulled.

## 3. Signing and credentials

- [ ] **iOS**: let EAS manage signing. `eas build -p ios --profile production` creates the
      distribution certificate and the App Store provisioning profile on first run. No
      `.p12` or `.mobileprovision` should ever land in this repository — `.gitignore` already
      blocks them.
- [ ] **Android**: generate an upload keystore (`keytool -genkey -v -keystore upload.jks`)
      and register it with EAS (`eas credentials`). **Back the `.jks` and its passwords up
      somewhere that is not this laptop.** Play Console → Setup → App signing generates
      the *app signing* key, which is separate from yours and which you do not control;
      enabling Google Play App Signing is strongly recommended.
- [ ] **Never commit** the keystore, its passwords, `.env` files, or `*.xcconfig`.

## 4. Builds and upload

```bash
eas build -p ios     --profile production
eas build -p android --profile production
eas submit --platform ios     --profile production
eas submit --platform android --profile production
```

- [ ] `production` sets `autoIncrement: true`, so EAS assigns `ios.buildNumber` and
      `android.versionCode`. Confirm both advanced and re-run if a build is rejected for a
      duplicate.
- [ ] `production` builds an `.aab` for Android, not an `.apk`.
- [ ] **iOS build number vs. marketing version**: `1.0.0` in `app.json` is the marketing
      version; the build number must strictly increase on every upload.
- [ ] After the iOS upload, **wait for the required-reason API email from Apple.** A missing
      or under-declared `PrivacyInfo.xcprivacy` is a rejection, and Apple tells you which
      reasons are missing within minutes of a TestFlight upload. That email is the fastest
      confirmation that the manifest shipped.

### Confirm the Android manifest requests nothing

`app.json` sets `android.blockedPermissions` for `SYSTEM_ALERT_WINDOW`,
`READ_EXTERNAL_STORAGE`, `READ_MEDIA_IMAGES` and `WRITE_EXTERNAL_STORAGE` — permissions
Expo's own template and `expo-image` inject and the app never uses. `SYSTEM_ALERT_WINDOW`
is a Play *restricted* permission, and one of them is enough to trigger a Permissions
Declaration review measured in weeks.

The **release merged manifest** was re-verified on 2026-12-13
(`android/app/build/intermediates/merged_manifest/release/processReleaseMainManifest/AndroidManifest.xml`).
It declares exactly: `INTERNET`, `VIBRATE`, `ACCESS_NETWORK_STATE`, `ACCESS_WIFI_STATE`,
`DETECT_SCREEN_CAPTURE` (minSdk 34), `USE_BIOMETRIC`, `USE_FINGERPRINT`, and the app's own
signature-level `DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION`. All are normal/install-time
permissions; none prompts at runtime, and the blocked four above are absent. The full
list, with the biometric caveat (library-declared, never prompted by the app), is in
`app-store/play-data-safety.md` §1.

```bash
npx expo prebuild -p android --clean
# expect the merged AndroidManifest.xml to declare the eight permissions listed above
aapt2 dump permissions app/build/outputs/apk/release/app-release.apk
# or, on the AAB:
unzip -p app/build/outputs/bundle/release/app-release.aab base/manifest/AndroidManifest.xml
```

Expect exactly that list. If anything else appears, fix it before uploading —
**do not submit a Permissions Declaration Form**; the answer to a permission the app does
not need is to remove the request, not to justify it.

### Confirming the privacy manifest actually reached the bundle

`assets/PrivacyInfo.xcprivacy` on its own does nothing. `plugins/withPrivacyManifest.js`
copies it into the iOS target at prebuild time, and it **throws at prebuild** if the file
is missing, unparseable, or has lost one of the four required-reason categories. To confirm
end to end:

```bash
npx expo prebuild -p ios --clean

find ios -name PrivacyInfo.xcprivacy -maxdepth 2 || echo "MISSING app-level manifest"
grep -c "PrivacyInfo.xcprivacy in Resources" ios/*.xcodeproj/project.pbxproj    # must be >= 1
find ios -name PrivacyInfo.xcprivacy -maxdepth 2 -exec plutil -lint {} \;       # must be OK
```

The expected paths are `ios/OpenRouterMobile/PrivacyInfo.xcprivacy` and
`ios/OpenRouterMobile.xcodeproj/project.pbxproj` — Expo derives the target directory from
`sanitizedName(expo.name)`, so **"OpenRouter Mobile" becomes `OpenRouterMobile`**. The
globs above are written not to depend on that, because getting it wrong produces a
misleading "MISSING app-level manifest" on a perfectly good build.

The `project.pbxproj` grep must find the entry in the Resources **build phase**, not merely
on disk. The plugin's category assertion means a prebuild failure is loud rather than a
rejection three hours later. Then, after a real build:

```bash
unzip -l <archive>/Products/Applications/OpenRouter.app | grep PrivacyInfo
```

- [ ] **Also confirm the Info.plist.** `expo-secure-store` emits an
      `NSFaceIDUsageDescription` by default. `app.json` sets `"faceIDPermission": false`,
      which makes the plugin *delete* the key, because the app never requests a biometric
      prompt. Verify:

      ```bash
      npx expo config --type prebuild --json | jq '.ios.infoPlist'
      # expected: { "ITSAppUsesNonExemptEncryption": false }
      ```

## 5. App Store Connect fields

- [ ] **App name** — `OpenRouter Mobile` (from `app.json`). 30-character limit.
- [ ] **Subtitle**, **promotional text**, **description**, **keywords**, **primary
      category**. Category recommendation: **Business** (Finance is defensible for a spend
      dashboard; it is a judgement call, not a fact).
- [ ] **Age rating: 4+.** No user-generated content, no unrestricted web access, no
      gambling, no user-to-user interaction. This is *not* in tension with Play's "18 and
      over" target audience: those are two different questions, and the difference is
      deliberate — iOS asks what the content is, Play asks who you are selling to.
- [ ] **Screenshots — required, and none exist.** The app has no captures in this
      repository. Shoot the five tab screens on a real device at the store's required
      device sizes. iOS 6.9" and 6.5" for iPhone; Android needs the phone set Play lists.
      Lead with Overview, Usage, Models, Keys, Settings.
- [ ] **Support URL** and **marketing URL** — both need the domain from §2.
- [ ] **App Privacy** — transcribe `app-store/privacy-nutrition-label.md` verbatim:
      *Collects data: Yes · Identifiers → User ID · App Functionality · Linked: Yes ·
      Tracking: No · Tracking domains: No · Kids: No · Sign in with Apple: No ·
      Account creation: No · ATT prompt: No.*
- [ ] **Demo account: leave every field empty.** The app has no account to give. Say so in
      the notes rather than inventing credentials.
- [ ] **App Review Information → Contact**: first name, last name, phone. Email is already
      in the notes file.
- [ ] **App Review Information → Notes for Review**: section 8 of
      `app-store-review-notes.md`, with `<PRIVACY_POLICY_URL>` replaced by the real URL
      from §2. **Read it once more before pasting** — the copy-paste text names the request
      log's absence and the in-app wipe, and both statements must still be true.
- [ ] **Export compliance**: already answered in `app.json`
      (`ITSAppUsesNonExemptEncryption: false`). No document needed.
- [ ] **Encryption / banking / health / kids declarations**: all **No**.
- [ ] **App Store Connect → App Information → Age Rating** and the **content rights**
      declarations: confirm you hold the rights to everything submitted. The app does not
      ship OpenRouter's logo, which is the relevant part.

## 6. Google Play Console fields

- [ ] **App name**: `OpenRouter: AI Spend & Keys` (27/30). If review challenges the
      brand, fall back to `OpenRouter Companion` (20/30). **Do not use "Official", and do
      not remove the "Unofficial" disclaimer from the descriptions** — Play's
      Deceptive Behavior policy is explicit about impersonation and the app is not
      affiliated.
- [ ] **Short description**: `Unofficial client for your OpenRouter balance, spend, models
      and API keys.` (74/80).
- [ ] **Full description**: the block in `app-store/play-store-listing.md`, currently
      **3,963 characters** against Google's 4,000 limit (re-counted 2026-12-13 after the
      logo-host privacy disclosure was added). **Re-count after any edit** — the
      limit counts full- and half-width characters alike.
- [ ] **App content → Data safety**: `play-data-safety.md` — *Collects: Yes · Shared:
      Yes · Personal info → User IDs · App functionality · Required · Encrypted in
      transit: Yes · Deletion request mechanism: No · Families: No · MASA: No · UPI: No*,
      with **OpenRouter named as the third party it is shared with**. Nothing else ticked.
- [ ] **App content → Target audience and content**: `play-content-rating.md`. Select
      **18 and over**. The IARC questionnaire is not quoted verbatim in that file because
      `globalratings.com` was returning Cloudflare 526 on 2026-09-28 — **open the live
      questionnaire and match each answer to the question actually on screen.**
- [ ] **Ads: No · In-app purchases: No · App access: all functionality available without
      special access** · Government app: No · News app: No · COVID app: No.
- [ ] **Store listing assets**: 512×512 icon (do not use the OpenRouter logo), 1024×500
      feature graphic, at least 2 phone screenshots (4 is better), 1080×1920 or larger,
      with the 16:9 corner mask applied. Show real redacted data — a wireframe reads as
      unfinished.
- [ ] **Privacy policy URL** in the listing, plus the "external marketing" and privacy
      links in the store-presence page.
- [ ] **Target API level**: Play's current requirement. Expo SDK 57 ships well past it;
      confirm in the uploaded bundle's manifest rather than assuming.

### The bundle identifier — decide this *before* the first upload

`app.json` sets `ai.openrouter.mobile` for both platforms. That is reverse-DNS under a
domain (`openrouter.ai`) the publisher does not own. It is not a violation, and
third-party clients are legitimate and common — but Play ties app identity to that
namespace and a reviewer comparing it to the real brand will notice.

**Changing it before the first publication is free. After publication it is impossible**
without publishing a new app under a new id, with a new listing and a new install
experience for every existing user. If you do not control `openrouter.ai`, choose an
identifier you do control now, and change both `ios.bundleIdentifier` and
`android.package` in `app.json` in the same commit.

## 7. Verification that cannot be done from this repository

These are not risks to accept; they are checks that require something this repo does not
have. Do every one of them.

- [ ] **A real iOS device.** VoiceOver, Dynamic Type at the largest size, Reduce Motion on
      and off, dark and light, and the real Keychain. The automated suite cannot mount a
      single chart component — `docs/PERFORMANCE.md` §5 explains why, and the charts are
      the highest-risk render code in the app.
- [ ] **A real Android device.** Same list, plus the Keystore-backed
      `WHEN_UNLOCKED_THIS_DEVICE_ONLY` behaviour, and confirmation that the entry really is
      excluded from backup (restore onto a second device and confirm the key is absent).
- [ ] **A real OpenRouter account with a Management key.** Roughly half the app is
      unreachable without one: balance, the 30-day rollup, the whole Usage tab, the Keys
      tab, and key create/edit/delete. Every number on those screens has been computed and
      formatted but never seen against live data.
- [ ] **A real account with spend in it.** The null-rendering rules, the
      `metadata.truncated` notice, the `is_rate` averaging, and the uncapped-key warning
      only fire against data. A fresh account is genuinely empty and will not exercise
      them.
- [ ] **A generation id.** `/generation/[id]` is reachable only with an id. Make a request
      through OpenRouter, take the `gen-…` id, and walk the screen — including the
      "logging was off" branch for stored content, which needs a second request made with
      Input & Output Logging disabled.
- [ ] **The release build, not the dev server.** `expo export --platform web` proves the
      bundle builds; it proves nothing about the native artifact. Run the `.ipa` and the
      `.aab` on a device before submitting. **`npx expo prebuild -p ios --clean` was not
      run during the release pass** — it is destructive to an existing `ios/` directory,
      which is gitignored and therefore easy to lose silently. Everything in §4 that
      depends on it is unverified from here.
- [ ] **The upload itself.** Neither store validates the privacy manifest, the
      credentials, or the listing copy until the build is uploaded. The Apple
      required-reason email is the fastest real signal you will get.
- [ ] **Store review.** Unverifiable by definition. Mitigate with the notes in §5, not
      with a cleaner-looking app.

## 8. A final read before you submit

- [ ] The full description does not promise anything the app cannot do. **It did once** —
      an earlier draft advertised an "Activity log — individual requests, with cost and
      status per call", and OpenRouter has no endpoint that lists requests. It has been
      removed and replaced with a "What this app cannot do" section. If you edit the
      listing, check that section still matches the app.
- [ ] The Apple label, the Play Data safety form, the rating questionnaire, the privacy
      policy and the review notes all say the same thing about collection.
- [ ] `app-store/*.md` still matches the code. Those files quote line numbers; they drift.
      The evidence tables were re-verified during the release pass, and the ones that
      still carry a line number are the ones worth re-checking after any change to
      `client.ts`, `vault.ts` or `ThemeProvider.tsx`.
- [ ] `docs/RELEASE-CHECKLIST.md` has been updated with what you actually did.

## 9. After the first submission

- [ ] Keep the domain and the policy URLs alive **for the life of the app**. They are a
      standing obligation, not a launch chore.
- [ ] Re-answer the store data-safety forms whenever the app's network behaviour changes.
      Both are standing declarations and both stores treat drift as a policy violation.
- [ ] The privacy manifest is a **standing** declaration, not a one-time upload. If a
      dependency is added that touches a required-reason API, `assets/PrivacyInfo.xcprivacy`
      must gain the category and reason, and the header's audit must be redone.
- [ ] Version `1.1.0` upward, never downward. `autoIncrement` handles the build number.
