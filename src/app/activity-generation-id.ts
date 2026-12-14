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
 * alone would miss it — `gen-ab` + `sk-or-v1-…` has no non-id boundary
 * before `sk-`, so the anchored shape no longer matches once joined.
 *
 * The glued forms are flagged here too (the belt-and-braces store/submit
 * refuse): once joined — by a wrapped paste, a whitespace strip, or a
 * single glued token such as `gen-ab-sk-or-v1-…` — the boundary is gone,
 * so any `sk-…`/`v1-…` tail of 8+ id characters anywhere in the text is a
 * credential shape. That subsumes the separator form
 * `/[-_]sk-or-v1-[A-Za-z0-9_-]{8,}/i` and also catches the no-separator
 * join (`gen-absk-or-v1-…`), which the separator form alone would miss.
 * The lookup field's store path checks this on every change, so a glued
 * paste is cleared there even when its length delta looks like typing.
 */
const CREDENTIAL_SHAPE = /(?:^|[^A-Za-z0-9_-])(?:sk-[A-Za-z0-9_-]{8,}|v1-[A-Za-z0-9_-]{8,})/i;

const GLUED_CREDENTIAL_SHAPE = /(?:sk|v1)-[A-Za-z0-9_-]{8,}/i;

export function looksLikeCredential(text: string): boolean {
  if (CREDENTIAL_SHAPE.test(text)) return true;
  if (GLUED_CREDENTIAL_SHAPE.test(text)) return true;
  return /(?:^|\s)Bearer\s+\S+/i.test(text);
}

/**
 * True when gluing the newline continuation `seg` onto the fragment
 * `buffer` would glue a credential onto it. Wrap-aware, unlike a plain
 * {@link looksLikeCredential} test on the segment or the joined string:
 *
 *   - hyphen/underscore-led continuations (`-sk-or-v1-…`) defeat the
 *     anchored shape because `-` is itself an id character, so leading
 *     separators are stripped before the segment is tested;
 *   - a credential wrapped across lines inside its first 8 tail
 *     characters (`sk-` + newline + `or-v1-…`) defeats the `{8,}` tail
 *     bound, so any tail length — including a segment that is merely a
 *     prefix of `sk-or-v1-`/`v1-` (`s`, `sk`, `sk-o`, `v1`, …) — counts;
 *   - a marker completed only by the join (`…s` + `k-…`, `…sk` + `-or-…`)
 *     is caught by testing the buffer's tail plus the segment.
 *
 * Stopping before the continuation leaves the harmless `gen-…` fragment
 * to fetch (and 404), the accepted tradeoff for wrapped prose.
 */
function isCredentialContinuation(buffer: string, seg: string): boolean {
  const core = seg.replace(/^[-_]+/, '');
  if (/^(?:sk|v1)-/i.test(core)) return true;
  const lowerCore = core.toLowerCase();
  if (lowerCore.length > 0 && ('sk-or-v1-'.startsWith(lowerCore) || 'v1-'.startsWith(lowerCore))) {
    return true;
  }
  const junctionStart = Math.max(0, buffer.length - 2);
  return /(?:sk|v1)-/i.test(buffer.slice(junctionStart) + seg);
}

/**
 * Truncates a `gen-…` candidate at the first credential tail (`sk-` /
 * `v1-`) inside its id tail, trimming a separator the glue left behind
 * (`gen-ab-` → `gen-ab`). Returns `null` when nothing id-shaped remains
 * (`gen-sk-or-v1-…` leaves only `gen`). Applied to every candidate
 * {@link extractGenerationId} returns — raw, wrapped-joined and
 * whitespace-stripped alike — so no path can hand the caller a glued
 * secret to retain in the field or send as the `?id=` query. Real
 * generation tails are hex-like, so an `sk-`/`v1-` marker inside the tail
 * is a glued credential, not a plausible id fragment.
 */
function truncateAtCredentialTail(candidate: string): string | null {
  if (!candidate.startsWith('gen-')) return candidate;
  const marker = candidate.slice(4).match(/(?:sk|v1)-/i);
  if (!marker || marker.index === undefined) return candidate;
  const fragment = candidate.slice(0, 4 + marker.index).replace(/[-_]+$/, '');
  return /^gen-[A-Za-z0-9_-]+$/.test(fragment) ? fragment : null;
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
 * Every return path is truncated at a credential tail
 * (`truncateAtCredentialTail`), so a hyphen-led, line-split or
 * whitespace-stripped `sk-or-v1-…` glued onto a `gen-…` fragment can never
 * be the returned id.
 */
export function extractGenerationId(input: string): string | null {
  const match = input.match(GENERATION_ID_PATTERN);
  const raw = match?.[1] ?? null;
  if (!raw) {
    const stripped = input.replace(/\s+/g, '').match(GENERATION_ID_PATTERN)?.[1] ?? null;
    // Strip-all-whitespace rejoins a credential split across lines just as
    // surely as it rejoins a wrapped id (`g\nen-ab\nsk-or-v1-…` strips to
    // `gen-absk-or-v1-…`), so the stripped candidate gets the same
    // credential-tail truncation as a glued one: never return a candidate
    // still carrying a credential tail.
    return stripped ? truncateAtCredentialTail(stripped) : null;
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
    // A credential continuation line is not a wrapped id fragment: stop
    // before gluing it. Gluing `gen-ab` to `sk-or-v1-…` would retain the
    // secret in the field and send it as the `?id=` query — and the glued
    // candidate would not trip the anchored `looksLikeCredential` shape
    // anyway, since the boundary before `sk-` is gone once joined. The
    // segment test alone is not enough: hyphen-led continuations defeat
    // its boundary and a credential wrapped inside its first 8 tail
    // characters defeats its tail bound, so the wrap-aware
    // `isCredentialContinuation` (buffer + segment, any tail length) is
    // the guard here. The fragment fetched instead (`gen-ab`) merely
    // 404s, which is the accepted tradeoff already pinned for wrapped
    // prose below.
    if (looksLikeCredential(seg) || isCredentialContinuation(candidate, seg)) break;
    candidate += seg;
    end = segStart + seg.length;
  }
  // A newline continuation is stronger wrap evidence than same-line prose:
  // the candidate wins even when prose follows on a later line (accepted
  // tradeoff, pinned in activity.test). `end` is consumed by the loop
  // above; no separate keep-alive is needed here.
  //
  // Belt-and-braces: the candidate can still carry a credential tail when
  // the raw match itself was a single glued token (`gen-ab-sk-or-v1-…` or
  // `gen-absk-or-v1-…`, no continuation loop involved), so truncate at the
  // credential marker on every return path. No path then hands the caller
  // a secret to store in the field or send as the `?id=` query.
  return truncateAtCredentialTail(candidate);
}
