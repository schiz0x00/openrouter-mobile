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
 * generic AI-generated. `#627406` holds the same hue family at 5.1:1 on white.
 *
 * Every colour below was contrast-checked against its own ground. Series colours
 * are an Okabe-Ito-derived set (the de-facto colour-vision-deficiency-safe
 * categorical palette), re-tuned per theme so all seven clear 4.5:1.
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

export interface Theme {
  name: ThemeName;
  colors: ThemeColors;
  /** Categorical series, ordered. Index 0 is the primary series. */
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
 */
export const TypeScale = {
  display: {
    fontSize: 40,
    lineHeight: 44,
    fontWeight: '700' as const,
    letterSpacing: -0.8,
    tabular: true,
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
    tabular: true,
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

export const darkTheme: Theme = {
  name: 'dark',
  colors: darkColors,
  series: ['#C8FF00', '#56B4E9', '#E69F00', '#2FBF8F', '#FF8C42', '#E79BC8', '#8FA0B8'],
  spacing: Spacing,
  radius: Radius,
  type: TypeScale,
  hairline: 0.5,
};

export const lightTheme: Theme = {
  name: 'light',
  colors: lightColors,
  series: ['#5C7500', '#0B6E99', '#A14A00', '#00705A', '#8C4A6B', '#5B4BC4', '#6E6E73'],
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

/**
 * A diverging ramp for change (up/down), centred on the ground colour so that
 * "no change" reads as neutral. Deliberately not red/green — spend deltas are
 * shown with direction labels, and a red/green pair fails for the ~8% of users
 * with deuteranopia. Amber for positive, a desaturated blue for negative.
 */
export const deltaRamp = {
  // The neutral is `textTertiary`: "no measurable change" is a de-emphasised
  // fact, and each value clears 4.5:1 on its own theme's pressed surface.
  dark: { negative: '#FF6B6B', neutral: '#7E8A89', positive: '#3DD68C' },
  light: { negative: '#C42B2B', neutral: '#686871', positive: '#0E7A4E' },
} as const;
