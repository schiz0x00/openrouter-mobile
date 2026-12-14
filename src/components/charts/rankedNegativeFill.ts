/**
 * The fill opacity for a negative (refund/credit) ranked bar.
 *
 * A negative row keeps its series hue and lets the formatted value carry
 * the sign, rendered fainter than a positive row so the two still read
 * differently at a glance. "Fainter" has a hard floor, though: the token
 * system pins every series fill at >= 3:1 against the chart ground
 * (`tokens.test.ts`) precisely so a bar survives low-end sunlight, and a
 * bare opacity multiplier silently voids that pin. At the old flat 0.45
 * the light chartreuse slot blended to just 1.71:1 against the light
 * track — indistinguishable from an empty track, so a -$50 row read as
 * $0 — while the same 0.45 in dark measured 3.82:1 and was fine. Even a
 * hard-coded 0.85 in light only reached 2.99:1.
 *
 * So the opacity is *computed* per fill colour and track colour: start at
 * the 0.45 design floor and step up in 0.01 increments until the blended
 * fill clears 3:1 against the track, capped at full strength. For the
 * current palette that yields 0.45 for dark slot 1 (already clear) and
 * ~0.86 for light slot 1, and a safe value for every other slot in both
 * themes — and for any caller-supplied `color`, which a per-theme literal
 * could not cover. A colour that cannot be parsed (not `#RGB`/`#RRGGBB`)
 * is never dimmed: full strength is the only safe default when the blend
 * cannot be measured.
 *
 * Lives beside `RankedBars` (its only caller today) rather than in
 * `theme/tokens.ts` so the palette module stays colour data; the
 * palette-floor pin in `tokens.test.ts` can import it from here.
 */

/** The design floor: a negative fill is never fainter than this, however
 * much contrast headroom the colour/track pair has. */
export const NEGATIVE_FILL_MIN_OPACITY = 0.45;

/** The graphical-object contrast floor every series fill is pinned to. */
export const NEGATIVE_FILL_MIN_CONTRAST = 3;

const ALPHA_STEP = 0.01;

export type RgbTriple = readonly [number, number, number];

/** Parses a `#RGB`/`#RRGGBB` colour to 0–255 channels, or null if neither. */
export function parseHexColor(value: string): RgbTriple | null {
  const match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value.trim());
  const digits = match?.[1];
  if (!digits) return null;
  if (digits.length === 3) {
    const channels = [...digits].map((ch) => parseInt(`${ch}${ch}`, 16));
    return [channels[0] ?? 0, channels[1] ?? 0, channels[2] ?? 0];
  }
  const channels = [0, 2, 4].map((offset) => parseInt(digits.slice(offset, offset + 2), 16));
  return [channels[0] ?? 0, channels[1] ?? 0, channels[2] ?? 0];
}

/** WCAG relative luminance of an sRGB triple (channels may be floats). */
export function relativeLuminance(rgb: RgbTriple): number {
  const linear = rgb.map((channel) => {
    const srgb = channel / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * (linear[0] ?? 0) + 0.7152 * (linear[1] ?? 0) + 0.0722 * (linear[2] ?? 0);
}

/** WCAG contrast ratio between two sRGB triples. */
export function contrastRatio(a: RgbTriple, b: RgbTriple): number {
  const lumA = relativeLuminance(a);
  const lumB = relativeLuminance(b);
  return (Math.max(lumA, lumB) + 0.05) / (Math.min(lumA, lumB) + 0.05);
}

/**
 * `foreground` alpha-blended over `background`, rounded to the 8-bit
 * channels a rasterised pixel actually shows — the blend the contrast
 * floor has to hold for, not the float idealisation above it.
 */
export function blendOverRgb(
  foreground: RgbTriple,
  background: RgbTriple,
  alpha: number
): RgbTriple {
  return [
    Math.round((foreground[0] ?? 0) * alpha + (background[0] ?? 0) * (1 - alpha)),
    Math.round((foreground[1] ?? 0) * alpha + (background[1] ?? 0) * (1 - alpha)),
    Math.round((foreground[2] ?? 0) * alpha + (background[2] ?? 0) * (1 - alpha)),
  ];
}

/** `#RRGGBB` of `fillHex` at `alpha` over `trackHex`, or null if unparseable. */
export function blendHexOver(fillHex: string, trackHex: string, alpha: number): string | null {
  const fill = parseHexColor(fillHex);
  const track = parseHexColor(trackHex);
  if (!fill || !track) return null;
  const [r, g, b] = blendOverRgb(fill, track, alpha);
  const hex = (channel: number) => channel.toString(16).padStart(2, '0');
  return `#${hex(r ?? 0)}${hex(g ?? 0)}${hex(b ?? 0)}`;
}

const opacityCache = new Map<string, number>();

/**
 * The smallest opacity at or above {@link NEGATIVE_FILL_MIN_OPACITY} (in
 * 0.01 steps, at most 1) at which `fillHex` blended over `trackHex` clears
 * {@link NEGATIVE_FILL_MIN_CONTRAST}:1 against the track. Returns the
 * floor when the pair is already clear there, `1` when no opacity clears
 * it (full strength is the closest a fill can get) or when either colour
 * is unparseable and the blend cannot be measured.
 */
export function negativeFillOpacityForTrack(fillHex: string, trackHex: string): number {
  const cacheKey = `${fillHex}|${trackHex}`;
  const cached = opacityCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const fill = parseHexColor(fillHex);
  const track = parseHexColor(trackHex);
  let opacity = 1;
  if (fill && track) {
    const firstStep = Math.round(NEGATIVE_FILL_MIN_OPACITY / ALPHA_STEP);
    const lastStep = Math.round(1 / ALPHA_STEP);
    opacity = 1;
    for (let step = firstStep; step <= lastStep; step += 1) {
      const alpha = step * ALPHA_STEP;
      if (contrastRatio(blendOverRgb(fill, track, alpha), track) >= NEGATIVE_FILL_MIN_CONTRAST) {
        opacity = alpha;
        break;
      }
    }
  }
  opacityCache.set(cacheKey, opacity);
  return opacity;
}
