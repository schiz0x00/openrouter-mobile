/**
 * Contrast floors, pinned as numbers: text >=4.5:1 on its surfaces and
 * washes, disabled >=3:1, series fills >=3:1 (light >=4.5:1) on the chart
 * plane, baseline >=3:1 between gridline and axis label.
 */

import { Platform, StyleSheet } from 'react-native';

import {
  Motion,
  Press,
  TypeScale,
  darkTheme,
  lightTheme,
  themes,
  type Theme,
  type ThemeColors,
} from '../tokens';
import {
  blendHexOver,
  negativeFillOpacityForTrack,
} from '../../components/charts/rankedNegativeFill';

function luminance(hex: string): number {
  const match = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!match?.[1]) throw new Error(`expected a #RRGGBB colour, got ${hex}`);
  const digits = match[1];
  const channels = [0, 2, 4].map((offset) => {
    const srgb = parseInt(digits.slice(offset, offset + 2), 16) / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  const [r, g, b] = channels;
  return 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (b ?? 0);
}

function contrast(foreground: string, background: string): number {
  const a = luminance(foreground);
  const b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

const SURFACES = [
  'background',
  'surface',
  'surfaceElevated',
  'surfaceSunken',
  'surfacePressed',
] as const;

const TEXT_TOKENS = [
  'text',
  'textSecondary',
  'textTertiary',
  'accent',
  'success',
  'warning',
  'danger',
  'info',
] as const satisfies readonly (keyof ThemeColors)[];

const WASH_PAIRS = [
  ['success', 'successSubtle'],
  ['warning', 'warningSubtle'],
  ['danger', 'dangerSubtle'],
  ['info', 'infoSubtle'],
  ['accent', 'accentSubtle'],
  ['accent', 'selectedSubtle'],
] as const;

describe('type scale', () => {
  it('gives mono a real monospace family, distinct from the body styles', () => {
    expect(TypeScale.mono.fontFamily).toBe(Platform.select({ ios: 'Menlo', default: 'monospace' }));
    expect(TypeScale.mono.tabular).toBe(true);
    const body = TypeScale.body as { fontFamily?: string };
    expect(body.fontFamily).toBeUndefined();
  });

  it('has the footnote and title3 steps the spec named before they existed', () => {
    expect(TypeScale.footnote).toMatchObject({ fontSize: 13, lineHeight: 18, fontWeight: '400' });
    expect(TypeScale.title3).toMatchObject({ fontSize: 20, lineHeight: 25, fontWeight: '600' });
  });

  it('aliases the near-duplicate callout step to body', () => {
    expect(TypeScale.callout).toBe(TypeScale.body);
  });
});

describe('hairline', () => {
  it('is the platform hairline in both themes, single-sourced', () => {
    expect(darkTheme.hairline).toBe(StyleSheet.hairlineWidth);
    expect(lightTheme.hairline).toBe(StyleSheet.hairlineWidth);
  });
});

describe('motion, press and elevation tokens', () => {
  it('pins the shared durations and press scale', () => {
    // Only fast/base + easeOut/easeInOut exist (no dead slow/standard).
    expect(Motion.duration).toEqual({ fast: 120, base: 200 });
    expect(Motion.easing).not.toHaveProperty('standard');
    expect(Object.keys(Motion.easing).sort()).toEqual(['easeInOut', 'easeOut']);
    expect(Press).toEqual({ scale: 0.97 });
    expect(Motion.press).toBe(Press);
    for (const theme of [darkTheme, lightTheme]) {
      expect(theme.motion).toBe(Motion);
      expect(theme.press).toBe(Press);
    }
    for (const points of Object.values(Motion.easing)) {
      expect(points).toHaveLength(4);
      expect(points.every((point) => Number.isFinite(point))).toBe(true);
    }
  });

  it('carries real shadow in light and a deliberate no-op in dark', () => {
    expect(lightTheme.elevation.card.elevation).toBeGreaterThan(0);
    expect(lightTheme.elevation.sheet.elevation).toBeGreaterThan(
      lightTheme.elevation.card.elevation
    );
    expect(lightTheme.elevation.sheet.shadowOpacity).toBeGreaterThan(
      lightTheme.elevation.card.shadowOpacity
    );
    expect(darkTheme.elevation.sheet.elevation).toBe(0);
    expect(darkTheme.elevation.sheet.shadowOpacity).toBe(0);
    // Dark separates by outline + lifted fill instead of shadow.
    expect(darkTheme.colors.borderElevated).toBe(darkTheme.colors.borderStrong);
    expect(lightTheme.colors.borderElevated).toBe(lightTheme.colors.borderStrong);
    expect(contrast(darkTheme.colors.surfaceElevated, darkTheme.colors.background)).toBeGreaterThan(
      contrast(darkTheme.colors.surface, darkTheme.colors.background)
    );
  });
});

describe.each([darkTheme, lightTheme])('contrast floors — $name theme', (theme: Theme) => {
  it('keeps every text-bearing colour at 4.5:1 on every surface', () => {
    for (const token of TEXT_TOKENS) {
      for (const surface of SURFACES) {
        expect(contrast(theme.colors[token], theme.colors[surface])).toBeGreaterThanOrEqual(4.5);
      }
    }
    expect(contrast(theme.colors.onAccent, theme.colors.accent)).toBeGreaterThanOrEqual(4.5);
  });

  it('keeps each semantic/accent foreground at 4.5:1 on its subtle wash', () => {
    for (const [foreground, wash] of WASH_PAIRS) {
      expect(contrast(theme.colors[foreground], theme.colors[wash])).toBeGreaterThanOrEqual(4.5);
    }
    // The primary text that can sit on a wash (a chip's or notice's copy)
    // clears the same bar on every one of them.
    const washes = WASH_PAIRS.map(([, wash]) => wash);
    for (const wash of washes) {
      expect(contrast(theme.colors.text, theme.colors[wash])).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('keeps disabled text readable (>= 3:1) without making it a text tone', () => {
    const hardest = Math.min(
      ...SURFACES.map((surface) => contrast(theme.colors.textDisabled, theme.colors[surface]))
    );
    expect(hardest).toBeGreaterThanOrEqual(3);
    expect(contrast(theme.colors.textDisabled, theme.colors.surface)).toBeLessThan(
      contrast(theme.colors.textTertiary, theme.colors.surface)
    );
  });

  it('keeps the separator at roughly border level on the surface it draws on', () => {
    const separator = contrast(theme.colors.separator, theme.colors.surface);
    const border = contrast(theme.colors.border, theme.colors.surface);
    expect(separator).toBeGreaterThan(1.1);
    expect(separator).toBeGreaterThanOrEqual(border * 0.95);
  });

  it('keeps the skeleton trough visible on surface (>= 1.2:1)', () => {
    expect(contrast(theme.colors.skeleton, theme.colors.surface)).toBeGreaterThanOrEqual(1.2);
  });

  it('keeps the sunken pressed fill visible on surfaceSunken (>= 1.2:1)', () => {
    // surfacePressed is ~1.04:1 (light)/1.19:1 (dark) on surfaceSunken:
    // invisible press. Sunken token steps further; pinned literally.
    // Transient press ground: text/secondary ink still clear 4.5:1 on it.
    expect(theme.colors.surfacePressedSunken).toBe(theme.name === 'light' ? '#D9D9DE' : '#161F23');
    const sunkenPressed = contrast(theme.colors.surfacePressedSunken, theme.colors.surfaceSunken);
    expect(sunkenPressed).toBeGreaterThanOrEqual(1.2);
    expect(sunkenPressed).toBeGreaterThan(
      contrast(theme.colors.surfacePressed, theme.colors.surfaceSunken)
    );
    expect(contrast(theme.colors.text, theme.colors.surfacePressedSunken)).toBeGreaterThanOrEqual(
      4.5
    );
    expect(
      contrast(theme.colors.textSecondary, theme.colors.surfacePressedSunken)
    ).toBeGreaterThanOrEqual(4.5);
    // Pressed/hovered inks (accentPressed, textSecondary) clear 4.5:1;
    // resting accent/textTertiary do not in light (~3.7/3.9:1) — pinned
    // below as the trap.
    expect(
      contrast(theme.colors.accentPressed, theme.colors.surfacePressedSunken)
    ).toBeGreaterThanOrEqual(4.5);
    if (theme.name === 'light') {
      expect(contrast(theme.colors.accent, theme.colors.surfacePressedSunken)).toBeLessThan(4.5);
      expect(contrast(theme.colors.textTertiary, theme.colors.surfacePressedSunken)).toBeLessThan(
        4.5
      );
    }
  });

  it('keeps the danger pressed fill a step beyond danger, with surface ink at 4.5:1', () => {
    // Pinned literally; surface ink >=4.5:1 on pressed fill, which must
    // stay visibly beyond the resting danger fill.
    expect(theme.colors.dangerPressed).toBe(theme.name === 'light' ? '#A61E1E' : '#E05252');
    expect(contrast(theme.colors.surface, theme.colors.dangerPressed)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(theme.colors.dangerPressed, theme.colors.danger)).toBeGreaterThan(1.2);
  });

  it('names the tab colours for the tab bar', () => {
    expect(theme.colors.tabIconInactive).toBe(theme.colors.textSecondary);
    // Indicator is a step further from bar ground than accentSubtle.
    expect(contrast(theme.colors.tabIndicatorActive, theme.colors.background)).toBeGreaterThan(
      contrast(theme.colors.accentSubtle, theme.colors.background)
    );
    expect(contrast(theme.colors.accent, theme.colors.tabIndicatorActive)).toBeGreaterThanOrEqual(
      3
    );
    // Selected label (11pt on Android pill) needs 4.5:1; resting accent
    // fails in light (4.24:1), accentPressed clears it — hence darkening.
    expect(
      contrast(theme.colors.accentPressed, theme.colors.tabIndicatorActive)
    ).toBeGreaterThanOrEqual(4.5);
  });

  it('keeps the focused-tab hover/press wash at text contrast, a step above resting', () => {
    // Web pill hover/press wash is a text ground: accent >=4.5:1 on it,
    // and a step above the resting wash.
    expect(contrast(theme.colors.accent, theme.colors.selectedSubtle)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(theme.colors.selectedSubtle, theme.colors.background)).toBeGreaterThan(
      contrast(theme.colors.accentSubtle, theme.colors.background)
    );
  });
});

describe('focused-tab wash that must not come back', () => {
  // accentMuted has no production reader on purpose: pinned below-floor.
  it('keeps light accentMuted below 4.5:1 under accent text', () => {
    // accent on accentMuted is 4.24:1 in light (<4.5 floor for 11pt label).
    expect(contrast(lightTheme.colors.accent, lightTheme.colors.accentMuted)).toBeLessThan(4.5);
  });
});

describe('series palette', () => {
  it('has eight distinct slots in each theme', () => {
    for (const theme of [darkTheme, lightTheme]) {
      expect(theme.series).toHaveLength(8);
      expect(new Set(theme.series.map((colour) => colour.toLowerCase())).size).toBe(8);
    }
  });

  it('clears 3:1 against the chart plane in both themes (fills, not text)', () => {
    for (const theme of [darkTheme, lightTheme]) {
      for (const colour of theme.series) {
        expect(contrast(colour, theme.chart.plane)).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it('darkens the formerly failing light slots to clear 4.5:1 on the light plane', () => {
    for (const colour of lightTheme.series) {
      expect(contrast(colour, lightTheme.chart.plane)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('keeps the computed negative-fill blend at the 3:1 floor on the track', () => {
    // Blended negative fill (opacity vs track) stays >=3:1, every slot/theme.
    for (const theme of [darkTheme, lightTheme]) {
      for (const colour of theme.series) {
        const opacity = negativeFillOpacityForTrack(colour, theme.colors.track);
        const blended = blendHexOver(colour, theme.colors.track, opacity);
        expect(blended).not.toBeNull();
        expect(contrast(blended ?? '', theme.colors.track)).toBeGreaterThanOrEqual(3);
      }
    }
  });
});

describe('chart baseline and gridline', () => {
  it('has no chart inset-well token with no reader', () => {
    // No chart inset-well token: no reader grounds charts on it
    // (Screen uses chart.plane).
    for (const theme of [darkTheme, lightTheme]) {
      expect(theme.chart).not.toHaveProperty('surface');
    }
  });

  it('keeps the baseline at the 3:1 non-text floor on every chart ground', () => {
    // Zero line (and donut track ink) >=3:1 on plane and surface.
    for (const theme of [darkTheme, lightTheme]) {
      const grounds = [theme.chart.plane, theme.colors.surface];
      for (const ground of grounds) {
        expect(contrast(theme.chart.baseline, ground)).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it('keeps the hierarchy gridline < baseline < axis label on the same ground', () => {
    for (const theme of [darkTheme, lightTheme]) {
      const ground = theme.chart.plane;
      const gridline = contrast(theme.chart.gridline, ground);
      const baseline = contrast(theme.chart.baseline, ground);
      const axisLabel = contrast(theme.chart.axisLabel, ground);
      expect(baseline).toBeGreaterThan(gridline);
      expect(baseline).toBeLessThan(axisLabel);
    }
  });

  it('keeps the gridline below the floor on purpose', () => {
    // Gridline stays <3:1 on purpose: labelled lines must not compete with data.
    for (const theme of [darkTheme, lightTheme]) {
      expect(contrast(theme.chart.gridline, theme.chart.plane)).toBeLessThan(3);
    }
  });
});

describe('theme registry', () => {
  it('ships exactly the light and dark themes', () => {
    expect(Object.keys(themes).sort()).toEqual(['dark', 'light']);
  });
});
