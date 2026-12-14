/**
 * The display-control strip set, as one shared range table.
 *
 * Two boundaries sanitise display/machine strings against invisible and
 * format characters that can visually reorder or spoof text: the API schema
 * boundary (`lib/api/schemas.ts` `DISPLAY_CONTROL_RE`) and the stored
 * credential-profile sanitiser (`lib/storage/vault.ts`), which restores a
 * label/`userId` from AsyncStorage at cold launch. Each used to carry a
 * hand-mirrored copy of the ranges, and the copies drifted: code points the
 * schema stripped (U+034F, U+115F/U+1160, U+17B4–U+17B5, U+2065, U+3164,
 * U+FFA0, U+FFF9–U+FFFB) survived the vault restore and rendered at launch.
 *
 * The ranges below are the single source both the regex and the per-code-
 * point predicate derive from, so the two representations — and the two
 * importing modules — cannot disagree. The set is exactly the schema
 * boundary's: C0/C1 controls, U+00AD, U+034F, U+061C, the fillers
 * U+115F/U+1160/U+3164/U+FFA0, U+17B4–U+17B5, U+180E, U+200B, the bidi marks
 * U+200E/U+200F, the line/paragraph separators U+2028–U+2029,
 * U+202A–U+202E, U+2060–U+2069 (contiguous — U+2065 included),
 * combining enclosing marks U+20D0–U+20FF, U+FEFF, the interlinear anchors
 * U+FFF9–U+FFFB, and the Unicode tags U+E0001/U+E0020–U+E007F.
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
