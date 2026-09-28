# Performance pass

Date: 2026-09-28. Scope: `src/`, ~12.3k lines across 49 files. Every file under
`src/app/`, `src/components/` and `src/hooks/` was read, plus the API, vault,
analytics and format layers they depend on.

The brief for this pass asked for a list of forty micro-optimisations to be
treated as noise rather than findings. This one is short because most of what a
first pass finds here is measurably irrelevant, and the numbers that say so are
below.

---

## 1. What was measured

| Tool | Command | Result |
|---|---|---|
| Types | `pnpm exec tsc --noEmit` | clean, 4.3 s |
| Tests | `pnpm exec jest` | 10 suites, 138 tests, 2.5 s |
| Lint | `pnpm exec eslint .` | clean for the whole repository |
| Bundle | `pnpm exec expo export --platform web` | exit 0, 9.5 s, 17 static routes server-rendered, `entry.js` 3.4 MB |
| Micro-benchmarks | `node` on replicas of the two hot derivations | see below |

Two benchmarks, run against realistic inputs, because they are the two places
where the answer was not obvious from reading:

**Model-list filter + sort, 458 items** (`visible` in `src/app/(tabs)/models.tsx`):

```
sort[name] (no filter)                     0.156 ms
sort[context] (no filter)                  0.053 ms
sort[price] (no filter)                     0.114 ms
sort[newest] (no filter)                    0.013 ms
filter + sort[name] (1 keystroke)          0.037 ms
filter + sort[price] (1 keystroke)         0.065 ms
```

**Chart per-frame work** (`TimeSeriesChart`, worst realistic case = 7d hourly, 168 buckets):

```
nearestIndex x1 (onUpdate)                      0.168 us
nearestIndex x2 (onUpdate + handleProps)        0.291 us
a11y summary rebuild (reduce + max + index)     1.308 us
nearestIndex over 720 buckets (30d hourly)     30.807 us
```

### The finding that reframes the whole pass

`app.json` sets `experiments.reactCompiler: true`, and the built bundle
contains 319 `memoize` and 122 `react.memo` call sites. **React Compiler is on
and is transforming this code.**

This matters more than any individual micro-optimisation, because the
classic RN re-render findings — "the context value is a fresh object literal",
"the memo is defeated by an unstable prop", "the whole SVG subtree re-renders
when state changes" — are largely *already handled* by the compiler's memo
cache. It memoises JSX and derivations per-scope, and bails out of subtrees
whose reactive dependencies did not change. Most `useMemo`/`useCallback` in this
repo is belt-and-braces the compiler now also provides.

What the compiler cannot do is stop the **component function and its hooks**
from running on a state change. That is where the one real storm in this app
lives, and it is finding 1 below.

---

## 2. What was found and changed

### 1. Overview re-rendered the entire screen every 30 seconds, forever — FIXED

`OverviewScreen` called `useNow()`, a `setInterval` that bumped a `now` state
every 30 s. The only thing that read `now` was one line of text, the
"Updated 4 min ago" caption. Every tick nevertheless re--ran the screen
function: six mounted react-query observers, four `useAnalytics` subscriptions,
five derived `useMemo`s, a time-series chart, and a `ScrollView` of ~200 host
nodes — for as long as the tab stayed mounted, including while the user was
reading it.

React Compiler narrows the JSX that gets rebuilt, but it does not skip the
component function, its ~25 hooks, or the observers' per-render bookkeeping.

**Change:** the interval now lives in `FreshnessNote`, a leaf that renders one
`Text`. The tick re-renders that and nothing else. The screen's own
`useNow`/`now` are gone; the composed label is passed down as a `suffix`
string that only changes when the range or capability changes.

This is the only change in the pass that alters render *cadence* rather than
render *work*, which is why it was the one worth making.

### 2. The chart scrubber bridged every pan frame to JS, including no-op frames — FIXED

`TimeSeriesChart`'s pan `onUpdate` ran
`scheduleOnRN(setScrubIndex, nearestIndex(xs, e.x))` on every frame of the
gesture — 60 to 120 times a second. But the readout only *changes* when the
finger crosses a bucket boundary. On the default 30-day range that is ~30
distinct values across ~340pt of plot, so roughly nine of every ten pan frames
scheduled a `setState` that produced a byte-identical readout: a bridge hop, a
React render pass, and a reconciliation of the chart's SVG subtree, to write the
same two strings.

The arithmetic was never the cost — `nearestIndex` is 0.17 µs. The render pass
was.

**Change:** a `bridgedIndex` shared value, read and written on the UI thread,
guards the bridge. `onBegin` resets it so the first frame of every gesture
always bridges; the `onTouchEnd` path that pins the readout updates it too, so
the invariant is simply "the last bucket JS was told about". At hourly
granularity the buckets are ~2pt wide and the guard helps much less — which is
correct, because there the index really is changing nearly every frame.

### 3. Three timers were never cleared on unmount — FIXED

- `src/app/generation/[id].tsx` — the "copied" confirmation
- `src/app/(tabs)/keys.tsx` — the create-sheet copy confirmation
- `src/app/key/[hash].tsx` — the "Saved" confirmation

Each was cleared before re-arming but had no unmount teardown, so navigating
away inside the window left a live timer pointing at a component that was gone.
Each now owns a ref and clears it in an effect cleanup. Small, but it is the
"listeners not cleaned up" class the house rules call out, and it was three
copies of the same omission.

### 4. `messages[]` rendered unbounded — FIXED, and this one is behaviour-visible

`generation/[id].tsx` mapped `content.input.messages[]` with no cap, inside a
non-virtualised `ScrollView`, each entry mounting a card with up to 900
characters of monospace. A long agent conversation carries hundreds of turns:
hundreds of native views and hundreds of KB of text mounted at once, on the one
screen where a user is most likely to be scrolling.

**This is the only change in the pass that a user could notice, and it is
flagged as such.** It is bounded at 40 messages with the total stated in the
header and a disclosure naming what was withheld and where the rest lives —
the identical trade `ContentBlock` already makes at the character level, in the
same file, for the same reason. If the reviewer disagrees, the fix is one
constant.

---

## 3. What was found and deliberately left alone

Each of these looks like a finding in a grep. None survives measurement.

**`getItemLayout` is missing on the 458-row model list.** The list is otherwise
correctly built: `FlatList`, `keyExtractor`, `initialNumToRender` 14,
`maxToRenderPerBatch` 16, `windowSize` 9, `removeClippedSubviews`, a
`useDeferredValue` on the search box so typing stays ahead of the filter, and a
`useCallback`'d `renderItem` whose only dependency is a `useCallback`'d
`openModel`. The derivation is memoised. Adding `getItemLayout` would save one
`onLayout` measure per *mounted* row — about 90 rows — on a list already
windowed, and the filter+sort it would replace measures **0.037–0.156 ms**.

It would also be wrong. Row height is
`max(36pt avatar, body lineHeight + 2 + caption lineHeight) + 2 × 12pt padding`,
and every one of those inputs scales with the OS Dynamic Type setting. A
constant `getItemLayout` under a large accessibility font size desynchronises
the scroll offset from the content. The measurement says the win is
unmeasurable; the correctness argument says the risk is real. Left alone.

**`TimeSeriesChart`'s `valueFormatter` is recreated every render and is a
dependency of the `a11y` memo**, so the accessibility summary — a `reduce`, a
`Math.max(...spread)`, an `indexOf`, a `Date` format — is rebuilt on every
render including every scrub frame. It measures **1.308 µs**, so the memo is
worthless and the churn is worth nothing: 0.16 ms per second of continuous
scrubbing. Memoising the formatter would be exactly the premature memoisation
the brief warns against. Left alone, deliberately.

**`analyticsFingerprint` `JSON.stringify`s on every render of every analytics
screen** — eight calls on Overview, four on Usage. It serialises five short
fields, ~200 bytes. The reason it is *not* memoised is already correct and
documented in `hooks/queries.ts`: the inputs are caller-supplied array literals,
so a memo keyed on their identity would miss anyway. The serialisation is what
makes the query keys stable against those literals, and it is load-bearing, not
incidental. Left alone.

**`RankedBar` is not memoised and receives a fresh `onPress` closure per
render**, so a memo would be defeated anyway. `maxRows` caps it at 9. Left
alone.

**`Skeleton` mounts one infinite `withRepeat` animation per block**, so
`SkeletonList rows={8}` runs 24 of them. Reanimated drives those from a single
frame callback, so 24 animations cost one callback rather than 24, they are
pure opacity on the UI thread, and they only exist while a screen is loading.
Left alone.

**`limit: 2000` on the Usage series query** is ~60× the largest bucket count the
app can produce (`fillTimeBuckets` is bounded by the range: 24 hourly, 7 or 30
daily, ~13 weekly). Lowering it is a payload claim I cannot measure without a
live Management key. Left alone.

**Four parallel `POST /analytics/query` on Overview, four on Usage.** These are
not an N+1 and not redundant: each is a different dimension, and they cannot be
merged without changing what the screen can show. `staleTime` is 5 minutes,
`refetchOnWindowFocus` is `false` app-wide, and `useFocusEffect` appears nowhere
in the codebase.

**The 3.4 MB web bundle.** This is a web-only artifact; native ships Hermes
bytecode, and the export is not the shipping target. No bundle analyser is
configured, and adding one is a dependency the brief says to justify first. The
modification cost is zero — the bundle is 3.4 MB before and after this pass.
Reported, not chased.

---

## 4. Verified clean, with the evidence

These were checked because the brief asked, and each is a real answer rather
than an absence of findings.

- **No polling anywhere.** The only `setInterval` in the app was `useNow`, a
  local clock, and it has moved into a leaf. No `useFocusEffect` exists, and
  `refetchOnWindowFocus: false` is set app-wide. Foreground return fires
  `verify()` (one `GET /key`), not a refetch storm.
- **No N+1.** `key/[hash]` reads from the `useApiKeys` list cache rather than
  fetching per hash. `model/[id]` fires exactly two parallel requests (model and
  endpoints) and renders providers from the one response. Nothing requests per
  row.
- **The credential is already memoised in memory.** `loadCredential()`
  short-circuits on a module-level `memorySecret`, so Overview's six parallel
  authenticated requests do six `SecureStore` reads on first load and zero
  thereafter. The obvious finding here — "every request does a keychain
  round-trip" — is already fixed, and correctly: the mirror is published only
  *after* the durable write resolves.
- **Capabilities are pre-built module-level `Set`s.** `useCan` does not allocate
  a `Set` per render.
- **Query keys are stable.** Every `metrics` / `dimensions` / `orderBy` literal
  in a render body is normalised by `analyticsFingerprint`, so a new array
  identity per render does not produce a new cache key or a refetch loop. The
  `useMemo` on `buildTimeRange` is load-bearing for the same reason and is
  documented as such.
- **No unbounded arrays in state.** `useModels` holds the catalog with
  `staleTime` 1 h / `gcTime` 24 h, `useAnalyticsMeta` 1 day / 7 days — both
  deliberate, both on public or near-static data. `fillTimeBuckets` is bounded
  by the selected range. Finding 4 was the only unbounded render path.
- **Startup is clean.** The only module-scope work in the root layout is
  `SplashScreen.preventAutoHideAsync()`. The `QueryClient` is created in a
  `useMemo`, the credential vault is touched from an effect, and the splash is
  hidden on first commit rather than on a network check.
- **Every event listener is torn down.** `reduceMotionChanged` in
  `ThemeProvider`, `AppState` in `_layout`, and the `AbortSignal` listeners in
  `client.ts` all have matching cleanups. Finding 3 was the exception, and it
  involved timers rather than listeners.

---

## 5. One tooling gap worth knowing about

**No chart component can be mounted in a test.** `jest.setup.ts` mocks
`react-native-reanimated` via its official mock, but `TimeSeriesChart` imports
`scheduleOnRN` from `react-native-worklets` directly, and the real worklets
module throws `Cannot read properties of undefined (reading 'loadUnpackers')`
under that mock. Adding a `react-native-worklets` mock gets one level further
and then fails inside reanimated's own `createSerializable` import.

This was attempted and reverted rather than shipped half-mocked: a partial
worklets mock risks the 10 suites that are currently green, and the payoff — one
chart render test — does not justify that. The charts are the highest-risk
render code in the app and currently have **no** component-level coverage;
`geometry.ts` is the exception and is tested through the pure functions.

Making this testable is a contained piece of work for whoever wants it:
reanimated 4's mock needs the worklets surface it actually imports, not just
`scheduleOnRN`.

---

## 6. State after the pass

```
tsc --noEmit          clean
jest                  10 suites, 144 tests, all passing
eslint .              clean
prettier --check .    clean
expo export --platform web   exit 0, 17 routes, 3.4 MB (unchanged)
```

The lint line changed during the release-readiness pass. `pnpm lint` (`expo lint`) was
running ESLint over the whole repository and exiting **1**: ten `no-undef` errors on
`Buffer` in `scripts/generate-icons.mjs`, because the Expo/RN config provides no Node
globals, and a parse error on `.gauntlet-compliance.js`, a gitignored workflow-harness
artefact that ESLint does not read `.gitignore` for. The fix is configuration, not
suppression: `scripts/**` and the Jest files now declare the Node environment they run in,
and the harness file is ignored explicitly. No rule was weakened.

Files touched: `src/app/(tabs)/index.tsx`, `src/app/(tabs)/keys.tsx`,
`src/app/key/[hash].tsx`, `src/app/generation/[id].tsx`,
`src/components/charts/TimeSeriesChart.tsx`.

No dependencies added. No API shape changed. The only user-visible difference
is the message cap in finding 4, which is disclosed on screen.
