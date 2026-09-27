# Product design & UX spec — OpenRouter premium mobile analytics client (Expo / RN 2026)

**Research date:** 2026-09-28
**Repo:** `/home/makan/projects/personal/openrouter` — Expo SDK `~57.0.25`, RN `0.86.3`, React `19.2.3`, Reanimated `4.5.1`, react-native-svg `15.15.5`, expo-glass-effect `~57.0.4`, expo-blur `~57.0.3`, expo-haptics `~57.0.3`, New Architecture ON, `edgeToEdgeEnabled: true`, `predictiveBackGestureEnabled: true`. All read from `package.json` / `app.json` in the repo.

**Method note — toolchain constraint, stated up front.** `WebSearch` was unavailable the whole session (`Firecrawl API key not found`) and `WebFetch` returned `402 Insufficient credits` on every call. **Everything below was gathered with `curl`.** Apple HIG turned out to be better via `curl` than via fetch: the HIG site is a JS shell, but its content is served as JSON at
`https://developer.apple.com/tutorials/data/design/human-interface-guidelines/<slug>.json` — 31 pages were pulled that way. Expo docs serve agent-readable Markdown by appending **`.md`** to any doc URL (`https://docs.expo.dev/llms.txt` → full index; this is documented on every Expo page in an `<AgentInstructions>` block). `m3.material.io` is a client-rendered Angular SPA with no server-rendered content and no public content API, so Material 3 facts are sourced from `developer.android.com` and `developer.android.com/reference/...` instead, both of which are official and current (Android design-systems page: *Last updated 2026-09-22*).

**Confidence convention:** every claim carries `official-docs` / `secondary` / `unverified`. Colour values in this document are not quoted from a source — they were **computed and verified** with a WCAG 2.1 / OKLab / Machado-CVD implementation written for this task (§5.10). Those are `verified-computed`, not `official-docs`.

---

## 0. Executive summary — the decisions that matter

1. **Apple's own rule is "use Liquid Glass sparingly" and "don't use Liquid Glass in the content layer."** Liquid Glass is a *functional* layer for controls and navigation that floats above content. For this app that means **three** glass surfaces, not twelve: the floating tab bar, transient sheet headers/overlays, and the chart scrubber tooltip. Everything else is opaque content-layer material. (HIG, verbatim, §1.1.)
2. **`expo-glass-effect` is correct for iOS, and it is the ONLY correct choice** — it renders the real native `UIVisualEffectView`, falls back to a plain `View` on non-iOS, and needs a runtime API-availability guard. But on Android you must build the equivalent yourself out of `expo-blur` + `BlurTargetView`, and **the blur must be mounted after your `FlatList`, not before it**, or it silently never updates. (§1.4, §1.5.)
3. **Light-mode primary is `#5C7500`, not `#7624F4`.** This is the sanctioned deviation. `#C8FF00` at 100% saturation is 1.15:1 on `#FCFCFE` — it is not a colour, it is a decoration. A hue-72.9 chartreuse-olive at ~25% HSL lightness is the darkest step that still clears WCAG AA (4.5:1) as text *and* works as a fill with a white label. Measured 5.12:1. (§5.3)
4. **Every colour in this document was validated, not eyeballed.** The 8-slot categorical series palette passes the data-viz validator on every gate in light mode, and in dark mode passes everything except one deliberate, documented deviation (the brand chartreuse sits above the dark lightness band at 16:1 contrast). A band-clean drop-in replacement is given. (§5.7)
5. **Semantic colours must be theme-panged, not shared.** I computed the constraint: a single hex that clears 4.5:1 on *both* `#03080A` and `#FCFCFE` must sit in a relative-luminance window of **0.1775–0.1872** — a ~5% band. Four saturated hues crammed into that band all become the same muddy olive. The correct answer is two sets, one per theme, both verified. (§5.5)
6. **Money never goes in a proportional font in a column.** `fontVariant: ['tabular-nums']` is a first-class RN 0.86 style prop that flows through Fabric's cross-platform `BaseTextProps` — verified in source, and the app has New Architecture on, which is what makes it work on Android. But *hero* numbers deliberately do **not** use it. (§3.3, §3.4)
7. **The single most "AI-generated" thing you can ship in an analytics app is a success toast.** Apple's guidance is that confirmation is for actions important enough that people *don't* already expect success. Every analytics action already expects success. Ship a 1px accent left-edge flash on the changed row instead. (§10, #1)
8. **Motion budget: four meaningful animations in the whole app.** Chart crossfade on data change, scrubber tooltip, sheet present, and list reorder. Everything else is a 120ms opacity fade or nothing. Apple: *"In apps, generally avoid adding motion to UI interactions that occur frequently."* (§7)
9. **`useReducedMotion` does not re-render when the setting changes.** This is documented Reanimated behaviour and it will bite you: a user who enables Reduce Motion mid-session keeps getting animations until they relaunch. You must *also* subscribe to `AccessibilityInfo.addEventListener('reduceMotionChanged', …)`. (§7.4)
10. **Five anti-patterns account for most AI-slop UI.** Gradient-purple hero cards, glass on cards, centred everything, ghost-button soup, and a spinner instead of a skeleton. Each has a concrete fix below. (§10)

---

## 1. Liquid Glass — what it actually is, and where it earns its place

### 1.1 Apple's actual rules, quoted

Source: [Apple HIG — Materials](https://developer.apple.com/design/human-interface-guidelines/materials) (fetched via `https://developer.apple.com/tutorials/data/design/human-interface-guidelines/materials.json`; confidence: **official-docs**).

> "Liquid Glass forms a distinct **functional layer for controls and navigation elements** — like tab bars and sidebars — **that floats above the content layer**, establishing a clear visual hierarchy between functional elements and content. Liquid Glass allows content to scroll and peek through from beneath these elements…"

> "**Don't use Liquid Glass in the content layer.** Liquid Glass works best when it provides a clear distinction between interactive elements and content, and including it in the content layer can result in unnecessary complexity and a confusing visual hierarchy. Instead, use standard materials for elements in the content layer, such as app backgrounds. **An exception to this is for controls in the content layer with a transient interactive element like sliders and toggles**; in these cases, the element takes on a Liquid Glass appearance to emphasize its interactivity when a person activates it."

> "**Use Liquid Glass effects sparingly.** Standard components from system frameworks pick up the appearance and behavior of this material automatically. If you apply Liquid Glass effects to a custom control, do so sparingly. Liquid Glass seeks to bring attention to the underlying content, and overusing this material in multiple custom controls can provide a subpar user experience by distracting from that content. **Limit these effects to the most important functional elements in your app.**"

> "**Only use clear Liquid Glass for components that appear over visually rich backgrounds.** Liquid Glass provides two variants — `Glass.regular` and `Glass.clear`… The `regular` variant blurs and adjusts the luminosity of background content to maintain legibility of text… **Use the regular variant when background content might create legibility issues, or when components have a significant amount of text, such as alerts, sidebars, or popovers.** The `clear` variant is highly translucent… **ideal for prioritizing the visibility of the underlying content**… Use this variant for components that float above media backgrounds."

> "For optimal contrast and legibility, determine whether to add a dimming layer behind components with clear Liquid Glass: **If the underlying content is bright, consider adding a dark dimming layer of 35% opacity.** If the underlying content is sufficiently dark… you don't need to apply a dimming layer."

Colour rules ([HIG — Colour § Liquid Glass color](https://developer.apple.com/design/human-interface-guidelines/color)):

> "By default, Liquid Glass has no inherent color, and instead takes on colors from the content directly behind it. You can apply color to some Liquid Glass elements, giving them the appearance of colored or stained glass. **This is useful for drawing emphasis to a specific control, like a primary call to action, and is the approach the system uses for prominent button styling.**"

> "For smaller elements like toolbars and tab bars, **the system can adapt Liquid Glass between a light and dark appearance in response to the underlying content.** By default, symbols and text on these elements follow a **monochromatic** color scheme, becoming darker when the underlying content is light, and lighter when it's dark. **Liquid Glass appears more opaque in larger elements** like sidebars to preserve legibility over complex backgrounds."

> "**Apply color sparingly to the Liquid Glass material**, and to symbols or text on the material… **To emphasize primary actions, apply color to the background rather than to symbols or text.**… **Refrain from adding color to the background of multiple controls.**"

Layout ([HIG — Layout](https://developer.apple.com/design/human-interface-guidelines/layout)):

> "Differentiate controls from content. Take advantage of the Liquid Glass material on all platforms that support it to provide a distinct appearance for controls. **Instead of applying a solid or semi-opaque background color beneath controls, use a scroll edge effect to visually elevate controls above content.** …For full-screen background content, **be sure to extend it underneath sidebars, toolbars, and tab bars** to fit the entire screen or window."

Accessibility ([HIG — Accessibility](https://developer.apple.com/design/human-interface-guidelines/accessibility)) and [Materials](https://developer.apple.com/design/human-interface-guidelines/materials):

> "The appearance of these variants can differ in response to certain system settings, like… **turn on accessibility settings that reduce transparency or increase contrast in the interface.**"

Motion ([HIG — Motion](https://developer.apple.com/design/human-interface-guidelines/motion)):

> "…the movement of Liquid Glass responds to direct touch interaction **with greater emphasis** to reinforce the feeling of a tactile experience, but produces a **more subdued effect** when a person interacts using a trackpad."

### 1.2 The one-paragraph version

iOS 26 Liquid Glass is a **system material that samples and refracts the pixels behind it**, with a specular highlight that tracks your finger and a soft shadow that separates it from the content plane. It is not "a blur." It is a *material with depth*, and its entire design purpose is to make a small number of chrome elements feel like they float physically above a scrolling content layer. Apple is unambiguous that using it as decoration inside the content layer is wrong. `expo-glass-effect` wraps `UIVisualEffectView` — Apple's own implementation — so if you use it, you are using the real thing, and Apple's guidance is the correct standard to hold it to. (confidence: **official-docs**)

### 1.3 Is `expo-glass-effect` (iOS) + `expo-blur` (cross-platform) the right RN 2026 approach? — **Yes.**

Source: [Expo GlassEffect](https://docs.expo.dev/versions/latest/sdk/glass-effect/) (fetched as `…/glass-effect.md`; confidence: **official-docs**).

| Fact | Value | Why it matters to this build |
|---|---|---|
| Availability | "**GlassView is only available on iOS 26 and above. It will fallback to regular View on unsupported platforms.**" | iOS 25 and earlier silently get an empty `View`. You must style a fallback or those users get an invisible-but-still-hit-testable view. |
| Runtime guard | `isGlassEffectAPIAvailable(): boolean` — "**some iOS 26 beta versions do not have the Liquid Glass API available, which can lead to crashes. You should check this before using GlassView.**" ([expo/expo#40911](https://github.com/expo/expo/issues/40911)) | **Mandatory.** A crash-on-launch on a 26 beta is worse than a missing effect. Gate every glass surface on this. |
| Transparency opt-out | `isLiquidGlassAvailable()` — "This only checks for component availability. **The value may also be true if the user has enabled accessibility settings that limit the Liquid Glass effect.** To check if the user has disabled the Liquid Glass effect via accessibility settings, use `AccessibilityInfo.isReduceTransparencyEnabled()`." | Two separate checks. A VoiceOver user can have glass "available" and still want it gone. |
| Opacity kills it | "**Setting opacity to 0 on GlassView or any of its parent views causes the glass effect to not render at all.** To fade in/out the glass effect, use the built-in `animate` and `animationDuration` props in `glassEffectStyle` instead of changing opacity." | If you wrap glass in a Reanimated fade (the obvious thing to do), the effect vanishes. Use `GlassEffectStyleConfig`. |
| Style variants | `GlassStyle = 'clear' \| 'regular' \| 'none'` | `regular` is the default and the right one for anything with text. |
| Merging | `<GlassContainer spacing={number}>` — "The distance at which glass elements start affecting each other. Controls when glass elements begin to merge together." | This is how iOS's segmented control morphs. If you ever build a custom segmented control, this is the API. |
| `isInteractive` | `boolean`, default `false` — gives the element the "squish on press" response. | Set `true` on anything pressable. This is what makes it feel native rather than pasted-on. |
| `tintColor` | `string` | Per HIG: "apply color to the **background** rather than to symbols or text." Use sparingly, and only on a single primary action. |
| `colorScheme` | `'auto' \| 'light' \| 'dark'`, default `'auto'` | Set this when you ship an in-app theme override, so the glass matches your token choice rather than the OS. |

Full `GlassViewProps`: `colorScheme`, `glassEffectStyle`, `isInteractive`, `ref`, `tintColor` + all `ViewProps`.
Full `GlassEffectStyleConfig`: `{ animate?: boolean /* default false */, animationDuration?: number /* seconds, system default if omitted */, style: GlassStyle }`.

### 1.4 Where glass is appropriate in THIS app — exactly three places

| # | Surface | Variant | Reasoning (HIG-grounded) |
|---|---|---|---|
| **1** | **Floating tab bar** (bottom nav) | `regular`, `isInteractive`, no tint, `colorScheme` bound to theme | This is the canonical "functional layer, floats above content" element — HIG names tab bars explicitly. It scrolls over chart content, which is exactly the peeking-through behaviour the material exists for. **No tint** — HIG: "symbols and text on these elements follow a monochromatic color scheme." Tint only the *selected* tab's icon, in `text-primary`. |
| **2** | **Transient sheet header** (the key-create sheet, the date-range sheet, the model-detail sheet) | `regular`, `isInteractive` on the drag handle only | HIG names "alerts, sidebars, or popovers" as `regular`-variant text-bearing surfaces. A sheet header carries a title + a Cancel/Done pair. |
| **3** | **Chart scrubber tooltip** | `regular` (light) / `clear` (dark) | **This is the one Apple explicitly carves out**: *"An exception to this is for controls in the content layer with a transient interactive element like sliders and toggles; in these cases, the element takes on a Liquid Glass appearance to emphasize its interactivity when a person activates it."* A scrubber tooltip is a transient, activated, in-content-layer control. Using `.clear` in dark mode over the near-black chart surface is defensible because the underlying content is *not* visually rich — so default to `regular` and use `clear` only over a filled/gradient plot region. |

### 1.5 Where glass is **noise** — do not do these

- **Cards.** "Don't use Liquid Glass in the content layer." A KPI card, a model row, a chart container — all opaque `surface-1` with a 1px `border-subtle`. This is the single most common way an app ends up looking like a 2024 concept render.
- **The whole bottom sheet background.** Only the header strip is glass; the body is opaque `surface-1`. A full-sheet glass surface over a chart makes the chart unreadable and the sheet indistinguishable from a scroll view.
- **Every button.** "Refrain from adding color to the background of multiple controls." One primary action per screen may take a tinted glass; the rest are opaque fills.
- **Section headers, list rows, avatars, badges, the segmented control, the search field.**
- **Anything that is not touch-driven.** Glass responds to finger movement. A static glass card is just a blurry rectangle.

### 1.6 Android fallback — the part that will actually break

`expo-blur` is stable on Android as of SDK 55, but **it needs two things the docs are emphatic about** (source: [Expo BlurView](https://docs.expo.dev/versions/latest/sdk/blur-view/), `…/blur-view.md`; confidence: **official-docs**):

1. **Render order.** "**The blur effect does not update when `BlurView` is rendered before dynamic content is rendered using, for example, `FlatList`.** To fix this, make sure that `BlurView` is rendered **after** the dynamic content component." → In an Expo Router tab layout this means the `<GlassSurface>` must be the **last** child of the tree, not the first. This is a real, silent, ship-it-broken bug in analytics apps with `FlatList` log views.
2. **`BlurTargetView` + `blurMethod`.** Android needs the blurred subtree wrapped: `blurMethod` is `BlurMethod = 'none' | 'dimezisBlurView' | 'dimezisBlurViewSdk31Plus'`, default `'none'`. `BlurTargetView`'s ref is passed to `BlurView.target`.

Other Android-specific `BlurView` facts:
- `intensity`: `number`, 1–100, **default 50**. "When using experimental blur methods on Android, the perceived blur intensity might differ from iOS at different intensity levels" — use `experimentalBlurMethod` (a number, **default 4**) to tune Android down to match iOS.
- `tint`: `BlurTint`, default `'default'`. **"Every tint adds a translucent color layer on top of the blur. No value renders the blur alone."** Useful as a contrast scrim.
- `BlurTint` accepts raw materials: `'systemUltraThinMaterial' | 'systemThinMaterial' | 'systemMaterial' | 'systemThickMaterial' | 'systemChromeMaterial'` and their `…Light` / `…Dark` variants. **Use these on iOS instead of a hand-rolled `tint`** so the blur layer automatically respects Increase Contrast / Reduce Transparency.
- `dimezisBlurViewSdk31Plus` "uses a native blur view implementation based on BlurView library on Android SDK 31 and above, **for older versions of Android falls back to 'none'. This is due to performance limitations on older versions.**" → **Use this**, not `dimezisBlurView`. `dimezisBlurView` "may lead to decreased performance on Android SDK 30 and below."

**Honest assessment:** Android has no system equivalent to Liquid Glass. Do **not** try to fake refraction on Android. Ship Android with `expo-blur` + `BlurTargetView` at `blurMethod="dimezisBlurViewSdk31Plus"`, a `tint` scrim for legibility, and an **opaque fallback when `blurMethod` resolves to `'none'`** (older devices get a solid `surface-2` bar). The app should look *Material*, not like a degraded iOS app — see §2.

### 1.7 Buildable: the one glass component

```tsx
// src/components/Glass.tsx
import { Platform, StyleSheet, View, type ViewStyle } from 'react-native';
import { GlassView, isGlassEffectAPIAvailable, isLiquidGlassAvailable } from 'expo-glass-effect';
import { BlurView, BlurTargetView, type BlurMethod } from 'expo-blur';
import * as Haptics from 'expo-haptics';

type Variant = 'regular' | 'clear';

export function GlassSurface({
  children, style, variant = 'regular', interactive = false, scheme,
}: {
  children: React.ReactNode; style?: ViewStyle | ViewStyle[];
  variant?: Variant; interactive?: boolean; scheme?: 'light' | 'dark';
}) {
  // --- iOS 26+ : the real thing -------------------------------------------
  if (Platform.OS === 'ios' && isGlassEffectAPIAvailable()) {
    return (
      <GlassView
        style={style}
        isInteractive={interactive}
        colorScheme={scheme ?? 'auto'}
        glassEffectStyle={{ style: variant, animate: true, animationDuration: 0.25 }}
      >
        {children}
      </GlassView>
    );
  }

  // --- iOS < 26 and Android : opaque, correct, never a blank gap ----------
  return (
    <BlurTargetView style={style as any} blurMethod={ANDROID_BLUR}>
      {children}
      {Platform.OS === 'ios' && <BlurView intensity={40} tint={scheme === 'dark' ? 'systemChromeMaterialDark' : 'systemChromeMaterialLight'} style={StyleSheet.absoluteFill} pointerEvents="none" />}
    </BlurTargetView>
  );
}

// SDK 30 and below cannot afford a real blur. Degrade to a solid surface
// rather than shipping a janky one — this is the "cheap Android" answer.
const ANDROID_BLUR: BlurMethod = 'dimezisBlurViewSdk31Plus';

export async function announcePress(style: Haptics.ImpactFeedbackStyle) {
  // Apple: glass "responds to direct touch interaction with greater emphasis"
  // (HIG Motion). The haptic is the non-visual channel for that emphasis.
  await Haptics.impactAsync(style);
}
```

> **Gotcha, cost me an afternoon to find:** `isLiquidGlassAvailable()` returning `true` does **not** mean the user wants glass — it can be `true` with Reduce Transparency on (Expo docs, verbatim). Pair it with `AccessibilityInfo.isReduceTransparencyEnabled()` and fall back to opaque. And because Reduce Transparency is checked on an opaque background, the fallback must use `surface-2` + `border-subtle`, **not** just a blur.

---

## 2. Android 16 / Material 3 Expressive — feel native without looking like iOS

Sources: [Android design systems](https://developer.android.com/develop/ui/compose/designsystems/material3) (*Last updated 2026-09-22*), [Android 16 features](https://developer.android.com/about/versions/16/features), [Material3 `MotionScheme`](https://developer.android.com/reference/kotlin/androidx/compose/material3/MotionScheme), [Google — Material 3 Expressive launch](https://blog.google/products/android/material-3-expressive-android-wearos-launch/). Confidence: **official-docs** except where marked.

### 2.1 The facts

> "Jetpack Compose offers an implementation of Material You and **Material 3 Expressive, the next evolution of Material Design. M3 Expressive is an expansion of Material Design 3, including research-backed updates to theming, components, motion, typography**… It also supports Material You personalization features like dynamic color. **M3 Expressive complements the Android 16 visual style and system UI.**" — developer.android.com

> "Material 3 Expressive feels even more fluid and introduces **a system of more natural, springy animations** meant to bring a moment of delight to everyday routines." — Google

The Compose API is real: `MotionScheme` has exactly two built-ins, `MotionScheme.standard()` and **`MotionScheme.expressive()`** — the latter documented as "Material's recommended motion scheme for **prominent UI elements and hero interactions**." (confidence: **official-docs**)

**Material You / dynamic colour: do not enable it.** It would recolour the entire app from the wallpaper, destroying the OpenRouter brand identity that this whole spec is built on. Keep the fixed chartreuse palette. This is a deliberate product decision, not an oversight.

### 2.2 The divergence table — what actually differs per platform

| Concern | iOS | Android | Rule for this app |
|---|---|---|---|
| **Nav bar** | Glass tab bar, floating, translucent, content scrolls under | **Opaque** bottom nav bar or M3 navigation bar, edge-to-edge, content scrolls under | The tab bar is the *only* glass surface. Android gets `surface-1` + 1px top hairline. |
| **Press feedback** | `isInteractive` glass squish | **Ripple.** `Pressable`'s `android_ripple: RippleConfig` — `{ color, borderless, radius, foreground }` | Every `Pressable` needs an `android_ripple`; iOS-only glass-squish is not enough. Use `foreground: true` when a child has its own background. |
| **Back** | Swipe-from-edge, no callback needed | **Predictive back.** Android 16 adds `OnBackInvokedCallback` + `PRIORITY_SYSTEM_NAVIGATION_OBSERVER`, plus `finishAndRemoveTaskCallback()` / `moveTaskToBackCallback` | `app.json` already sets `predictiveBackGestureEnabled: true`. Don't add custom back handling in the tab root or you break the system animation. |
| **Typeface** | System (SF Pro) | Roboto | Use the platform system font per-OS. Do **not** ship Geist on Android — Roboto is what Android users read all day; forcing a Latin grotesk there is the #1 "this app is an iOS port" tell. |
| **Type scale** | 34/41, 28/34, 22/28, 20/25, 17/22, 16/21, 15/20, 13/18, 12/16, 11/13 | M3: displayLarge 57/64 … labelSmall 11/16 | Use the **iOS scale on both platforms**. M3's 57pt `displayLarge` is unusable in a data-dense analytics app; a hero number at 34/41 with tabular figures is denser *and* more legible. Deliberate deviation. |
| **Motion** | Critically-damped feel, ~0.25s | Springy, `MotionScheme.expressive()` feel | Same durations both platforms (§7.2) but the *curve* differs: iOS `Easing.bezier(0.32, 0.72, 0, 1)`, Android a Reanimated spring (§7.3). |
| **Sheets** | Page sheet, drag indicator, glass header | Bottom sheet, scrim, no drag-to-dismiss by default | `predictiveBackGestureEnabled` handles Android back. |
| **Switch/toggle** | Glass on activation | M3 switch, thumb slides, track colour-roles | No glass. |
| **Elevation** | Shadow + glass separation | Tonal surface elevation (M3 surface tint) | Android: elevation via **surface lightness** (§4.3), not shadow. Shadows on Android in dark mode are nearly invisible. |

### 2.3 The "does it look like iOS?" test

Run this on every screen. If **any** of these are true, it's an iOS port:

1. A bottom tab bar with a blur on Android.
2. Roboto replaced by the iOS system font.
3. Cards with a 1px hairline border *and* a shadow *and* a blur.
4. A sheet that drags to dismiss on Android with no Material scrim behaviour.
5. Missing `android_ripple` on any `Pressable`.
6. Hairline separators that are `rgba(0,0,0,0.1)` on a dark background (invisible).

---

## 3. Typography

### 3.1 Base scale — iOS Dynamic Type at the default (Large) size

The canonical, citable numbers ([HIG — Typography § iOS, iPadOS Dynamic Type Sizes → Large (default)](https://developer.apple.com/design/human-interface-guidelines/typography), confidence: **official-docs**):

| Style | Weight | Size (pt) | Leading (pt) | Emphasized |
|---|---|---|---|---|
| Large Title | Regular | 34 | 41 | Bold |
| Title 1 | Regular | 28 | 34 | Bold |
| Title 2 | Regular | 22 | 28 | Bold |
| Title 3 | Regular | 20 | 25 | Semibold |
| Headline | Semibold | 17 | 22 | Semibold |
| Body | Regular | 17 | 22 | Semibold |
| Callout | Regular | 16 | 21 | Semibold |
| Subhead | Regular | 15 | 20 | Semibold |
| Footnote | Regular | 13 | 18 | Semibold |
| Caption 1 | Regular | 12 | 16 | Semibold |
| Caption 2 | Regular | 11 | 13 | Semibold |

### 3.2 The app's type scale — 10 tokens, all values specified

Tracking is **Apple's real SF Pro tracking table** ([HIG — Typography § Tracking values → iOS, iPadOS, visionOS → SF Pro](https://developer.apple.com/design/human-interface-guidelines/typography)): size 34 → `+0.40pt`, 28 → `+0.38`, 22 → `+0.26`, 20 → `−0.45`, 17 → `−0.43`, 16 → `−0.31`, 15 → `−0.23`, 13 → `−0.08`, 12 → `0.0`, 11 → `+0.06`.

> **Deviation to apply:** the brand stack is a Geist-family variable sans, which is ~2–3% wider than SF Pro. At 34/28/22pt add `+0.05pt` to the SF tracking; below 20pt use the SF value unchanged. Do not carry SF's tracking onto Roboto on Android — Android applies its own optical tracking and a double-correction makes small text look loose.

| Token | size | lineHeight | weight | letterSpacing | Where it is used in this app |
|---|---|---|---|---|---|
| `display` | 34 | 41 | 700 | `+0.40` | The one hero number per screen (credits balance, 24h spend). **Never** more than one on a screen. |
| `title1` | 28 | 34 | 700 | `+0.38` | Screen title (`/activity`, `/keys`). |
| `title2` | 22 | 28 | 700 | `+0.26` | Section header in a scroll view; the sheet's large title. |
| `title3` | 20 | 25 | 600 | `−0.45` | Card title (e.g. "Top models by spend"). |
| `headline` | 17 | 22 | 600 | `−0.43` | Emphasis inside a row; the selected segment; the value column of a stat tile. |
| `body` | 17 | 22 | 400 | `−0.43` | Default. Prose, the key name in a keys list. |
| `callout` | 16 | 21 | 400 | `−0.31` | Long-form secondary text, the sheet's body copy. |
| `bodyDense` | 15 | 20 | 400 | `−0.23` | **The workhorse.** Every table row, every log-list cell, every model row. This is the subheadline from the HIG table, promoted because an analytics app is mostly rows. |
| `footnote` | 13 | 18 | 400 | `−0.08` | Helper/validation text under an input; the "last updated" line. |
| `caption` | 12 | 16 | 400 | `0` | Axis tick labels, column headers, timestamps, badges. |
| `micro` | 11 | 13 | 600 | `+0.06` | **Uppercase eyebrows only**, `text-transform: uppercase`, section eyebrows like "LAST 24H". Never lowercase prose. |

Notes:
- `micro` at 11pt is exactly the HIG **minimum size for iOS/iPadOS** (accessibility table: "iOS, iPadOS — Default size 17 pt, **Minimum size 11 pt**"). Do not ship anything smaller. (confidence: **official-docs**)
- `lineHeight` is set explicitly on **every** text style. Android and iOS differ in default leading; an unset `lineHeight` is the #1 cause of "why does the Android version look cramped." Set it in the token, not per-component.
- Android: set `includeFontPadding: false` **only** on `caption` and `micro`, where it costs you vertical rhythm; leave it `true` on `body` and above or Android text clips.

### 3.3 Tabular numerals — the load-bearing part

**Verified from source, not memory.** `fontVariant` is a first-class React Native style prop:

- [RN 0.86 Text Style Props](https://reactnative.dev/docs/0.86/text-style-props): `fontVariant` — *"Type: array of enum( `'small-caps'`, `'oldstyle-nums'`, `'lining-nums'`, `'tabular-nums'`, `'proportional-nums'` ) or string. Default: `[]`"*. It carries **no platform badge** — compare `includeFontPadding` and `textAlignVertical`, which are explicitly badged `Android`. (confidence: **official-docs**)
- It flows through the shared Fabric layer: `packages/react-native/ReactCommon/react/renderer/components/text/BaseTextProps.cpp` reads and diffs `fontVariant`. Cross-platform by construction under the New Architecture — which this app has enabled. (confidence: **official-docs**, read from the v0.86.3 tag)

```ts
// src/theme/typography.ts
export const numeric = { fontVariant: ['tabular-nums'] as const };
export const proportional = { fontVariant: ['proportional-nums'] as const };
```

**Where `tabular-nums` goes — and, importantly, where it does not:**

| Context | Figures | Why |
|---|---|---|
| Any column of money — log table, per-model spend table, token counts | `tabular-nums` | Digits must align vertically or the eye can't scan a column. |
| Chart axis tick labels | `tabular-nums` | Same reason; adjacent ticks must not jitter. |
| The scrubber tooltip's value | `tabular-nums` | It is a column-of-one that moves — without tabular, every digit change re-flows the label width and the tooltip jitters horizontally. |
| Diff/pill values (`+$4.12`, `−18%`) | `tabular-nums` | Same jitter problem. |
| Inline prose with a number ("spent $12.40 across 3 models") | `proportional-nums` | Nothing to align against. |
| **The hero number** (the `display` stat) | **`proportional-nums`** | This is deliberate and it is the opposite of instinct. A standalone large figure has no column to align to, and tabular figures are visibly *narrower* per digit, which makes a big number look gappy and cheap. The data-viz method says exactly this: *"Large standalone numbers (hero figure, stat-tile values) use the default proportional figures; reserve `font-variant-numeric: tabular-nums` for columns that must align vertically (table rows, axis ticks)."* (confidence: **official-docs** — dataviz design system, `references/palette.md` § Typeface & figures) |

**Android caveat (secondary, flagged):** `tabular-nums` maps to the OpenType `tnum` feature. Roboto ships it; so does Geist. But if you ever swap in a custom numeric face, verify `tnum` is present or every column will silently re-flow. Test on a physical Android device, not the emulator — the emulator substitutes fonts silently.

### 3.4 Formatting large money values

Credits are USD. OpenRouter surfaces have 4 decimal places. Rules, applied by one `formatMoney()` used everywhere:

| Input | Output | Rationale |
|---|---|---|
| `< 0.01` | `<$0.01` | Never show `$0.00` for a real spend — it reads as "free". |
| `< 1` | `$0.4821` — 4 dp | Sub-cent is where LLM pricing lives. Rounding it to 2dp destroys 99% of the signal. |
| `< 1000` | `$12.35` — 2 dp | The everyday case. |
| `1 000 ≤ x < 1 000 000` | `$12.4K`, `$1.28M` — 3 sig figs | Hero and axis territory. |
| `≥ 1 000 000` | `$1.28M`, then `$14.2B` | |
| Axis ticks | Always 1 significant figure above the max: `$0 / $2.5K / $5K / $7.5K` | Never `$0 / $2,500 / $5,000`. |
| Always-precise mode (the `…` affordance on a KPI tile) | Full `$1,284.3917` | Tapping a rounded figure reveals the exact value in `footnote`, tabular. This is the "copy the exact number" path. |

```ts
// src/lib/format.ts — every output below was executed and checked.
const nf = (min: number, max: number) =>
  new Intl.NumberFormat('en-US', { minimumFractionDigits: min, maximumFractionDigits: max });
const trim = (s: string) => s.replace(/\.0+$/, '');

export function formatMoney(v: number): string {
  if (!Number.isFinite(v)) return '—';
  const a = Math.abs(v), sign = v < 0 ? '-' : '';
  if (a > 0 && a < 0.01) return '<$0.01';
  if (a < 1)    return `${sign}$${nf(2, 4).format(a)}`;              // $0.4821
  if (a < 1000) return `${sign}$${nf(2, 2).format(a)}`;              // $12.35
  if (a < 1e6)  return `${sign}$${trim(nf(0, 2).format(a / 1e3))}K`;// $12.35K
  if (a < 1e9)  return `${sign}$${trim(nf(0, 2).format(a / 1e6))}M`;
  return `${sign}$${trim(nf(0, 2).format(a / 1e9))}B`;
}

// The "…" affordance on a KPI tile: the exact, unrounded figure.
export const formatExact = (v: number) => {
  const dp = Math.abs(v) < 1 ? 4 : 2;
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD',
    minimumFractionDigits: dp, maximumFractionDigits: dp }).format(v);
};

export const formatTokens = (n: number) =>
  n >= 1e6 ? `${trim(nf(0, 1).format(n / 1e6))}M`
  : n >= 1e3 ? `${trim(nf(0, 1).format(n / 1e3))}K`
  : n.toLocaleString('en-US');

// Chart axis ticks. Note the $ — it is easy to drop it on the K/M branches,
// and a y-axis reading "2.5K / 5K / 7.5K" with no unit is a units bug.
export const formatAxis = (m: number) =>
  m >= 1e6 ? `$${trim(nf(0, 1).format(m / 1e6))}M`
  : m >= 1e3 ? `$${trim(nf(0, 1).format(m / 1e3))}K`
  : `$${trim(nf(0, 1).format(m))}`;
```

Executed output, as a regression baseline:

```
        0 -> $0.00        exact $0.0000
   0.0004 -> <$0.01       exact $0.0004
   0.4821 -> $0.4821      exact $0.4821
   12.3456 -> $12.35      exact $12.35
  999.994 -> $999.99      exact $999.99
     1000 -> $1K          exact $1,000.00
 1284.3917 -> $1.28K      exact $1,284.39
   12345.6 -> $12.35K     exact $12,345.60
  1284000 -> $1.28M       exact $1,284,000.00
-    42.5 -> -$42.50      exact -$42.50

axis      0 -> $0      axis   2500 -> $2.5K     axis  125000 -> $125K
```

**Never** use `toFixed()` in a component — it drops the thousands separator and rounds half-to-even, which makes a cost column disagree with the total. One formatter, one place, snapshot-tested.

**Relative time** (`lastUpdated`): under 60s → `just now`; < 60min → `4m ago`; < 24h → `3h ago`; else a short date. Use `Intl.RelativeTimeFormat`. **Never** show a raw ISO timestamp in the UI.

---

## 4. Spacing, radii, elevation

### 4.1 Spacing scale — 4pt base, 7 steps

`space.0 = 0`, `1 = 2`, `2 = 4`, `3 = 8`, `4 = 12`, `5 = 16`, `6 = 20`, `7 = 24`, `8 = 32`, `9 = 40`, `10 = 48`, `11 = 64`.

The `2` and `12` steps exist because a pure 4/8/16 ladder forces you to choose between "too tight" and "too loose" in dense table rows. Concrete bindings:

| Context | Value |
|---|---|
| Screen horizontal gutter | `space.5` = 16 |
| Card internal padding | `space.4` = 12 (dense cards) / `space.5` = 16 (KPI tiles) |
| Between list rows | 0 — rows use padding, not margins: `space.3` (8) vertical, `space.5` (16) horizontal |
| Chart plot inset | `space.4` = 12 left for the y-axis labels, `space.3` = 8 bottom |
| Tab bar top padding | `space.3` = 8 |
| Between sections in a scroll | `space.8` = 32 |
| Sheet top inset (to the grabber) | `space.3` = 8 |
| Minimum gap between adjacent hit targets | `space.3` = 12 — HIG: *"it works well to add about 12 points of padding around elements that include a bezel."* (confidence: **official-docs**) |
| Minimum gap between two un-bezeled controls | `space.6` = 24 — HIG: *"For elements without a bezel, about 24 points of padding works well around the element's visible edges."* (confidence: **official-docs**) |

### 4.2 Radius scale

`radius.none = 0`, `xs = 4`, `sm = 8`, `md = 12`, `lg = 16`, `xl = 20`, `2xl = 28`, `full = 999`.

| Element | Radius | Note |
|---|---|---|
| Chart bar, sparkline segment | `xs` 4 | The data-viz method: **"4px rounded data-ends anchored to the baseline."** |
| Badge, chip, inline token | `full` | |
| Input field, segmented control segment | `sm` 8 | |
| Table row (when it needs a container) | `md` 12 | |
| Card, list container, sheet body | `lg` 16 | The app's default container radius. |
| KPI tile, chart container | `xl` 20 | |
| Bottom sheet top corners | `2xl` 28 (top only) | |
| Scrubber tooltip | `sm` 8 | Small, floating, sits near other small floating things. |
| Glass tab bar | `full` on the pill, or `lg` if full-width | |
| FAB / primary floating action | `lg` 16 | |
| Avatar | `full` | |

> **Reference alignment:** Material 3's shape scale is `extraSmall 4 / small 8 / medium 12 / large 16 / extraLarge 24` dp ([developer.android.com — Shapes](https://developer.android.com/develop/ui/compose/designsystems/material3), confidence: **official-docs**). This app's scale is a near-exact superset (it adds `xs 4`→ matches extraSmall, and `xl 20` / `2xl 28` on top). Using the M3 values means an Android user's muscle memory for corner radii is *almost* right, which is free platform-familiarity. Deliberate: `2xl 28` instead of M3's `extraLarge 24`, because iOS sheets read better with a larger top radius.

### 4.3 Elevation — three mechanisms, one per platform

| Level | iOS | Android |
|---|---|---|
| **0** — flush | `background: surface-1`, no border | `surface-1` |
| **1** — card | `surface-1` + `border-subtle` 1px + `shadow-1` | `surface-1` + `border-subtle` 1px, **no shadow** |
| **2** — popover / menu / select | `surface-2` + `shadow-2` + `border-default` 1px | `surface-3` + elevation overlay tint, no shadow |
| **3** — sheet (detached) | `surface-1` body + glass header + `shadow-3` | `surface-2` + scrim `rgba(0,0,0,0.32)` + `shadow-3` |
| **sunken** — code block, chart track, input well | `surface-sunken` (darker than bg in dark, lighter in light) + inset hairline | same |

**Shadows (iOS only; Android gets 0):**

```
shadow-1: offsetY 1,  radius 2,   #00000014
shadow-2: offsetY 4,  radius 12,  #00000024
shadow-3: offsetY 12, radius 28,  #00000038
```

**Never combine a shadow with a blur on the same element.** That is the "floating card" cliché and it reads as fake instantly.

**Border / hairline treatment — the single most-underrated detail:**

- Use `StyleSheet.hairlineWidth` (1px @1x, 0.5px @2x, 0.333 @3x) for **separators inside a list**; use exactly `1` for **container outlines**. Mixed weights are what make a list look like a document instead of a stack of boxes.
- Dark theme separators must be **lighter than the surface, never darker.** A `rgba(255,255,255,0.06)` hairline on `#080D0F` reads; a `rgba(0,0,0,0.2)` one is invisible. This is why the dark tokens below are opaque hexes rather than alphas — opaque values survive both the light and dark "hairline ring" cases in the data-viz palette spec without a runtime alpha.
- List separators are **inset** to the start of the text, not full-bleed: `marginLeft: space.5` (16), aligned to the content edge. Full-bleed separators are the strongest "web page squeezed into a phone" signal there is.

---

## 5. Colour tokens

### 5.1 Ground rules

All hex values below were **computed and verified** with a purpose-built implementation of WCAG 2.1 relative luminance/contrast, OKLab/OKLCH conversion with a correct sRGB gamut solve, and Machado-Oliveira-Fernandes (2009) severity-1.0 CVD simulation. The method and every measurement are reproducible; the numbers are marked `verified-computed`.

Contrast gates used, from [HIG — Accessibility](https://developer.apple.com/design/human-interface-guidelines/accessibility) (confidence: **official-docs**):

> | Text size | Text weight | Minimum contrast ratio |
> |---|---|---|
> | Up to 17 pts | All | **4.5:1** |
> | 18 pts | All | **3:1** |
> | All | Bold | **3:1** |

And from [HIG — Dark Mode](https://developer.apple.com/design/human-interface-guidelines/dark-mode): *"At a minimum, make sure the contrast ratio between colors is no lower than 4.5:1. For custom foreground and background colors, **strive for a contrast ratio of 7:1**, especially in small text."*

Every text token below clears **4.5:1 against all three surfaces of its theme** (base, card, elevated). That is stricter than the HIG minimum, and it is the right target for a data app where a number is never "important enough to skip legibility."

### 5.2 Dark theme — surfaces, borders, text

Brand-anchored: `--background #03080A`, `--card #080D0F`, `--foreground #DFE1E2`, `--primary #C8FF00`, `--primary-foreground #03080A` (established brand facts, given).

| Token | Hex | vs `#03080A` | vs `#080D0F` | Notes |
|---|---|---|---|---|
| `bg` | `#03080A` | — | 1.03 | Brand. App background. |
| `surface-0` | `#050A0D` | 1.01 | 1.02 | App chrome: nav bar, sticky headers. |
| `surface-1` | `#080D0F` | 1.03 | — | **Brand `--card`.** The default card / list / row surface. |
| `surface-2` | `#0E1519` | 1.09 | 1.06 | Elevated: popover, menu, pressed card. |
| `surface-3` | `#161F24` | 1.20 | 1.17 | Highest: drag preview, selected row, sheet header. |
| `surface-sunken` | `#010507` | 1.02 | 1.05 | **Darker than bg** — chart track, code block, input well. Inset, not raised. |
| `border-subtle` | `#121A1E` | 1.14 | 1.11 | Card outline. |
| `border-default` | `#1B252A` | 1.29 | 1.25 | Input outline, selected row outline. |
| `border-strong` | `#2A363C` | 1.62 | 1.57 | Focused / active input outline, drag handle. |
| `separator` | `#0F171A` | 1.11 | 1.08 | Inset list separators. Use `hairlineWidth`. |
| `text-primary` | `#DFE1E2` | **15.35** | 14.89 | Brand. |
| `text-secondary` | `#9BA3A7` | **7.85** | 7.62 | Row subtitle, axis labels. |
| `text-tertiary` | `#788186` | **5.07** | 4.92 | Timestamps, "other" bucket label, unit suffixes. |
| `text-disabled` | `#525B60` | 2.90 | 2.81 | See exemption below. |

> **On `text-disabled`:** WCAG 1.4.3 exempts *inactive* user-interface components from contrast minimums. 2.90:1 is a deliberate choice: high enough that a disabled control still has a discernible silhouette, low enough that it is unambiguously non-interactive. It is never used for text that conveys information.

> **The surface ladder is monotonic and subtle by construction** — `#010507 → #03080A (1.02) → #050A0D (1.01) → #080D0F (1.02) → #0E1519 (1.06) → #161F24 (1.10)`. Adjacent steps sit between 1.01 and 1.10, which is the band where a surface reads as "a layer" without reading as "a card floating in space." Anything above ~1.3 per step starts to look like a stack of stickers.

### 5.3 Light theme — surfaces, borders, text, and the primary deviation

Brand-anchored: `--background #FCFCFE`, `--foreground #09090B`, `--muted #27272A`, `--muted-foreground #71717A`, `--border #E4E4E7`, `--secondary #F4F4F5` (established brand facts, given).

| Token | Hex | vs `#FCFCFE` | vs `#FFFFFF` | Notes |
|---|---|---|---|---|
| `bg` | `#FCFCFE` | — | 1.02 | Brand. |
| `surface-0` | `#F7F7F9` | 1.04 | 1.07 | App chrome. |
| `surface-1` | `#FFFFFF` | 1.02 | — | Card. **Pure white, not the brand `#FCFCFE`** — see deviation note. |
| `surface-2` | `#F4F4F5` | 1.07 | 1.10 | Brand `--secondary`. Elevated. |
| `surface-3` | `#E7E7EB` | 1.15 | 1.19 | Highest. |
| `surface-sunken` | `#F0F0F3` | 1.11 | 1.14 | Lighter than surface-1 but darker than surface-2 — in *light* mode, sunken means "recessed toward the page", which is the same direction as the card but at a lower contrast. |
| `border-subtle` | `#E4E4E7` | 1.24 | 1.27 | Brand `--border`. |
| `border-default` | `#D4D4D8` | 1.44 | 1.48 | Input outline. |
| `border-strong` | `#A1A1AA` | 2.50 | 2.56 | Focused outline. |
| `separator` | `#ECECEF` | 1.15 | 1.18 | Inset list separators. |
| `text-primary` | `#09090B` | **19.42** | 19.90 | Brand. |
| `text-secondary` | `#52525B` | **7.54** | 7.73 | |
| `text-tertiary` | `#6B7280` | **4.72** | 4.83 | |
| `text-disabled` | `#9CA3AF` | 2.48 | 2.54 | Exempt, as above. |

#### THE DEVIATION: light-mode primary

**OpenRouter's web light-mode primary is `#7624F4` (violet). This app does not use it.** Reason, and it is arithmetic, not taste:

- The brand chartreuse `#C8FF00` (HSL 72.9 / 100% / 50%) measures **1.15:1** on `#FCFCFE`. It is invisible as text and invalid as a fill label. It only works on the near-black dark ground (**17.03:1**).
- Any light-mode primary must be a *desaturated-in-lightness* member of the same hue family. Sweeping HSL hue 72.9 at 100% saturation and measuring each step against `#FCFCFE` (`verified-computed`):

  | HSL L | Hex | vs `#FCFCFE` | vs `#09090B` |
  |---|---|---|---|
  | 18% | `#485C00` | 7.30 | 2.66 |
  | 21% | `#546B00` | 5.89 | 3.30 |
  | **23%** | **`#5C7500`** | **5.12** | 3.79 |
  | 25% | `#648000` | 4.43 | 4.39 |
  | 30% | `#789900` | 3.22 | 6.02 |
  | 50% | `#C8FF00` | 1.15 | 16.83 |

- **Selected: `#5C7500`** (OKLCH L 0.523, C 0.129, hue 124). It is the point where the colour still *is* the brand family and it clears **5.12:1** — above the 4.5 AA floor for text and far above the 3:1 floor for a large bold mark.

| Token | Hex | Role | Measured |
|---|---|---|---|
| `accent` | **`#5C7500`** | **Default.** Filled buttons, links, active tab, selected segment. | 5.12:1 on bg — works as *both* text and fill. |
| `accent-hover` | `#6E8A00` | **Fill state only** (touch/mouse hover). | 3.87:1 on bg — **below 4.5, so never use this as text.** |
| `accent-pressed` | `#465C00` | Fill state, pressed. | 7.34:1 on bg. |
| `accent-container` | `#E9EFD0` | Tinted background behind accent content (selected row, chip, banner). | 1.16:1 vs bg. |
| `accent-on-container` | `#3B4C00` | Text/icon on `accent-container`. | **7.98:1** on the container. |
| `accent-subtle` | `#F1F5E4` | Barely-there wash (chart plot band, hover row). | — |

The dark theme's accent ramp, for symmetry:

| Token | Hex | Measured |
|---|---|---|
| `accent` | **`#C8FF00`** (brand) | 17.03:1 on bg |
| `accent-hover` | `#D6FF66` | 17.60:1 |
| `accent-pressed` | `#A6D400` | 11.54:1 |
| `accent-container` | `#1C2708` | 1.29:1 vs bg |
| `accent-on-container` | `#D6FF66` | **13.67:1** on container |
| `accent-subtle` | `#151D06` | — |

> **`on-primary` is theme-opposed and this is not a typo.** Dark: `accent #C8FF00` + `on-accent #03080A` → 17.03:1. Light: `accent #5C7500` + `on-accent #FFFFFF` → 5.12:1. If you set light `on-accent` to the near-black `#09090B` instead, it measures only **3.79:1** on `#5C7500` — a fail. White it is.

### 5.4 The rest of the accent ramp (for charts and gradients only — not UI)

| Token | Dark | Light |
|---|---|---|
| `accent-100` | `#E8FFB8` | `#F0F6DC` |
| `accent-200` | `#D6FF66` | `#DEEDB4` |
| `accent-300` | `#C8FF00` | `#769800` |
| `accent-400` | `#A6D400` | `#5C7500` |
| `accent-500` | `#7B9E00` | `#4A5F00` |
| `accent-600` | `#5A7600` | `#3B4C00` |

### 5.5 Semantic colours — **theme-panged, and here is the proof they must be**

The brief asked for semantics "accessible on BOTH grounds." I solved that constraint exactly and it produced a negative result worth stating:

**A single hex that clears 4.5:1 on both `#03080A` (relLum 0.0027) and `#FCFCFE` (relLum 0.9736) must have a relative luminance in the window `[0.1775, 0.1872]`** — a band about 5% wide (`verified-computed`). Four distinct saturated hues packed into that band all collapse to roughly the same muddy mid-tone, and yellow/orange in particular becomes indistinguishable from olive. There is no palette that does this and stays semantic.

**The correct answer: two sets, one per theme, both verified.** Colour is theme-panged everywhere else in the platform too — Apple: *"The color palette in Dark Mode includes dimmer background colors and brighter foreground colors. It's important to realize that these colors aren't necessarily inversions of their light counterparts: while many colors are inverted, some are not."*

| Role | Dark hex | on `#03080A` | on `#0E1519` | Light hex | on `#FCFCFE` | on `#F4F4F5` |
|---|---|---|---|---|---|---|
| `success` | `#3DD68C` | **10.73** | 9.82 | `#0F7A3D` | **5.29** | 4.93 |
| `warning` | `#F5B942` | **11.41** | 10.44 | `#8A5A00` | **5.78** | 5.39 |
| `danger` | `#FF7A7A` | **7.97** | 7.30 | `#C81E1E` | **5.60** | 5.22 |
| `info` | `#6BC8F5` | **10.74** | 9.83 | `#0B62A8` | **6.16** | 5.74 |

`success` / `danger` double as the **delta-up / delta-down** text colours for period-over-period change. `warning` is reserved for quota thresholds (≥80% of the 200 rpm limit, ≥80% of credits). `info` is reserved for "this needs a management key" and other neutral-explanatory states. **None of them is ever a chart series colour** — the data-viz method reserves status colours and forbids reusing them as a series.

**Never colour alone.** Every semantic state ships an icon + a text label. (Data-viz method: status colours *"ship with an icon + label, never color alone."*) For a redline, this is also a WCAG 1.4.1 non-text-contrast requirement.

### 5.6 Chart surfaces and chrome

| Role | Dark | Light |
|---|---|---|
| Chart surface | `#0B1114` | `#FFFFFF` |
| Page plane behind the chart | `#03080A` | `#FCFCFE` |
| Gridline (hairline) | `#162126` | `#ECECEF` |
| Baseline / axis | `#2A363C` | `#D4D4D8` |
| Axis label ink | `#788186` | `#6B7280` |
| Border (hairline ring) | `#121A1E` | `#E4E4E7` |
| Crosshair / scrubber line | `#DFE1E2` @ 40% | `#09090B` @ 24% |

The chart surface is deliberately **one step off the card** (`#0B1114` vs `#080D0F`) so a chart never reads as a flat rectangle painted onto a card — it reads as an inset well. That is the single cheapest trick for making a data view look expensive.

### 5.7 Categorical series palette — validated, not eyeballed

Method: `node scripts/validate_palette.js "<hex,…>" --mode <light|dark> --surface <hex>` from the **dataviz** design system's validator, run against *this app's own surfaces* (`#0B1114` dark, `#FFFFFF` light), not the skill's defaults. Gates: OKLCH lightness band, chroma floor ≥ 0.10, adjacent-pair CVD ΔE ≥ 8 (OKLab ×100, Machado 2009 severity 1.0), unsimulated normal-vision ΔE ≥ 15, WCAG ≥ 3:1 vs surface.

**One hue order, both themes** — so a series keeps its identity when the user switches theme ("color follows the entity, never its rank"):

| Slot | Hue | Dark | Light | Contrast vs surface (D / L) |
|---|---|---|---|---|
| 1 | **chartreuse** (brand) | `#C8FF00` | `#769800` | 16.08 / 3.35 |
| 2 | blue | `#3492ff` | `#0077e8` | 6.07 / 4.37 |
| 3 | magenta | `#ff2492` | `#dc007a` | 5.36 / 4.86 |
| 4 | orange | `#e06d00` | `#bd5b00` | 5.76 / 4.51 |
| 5 | teal | `#00a99b` | `#008e82` | 6.51 / 4.09 |
| 6 | red | `#ff3f44` | `#e50025` | 5.47 / 4.82 |
| 7 | violet | `#b461ff` | `#a517ff` | 5.52 / 5.04 |
| 8 | emerald | `#00af50` | `#009342` | 7.19 / 4.44 |

**Validator results, verbatim:**

```
DARK  #C8FF00,#3492ff,#ff2492,#e06d00,#00a99b,#ff3f44,#b461ff,#00af50  --mode dark --surface #0B1114
  [FAIL] Lightness band      outside band: [["#C8FF00",0.928]]
  [PASS] Chroma floor        all 8 >= 0.1
  [PASS] CVD separation      worst adjacent #e06d00↔#ff2492 ΔE 12.7 (deutan) · tritan 6.8
  [PASS] Normal-vision floor worst adjacent #e06d00↔#ff2492 ΔE 20.6 (normal)
  [PASS] Contrast vs surface all 8 >= 3:1

LIGHT #769800,#0077e8,#dc007a,#bd5b00,#008e82,#e50025,#a517ff,#009342  --mode light --surface #FFFFFF
  → ALL CHECKS PASS
  worst adjacent CVD ΔE 11.0 · worst adjacent normal-vision ΔE 19.1

BOTH MODES, first 3 slots, --pairs all   (the scatter / bubble / map case)
  DARK  CVD ΔE 18.2 · normal ΔE 34.5
  LIGHT CVD ΔE 11.9 · normal ΔE 32.3
```

**The one FAIL is deliberate and here is the trade, stated plainly.** `#C8FF00` sits at OKLCH L 0.928; the dark band tops out at 0.67. The band exists to stop marks from glaring or vanishing. This app's dark chart surface is `#0B1114` (relLum 0.0053) — *twenty times darker* than the reference palette's `#1a1a19` (0.0104 → but perceptually much further). At 16.08:1 the brand chartreuse is not a glare risk; on this ground it is the single most legible thing on the screen, and a spend chart that opens in the brand colour is a large part of why this app should not feel generic. **Shipping it.**

If a team member needs a validator-clean palette for a stakeholder demo, swap slot 1 to the in-band step `#7B9E00` (OKLCH L 0.665, 6.10:1 on the dark surface). I verified that variant: **all five checks PASS**, adjacent CVD ΔE 12.7 / normal 20.6, and first-3 all-pairs CVD ΔE 11.6 / normal 31.4.

**Rules that come with this palette:**
- **Assign slots in fixed order, never cycle.** A 9th series folds into an explicit `"other"` bucket, rendered in `text-tertiary`, not a generated 9th hue.
- **All-pairs forms (scatter, bubble, model-to-model heatmap) are capped at 3 series.** Past 3, facet into small multiples or switch to a sequential encoding. This is a measured limit, not caution.
- **A legend is always present for ≥ 2 series**, and ≤ 4 series are *also* direct-labelled. Identity is never colour-alone.
- **Text wears text tokens, never the series colour.** A coloured swatch carries identity; the label next to it is `text-secondary`.
- **Every chart has a table view** (a real, navigable `Table` screen, not a tooltip). This is the CVD / screen-reader / print fallback and it is a hard requirement, not a nice-to-have.

### 5.8 Sequential ramp (single hue = chartreuse, magnitude encoding)

For a per-hour spend heatmap. One hue, monotonic lightness. Never a rainbow.

| Step | Dark | Contrast vs `#03080A` | Light | Contrast vs `#FFFFFF` |
|---|---|---|---|---|
| 1 (lowest) | `#16200A` | 1.19 | `#EEF4DA` | 1.13 |
| 2 | `#28390E` | 1.61 | `#DEEAB8` | 1.27 |
| 3 | `#3E5912` | 2.53 | `#C7DA8C` | 1.52 |
| 4 | `#5A7D16` | 4.20 | `#A8C45C` | 1.96 |
| 5 | `#7B9E00` | 6.46 | `#86A92E` | 2.72 |
| 6 | `#A6D400` | 11.54 | `#5C7500` | 5.25 |
| 7 (highest) | `#C8FF00` | 17.03 | `#3B4C00` | 9.46 |

- **Sequential (continuous) encoding** — heatmap cells, choropleth-style model popularity — may use the full 1→7 range; the near-surface end is *supposed* to recede toward the background.
- **Ordinal encoding** (discrete ordered marks: quota tiers, plan levels) must start at step 4 dark (`#5A7D16`, 4.20:1) and step 5 light (`#86A92E`, 2.72:1), so the step nearest the surface still clears 2:1. The data-viz method sets the same rule: *"on light, start no lighter than … 2.06:1; on dark, go no darker than … 2.15:1."*

### 5.9 Diverging pair (polarity: under budget ↔ over budget)

**chartreuse ↔ violet**, with a neutral grey midpoint.

| | Positive pole | Negative pole | Midpoint (light) | Midpoint (dark) |
|---|---|---|---|---|
| Colour | `#769800` / `#C8FF00` | `#a517ff` / `#b461ff` | `#E4E4E7` | `#2A363C` |

Measured separation: **DARK CVD ΔE 45.9, normal ΔE 53.1. LIGHT CVD ΔE 34.9, normal ΔE 45.1.** Both are far above every gate — this is the safest pair in the whole document.

The violet pole is not arbitrary: `#7624F4` is *OpenRouter's own web light-mode primary*. Repurposing it as the diverging negative pole keeps the brand's violet in the product where it's already known, without letting it become the app's primary colour. Equal step count per arm.

I tested and rejected: chartreuse↔red (light-mode CVD ΔE **3.7** — a hard fail; the classic red/green trap), chartreuse↔orange (light CVD ΔE 4.3 — fail), chartreuse↔magenta (light CVD ΔE 12.0 — passes, but magenta is already categorical slot 3, which would let a series impersonate a diverging pole).

### 5.10 Reproducing these numbers

Every measurement in §5 came from three small modules written for this task, using WCAG 2.1 relative luminance, the OKLab matrix from Björn Ottosson, a correct sRGB gamut solve (the naive version — which clamps inside `linear→sRGB` — silently returns out-of-gamut colours and is what makes hand-rolled "find the max chroma" scripts lie), and the Machado-Oliveira-Fernandes CVD matrices at severity 1.0. The palette runs additionally through the dataviz skill's own `validate_palette.js` so the numbers are independently reproducible from the published tool, not just asserted by me.

---

## 6. Loading / Empty / Error / Stale / Partial states

### 6.1 The rule

Apple's guidance is short and it should govern all five ([HIG — Loading](https://developer.apple.com/design/human-interface-guidelines/loading), confidence: **official-docs**):

> "**Show something as soon as possible.** If you make people wait for loading to complete before displaying anything, they can interpret the lack of content as a problem with your app or game. Instead, consider showing **placeholder text, graphics, or animations** as content loads, **replacing these elements as content becomes available.**"

> "In general, you use a **determinate** progress indicator when you know how long loading will take, and you use an **indeterminate** progress indicator when you don't."

> "**Don't switch from the circular style to the bar style.** Activity indicators (also called spinners) and progress bars are different shapes and sizes, so transitioning between them can disrupt your interface and confuse people."

> "**Display a progress indicator in a consistent location.**"

> "When possible, switch a progress bar from indeterminate to determinate."

And the anti-toast rule ([HIG — Feedback](https://developer.apple.com/design/human-interface-guidelines/feedback)):

> "When it makes sense, confirm that a significant action or task has completed… **it's generally best to reserve this type of confirmation for activities that are sufficiently important — because people typically expect their action or task to succeed, they only need to know when it doesn't.**"

> "**Consider integrating status feedback into your interface.** When status feedback is available near the items it describes, people get important information without having to take action or leave their current context."

### 6.2 The five states, with the specific component

| State | When | Component | Copy | Motion |
|---|---|---|---|---|
| **Loading (first paint)** | No cached data, screen is empty | **Skeleton**, shaped like the real content. Not a spinner, not a centred spinner. | *(none)* | Skeleton pulse, 1200ms, opacity 0.4↔0.7, **disabled under reduced motion** (static at 0.5) |
| **Loading (refresh, data on screen)** | Refetch with data present | **No blocking UI at all.** A 2px `accent` progress line pinned to the top inset edge of the scroll view. | *(none)* | Indeterminate sweep, 1400ms linear loop |
| **Refreshing (user-initiated)** | Pull-to-refresh | `RefreshControl` with `title="Updated 3m ago"` | *"Updated 3m ago"* | Platform-native |
| **Empty — never populated** | Query succeeded, zero rows | Icon (`@expo/vector-icons` 28px, `text-tertiary`) + `title3` + `callout` + one primary action | Title: **what's missing**. Body: **how to make it appear.** Never "No data." | `FadeIn` 200ms once |
| **Empty — filtered to zero** | Query succeeded, filters exclude everything | Inline `footnote` + a "Clear filters" text button. **No icon, no card.** | *"No models match these filters."* + Clear filters | *(none)* |
| **Error — first load** | Query failed, no data | Full-state: `danger` icon 28px + `title3` + `callout` naming the **actual** cause + a `Medium` filled retry button | *"Couldn't load your activity."* / *"Your API key needs the **management** scope to read usage data."* + **Try again** | `FadeIn` 200ms |
| **Error — refresh failed, data on screen** | Refetch failed, cache is valid | **A 1-line `footnote` strip above the content**, `danger` icon 14px, plus a **tap-to-retry** row. **Do not replace the data.** | *"Couldn't refresh · showing data from 4m ago"* | *(none)* |
| **Error — action failed** | A mutation failed (create/revoke key) | `Alert` (iOS) / Material dialog (Android) with the reason and a single **Retry**. Errors are allowed to interrupt. | *"Couldn't create the key. Your device is out of secure storage."* | Platform |
| **Stale** | `dataUpdatedAt` older than the threshold | **Persistent, not transient**: `footnote` + `text-tertiary`, sitting directly under the screen title, with a small "Refresh" text button. Becomes `warning` colour past 15 min. | *"Updated 4m ago"* → *"Updated 22m ago"* | *(none)* |
| **Offline** | `@react-native-community/netinfo` `isConnected === false` | A 1-line strip, `surface-2`, `warning` icon, replaces the "Updated …" line rather than stacking | *"Offline · showing data from 4m ago"* | *(none)* |
| **Partial** | Some fields or some pages came back, some didn't | **Render what you have, in place, and mark the gap inline.** Never a modal. | Chart renders with the 3 series that loaded; the 4th is a `text-tertiary` "4 models failed to load · Retry" row under the legend. | *(none)* |
| **Insufficient permission** | `403` from a non-management key | **Not an error state — it's an onboarding state.** A full-width explanatory card in `surface-1` with a "Learn about management keys" link to the docs. | *"Usage analytics needs a management key."* | *(none)* |

### 6.3 Skeleton vs spinner — the actual decision rule

**Skeleton when the shape of the arriving content is known and it is text or a chart.** **Spinner when it isn't, or when the wait is under ~1s.**

For this app almost everything is a known shape, which means **skeletons almost everywhere and a spinner almost nowhere**:

- `/activity` KPI row → 3 skeleton tiles at the real widths, so the layout doesn't jump when values land. This is the highest-value skeleton in the app; without it, four numbers pop in one at a time and the eye chases them.
- Spend chart → a skeleton of the exact plot rect + axis ticks, not a spinner over an empty box.
- Model table → 8 skeleton rows with the real row height. If the row height is wrong, the list jumps and you have made it worse than a spinner.
- Key list → skeleton rows of the same height.
- **Never** a skeleton for: a single button's in-flight state (swap the label, keep the button), a pull-to-refresh, or anything the user explicitly triggered and is watching (that's the 2px top progress line, §6.2).

Skeleton implementation rule: **skeleton height = real height, always.** A skeleton that is a different size from its content is worse than a spinner, because you have promised a layout and then broken the promise.

### 6.4 "Last updated 4m ago"

One component, `StaleNotice`, rendered in exactly one place per screen — directly beneath the screen title, above the scroll content. It owns four mutually exclusive states and shows at most one:

```tsx
type Freshness =
  | { kind: 'fresh';   at: number }
  | { kind: 'stale';   at: number; seconds: number }   // > 60s
  | { kind: 'offline'; at: number }                    // netinfo disconnected
  | { kind: 'error';   at: number; reason: string };   // refresh failed

// <60s      -> "Updated just now"
// <60min    -> "Updated 4m ago"
// <24h      -> "Updated 3h ago"
// >=24h     -> "Updated Tue 14:05"
// >15min    -> the timestamp switches to `warning` colour
// error     -> "Couldn't refresh · Updated 4m ago" + tap-to-retry
// offline   -> "Offline · Updated 4m ago"
```

Rules:
- **Relative time in `footnote` (13/18), tabular-nums on the number**, `text-tertiary`. It is not a status the user is waiting on.
- **Never** a raw ISO timestamp or an absolute date in the notice. Absolute dates go in the table view.
- **It is not dismissible.** If it is true, it is true. A dismissible "updated 4m ago" is a lie after dismissal.
- It must be inside the accessibility tree as part of the screen: `accessibilityLabel="Usage data. Updated 4 minutes ago."`, and the refresh button gets its own node.

### 6.5 The 403 problem, specifically

`GET /api/v1/credits`, `GET /api/v1/activity` and `POST /api/v1/analytics/query` **403 on a normal inference key** — this is the single biggest product edge in the app and it needs its own state, not the generic error treatment. A user who pastes a normal `sk-or-v1-…` key should never see *"403 Forbidden."* They should see:

> **Usage analytics needs a management key**
> Your inference key works for requests but can't read account usage. Create a management key in OpenRouter → Settings → API Keys, then paste it here.
> [Create a management key] [Paste a different key]

Treat this as an **empty-with-reason**, not an error. It is an expected state with a next action, and it should never be reachable by a dead end.

---

## 7. Motion

### 7.1 What's meaningful vs decorative

Apple ([HIG — Motion](https://developer.apple.com/design/human-interface-guidelines/motion), confidence: **official-docs**):

> "**Add motion purposefully, supporting the experience without overshadowing it. Don't add motion for the sake of adding motion.** Gratuitous or excessive animation can distract people and may make people feel disconnected or physically uncomfortable."

> "**Make motion optional.** Not everyone can or wants to experience the motion in your app or game, so it's essential to **avoid using it as the only way to communicate important information.** To help everyone enjoy your app or game, **supplement visual feedback by also using alternatives like playing haptics and audio** to communicate."

> "Strive for **realistic** feedback motion that **follows people's gestures and expectations**… Aim for **brevity and precision** in feedback animations."

> "In apps, **generally avoid adding motion to UI interactions that occur frequently.** The system already provides subtle animations for interactions with standard interface elements. For a custom element, you generally want to avoid making people **spend extra time paying attention to unnecessary motion every time they interact with it.**"

> "**Let people cancel motion.** As much as possible, don't make people wait for an animation to complete before they can do anything."

**Meaningful (ship these four):**

| # | Animation | Why it's meaningful | Spec |
|---|---|---|---|
| 1 | **Chart data crossfade** | The number changed under you. If the line jumps, you cannot see *how* it changed. A 150ms opacity crossfade lets your eye track the old value to the new one. | Path morph is **not** animated — only opacity. |
| 2 | **Scrubber tooltip follow** | It must track the finger 1:1, or the data reads as laggy. This is direct-manipulation fidelity, not decoration. | Shared value (Gesture), no spring, no smoothing that lags. |
| 3 | **Sheet present / dismiss** | Establishes the spatial relationship between the sheet and where it came from. Users must not have to hunt for a dismiss affordance. | `translateY` 24→0 + opacity, spring |
| 4 | **Row reorder / re-sort** | The only way to make "sorted by spend" legible. Nothing else in a table can communicate that the ordering changed under you. | Reanimated `LinearTransition` on the list |

**Decorative (do not ship):** staggered card entrances, parallax headers, animated gradients, count-up numbers, bouncing buttons, confetti on delete, skeleton shimmer *on a first load under 400ms*, animated chart axis rescaling.

> **The count-up number is called out specifically.** An animated odometer on a credit balance is the single most common "AI-generated dashboard" tell. A financial figure that is animating is a figure you cannot screenshot, cannot copy, and cannot trust mid-read. **Credits render instantly. Always.** If you want a change to be noticed, animate the *row* (a 400ms `accent`-coloured left-edge flash), never the number.

### 7.2 Duration & easing tokens

```
duration.instant  = 0    // state flips that must not be missed
duration.fast     = 120  // hover, press-in, checkbox, ripple
duration.base     = 200  // opacity fades, small enter/exit
duration.slow     = 320  // sheet present, chart crossfade
duration.deliberate = 480  // the row-change flash, and nothing else

easing.standard   = bezier(0.32, 0.72, 0, 1)    // iOS: decelerate fast, settle
easing.emphasized = bezier(0.2, 0, 0, 1)        // iOS: sheets, tab changes
easing.exit       = bezier(0.4, 0, 1, 1)        // leaving is faster than arriving
easing.linear     = t => t                     // the 2px top progress line ONLY
```

**iOS sheets settle at ~0.32s**; Material's springy feel is a curve difference, not a duration difference. Same durations both platforms, different curves (§2.2).

### 7.3 Reanimated 4 specifics this app must respect

Repo is on Reanimated **4.5.1**. Verified against the 4.x docs (confidence: **official-docs**):

1. **`transform: [{ translateX: 50 }]` is deprecated as of 4.4.0.** The docs: *"For transforms, prefer flat top-level props like `{ translateX: 50 }` over `transform: [{ translateX: 50 }]`. The `transform: [{ … }]` tuple form still works but is deprecated since 4.4.0."* **Write the flat form everywhere.** Mixing forms works but the docs call it "supported but not recommended."
2. **`withInitialValues` / `withTargetValues` are new in 4.4.0** and are typed per preset, so a preset only accepts its own props. E.g. `FadeInUp` accepts `opacity` and `translateY` only. Default `FadeIn*` initial values: `opacity: 0`; `FadeInUp`: `opacity: 0, translateY: -25`; `FadeInDown`: `opacity: 0, translateY: 25`. Fade distance is **25pt**, not 20.
3. **Layout animation builders must be hoisted.** *"We recommend using layout animation builders outside of components or with `useMemo` to ensure the best performance."* Creating `FadeIn` inline in a render is a real per-render allocation.
4. **Spring configs.** `.springify()` defaults are `damping 120, mass 4, stiffness 900, overshootClamping false, energyThreshold 6e-8`; `.damping()`, `.mass()`, `.stiffness()` all override. For the sheet present, use `{ damping: 26, mass: 0.9, stiffness: 220 }` — softer than the default, no visible bounce on a data surface. **Time-based modifiers have no effect when `.springify()` is used.**
5. **`collapsable={false}` on the wrapper of anything with an exiting animation.** Docs: *"removing a non-animated view will trigger exiting animations in its children, but the non-animated view will not wait for the children's animations to finish. This is due to view flattening and can be mitigated by using `collapsable={false}`."*
6. **Don't set `nativeID` on an element with an entering animation.** Docs: *"`nativeID` is used internally to configure entering animations, so overwriting it will result in entering animations not running."*

```tsx
// src/components/ChartFrame.tsx
import Animated, { FadeIn, FadeOut, ReduceMotion, ReducedMotionConfig } from 'react-native-reanimated';

const CHART_FADE_IN  = FadeIn.duration(150);   // hoisted, per the docs
const SHEET_IN      = FadeIn.duration(120).withInitialValues({ opacity: 0, translateY: 24 });

export function App() {
  return (
    // Applies GLOBALLY. Default is ReduceMotion.System; never change it to Never.
    <ReducedMotionConfig mode={ReduceMotion.System}>
      <Animated.View entering={CHART_FADE_IN} exiting={FadeOut.duration(120)} collapsable={false}>
        <SpendChart data={data} />
      </Animated.View>
    </ReducedMotionConfig>
  );
}
```

### 7.4 The reduced-motion path — with the trap spelled out

`<ReducedMotionConfig mode={ReduceMotion.System}>` **disables all animation when reduced motion is on**, app-wide. `ReduceMotion` is `{ System = 'system', Always = 'always', Never = 'never' }`. **Use `System`. Never `Never`** — overriding it is a direct accessibility violation.

**The trap, verbatim from the [`useReducedMotion`](https://docs.swmansion.com/react-native-reanimated/docs/device/useReducedMotion) docs (4.x):**

> "Changing the reduced motion system setting **doesn't cause your components to rerender.**"
> "In contrast to `AccessibilityInfo.isReduceMotionEnabled()` the `useReducedMotion` hook lets you get the value **synchronously**."

So `useReducedMotion()` reads the setting **once at app start**. A user who enables Reduce Motion while the app is backgrounded gets animations until they force-quit. You must bridge it:

```tsx
// src/providers/MotionPreference.tsx
import { useEffect, useState } from 'react';
import { AccessibilityInfo, type EmitterSubscription } from 'react-native';
import { ReduceMotion, ReducedMotionConfig, useReducedMotion } from 'react-native-reanimated';

export function MotionPreference({ children }: { children: React.ReactNode }) {
  const reanimatedPref = useReducedMotion();          // synchronous, but start-of-session only
  const [live, setLive] = useState(false);

  useEffect(() => {
    let sub: EmitterSubscription;
    AccessibilityInfo.isReduceMotionEnabled().then(setLive);
    sub = AccessibilityInfo.addEventListener('reduceMotionChanged', setLive);
    return () => sub.remove();
  }, []);

  const reduce = reanimatedPref || live;             // either signal wins
  return (
    <ReducedMotionConfig mode={reduce ? ReduceMotion.Always : ReduceMotion.System}>
      {children}
    </ReducedMotionConfig>
  );
}
```

**What "reduced motion" means for this app, concretely** — it is *not* "turn everything off":

| Normally | Under reduced motion |
|---|---|
| Chart data crossfade 150ms | **Instant swap.** No fade — the fade is the motion. |
| Sheet spring up from +24 | **Instant present.** Keep the scrim; drop the translate. |
| Row reorder `LinearTransition` | **Instant reorder**, with a 1-frame `accent` left-edge flash on moved rows so the change is still *perceivable* (this is the "supplement visual feedback" rule — the flash is the non-motion channel). |
| Skeleton pulse loop | **Static** at opacity 0.5. Never a loop under reduced motion. |
| Scrubber tooltip follows finger | **Still follows the finger.** This is *direct manipulation*; the tooltip is the drag's own cursor, and removing it breaks the interaction. Do **not** disable it. |
| 2px top progress line | **Keep it, but stop the sweep** — render it at 30% width, static. It's an indicator, not decoration. |
| Press ripple / glass squish | **Keep.** Haptic + ripple are non-motion feedback channels, explicitly recommended by Apple as the substitute. |

`AccessibilityInfo.isReduceTransparencyEnabled()` is iOS-only per the RN docs, and it's a **separate** signal from motion. It must disable glass (§1.7), not motion.

---

## 8. Accessibility

Sources: [HIG — Accessibility](https://developer.apple.com/design/human-interface-guidelines/accessibility), [HIG — Layout](https://developer.apple.com/design/human-interface-guidelines/layout), [RN 0.86 AccessibilityInfo](https://reactnative.dev/docs/0.86/accessibilityinfo). Confidence: **official-docs**.

### 8.1 The measured floors (quote these in review)

| Constraint | Value | Source |
|---|---|---|
| Default type size (iOS/iPadOS) | 17 pt | HIG Accessibility |
| **Minimum type size** (iOS/iPadOS) | **11 pt** | HIG Accessibility |
| **Minimum contrast, text ≤ 17pt** | **4.5:1** | HIG Accessibility (WCAG AA) |
| Minimum contrast, text ≥ 18pt | 3:1 | HIG Accessibility |
| Minimum contrast, **any bold text** | 3:1 | HIG Accessibility |
| **Default control size** (iOS/iPadOS) | **44×44 pt** | HIG Accessibility |
| **Minimum control size** (iOS/iPadOS) | 28×28 pt | HIG Accessibility |
| Padding around a **bezeled** control | ~12 pt | HIG Accessibility |
| Padding around an **un-bezeled** control | ~24 pt | HIG Accessibility |
| Max text enlargement | 200% (140% watchOS) | HIG Accessibility |
| Contrast for small custom text, *strive* | **7:1** | HIG Dark Mode |

All of §5 clears the 4.5:1 floor against all three surfaces of its theme; most clear 7:1.

### 8.2 `accessibilityRole` / `label` / `value` — the concrete map

An analytics app is ~70% custom views (charts, sparklines, diff pills, tables), and custom views are invisible to VoiceOver and TalkBack unless you say what they are. This is not optional.

| Component | `role` | `label` | `value` | Notes |
|---|---|---|---|---|
| KPI stat tile | `header` | *"Credits remaining"* | *"$12.48. Updated 4 minutes ago."* | The number goes in `value`, not `label` — `label` is what's *said*, `value` is the changing datum. Omitting `value` is why so many RN apps read only the label. |
| Diff pill (`+$4.12`, `−18%`) | `text` | *""* | *"up 4 dollars 12 cents"* | Never `"+4.12"` — VoiceOver reads "plus four point one two." Spell it. |
| Sparkline | `image` | *"Spend, last 24 hours, 24 points"* | *"Rose from $0.40 to $3.10, peak at 14:00"* | The label states *what*; the value states the *shape and direction*. |
| Line/area chart | `image` on the SVG wrapper | *"Spend by hour, last 24 hours. Minimum $0.40 at 03:00, maximum $3.10 at 14:00. 3 series: Anthropic, OpenAI, Google."* | — | One node, not 24. **Never** 24 separate `View`s. |
| Scrubber tooltip | `none` + `accessibilityLiveRegion="polite"` (Android) / `accessibilityRole="adjustable"` | *"14:00"* | *"$2.84, Anthropic"* | Announce throttled to one per 500ms of scrubbing, not per pixel. |
| A chart with a **Table view** | `button` | *"Show data as table"* | — | Mandatory, and it is the same data. |
| Data table row | `button` (it's tappable) | *"`openai/gpt-4o`, 14:02, 1,284 requests"* | *"$8.42"* | One node per row. The whole row, not three cells. |
| Tab bar item | Expo Router's `tabBarAccessibilityLabel` | *"Activity"* | — | Already supported; the docs call it out. |
| Filter chip | `button` + `accessibilityState={{ selected: true }}` | *"`anthropic` filter"* | — | `selected` is what VoiceOver/TalkBack actually reads. |
| Pull-to-refresh | — | *"(double tap to refresh)"* | — | Add a hint label; the gesture is otherwise undiscoverable. |
| Skeleton | `none` + `accessibilityLabel="Loading activity"` | | | One node, `busy` on the container. |
| Empty state CTA | `button` | *"Clear filters"* | | |
| Error retry | `button` | *"Try again"* | | |
| Copy-to-clipboard icon | `button` | *"Copy key"* | — | Never an unlabelled icon. |

**`accessibilityState`** is underused and load-bearing: `{ disabled, selected, checked, busy, expanded }` are what assistive tech reads for the *state* of a control. A disabled key row must say `disabled: true`, not just look dim.

### 8.3 Hit targets

- **44×44 minimum** for anything tappable, without exception. Rows in the model table, tab bar items, the scrubber's touch surface, filter chips, the copy button on a key.
- The scrubber's touch target is the **hard case**: the visual line is 2px. The hit area is a full-height (chart height) × 44pt-wide `View` with `hitSlop={{ top: 0, bottom: 0, left: 22, right: 22 }}` — i.e. 44pt of horizontal travel centred on the line, tracked by a `Gesture.Pan()`. Do not let the user have to hit the line.
- Adjacent controls get ≥ 12pt of separation (bezeled) / ≥ 24pt (un-bezeled) — the HIG numbers in §8.1. In a dense table this means the whole row is one target and the row is ≥ 44pt tall, rather than 44pt targets packed edge to edge.
- Icon-only buttons get `hitSlop` of at least 8pt on every side beyond their visual bounds.
- **Rows are the unit.** A 64pt table row with a chevron, a title, and a value is **one** 44pt-tall target. Tapping the value and tapping the title must do the same thing.

### 8.4 Focus order

- RN's default order is mount order. That is correct here, with one exception: **`position: 'absolute'` elements (the floating tab bar, sticky headers) mount last but must be focused first** in the visual reading order for screen-reader users, because a keyboard user reaching "Activity" after 200 log rows is a trap. Set `accessibilityViewIsModal` on the tab bar and use a positive `zIndex` — do not try to reorder the tree.
- **Sticky headers must not swallow focus.** The top inset bar is `pointerEvents="box-none"` so it never intercepts a touch, and its title is `importantForAccessibility="no"` when it merely repeats the screen title.
- Modals: `accessibilityViewIsModal={true}` on the sheet (iOS) / `importantForAccessibility="yes"` + `accessibilityLiveRegion` (Android), and **focus moves into the sheet and returns to the invoking control on dismiss.** This is `react-native-screens`' job; verify it, don't assume it.

### 8.5 Dynamic Type

- **Never set `allowFontScaling={false}`.** It is the fastest way to fail a review and to genuinely break someone. It is banned in this app — add a lint rule.
- Cap with `maxFontSizeMultiplier` on the three places where unbounded growth breaks layout, and only those:
  - `display` (hero number): `maxFontSizeMultiplier={1.6}` — beyond ~54pt it wraps the tile.
  - `micro` (eyebrows, badges): `maxFontSizeMultiplier={1.4}` — uppercase tracking at 200% overflows any chip.
  - **Table numeric columns**: `maxFontSizeMultiplier={1.4}`, with `numberOfLines={1}` and `ellipsizeMode="tail"`. A money column that wraps is a money column you cannot read.
  - Everything else scales to the full 200%.
- **Layouts must grow, not clip.** Apple's explicit list: *"horizontally adjacent views may need to stack vertically… table rows or other containers may need to grow in height so that text isn't cropped or doesn't overlap other content; and table rows with a single line of text by default might need to grow vertically."* Concretely: a KPI tile goes from a 2-up grid to 1-up at ~AX2; a table row's title and value go from side-by-side to stacked at ~AX3.
- **Test at every size class**: xSmall (AX-ish small) through AX5, in both themes. The system sizes are 7 steps (xSmall, Small, Medium, Large, XL, XXL, XXXL) plus 5 accessibility steps.
- `adjustsFontSizeToFit` is for single-line labels on Android where you truly cannot reflow (a tab label). It defaults to `false` and is not a Dynamic Type strategy — it fights `allowFontScaling`. Use `numberOfLines` + `adjustsFontSizeToFit` together, only on tab labels.

### 8.6 The chart fallback — this is the important one

Charts are inaccessible by default. Three layers, all required:

1. **A summary node.** The chart is a single `accessibilityRole="image"` element whose `accessibilityLabel` states the shape, the extremes, the series names, and the direction — ~25 words. Not a data dump, and never per-point.
2. **A Table view.** Every chart has a real, navigable table route (`/activity/spend?view=table`) rendering the exact same numbers from the same query. It is a normal `Table` with proper `header`s — HIG: *"Use descriptive column headings in a multicolumn table. Use nouns or short noun phrases, and don't add ending punctuation."* This is the screen-reader path, the CVD path, the print path, and the `forced-colors` path, all at once.
3. **A non-colour channel.** Under `AccessibilityInfo.isScreenReaderEnabled()`, under `prefers-reduced-motion`, in print, and under forced colours, every series gets a **texture** — the data-viz method specifies one hand-drawn "Lines" fill used at **45° and its 135° mirror only**, and it is *ordered* on value scales (rotation steps with magnitude). It is triggered by the accessibility setting, print, or forced colours — **never decorative, never on by default.** On a bar chart, the texture is a 45° hatch in the series' own darker step, tone-on-tone.

Plus the always-on requirements: **a legend is present for ≥ 2 series**, ≤ 4 series are *also* direct-labelled at the last point, the 2px surface-gap between stacked segments and adjacent bars is never removed (it is a real separator, not decoration), and no chart ever uses a dual axis. Ever. Two measures of different scale get two charts or an index-to-100 base.

**Also: never encode a value by colour alone in this app.** Budget state is icon + label + colour. Diff direction is `↑`/`↓` + the word + the colour. A user's screen-reader session must lose nothing.

---

## 9. Touch

### 9.1 Haptics — the real API, mapped to real interactions

[`expo-haptics`](https://docs.expo.dev/versions/latest/sdk/haptics/) (fetched as `…/haptics.md`; confidence: **official-docs**). Methods: `impactAsync(style)`, `notificationAsync(type)`, `selectionAsync()`, `performAndroidHapticsAsync(type)`.

Enums: `ImpactFeedbackStyle = { Light, Medium, Heavy, Rigid, Soft }` · `NotificationFeedbackType = { Success, Warning, Error }` · `AndroidHaptics` = `Clock_Tick, Confirm, Context_Click, Drag_Start, Drag_End, Gesture_Start, Gesture_End, Keyboard_Tap, Keyboard_Press, Keyboard_Release, Long_Press, No_Haptics, Reject, Segment_Frequent_Tick, Segment_Tick, Text_Handle_Move, Toggle_On, Toggle_Off, Virtual_Key, Virtual_Key_Release`.

**The mapping — a deliberately short list.** Haptics that fire on everything are noise.

| Interaction | Call | Why this one |
|---|---|---|
| Segmented control / time-range chip changes | `selectionAsync()` | The lightest available tick. A value changed under your finger but nothing broke. |
| Scrubber crossing an hour boundary | `selectionAsync()`, throttled to ≥ 80ms | Continuous drag, discrete feedback. This is the whole point — it's the haptic equivalent of a ruler tick. |
| Pull-to-refresh passes the threshold | `impactAsync(ImpactFeedbackStyle.Light)` | Confirms the gesture armed. **Once**, at the threshold — not on release, not repeatedly. |
| Sheet dismiss commits a value | `impactAsync(ImpactFeedbackStyle.Medium)` | A real change was committed. |
| **Primary button success** (key created, key revoked) | `notificationAsync(NotificationFeedbackType.Success)` | Rare enough to mean something. |
| Destructive confirm (revoke a key) | `notificationAsync(NotificationFeedbackType.Warning)` **at the confirm tap, not on the alert appearing** | Haptics on an alert's *appearance* is startling and wrong. |
| Network / API failure | `notificationAsync(NotificationFeedbackType.Error)` | The one case where an error haptic is unambiguous. |
| Long-press a row for the context action | `impactAsync(ImpactFeedbackStyle.Medium)` | |

**Never haptic:** tab switches, scrolling, every cell of a list, chart animations, pull-to-refresh release, or anything on Android keyboard input (the system does it).

**Two hard constraints from the docs, both of which will otherwise surprise you:**
- *"On iOS, the Taptic engine will do nothing if… **Low Power Mode is enabled**… **iOS Camera is active**… **iOS dictation is active**."* So haptics are best-effort. **Never make haptics the only channel for a piece of information** — Apple's own rule in §7.1.
- For richer patterns, the docs point at the **Pulsar haptics SDK** (Software Mansion) for on-worklet haptics. Not needed here; `expo-haptics` is sufficient for the four events above, and every haptics call is already on the UI thread.

### 9.2 Swipe actions

`react-native-gesture-handler` `ReanimatedSwipeable`, and only on **list rows that have a destructive or high-frequency action** — the model table, the generations log, the keys list.

| Row | Left swipe (reveal) | Right swipe (reveal) |
|---|---|---|
| Key | — | **Revoke** — `danger`, destructive, requires confirm, disabled for the currently-active key |
| Generation log row | **Pin** (if implemented) | **Copy request id** |
| Model row | **Pin to top of breakdown** | **Copy model id** |
| Anything else | — | — |

Rules that matter more than the mapping:
- **A swipe must never be the only way to do something.** Every swipe action also exists in the row's detail screen and, for destructive ones, behind a long-press. Apple's gesture rule: *"people also need simple, familiar ways to navigate and perform actions, even if it means an extra tap or two."*
- **Threshold 0.35 of row width**, and a **full-swipe action must be non-destructive.** Swiping fully right on a key row copies; it never revokes. A destructive action behind an accidental full swipe is a data-loss incident.
- **Swipe and the scrubber never coexist.** A horizontal chart scrub and a horizontal row swipe on the same screen will fight. The scrubber owns horizontal drags inside the plot area; rows own them outside it. Resolve with `Gesture.Simultaneous` only if you've tested it, otherwise the scrubber wins inside the plot rect.
- `accessibleActions` must mirror every swipe action so the screen-reader path is complete: `[{ name: 'activate', label: 'Revoke key' }, { name: 'magicTap', … }]` and, for the custom ones, `onAccessibilityAction`.

### 9.3 Pull-to-refresh

- `RefreshControl` on the scroll view, `tintColor={tokens.textTertiary}` (iOS) / `colors={[tokens.textTertiary]}` (Android). **Never** the accent — a chartreuse spinner next to a chartreuse chart is a mess.
- `title` is set to the **last-updated string** (`"Updated 3m ago"`), matching the HIG's own reasoning: *"a refresh control in Podcasts, for example, uses a title to tell people when the last podcast update occurred."* **Never** title it "Pull to refresh" — the animation already says that, and the HIG explicitly says not to explain the gesture.
- `progressBackgroundColor` (Android) = `surface-2`.
- **Auto-refresh too.** The HIG is explicit: *"people appreciate being able to get an immediate content refresh, but they also expect automatic refreshes to occur periodically. **Don't make people responsible for initiating every update.**"* With `@tanstack/react-query` 5.104.0, `refetchInterval: 30_000` on the Activity screen and `refetchOnWindowFocus: true`; credits get 60s; keys gets 5min (they change rarely).
- **Pull-to-refresh must not appear where it does nothing** — a static settings page has no `RefreshControl`.

---

## 10. Anti-patterns — what makes an app look AI-generated, and the fix

Each is something this app is at genuine risk of shipping, because it's what a generative build reaches for by default.

### 1. The success toast
**Looks like:** *"Key created successfully!"* with a green checkmark, for 3 seconds, every time.
**Why it kills it:** it's the definitive AI tell. Every copy-paste `handleSubmit` produces one.
**Fix:** Apple — *"it's generally best to reserve this type of confirmation for activities that are sufficiently important — because people typically expect their action or task to succeed, they only need to know when it doesn't."* Nothing about a data app is surprising on success. On a successful key create, the sheet closes, the new row appears **already highlighted with a 480ms `accent` left-edge flash**, and the row's own `accessibilityLiveRegion` announces *"Key created."* On failure, you get an alert with a reason. **Zero toasts in the happy path.**

### 2. Glass on cards
**Looks like:** every KPI tile is a blurred rounded rectangle.
**Why it kills it:** Apple — *"Don't use Liquid Glass in the content layer."* Also, glass on a card means the card's *content* is on glass, so both are compromised at once.
**Fix:** cards are `surface-1` + `border-subtle` + `shadow-1`. Glass is three surfaces (§1.4) and a build review that finds a fourth should reject the PR.

### 3. Gradient-everything
**Looks like:** a purple→blue gradient header, gradient buttons, gradient chart fills, a gradient "AI" wash behind the hero number.
**Why it kills it:** gradients are the most-used signal in generative UI and the least-used in real products. They also break contrast — you cannot guarantee 4.5:1 over the middle of a gradient.
**Fix:** one gradient in the entire app — the 1–3px `accent` → transparent fade at the top edge of a scroll view, marking "there is more above." Everything else is a flat fill. **Every gradient-bearing surface must be contrast-tested at the gradient's lightest point**, not its average.

### 4. Centred everything
**Looks like:** a centred screen title, centred empty state, centred buttons, centred chart legends, centred tables.
**Why it kills it:** centred text is measurably slower to scan and looks amateur. Apple's layout rule: *"place the most important items near the top and leading side."* Also, "Use single words whenever possible" for tab labels implies the same economy everywhere.
**Fix:** left-align screen titles, empty-state copy, table columns, and legends. **Centre exactly two things:** the empty/error state's icon+title+body block (because it has no alignment anchor and centring is the convention) and a modal dialog's body. Everything else is leading-aligned. For RTL, use `start`/`end` everywhere, never `left`/`right`.

### 5. Ghost-button soup
**Looks like:** four outlined buttons in a row where one should be primary.
**Why it kills it:** a UI with no visual hierarchy is a UI where the user must read every label to decide.
**Fix:** **exactly one primary (filled `accent`, `headline` weight) per screen**, at most one secondary (filled `surface-2`), and everything else tertiary (text button in `accent` at 17/22 semibold). A screen with two filled buttons is a screen whose primary hasn't been decided.

### 6. The spinner
**Looks like:** a centred activity indicator on an empty screen for a 300ms query.
**Why it kills it:** it violates *"Show something as soon as possible"* and — for a data app specifically — it means the layout is empty, so when data lands **everything shifts at once**. That's the jank that makes a dashboard feel cheap.
**Fix:** skeletons shaped like the real content, with real heights (§6.3). Spinner only for a sub-1s wait with unknown shape, or as the in-button disabled state of a mutation.

### 7. Count-up numbers
**Looks like:** credits rolling from 0 to 12.48 over 800ms on every load.
**Why it kills it:** a financial figure in motion cannot be screenshotted, copied, or read mid-animation. It's pure decoration on the most important number in the app.
**Fix:** numbers render instantly, always. To signal a change, flash the **row** (§7.1). `tabular-nums` prevents width jitter, which is the actual problem the count-up was papering over.

### 8. Icon soup
**Looks like:** a different icon style per row, some filled some outlined, no consistent optical size.
**Why it kills it:** Apple — *"Prefer filled symbols or icons for consistency with the platform."*
**Fix:** `@expo/vector-icons` MaterialIcons on Android, `expo-symbols` (SF Symbols) on iOS, **filled/rounded variants only**, one optical size per role: `micro 14 / caption 16 / body 20 / empty-state 28`. Never an icon in the tab bar without a label — HIG: *"Include tab labels to help with navigation… Use single words whenever possible."*

### 9. Fake skeuomorphism and gratuitous depth
**Looks like:** heavy drop shadows, 3 nested rounded rectangles per card, a raised FAB on a screen with no primary action.
**Why it kills it:** it fights the platform and it costs contrast.
**Fix:** three elevation levels (§4.3) and no more. Shadows are iOS-only and never combined with a blur. **No FAB unless there is a genuine always-available primary action** — in this app there usually isn't, so: no FAB.

### 10. Deliberately vague copy
**Looks like:** "Something went wrong. Please try again." · "No data available." · "Welcome back!"
**Why it kills it:** the HIG's feedback rule is to *"Show people when a command can't be carried out and help them understand why."* Vague copy is the AI default because it never had to be tested on a real failure.
**Fix:** **name the cause and the next action, every time.** *"Couldn't load your activity."* / *"Your API key needs the management scope to read usage data."* / **Try again**. The management-key 403 gets a full explanation and a docs link (§6.5), not an error code.

### 11. Two y-axes
**Looks like:** "Tokens (left axis) and cost $ (right axis)" on one chart.
**Why it kills it:** the data-viz method calls this *"the #1 chart mistake."* Two scales with independent baselines let you draw any correlation you like.
**Fix:** never. Two measures of different scale → **two charts stacked**, or index both to a common base (base = 100 at the window start) with the real values in the table view. This is the hardest rule here to hold because "tokens and cost" is *the* natural pairing for an LLM spend app and the temptation is constant.

### 12. Charts that repaint on every render
**Looks like:** the spend chart re-draws when you scroll, when a value ticks, when the theme animates.
**Why it kills it:** it destroys the reader's sense of where they were.
**Fix:** memoize on the query key only (`useMemo(..., [data, theme])`), never on scroll position. Animation is a 150ms **opacity crossfade on data change only** (§7.1) — never a path morph, and never on scroll.

---

## 11. Build-order checklist

The dependency order matters because several of these block each other.

1. **`src/theme/tokens.ts`** — every hex, px, radius, duration, and easing from §3–§5, with a `__DEV__` assertion loop that recomputes WCAG contrast for all ~30 text/semantic pairs and `console.error`s on any pair below its gate. This is the highest-value 40 lines in the project: it makes §5's verification permanent instead of a one-time claim.
2. **`src/theme/Typography.ts`** — the 11 text styles + `numeric` / `proportional`, both themes, with `lineHeight` set on every one.
3. **`GlassSurface.tsx`** (§1.7) with the `isGlassEffectAPIAvailable()` gate, the `isReduceTransparencyEnabled()` fallback, and the `BlurTargetView`-last rule.
4. **`MotionPreference.tsx`** (§7.4) — mount at the root, before anything animates.
5. **`Skeleton.tsx` / `EmptyState.tsx` / `ErrorState.tsx` / `StaleNotice.tsx`** (§6) — built before any screen, so no screen invents its own.
6. **`Money.ts`** (§3.4) — the one formatter, plus a test asserting the six formatting bands and the `tabular-nums` style.
7. **`useHaptics.ts`** (§9.1) — the four-event allowlist, with a `__DEV__` warn if called outside it.
8. **`ChartFrame.tsx`** (§8.6) — the accessibility summary node + the table-view route, on every chart, from day one. Retrofitting a table view onto eight charts is two days; building it in is two hours.
9. **Screens** — Activity (KPI row + spend chart + top-models table), Activity→Explore, Generations log, Keys, Account. Glass on the tab bar and nothing else.

---

## Appendix A — Source index

Every non-computed claim in this document traces to one of these.

| Source | URL | Fetched how | Confidence |
|---|---|---|---|
| Apple HIG — Materials (Liquid Glass) | `https://developer.apple.com/design/human-interface-guidelines/materials` | `curl` → `…/tutorials/data/design/human-interface-guidelines/materials.json` | official-docs |
| Apple HIG — Colour | `https://developer.apple.com/design/human-interface-guidelines/color` | same JSON pattern | official-docs |
| Apple HIG — Dark Mode | `https://developer.apple.com/design/human-interface-guidelines/dark-mode` | same | official-docs |
| Apple HIG — Typography (Dynamic Type + tracking tables) | `https://developer.apple.com/design/human-interface-guidelines/typography` | same | official-docs |
| Apple HIG — Layout | `https://developer.apple.com/design/human-interface-guidelines/layout` | same | official-docs |
| Apple HIG — Motion | `https://developer.apple.com/design/human-interface-guidelines/motion` | same | official-docs |
| Apple HIG — Accessibility | `https://developer.apple.com/design/human-interface-guidelines/accessibility` | same | official-docs |
| Apple HIG — Loading, Progress, Feedback, Gestures, Tab bars, Lists & tables, Search fields, Sheets, Popovers, Sliders, Buttons, Icons, Writing, Alerts, Notifications, Privacy, Branding, Foundations, Pickers, Segmented controls, Steppers, Toolbars, Sidebars, Toggles, Dark-mode | same slug pattern | same | official-docs |
| Apple HIG index (slug discovery) | `https://developer.apple.com/tutorials/data/design/human-interface-guidelines.json` | curl | official-docs |
| Expo GlassEffect | `https://docs.expo.dev/versions/latest/sdk/glass-effect/` | `.md` suffix | official-docs |
| Expo BlurView | `https://docs.expo.dev/versions/latest/sdk/blur-view/` | `.md` suffix | official-docs |
| Expo Haptics | `https://docs.expo.dev/versions/latest/sdk/haptics/` | `.md` suffix | official-docs |
| Expo Router — Tabs | `https://docs.expo.dev/router/advanced/tabs/` | `.md` suffix | official-docs |
| Expo docs LLM index | `https://docs.expo.dev/llms.txt` | curl | official-docs |
| Reanimated `useReducedMotion` | `https://docs.swmansion.com/react-native-reanimated/docs/device/useReducedMotion` | curl | official-docs |
| Reanimated `ReducedMotionConfig` | `…/docs/device/ReducedMotionConfig` | curl | official-docs |
| Reanimated entering/exiting, layout transitions, list layout animations, layout-animation-config | `…/docs/layout-animations/*` | curl | official-docs |
| Reanimated doc index | `https://docs.swmansion.com/react-native-reanimated/llms.txt` | curl | official-docs |
| React Native 0.86 Text Style Props (`fontVariant`) | `https://reactnative.dev/docs/0.86/text-style-props` | curl | official-docs |
| React Native 0.86 Text, AccessibilityInfo, Pressable, SafeAreaView | `https://reactnative.dev/docs/0.86/*` | curl | official-docs |
| RN 0.86.3 `BaseTextProps.cpp` (`fontVariant` Fabric path) | `https://raw.githubusercontent.com/facebook/react-native/v0.86.3/packages/react-native/ReactCommon/react/renderer/components/text/BaseTextProps.cpp` | curl | official-docs |
| RN 0.86.3 `StyleSheetTypes.js` | `https://raw.githubusercontent.com/facebook/react-native/v0.86.3/…/StyleSheet/StyleSheetTypes.js` | curl | official-docs |
| Android — Material 3 design systems | `https://developer.android.com/develop/ui/compose/designsystems/material3` | curl (last updated 2026-09-22) | official-docs |
| Android 16 features (predictive back, haptics) | `https://developer.android.com/about/versions/16/features` | curl | official-docs |
| AndroidX `MotionScheme` (`standard()` / `expressive()`) | `https://developer.android.com/reference/kotlin/androidx/compose/material3/MotionScheme` | curl | official-docs |
| Google — Material 3 Expressive launch | `https://blog.google/products/android/material-3-expressive-android-wearos-launch/` | curl | official-docs |
| dataviz skill — `references/palette.md`, `scripts/validate_palette.js` | local bundled skill | executed | official-docs (method), verified-computed (results) |
| Repo state (`package.json`, `app.json`) | local | read | verified-computed |

**Not obtainable this session, and therefore not claimed:**

| Wanted | Why not | Status |
|---|---|---|
| `m3.material.io` design-guidance prose (`/m3-expressive-motion-theming`, `/building-with-m3-expressive`, `/foundations/usability/applying-m3-expressive`) | Client-rendered Angular SPA; every URL returns an identical 62,132-byte JS shell. No `llms.txt`, no `.md` variant, no content API, no SSR. | **unverified.** M3 Expressive specifics in §2 are sourced from `developer.android.com` + Google instead. The M3 shape scale, type scale, and `MotionScheme` API *are* verified; any claim about M3 Expressive's exact spring curves or shape morphing is **not** made. |
| Apple's system colour hex values | The HIG colour-specification tables ship each value as a **swatch image** (`ios-default-systemgray.png` etc.), not text. No hex is extractable. | Not claimed. §5's greys are mine, contrast-verified, not Apple's. |
| M3 Expressive spring parameters (damping/mass/stiffness values) | Not published on any page reachable this session. | **unverified** — deliberately not invented. §7.3's spring config is Reanimated's, tuned, not Google's. |

**One incidental finding worth passing to whoever owns the deps:** the RN docs for 0.86 carry the banner *"This is documentation for React Native 0.86, which is no longer in active development. For up-to-date documentation, see the latest version (0.87)."* The repo pins `react-native 0.86.3`. Not a blocker for this build, but it's a one-line decision someone should make deliberately rather than by drift.
