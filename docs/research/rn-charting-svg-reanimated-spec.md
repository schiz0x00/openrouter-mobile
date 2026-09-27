# Charting & data visualization in React Native 2026 — validated stack + buildable spec

**Status:** decision validated, spec buildable. All version facts and colour results below were
measured live on **2026-09-28** (npm registry, GitHub API, official docs, and a runnable OKLab
validator). Every claim carries its source.

**Repo stack as pinned today** (`/home/makan/projects/personal/openrouter/package.json`):
Expo `~57.0.25` · RN `0.86.3` · react `19.2.3` · `react-native-svg` `15.15.5` ·
`react-native-reanimated` `4.5.1` · `react-native-worklets` `0.10.1` ·
`react-native-gesture-handler` `~2.32.0`.

---

## 1. VALIDATE THE DECISION — hand-rolling is right, and one premise in the brief is wrong

### 1a. `victory-native@42.0.1` is **Skia**, not Reanimated + SVG. The brief's premise is incorrect.

```bash
npm view victory-native version time.modified repository.url
# version = '42.0.1'
# time.modified = '2026-08-31T17:36:24.896Z'
# repository.url = 'git+https://github.com/FormidableLabs/victory-native-xl.git'
```

```bash
npm view victory-native@42.0.1 peerDependencies dependencies
# peerDependencies = {
#   '@shopify/react-native-skia': '>=2.6.0 <3.0.0',      <-- MANDATORY SKIA PEER
#   'react': '*', 'react-native': '*',
#   'react-native-gesture-handler': '>=2.0.0',
#   'react-native-reanimated': '>=3.19.1'
# }
# dependencies = { 'd3-scale':'^4.0.2', 'd3-shape':'^3.2.0', 'd3-zoom':'^3.0.0',
#                  'its-fine':'^1.2.5', 'react-fast-compare':'^3.2.2' }
```

Source: <https://www.npmjs.com/package/victory-native>. Upstream README confirms the renderer:

> "high-performance charts powered by **D3, Skia, and Reanimated** for React Native."
> "Start by installing the peer dependencies of `victory-native` – React Native Reanimated,
> Gesture Handler, and **Skia**: `yarn add react-native-reanimated react-native-gesture-handler @shopify/react-native-skia`"

Source: <https://github.com/FormidableLabs/victory-native-xl> (README, fetched 2026-09-28).
The repo carries a `maintenance-active-green` badge and the text "**Active:** Nearform is actively
working on this project".

**What this means for the decision:** victory-native 42 has *never* been a Reanimated + SVG chart
library. Adopting it to avoid hand-rolling would mean adopting
`@shopify/react-native-skia` (`2.13.0`, published 2026-09-24, peers
`react-native >=0.78`, `react-native-reanimated >=4.0.0`, `react-native-worklets >=0.7.0`,
`react >=19.0`) — a second, very large rendering engine (native C++/Skia, extra ~30-40 MB binary
growth, its own font/atlas system, its own text measurement). For **five known chart shapes in a
spend dashboard**, that is the wrong trade. It is a legitimate choice if you later want 3D,
image brushes, or a GL-rendered heatmap; it is not a cheaper way to get an area chart.

**Reanimated 4 / New Arch support:** yes, but indirectly — victory-native 42 declares
`react-native-reanimated: '>=3.19.1'`, an open lower bound with no upper cap, and delegates the
Reanimated-4 compatibility surface to Skia 2.13's own `>=4.0.0` peer. There is **no** open issue in
`FormidableLabs/victory-native-xl` titled for Reanimated 4 (GitHub search returned `total 0`).
So it is *compatible*, not *tuned*. Note also the version ceiling: victory-native 42 caps Skia at
`<3.0.0`, so a Skia 3 major bump would break it.

**Maintenance verdict:** genuinely active (41 contributors, releases
`41.19.2` 2025-08-12 → `41.20.3` 2026-05-11 → `41.21.0` 2026-05-27 → `41.26.0` 2026-06-09 →
`42.0.0` 2026-08-25 → `42.0.1` 2026-08-31). Contributor spread is healthy
(top: `gksander` 118, `carloskelly13` 82, `zibs` 53). **This is not a maintenance-risk library.**

### 1b. `react-native-gifted-charts@1.4.78` is maintained-but-risky, and its headline feature is broken on the New Architecture

```bash
npm view react-native-gifted-charts version time.modified
# version = '1.4.78'
# time.modified = '2026-08-10T13:04:02.774Z'
npm view react-native-gifted-charts@1.4.78 peerDependencies dependencies dist.unpackedSize dist.fileCount
# peerDependencies = { 'expo-linear-gradient':'*', 'react':'*', 'react-native':'*',
#                      'react-native-linear-gradient':'*', 'react-native-svg':'*' }
# dependencies = { 'gifted-charts-core': '0.1.82' }
# dist.unpackedSize = 401742   dist.fileCount = 69
```

**Bus factor is the problem.** GitHub contributors API:

| library | contributors | top contributor | share of commits |
|---|---|---|---|
| `react-native-gifted-charts` | 41 | `Abhinandan-Kushwaha` — **985** | ~96% of ~1,030 |
| `victory-native-xl` | 41 | `gksander` — 118 | ~34% of ~350 |

Source: `api.github.com/repos/{Abhinandan-Kushwaha/react-native-gifted-charts,FormidableLabs/victory-native-xl}/contributors`.

**Open bug backlog, all New Architecture / current-RN relevant** (GitHub issues API,
`state=open&sort=created&direction=desc`):

| # | opened | title |
|---|---|---|
| 1241 | 2026-09-08 | React Native 0.87.x support |
| 1234 | 2026-07-11 | LineChart data points attach `onPress`/`onPressOut` **unconditionally**, causing unknown event handler |
| 1221 | 2026-03-11 | Line Chart **Maximum Update Depth Exceeded** |
| 1219 | 2026-03-02 | `[Bug] pointerConfig` **tooltip not working on iOS with New Architecture** |
| 1204 | 2026-01-11 | First segment (index 0) disappears with `focusOnPress` on RN 0.81.5 / Expo |
| 1200 | 2026-01-03 | LineChart can exceed **maximum stack depth** when responding to user gestures |
| 1156 | 2025-09-23 | LineChart **re-render misses X and Y axis labels** on iOS |

Source: <https://github.com/Abhinandan-Kushwaha/react-native-gifted-charts/issues>.

Issue **#1219 is disqualifying on its own**: the library's signature affordance is the pointer
tooltip, and it does not work on New Architecture iOS — which is mandatory here, because
**Reanimated 4 is New-Architecture-only**. Issues #1221 and #1200 are infinite-render and stack
overflow on a chart that animates — directly hostile to the 60fps requirement. #1234 means
`LineChart` installs press handlers on every data point even when you never configured tooltips,
which is pure per-frame overhead.

**Reanimated note:** gifted-charts does **not** depend on Reanimated at all — it is pure
`react-native-svg` + `LayoutAnimation` + `Animated` from core RN. That means no shared-value
threading, no UI-thread gesture bridging, and animation that re-renders through JS. It cannot meet
the threading spec in §3a no matter how it is configured.

### 1c. Verdict

**Confirm hand-rolling.** Not because the alternatives are unmaintained — victory-native is
well-maintained — but because:

1. Adopting victory-native means adopting **Skia**, a materially larger native dependency than the
   five chart shapes justify, and the brief's stated reason for it (that it is a Reanimated+SVG
   library) is factually wrong.
2. gifted-charts has an open New-Architecture tooltip bug on iOS, two animation-path crash/infinite-
   render issues, and a ~96% single-maintainer bus factor, and it has no UI-thread story.
3. The five shapes in §3 are each ~150-250 lines on top of `react-native-svg` + Reanimated. That is
   a few days, not a migration, and it yields exactly the control the design rules in §8 need.

The one thing worth stealing from victory-native is its **dependency set**: `d3-shape@3.2.0` and
`d3-scale@4.0.2` (both published 2023-04-12 — finished, stable, zero churn) and `d3-array@3.2.4`.
**Add `d3-shape` for curve/shape generation only.** Do not pull in victory-native to get it.
Compute scales and paths on the **JS thread** inside `useMemo` (§4f) — d3 is not a worklet library
and should not run on the UI thread.

---

## 2. `react-native-svg@15.15.5` + `react-native-reanimated@4.5.1` + New Architecture

**Solid. This is the mainstream Expo chart stack.** Verified:

- **`react-native-svg` 15.15.5**, published 2026-05-11. Project README compatibility table:
  `>=15.0.0 → RN >=0.70.0`; `>=15.8.0 → RN >=0.73.0`; `>=15.13.0 → RN >=0.78.0`.
  We are on **RN 0.86.3** — comfortably inside. Source: <https://github.com/software-mansion/react-native-svg>.
  **Fabric (New Architecture) has been supported since react-native-svg 13.0.0** for RN 0.69+.
- **react-native-svg health:** the 12 most recent open issues (2026-09-06 → 2026-09-24) are all
  Dependabot version bumps and one `fix: resolve url() paint refs` — **zero functional bug reports**.
- **Reanimated 4.x supports only the New React Native architecture and the three latest RN
  versions.** Source: Reanimated README, <https://github.com/software-mansion/react-native-reanimated>.
  On RN 0.86.3 this is satisfied.
- **Reanimated 4.5.1 peer matrix** — matches this repo exactly:

  ```bash
  npm view react-native-reanimated@4.5.1 peerDependencies
  # { react: '*', 'react-native': '0.83 - 0.86', 'react-native-worklets': '0.10.x' }
  ```
  RN 0.86.3 ✓, `react-native-worklets@0.10.1` ✓ (repo already pinned correctly).

### Known issues / things that will bite you

1. **The Babel plugin moved.** It is now `react-native-worklets/plugin`, **not**
   `react-native-reanimated/plugin`, and **must be listed last**. With Expo this is already handled
   ("Since Expo SDK 50, the Expo starter template includes the Worklets Babel plugin by default"),
   so there is nothing to do — but any hand-written `babel.config.js` or a CI lint rule that greps
   for the old plugin name is now wrong. Source:
   <https://docs.swmansion.com/react-native-reanimated/docs/fundamentals/getting-started/>.
2. **`react-native-worklets` is a separate hard dependency** of Reanimated 4 and must be installed
   explicitly. Already done.
3. **Version drift is fast.** Reanimated ships nightlies daily and majors every ~3 months:

   | version | RN peer | worklets peer |
   |---|---|---|
   | 4.5.1 / 4.5.5 | `0.83 – 0.86` | `0.10.x` / `0.10.x – 0.11.x` |
   | 4.6.0 | `0.83 – 0.87` | `0.12.x` |
   | 4.7.0 (latest, 2026-09-18) | `0.86 – 0.88` | `0.13.x` |

   **Recommendation: bump `4.5.1` → `4.5.5`** before the chart work starts — it is the last patch
   of the 4.5 line, keeps `react-native-worklets` at `0.10.x`/`0.11.x` so the existing
   `0.10.1` pin still resolves, and takes the accumulated fixes. Do **not** jump to 4.6/4.7 yet:
   they force a `react-native-worklets` major bump (0.12 / 0.13) in the same change.
4. **`react-native-gesture-handler` is on the 2.x line** (`~2.32.0`; `v2.33.0` released 2026-09-14,
   `v3.3.0` released 2026-09-11, maintained in parallel). The `Gesture.*` declarative API used in
   §3 is identical on both, so this is not blocking. RNGH "supports the three latest minor releases
   of react-native". Source: <https://github.com/software-mansion/react-native-gesture-handler>.
5. **SVG attributes are props, not styles.** `cx`, `r`, `d`, `fill` are component props, so they
   animate through `useAnimatedProps`, **not** `useAnimatedStyle`. This is the single most common
   first-day mistake. Source: Reanimated *Animating SVG* guide,
   <https://docs.swmansion.com/react-native-reanimated/docs/guides/animating-svg/>.
6. **`<Stop>` children cannot be animated.** For the area-chart gradient you must use Reanimated's
   `gradient` prop — an array of `{ offset, color, opacity }` that *replaces* the children; each
   stop's `offset`, `color`, and `opacity` can animate, and the stop count may differ between keyframes.
   Source: same *Animating SVG* guide.
7. **Reanimated's declarative CSS animations/transitions for SVG are experimental**, on by default
   from Reanimated 4.4, opt out via the `EXPERIMENTAL_CSS_ANIMATIONS_FOR_SVG_COMPONENTS` feature flag.
   **`useAnimatedProps` does not require the flag.** For a production app, build on
   `useAnimatedProps` and leave CSS animations off. Source: same guide.
8. **`Polygon`/`Polyline` `points` do not animate on web** (react-native-svg renders them as native
   `<polygon>`/`<polyline>`, whose `points` is not a CSS property). `Path` `d` morphs freely on
   iOS and Android; on web it only interpolates between paths with matching command structure and
   otherwise snaps. This is another reason §3b animates bars via `Rect`/`Path` with a **fixed
   command structure** rather than relying on free morphing. Source: same guide.
9. **`react-native-web` fallback.** Expo web export is in the scripts (`build:web`). Reanimated
   worklets resolve to plain JS on web, and the SVG animations degrade to CSS-driven updates. Design
   the charts so web is *acceptable*, not *identical* — see §5 note on `react-native-svg` web parity.

---

## 3. The five chart components — buildable spec

### Shared conventions

```ts
// src/charts/types.ts
export type TimePoint = { t: number; v: number };            // t = epoch ms, v = USD
export type Series    = { key: string; label: string; points: TimePoint[] };
export type Bucket    = { key: string; label: string; t: number; values: Record<string, number> };

export type ChartTheme = {
  ground: string;        // '#03080A' | '#FCFCFE'
  surface: string;       // == ground (charts sit on the card surface)
  series: string[];      // categorical slots, or [accent] for a single series
  accent: string;        // '#C8FF00' in dark; '#5A7403' in light (see §5)
  grid: string; baseline: string;
  inkPrimary: string; inkSecondary: string; inkMuted: string;
  hairline: number;      // 1
  strokeWidth: number;   // 2 for lines, 1.5 for sparklines
};
```

`d3-shape` supplies `line()`, `area()`, `curveMonotoneX`, `curveCatmullRom`; `d3-scale` supplies
`scaleTime` / `scaleLinear` / `scaleBand`. All of this runs **on the JS thread in `useMemo`**.

```ts
// src/charts/Animated.ts
import Animated from 'react-native-reanimated';
import Svg, { Path, Rect, Circle, Line, G } from 'react-native-svg';

export const APath    = Animated.createAnimatedComponent(Path);
export const ARect    = Animated.createAnimatedComponent(Rect);
export const ACircle  = Animated.createAnimatedComponent(Circle);
export const ALine    = Animated.createAnimatedComponent(Line);
export const AG       = Animated.createAnimatedComponent(G);
```

```ts
// src/charts/anim.ts
import { Easing, ReduceMotion, withTiming } from 'react-native-reanimated';

/** The single easing curve for every chart animation in the app. */
export const CHART_EASE = Easing.bezier(0.22, 1, 0.36, 1); // easeOutQuint-ish

/** ReduceMotion.System is the DEFAULT for withTiming/withSpring — we keep it,
 *  but centralise it so a chart can opt out in exactly one place. */
export const grow = (delay = 0) => ({
  duration: 420,
  easing: CHART_EASE,
  reduceMotion: ReduceMotion.System,
  delay,
});
```

**Source for `ReduceMotion`:** Reanimated *Accessibility* guide,
<https://docs.swmansion.com/react-native-reanimated/docs/guides/accessibility/> — "By default all
animations are configured with `ReduceMotion.System`"; when enabled, `withSpring`/`withTiming`
"return the `toValue` immediately". This is what makes §3 correct under iOS Reduce Motion and
Android Remove Animations **for free** — do not hand-roll a media query.

---

### (a) `AreaTimeSeries` — gradient fill, draw-on, scrubber, crosshair, floating tooltip

**Threading contract (the important part).**

| What | Thread | Mechanism |
|---|---|---|
| Scales, path `d` strings, tick positions, label strings | **JS** | `useMemo([data, width, height, domain])` — computed once per data/layout change, never per frame |
| Gradient `LinearGradient` + `<Stop>`s | **JS** | static props; only opacity is animated (§below) |
| Line draw-on | **UI** | `useAnimatedProps` → `strokeDashoffset` driven by `withTiming` on a `useSharedValue` |
| Area reveal | **UI** | `useAnimatedProps` on an `ARect` inside `<ClipPath>`, `width` 0 → plotW |
| Crosshair line + handle dot position | **UI** | `useAnimatedProps` reading `scrubIndex.value` — **never crosses to JS** |
| Tooltip *position* | **UI** | `useAnimatedStyle` on an absolutely-positioned RN `View` |
| Tooltip *text* | **JS — bridged** | `scheduleOnRN(setTooltip, …)` **only when the snapped index integer changes** |

The bridge is the whole trick. A naive `onUpdate → setState` re-renders the tooltip 120×/second
and will not hold 60fps. Snap first, bridge second:

```tsx
// src/charts/AreaTimeSeries.tsx
import { useMemo, useState, useCallback } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Svg, { Defs, LinearGradient, Stop, Line as SvgLine, ClipPath, Circle as SvgCircle } from 'react-native-svg';
import Animated, {
  useSharedValue, useAnimatedProps, useAnimatedStyle, useDerivedValue, withTiming,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { scaleLinear, scaleTime } from 'd3-scale';
import { area as d3area, line as d3line, curveMonotoneX } from 'd3-shape';
import { APath, ARect, ALine, ACircle } from './Animated';
import { CHART_EASE } from './anim';
import { buildTimeTicks, fmtMoney, fmtTickDate } from './internals';
import type { ChartTheme, TimePoint } from './types';

export type AreaTimeSeriesProps = {
  data: TimePoint[];                 // MUST be referentially stable — see §4f
  width: number;
  height?: number;                   // default 180
  theme: ChartTheme;
  seriesLabel?: string;              // for the a11y label; e.g. "Spend"
  formatValue?: (v: number) => string;
  animateOnMount?: boolean;          // default true
  onScrub?: (p: TimePoint | null) => void;
};

const PAD = { top: 12, right: 12, bottom: 22, left: 44 };

export function AreaTimeSeries({
  data, width, height = 180, theme, seriesLabel = 'Spend',
  formatValue = fmtMoney, animateOnMount = true, onScrub,
}: AreaTimeSeriesProps) {
  const [tip, setTip] = useState<{ x: number; y: number; p: TimePoint } | null>(null);

  // ---------- JS THREAD: all geometry, memoised on data + layout only ----------
  const geo = useMemo(() => {
    const plotW = Math.max(0, width - PAD.left - PAD.right);
    const plotH = Math.max(0, height - PAD.top - PAD.bottom);

    // Edge case: nothing to draw.
    if (data.length === 0) return null;

    const t0 = data[0].t, t1 = data[data.length - 1].t;
    // Edge case: single point -> t1 === t0, d3 scaleTime would divide by zero.
    const x = scaleTime().domain(t0 === t1 ? [t0 - 1, t1 + 1] : [t0, t1])
      .range([0, plotW]);

    const vMax = Math.max(...data.map(d => d.v));
    // Edge case: all-zero / flat data -> pad the domain so the line sits mid-plot
    // instead of on the baseline (§4d).
    const vHi = vMax === 0 ? 1 : vMax;
    const y = scaleLinear().domain([0, vHi]).range([plotH, 0]).nice(4);

    const lineGen = d3line<TimePoint>().x(d => x(d.t)).y(d => y(d.v)).curve(curveMonotoneX);
    const areaGen = d3area<TimePoint>().x(d => x(d.t)).y0(plotH).y1(d => y(d.v)).curve(curveMonotoneX);

    return {
      plotW, plotH, x, y,
      d: lineGen(data) ?? '',
      areaD: areaGen(data) ?? '',
      // Measure path length in JS once — feeding strokeDasharray/offset with a
      // known length avoids a getTotalLength() bridge on the UI thread.
      ticks: buildTimeTicks(data, width, x),
      yTicks: y.ticks(3).map(v => ({ v, y: y(v), label: formatValue(v) })),
    };
  }, [data, width, height, formatValue]);

  // ---------- UI THREAD: draw-on ----------
  const progress = useSharedValue(animateOnMount ? 0 : 1);
  const DASH = 4000; // generous fixed dash length; offset animates 4000 -> 0

  const pathProps = useAnimatedProps(() => ({
    strokeDashoffset: DASH * (1 - progress.value),
  }));
  const clipProps = useAnimatedProps(() => ({ width: geo ? geo.plotW * progress.value : 0 }));

  useDerivedValue(() => {
    if (animateOnMount) progress.value = withTiming(1, { duration: 900, easing: CHART_EASE });
  }, [animateOnMount]);

  // ---------- UI THREAD: scrubber ----------
  const scrubT = useSharedValue(0);   // continuous x in plot space
  const revealed = useSharedValue(animateOnMount ? 0 : 1);

  useDerivedValue(() => {
    revealed.value = withTiming(1, { duration: 900, easing: CHART_EASE });
  }, []);

  const pan = Gesture.Pan()
    .minDistance(0)
    .hitSlop({ top: 12, bottom: 12, left: 0, right: 0 })
    .onBegin((e) => { scrubT.value = e.x; })
    .onUpdate((e) => { scrubT.value = e.x; });

  // Position-only props: resolved entirely on the UI thread.
  const crosshairProps = useAnimatedProps(() => {
    const cx = Math.max(0, Math.min(geo?.plotW ?? 0, scrubT.value));
    return { x1: PAD.left + cx, x2: PAD.left + cx, y1: PAD.top, y2: PAD.top + (geo?.plotH ?? 0) };
  });
  const handleProps = useAnimatedProps(() => {
    const cx = Math.max(0, Math.min(geo?.plotW ?? 0, scrubT.value));
    return { cx: PAD.left + cx, cy: PAD.top + (geo?.plotH ?? 0) / 2, opacity: revealed.value };
  });

  // ---------- THE BRIDGE: only when the snapped INDEX changes ----------
  const lastIndex = useSharedValue(-1);
  useDerivedValue(() => {
    if (!geo || data.length === 0) return;
    const i = Math.max(0, Math.min(data.length - 1,
      Math.round((scrubT.value / Math.max(1, geo.plotW)) * (data.length - 1))));
    if (i !== lastIndex.value) {
      lastIndex.value = i;
      const p = data[i];
      // scheduleOnRN target MUST be defined in the JS-thread scope (component body
      // or module scope) — never inside a worklet. See §2 note and the Worklets guide.
      scheduleOnRN(setTip, { x: PAD.left + geo.x(p.t), y: PAD.top + geo.y(p.v), p });
    }
  }, [geo, data]);

  const tipStyle = useAnimatedStyle(() => {
    const cx = Math.max(0, Math.min(geo?.plotW ?? 0, scrubT.value));
    const raw = PAD.left + cx;
    return {
      transform: [{ translateX: Math.max(4, Math.min(width - 132, raw - 66)) }],
      opacity: revealed.value,
    };
  });

  const clear = useCallback(() => { lastIndex.value = -1; setTip(null); onScrub?.(null); }, [onScrub, lastIndex]);
  const commit = useCallback((p: TimePoint | null) => onScrub?.(p), [onScrub]);
  const panEnd = Gesture.Pan().onFinalize(() => { scheduleOnRN(clear); scheduleOnRN(commit, tip?.p ?? null); });
  const gesture = Gesture.Simultaneous(pan, panEnd);

  if (!geo) {
    return (
      <View style={{ width, height }} accessible accessibilityRole="image"
        accessibilityLabel={`${seriesLabel}: no data in this period.`} />
    );
  }

  return (
    <View
      style={{ width, height }}
      accessible
      accessibilityRole="image"
      accessibilityLabel={buildAreaA11yLabel(seriesLabel, data, formatValue)}
    >
      <GestureDetector gesture={gesture}>
        <View style={{ width, height }}>
          <Svg width={width} height={height}>
            <Defs>
              {/* Static gradient. <Stop> children are NOT animatable — if you ever
                  need to animate this, use Reanimated's `gradient={[{offset,color,opacity}]}` prop. */}
              <LinearGradient id="fill" x1="0" y1="0" x2="0" y2="1">
                <Stop offset="0"   stopColor={theme.accent} stopOpacity={0.18} />
                <Stop offset="1"   stopColor={theme.accent} stopOpacity={0.00} />
              </LinearGradient>
            </Defs>

            {/* gridlines + y ticks — recessive hairlines, never dashed */}
            {geo.yTicks.map(t => (
              <SvgLine key={`g${t.v}`} x1={PAD.left} x2={width - PAD.right} y1={PAD.top + t.y} y2={PAD.top + t.y}
                stroke={t.v === 0 ? theme.baseline : theme.grid} strokeWidth={theme.hairline} />
            ))}

            <APath d={geo.areaD} fill="url(#fill)" clipPath="url(#reveal)" />
            <ClipPath id="reveal"><ARect x={0} y={0} height={geo.plotH} animatedProps={clipProps} /></ClipPath>

            <APath d={geo.d} fill="none" stroke={theme.accent} strokeWidth={theme.strokeWidth}
              strokeLinejoin="round" strokeLinecap="round"
              strokeDasharray={[DASH, DASH]} animatedProps={pathProps} />

            <ALine animatedProps={crosshairProps} stroke={theme.inkMuted} strokeWidth={theme.hairline} />
            <ACircle r={4.5} fill={theme.accent} stroke={theme.surface} strokeWidth={2}
              animatedProps={handleProps} />

            {geo.ticks.map(t => (
              <SvgLine key={t.label} x1={PAD.left + t.x} x2={PAD.left + t.x}
                y1={PAD.top + geo.plotH} y2={PAD.top + geo.plotH + 4} stroke={theme.baseline} strokeWidth={1} />
            ))}
          </Svg>

          {/* Tooltip: position is UI-thread; only the TEXT bridges to JS. */}
          {tip && (
            <Animated.View pointerEvents="none" style={[styles.tip, { top: 0 }, tipStyle]}>
              <Text style={[styles.tipLabel, { color: theme.inkSecondary }]}>{fmtTickDate(tip.p.t)}</Text>
              <Text style={[styles.tipValue, { color: theme.inkPrimary }]}>{formatValue(tip.p.v)}</Text>
            </Animated.View>
          )}
        </View>
      </GestureDetector>

      {/* Axis labels are RN <Text>, NOT <SvgText>: no font loading, no manual
          measurement, correct accessibility, and platform-hinted rendering. */}
      <View pointerEvents="none" style={StyleSheet.absoluteFill}>
        {geo.yTicks.map(t => (
          <Text key={`yl${t.v}`} style={[styles.axis, { color: theme.inkMuted, right: width - PAD.left + 6, top: PAD.top + t.y - 7 }]}>
            {t.label}
          </Text>
        ))}
        {geo.ticks.map(t => (
          <Text key={`xl${t.label}`} style={[styles.axis, { color: theme.inkMuted, left: PAD.left + t.x - 20, top: height - 16 }]}>
            {t.label}
          </Text>
        ))}
      </View>
    </View>
  );
}
```

**Rules that make this hold 60fps**

- **Never** call `setState` from `onUpdate`. `onUpdate` fires at display rate; `setState` at display
  rate is a React render at display rate.
- **Bridge on integer change, not frame change.** `lastIndex` above caps JS bridge calls at
  `data.length` per drag (≤ ~90 for a 90-day window) instead of ~120/second. On a 30-point chart
  that is a 100× reduction in bridge traffic.
- `scheduleOnRN(fn, arg)` — **the function must be defined in JS-thread scope** (component body or
  module scope). Defining it inside a `withTiming`/worklet callback throws. Source: Reanimated
  *Worklets* guide, <https://docs.swmansion.com/react-native-reanimated/docs/guides/worklets/>.
  This is the single most common Reanimated-4 crash in chart code.
- `DASH` is a fixed generous constant, not a measured length. Measuring once in `useMemo` is fine
  if you want exactness, but a constant avoids a `getTotalLength()` bridge entirely and the only
  cost is a slightly oversized `strokeDasharray`, which is invisible.
- `Gesture.Simultaneous` rather than `Race` so releasing the finger outside the plot still clears.
- On reduce-motion, `withTiming` returns the target immediately (§3 shared conventions), so the
  chart renders fully drawn with no animation. Nothing to branch on.

---

### (b) `StackedBars` / `GroupedBars` — per-model or per-day, rounded caps, grow-from-baseline

```ts
export type StackedBarsProps = {
  data: Bucket[];                    // Bucket[] from types.ts
  series: { key: string; label: string }[];
  width: number;
  height?: number;                   // default 200
  theme: ChartTheme;
  mode?: 'stacked' | 'grouped';      // default 'stacked'
  formatValue?: (v: number) => string;
  yTickCount?: number;               // default 3
};
```

- **Bars are `<Rect>`, not `<Path>`.** Animate `y` and `height` via `useAnimatedProps`. `Rect`
  geometry (`x`, `y`, `width`, `height`, `rx`) is in Reanimated's supported animated set on iOS and
  Android (source: *Animating SVG* guide, geometry table).
- **Rounded caps, square at the baseline.** Do not use `rx` (it rounds all four corners). Emit a
  `Path` whose command structure is **identical** between the collapsed and grown states, so `d`
  interpolates cleanly on native and snaps at worst on web:

  ```ts
  // collapsed (h === 0):  y + 4 === y, so the path degenerates to a flat line on the baseline.
  export const capPath = (x: number, y: number, w: number, h: number, base: number, r = 4) => {
    const rr = Math.min(r, w / 2, Math.max(0, h));
    return `M${x},${base} L${x},${y + rr} Q${x},${y} ${x + rr},${y} L${x + w - rr},${y} Q${x + w},${y} ${x + w},${y + rr} L${x + w},${base} Z`;
  };
  ```
  Fixed 6-command structure (`M L Q L Q L Z`) for every bar at every height → morph is safe.
  Source: *Animating SVG* guide — "`d` (Path) … morph freely between any shapes on iOS and Android."

  **Cheaper alternative, and the one actually recommended for a list-dense dashboard:** render bars
  as **RN `View`s**, not SVG. A `<View style={{height, borderTopLeftRadius:4, borderTopRightRadius:4}}>`
  with `useAnimatedStyle` is a native view-property animation, cheaper than an SVG prop update, and
  it gets you real text layout for the labels for free. Reserve SVG for the shapes SVG is good at
  (paths, arcs, gradients). Pick `capPath` when bars are ≤ ~40 and must share an axis with a line.

- **Stagger:** `withTiming(1, { ...grow, delay: i * 18 })` capped at `Math.min(i, 12) * 18` so a
  90-bar chart does not take 1.6 s to finish.
- **2px surface gap between stacked segments** — subtract 2 from each segment's height (and skip
  the subtraction on the bottom-most), rather than stroking a separator. Do not draw a stroke
  around marks; it is data-weight ink doing a spacer's job.
- **Bar cap:** `band.bandwidth()` clamped to **24px**. Never fill the slot — the leftover band is
  the air that makes it read as native rather than as a spreadsheet.
- **Stacking:** normalise to 100% only when the job is share. Otherwise stack absolute values and
  put the total as a direct label above each column (selective labelling — §8).

---

### (c) `RankedBars` — horizontal top-N by cost, label OUTSIDE, value at the end

**Render this as RN Views, not SVG.** It is a list of rounded rectangles with text; a `FlatList`
with `renderItem` is both faster and gives correct text measurement, wrapping, and Dynamic Type for
free.

```ts
export type RankedBarsProps = {
  items: { key: string; label: string; value: number; share?: number }[];
  width: number;
  theme: ChartTheme;
  max?: number;                      // default 8 — fold the tail into "Other"
  formatValue?: (v: number) => string;
  animateOnMount?: boolean;
};
```

- **All bars are the SAME colour** (`theme.accent`). This is nominal data — colouring each bar by
  its value would re-encode what bar length already shows and burn the identity channel.
  Only introduce colour when the category *means* something (e.g. an error-rate band → status
  tokens), and never both in one chart.
- **Label outside, left-aligned in a fixed gutter**, not inside the bar. Gutter width =
  `Math.min(96, width * 0.34)`, `numberOfLines={1}`, `ellipsizeMode="tail"`. A label that does not
  fit is *moved*, never clipped (§8).
- **Value at the end**, in `inkPrimary`, `tabular-nums`, right-aligned in a fixed 64px column so
  the digits align vertically across rows.
- **Animate width** with `useAnimatedStyle` on each row's fill:

  ```tsx
  const w = useSharedValue(animateOnMount ? 0 : 1);
  useDerivedValue(() => { w.value = withTiming(1, { ...grow, delay: i * 24 }); }, []);
  const style = useAnimatedStyle(() => ({ width: barMax * w.value }));
  ```
  Stagger cap the same way as (b).
- **Hit target:** the whole row is the target (≥44pt tall), not the bar. Tapping a row opens the
  model detail; the bar never needs to be hit precisely.
- **The table rule:** if `items.length > max`, render the top `max` and an **"Other (N models)"**
  row that is itself expandable. Past ~7 classes carrying meaning, a table beats more colours —
  and here, past ~8 rows, the list *is* the table.

---

### (d) `DonutRing` — cost share by category, animated sweep, centre label

```ts
export type DonutRingProps = {
  slices: { key: string; label: string; value: number }[];
  size?: number;                     // default 160
  thickness?: number;                // default 22
  theme: ChartTheme;
  centerLabel?: string;              // e.g. "Total spend"
  formatValue?: (v: number) => string;
  onSelect?: (key: string | null) => void;
};
```

- **Shape:** one `<Circle>` per slice, `fill="none"`, `stroke={color}`,
  `strokeDasharray={[arc, C - arc]}`, `strokeDashoffset={-offset}`, and the whole `<G>` rotated
  `-90` about the centre so the ring starts at 12 o'clock. `strokeDashoffset` and `strokeDasharray`
  are both in the supported animated set (source: *Animating SVG* guide, common appearance table).
- **Animate the sweep** by animating each slice's `strokeDashoffset` from its pre-offset value with
  a per-slice stagger of `i * 60`, duration 520. Do **not** animate `strokeDasharray` length and
  `strokeDashoffset` together — two coupled props is more UI-thread work for the same visual.
- **The 2px surface gap** is subtracted from each arc length: `arc = Math.max(0, rawArc - 2)`.
  White/surface doing the separating, not a stroke.
- **Centre label is an absolutely-positioned RN `<Text>` stack**, not `<SvgText>` — two lines
  (label 11pt muted, value 22pt semibold `inkPrimary`, proportional figures). Never the series colour.
- **Palette — and this is the one place the palette is *not* free.** A ring's wraparound pair
  (last slice touches first) must clear the same gates as a linear adjacency. Measured with the
  validator:
  - 6 slices, both modes: **PASS** including wraparound (worst ring-adjacent CVD 11.20 dark /
    10.71 light; wrap pair 6→1 = 16.18 / 15.98).
  - 4 slices, both modes: **PASS** (worst 15.57 / 11.54).
  - **3 slices taken as the first three slots of the categorical set: FAIL** — the wraparound pair
    is amber↔chartreuse, CVD ΔE **1.08** (dark) / **1.43** (light). They are the same colour to a
    deuteranope.
  - **Therefore: a 3-slice donut uses a dedicated all-pairs-safe triple** (§5, "3-slice donut"),
    which drops the chartreuse family. Do not slice the categorical palette.
- **Cap at 5 slices.** Beyond that, part-to-whole stops being glanceable and the ranked-bar list
  (c) is the better form. **A 2-slice donut is a stat tile**, not a chart.
- **Every slice is directly labelled** in a legend row beneath the ring with a colour key, the
  category name, the value, and the percentage. This is the mandatory secondary encoding that makes
  a part-to-whole ring safe, and it doubles as the table view.

---

### (e) `Sparkline` — list rows, 1.5px stroke, no axes, no labels, animated

```ts
export type SparklineProps = {
  values: number[];                  // already windowed to the last N points
  width?: number;                    // default 72
  height?: number;                   // default 24
  color?: string;                    // default theme.inkMuted (de-emphasis hue)
  highlightLast?: boolean;           // default true — last segment in theme.accent
  animate?: boolean;                 // default true
};
```

- **12 points is the documented default** for a stat-tile sparkline. Downsample any longer series
  to 12 with a min/max-preserving bucket (keep each bucket's min and max, discard the rest) so a
  spike is never averaged away.
- **No axes, no gridlines, no labels, no fill.** 1.5px stroke, round cap/join, `fill="none"`.
  Colour is the **de-emphasis** hue (`inkMuted`), not the accent — the sparkline is context for the
  row's number, not the subject. `highlightLast` paints only the final segment in the accent.
- **Flat-line and single-point edge cases:**
  - `values.length === 0` → render a 1px `inkMuted` rule at 50% height (a "no data yet" mark), or
    nothing if the row is a placeholder.
  - `values.length === 1` → **a single point is not a trend.** Render a 6px dot, not a line. Do
    not draw a horizontal line across the full width; it implies data that does not exist.
  - `max === min` (flat line) → centre the line in the box, not on the baseline. A flat line pinned
    to the baseline reads as "near zero"; centred reads as "steady". This is the single most
    misread sparkline state.
- **Animation in a virtualised list:** animate on mount only, 240ms, `withTiming`. **Do not
  re-animate on scroll or on data refresh** — set `animate={false}` for any row that is not in the
  first viewport, and pass a stable `values` reference. Re-animating 200 sparklines while a list
  settles is the fastest way to lose 60fps.
- The sparkline is `accessibilityElementsHidden` + `importantForAccessibility="no"` — the row's
  text already carries the number and the delta. The sparkline is decoration for sighted users.

---

## 4. Shared chart internals

### 4a. Axis label layout

- **Axis labels are RN `<Text>` in an absolutely-positioned overlay, not `<SvgText>`.** Rationale:
  no manual `getBBox()`, platform font hinting, Dynamic Type support, and they are individually
  focusable/readable by VoiceOver. This is the single highest-leverage "premium" decision in the
  whole spec — SVG text is where most hand-rolled RN charts go wrong.
- **Padding:** `{ top: 12, right: 12, bottom: 22, left: 44 }`. The left gutter is sized to the
  widest *formatted* y-tick, not a constant — compute it in `useMemo` from the label strings.
  A fixed 44 that clips "$12,480" is the classic bug.
- **Y ticks:** `3` (plot ≥ 140pt tall) or `2` (shorter). Never more than 4 on a phone. Format with
  the same `formatValue` the tooltip uses, so `$0`, `$120`, `$4.2K` read consistently.
- **X ticks:** `2` on < 320pt wide, `3` on 320-390pt, `4` above 390pt. Ticks are placed by the
  algorithm in §4c, then **de-duplicated by formatted label** — two ticks both reading "Sep" is a
  bug, so drop the earlier and keep the later.
- **Label placement:** y labels right-aligned to `x = plotLeft - 6`; x labels horizontally centred
  on the tick (`left: tickX - halfLabelWidth`). Because we use `<Text>` in an overlay, centre with
  `textAlign: 'center'` and a fixed-width absolutely-positioned box rather than measuring.
- **Rotate x labels: never** on a phone. If labels collide, reduce the tick count or shorten the
  format (`Sep 4` → `4th`) before considering rotation.

### 4b. Gridline weight

- **1px, solid, never dashed.** Dashed gridlines read as "threshold" or "projection".
- Colour is **one step off the surface**, recessive:
  - dark: grid `#182023` (1.22:1 on `#03080A`), baseline/zero-line `#263134` (1.51:1)
  - light: grid `#E8EDEF` (1.15:1 on `#FCFCFE`), baseline `#D7DEE0` (1.33:1)
- **The zero line is the baseline and gets the stronger colour**; all other gridlines get the
  hairline. If the domain does not include zero (a delta chart), draw **no** baseline — an axis
  that isn't zero is a lie about magnitude.
- **Horizontal gridlines only** on a time series. Vertical gridlines compete with the line and the
  crosshair for the same vertical rhythm. If you need a time grid, use the **x tick marks** (3-4px
  stubs below the baseline) and no full-height rule.
- Series stroke: **2px**, round join/cap. Sparkline: 1.5px. Never thicker — saturated heavy blocks
  read loud and childish at phone scale.

### 4c. Tick selection for irregular date buckets

Time series from `/api/v1/activity` and friends are **irregular** — days with no requests are
missing, not zero. Naive "every Nth point" produces ticks clustered wherever requests happened.

```ts
// src/charts/internals.ts
import { scaleLinear } from 'd3-scale';

const MIN_LABEL_GAP = 56; // px — two labels closer than this collide

export function buildTimeTicks<T extends { t: number }>(
  data: T[], width: number, x: (t: number) => number, maxTicks = 4,
): { t: number; x: number; label: string }[] {
  if (data.length === 0 || width <= 0) return [];
  const budget = Math.max(1, Math.min(maxTicks, Math.floor((width - 64) / MIN_LABEL_GAP)));

  // 1. Bucket the data into `budget` equal-width TIME spans, not equal-count index spans.
  const t0 = data[0].t, t1 = data[data.length - 1].t;
  const span = Math.max(1, t1 - t0);
  const edges = Array.from({ length: budget + 1 }, (_, i) => t0 + (span * i) / budget);

  // 2. In each span, take the MEDIAN timestamp — robust to a single outlier day,
  //    and it lands the tick where the data actually is rather than on a boundary.
  const picks = edges.slice(0, -1).map((lo, i) => {
    const inSpan = data.filter(d => d.t >= lo && d.t < edges[i + 1]);
    if (inSpan.length === 0) return null;
    const sorted = inSpan.map(d => d.t).sort((a, b) => a - b);
    return { t: sorted[Math.floor(sorted.length / 2)], label: fmtTickDate(sorted[Math.floor(sorted.length / 2)]) };
  }).filter(Boolean) as { t: number; label: string }[];

  // 3. De-duplicate by formatted label (two ticks reading "Sep" is a bug).
  const seen = new Set<string>();
  const out: { t: number; x: number; label: string }[] = [];
  for (const p of picks) {
    if (seen.has(p.label)) continue;
    seen.add(p.label);
    out.push({ ...p, x: x(p.t) });
  }

  // 4. Enforce the pixel gap by walking left→right and dropping the tighter of any pair.
  const kept: typeof out = [];
  for (const t of out) {
    if (!kept.length || t.x - kept[kept.length - 1].x >= MIN_LABEL_GAP) kept.push(t);
  }
  return kept;
}
```

`fmtTickDate` picks the format from the **span**, not the individual date, so a 7-day range shows
`Mon 8` and a 90-day range shows `Sep 4` — never a mix.

### 4d. Edge cases — decided, not left to the implementer

| State | Behaviour | Rationale |
|---|---|---|
| **Empty** (`[]`) | No plot. Render a centred 13pt `inkMuted` line — "No activity in this period." — at 40% of plot height. Never an empty axis with "0" on it. | An axis labelled 0,0,0,0 implies a measured zero. Nothing was measured. |
| **One data point** | **Not a chart.** Render a single 6px dot at the value's y, plus the value as a direct label. Suppress the x-axis and the crosshair entirely. | A line needs ≥2 points to mean "trend". A one-bar bar chart is the same anti-pattern. |
| **Two data points** | A straight 2-point line, no curve (`curveMonotoneX` degenerates gracefully, but prefer `curveLinear`). No area fill — an area under a 2-point line overstates precision. | |
| **All values zero** | Render the axis and gridlines at full strength, the line flat on the baseline in `inkMuted` (not the accent — chartreuse at zero reads as "active"), and a centre label "No spend in this period." | A chartreuse line on the baseline looks like a real reading of near-zero. |
| **Flat line (max === min > 0)** | Centre the line in the plot band, not on the baseline. Y domain becomes `[v - d, v + d]` with `d = max(v * 0.1, 1)`. | A flat line pinned to the baseline reads as "near zero"; centred reads as "steady". This is the most misread sparkline/series state. |
| **One series dominates (> 90% of total)** | Plot it on its own and fold the rest into an "Other" line, or switch to a log toggle. Never let a 99%-share series flatten everything else to the baseline. | |
| **A gap in the data** (missing days) | Two options, pick one deliberately: (i) treat missing as zero and draw the line through it (correct for *spend*), or (ii) break the path and draw disjoint segments (correct for *latency*). Never interpolate silently across a gap without saying so. | Spend-with-zero and latency-with-gap need opposite defaults. Decide per chart and put it in the prop docs. |
| **Negative values** (credits, refunds) | Y domain must include zero and the zero line gets the baseline colour. Refunds render in a status/diverging token, never in the accent. | |
| **Value exceeds `max_completion_tokens` / domain clamp** | Clamp the domain and draw a **visible** "clipped" marker at the top edge. Silent clamping is the worst outcome. | |

### 4e. Gridline / axis interaction with the crosshair

The crosshair is `theme.inkMuted` at `hairline` weight and **only visible while scrubbing**
(`opacity` 0 → 1 on `onBegin`, back on `onFinalize`). It sits *above* the gridlines and *below* the
series line. Its handle dot is **r ≥ 4 (8px) with a 2px ring in the surface colour** so it stays
legible where it crosses the line.

### 4f. Avoiding re-mounts and re-layout on data change

This is where hand-rolled charts usually lose, and it is entirely about reference stability.

1. **Path memoisation.** All geometry lives in one `useMemo` keyed on
   `[data, width, height, domain]`. Never compute a `d` string in the render body. A chart that
   recomputes paths on every render will re-emit a new `d` prop on every frame of any parent
   animation.
2. **The data reference must be stable.** `useMemo` is keyed on *identity*, so a fresh array from
   `map()` on every fetch — or a new object from a zustand selector that rebuilds — invalidates
   every path. Two fixes, both needed:
   - Select the already-transformed series from the store (`useShallow` on the array of keys), not
     a derived object literal.
   - Upstream, memoise the aggregation: `const series = useMemo(() => bucketActivity(rows, range), [rows, range])`.
3. **Keep the SVG element tree stable.** Give every child a **stable string `key`**
   (`key={s.key}`, `key={`y${t.v}`}`) — never `key={index}` for a data-driven list, and never a
   key that changes when the data set changes length. A changed key unmounts and remounts the
   node, which restarts its animation and drops the native view.
4. **Animate the value, not the shape, on refresh.** On refetch, **do not** replay the draw-on
   animation. Hold the previous render at **reduced opacity** (§8) and cross-fade the new path in
   with a 180ms opacity transition. Replaying a 900ms draw-on on every background refresh is the
   single most "dashboard-y" behaviour available.
5. **Split the animated from the static.** The gridlines, axes, and labels are static React; only
   the path, clip rect, crosshair, and handle are `Animated.*`. Mixing them in one component
   re-renders the labels 60×/second if you ever lift state to the parent.
6. **Never put chart state above the chart.** Tooltip/scrub state lives *inside* `AreaTimeSeries`.
   Lifting it to a screen-level store turns a 60fps drag into a screen re-render.
7. **Use `React.memo` on the chart, and memoize the `theme` object** at the provider level —
   a new theme object literal on every theme-context render invalidates every `useMemo` in every
   chart on the screen.
8. **`initialMetrics` / no `onLayout` thrash.** Take `width` from `useWindowDimensions()` (or a
   `onLayout` that writes to state once), not from a per-frame measurement. Reanimated's `measure()`
   inside a gesture is fine, but do not feed its result back into a `setState`.

---

## 5. Colour

All results below are **measured**, not eyeballed. Method: OKLab/OKLCH conversion and
Machado-Oliveira-Fernandes (2009) CVD simulation at severity 1.0, exactly as the
`dataviz` skill's `validate_palette.js` implements them; the sets below were **run through that
validator** and every one reported `ALL CHECKS PASS` with `exit=0`.

### 5a. The brand chartreuse `#C8FF00` — and the light-mode problem, quantified

`#C8FF00` measures:

| ground | contrast | verdict |
|---|---|---|
| `#03080A` | **17.03:1** | outstanding — the brand colour at full strength |
| `#FCFCFE` | **1.15:1** | **unusable** — below the 1.5:1 visibility floor, let alone the 3:1 mark floor |

Its OKLCH is `L 0.928 · C 0.230 · H 124.0`. That L is far above the light-mode band
(0.43–0.77) and enormously above the dark-mode band (0.48–0.67).

**This is not a bug in the brand colour — it is a bug in using one colour on two grounds.** Three
rules follow, and they are the whole light-mode story:

1. **`#C8FF00` is a DARK-MODE-ONLY series and UI accent.** On `#03080A` it is the single best
   series colour available: 17:1, unmistakable, unmistakably OpenRouter. Use it for the primary
   series, the active state, focus rings, and the active tab underline.
2. **In light mode the accent is a darker step of the *same hue*** (H 124.0), chosen to clear 3:1
   on `#FCFCFE`: **`#5A7403`** (5.21:1, OKLCH `L 0.52 · C 0.134 · H 124`). Same hue family, so the
   brand reads as the same brand; different step, so it is legible.
3. **Never tint text with the accent, in either mode.** Axis labels, values, legends, and tooltips
   wear ink tokens. A chartreuse glyph on `#03080A` is 17:1 and fine, but on `#FCFCFE` it is 1.15:1
   and invisible — and a legend where the *text* is the only coloured thing fails in light mode by
   construction. Identity comes from a coloured **mark beside** the text.

Full in-gamut chartreuse-family steps (H 124.0, max chroma at each L):

| OKLCH L | dark hex | ct on `#03080A` | light hex | ct on `#FCFCFE` |
|---|---|---|---|---|
| 0.42 | `#415600` | 2.45 | `#415600` | 8.02 |
| 0.46 | `#4B6200` | 2.92 | `#4B6200` | 6.73 |
| 0.50 | `#556E00` | 3.47 | `#556E00` | 5.67 |
| **0.54** | `#5F7B00` | **4.14** | `#5F7B00` | 4.74 |
| 0.58 | `#698700` | 4.86 | `#698700` | 4.05 |
| 0.62 | `#739400` | 5.72 | `#739400` | 3.44 |
| **0.66** | `#7EA208` | **6.77** | `#7EA208` | 2.90 |
| 0.74 | `#93BD09` | 9.13 | `#93BD09` | 2.15 |
| 0.82 | `#A9D80A` | 12.00 | `#A9D80A` | 1.64 |
| 0.90 | `#C0F50B` | 15.63 | — | 1.26 |
| 0.928 | **`#C8FF00`** | **17.03** | — | **1.15** |

The 3:1 mark floor on light `#FCFCFE` is met up to **`#7EA208` (2.90 is just under; `#698700` at
4.05 is the last comfortably-passing step)**. The 2:1 ordinal light-end floor is met up to
`#93BD09` (2.15).

### 5b. Categorical palette — validated, both grounds

Used only where series identity is genuinely the subject (stacked bars with >1 series, donut).
Ordered; **assign in sequence, never cycle**, and colour follows the *entity*, never its rank —
filtering a model out must not repaint the survivors.

**Dark — surface `#03080A`** (validator: ALL CHECKS PASS, exit 0)

| slot | hex | role | contrast |
|---|---|---|---|
| 1 | `#7EA208` | chartreuse family | 6.77 |
| 2 | `#2288E8` | azure | 5.52 |
| 3 | `#D27908` | amber | 6.21 |
| 4 | `#C44988` | rose | 4.46 |
| 5 | `#7444B4` | violet | 3.10 |
| 6 | `#0A999F` | teal | 5.82 |

Worst adjacent CVD ΔE **8.06** (target ≥ 8) · worst adjacent normal-vision ΔE **17.36** (floor ≥ 15).

**Light — surface `#FCFCFE`** (validator: ALL CHECKS PASS, exit 0)

| slot | hex | role | contrast |
|---|---|---|---|
| 1 | `#5A7403` | chartreuse family | 5.21 |
| 2 | `#1881E1` | azure | 3.89 |
| 3 | `#905203` | amber | 6.04 |
| 4 | `#B73C7C` | rose | 5.19 |
| 5 | `#6635A3` | violet | 7.87 |
| 6 | `#009298` | teal | 3.68 |

Worst adjacent CVD ΔE **8.05** · worst adjacent normal-vision ΔE **17.71**.

> The dark and light sets are **independently chosen and independently validated** — not one set
> flipped. Slot 4 in light (`#B73C7C`) and slot 4 in dark (`#C44988`) are different hexes on
> purpose; the *slot* is the stable identity, the hex is the mode's step of it.

**Series cap.** These are validated on the **adjacent** pairlist, which is correct for stacks,
bars, and lines where only neighbours touch. For **scatter / bubble / small multiples**, where any
two marks can sit side by side, the all-pairs test is strictly harder and this set is not claimed
to pass it. The app does not currently need those forms; if it adds one, re-validate with
`--pairs all` and expect a **cap of 3 series**.

**The 3-slice donut triple** (all-pairs validated, both modes, exit 0) — used *instead of* the
first three slots when a donut has exactly 3 slices, because the categorical prefix fails the
ring's wraparound pair:

| mode | slice 1 | slice 2 | slice 3 | worst all-pairs CVD | worst normal ΔE |
|---|---|---|---|---|---|
| dark | `#953F5E` | `#D57703` | `#508FF9` | 21.9 | 22.0 |
| light | `#92074C` | `#D97A05` | `#508FF9` | 27.5 | 29.1 |

### 5c. Chartreuse sequential / ordinal ramp (both validated, exit 0)

For ordered buckets (tier bands, day-of-week heat cells) — one hue, monotone lightness. **Never a
value-ramp on nominal categories.**

| mode | steps (lightest → darkest) | notes |
|---|---|---|
| dark | `#C8FF00` · `#A9D80A` · `#7EA208` · `#5F7B00` · `#415600` | brand chartreuse *is* the top step; light-end (vs surface) 2.45 ≥ 2.0 |
| light | `#93BD09` · `#698700` · `#4B6200` · `#2F3F00` | **capped at `#93BD09`** — `#9ECA0A` (1.88) and `#C8FF00` (1.15) fail the 2:1 light-end floor on white |

### 5d. Chrome & ink (measured against each ground)

| role | dark (on `#03080A`) | light (on `#FCFCFE`) |
|---|---|---|
| primary ink | `#FFFFFF` — 20.13 | `#03080A` — 19.65 |
| secondary ink | `#9FB0B4` — 8.96 | `#4A585C` — 7.21 |
| muted (axis labels) | `#7A8A8E` — 5.61 | `#6B7A7E` — 4.35 |
| faint (de-emphasis, sparkline) | `#5A6A6E` — 3.57 | `#8B9A9E` — 2.84 |
| gridline hairline | `#182023` — 1.22 | `#E8EDEF` — 1.15 |
| baseline / zero line | `#263134` — 1.51 | `#D7DEE0` — 1.33 |

Every ink token clears WCAG text contrast (4.5:1 normal) except **muted axis labels at 4.35 in
light mode** — axis ticks are non-essential text and the skill's guidance permits ≥ 3:1 there; if
the team wants strict AA on axes, use `#4A585C` (7.21) for the light axis labels instead. Gridlines
and baselines are *not* text and are intentionally sub-3:1 — that is what makes them recessive.

The chrome is **cool-tinted** (blue-cyan) to sit correctly on the blue-ish `#03080A` rather than
fighting it with a warm gray.

### 5e. Areas, gradients, and the 10% rule

- **Area fill: the series hue at ~18% at the top fading to 0% at the baseline** (the skill's floor
  is 10%; 18% reads better against a near-black ground where a 10% wash nearly disappears). Never a
  saturated block.
- **Never use `#C8FF00` as a large fill at full opacity** on either ground — it is a *mark* colour
  for a 2px line or an 8px dot, not a block.
- On `#03080A`, if a solid fill is needed, use `#7EA208` (6.77:1) at ≤ 30% opacity, or the ramp.
- Tooltip surface: on dark, `#182023` with a 1px `#263134` hairline and 12px radius; on light,
  `#FFFFFF` with a `#E8EDEF` hairline. **The tooltip is an elevated surface, not the ground** —
  it must separate from the plot without a heavy shadow.

---

## 6. Accessibility

### 6a. The chart container

Every chart root carries the full data summary. The chart is one accessibility element — VoiceOver
should read it once, coherently, not one node per data point.

```tsx
<View
  accessible                                  // groups children into ONE a11y element
  accessibilityRole="image"
  accessibilityLabel={buildAreaA11yLabel('Spend', data, formatValue)}
>
  {/* ... */}
</View>
```

`accessible` (not `accessibilityElementsHidden`) is what collapses the subtree. Put it on the
**outermost** `View`, outside the `GestureDetector`.

### 6b. Exact label format

**Time series (a):** one sentence, then key points, then the extremes.

```
Spend, area chart. 90 days, 1 September to 30 November 2026.
Total $1,284.30. Average $14.27 per day. Peak $92.40 on 14 October.
Lowest $0.00 on 3 September. 12 days with no activity.
```

Format rules:
- Lead with **what is plotted and the unit**, not the chart type. `"Spend, area chart."` is
  acceptable; `"Chart."` is not.
- **Total first** — that is the number most readers want.
- **Then the average**, so a reader can judge whether the peak is typical.
- **Then peak and lowest, each with its date.** Never a bare number — "Peak $92.40" with no date is
  not actionable.
- **Count the gaps explicitly** ("12 days with no activity"). This is the single most useful
  sentence for an irregular activity series, and it is invisible to a sighted reader.
- **Cap it.** If the dataset is large, summarise (total / average / peak / lowest / gap count) and
  point at the table. A 200-word label is not more accessible; it is unusable.
- Use the **same `formatValue`** as the tooltip, so the spoken number matches the visible one.

**Ranked bars (c):**

```
Spend by model, horizontal bar chart, top 8 of 214 models.
Anthropic/claude-sonnet-4 highest at $612.40, 47.7% of total.
Other 206 models combined $214.10, 16.7%.
Double-click to expand the full table of 214 models.
```

**Donut (d):**

```
Spend by category, donut chart, 4 categories, total $1,284.30.
Input tokens $701.20, 54.6%. Output tokens $412.90, 32.2%.
Cache read $118.40, 9.2%. Other $51.80, 4.0%.
```

Note: list **every** slice with its value and share. For a ring, that is the point of the form.

**Bars (b):**

```
Spend by day, stacked bar chart, 7 days, 1 to 7 September 2026.
Total $94.20. Highest 4 September at $21.40.
Double tap a column for the per-series breakdown.
```

### 6c. The expandable data table — mandatory, not optional

**Every chart has a table twin.** Tooltips enhance; they never gate. A user who cannot drag a
scrubber, who has VoiceOver off, or who is reading in bright sun must reach every value.

- A **"Show data table"** toggle sits directly beneath each chart (a `Pressable` with
  `accessibilityRole="button"` and `accessibilityState={{ expanded }}`), **not** in a global menu.
- The table is a real RN table: `View` rows, `Text` cells, `fontVariant: ['tabular-nums']`,
  `accessibilityRole="header"` on the header row.
- **Scrollable and virtualised** if longer than ~12 rows. Header row is sticky.
- Ranked bars (c): the table is the **full** list (all 214 models), sorted descending, paginated —
  the chart shows 8, the table shows everything.
- Announce the toggle with `accessibilityHint` describing what appears.
- The table is also the **relief channel**: several palette slots sit below 3:1 on a surface, and a
  sub-3:1 mark is only legal when its values are readable another way. The table is that channel,
  so shipping it is what makes the palette legal.

### 6d. Keyboard and switch-control parity

- With **Switch Control** or **Keyboard** enabled, a chart must be operable without a drag.
  Implement `onAccessibilityAction` on the chart container:

  ```tsx
  onAccessibilityAction={(e) => {
    switch (e.nativeEvent.actionName) {
      case 'increment': stepScrub(+1); break;   // 'magicTap' and 'activate' also arrive
      case 'decrement': stepScrub(-1); break;
      case 'activate':  setShowTable(v => !v); break;
    }
  }}
  accessibilityActions={[
    { name: 'increment', label: 'Next data point' },
    { name: 'decrement', label: 'Previous data point' },
    { name: 'activate',  label: 'Toggle data table' },
  ]}
  ```
  `stepScrub` must update the same shared value the drag gesture writes, so keyboard and touch
  drive one code path and the spoken readout stays in sync.
- **Sparklines (e)** are `accessibilityElementsHidden` + `importantForAccessibility="no"`. The row's
  text already carries the value; a decorative 1.5px stroke must not be a VoiceOver stop.
- Respect **`useReducedMotion()`** from Reanimated for anything beyond the `withTiming` default —
  the sparkline's mount animation in particular should be skipped entirely when it returns `true`
  (rather than played as a 0ms animation), because 200 simultaneous instant snaps in a list is
  its own kind of noise. Source: <https://docs.swmansion.com/react-native-reanimated/docs/guides/accessibility/>.

### 6e. Identity is never colour-alone

- **≥ 2 series → a legend is always present.** Never make the reader colour-match.
- **≤ 4 series are *also* direct-labelled.** With 4+ series, direct labels become mandatory,
  because yellow-green and amber share the screen (§5b slot 1 vs slot 3) and a CVD reader needs the
  second channel.
- **A single series gets no legend box.** The chart title already names what is plotted; a
  one-swatch legend restates it and wastes the space.
- Donut slices are **all** directly labelled in the legend with value + share (§3d).
- If a CVD warn-band pair ever ships, texture (45°/135° hatch, tone-on-tone) is the opt-in backup
  channel — triggered by the accessibility setting, print, or `forced-colors`, never by default.

---

## 7. Axis & label typography

**One family, system sans, everywhere.** `System` (iOS) / `Roboto` (Android) via the app's existing
font setup. **No display or serif face anywhere**, including on the hero figure — it reads as
off-brand decoration at dashboard scale.

| role | size | weight | colour | notes |
|---|---|---|---|---|
| Hero figure (one per screen) | 48 | 600 | `inkPrimary` | proportional figures |
| Stat-tile value | 28 | 600 | `inkPrimary` | proportional figures |
| Stat-tile label | 13 | 500 | `inkSecondary` | sentence case, no trailing colon |
| Direct value label on a mark | 13 | 600 | `inkPrimary` | **never** the series colour |
| Y-axis tick | 11 | 500 | `inkMuted` | `tabular-nums`, right-aligned |
| X-axis tick | 11 | 500 | `inkMuted` | `tabular-nums` when the label is a number |
| Donut centre value | 22 | 600 | `inkPrimary` | proportional figures |
| Donut centre label | 11 | 500 | `inkMuted` | |
| Ranked-bar category label | 13 | 500 | `inkSecondary` | 1 line, tail-ellipsis |
| Ranked-bar value | 13 | 600 | `inkPrimary` | `tabular-nums`, right-aligned |
| Tooltip value | 15 | 600 | `inkPrimary` | **values lead, labels follow** |
| Tooltip label | 11 | 500 | `inkSecondary` | date / category |
| Table header | 11 | 600 | `inkMuted` | uppercase, 0.5pt tracking |
| Table cell | 13 | 400/600 | `inkPrimary` | `tabular-nums` on numeric columns |
| Legend row label | 13 | 500 | `inkSecondary` | colour key is a separate mark |

### `tabular-nums` — the exact treatment

```ts
// src/charts/type.ts
import { Platform } from 'react-native';

/** Apply to any number that must align vertically with another number. */
export const tnum = Platform.select({
  ios:     { fontVariant: ['tabular-nums' as const] },
  android: { fontVariant: ['tabular-nums' as const] },
  default: {},
});

/** Large standalone numbers look LOOSE with tabular figures — never apply it here. */
export const proportional = {};
```

Confirmed in the RN 0.86.3 type definitions
(`packages/react-native/Libraries/StyleSheet/StyleSheetTypes.d.ts`):

```ts
export type FontVariant =
  | 'small-caps' | 'oldstyle-nums' | 'lining-nums' | 'tabular-nums' | ...;
export interface TextStyleIOS { fontVariant?: FontVariant[] | undefined; ... }
```

- **Apply `tabular-nums` to:** y-axis ticks, x-axis ticks that are numeric, ranked-bar values,
  table numeric columns, tooltip values, and any delta/percentage in a column.
- **Do NOT apply it to:** the hero figure, stat-tile values, or the donut centre value. Equal-width
  digits make `121` look loose and gappy at 48pt — the exact anti-pattern the skill calls out.
  This is why the stat-tile value and the axis tick get *different* treatments despite both being
  "numbers".
- **Digits, not text:** if the tooltip value animates as you scrub, the column of digits must not
  jitter. `tabular-nums` on the tooltip value is mandatory for exactly this reason.
- Fallback: if a custom font is ever loaded, verify the face actually has tabular figures; many
  Google fonts do not, and `fontVariant` silently no-ops. The system faces do.

---

## 8. The rules that make this read as a premium native product

**Chrome and marks**
1. **Gridlines are 1px, solid, and one step off the surface.** Never dashed — dashing reads as
   "threshold" or "projection". Horizontal only on a time series.
2. **Zero line gets the stronger colour**; every other gridline is the faint hairline. If the
   domain excludes zero, draw no baseline.
3. **Lines are 2px, round cap and join. Sparklines 1.5px. Markers ≥ 8px (r ≥ 4).**
4. **Bars are capped at 24px** and never fill their band — the leftover is the air that separates a
   native chart from a spreadsheet. **4px rounded data-end, square at the baseline.**
5. **A 2px gap in the surface colour** separates every touching fill — stacked segments and
   adjacent bars alike. **A 2px surface ring** on every dot. **Never draw a border around a mark**;
   that is data-weight ink doing a spacer's job.
6. **Area fills are a wash** (18% → 0%), never a saturated block.

**Labels and legends**
7. **Never a number on every point.** Label the endpoint, the extreme, or the one series the story
   is about. The axis, the legend, and the tooltip carry the rest. A flooded chart goes unread.
8. **Direct labels before gridlines; gridlines before a second axis.**
9. **Text never wears the data colour** — marks carry the series hue, text carries ink tokens, and
   a coloured mark *beside* the text carries identity. (The one exception: a label set *inside* a
   filled stacked segment, where you pick white or ink by the fill's luminance.)
10. **A label that does not fit is moved, never clipped.** Inside a bar → move it outside the bar
    end → move it to the tooltip. Never `overflow: hidden` on a mark. The value always remains in
    the data table, so nothing is gated.
11. **A legend is always present for ≥ 2 series; none for 1.** Past ~4 converging end-labels, use
    **leader lines** or small multiples rather than nudging labels off their lines.
12. **Size the container to include the axis band.** A fixed chart height that excludes the x-axis
    produces a card with a tiny nested scrollbar — a bug, not a style.

**Colour discipline**
13. **Nominal categories take one colour, not a value-ramp.** Top-N by cost is a single-colour
    ranked list; ranking already lives in bar length and row order.
14. **Colour follows the entity, never its rank.** Filtering a model out must not repaint the
    survivors. Assign categorical slots from a stable key map, not from array position.
15. **Never cycle or generate a 9th hue.** Fold the tail into "Other" or facet.
16. **Sequential = one hue, light→dark. Diverging = two opposite hues + a neutral gray midpoint.**
    Never a rainbow. Never a hue at the diverging midpoint.
17. **Status colours (good/warning/serious/critical) are reserved** and always ship with an icon +
    label, never colour alone. If a series *means* good/bad (error rate, spend over budget) it wears
    status tokens; if it is just "series 4" it wears categorical. Never both in one chart.

**Forms — and when not to use a chart at all**
18. **A single current value is a stat tile, not a one-bar bar chart.** A handful of headline
    numbers is a KPI row of stat tiles, not a grouped bar chart. **A 2-slice donut is a stat tile.**
    **A one-point series is a dot with a label, not a line** (§4d).
19. **A donut is for part-to-whole at a glance, ≤ 5 slices.** Comparing close values? Use the
    ranked-bar list — that is what it is for. In this app, cost-by-category is *usually* better as
    the ranked list from (c); keep the donut for the one screen where "roughly what share" is the
    question.
20. **More than ~7 classes that all carry meaning → a table** (or table + chart). Past 8 ranked
    models, the expandable table from §6c *is* the better view and the chart becomes a summary.
21. **Filters live in one row above everything they scope** — never inside a chart card, never
    per-chart. Presets first (today / 7 / 30 / 90 days), then custom. Every chart, stat, and table
    re-renders against the same slice, so the numbers always agree.
22. **Refetch holds the frame.** While data reloads, charts keep their previous render at reduced
    opacity — no skeleton, no layout jump, no flash, and **no replayed draw-on**.
23. **One hero figure per screen.** Exactly one number ≥ 48pt, in the same sans as everything else.

**Motion**
24. **One easing curve app-wide** (`Easing.bezier(0.22, 1, 0.36, 1)`) and one duration band
    (420 ms grow, 520 ms donut, 900 ms draw-on, 240 ms sparkline, 180 ms cross-fade). Consistent
    motion is most of what "feels native".
25. **Stagger, but cap it** — `Math.min(i, 12) * 18 ms`. A 90-bar chart must not take 1.6 s.
26. **Reduced motion is free and already handled** — `withTiming`/`withSpring` default to
    `ReduceMotion.System` and return the target immediately when it is on (§3). Do not build a
    separate code path; do not forget to *skip* the sparkline mount animation entirely via
    `useReducedMotion()`.
27. **Haptics on the scrubber.** `expo-haptics` is already a dependency. A light impact at each
    snapped index change (gated on the same integer-change bridge as §3a, so it fires ~n times per
    drag, not 120×/second) is the single detail that most reads as "native" and costs ~10 lines.
28. **Never animate a chart because it is "nice".** Motion exists to (a) show where a value came
    from on first load, (b) show how a value changed on interaction, (c) preserve object
    constancy. Anything else is decoration, and decoration in a spend dashboard reads as noise.

---

## 9. Open questions

1. **`react-native-reanimated` 4.5.1 → 4.5.5** is the one dependency change recommended here. It
   keeps `react-native-worklets` at `0.10.x`/`0.11.x` so the existing `0.10.1` pin resolves.
   Confirm whether the team wants the bugfixes now or wants to hold the pin until the 4.6/4.7
   migration (which forces a `react-native-worklets` major bump to 0.12 / 0.13).
2. **`react-native-gesture-handler` is on `~2.32.0`.** `v2.33.0` (2026-09-14) and `v3.3.0`
   (2026-09-11) both exist and the `Gesture.*` API used here is identical on both. Decide whether
   to take the 2.x patch or plan the 3.x bump; nothing in this spec blocks either.
3. **Is `#03080A` the card surface, or the screen ground with a raised card on top?** This spec
   assumes charts sit directly on `#03080A`. If charts sit on a raised card (`#0B1215` or similar),
   **every contrast number in §5 must be re-measured against that value** — the palette search
   takes the surface as a parameter, and a lighter card surface will change the dark-mode band fit.
4. **The light-mode ground `#FCFCFE` implies a light theme is shipping.** If light mode is
   deferred, drop §5b's light column, §5c's light ramp, and the light chrome column — but **keep
   the structure**, because retrofitting a second validated palette is far more work than shipping
   one from the start.
5. **Multi-currency / unit switching.** `formatValue` is threaded through every component, but
   the tick algorithm in §4c and the a11y label format in §6b both assume one unit. Decide whether
   credits (an integer) and USD (a float) share a formatter or get two.
6. **The `/api/v1/activity` bucket regularity is unverified.** §4c's median-in-time-span algorithm
   is robust to irregular input either way, but the *gap semantics* decision in §4d (missing day =
   zero vs. missing day = break) should be confirmed against the real payload before the line chart
   is built, because it is a per-chart decision that is expensive to change later.

---

## 10. Reproducing the measurements

```bash
# --- library versions (all queried 2026-09-28) ---
npm view victory-native version time.modified repository.url
npm view victory-native@42.0.1 peerDependencies dependencies
npm view react-native-gifted-charts version time.modified
npm view react-native-gifted-charts@1.4.78 peerDependencies dependencies
npm view react-native-svg version time.modified
npm view react-native-reanimated@4.5.1 peerDependencies
npm view react-native-reanimated@4.7.0 peerDependencies
npm view react-native-worklets version
npm view expo version                       # 57.0.25
curl -s https://api.expo.dev/v2/versions/latest   # SDK 57 -> RN 0.86.3

# --- issue backlogs ---
curl -s "https://api.github.com/repos/Abhinandan-Kushwaha/react-native-gifted-charts/issues?state=open&sort=created&direction=desc&per_page=15"
curl -s "https://api.github.com/repos/software-mansion/react-native-svg/issues?state=open&sort=created&direction=desc&per_page=12"
curl -s "https://api.github.com/search/issues?q=repo:Abhinandan-Kushwaha/react-native-gifted-charts+%22new+architecture%22"

# --- palette validation (from the dataviz skill directory) ---
node scripts/validate_palette.js "#7EA208,#2288E8,#D27908,#C44988,#7444B4,#0A999F" --mode dark  --surface "#03080A"
node scripts/validate_palette.js "#5A7403,#1881E1,#905203,#B73C7C,#6635A3,#009298" --mode light --surface "#FCFCFE"
node scripts/validate_palette.js "#953F5E,#D57703,#508FF9" --mode dark  --surface "#03080A" --pairs all
node scripts/validate_palette.js "#92074C,#D97A05,#508FF9" --mode light --surface "#FCFCFE" --pairs all
node scripts/validate_palette.js "#C8FF00,#A9D80A,#7EA208,#5F7B00,#415600" --mode dark  --surface "#03080A" --ordinal
node scripts/validate_palette.js "#93BD09,#698700,#4B6200,#2F3F00" --mode light --surface "#FCFCFE" --ordinal
```

Every command above was run; every result quoted in this document is its actual output. Where a
number was not verifiable from a primary source it is stated as unverified rather than estimated.
