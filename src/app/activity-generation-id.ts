/**
 * Generation-id shape for the Activity lookup.
 *
 * The length bound is the one shared rule in `lib/api/schemas`
 * (`GENERATION_ID_MAX_LENGTH` / `validGenerationId`, also used by the
 * generation schema and the detail screen), re-exported here so the lookup
 * refuses — locally, with a format answer — exactly the ids the detail
 * screen would reject after navigation, and the two cannot drift.
 */
import { GENERATION_ID_MAX_LENGTH } from '../lib/api/schemas';

/** Maximum length the generation detail screen accepts for an id. */
export { GENERATION_ID_MAX_LENGTH };

/**
 * A generation id is `gen-` plus the URL-safe tail; anything else is not one.
 *
 * The match must be *anchored* at a non-id boundary — start of the input or
 * any single character that cannot be part of an id (whitespace, `/`, `?`,
 * backtick, `[`, a quote, …) — so `oxygen-…` cannot match by containing
 * `gen-…` as a substring (`y` IS an id character, so the guard rejects it),
 * while markdown/backtick- or bracket-delimited ids still match. A
 * negative-boundary guard replaces the old hand-enumerated delimiter class,
 * which missed backtick/bracket delimiters.
 */
export const GENERATION_ID_PATTERN = /(?:^|[^A-Za-z0-9_-])(gen-[A-Za-z0-9_-]+)/;

/**
 * True when the text carries an API-key shape (`sk-…`, `sk-or-v1-…`, a
 * `Bearer …` header value, or a bare `v1-…` token) rather than a generation
 * id. Used only to decide that a bulk paste into the lookup field must not
 * be retained verbatim — the caller clears the field and announces without
 * echoing the secret. Never log or render the matched text.
 *
 * Also the segment-level guard in {@link extractGenerationId} below: a
 * newline continuation is tested *alone*, anchored at the segment's start,
 * before it is glued onto a `gen-…` fragment. Testing the glued candidate
 * instead would miss it — `gen-ab` + `sk-or-v1-…` has no non-id boundary
 * before `sk-`, so the shape no longer matches once joined.
 */
const CREDENTIAL_SHAPE = /(?:^|[^A-Za-z0-9_-])(?:sk-[A-Za-z0-9_-]{8,}|v1-[A-Za-z0-9_-]{8,})/i;

export function looksLikeCredential(text: string): boolean {
  if (CREDENTIAL_SHAPE.test(text)) return true;
  return /(?:^|\s)Bearer\s+\S+/i.test(text);
}

/**
 * Extracts the id from whatever was pasted, in two steps:
 *
 *   1. anchored extraction on the raw input, so Logs URLs and prose still
 *      work;
 *   2. if that only found a fragment (or nothing), strip ALL whitespace and
 *      retry — a wrapped paste (`gen-ab\ncd123…`, copied from a terminal or
 *      email line break) joins back into the full id instead of silently
 *      truncating at the break and fetching a fragment that 404s. The
 *      joined match is preferred only when it extends the raw match, so an
 *      ordinary prose hit followed by other words is not glued to them.
 *
 * `null` means neither step found a confident id: the caller shows the
 * format error rather than fetching a fragment or rewriting the field to
 * one. The field is only ever rewritten to a confidently extracted id.
 */
export function extractGenerationId(input: string): string | null {
  const match = input.match(GENERATION_ID_PATTERN);
  const raw = match?.[1] ?? null;
  if (!raw) {
    return input.replace(/\s+/g, '').match(GENERATION_ID_PATTERN)?.[1] ?? null;
  }
  // Extend the raw match only across whitespace runs that contain a line
  // break (the wrapped-paste case), joining id-shaped segments. A space
  // after a complete id in prose never joins. But once a newline
  // continuation HAS been consumed, the joined candidate wins even if
  // prose follows on a later line: a wrapped id in prose is
  // indistinguishable from a complete id followed by a wrapped prose line,
  // and fetching the fragment (`gen-ab`) is the worse failure. Accepted
  // tradeoff, pinned in activity.test ("was copied" after a wrapped id
  // glues onto it).
  let candidate = raw;
  let end = (match?.index ?? 0) + (match?.[0].length ?? raw.length);
  for (;;) {
    const ws = input.slice(end).match(/^\s+/);
    if (!ws || !ws[0].includes('\n')) break;
    const segStart = end + ws[0].length;
    const seg = input.slice(segStart).match(/^[A-Za-z0-9_-]+/)?.[0];
    if (!seg) break;
    // A credential-shaped continuation line is not a wrapped id fragment:
    // stop before gluing it. Gluing `gen-ab` to `sk-or-v1-…` would retain
    // the secret in the field and send it as the `?id=` query — and the
    // glued candidate would not trip `looksLikeCredential` anyway, since
    // the boundary before `sk-` is gone once joined. The fragment fetched
    // instead (`gen-ab`) merely 404s, which is the accepted tradeoff
    // already pinned for wrapped prose below.
    if (looksLikeCredential(seg)) break;
    candidate += seg;
    end = segStart + seg.length;
  }
  if (candidate === raw) return raw;
  // A newline continuation is stronger wrap evidence than same-line prose:
  // the candidate wins even when prose follows on a later line (accepted
  // tradeoff, pinned in activity.test). `end` is consumed by the loop
  // above; no separate keep-alive is needed here.
  return candidate;
}
