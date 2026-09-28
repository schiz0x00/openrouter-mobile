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
│   ├── ui/                   Text, Surface, GlassSurface, Button, ListRow, Segmented,
│   │                         Stat, ProgressMeter, Chip, Skeletons, Empty/Error/Gated
│   └── charts/               TimeSeriesChart, RankedBars, DonutChart
├── lib/
│   ├── api/                  client, errors, zod schemas, endpoint fns, capabilities
│   ├── analytics/            pure: series, ranking, summaries (all unit-tested)
│   ├── format/               money, tokens, durations, dates
│   └── storage/vault.ts      the only place a key is ever read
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

### Colour

Tokens are taken from OpenRouter's live web CSS, not invented: `#03080A` ground and `#C8FF00`
chartreuse in dark, `#FCFCFE` and `#5C7500` in light. One deliberate deviation — OpenRouter's web
light theme uses violet `#7624F4`, and this app keeps a single brand hue across both themes
instead, because chartreuse is unreadable on white (17:1 dark, ~1.1:1 light) and violet is exactly
the hue that makes a dashboard read as generic AI output. Every text, semantic and series colour is
contrast-verified against its own ground; all seven series colours clear 4.5:1 on both.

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
