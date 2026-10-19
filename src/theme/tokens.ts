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

  /** Hairlines and card outlines. */
  border: string;
  /** Stronger outline for focused or selected elements. */
  borderStrong: string;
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
  /** Slightly stronger accent wash. */
  accentMuted: string;

  success: string;
  warning: string;
  danger: string;
  info: string;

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
  /**
   * The inset well a chart is drawn into. Deliberately **one step off the
   * card**, so a chart reads as a well rather than a rectangle painted on a
   * card.
   */
  surface: string;
  /** The page plane behind the chart. */
  plane: string;
  /** Horizontal gridlines. */
  gridline: string;
  /** The zero line / the plot's bottom edge. One step stronger than a gridline. */
  baseline: string;
  /** Axis tick label ink. */
  axisLabel: string;
  /** Crosshair rule ink. */
  crosshair: string;
  /** Crosshair alpha — §6.4 pins it at 40 % dark / 24 % light. */
  crosshairOpacity: number;
}

export interface Theme {
  name: ThemeName;
  colors: ThemeColors;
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
  headline: {
    fontSize: 18,
    lineHeight: 24,
    fontWeight: '600' as const,
    letterSpacing: -0.2,
    tabular: false,
  },
  body: {
    fontSize: 16,
    lineHeight: 22,
    fontWeight: '400' as const,
    letterSpacing: -0.1,
    tabular: false,
  },
  bodyStrong: {
    fontSize: 16,
    lineHeight: 22,
    fontWeight: '600' as const,
    letterSpacing: -0.1,
    tabular: false,
  },
  callout: {
    fontSize: 15,
    lineHeight: 20,
    fontWeight: '500' as const,
    letterSpacing: -0.1,
    tabular: false,
  },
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
  },
} as const;

export type TypeStyle = keyof typeof TypeScale;

const darkColors: ThemeColors = {
  background: '#03080A',
  surface: '#080D0F',
  surfaceElevated: '#0F1618',
  surfaceSunken: '#010506',
  surfacePressed: '#141C1F',

  border: '#171C1E',
  borderStrong: '#2A3336',
  separator: '#12181A',

  text: '#DFE1E2',
  textSecondary: '#8A9799',
  // #7E8A89 clears 4.5:1 on every surface it can land on (4.84 on
  // `surfacePressed`, 5.12 on `surfaceElevated`, 5.74 on `surfaceSunken`).
  // The previous #74807F measured 4.23 on `surfacePressed` — below AA.
  textTertiary: '#7E8A89',
  textDisabled: '#4A5354',

  accent: '#C8FF00',
  accentPressed: '#A6D100',
  onAccent: '#03080A',
  accentSubtle: '#161F08',
  accentMuted: '#232F0D',

  success: '#3DD68C',
  warning: '#F0B429',
  danger: '#FF6B6B',
  info: '#56B4E9',

  scrim: 'rgba(1, 5, 6, 0.72)',
  skeleton: '#141C1F',
  track: '#1B2326',
};

const lightColors: ThemeColors = {
  background: '#FCFCFE',
  surface: '#FFFFFF',
  surfaceElevated: '#FFFFFF',
  surfaceSunken: '#F4F4F5',
  surfacePressed: '#EFEFF2',

  border: '#E4E4E7',
  borderStrong: '#C9C9CE',
  separator: '#ECECEF',

  text: '#09090B',
  textSecondary: '#52525B',
  // #686871 clears 4.5:1 on every surface it can land on (5.02 on
  // `surfaceSunken`, 4.81 on `surfacePressed`). The previous #71717A measured
  // 4.21 on `surfacePressed` — below AA. The hierarchy gap to
  // `textSecondary` (7.03) is preserved.
  textTertiary: '#686871',
  textDisabled: '#A1A1AA',

  // #5C7500 is the design-system source value, 5.12:1 on the light ground and
  // the darkest of the near-equivalent candidates against the near-black text,
  // so it has the best contrast on BOTH ends of the ramp. onAccent stays
  // white: pairing it with #09090B measures only 3.79:1 and fails.
  accent: '#5C7500',
  accentPressed: '#465C00',
  onAccent: '#FFFFFF',
  accentSubtle: '#F1F5E4',
  accentMuted: '#E4EBC2',

  success: '#0E7A4E',
  warning: '#8A5B00',
  danger: '#C42B2B',
  info: '#0B6E99',

  scrim: 'rgba(9, 9, 11, 0.32)',
  skeleton: '#EFEFF2',
  track: '#E4E4E7',
};

/**
 * §6.4's chart palette.
 *
 * `plane` is the page ground the chart sits on — the same value as
 * `colors.background` in both themes, duplicated here so a chart never reaches
 * across into the UI palette for it. `surface` is the one value with no current
 * reader: it is the inset well a screen paints *around* a chart, and shipping a
 * chart without a well painted is a layout decision, not a token decision.
 */
const darkChart: ChartColors = {
  surface: '#0B1114',
  plane: '#03080A',
  gridline: '#162126',
  baseline: '#2A363C',
  axisLabel: '#788186',
  crosshair: '#DFE1E2',
  crosshairOpacity: 0.4,
};

const lightChart: ChartColors = {
  surface: '#FFFFFF',
  plane: '#FCFCFE',
  gridline: '#ECECEF',
  baseline: '#D4D4D8',
  axisLabel: '#6B7280',
  crosshair: '#09090B',
  crosshairOpacity: 0.24,
};

/**
 * The eight categorical slots, in the fixed order §6.4 declares. **Slot order
 * is normative**: colour follows the entity, never its rank, so the value at
 * index *n* has to mean the same series in both themes or a theme switch
 * recolours the data. A ninth series folds into an explicit "Other" row in
 * `textTertiary` — never index 8 of this array, and never a generated hue.
 */
export const darkTheme: Theme = {
  name: 'dark',
  colors: darkColors,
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
  hairline: 0.5,
};

export const lightTheme: Theme = {
  name: 'light',
  colors: lightColors,
  chart: lightChart,
  series: [
    '#769800', // 1 chartreuse (brand)
    '#0077e8', // 2 blue
    '#dc007a', // 3 magenta
    '#bd5b00', // 4 orange
    '#008e82', // 5 teal
    '#e50025', // 6 red
    '#a517ff', // 7 violet
    '#009342', // 8 emerald
  ],
  spacing: Spacing,
  radius: Radius,
  type: TypeScale,
  hairline: 0.5,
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
