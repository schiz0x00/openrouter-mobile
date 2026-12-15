/**
 * Design tokens. Colours derive from OpenRouter's web tokens
 * (dark: bg #03080A, card #080D0F, fg #DFE1E2, primary #C8FF00;
 * light: bg #FCFCFE, fg #09090B, border #E4E4E7).
 *
 * One deviation: light keeps the brand hue darkened (`#5C7500`, 5.12:1
 * on white) instead of web violet — chartreuse is unreadable on white.
 * Series order is fixed: colour follows the entity, never rank.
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
   * Pressed state on `surfaceSunken`: one step further than
   * `surfacePressed` (~1.04:1 light / ~1.19:1 dark vs that ground) so
   * the press lands. Primary/secondary ink on it stay >=4.5:1 (pinned).
   */
  surfacePressedSunken: string;

  /** Hairlines and card outlines. */
  border: string;
  /** Stronger outline for focused or selected elements. */
  borderStrong: string;
  /**
   * Outline for surfaces above `surface`; carries the `borderStrong`
   * value (dark shadows cannot separate near-black surfaces).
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
   * Trap token, no production reader: `accent` text on it is 4.24:1 in
   * light (<4.5 floor). Pinned below-floor in test so it is never reused
   * as a text ground/selected wash; use `selectedSubtle` instead.
   * `tabIndicatorActive` duplicates this value under its own name.
   */
  accentMuted: string;
  /**
   * Selected-control fill: stronger than `accentSubtle`, capped where
   * `accent` text on it still clears 4.5:1.
   */
  selectedSubtle: string;
  /** Tab-bar indicator fill, a step further from the bar ground than `accentSubtle`. */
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
  /** Pressed fill for solid danger buttons, one step deeper than `danger`. */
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
 * Chart palette, kept apart from UI colours: gridline, baseline, axis
 * label and crosshair have different jobs and contrast floors.
 */
export interface ChartColors {
  /** The page plane behind the chart. */
  plane: string;
  /** Horizontal gridlines. */
  gridline: string;
  /**
   * Zero line / plot bottom (donut track reuses it): >=3:1 on chart
   * grounds, between gridline and axis-label contrast.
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
 * One elevation level. Light: real shadow. Dark: all-zero no-op —
 * separation comes from `surfaceElevated` fill + `borderElevated`.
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
   * Categorical series, fixed order, never cycled: colour follows the
   * entity, not rank. Overflow folds into an "Other" row in textTertiary.
   */
  series: readonly string[];
  spacing: typeof Spacing;
  radius: typeof Radius;
  type: typeof TypeScale;
  hairline: number;
}

export const Spacing = {
  xxs: 2,
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 20,
  xxl: 24,
  xxxl: 32,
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

/** Shared press scale (0.97): noticeable without rubbery layout. */
export const Press = {
  scale: 0.97,
} as const;

/**
 * Motion tokens: ms durations + cubic-bezier control points (kept free
 * of any animation runtime so token tests stay light).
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

/** Monospace family: Menlo on iOS (no generic alias), `monospace` elsewhere. */
const monoFontFamily: string =
  Platform.select({ ios: 'Menlo', default: 'monospace' }) ?? 'monospace';

/** Shared body metrics; `callout` aliases this (tone, not metrics, carries hierarchy). */
const bodyTypeStyle = {
  fontSize: 16,
  lineHeight: 22,
  fontWeight: '400' as const,
  letterSpacing: -0.1,
  tabular: false,
} as const;

/**
 * Type scale. `tabular` only where figures align in a column; hero/stat
 * sizes (`display`, `title2`) stay proportional (tabular looks gappy large).
 */
export const TypeScale = {
  display: {
    fontSize: 40,
    lineHeight: 44,
    fontWeight: '700' as const,
    letterSpacing: -0.8,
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
    tabular: false,
  },
  /** Between headline and title2: state titles, screen sub-headings. */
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
  /** Freshness/footnote lines: caption slot, quieter weight. */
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
    // Family is the point: without it mono renders proportional.
    // Raw inputs borrowing mono metrics must take it too.
    // too (`theme.type.mono.fontFamily`).
    fontFamily: monoFontFamily,
  },
} as const;

export type TypeStyle = keyof typeof TypeScale;

const darkColors: ThemeColors = {
  background: '#03080A',
  surface: '#080D0F',
  // Lifted fill separates from background where shadow cannot (dark).
  surfaceElevated: '#111A1C',
  surfaceSunken: '#010506',
  surfacePressed: '#141C1F',
  // One step beyond surfacePressed from surfaceSunken, so press reads.
  surfacePressedSunken: '#161F23',

  border: '#171C1E',
  borderStrong: '#2A3336',
  borderElevated: '#2A3336',
  // At border level so dividers are visible inside cards.
  separator: '#171C1E',

  text: '#DFE1E2',
  textSecondary: '#8A9799',
  // Clears 4.5:1 on every surface it can land on.
  textTertiary: '#7E8A89',
  // >=3:1 on surfacePressed (hardest ground), below textTertiary.
  // Quietness comes from callers not dimming again with opacity.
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
  // One step lighter than surfacePressed so the pulse reads.
  skeleton: '#1B2529',
  track: '#1B2326',
};

const lightColors: ThemeColors = {
  background: '#FCFCFE',
  surface: '#FFFFFF',
  surfaceElevated: '#FFFFFF',
  surfaceSunken: '#F4F4F5',
  surfacePressed: '#EFEFF2',
  // One step beyond surfacePressed from surfaceSunken, so press reads.
  surfacePressedSunken: '#D9D9DE',

  border: '#E4E4E7',
  borderStrong: '#C9C9CE',
  // Same value as borderStrong: separates white elevated surfaces.
  borderElevated: '#C9C9CE',
  // Near border level: visible inside a white card.
  separator: '#E7E7EA',

  text: '#09090B',
  textSecondary: '#52525B',
  // Clears 4.5:1 on every surface it can land on.
  textTertiary: '#686871',
  // >=3:1 on surfacePressed (hardest ground), below textTertiary.
  textDisabled: '#83838B',

  // 5.12:1 on light ground; onAccent stays white (near-black fails).
  accent: '#5C7500',
  accentPressed: '#465C00',
  onAccent: '#FFFFFF',
  accentSubtle: '#F1F5E4',
  accentMuted: '#E4EBC2',
  // Stronger than accentSubtle, capped where accent still clears 4.5:1.
  selectedSubtle: '#EEF3DB',
  // accentMuted value: visible pill on white and black.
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
  // Darkened so the skeleton trough clears 1.2:1 on white.
  skeleton: '#E6E6EA',
  track: '#E4E4E7',
};

/**
 * Chart palette. `plane` duplicates `colors.background` so charts never
 * reach into UI colours. Baseline alone is >=3:1 (the zero line);
 * gridline deliberately stays quiet (each line is labelled).
 */
const darkChart: ChartColors = {
  plane: '#03080A',
  gridline: '#162126',
  // >=3:1 on plane and surface.
  baseline: '#5C6E75',
  axisLabel: '#788186',
  crosshair: '#DFE1E2',
  crosshairOpacity: 0.4,
};

const lightChart: ChartColors = {
  plane: '#FCFCFE',
  gridline: '#ECECEF',
  // >=3:1 on plane and surface.
  baseline: '#8E8E96',
  axisLabel: '#6B7280',
  crosshair: '#09090B',
  crosshairOpacity: 0.24,
};

/**
 * Elevation: light separates with shadow (surfaces are both white);
 * dark is all zeros — separation is fill + borderElevated there.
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
 * Eight categorical slots, fixed order (colour follows entity, never
 * rank; a ninth series folds into "Other"). Fills, not text: >=3:1 on
 * the chart plane in both themes (light slots also >=4.5:1, pinned).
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
  // Platform hairline width (one physical pixel).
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
  // Platform hairline width (one physical pixel).
  hairline: StyleSheet.hairlineWidth,
};

export const themes: Record<ThemeName, Theme> = { dark: darkTheme, light: lightTheme };
