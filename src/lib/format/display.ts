/**
 * Invisible/format code points stripped from display strings so they cannot
 * visually reorder or spoof text. One shared table feeds both the regex and
 * the per-code-point predicate, so the schema boundary (`lib/api/schemas.ts`)
 * and the vault restore (`lib/storage/vault.ts`) cannot drift apart.
 */
const DISPLAY_STRIPPED_RANGES: readonly (readonly [number, number])[] = [
  [0x0000, 0x001f],
  [0x007f, 0x009f],
  [0x00ad, 0x00ad],
  [0x034f, 0x034f],
  [0x061c, 0x061c],
  [0x115f, 0x1160],
  [0x17b4, 0x17b5],
  [0x180e, 0x180e],
  [0x200b, 0x200b],
  [0x200e, 0x200f],
  [0x2028, 0x2029],
  [0x202a, 0x202e],
  [0x2060, 0x2069],
  [0x20d0, 0x20ff],
  [0x3164, 0x3164],
  [0xfeff, 0xfeff],
  [0xffa0, 0xffa0],
  [0xfff9, 0xfffb],
  [0xe0001, 0xe0001],
  [0xe0020, 0xe007f],
];

function codePointEscape(cp: number): string {
  return cp <= 0xffff
    ? `\\u${cp.toString(16).padStart(4, '0').toUpperCase()}`
    : `\\u{${cp.toString(16).toUpperCase()}}`;
}

/** Every code point in {@link DISPLAY_STRIPPED_RANGES}, as one character class. */
export const DISPLAY_CONTROL_RE = new RegExp(
  `[${DISPLAY_STRIPPED_RANGES.map(([lo, hi]) =>
    lo === hi ? codePointEscape(lo) : `${codePointEscape(lo)}-${codePointEscape(hi)}`
  ).join('')}]`,
  'gu'
);

/** Whether one code point is in the display-strip set (the bounded scan). */
export function isDisplayStrippedCodePoint(cp: number): boolean {
  return DISPLAY_STRIPPED_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi);
}
