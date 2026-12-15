/**
 * Generation-id shape for the Activity lookup. The length bound is the
 * shared rule from `lib/api/schemas`, re-exported here so the lookup
 * refuses locally exactly the ids the detail screen would reject.
 */
import { GENERATION_ID_MAX_LENGTH } from '../lib/api/schemas';

/** Maximum length the generation detail screen accepts for an id. */
export { GENERATION_ID_MAX_LENGTH };

/**
 * A generation id is `gen-` plus its URL-safe tail, anchored at a non-id
 * boundary so `oxygen-…` cannot match by containing `gen-…`, while
 * backtick/bracket-delimited ids still match.
 */
const GENERATION_ID_PATTERN = /(?:^|[^A-Za-z0-9_-])(gen-[A-Za-z0-9_-]+)/;

/**
 * True when text carries an API-key shape (`sk-…`, `sk-or-v1-…`, a bare
 * `v1-…`, or a `Bearer …` value) rather than a generation id. Used to
 * refuse retaining a bulk paste verbatim (never log/render the match),
 * as the segment guard in `extractGenerationId`, and — glued forms
 * included — to refuse a credential tail joined onto a `gen-…` fragment.
 */
const CREDENTIAL_SHAPE = /(?:^|[^A-Za-z0-9_-])(?:sk-[A-Za-z0-9_-]{8,}|v1-[A-Za-z0-9_-]{8,})/i;

const GLUED_CREDENTIAL_SHAPE = /(?:sk|v1)-[A-Za-z0-9_-]{8,}/i;

export function looksLikeCredential(text: string): boolean {
  return (
    CREDENTIAL_SHAPE.test(text) ||
    GLUED_CREDENTIAL_SHAPE.test(text) ||
    /(?:^|\s)Bearer\s+\S+/i.test(text)
  );
}

/**
 * True when gluing newline continuation `seg` onto `buffer` would glue a
 * credential onto it: hyphen-led continuations defeat the anchored shape,
 * a credential wrapped within its first 8 tail chars defeats the `{8,}`
 * bound, and a marker completed only by the join defeats both — so test
 * the stripped segment and the buffer-tail-plus-segment junction.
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
 * Truncates a `gen-…` candidate at the first credential tail (`sk-`/`v1-`)
 * in its id tail, trimming a leftover separator; `null` when nothing
 * id-shaped remains. Applied to every candidate `extractGenerationId`
 * returns, so no path hands the caller a glued secret.
 */
function truncateAtCredentialTail(candidate: string): string | null {
  if (!candidate.startsWith('gen-')) return candidate;
  const marker = candidate.slice(4).match(/(?:sk|v1)-/i);
  if (!marker || marker.index === undefined) return candidate;
  const fragment = candidate.slice(0, 4 + marker.index).replace(/[-_]+$/, '');
  return /^gen-[A-Za-z0-9_-]+$/.test(fragment) ? fragment : null;
}

/**
 * Extracts the id from pasted text: anchored match on the raw input
 * (Logs URLs, prose), then — if that found only a fragment — strip all
 * whitespace and retry so a wrapped paste rejoins instead of truncating
 * at the break. `null` means no confident id; the caller shows the
 * format error. Every return is truncated at a credential tail.
 */
export function extractGenerationId(input: string): string | null {
  const match = input.match(GENERATION_ID_PATTERN);
  const raw = match?.[1] ?? null;
  if (!raw) {
    const stripped = input.replace(/\s+/g, '').match(GENERATION_ID_PATTERN)?.[1] ?? null;
    // Stripping rejoins a credential split across lines just as surely as
    // a wrapped id, so the stripped candidate gets the same truncation.
    return stripped ? truncateAtCredentialTail(stripped) : null;
  }
  // Extend the raw match only across whitespace runs containing a line
  // break (wrapped paste); a space after a complete id in prose never
  // joins. Once a continuation is consumed the candidate wins even if
  // prose follows on a later line (accepted tradeoff).
  let candidate = raw;
  let end = (match?.index ?? 0) + (match?.[0].length ?? raw.length);
  for (;;) {
    const ws = input.slice(end).match(/^\s+/);
    if (!ws || !ws[0].includes('\n')) break;
    const segStart = end + ws[0].length;
    const seg = input.slice(segStart).match(/^[A-Za-z0-9_-]+/)?.[0];
    if (!seg) break;
    // A credential continuation is not a wrapped id fragment: stop before
    // gluing it (the fragment fetched instead merely 404s). The glued
    // candidate would not trip the anchored shape — its boundary is gone.
    if (looksLikeCredential(seg) || isCredentialContinuation(candidate, seg)) break;
    candidate += seg;
    end = segStart + seg.length;
  }
  // Belt-and-braces: a single glued token (`gen-ab-sk-…`) reaches here
  // without the loop, so truncate at the credential marker on every path.
  return truncateAtCredentialTail(candidate);
}
