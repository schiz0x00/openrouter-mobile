/**
 * The negative-fill opacity floor.
 *
 * A refund row keeps its series hue at a reduced opacity, but the blend
 * over the track must still clear the palette's pinned >= 3:1 graphical
 * floor (`tokens.test.ts`) in *both* themes for *every* slot. The old flat
 * 0.45 measured 1.71:1 for light slot 1 against the light track (a -$50
 * bar reading as empty) while accidentally clearing in dark — so these
 * pins recompute the blend and contrast independently of the helper's own
 * maths, and pin the minimality of the returned alpha (one step lower
 * must fail), not just sufficiency.
 */

import { darkTheme, lightTheme } from '../../../theme/tokens';
import {
  blendHexOver,
  negativeFillOpacityForTrack,
  NEGATIVE_FILL_MIN_CONTRAST,
  NEGATIVE_FILL_MIN_OPACITY,
} from '../rankedNegativeFill';

function luminanceOf(hex: string): number {
  const digits = hex.replace('#', '');
  const channels = [0, 2, 4].map((offset) => {
    const srgb = parseInt(digits.slice(offset, offset + 2), 16) / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * (channels[0] ?? 0) + 0.7152 * (channels[1] ?? 0) + 0.0722 * (channels[2] ?? 0);
}

function contrastOf(a: string, b: string): number {
  const lumA = luminanceOf(a);
  const lumB = luminanceOf(b);
  return (Math.max(lumA, lumB) + 0.05) / (Math.min(lumA, lumB) + 0.05);
}

/** Contrast of `fill` at `alpha` over `track`, against the track itself. */
function blendedContrast(fill: string, track: string, alpha: number): number {
  const blended = blendHexOver(fill, track, alpha);
  if (!blended) throw new Error(`expected parseable colours, got ${fill} over ${track}`);
  return contrastOf(blended, track);
}

describe('negativeFillOpacityForTrack', () => {
  it.each([
    ['dark', darkTheme],
    ['light', lightTheme],
  ] as const)('clears the 3:1 floor minimally for every %s series slot', (_name, theme) => {
    const track = theme.colors.track;
    for (const slot of theme.series) {
      const opacity = negativeFillOpacityForTrack(slot, track);
      expect(opacity).toBeGreaterThanOrEqual(NEGATIVE_FILL_MIN_OPACITY);
      expect(opacity).toBeLessThanOrEqual(1);
      expect(blendedContrast(slot, track, opacity)).toBeGreaterThanOrEqual(
        NEGATIVE_FILL_MIN_CONTRAST
      );
      // Minimal: at the design floor, or one 0.01 step lower already fails
      // (for slots that need raising at all).
      if (opacity > NEGATIVE_FILL_MIN_OPACITY) {
        expect(blendedContrast(slot, track, opacity - 0.01)).toBeLessThan(
          NEGATIVE_FILL_MIN_CONTRAST
        );
      }
    }
  });

  it('keeps dark slot 1 at the 0.45 design floor and raises light slot 1 to clear 3:1', () => {
    // Dark chartreuse at 0.45 already blended to 3.82:1 — no raising, the
    // refund still reads fainter than a positive row.
    expect(negativeFillOpacityForTrack(darkTheme.series[0] ?? '', darkTheme.colors.track)).toBe(
      0.45
    );
    // Light chartreuse at 0.45 was 1.71:1 (indistinguishable from the
    // empty track) and even 0.85 only reached 2.99:1 — the search must
    // land on the first 0.01 step that clears the floor, not a round guess.
    const lightSlot1 = lightTheme.series[0] ?? '';
    const track = lightTheme.colors.track;
    const opacity = negativeFillOpacityForTrack(lightSlot1, track);
    expect(opacity).toBeGreaterThan(0.85);
    expect(blendedContrast(lightSlot1, track, opacity)).toBeGreaterThanOrEqual(3);
    expect(blendedContrast(lightSlot1, track, opacity - 0.01)).toBeLessThan(3);
  });

  it('never dims an unparseable fill or track below full strength', () => {
    // A caller-supplied colour the blend cannot be measured for must not
    // silently void the floor: full strength or nothing.
    expect(negativeFillOpacityForTrack('not-a-colour', lightTheme.colors.track)).toBe(1);
    expect(negativeFillOpacityForTrack(lightTheme.series[0] ?? '', 'rgba(0,0,0,0.5)')).toBe(1);
    // A fill identical to the track cannot clear 3:1 at any alpha; full
    // strength is the closest it can get.
    expect(negativeFillOpacityForTrack(lightTheme.colors.track, lightTheme.colors.track)).toBe(1);
  });

  it('blends endpoints exactly (alpha 0 is the track, 1 is the fill)', () => {
    expect(blendHexOver('#617d00', '#e4e4e7', 0)).toBe('#e4e4e7');
    expect(blendHexOver('#617d00', '#e4e4e7', 1)).toBe('#617d00');
    expect(blendHexOver('#617d00', '#e4e4e7', 0.45)).toBe('#a9b67f');
  });
});
