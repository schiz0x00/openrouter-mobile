/**
 * Fill opacity for a negative (refund/credit) ranked bar.
 *
 * A negative row keeps its series hue, dimmed — but the blend over the
 * track must still clear the palette's pinned 3:1 graphical floor
 * (`tokens.test.ts`). So the opacity is computed per fill/track pair:
 * start at the 0.45 design floor and step up in 0.01 increments until the
 * blended fill clears 3:1, capped at full strength. (At a flat 0.45 the
 * light chartreuse slot blends to only 1.71:1 — a -$50 row reading as $0.)
 * An unparseable colour is never dimmed: full strength is the only safe
 * default when the blend cannot be measured.
 */

export const NEGATIVE_FILL_MIN_OPACITY = 0.45;

/** The graphical-object contrast floor every series fill is pinned to. */
export const NEGATIVE_FILL_MIN_CONTRAST = 3;

const ALPHA_STEP = 0.01;

type RgbTriple = readonly [number, number, number];

/** Parses a `#RGB`/`#RRGGBB` colour to 0–255 channels, or null if neither. */
function parseHexColor(value: string): RgbTriple | null {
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
function relativeLuminance(rgb: RgbTriple): number {
  const linear = rgb.map((channel) => {
    const srgb = channel / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * (linear[0] ?? 0) + 0.7152 * (linear[1] ?? 0) + 0.0722 * (linear[2] ?? 0);
}

/** WCAG contrast ratio between two sRGB triples. */
function contrastRatio(a: RgbTriple, b: RgbTriple): number {
  const lumA = relativeLuminance(a);
  const lumB = relativeLuminance(b);
  return (Math.max(lumA, lumB) + 0.05) / (Math.min(lumA, lumB) + 0.05);
}

/** `foreground` alpha-blended over `background`, rounded to 8-bit channels. */
function blendOverRgb(foreground: RgbTriple, background: RgbTriple, alpha: number): RgbTriple {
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
 * {@link NEGATIVE_FILL_MIN_CONTRAST}:1. Returns `1` when no opacity clears
 * it, or when either colour is unparseable.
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
