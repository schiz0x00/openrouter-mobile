/**
 * Token contract pins.
 *
 * These exist because the contrast claims in README.md and in the token
 * comments were hand-verified once and then drifted silently — light chart
 * series shipped for a long time under a "clears 4.5:1 on both" claim that
 * four of the eight slots failed, and no test noticed. So the floors are
 * stated here as numbers, where a future palette tweak has to argue with
 * them explicitly:
 *
 *   - text-bearing colours: >= 4.5:1 on every surface they can land on
 *   - a semantic/accent foreground on its own subtle wash: >= 4.5:1
 *   - disabled text: >= 3:1 on its hardest ground (it is still de-emphasised
 *     relative to `textTertiary`; primitives must not dim it a second time)
 *   - series colours: graphical fills, >= 3:1 against the chart plane — and
 *     in light, where the slots were darkened for it, >= 4.5:1 there too.
 *     Labels are never set in a series colour, so 4.5 is not their floor.
 *   - the chart baseline (the zero line, and the donut's track ink):
 *     >= 3:1 against every ground a chart can sit on, strictly between the
 *     gridline and the axis-label ink. The gridline itself stays below 3:1 on
 *     purpose — each gridline is labelled, and four floor-clearing ruled lines
 *     would compete with the data line.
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
    // No `slow` duration and no `standard` easing: both were defined and
    // pinned here while consumed nowhere (only fast/base and
    // easeOut/easeInOut have production readers), so they were deleted
    // rather than kept as inviting dead surface.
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
    // Dark separates by outline instead: the elevated border is the strong one,
    // and the lifted elevated fill sits further from the ground than `surface`.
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
    // A ListRow pressed inside a sunken well filled with `surfacePressed`,
    // which measures only ~1.04:1 (light) / ~1.19:1 (dark) against
    // `surfaceSunken` — the press read as no press at all. The sunken
    // token steps one step further from that ground (#D9D9DE light,
    // #161F23 dark, pinned literally so a palette tweak argues with the
    // measured ratios below rather than drifting silently). It is a
    // transient press ground, not a resting `SURFACES` ground: primary
    // and secondary ink on it still clear 4.5:1 in both themes.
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
    // The inks Segmented darkens to while pressed/hovered on this fill:
    // `accentPressed` (not resting `accent`) and `textSecondary` must clear
    // the text floor on it in both themes. Resting `accent` does not —
    // in light it measures ~3.73:1 here (and `textTertiary` ~3.92:1) —
    // which is exactly why the darkening to `accentPressed` exists while
    // pressed; pinned below so the trap stays recorded, not rediscovered.
    expect(
      contrast(theme.colors.accentPressed, theme.colors.surfacePressedSunken)
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrast(theme.colors.textSecondary, theme.colors.surfacePressedSunken)
    ).toBeGreaterThanOrEqual(4.5);
    if (theme.name === 'light') {
      expect(contrast(theme.colors.accent, theme.colors.surfacePressedSunken)).toBeLessThan(4.5);
      expect(contrast(theme.colors.textTertiary, theme.colors.surfacePressedSunken)).toBeLessThan(
        4.5
      );
    }
  });

  it('keeps the danger pressed fill a step beyond danger, with surface ink at 4.5:1', () => {
    // `filledDanger` rests on `danger` with `surface` ink and steps to
    // `dangerPressed` on press/hover — pinned literally so a palette tweak
    // argues with the measured ratios below rather than drifting silently.
    // The surface ink must clear 4.5:1 on the pressed fill, and the pressed
    // step must stay visibly beyond the resting fill so it can never merge
    // back into it.
    expect(theme.colors.dangerPressed).toBe(theme.name === 'light' ? '#A61E1E' : '#E05252');
    expect(contrast(theme.colors.surface, theme.colors.dangerPressed)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(theme.colors.dangerPressed, theme.colors.danger)).toBeGreaterThan(1.2);
  });

  it('names the tab colours for the tab bar', () => {
    expect(theme.colors.tabIconInactive).toBe(theme.colors.textSecondary);
    // The indicator is a step further from the bar ground than the subtle
    // wash — visible as a pill, not a smudge.
    expect(contrast(theme.colors.tabIndicatorActive, theme.colors.background)).toBeGreaterThan(
      contrast(theme.colors.accentSubtle, theme.colors.background)
    );
    // The selected icon sits on the indicator: graphical contrast floor.
    expect(contrast(theme.colors.accent, theme.colors.tabIndicatorActive)).toBeGreaterThanOrEqual(
      3
    );
    // Text-grade pin for the selected LABEL: on Android the selected label
    // sits on the indicator pill at 11pt, so it needs 4.5:1, not the 3:1
    // graphical floor. Resting `accent` fails it in light (4.24:1 — the
    // accentMuted trap, same fill value); `accentPressed` clears it
    // (light 6.08:1, dark 7.91:1), which is why the selected label darkens.
    expect(
      contrast(theme.colors.accentPressed, theme.colors.tabIndicatorActive)
    ).toBeGreaterThanOrEqual(4.5);
  });

  it('keeps the focused-tab hover/press wash at text contrast, a step above resting', () => {
    // The web pill rests on `accentSubtle` and washes to `selectedSubtle`
    // on hover/press while its micro label stays `accent` — so that step
    // is a text ground, not a fill: `accent` must clear 4.5:1 on it (also
    // in WASH_PAIRS, restated here against the resting wash it strengthens).
    expect(contrast(theme.colors.accent, theme.colors.selectedSubtle)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(theme.colors.selectedSubtle, theme.colors.background)).toBeGreaterThan(
      contrast(theme.colors.accentSubtle, theme.colors.background)
    );
  });
});

describe('focused-tab wash that must not come back', () => {
  // `accentMuted` has no production reader on purpose (see its definition
  // in tokens.ts): this pin is its only job — recording that it must never
  // be reused as a text ground or selected wash in light.
  it('keeps light accentMuted below 4.5:1 under accent text', () => {
    // This is the measured failure the web pill's pressed/hover wash had:
    // `accent` on `accentMuted` is 4.24:1 in light, under the 4.5:1 floor
    // for the 11pt micro label. If a future palette tweak lifts
    // `accentMuted` over the floor, this pin — not a silent reuse — is
    // what should be revisited.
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
    // A negative (refund/credit) row fills its series colour at the opacity
    // `negativeFillOpacityForTrack` computes against the track. Pin that
    // the *blended* result can never drift under the 3:1 floor the palette
    // itself is pinned to above — the helper's whole job is holding that
    // floor per colour/track pair, in both themes, for every slot.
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
    // `chart.surface` was defined and pinned as a contrast ground while no
    // production code read it (Screen deliberately grounds on
    // `chart.plane`). It was deleted with its pin; the baseline stays
    // pinned against the real grounds below.
    for (const theme of [darkTheme, lightTheme]) {
      expect(theme.chart).not.toHaveProperty('surface');
    }
  });

  it('keeps the baseline at the 3:1 non-text floor on every chart ground', () => {
    // The zero line is the floor every value is judged against, and the
    // donut's unfilled track reuses this ink — so it is pinned against the
    // plane and the UI surface, not the plane alone.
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
    // Each gridline is drawn *and* labelled, so it never carries a value on
    // its own; raising it to 3:1 would put four floor-clearing ruled lines in
    // competition with the 2px data line. If this pin is ever revisited, the
    // competing-lines argument is the thing to answer, not the number.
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
