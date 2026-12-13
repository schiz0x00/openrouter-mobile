# OpenRouter Mobile

A native-feeling Expo client for [OpenRouter](https://openrouter.ai) — credits, spend, per-model
analytics, key management and the model catalog, built to talk to OpenRouter's public API directly
with no backend of its own.

Built on **Expo SDK 57 / React Native 0.86.3 / React 19.2**, expo-router with native iOS 26 tabs,
TanStack Query, Zustand, zod, Reanimated 4 and react-native-svg.

```bash
pnpm install
pnpm start          # Expo dev server
pnpm ios            # or: pnpm android / pnpm web
pnpm validate       # typecheck + lint + test + format check
```

---

## Read this before you connect a key

OpenRouter has **two credential classes, and they are not a subset relationship**:

| | Regular inference key | Management key |
|---|---|---|
| Prefix | `sk-or-v1-…` | `sk-or-v1-…` |
| Runs completions | **Yes** | **No** — explicitly blocked |
| `GET /key` (own usage, limits) | Yes | Yes |
| `GET /credits` (account balance) | **No** (403) | Yes |
| `/activity`, `/analytics/*` | **No** (403) | Yes |
| `/keys` create / edit / delete | **No** (403) | Yes |

A regular key **cannot see your account balance** — only its own usage and limits. This is the
single most important constraint in the app's design, and it is why screens are gated on the
credential in hand rather than assuming a full dataset. Connect a Management key and the analytics
unlock; connect a regular key and the app shows per-key spend and the public catalog, and says
plainly why the rest is empty.

A Management key is a full account-admin credential: it can mint and delete every key on the
account. That is why the app says so before accepting one, and why the app never ships one — you
supply your own, on your own device.

### Where your key lives

- **iOS** — Keychain, under `ai.openrouter.mobile.credential`, readable only while the device is
  unlocked, and **not** carried to a new device by a backup restore.
- **Android** — Keystore / EncryptedSharedPreferences. Uninstalling removes it.
- **iOS caveat** — the Keychain survives reinstall of the same bundle id, so **deleting the app
  does not reliably delete the key.**
- **Web** — `expo-secure-store` has no backend, so the app refuses to persist the key at all and
  holds it in memory for the session only, rather than falling back to `localStorage` where any
  script on the origin could read it.

The key is read from the vault at request time. It is never in Redux/Zustand state, never in a
persisted store, never in a log line, and never in a URL. The only place it is ever displayed in
full is the one-time reveal after creating a key, because OpenRouter returns the raw secret exactly
once and never again.

**This raises the bar against casual extraction. It is not a boundary.** Anyone with your unlocked
device — or with root and time — can read the Keychain. Set a spend cap and an expiry on your key.
The app tells you this, on the settings screen, with links to where you can do it.

---

## What the API actually allows

Two limits shape the whole product, and the app is honest about both rather than papering over them:

**There is no per-request log.** `GET /api/v1/generation?id=…` takes exactly one id. There is no
list endpoint, no cursor, no offset — the research enumerated all 97 documented paths to confirm it.
So the Activity screen is a **30-day aggregate** built from `GET /api/v1/activity` (a rollup of
day × model × endpoint, excluding today) plus a **generation-id lookup** for the one request you
already have an id for. It is labelled as an aggregate, because presenting it as a request log would
be inventing a capability.

**Cost is never recomputed client-side.** `/models` pricing is a *list* price; the user-scoped
`/models/user` price can differ by ~4×, and `pricing.overrides[]` applies conditional rates that a
naive tokens × price calculation overcharges by 2–3×. Every figure in the app is the server's.

Also load-bearing: `usage` on a generation is the authoritative charge, `cost_details.*` is
diagnostic only, and `reasoning_tokens` is a **subset of** `completion_tokens` — so it is never
added on top.

**Four more capabilities are Management-key-only** and live behind an Organization section in
Settings: BYOK provider credentials, workspaces (and their per-workspace spending caps and
membership), organization members, and **guardrails**. A guardrail is the only surface in this API
that can *refuse* a request rather than merely charge for it: it restricts which models, providers
and data regions a set of keys may reach, can enforce zero-data-retention, and is assigned to
specific keys and members. Where a spend cap limits damage after it happens, a guardrail is the
only containment boundary OpenRouter offers. BYOK differs from account keys in one way that
matters: the raw provider key is encrypted at rest and is **never** returned by any route, so there
is no reveal-once moment — the app can only ever show a masked label.

See [`docs/RESEARCH-SPEC.md`](docs/RESEARCH-SPEC.md) for the full endpoint table, the analytics data
model with exact field paths, and the credential model. The per-topic research is in `docs/research/`.

---

## Architecture

```
src/
├── app/                      expo-router routes
│   ├── _layout.tsx           providers, query client, stack
│   ├── (tabs)/               NativeTabs — real UITabBarController / Material nav
│   ├── connect.tsx           credential entry
│   ├── model/[id].tsx        model + per-provider endpoint pricing
│   ├── key/[hash].tsx        key detail, edit, delete
│   ├── generation/[id].tsx   one request: cost, tokens, routing, provider waterfall
│   ├── activity.tsx          30-day aggregate + generation-id lookup
│   ├── byok.tsx              upstream provider credentials (write-only keys)
│   ├── workspaces.tsx        workspace scopes and their spending caps
│   ├── members.tsx           organization members
│   └── guardrails.tsx        policy: model/provider/region restrictions, ZDR, assignments
├── components/
│   ├── ui/                   Screen (safe-area ownership), Sheet, Text, Surface, Button,
│   │                         ListRow, Segmented, Stat, ProgressMeter, Chip, Skeletons, states
│   ├── VendorLogo.tsx        a lab's logo, initials behind it
│   └── charts/               TimeSeriesChart, RankedBars, DonutChart
├── lib/
│   ├── api/                  client, errors, zod schemas, endpoint fns, capabilities
│   ├── analytics/            pure: series, ranking, summaries (all unit-tested)
│   ├── catalog/              where a lab's logo comes from
│   ├── format/               money, tokens, durations, dates
│   └── storage/              vault.ts (the only place a key is ever read), queryCache.ts
├── hooks/                    react-query bindings, query keys, useTabWarm
├── state/credential.ts       non-secret credential state
└── theme/                    tokens + provider
```

**Every number the app shows is computed by a pure function in `lib/analytics` or `lib/format`,
with no React, no network and no clock inside.** That is what makes the maths testable, and the
tests are where the interesting decisions are pinned — sub-cent costs that must never render as
`$0.00`, a zero-denominator percentage that must not become `Infinity%`, a spend-cap that means
"unlimited" rather than "missing".

### Some decisions worth knowing about

- **The y axis starts at zero on every chart.** An axis that excludes zero exaggerates small
  changes, which is how a spend chart ends up lying.
- **Trailing partial buckets are dropped.** A half-height final bar reads as a spend cliff that
  never happened.
- **Gap and zero are different facts.** Sparse time series are zero-filled, because "no traffic" is
  not "no data".
- **Glass is confined to the tab bar.** Apple's HIG treats Liquid Glass as floating chrome, not as a
  card fill; blurring every statistic makes a dense screen unreadable. `expo-glass-effect` gives the
  real `UIGlassEffect` on iOS 26, `expo-blur` covers Android and web.
- **Cache keys lead with the credential tier.** A regular key and a Management key return different
  shapes for the same screen, and a shared key would serve one credential's response to the other
  after a swap.
- **Retries skip 401/403/404.** They cannot succeed on a repeat and would burn the user's rate limit
  for an identical answer.
- **A null allow-list and an empty one are different facts.** `allowed_models: null` inherits
  OpenRouter's default (everything permitted); `[]` permits nothing. Collapsing either into the
  other would turn a lockdown into an open door, so the guardrail screen renders all three states
  — inherited, empty, and an explicit list — separately.
- **A guardrail with no assignments governs nothing.** That is a different policy from one that
  governs every key, so the list never shows a policy without also showing the server-reported
  count of what it applies to.

### Layout and safe areas

Every route body is a `Screen` (`components/ui/Screen.tsx`), and `Screen` is the only thing in
the app that pads for system UI. A layout declares the *chrome* it provides through
`ScreenChromeProvider`, and the rules for who clears which edge live in one table in that file:

| Chrome | Top edge | Bottom edge |
|---|---|---|
| Root `Stack` (default) | The native header, on both platforms | `Screen` pads `insets.bottom` (home indicator / gesture bar) |
| `NativeTabs`, iOS | The host adjusts the first scroll view's content insets (status bar, tab bar) | Same mechanism; nothing added, so the minimising bar never jumps |
| `NativeTabs`, Android | `Screen` pads `insets.top` (edge-to-edge is mandatory) | `NativeTabs` wraps the tab in a bottom `SafeAreaView`; the bar takes layout space |
| Web pill bar | `Screen` clears the fixed bar plus `env(safe-area-inset-top)` | `Screen` pads `insets.bottom` |

Nothing else — no section, card, list row or sheet — applies an inset, so the same edge is never
padded twice. `Screen` also holds a blurred tab on the theme it last rendered with
(`ThemeGate`): native tabs keep all five mounted, and a theme change used to redraw every tab to
show one. A tab catches up in place when it is next focused. Bottom sheets are the one surface that touches the screen bottom with no bar under
them; they are all the shared `Sheet`, which pads its own bottom edge and shrinks under a 92 % cap
so a long form scrolls inside it. Hardcoded tab-bar heights, notch offsets and `vh` units do not
exist in the codebase, and `useSafeAreaInsets` is called in exactly three files: `Screen`, `Sheet`
and the web tab bar.

### Performance

The target is a $150 Android phone or an iPhone XR, so the rules below are about doing less work,
not about hiding it behind a spinner.

**Launch.** Two disk reads start at import time and the first frame waits on both behind the
splash: the theme preference (so the first frame is the right palette rather than a light frame
repainting dark) and the stored public model catalog (so the Models tab has rows before the network
answers). The keychain read starts at import too. The credential store then starts the session
*connected* from the profile it verified last time, with the `/key` probe running in the background
— every screen's queries begin in parallel with the probe instead of after it, and a key the probe
rejects is withdrawn the same way a foreground re-check withdraws it. The probe's answer is written
under the `/key` query's own cache entry, so the Overview never requests it a second time (at
launch, on foreground, or on pull-to-refresh). Blurred tabs defer their requests
(`hooks/useTabWarm.ts`) until they are focused or the launch has settled, so a cold start issues
the Overview's six requests and nothing else.

**Catalog on disk.** `GET /models` is a megabyte of JSON. It is written to the app's document
directory after each successful read and restored before the first frame
(`lib/storage/queryCache.ts`). Only public, credential-free data is ever persisted — the catalog and
the provider-icon list — and the allow-list is a predicate on the query key, so a new account query
cannot leak onto disk by omission. The file is removed by "Delete all local data".

**Re-reads keep the data.** A range change on Overview or Usage keeps the previous window's rows on
screen, dimmed, until the new ones arrive in a single commit — but only within one account: the
placeholder is dropped across a credential swap, so another account's spend is never shown as a
placeholder. React Query's focus and online signals are wired to `AppState` and NetInfo, so a
figure refreshes when the app comes back, queries pause with no connection and resume on reconnect,
and nothing retries against a radio that is off.

**Optimistic writes.** Editing a key, enabling or disabling a BYOK credential, and assigning keys
or members to a guardrail update the cached row in the same frame as the tap, restore it if the
request fails, and re-read afterwards. Server-computed fields (`usage`, `limit_remaining`) are never
guessed; the response replaces the row wholesale.

**Rendering.** A model opened from the catalog starts from the catalog's record, so the header and
pricing are on screen with the navigation and only the endpoint list loads. Skeleton groups run one
pulse animation for the whole group rather than one per block. A theme change re-renders only the
focused tab (`ThemeGate`). Release builds are minified and resource-shrunk (`expo-build-properties`).

Measured on a Xiaomi (Android 16) release build: cold start to the Overview's figures is about 1.2 s
after the first frame; the Models tab shows the catalog from disk within 0.7 s of a tap on a cold
start; a theme change paints the new palette in one commit (one long frame of ~100 ms); tab
switches render with no dropped frames and no blank frame.

### Colour

Tokens are taken from OpenRouter's live web CSS, not invented: `#03080A` ground and `#C8FF00`
chartreuse in dark, `#FCFCFE` and `#5C7500` in light. One deliberate deviation — OpenRouter's web
light theme uses violet `#7624F4`, and this app keeps a single brand hue across both themes
instead, because chartreuse is unreadable on white (17:1 dark, ~1.1:1 light) and violet is exactly
the hue that makes a dashboard read as generic AI output. Every text, semantic and series colour is
contrast-verified against its own ground — `src/theme/__tests__/tokens.test.ts` pins every text
pair at 4.5:1 or better in both themes. The eight series colours are graphical fills, not text:
each clears 3:1 against its chart plane in both themes (the non-text floor), labels are always set
in text tones rather than a series colour, and the five light slots that measured under 4.5:1
against the light chart plane (chartreuse, blue, orange, teal, emerald) have been darkened to
clear 4.5:1 there as well.

---

## Validation

```bash
pnpm typecheck   # tsc --noEmit, strict, noUncheckedIndexedAccess
pnpm lint        # eslint-config-expo
pnpm test        # jest-expo + @testing-library/react-native
pnpm validate    # all of the above, plus a format check
pnpm build:web   # static export, the closest thing to a build check on a headless box
```

`npx expo install --check` reports **"Dependencies are up to date"**; every dependency is pinned to
the version SDK 57 expects.

`src/testing/toolchain.smoke.test.tsx` pins the three toolchain behaviours the rest of the suite
depends on — RNTL 14's async `render`, expo-router's `renderRouter`, and react-native-svg
rendering without a native mock. If that file fails, the problem is the toolchain, not the app.

---

## Attribution and privacy

The app sends `HTTP-Referer` and `X-OpenRouter-Title` on every request, which OpenRouter uses for
app attribution. Both are cosmetic and client-controlled — not a security boundary. OpenRouter
stores request *metadata* (token counts, latency) regardless of settings; prompt and completion
content is only stored if Input & Output Logging is enabled, which is an account-side setting the
app cannot read or change, and the generation screen says so when content is unavailable. Individual
model providers have their own retention and training policies, and some do train on prompts; the
app links to OpenRouter's privacy settings rather than making claims on their behalf.

**What is on disk.** The key is in the platform keychain; the redacted key label, tier and user id,
the theme preference and the marketplace-visibility toggle are in app storage; and the public model
catalog and provider-icon list are a file in the app's document directory so the Models tab can
open without a network round trip, and the lab logos fetched for those screens sit in the image
cache (`expo-image`), which "Delete all local data" clears along with everything above. Balances,
spend, analytics, the key list, BYOK credentials, workspaces and the organization roster are held in
memory only and are never written to disk.

**Lab logos.** The catalog and model screens show each lab's mark, resolved the way the
openrouter.ai site resolves it: a snapshot of the site's own author table (hosted files on
`openrouter.ai/images/icons/…`, or the lab's homepage favicon), then the site's live provider list
(`/api/frontend/v1/all-providers`, undocumented, read unauthenticated once a day) so a lab that is
also a provider gets its logo with no code change, then initials. Favicons are fetched through
openrouter.ai's own `image-proxy` route, so the app still talks to one host; only if the proxy
refuses does the image fall back to Google's favicon service directly, which is the one request that
can leave openrouter.ai. The table, the proxy and the fallback are in `lib/catalog/vendorLogos.ts`.

