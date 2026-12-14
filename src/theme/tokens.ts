/**
 * Design tokens.
 *
 * Colour is derived from OpenRouter's live web design tokens (fetched from the
 * production CSS bundle on 2026-09-28) rather than invented:
 *
 *   dark   --background: hsl(197.1 53.8% 2.5%)  -> #03080A
 *           --card:       hsl(197 30% 4.5%)     -> #080D0F
 *           --foreground: hsl(206 6% 88%)       -> #DFE1E2
 *           --primary:    hsl(72.9 100% 50%)    -> #C8FF00   (chartreuse)
 *
 *   light  --background: hsl(240 50% 99.2%)    -> #FCFCFE
 *           --foreground: hsl(240 10% 3.9%)    -> #09090B
 *           --border:     hsl(240 5.9% 90%)     -> #E4E4E7
 *
 * One deliberate deviation: OpenRouter's web light theme uses violet #7624F4 as
 * its primary. We keep a single brand hue across both themes instead, using a
 * darkened chartreuse on light. Chartreuse is unreadable on white (17:1 in dark,
 * ~1.1:1 on light), and violet is the exact hue that makes a dashboard read as
 * generic AI-generated. `#5C7500` holds the same hue family at 5.12:1 on white.
 *
 * Every colour below was contrast-checked against its own ground. The
 * categorical series palette is the eight-slot order RESEARCH-SPEC §6.4
 * declares — chartreuse, blue, magenta, orange, teal, red, violet, emerald —
 * with one value per theme, because "colour follows the entity, never its
 * rank" only holds if a slot means the same thing in both themes.
 */

import { Platform, StyleSheet } from 'react-native';

export type ThemeName = 'light' | 'dark';

export interface ThemeColors {
  /** Page ground. */
  background: string;
  /** Cards, list rows, grouped content. */
  surface: string;
  /** Sheets, menus, anything that sits above `surface`. */
  surfaceElevated: string;
  /** Wells, code blocks, track backgrounds. */
  surfaceSunken: string;
  /** Pressed/selected state for surfaces. */
  surfacePressed: string;
  /**
   * Pressed/selected state for a control sitting on `surfaceSunken`.
   * `surfacePressed` is only ~1.04:1 (light) / ~1.19:1 (dark) against the
   * sunken ground — effectively invisible, so a pressed row inside a well
   * read as unpressed. This token steps one step further from the sunken
   * ground in each theme (#D9D9DE at 1.28:1 on #F4F4F5 light; #161F23 at
   * 1.22:1 on #010506 dark) so the fill lands. It is a press feedback
   * ground, not a resting text ground: primary/secondary ink on it stay
   * above 4.5:1 in both themes (pinned in `tokens.test.ts`).
   */
  surfacePressedSunken: string;
  /**
   * Pressed/selected state for a control sitting on `surfaceElevated`.
   * `surfacePressed` is only ~1.19:1 (dark) against the elevated ground,
   * and reusing `borderStrong` as the fill conflates an outline token
   * with a fill. This steps one step further from the elevated ground in
   * each theme (#222F33 at 1.28:1 on the dark elevated fill; #D9D9DE at
   * 1.41:1 on light white) so the press lands, with primary/secondary/
   * tertiary ink still above AA on it. It is a press feedback ground,
   * not a resting text ground — and never a *disabled* fill: `textDisabled`
   * on the dark value is only ~2.65:1, below the 3:1 floor, so disabled
   * stays on `surfacePressed` (3.32:1 dark / 3.28:1 light).
   */
  surfacePressedElevated: string;

  /** Hairlines and card outlines. */
  border: string;
  /** Stronger outline for focused or selected elements. */
  borderStrong: string;
  /**
   * Outline for a surface sitting above `surface` (sheets, elevated cards).
   * Dark shadows cannot separate near-black surfaces, so an elevated surface
   * is told apart by its lifted fill plus this stronger border — it carries
   * the `borderStrong` value in both themes.
   */
  borderElevated: string;
  /** Full-bleed dividers between rows. */
  separator: string;

  text: string;
  textSecondary: string;
  textTertiary: string;
  textDisabled: string;

  /** Brand accent. */
  accent: string;
  /** Pressed accent. */
  accentPressed: string;
  /** Text/icon colour placed on top of `accent`. */
  onAccent: string;
  /** Very low-alpha accent wash for selected rows and chips. */
  accentSubtle: string;
  /**
   * Slightly stronger accent wash. **Intentional trap, kept with no
   * production reader:** `accent` text on `accentMuted` measures 4.24:1 in
   * light — under the 4.5:1 floor for text — so this token exists in the
   * palette only as the named value `tokens.test.ts` pins *below* that
   * floor, recording the measured failure so a future palette tweak argues
   * with a number instead of silently reusing it as a text ground or a
   * selected/pressed wash. Selection and pressed washes use
   * `selectedSubtle` (pinned at >= 4.5:1 under `accent`), never this. Its
   * value is duplicated by `tabIndicatorActive`, which carries the same fill
   * under the tab bar's own name.
   */
  accentMuted: string;
  /**
   * Fill for a selected control (a selected segmented option, a selected row).
   * One step stronger than `accentSubtle` so selection reads at a glance, yet
   * still pale/deep enough that `accent` text on it clears 4.5:1 — which is
   * what caps its strength in light, where `accentMuted` already fails that.
   */
  selectedSubtle: string;
  /**
   * Native tab-bar indicator fill behind the selected tab. Brighter — further
   * from the bar ground — than `accentSubtle` in both themes, so the selected
   * tab reads as a pill rather than a smudge on black.
   */
  tabIndicatorActive: string;
  /** Inactive tab icon tint. The `textSecondary` value, named for the tab bar. */
  tabIconInactive: string;

  success: string;
  /** Pale/deep wash behind `success` text — its chip and notice fill. */
  successSubtle: string;
  warning: string;
  /** Pale/deep wash behind `warning` text — its chip and notice fill. */
  warningSubtle: string;
  danger: string;
  /** Pale/deep wash behind `danger` text — its chip and notice fill. */
  dangerSubtle: string;
  /**
   * Pressed/hover fill for solid danger (`filledDanger`) buttons, one step
   * deeper than `danger` so a press differs from the resting fill; `surface`
   * ink on it stays pinned >= 4.5:1 in both themes (`tokens.test.ts`).
   */
  dangerPressed: string;
  info: string;
  /** Pale/deep wash behind `info` text — its chip and notice fill. */
  infoSubtle: string;

  /** Translucent fills for overlays (scrims, pressed tints). */
  scrim: string;
  /** Skeleton placeholder fill. */
  skeleton: string;
  /** Track behind a progress meter. */
  track: string;
}

/**
 * The chart palette (RESEARCH-SPEC §6.4), kept apart from `ThemeColors`.
 *
 * These are not "another name for the UI colours" and using `textTertiary` as a
 * proxy for them is the bug this group exists to prevent: a gridline, an axis
 * label, a baseline and a crosshair have four different jobs and four
 * different contrast requirements, and the moment they share a token the
 * baseline becomes as quiet as the gridline and the zero line stops being a
 * zero line.
 */
export interface ChartColors {
  /** The page plane behind the chart. */
  plane: string;
  /** Horizontal gridlines. */
  gridline: string;
  /**
   * The zero line / the plot's bottom edge. One step stronger than a gridline —
   * and, unlike a gridline, held to the 3:1 non-text floor against every ground
   * a chart can sit on (`plane`, `colors.surface`), because it
   * is the rule every other value is judged against. Still below `axisLabel`
   * ink, so the hierarchy gridline < baseline < axis < data survives. The
   * donut's unfilled track reuses this ink for the same reason.
   */
  baseline: string;
  /** Axis tick label ink. */
  axisLabel: string;
  /** Crosshair rule ink. */
  crosshair: string;
  /** Crosshair alpha — §6.4 pins it at 40 % dark / 24 % light. */
  crosshairOpacity: number;
}

/**
 * One elevation level as a spreadable react-native style. Light carries the
 * separation (real shadow + Android `elevation`); dark is a deliberate no-op
 * (every field zero) because a black shadow on a near-black ground is
 * invisible — there, separation comes from the lifted `surfaceElevated` fill
 * and the `borderElevated` outline instead.
 */
export interface ElevationStyle {
  shadowColor: string;
  shadowOffset: { width: number; height: number };
  shadowOpacity: number;
  shadowRadius: number;
  elevation: number;
}

export interface ThemeElevation {
  /** A card resting on the page ground. */
  card: ElevationStyle;
  /** A raised surface — a menu, a popover, a pressed card. */
  raised: ElevationStyle;
  /** Alias of `raised`, for callers that think in "elevated" surfaces. */
  elevated: ElevationStyle;
  /** A bottom sheet, the highest surface in the app. */
  sheet: ElevationStyle;
}

export interface Theme {
  name: ThemeName;
  colors: ThemeColors;
  /** Motion durations, easings and press feedback. One system, not per-screen. */
  motion: typeof Motion;
  /** Press scale, shared with `motion.press`. */
  press: typeof Press;
  /** Per-theme shadow/elevation levels. Spread onto the surface they lift. */
  elevation: ThemeElevation;
  /** Chart-only palette. §6.4 — gridlines, baseline, axis ink, crosshair. */
  chart: ChartColors;
  /**
   * Categorical series, ordered. Index 0 is slot 1 (the brand hue).
   *
   * **Eight slots, assigned in fixed order and never cycled** (§6.4): colour
   * follows the entity, not its rank, so a series keeps its identity across a
   * theme switch and a re-sort. A caller that runs out of slots folds the tail
   * into an explicit "Other" row in `textTertiary` rather than wrapping round.
   */
  series: readonly string[];
  spacing: typeof Spacing;
  radius: typeof Radius;
  type: typeof TypeScale;
  hairline: number;
}

export const Spacing = {
  /** 2 */
  xxs: 2,
  /** 4 */
  xs: 4,
  /** 8 */
  sm: 8,
  /** 12 */
  md: 12,
  /** 16 — the default screen gutter */
  lg: 16,
  /** 20 */
  xl: 20,
  /** 24 */
  xxl: 24,
  /** 32 */
  xxxl: 32,
  /** 48 */
  huge: 48,
} as const;

export const Radius = {
  xs: 6,
  sm: 10,
  md: 14,
  lg: 18,
  xl: 24,
  pill: 999,
} as const;

/**
 * Press feedback, shared by every pressable control. One scale, not a
 * per-component opinion: 0.97 is noticeable without the layout feeling
 * rubbery on a low-end screen. Callers gate the scale on `useReduceMotion`.
 */
export const Press = {
  scale: 0.97,
} as const;

/**
 * Motion. Durations are milliseconds for `withTiming`/`Animated.timing`; the
 * easings are cubic-bezier control points (pass through your animation
 * library's bezier helper — tokens stay free of any animation runtime, so a
 * pure token test never has to load Reanimated to read a duration).
 */
export const Motion = {
  duration: {
    fast: 120,
    base: 200,
  },
  easing: {
    easeOut: [0.16, 1, 0.3, 1],
    easeInOut: [0.42, 0, 0.58, 1],
  },
  press: Press,
} as const;

/**
 * The one monospace family. iOS has no `monospace` alias, so it names Menlo;
 * Android and web answer the generic `monospace`. Carried on the `mono` style
 * itself (applied by `ui/Text`) instead of as an inline override at each call
 * site that happened to remember it.
 */
const monoFontFamily: string =
  Platform.select({ ios: 'Menlo', default: 'monospace' }) ?? 'monospace';

/**
 * Primary prose metrics, shared by `body` and its alias `callout` below.
 * `callout` used to be a near-duplicate step (16/22 regular vs 15/20 medium —
 * 1pt and a weight notch apart), so "secondary text" had two renderings
 * chosen by habit rather than hierarchy. It is now the same style under a
 * second name: the variant says *which job* the text is doing (callout =
 * secondary prose, set in the secondary tone by the caller), the metrics are
 * one step, and the tone carries the hierarchy.
 */
const bodyTypeStyle = {
  fontSize: 16,
  lineHeight: 22,
  fontWeight: '400' as const,
  letterSpacing: -0.1,
  tabular: false,
} as const;

/**
 * Type scale. Sizes are in points; line heights are multiples that keep
 * multi-line rows optically balanced. `tabular` marks the styles that carry
 * figures and must not jitter as digits change.
 *
 * `tabular` is **not** "a style big enough to hold a digit". §6.5 splits it by
 * job: figures that must align in a *column* are tabular, and the hero number,
 * stat-tile values and the donut centre are deliberately **proportional** —
 * tabular digits are visibly narrower per digit, which makes a large figure
 * look gappy and cheap. So `display` (the one hero number per screen) and
 * `title2` (the stat-tile value and the donut centre) are proportional, and a
 * caller that genuinely needs tabular in one of them opts in per-instance with
 * `<Text tabular />`.
 */
export const TypeScale = {
  display: {
    fontSize: 40,
    lineHeight: 44,
    fontWeight: '700' as const,
    letterSpacing: -0.8,
    // Proportional on purpose — see the note above and §6.5.
    tabular: false,
  },
  title1: {
    fontSize: 30,
    lineHeight: 36,
    fontWeight: '700' as const,
    letterSpacing: -0.5,
    tabular: false,
  },
  title2: {
    fontSize: 24,
    lineHeight: 30,
    fontWeight: '700' as const,
    letterSpacing: -0.4,
    // Proportional on purpose: this is the stat-tile value and the donut
    // centre, both of which §6.5 names as proportional-nums.
    tabular: false,
  },
  /**
   * The step between `headline` (18) and `title2` (24): state titles and
   * screen-level sub-headings. Named by the spec long before it existed —
   * error states rendered it as `headline` for want of the token.
   */
  title3: {
    fontSize: 20,
    lineHeight: 25,
    fontWeight: '600' as const,
    letterSpacing: -0.3,
    tabular: false,
  },
  headline: {
    fontSize: 18,
    lineHeight: 24,
    fontWeight: '600' as const,
    letterSpacing: -0.2,
    tabular: false,
  },
  body: bodyTypeStyle,
  bodyStrong: {
    fontSize: 16,
    lineHeight: 22,
    fontWeight: '600' as const,
    letterSpacing: -0.1,
    tabular: false,
  },
  /** Alias of `body` — see `bodyTypeStyle` above. Same metrics, secondary job. */
  callout: bodyTypeStyle,
  caption: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: '500' as const,
    letterSpacing: 0,
    tabular: false,
  },
  captionStrong: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: '600' as const,
    letterSpacing: 0,
    tabular: false,
  },
  /**
   * Freshness and footnote lines ("updated 4m ago", source notes). Same
   * 13/18 slot as `caption`, one weight quieter — the job is metadata, and
   * `caption`'s medium weight made every footnote compete with its figure.
   */
  footnote: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: '400' as const,
    letterSpacing: 0,
    tabular: false,
  },
  micro: {
    fontSize: 11,
    lineHeight: 14,
    fontWeight: '600' as const,
    letterSpacing: 0.3,
    tabular: false,
  },
  /** Section headers, all-caps. */
  overline: {
    fontSize: 11,
    lineHeight: 14,
    fontWeight: '700' as const,
    letterSpacing: 0.7,
    tabular: false,
  },
  mono: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: '400' as const,
    letterSpacing: 0,
    tabular: true,
    // The family is the point of this style: without it `mono` rendered in
    // the proportional system font and IDs did not align digit-for-digit.
    // `ui/Text` applies it; raw inputs that borrow mono metrics must take it
    // too (`theme.type.mono.fontFamily`).
    fontFamily: monoFontFamily,
  },
} as const;

export type TypeStyle = keyof typeof TypeScale;

const darkColors: ThemeColors = {
  background: '#03080A',
  surface: '#080D0F',
  // Lifted from #0F1618: shadow cannot separate near-black surfaces, so the
  // elevated step is told apart by fill (now 1.14:1 over `background`, was
  // 1.10) plus the `borderElevated` outline. Still one step below
  // `surfacePressed`, and `textTertiary` on it stays at 4.95:1.
  surfaceElevated: '#111A1C',
  surfaceSunken: '#010506',
  surfacePressed: '#141C1F',
  // One step beyond `surfacePressed` away from `surfaceSunken` (1.22:1 on
  // it, vs `surfacePressed`'s 1.19:1): a pressed row inside a sunken well
  // must still read as pressed.
  surfacePressedSunken: '#161F23',
  // One step beyond `surfacePressed` away from `surfaceElevated`
  // (1.28:1 on it): a pressed elevated control (a secondary/ghost button
  // on a sheet ground) must still read as pressed. Never a disabled fill
  // — `textDisabled` on it is only ~2.65:1 (see the token doc).
  surfacePressedElevated: '#222F33',

  border: '#171C1E',
  borderStrong: '#2A3336',
  borderElevated: '#2A3336',
  // Strengthened from #12181A (1.09:1 on `surface` — invisible in a card) to
  // the border value, i.e. ~border level on the surface a divider draws on.
  separator: '#171C1E',

  text: '#DFE1E2',
  textSecondary: '#8A9799',
  // #7E8A89 clears 4.5:1 on every surface it can land on (4.84 on
  // `surfacePressed`, 4.95 on `surfaceElevated`, 5.74 on `surfaceSunken`).
  // The previous #74807F measured 4.23 on `surfacePressed` — below AA.
  textTertiary: '#7E8A89',
  // #636F70 clears 3:1 on `surfacePressed` (3.32, the lightest — hence
  // hardest — ground it lands on; was 2.19 at #4A5354) while staying well
  // below `textTertiary`. The quietness now comes from primitives not
  // dimming a disabled row a second time with opacity, not from the token.
  textDisabled: '#636F70',

  accent: '#C8FF00',
  accentPressed: '#A6D100',
  onAccent: '#03080A',
  accentSubtle: '#161F08',
  accentMuted: '#232F0D',
  selectedSubtle: '#1C2A0B',
  tabIndicatorActive: '#232F0D',
  tabIconInactive: '#8A9799',

  success: '#3DD68C',
  successSubtle: '#0E2B1E',
  warning: '#F0B429',
  warningSubtle: '#2B2108',
  danger: '#FF6B6B',
  dangerSubtle: '#33131A',
  dangerPressed: '#E05252',
  info: '#56B4E9',
  infoSubtle: '#0C2436',

  scrim: 'rgba(1, 5, 6, 0.72)',
  // One step lighter than the old `surfacePressed` value (1.25:1 on
  // `surface`, was 1.13) so the pulse trough reads on the card it sits on.
  skeleton: '#1B2529',
  track: '#1B2326',
};

const lightColors: ThemeColors = {
  background: '#FCFCFE',
  surface: '#FFFFFF',
  surfaceElevated: '#FFFFFF',
  surfaceSunken: '#F4F4F5',
  surfacePressed: '#EFEFF2',
  // One step beyond `surfacePressed` away from `surfaceSunken` (1.28:1 on
  // it, vs `surfacePressed`'s 1.04:1): a pressed row inside a sunken well
  // must still read as pressed.
  surfacePressedSunken: '#D9D9DE',
  // One step beyond `surfacePressed` away from white `surfaceElevated`
  // (1.41:1 on it). Same value as light `surfacePressedSunken` — both
  // step one beyond `surfacePressed` from a near-white ground.
  surfacePressedElevated: '#D9D9DE',

  border: '#E4E4E7',
  borderStrong: '#C9C9CE',
  // Same value as `borderStrong`: in light an elevated surface is separated
  // by shadow (see `lightElevation`) *and* this outline, whereas on `surface`
  // alone the two whites would be indistinguishable at 1.02:1.
  borderElevated: '#C9C9CE',
  // Strengthened from #ECECEF (1.18:1 on `surface`) toward border level
  // (1.23:1, against border's 1.27) — visible inside a white card without
  // reaching the card outline's own strength.
  separator: '#E7E7EA',

  text: '#09090B',
  textSecondary: '#52525B',
  // #686871 clears 4.5:1 on every surface it can land on (5.02 on
  // `surfaceSunken`, 4.81 on `surfacePressed`). The previous #71717A measured
  // 4.21 on `surfacePressed` — below AA. The hierarchy gap to
  // `textSecondary` (7.03) is preserved.
  textTertiary: '#686871',
  // #83838B clears 3:1 on `surfacePressed` (3.28, the darkest — hence
  // hardest — ground it lands on; was 2.23 at #A1A1AA) while staying below
  // `textTertiary` (4.81 there). See the dark note: no second opacity dim.
  textDisabled: '#83838B',

  // #5C7500 is the design-system source value, 5.12:1 on the light ground and
  // the darkest of the near-equivalent candidates against the near-black text,
  // so it has the best contrast on BOTH ends of the ramp. onAccent stays
  // white: pairing it with #09090B measures only 3.79:1 and fails.
  accent: '#5C7500',
  accentPressed: '#465C00',
  onAccent: '#FFFFFF',
  accentSubtle: '#F1F5E4',
  accentMuted: '#E4EBC2',
  // One step stronger than `accentSubtle`, capped where `accent` on it still
  // clears 4.5:1 (4.62 here; `accentMuted` measures 4.24 and fails as a text
  // ground, so selection cannot simply reuse it in light).
  selectedSubtle: '#EEF3DB',
  // The `accentMuted` value: a full step further from the bar ground than
  // `accentSubtle` (1.21:1 over `background`, was 1.08), so the selected-tab
  // pill is visible on white as well as on black.
  tabIndicatorActive: '#E4EBC2',
  tabIconInactive: '#52525B',

  success: '#0E7A4E',
  successSubtle: '#E7F4EE',
  warning: '#8A5B00',
  warningSubtle: '#FBF0D9',
  danger: '#C42B2B',
  dangerSubtle: '#FDECEC',
  dangerPressed: '#A61E1E',
  info: '#0B6E99',
  infoSubtle: '#E8F2F8',

  scrim: 'rgba(9, 9, 11, 0.32)',
  // Darkened from the old `surfacePressed` value (1.15:1 on `surface`) so the
  // skeleton pulse trough clears 1.2:1 on the white card it sits on.
  skeleton: '#E6E6EA',
  track: '#E4E4E7',
};

/**
 * §6.4's chart palette.
 *
 * `plane` is the page ground the chart sits on — the same value as
 * `colors.background` in both themes, duplicated here so a chart never reaches
 * across into the UI palette for it. There is deliberately no inset-well
 * token for charts: it had no reader, and a well painted around a
 * chart is a layout decision a screen makes with the UI surfaces, not a
 * second chart ground to pin contrast against.
 *
 * The baseline is the one deliberate exception to the quiet chart furniture:
 * it alone is pinned at >= 3:1 against `plane` and `colors.surface`
 * (see `tokens.test.ts`), because on the low-end target in
 * sunlight a 1.4–1.6:1 zero line is effectively invisible — and it is the
 * floor every bar is judged against. The gridline deliberately stays quiet:
 * each one is labelled, and four 3:1 ruled lines would compete with the data
 * line. Both baseline values stay below `axisLabel` contrast on the same
 * grounds, so gridline < baseline < axis < data survives.
 */
const darkChart: ChartColors = {
  plane: '#03080A',
  gridline: '#162126',
  // 3.78:1 on `plane`, 3.67:1 on `colors.surface`
  // (was #2A363C: 1.62:1 on `plane`).
  baseline: '#5C6E75',
  axisLabel: '#788186',
  crosshair: '#DFE1E2',
  crosshairOpacity: 0.4,
};

const lightChart: ChartColors = {
  plane: '#FCFCFE',
  gridline: '#ECECEF',
  // 3.17:1 on `plane`, 3.25:1 on `colors.surface` (white)
  // (was #D4D4D8: 1.44:1 on `plane`).
  baseline: '#8E8E96',
  axisLabel: '#6B7280',
  crosshair: '#09090B',
  crosshairOpacity: 0.24,
};

/**
 * Elevation levels. Light does the separation with shadow — the old palette
 * had `surface === surfaceElevated === #FFFFFF` on a
 * `#FCFCFE` ground (1.02:1), so a card or sheet was only ever a hairline.
 * Dark is all zeros on purpose: a shadow on `#03080A` separates nothing, and
 * faking it would only cost a compositing layer on the low-end target. Dark
 * elevation is the lifted `surfaceElevated` fill plus `borderElevated`.
 */
const lightRaised: ElevationStyle = {
  shadowColor: '#09090B',
  shadowOffset: { width: 0, height: 4 },
  shadowOpacity: 0.1,
  shadowRadius: 16,
  elevation: 4,
};

const lightElevation: ThemeElevation = {
  card: {
    shadowColor: '#09090B',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.06,
    shadowRadius: 8,
    elevation: 1,
  },
  raised: lightRaised,
  elevated: lightRaised,
  sheet: {
    shadowColor: '#09090B',
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.14,
    shadowRadius: 24,
    elevation: 8,
  },
};

const darkNoElevation: ElevationStyle = {
  shadowColor: '#000000',
  shadowOffset: { width: 0, height: 0 },
  shadowOpacity: 0,
  shadowRadius: 0,
  elevation: 0,
};

const darkElevation: ThemeElevation = {
  card: darkNoElevation,
  raised: darkNoElevation,
  elevated: darkNoElevation,
  sheet: darkNoElevation,
};

/**
 * The eight categorical slots, in the fixed order §6.4 declares. **Slot order
 * is normative**: colour follows the entity, never its rank, so the value at
 * index *n* has to mean the same series in both themes or a theme switch
 * recolours the data. A ninth series folds into an explicit "Other" row in
 * `textTertiary` — never index 8 of this array, and never a generated hue.
 *
 * **Series colours are graphical fills, not text.** The floor for a fill
 * against the chart plane is 3:1 (the non-text contrast requirement), and
 * every slot in both themes clears it. Labels are always set in text tones,
 * never in a series colour. The light slots that measured under 4.5:1
 * against the light chart plane — 1 chartreuse, 2 blue, 4 orange, 5 teal
 * and 8 emerald — are additionally darkened (uniformly scaled, so each hue
 * stays itself) until they clear 4.5:1 there too; `tokens.test.ts` pins
 * both floors so the palette cannot drift back under them.
 */
export const darkTheme: Theme = {
  name: 'dark',
  colors: darkColors,
  motion: Motion,
  press: Press,
  elevation: darkElevation,
  chart: darkChart,
  series: [
    '#C8FF00', // 1 chartreuse (brand)
    '#3492ff', // 2 blue
    '#ff2492', // 3 magenta
    '#e06d00', // 4 orange
    '#00a99b', // 5 teal
    '#ff3f44', // 6 red
    '#b461ff', // 7 violet
    '#00af50', // 8 emerald
  ],
  spacing: Spacing,
  radius: Radius,
  type: TypeScale,
  // Single-sourced from the platform: one physical pixel on the device at
  // hand, instead of a fixed 0.5 that read differently at every density.
  hairline: StyleSheet.hairlineWidth,
};

export const lightTheme: Theme = {
  name: 'light',
  colors: lightColors,
  motion: Motion,
  press: Press,
  elevation: lightElevation,
  chart: lightChart,
  series: [
    '#617d00', // 1 chartreuse (brand) — darkened from #769800 (3.35:1 on white)
    '#0071dc', // 2 blue — darkened from #0077e8 (4.37:1)
    '#dc007a', // 3 magenta
    '#b75800', // 4 orange — darkened from #bd5b00 (4.40:1 on the chart plane)
    '#008176', // 5 teal — darkened from #008e82 (4.05:1)
    '#e50025', // 6 red
    '#a517ff', // 7 violet
    '#00843b', // 8 emerald — darkened from #009342 (4.00:1)
  ],
  spacing: Spacing,
  radius: Radius,
  type: TypeScale,
  // Single-sourced from the platform: one physical pixel on the device at
  // hand, instead of a fixed 0.5 that read differently at every density.
  hairline: StyleSheet.hairlineWidth,
};

export const themes: Record<ThemeName, Theme> = { dark: darkTheme, light: lightTheme };

/**
 * The colour a categorical series falls back to when a caller hands in an empty
 * palette. It lives here, not in a chart, because a hex literal inside a
 * component is a colour no theme switch can reach.
 *
 * Theme-keyed, because a single value cannot serve both grounds: the dark
 * theme's #8A9799 reads at 5.7:1 on its own near-black surface and only 3.0:1
 * on white. The light value is picked to clear 4.5:1 there (5.05:1 on
 * `surface`, 4.60:1 on `surfaceSunken`).
 */
export const seriesFallback = { dark: '#8A9799', light: '#6E6E76' } as const;
