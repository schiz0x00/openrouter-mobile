/**
 * Zod schemas for the OpenRouter v1 API.
 *
 * Two rules govern this file:
 *
 * 1. **Never be stricter than the wire format.** OpenRouter ships
 *    `x-speakeasy-unknown-values: allow` on several enums and adds fields
 *    regularly, so objects are `loose()` and every field the spec marks
 *    "required but nullable" is modelled as nullable rather than optional.
 * 2. **Never be looser than the wire format either.** Money and token counts
 *    are the app's core numbers; a string where a number belongs is coerced and
 *    anything genuinely unparseable becomes `null` instead of `NaN` propagating
 *    into a total.
 */

import { z } from 'zod';
import { DISPLAY_CONTROL_RE, isDisplayStrippedCodePoint } from '../format/display';

/* ------------------------------------------------------------------ utils -- */

/**
 * Accepts a JSON number, or a numeric string (OpenRouter sends some as
 * strings). Any other type — a boolean `usage`, an object `limit` — is drift
 * in a display quantity and becomes `null` (unavailable) instead of failing
 * the whole record: one malformed field must not take down an Activity
 * rollup row beside good spend figures, let alone the whole `/key` payload
 * the app uses to discover which credential class it holds.
 */
const numeric = z
  .unknown()
  .nullish()
  .transform((v) => {
    if (typeof v !== 'number' && typeof v !== 'string') return null;
    // Trim first, mirroring `readNumber` in `lib/analytics/rows.ts`:
    // `Number(' ')` is a finite 0, so a whitespace-only cell would otherwise
    // coerce to a confident zero instead of unavailable (null). Genuine
    // padded values stay valid (' 1.25 ' → 1.25, ' 0 ' → 0).
    const s = typeof v === 'string' ? v.trim() : v;
    if (s === '') return null;
    const n = typeof s === 'number' ? s : Number(s);
    return Number.isFinite(n) ? n : null;
  });

/**
 * A quantity the spec marks *required and numeric* — `metadata.row_count`, a
 * free-tier quota's `limit`, an override's `min_prompt_tokens`.
 *
 * Unlike `numeric` this does not invent a 0 for a value it could not read. A
 * block that reports "2 rows" as a non-number is malformed, and rendering it as
 * zero rows would make a truncated response look like an empty account — the
 * one failure the "unavailable is not zero" rule exists to prevent.
 */
const numericRequired = z.union([z.number(), z.string()]).transform((v, ctx) => {
  // Trim first (see `numeric`): a blank/whitespace-only string is a parse
  // failure here, not a 0, and `Number(s)` below reads the trimmed value so
  // padded numbers like ' 1.25 ' still parse.
  const s = typeof v === 'string' ? v.trim() : v;
  const n = typeof s === 'number' ? s : Number(s);
  if (s === '' || !Number.isFinite(n)) {
    ctx.addIssue({ code: 'custom', message: 'Expected a number' });
    return z.NEVER;
  }
  return n;
});

/**
 * A count (requests, tokens, media, fetches): like `numeric`, unparseable
 * degrades to `null` (unavailable) — but a count is never negative or
 * fractional, so anything else becomes `null` too instead of rendering
 * impossible figures (`-5 tokens`, tiles that do not sum to their total).
 * `'12.0'` parses to the integer 12 and stays; money fields keep plain
 * `numeric` so legitimate negative refunds survive.
 */
const count = numeric.transform((v) => (v !== null && Number.isInteger(v) && v >= 0 ? v : null));

/**
 * A non-negative quantity where fractions are legitimate — durations
 * (`latency`, `first_byte_time`, `generation_time`, `moderation_latency`),
 * `cache_discount` and `upstream_inference_cost`: like `count`, a negative
 * value is impossible on the wire and degrades to `null` (unavailable, so
 * the screen's "Not reported" applies) instead of rendering as a fact
 * (`-1.2 s`, `-$5.00` discounted). Money that can genuinely be negative
 * (refunds in `total_cost`/`usage`) keeps plain `numeric`.
 */
const nonNegativeNumeric = numeric.transform((v) => (v !== null && v >= 0 ? v : null));

/**
 * A required non-negative integer count (`assigned_count`): like
 * `totalCount`'s rule, but as a parse *failure* — these schemas answer a
 * mutation, so a malformed count must error and roll back rather than fold
 * a negative/fractional delta into the cached tallies. String values must
 * be plain decimal (`'0x10'` is not a count).
 */
const nonNegativeIntRequired = z.union([z.number(), z.string()]).transform((v, ctx) => {
  const s = typeof v === 'string' ? v.trim() : v;
  const n = typeof s === 'number' ? s : Number(s);
  const isDecimalString = typeof s !== 'string' || /^-?\d+(?:\.\d+)?$/.test(s);
  if (s === '' || !isDecimalString || !Number.isInteger(n) || n < 0) {
    ctx.addIssue({ code: 'custom', message: 'Expected a non-negative integer' });
    return z.NEVER;
  }
  return n;
});

const nullableString = z.string().nullable().optional();

/**
 * Display-string sanitisation, mirroring `readString` in
 * `lib/analytics/rows.ts` (`PROSE_STRIP_RE` / `sanitiseCellText`): strip
 * C0/C1 controls, the bidi marks/overrides/isolates (U+200E/U+200F,
 * U+202A-U+202E, U+2066-U+2069, U+FEFF, U+061C), the line/paragraph
 * separators U+2028/U+2029, and the zero-display
 * spoofers (U+00AD, U+034F, U+115F, U+1160, U+17B4-U+17B5, U+180E, U+200B,
 * U+2060-U+2069, U+20D0-U+20FF, U+3164, U+FFA0, U+FFF9-U+FFFB and the
 * Unicode tags U+E0001, U+E0020-U+E007F) that let a workspace/org-admin-
 * crafted name visually reorder or spoof the text beside it on a member's
 * screen, trim, and cap at 256 code points so a megabyte name cannot jank
 * the screens and accessibility labels it flows into. The strip class
 * itself is the shared table in `lib/format/display` (imported above, and
 * also used by the vault sanitiser, so the boundaries cannot drift).
 */
/**
 * The prose variant of the shared display class: identical except U+0009
 * (tab) and U+000A (newline) survive, so a multi-line description keeps its
 * line breaks and indentation while every spoofing/format code point is
 * still stripped — including the line/paragraph separators U+2028/U+2029,
 * which are not U+000A and do not survive (see `proseStrOrNull`). Exported for the model screen's
 * render-side strip (`src/app/model/[id].tsx`), so the screen and this
 * boundary share one prose class instead of hand-mirrored copies.
 */
export const PROSE_DISPLAY_CONTROL_RE =
  /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00AD\u034F\u061C\u115F\u1160\u17B4-\u17B5\u180E\u200B\u200E\u200F\u2028\u2029\u202A-\u202E\u2060-\u2069\u20D0-\u20FF\u3164\uFEFF\uFFA0\uFFF9-\uFFFB\u{E0001}\u{E0020}-\u{E007F}]/gu;
const WHITESPACE_CP_RE = /^\s$/u;

/** Mirrors `PROSE_DISPLAY_CONTROL_RE`: the display class minus tab/newline. */
function isProseStrippedCodePoint(cp: number): boolean {
  return cp !== 0x09 && cp !== 0x0a && isDisplayStrippedCodePoint(cp);
}

/**
 * Strips invisibles, trims, and caps at `maxCodePoints` — without ever
 * materialising the whole value as a code-point array. A value of at most
 * `maxCodePoints` code units cannot exceed the cap after stripping, so the
 * short path is a plain replace+trim. Longer values are scanned code point
 * by code point and the scan stops once the cap is kept: O(n) time to the
 * cap but O(cap) memory, where the old `[...stripped]` allocated a
 * multi-million-entry array for an oversized (up to the 16 MB body
 * ceiling) string on every parse. A truncated result keeps the
 * slice-after-trim shape (a space straddling the cap stays); only a fully
 * scanned result is end-trimmed — the same shape as `sanitiseCellText`.
 */
function sanitizeBoundedStringWithStrip(
  value: string,
  maxCodePoints: number,
  stripRe: RegExp,
  isStripped: (cp: number) => boolean
): string {
  if (value.length <= maxCodePoints) {
    return value.replace(stripRe, '').trim();
  }
  let out = '';
  let count = 0;
  // Whitespace is held back until a non-whitespace code point follows:
  // trailing whitespace is then dropped (the old trim-then-slice shape)
  // instead of filling the cap, while an internal run straddling the cap
  // still truncates mid-run. Only the first `maxCodePoints` of a run are
  // buffered — anything beyond the cap can never be kept.
  let pendingWs = '';
  let truncated = false;
  for (const cp of value) {
    if (isStripped(cp.codePointAt(0)!)) continue;
    if (WHITESPACE_CP_RE.test(cp)) {
      if (count > 0 && pendingWs.length < maxCodePoints) pendingWs += cp;
      continue;
    }
    for (const ws of pendingWs) {
      if (count >= maxCodePoints) {
        truncated = true;
        break;
      }
      out += ws;
      count += 1;
    }
    pendingWs = '';
    if (truncated || count >= maxCodePoints) {
      truncated = true;
      break;
    }
    out += cp;
    count += 1;
  }
  return out;
}

/** Single-line display strip (controls including tab/newline removed). */
function sanitizeBoundedString(value: string, maxCodePoints: number): string {
  return sanitizeBoundedStringWithStrip(
    value,
    maxCodePoints,
    DISPLAY_CONTROL_RE,
    isDisplayStrippedCodePoint
  );
}

/** Prose strip: tab/newline preserved, everything else in the class removed. */
function sanitizeBoundedProseString(value: string, maxCodePoints: number): string {
  return sanitizeBoundedStringWithStrip(
    value,
    maxCodePoints,
    PROSE_DISPLAY_CONTROL_RE,
    isProseStrippedCodePoint
  );
}

function sanitizeDisplayString(value: string): string {
  return sanitizeBoundedString(value, 256);
}

/**
 * A machine string (`id`s, urls, hashes, dates) at the schema boundary.
 *
 * `''` becomes `null` — an empty id must never reach a client to key
 * dedupe, selection or a `??` fallback at nothing (the member/workspace id
 * transforms already trim blanks to null; this is the same line for every
 * other id-shaped field). Controls/BiDi/format characters are stripped
 * and the value trimmed and capped at 4096 code points with the bounded
 * scan above, so one oversized or spoofed machine string cannot be
 * retained whole in cache or screen state. The cap is far above any real
 * id/url/hash; long prose bodies do not use this producer (see
 * `proseStrOrNull`, which has its own prose-preserving bound, and the
 * generation-content fields, which stay verbatim).
 */
const MACHINE_STRING_MAX_CODEPOINTS = 4096;
const strOrNull = nullableString.transform((v) => {
  if (v === null || v === undefined) return v;
  const sanitized = sanitizeBoundedString(v, MACHINE_STRING_MAX_CODEPOINTS);
  return sanitized === '' ? null : sanitized;
});

/**
 * A long prose string (`model.description`): vendor descriptions are
 * routinely six-plus lines, so the single-line display strip and the
 * 256-point display cap must not flatten them — but the value is still
 * sanitised at the boundary. The prose strip removes the display-control
 * class above except tab/newline (line breaks and indentation survive),
 * the result is trimmed and capped at 8192 code points with the bounded
 * scan, and a value that is nothing but controls/whitespace becomes
 * `null`, like `strOrNull`. Without the cap/strip a multi-megabyte
 * description was retained whole (and re-parsed) in the persisted
 * catalog; the model screen already strips+caps at render, so this only
 * bounds retention without changing what renders for real descriptions.
 * Explicit `null` stays `null` and a missing field stays `undefined`.
 */
const PROSE_STRING_MAX_CODEPOINTS = 8192;
const proseStrOrNull = nullableString.transform((v) => {
  if (v === null || v === undefined) return v;
  const sanitized = sanitizeBoundedProseString(v, PROSE_STRING_MAX_CODEPOINTS);
  return sanitized === '' ? null : sanitized;
});

/**
 * The generation-id rule, shared by the generation schema below, the
 * generation detail screen and the Activity lookup so the bound and shape
 * cannot drift between them: `gen-` plus the URL-safe tail, at most
 * {@link GENERATION_ID_MAX_LENGTH} characters after trimming.
 */
export const GENERATION_ID_MAX_LENGTH = 128;
const GENERATION_ID_RE = /^gen-[A-Za-z0-9_-]+$/;

/** The trimmed id when `value` is a generation id, otherwise `null`. */
export function validGenerationId(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 &&
    trimmed.length <= GENERATION_ID_MAX_LENGTH &&
    GENERATION_ID_RE.test(trimmed)
    ? trimmed
    : null;
}

/** A required generation id: trimmed, and rejected unless it is one. */
const generationIdSchema = z.string().transform((v, ctx) => {
  const valid = validGenerationId(v);
  if (valid === null) {
    ctx.addIssue({ code: 'custom', message: 'Expected a generation id' });
    return z.NEVER;
  }
  return valid;
});

/**
 * Whether a string is well-formed UTF-16 (no unpaired surrogates) — the
 * same rejection `isCatalogModelId` in the Models tab applies, mirrored
 * here so this schema boundary drops lone-surrogate ids outright. Such
 * an id passes every character-class check below, then throws
 * `URIError: URI malformed` the first time anything percent-encodes it
 * (detail href, page URL), i.e. it persisted as an untappable row.
 * `String.prototype.isWellFormed` (ES2024) where the engine has it, with
 * a surrogate-pair scan as the fallback for older Hermes.
 */
function isWellFormedString(value: string): boolean {
  const candidate = value as string & { isWellFormed?: () => boolean };
  if (typeof candidate.isWellFormed === 'function') return candidate.isWellFormed();
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/**
 * Whether a model id is safe to fetch with, echo, copy and build URLs
 * from — an exact mirror of `isSafeIdentifier` in `./openrouter` (bounded
 * length, no whitespace/control/BiDi/format characters, backslash/`%`/`#`/
 * `?`, no ill-formed (lone-surrogate) strings, and no empty or dot
 * segments). Duplicated rather than imported:
 * `openrouter.ts` imports this module, so importing back would be a cycle.
 * Keep the two in agreement when either changes.
 */
function isSafeModelIdentifier(value: string): boolean {
  if (!value || value.length > 256) return false;
  if (!isWellFormedString(value)) return false;
  if (/[\s\u0000-\u001F\u007F\u061C\u200B-\u200F\u202A-\u202E\u2060-\u206F\\%#?]/.test(value)) {
    return false;
  }
  return value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/**
 * A required model id: trimmed, and rejected unless it is a safe
 * identifier. In the public catalog one unsafe row now drops alone
 * (`isolateRows`) instead of reaching every future clipboard/URL sink
 * verbatim; on the detail route the model screen keeps its own
 * `isSafeIdentifier` fallback for data that bypasses this schema.
 */
const modelIdSchema = z.string().transform((v, ctx) => {
  const trimmed = v.trim();
  if (!isSafeModelIdentifier(trimmed)) {
    ctx.addIssue({ code: 'custom', message: 'Expected a safe model id' });
    return z.NEVER;
  }
  return trimmed;
});

/**
 * A display-name field (`name`, `provider_name`, `tag`, key `label`, member
 * names, …) at the schema boundary.
 *
 * The raw nullable string admits `''`, which slips through `??` fallbacks
 * consumers write — a blank provider title, an empty React key, a tappable
 * copy of nothing (the model screen's `toProviderRow` already trims locally;
 * this moves that guard to the boundary so every consumer gets it). The
 * value is sanitised (controls/bidi stripped, capped — see
 * `sanitizeDisplayString`), and a value that is nothing but whitespace
 * becomes `undefined` — *unsaid*, exactly like a missing field — while an
 * explicit `null` stays `null`, so "server said none" and "blank cell"
 * remain distinguishable for the fields that already draw that line.
 */
const trimmedStrOrNull = nullableString.transform((v) => {
  if (v === null || v === undefined) return v;
  const sanitized = sanitizeDisplayString(v);
  return sanitized === '' ? undefined : sanitized;
});

/**
 * A required display string (`workspace.name`, `guardrail.name`) whose
 * output type must stay `string`. A blank, missing or null name becomes
 * `'Untitled'` — a visible placeholder — rather than a blank card title with
 * no fallback, and rather than failing the whole list over a cosmetic field.
 * A genuinely malformed type (an object where a name belongs) still fails:
 * that is a wrong record, not a blank one.
 */
const displayRequiredString = z
  .union([z.string(), z.number()])
  .nullish()
  .transform((v) => {
    if (v === null || v === undefined) return 'Untitled';
    const sanitized = sanitizeDisplayString(String(v));
    return sanitized === '' ? 'Untitled' : sanitized;
  });

/**
 * A required machine slug (`provider.slug`, frontend-provider `slug`) that
 * keys icon/name maps. Trimmed and control-stripped like a display string,
 * but a blank slug fails the row so `isolateRows` drops it alone instead of
 * keying maps at `''`.
 */
const requiredSlug = z.string().transform((v, ctx) => {
  const sanitized = sanitizeDisplayString(v);
  if (sanitized === '') {
    ctx.addIssue({ code: 'custom', message: 'Expected a non-empty slug' });
    return z.NEVER;
  }
  return sanitized;
});

/**
 * A required machine id (`byok.id`, `guardrail.id`, assignment `key_hash` /
 * `user_id`): numeric ids coerce to string (the `workspaceId` pattern, so
 * one numeric id cannot fail a whole list), and a blank id *fails* — an
 * empty id keys FlatList rows at `''`, bleeding row-local state, and turns
 * actions into degenerate `PATCH /byok/` / `DELETE /guardrails/` calls.
 * Whole-list parse failure is the honest outcome here, consistent with the
 * strictness rationale for security-relevant lists (see `isolateRows`): a
 * malformed policy row must never be silently dropped.
 */
const requiredId = z.union([z.string(), z.number()]).transform((v, ctx) => {
  if (typeof v === 'number' && !Number.isFinite(v)) {
    ctx.addIssue({ code: 'custom', message: 'Expected a finite id' });
    return z.NEVER;
  }
  const s = String(v).trim();
  if (s === '') {
    ctx.addIssue({ code: 'custom', message: 'Expected a non-empty id' });
    return z.NEVER;
  }
  return s;
});

/**
 * A nullable string that degrades to `null` (unavailable) instead of failing
 * its record when the server drifts its type — one numeric `model` in an
 * Activity row must not fail the rollup beside it.
 */
const softStrOrNull = z.string().nullish().catch(null);

/**
 * The fail-soft version of `trimmedStrOrNull`: a drifted type degrades to
 * `null`, a blank/whitespace-only value to `undefined` (unsaid), and a
 * real value is stripped of controls/BiDi/format characters, trimmed and
 * capped at 256 code points. Used for the single-line text/metadata
 * fields of `/activity` and `/generation` records, whose consumers
 * (summaries, chips, the debug summary) read them raw — unlike the
 * generation-content bodies, which stay on verbatim `softStrOrNull`.
 */
const softDisplayStrOrNull = trimmedStrOrNull.catch(null);

/**
 * The fail-soft version of `strOrNull` (the 4096-code-point machine cap):
 * a drifted type degrades to `null`, a blank/whitespace-only value to
 * `null`, and a real value is stripped of controls/BiDi/format characters,
 * trimmed and capped at {@link MACHINE_STRING_MAX_CODEPOINTS} instead of
 * the 256-point display cap. Used for the generation record's verbatim
 * routing identifiers (`upstream_id`, `user_agent`, `http_referer`,
 * `request_id`, and the stacked workspace/session/external-user/cache
 * fields beside them): the generation screen renders those stacked and
 * selectable with an honest clipped note, so a 256-point schema cap would
 * silently destroy the tail before render and present the slice as the
 * complete copyable value. The 4096 cap still bounds what one record
 * retains.
 */
const softMachineStrOrNull = strOrNull.catch(null);

/**
 * A list `total_count`, sanitised at the schema layer.
 *
 * The walkers in `openrouter.ts` already run the parsed total through
 * `sanitizeTotalCount`; doing it here too means *every* consumer of these
 * schemas is protected, not only those boundaries. A total is only usable
 * as a roster size when it is a finite, non-negative integer — anything
 * else (negative, fractional, unparseable, unreported) is "unknown total"
 * (`null`), never a guessed figure and never a failing parse: the rows
 * beside it are still true.
 */
const totalCount = numeric.transform((v) =>
  v !== null && Number.isInteger(v) && v >= 0 ? v : null
);

/**
 * Normalise a server string list: keep strings only, sanitise each (trim,
 * control-strip, cap), drop blanks, and dedupe preserving order. A blank
 * element is not a capability — `modalities: ['']` used to render a blank
 * "Input: " row while also suppressing the honest "not stated" fallback
 * (the array's length was > 0), `utc_days` with six real days plus one blank
 * falsely claimed "Every day", and undeduped values rendered as
 * "text, text". `[]` stays `[]`: an empty list is still distinct from the
 * `null` "server said nothing" the caller maps.
 */
function normalizeStringList(v: unknown, max?: number): string[] | null {
  if (v === null || v === undefined) return null;
  if (!Array.isArray(v)) return null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const x of v) {
    if (typeof x !== 'string') continue;
    const s = sanitizeDisplayString(x);
    if (s === '' || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (max !== undefined && out.length >= max) break;
  }
  return out;
}

/** Fail-soft string array: non-strings filtered, non-arrays become null. */
const softStringArray = z.unknown().transform((v): string[] | null => normalizeStringList(v));

/**
 * A fail-soft string array with a length bound, for the display lists the
 * server enumerates without limit (`supported_parameters`,
 * `supported_efforts`). The model screen already dedupes and renders at
 * most 24 capability chips; bounding the parsed value to the same 24 here
 * stops an unbounded (or hostile) array from being retained whole in the
 * on-disk public catalog and in memory, while the fail-soft filter above
 * still applies — truncation, never a dropped row.
 */
const BOUNDED_STRING_LIST_MAX = 24;
const boundedSoftStringArray = z
  .unknown()
  .transform((v): string[] | null => normalizeStringList(v, BOUNDED_STRING_LIST_MAX));

/**
 * A containment list (`allowed_models`, `allowed_api_key_hashes`, the
 * guardrail allow/ignore lists, `disabled_server_tools`, …) sanitised
 * per-entry at the schema boundary, like every other displayed string:
 * each entry is stripped of controls/BiDi/format spoofers, trimmed and
 * capped at 256 code points (via `sanitizeDisplayString`) because the full
 * lists are joined into accessibility labels and rendered on expand — a
 * crafted entry must not reorder the sentence beside it on a security
 * screen, nor be retained unbounded in the query cache.
 *
 * Deliberately NOT `normalizeStringList`/`softStringArray`: that helper
 * dedupes and drops blank/non-string entries, which would corrupt the
 * displayed count and the null-vs-`[]` line (null inherits the default,
 * `[]` permits nothing). This schema preserves array length (blank-after-
 * sanitising entries stay as `''` in place) and the caller keeps
 * `.nullish()`, so null stays null, missing stays undefined and `[]` stays
 * `[]`. Non-string entries still fail strictly, as before.
 */
const sanitizedContainmentList = z.array(z.string().transform((v) => sanitizeDisplayString(v)));

/**
 * Secret-shaped field detection for `looseObject` passthrough records.
 *
 * A field whose name (lowercased, separators stripped, trailing digits
 * dropped) ends in a credential suffix — `key`, `keys`, `keyvalue`,
 * `secret(s)`, `token(s)`, `password`, `passwd`, `pwd`, `pass`,
 * `credential(s)`, `plaintext`, `payload`, `raw`, `data`, `values` —
 * or is exactly `bearer`/`auth`/`value`/`values`/`authorization`/
 * `proxyauthorization`/`cookie`/`setcookie`,
 * must never ride a parsed record into the query cache, optimistic
 * copies or screen state. An exact-match denylist was bypassed by
 * `api_keys`, `key_value`, `upstream_key`, `provider_api_key`, and the
 * `*_data`/`*_payload`/`*_raw`/plural-`values` family (`key_data`,
 * `secret_payload`, `token_data`, `key_raw`) matched neither rule;
 * the suffix rule catches the whole family. There is deliberately NO
 * `hash` substring exemption: `{key_hash: '<plaintext>'}` retained
 * verbatim under that exemption, while the declared hash fields
 * (`hash`, `key_hash`, `allowed_api_key_hashes`) are already protected
 * at the record root by each schema's `knownKeys`, so the exemption
 * only ever shielded UNKNOWN nested fields. Collateral like `monkey`
 * (ends in `key`) is accepted on credential/account records: dropping
 * an unknown field is the safe direction there.
 */
function isSecretShapedField(name: string): boolean {
  // Trailing-digit normalisation first: `key1`, `secrets2`, `auth_token_2`
  // and `password3` defeated every suffix/stem rule below while carrying
  // exactly the same material as their digit-free forms. Stripping the
  // trailing digits lets the existing rules catch the whole family; a
  // benign digit-suffixed name (`sha256` → `sha`, `oauth2` → `oauth`)
  // still matches nothing.
  const n = name
    .toLowerCase()
    .replace(/[-_\s]/g, '')
    .replace(/\d+$/, '');
  // Canonical credential carriers match neither the suffix rule nor the
  // stem rule: a raw `Authorization: Bearer …`, a `Cookie`/`Set-Cookie`
  // session value, or a `Proxy-Authorization` header parked under those
  // names on a loose record is key material by name alone.
  if (
    n === 'bearer' ||
    n === 'auth' ||
    n === 'value' ||
    n === 'values' ||
    n === 'authorization' ||
    n === 'proxyauthorization' ||
    n === 'cookie' ||
    n === 'setcookie'
  ) {
    return true;
  }
  // The `hash` family with a secret stem: `keyhash`/`key_hash` carrying
  // plaintext was retained under the old substring exemption. Declared
  // hash fields survive via the record-root `knownKeys` exemption in the
  // strip; anywhere else a secret stem + `hash` is key material's hiding
  // place. A bare `hash` (the canonical public-hash name) and benign
  // containers (`metadata`) are not secret-shaped by name.
  if (
    n.includes('hash') &&
    /(key|secret|token|password|passwd|passphrase|pwd|pass|credential|auth|bearer|plaintext|api)/.test(
      n
    )
  ) {
    return true;
  }
  // Note: no bare `data` suffix — `metadata` is a benign container these
  // records legitimately carry; `*_data` is caught by the stem rule below.
  // `pwd`/`pass` are included as suffixes (`user_pwd`, `db_pass`): a
  // password under a short alias is still a password. Collateral on
  // unknown nested fields (e.g. a benign `compass`) is the accepted
  // safe direction on credential-adjacent records.
  if (
    /(?:keys|key|secrets|secret|tokens|token|passwords|password|passwd|passphrase|pwd|pass|credentials|credential|plaintext|payloads|payload|raw|values)$/.test(
      n
    )
  ) {
    return true;
  }
  // The `*_value` / `*_material` / `*_data` / `*_payload` / `*_raw`
  // families: `token_value`, `secretValue`, `key_material`,
  // `key_data`, `secret_payload` normalise to `tokenvalue`/`keymaterial`/
  // `keydata`/`secretpayload`, matching neither rule above (the `data`/
  // `payload`/`raw`/`values` suffixes above already catch the last three,
  // and this stem check covers `value(s)`/`material`). A secret-shaped
  // stem + such a suffix is key material by another name; a benign stem
  // (`somevalue`) is not.
  for (const suffix of ['value', 'values', 'material', 'data', 'payload', 'raw'] as const) {
    if (n.length > suffix.length && n.endsWith(suffix)) {
      const stem = n.slice(0, -suffix.length);
      if (
        /(key|secret|token|password|passwd|passphrase|pwd|pass|credential|auth|bearer|plaintext|api)/.test(
          stem
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Secret-shaped VALUES, whatever the field is named: a field called
 * `note` carrying `sk-or-v1-<secret>`, another provider's `sk-proj-…` /
 * `sk-ant-api03-…` key, or a `Bearer …` credential is
 * key material by value, not by name. Applied by the strip to every
 * non-exempt field (and to array elements, which are redacted to `''`
 * to keep indices) — declared root fields exempted via `knownKeys`
 * are exempt here too (the `/keys` record's own `hash` field can
 * legitimately carry an `sk-or-v1-…`-shaped value in fixtures and
 * masked labels, and a declared field's semantics are the schema's).
 */
const SECRET_VALUE_RE = /sk-(?:or-v1|[a-z]+)-[A-Za-z0-9_-]{8,}/i;

function isSecretShapedValue(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  if (SECRET_VALUE_RE.test(value)) return true;
  // Any whitespace run after `Bearer` (a tab-separated credential slipped
  // past the old space-only check): `\s+` on the trimmed-start value.
  return /^bearer\s+/i.test(value.trimStart());
}

/**
 * Depth cap for the secret strip below. `JSON.parse` accepts ~30k-deep
 * nesting; a recursive strip throws `RangeError` long before that, and
 * Zod propagates a transform throw straight out of `safeParse` (a raw
 * non-`ApiError` escapes `requestTyped`). The strip is therefore
 * iterative with an explicit stack, and subtrees beyond this depth —
 * unknown extras by definition — are replaced with `{}`.
 */
const SECRET_STRIP_MAX_DEPTH = 64;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Delete secret-shaped fields from a parsed `looseObject` record,
 * descending into plain objects and arrays — a shallow top-level strip
 * left `{metadata: {api_key: …}}` retained whole. Applied to the account
 * records the server could otherwise use to park plaintext key material
 * in client state.
 *
 * `knownKeys` exempts the record's own declared fields at the top level
 * only: `is_management_key` / `is_provisioning_key` normalise to names
 * ending in `key`, and stripping them broke the Management chip. Nested
 * objects get no exemption by default — a secret-shaped field anywhere
 * below the record root is unknown by definition and is dropped.
 *
 * `nestedKnownKeys` is the opt-in exception for records whose DECLARED
 * nested schema fields are themselves secret-shaped by name (the public
 * catalog's pricing overrides: `min_prompt_tokens` normalises to a name
 * ending in `tokens`). It exempts only the NAME check below the root —
 * the secret VALUE check (`sk-…`/`Bearer …`) still applies to those
 * fields, so a declared numeric count survives while a key-shaped string
 * parked under the same name in an unknown record is still dropped.
 * Callers that pass it must list every declared nested field name.
 */
function stripSecretShapedFields(
  value: unknown,
  knownKeys?: ReadonlySet<string>,
  nestedKnownKeys?: ReadonlySet<string>
): unknown {
  if (!Array.isArray(value) && !isPlainRecord(value)) return value;
  const rootOut: unknown = Array.isArray(value) ? [] : {};
  const stack: {
    src: unknown[] | Record<string, unknown>;
    out: unknown[] | Record<string, unknown>;
    depth: number;
  }[] = [
    {
      src: value as unknown[] | Record<string, unknown>,
      out: rootOut as unknown[] | Record<string, unknown>,
      depth: 0,
    },
  ];
  const place = (
    out: unknown[] | Record<string, unknown>,
    key: string | number,
    child: unknown,
    depth: number
  ) => {
    // Array elements have no name to judge: a secret-shaped string
    // element is redacted to `''` (indices preserved) rather than kept.
    if (Array.isArray(out) && isSecretShapedValue(child)) {
      (out as unknown as Record<string, unknown>)[key] = '';
      return;
    }
    if (Array.isArray(child) || isPlainRecord(child)) {
      if (depth + 1 > SECRET_STRIP_MAX_DEPTH) {
        (out as Record<string, unknown>)[key] = {};
        return;
      }
      const childOut: unknown = Array.isArray(child) ? [] : {};
      (out as Record<string, unknown>)[key] = childOut;
      stack.push({
        src: child as unknown[] | Record<string, unknown>,
        out: childOut as unknown[] | Record<string, unknown>,
        depth: depth + 1,
      });
      return;
    }
    (out as Record<string, unknown>)[key] = child;
  };
  while (stack.length > 0) {
    const { src, out, depth } = stack.pop()!;
    if (Array.isArray(src)) {
      for (let i = 0; i < src.length; i += 1) place(out, i, src[i], depth);
    } else {
      for (const [k, v] of Object.entries(src)) {
        const exempt = depth === 0 && knownKeys !== undefined && knownKeys.has(k);
        const nestedNameExempt =
          depth > 0 && nestedKnownKeys !== undefined && nestedKnownKeys.has(k);
        if (!exempt && ((!nestedNameExempt && isSecretShapedField(k)) || isSecretShapedValue(v))) {
          continue;
        }
        place(out, k, v, depth);
      }
    }
  }
  return rootOut;
}

/**
 * Allowlist pick (the BYOK treatment): build the parsed record from
 * `knownKeys` ONLY, dropping every unknown field — secret-shaped or not
 * (`session`, `cookie`, `invite_url`, `token_value`, …). A suffix
 * denylist is whack-a-mole; on the PII-densest closed records (members,
 * workspaces, budgets) the safe direction is to keep exactly the fields
 * the schema declares and nothing else.
 */
function pickKnownFields(v: unknown, knownKeys: ReadonlySet<string>): unknown {
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (knownKeys.has(k)) out[k] = val;
  }
  return out;
}
const softBool = z.unknown().transform((v): boolean | null => {
  if (v === true || v === 'true') return true;
  if (v === false || v === 'false') return false;
  return null;
});

const envelope = <T extends z.ZodType>(inner: T) => z.looseObject({ data: inner });

/**
 * A **read-side** enum the server may extend.
 *
 * OpenRouter adds enum values without notice (a fourth data region, a new
 * builtin content filter, a `yearly` reset cadence), and a closed `z.enum`
 * lets one new value fail parsing of the *entire list* — the
 * containment-policy screen becomes a permanent parse error exactly when the
 * user needs it. So the read schema accepts any string and preserves the raw
 * value for display and echo-back, exactly as `limitResetSchema` already does
 * for `/key`.
 *
 * The output type deliberately stays the known-values union (the cast in the
 * transform): existing screens narrow at their edit/display boundary
 * (`asResetChoice`, the guardrail editor's region/builtin tables), and
 * keeping the union keeps those screens compiling unchanged through Wave 1.
 * The type is a shading of the truth — an unknown value rides through cast
 * to a union member it is not — so display code must render values verbatim
 * and never assume exhaustiveness, and write paths must narrow to the known
 * choices before sending (the write-input unions in `openrouter.ts` stay
 * narrow for exactly this reason). Non-string values still fail: a region
 * that arrives as a number is malformed, not merely new.
 */
function openReadEnum<const T extends readonly [string, ...string[]]>(values: T) {
  return z.union([z.enum(values), z.string()]).transform((v) => {
    // Known values are clean literals and pass verbatim (case included —
    // `Europe` stays `Europe`). UNKNOWN values are the ones that render
    // verbatim as chip labels/captions, so they alone go through the
    // display sanitiser: an unknown region carrying BiDi overrides or
    // newlines must not spoof the sentence beside it, nor be retained
    // unbounded in cache.
    if ((values as readonly string[]).includes(v)) return v as T[number];
    return sanitizeDisplayString(v) as T[number];
  });
}

/**
 * The reset cadences both budget reads accept — open to future values,
 * but normalised here and only here: `'Daily'`/`' daily '` must land on
 * the canonical `'daily'` key (the generic `openReadEnum` above stays
 * verbatim for regions/filters, whose case the server owns), and a
 * blank string reads as `'lifetime'`. Call sites keep `.nullish()`:
 * `null` (and a missing field) is the lifetime budget's wire form and
 * passes through untouched. Unknown cadences (e.g. `'yearly'`) survive
 * lowercased, cast to the known union exactly as `openReadEnum` shaded
 * them — display code must still render them verbatim, never assume
 * exhaustiveness. Workspaces also canonicalises defensively
 * (`canonicalCadence`), so old cached rows agree with fresh parses.
 */
const resetIntervalSchema = z.string().transform((v) => {
  const n = v.trim().toLowerCase();
  return (n === '' ? 'lifetime' : n) as 'daily' | 'weekly' | 'monthly';
});

/**
 * Per-row isolation for the **public catalog** lists (models, providers,
 * frontend providers, model endpoints, ZDR endpoints).
 *
 * One malformed model (or provider) row must drop that row, not the whole
 * catalog: the failure mode is proven — one row carrying an unexpected
 * `alias_target` shape once took down all 458 models. Deliberately *only*
 * for models/providers: a guardrail, workspace or BYOK row that fails to
 * parse is a security-relevant record, and silently dropping it would hide a
 * policy the account believes is in force, so those lists stay strict. A
 * non-array `data` still fails — that is a wrong envelope, not a bad row —
 * and so does a non-empty array in which EVERY row fails: that is total
 * server shape drift, and reporting it as an empty catalog would be a fake
 * "nothing here" no refresh can cure.
 */
function isolateRows<T extends z.ZodType>(rowSchema: T) {
  return z.array(z.unknown()).transform((rows, ctx) => {
    const kept: z.infer<T>[] = [];
    for (const row of rows) {
      const parsed = rowSchema.safeParse(row);
      if (parsed.success) kept.push(parsed.data);
    }
    // Total shape drift is NOT an empty list. When every row fails (a
    // renamed pricing/date field server-side) succeeding with `[]` renders
    // a fake "no models"/"no activity" that pull-to-refresh cannot fix and
    // that the disk cache then re-validates as a legitimate empty catalog.
    // A non-empty wire array with zero survivors is a parse error instead;
    // a genuinely empty wire array still parses as `[]`, and the
    // `.catch(null)` call sites (endpoints, provider_responses) still
    // swallow this failure to null exactly as before.
    if (rows.length > 0 && kept.length === 0) {
      ctx.addIssue({
        code: 'custom',
        message: 'Every row failed to parse (server shape drift?)',
      });
      return z.NEVER;
    }
    return kept;
  });
}

/* ------------------------------------------------------- GET /api/v1/key -- */

/**
 * `limit_reset` is an OPEN string on the wire, not a closed enum. The spec
 * declares `{"type":["string","null"]}` for the read routes and puts
 * `x-speakeasy-unknown-values: allow` on the write enum, so a fourth cadence
 * ("yearly", say) would make a closed `z.enum` fail the *entire* `/key` and
 * `/generation` response — and because `/key` is how the app discovers which
 * credential class it holds, that locks every screen out until an update.
 *
 * Deliberately not `.catch(undefined)`: `undefined` here means "never resets",
 * so swallowing an unknown cadence would render a spend cap as "Never".
 * Unknown values are narrowed at the display/edit boundary instead
 * (`asResetChoice` in `app/key/[hash].tsx`) and surfaced verbatim alongside it.
 */
export const limitResetSchema = z
  .string()
  .nullish()
  .transform((v) => {
    if (v === null || v === undefined) return v;
    // Sanitise like every other displayed string (`trimmedStrOrNull`):
    // strip controls/BiDi/format spoofers and cap at 256 code points, so a
    // drifted/crafted cadence cannot be retained whole in cache or reorder
    // the sentence it renders into. Empty after stripping reads as `null`
    // (unsaid), never as a blank cadence. Known cadences pass unchanged.
    const sanitized = sanitizeDisplayString(v);
    return sanitized === '' ? null : sanitized;
  })
  .catch(null);

/**
 * The free-tier daily quota is display-only, but its `numericRequired`
 * fields used to fail the *whole* `/key` parse when one drifted (a missing
 * `remaining`, a blank string) — bricking connect/verify for a valid key.
 * The quota as a whole now degrades to `null` (unavailable) instead; the
 * `numericRequired` strictness inside still refuses to invent a 0 for a
 * figure that is present but unreadable when the quota is read on its own.
 */
export const freeModelQuotaSchema = z
  .looseObject({
    limit: numericRequired,
    used: numericRequired,
    remaining: numericRequired,
  })
  .nullish()
  .catch(null);

/**
 * `GET /api/v1/key` — the only key-introspection route a regular API key can
 * call. `is_management_key` replaced the deprecated `is_provisioning_key`; we
 * read the new name and never branch on the old alias.
 */
/**
 * Declared `/key` fields, exempt from the secret strip at the record root:
 * `is_management_key`/`is_provisioning_key` end in `key` and must survive.
 * `/key` seeds the parsed record straight into the query cache (the
 * credential probe), so a secret-shaped extra must never ride it there.
 */
const KEY_INFO_KNOWN_KEYS = new Set([
  'label',
  'limit',
  'limit_remaining',
  'limit_reset',
  'include_byok_in_limit',
  'usage',
  'usage_daily',
  'usage_weekly',
  'usage_monthly',
  'byok_usage',
  'byok_usage_daily',
  'byok_usage_weekly',
  'byok_usage_monthly',
  'is_free_tier',
  'is_management_key',
  'is_provisioning_key',
  'creator_user_id',
  'organization_id',
  'workspace_id',
  'allowed_data_regions',
  'free_model_daily_requests',
  'expires_at',
]);

export const keyInfoSchema = envelope(
  z
    .looseObject({
      // Sanitised display string: a blank/whitespace label becomes `undefined`
      // so the `info.label ?? maskSecret(secret)` fallback fires instead of
      // rendering a blank key name, and control/bidi characters in a crafted
      // label are stripped before it is persisted and displayed.
      label: trimmedStrOrNull,
      limit: numeric,
      limit_remaining: numeric,
      limit_reset: limitResetSchema,
      // Fail-soft booleans (`softBool`): a `'true'` string parses, any other
      // drift becomes null (unavailable) — never a failed `/key` parse. A null
      // `is_management_key` degrades the tier to regular, which is fail-closed
      // and preferable to bricking connect/verify over a display field.
      include_byok_in_limit: softBool.nullish(),
      usage: numeric,
      usage_daily: numeric,
      usage_weekly: numeric,
      usage_monthly: numeric,
      byok_usage: numeric,
      byok_usage_daily: numeric,
      byok_usage_weekly: numeric,
      byok_usage_monthly: numeric,
      is_free_tier: softBool.nullish(),
      is_management_key: softBool.nullish(),
      is_provisioning_key: softBool.nullish(),
      creator_user_id: strOrNull,
      organization_id: strOrNull,
      workspace_id: strOrNull,
      allowed_data_regions: softStringArray.nullish(),
      free_model_daily_requests: freeModelQuotaSchema,
      expires_at: softStrOrNull,
    })
    .transform((v) => stripSecretShapedFields(v, KEY_INFO_KNOWN_KEYS) as typeof v)
);

/* ---------------------------------------------------- GET /api/v1/credits -- */

/**
 * `GET /api/v1/credits` — management key only. `total_usage` is documented as
 * total credits *used*; the app treats it as a magnitude and never as a
 * negative, so that a sign change server-side cannot flip the UI.
 */
/** Declared credits fields — the allowlist the parsed record is picked to. */
const CREDITS_KNOWN_KEYS = new Set(['total_credits', 'total_usage']);

/**
 * Flat two-field record: allowlist-picked like the member/BYOK/workspace
 * records, so no unknown extra (an `api_key`/`token_value` a drifted or
 * hostile server parks on the credits payload) rides the parsed record
 * into cache or screen state — the denylist strip never covered it.
 */
export const creditsSchema = envelope(
  z
    .looseObject({
      total_credits: numeric,
      total_usage: numeric,
    })
    .transform((v) => pickKnownFields(v, CREDITS_KNOWN_KEYS) as typeof v)
);

/* ------------------------------------------------------------ /keys CRUD -- */

export const apiKeySchema = z.looseObject({
  hash: strOrNull,
  name: trimmedStrOrNull,
  label: trimmedStrOrNull,
  limit: numeric,
  limit_remaining: numeric,
  limit_reset: limitResetSchema,
  // There is no `include_usage` on this route. The flag is
  // `include_byok_in_limit`, and it is optional: a key that does not carry it
  // is *unspecified*, not "off". Declaring the field that does not exist is
  // what let a screen render a confident "Off" for a value nobody reported.
  usage: numeric,
  usage_daily: numeric,
  usage_weekly: numeric,
  usage_monthly: numeric,
  // Required on the `/keys` record, and distinct from the `usage*` above: this
  // is the spend served with the user's *own* upstream provider keys (BYOK).
  // `/key` reports the same four figures and the key detail screen already
  // renders the `usage*` set, so leaving these out is what made a BYOK-heavy
  // key read as if it had spent nothing.
  byok_usage: numeric,
  byok_usage_daily: numeric,
  byok_usage_weekly: numeric,
  byok_usage_monthly: numeric,
  is_free_tier: softBool.nullish(),
  is_provisioning_key: softBool.nullish(),
  is_management_key: softBool.nullish(),
  /** The real field name. There is no `blocked`; sending it is silently ignored. */
  disabled: softBool.nullish(),
  include_byok_in_limit: softBool.nullish(),
  external_user: strOrNull,
  creator_user_id: strOrNull,
  workspace_id: strOrNull,
  expires_at: softStrOrNull,
  created_at: strOrNull,
  updated_at: strOrNull,
});

/**
 * The `/keys` record is `looseObject`, and its sibling on `POST /keys` is the
 * raw secret — so any secret-shaped extra field the server (or a future API)
 * adds to the record would otherwise ride the parsed key into the list/one
 * caches and optimistic copies, violating "the raw key is never in state".
 * Recursively strip secret-shaped fields from the data record only; the
 * one-time `key` sibling on `createdApiKeySchema` is added after this
 * transform and therefore survives.
 */
/** Declared `/keys` fields, exempt from the secret strip at the record root. */
const API_KEY_KNOWN_KEYS = new Set([
  'hash',
  'name',
  'label',
  'limit',
  'limit_remaining',
  'limit_reset',
  'usage',
  'usage_daily',
  'usage_weekly',
  'usage_monthly',
  'byok_usage',
  'byok_usage_daily',
  'byok_usage_weekly',
  'byok_usage_monthly',
  'is_free_tier',
  'is_provisioning_key',
  'is_management_key',
  'disabled',
  'include_byok_in_limit',
  'external_user',
  'creator_user_id',
  'workspace_id',
  'expires_at',
  'created_at',
  'updated_at',
  // Public key hashes (not key material): exempt at the record root so
  // deleting the `hash` substring exemption from the denylist does not
  // drop this declared passthrough list — an UNKNOWN nested `*hash*`
  // field is still stripped.
  'allowed_api_key_hashes',
]);

const apiKeyRecordSchema = apiKeySchema.transform(
  (v) => stripSecretShapedFields(v, API_KEY_KNOWN_KEYS) as typeof v
);
export type ApiKeyRecord = z.infer<typeof apiKeyRecordSchema>;

export const apiKeyListSchema = envelope(z.array(apiKeyRecordSchema));

/**
 * The single-record envelope: `{"data": <key object>}`.
 *
 * `GET /keys/{hash}` and `PATCH /keys/{hash}` both answer this shape
 * (`[auth-keys-oauth §7.3, §7.4]`), while `/keys` answers
 * `{"data": [<key object>]}` and `POST /keys` answers `{"key": …, "data": {…}}`.
 * Four routes, three different wrappings around the *same* record — so the
 * single-record wrapper is its own schema rather than a reuse of the list one.
 * Validating `fetchApiKey`/`updateApiKey` against the bare `apiKeySchema` could
 * only ever succeed against a body OpenRouter does not send.
 */
export const apiKeyEnvelopeSchema = envelope(apiKeyRecordSchema);

/**
 * `POST /api/v1/keys` — the ONLY place a raw key is ever returned. The type
 * marks it so that `secret` cannot be logged or persisted by accident.
 *
 * The 201 body puts the secret at the **top level**, as a sibling of `data`:
 * `{"data": {…key record, NO `key` field…}, "key": "sk-or-v1-…"}` with
 * `required: ["data","key"]`. Reading it from inside `data` made every
 * successful create a parse error, which orphaned a live, write-only
 * credential the app could neither show nor revoke.
 *
 * The record is flattened out of the envelope so the screen keeps reading
 * `created.name` / `created.created_at` off one flat object, and so the field
 * list is not duplicated from `apiKeySchema` (which is the same record).
 */
export const createdApiKeySchema = z
  .looseObject({
    // Bounded like every other retained string (`strOrNull`'s 4096-code-
    // point cap): real keys are ~73 chars, and the 16 MB create-body cap
    // bounds but does not prevent a drifted/compromised multi-MB `key`
    // landing whole in mutation/component state, chunking, Text layout
    // and the clipboard. Never truncate silently — over-long is a parse
    // failure, which the create flow classifies ambiguous (the server may
    // already have minted the orphaned key; see `isAmbiguousCreateFailure`).
    key: z.string().min(1).max(4096),
    data: apiKeyRecordSchema,
  })
  .transform((res) => ({ ...res.data, key: res.key }));

/* -------------------------------------------------------- GET /activity -- */

/**
 * `GET /api/v1/activity` is a 30-completed-UTC-day rollup grouped by
 * (date × model × endpoint) — there is no per-request row and no pagination.
 * Management key required.
 */
/**
 * Per-field fail-soft, like the model display fields: a drifted type in one
 * column (`usage: true`, `model: 42`) degrades that field to null instead of
 * failing the whole rollup beside good spend rows. The numerics absorb
 * wrong-type drift inside `numeric` itself; the strings catch to null here.
 */
/** Declared activity fields — the allowlist the parsed row is picked to. */
const ACTIVITY_KNOWN_KEYS = new Set([
  'date',
  'model',
  'model_permaslug',
  'endpoint_id',
  'provider_name',
  'usage',
  'byok_usage_inference',
  'requests',
  'prompt_tokens',
  'completion_tokens',
  'reasoning_tokens',
  'workspace_id',
]);

/**
 * Flat rollup row: allowlist-picked (like credits above) instead of the
 * bare `looseObject` it was — a drifted/hostile `api_key`/`token_value`
 * extra on an activity row must not be retained whole in cache/screen
 * state. The row is flat (no nested records), so the top-level pick
 * loses nothing the recursive strip would have kept.
 */
export const activityItemSchema = z
  .looseObject({
    date: softDisplayStrOrNull,
    model: softDisplayStrOrNull,
    model_permaslug: softStrOrNull,
    endpoint_id: softStrOrNull,
    provider_name: trimmedStrOrNull.catch(null),
    usage: numeric,
    byok_usage_inference: numeric,
    // Counts, not money: negative/fractional values degrade to null (`count`).
    requests: count,
    prompt_tokens: count,
    completion_tokens: count,
    reasoning_tokens: count,
    workspace_id: softStrOrNull,
  })
  .transform((v) => pickKnownFields(v, ACTIVITY_KNOWN_KEYS) as typeof v);

/**
 * Per-row isolation on top of the per-field catches: a row that is not an
 * object at all drops alone rather than failing the rollup, while a row with
 * one drifted field survives with that field unavailable — spend rows are
 * never silently dropped for a cosmetic-field drift.
 */
export const activitySchema = envelope(isolateRows(activityItemSchema));

/* ---------------------------------------------------------- /analytics -- */

export const analyticsMetaSchema = envelope(
  z.looseObject({
    dimensions: z.array(z.looseObject({ name: z.string(), display_label: strOrNull })).nullish(),
    metrics: z
      .array(
        z.looseObject({
          name: z.string(),
          display_label: strOrNull,
          display_format: strOrNull,
          is_rate: z.boolean().nullish(),
        })
      )
      .nullish(),
    granularities: z.array(z.looseObject({ name: z.string(), display_label: strOrNull })).nullish(),
    operators: z.array(z.looseObject({ name: z.string(), value_type: strOrNull })).nullish(),
  })
);

/**
 * `POST /api/v1/analytics/query` returns dynamic columns: time buckets arrive
 * as `date__<unit>` (e.g. `date__day`) holding a full ISO timestamp, and
 * requested metrics/dimensions appear as siblings. Rows are therefore a
 * string-or-number map; `analyticsRow` below narrows one at read time.
 */
export const analyticsQuerySchema = z.looseObject({
  data: z.looseObject({
    // A row cell is declared as an unconstrained object by the spec, and the
    // values really do arrive as strings ("1.25") or numbers depending on the
    // metric. Narrowing at the edge is the wrong place: one unexpected cell
    // type would fail *every* analytics screen at once. `readNumber` /
    // `readString` in `lib/analytics/rows.ts` already coerce safely at read
    // time, which is the layer this file's own header says coercion belongs in.
    // Per-row isolated, mirroring `activitySchema`: one null/non-object
    // row in a partial response drops alone instead of failing the whole
    // parse and taking every Overview/Usage section into a deterministic
    // retry-forever ErrorState beside the good rows.
    data: isolateRows(z.record(z.string(), z.unknown())),
    metadata: z.looseObject({
      // Unused metadata, modelled nullable: no consumer reads either figure,
      // so a null (or a missing value) here must not kill analytics screens
      // whose rows are perfectly good.
      query_time_ms: numeric,
      row_count: numeric,
      // Optional metadata: a malformed flag drops to undefined, never the rows.
      truncated: z.boolean().nullish().catch(undefined),
    }),
    cachedAt: numeric,
    // Optional metadata, same reasoning as `truncated`.
    warnings: z.array(z.string()).nullish().catch(undefined),
  }),
});

/* -------------------------------------------------------------- /models -- */

/**
 * Per-token USD prices arrive as stringified decimals, and `-1` is used as a
 * sentinel for "not priced" (verified live: some models return
 * `{"prompt":"-1","completion":"-1"}`). `pricePerToken` normalises both.
 */
const priceString = z
  .unknown()
  .transform((v) => {
    // Only a number or a numeric string is a price. Anything else — an
    // object (`{amount: …}`), a boolean or an array — is drift in a
    // display-only field and becomes *unpriced* (null), never a coerced
    // figure: `Number(true)` is 1 and `Number([])` is 0, and both would
    // render as a confident wrong price instead of unavailable.
    if (typeof v !== 'string' && typeof v !== 'number') return null;
    // Trim first (see `numeric`): a whitespace-only price is *unpriced*
    // (null), not a $0 price; padded prices like ' 1.25 ' still parse.
    const s = typeof v === 'string' ? v.trim() : v;
    if (s === '') return null;
    const n = typeof s === 'number' ? s : Number(s);
    if (!Number.isFinite(n) || n < 0) return null;
    return n;
  })
  // Outermost nullish, as on `softStringArray`: a pricing block that omits
  // most fields (the common case) must parse with those fields undefined,
  // not fail zod's nonoptional check on the bare transform pipe.
  .nullish();

/**
 * A conditional price. Present on 80 of 464 live models, so ignoring it means
 * showing a long-context request at *half* its real price with no indication
 * that a different rate exists.
 *
 * **The condition is not `min_prompt_tokens` alone.** An entry applies when
 * *all* of its condition fields match, and OpenRouter ships three different
 * ones: a prompt-token threshold, a `utc_start`/`utc_end` daily clock window
 * (which may wrap past midnight), and a set of `utc_days`. Verified live
 * 2026-09-29: 72 entries are threshold-only, but 8 are clock or day-window
 * entries that carry *no* `min_prompt_tokens` at all.
 *
 * `min_prompt_tokens` was declared with `numericRequired`, which rejects a
 * condition field it does not have. That failed the **entire** 464-row
 * catalogue, because one model carrying one clock-window override is enough to
 * fail `GET /models` as a whole — so the Models tab, and every model detail
 * screen behind it, was a permanent red error state instead of a list. Each
 * condition is therefore independently optional, and the time-window fields
 * are captured so a screen can tell "priced by time of day" from "priced by
 * token count" rather than rendering one row for both.
 */
const priceOverrideSchema = z.looseObject({
  min_prompt_tokens: numeric,
  /** Inclusive start of a daily UTC window, as an HHMM clock number. */
  utc_start: numeric,
  /** Exclusive end; `utc_start > utc_end` means the window wraps midnight. */
  utc_end: numeric,
  /** Weekday names, e.g. `["saturday", "sunday"]`. */
  utc_days: softStringArray.nullish(),
  prompt: priceString,
  completion: priceString,
  request: priceString,
  image: priceString,
  image_output: priceString,
  audio: priceString,
  audio_output: priceString,
  web_search: priceString,
  internal_reasoning: priceString,
  input_cache_read: priceString,
  input_cache_write: priceString,
  input_cache_write_1h: priceString,
  input_audio_cache: priceString,
});

export const modelPricingSchema = z.looseObject({
  prompt: priceString,
  completion: priceString,
  request: priceString,
  image: priceString,
  image_output: priceString,
  audio: priceString,
  audio_output: priceString,
  web_search: priceString,
  internal_reasoning: priceString,
  input_cache_read: priceString,
  input_cache_write: priceString,
  input_cache_write_1h: priceString,
  input_audio_cache: priceString,
  overrides: z
    .unknown()
    .transform((v) => {
      if (v === null || v === undefined) return null;
      if (!Array.isArray(v)) return null;
      return v.flatMap((entry) => {
        const r = priceOverrideSchema.safeParse(entry);
        return r.success ? [r.data] : [];
      });
    })
    .nullish(),
});

/**
 * Retention bounds for the `benchmarks` bucket below. The record is
 * server-shaped `unknown` held whole in the persisted catalog, so a
 * pathological payload (thousands of groups/metrics, spoofed group
 * keys) must not be retained — or re-parsed on every restore — without
 * limit. Both caps sit far above real benchmark sets (a handful of
 * groups, a dozen metrics) and above what the model screen renders
 * (12 rows; its own render-side caps bound materialisation regardless).
 */
const BENCHMARKS_MAX_GROUPS = 32;
const BENCHMARKS_MAX_METRICS_PER_GROUP = 32;

/**
 * Sanitises each group key and each metric key with the display strip
 * (drop keys blank after sanitising) and caps group/metric retention.
 * Values stay `unknown`: an object value keeps its first
 * {@link BENCHMARKS_MAX_METRICS_PER_GROUP} surviving metric entries (with
 * sanitised keys, blank-after-sanitising keys dropped without consuming a
 * slot) and an array value its first entries; scalars pass through
 * untouched. The model screen re-sanitises keys and bounds rows at
 * render, so this only bounds what the persisted bucket retains.
 */
function boundBenchmarks(record: Record<string, unknown>): Record<string, unknown> {
  const entries: [string, unknown][] = [];
  for (const [rawKey, value] of Object.entries(record)) {
    if (entries.length >= BENCHMARKS_MAX_GROUPS) break;
    const key = sanitizeDisplayString(rawKey);
    if (key === '') continue;
    let boundedValue = value;
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const metricEntries: [string, unknown][] = [];
      for (const [rawMetricKey, metricValue] of Object.entries(value as Record<string, unknown>)) {
        if (metricEntries.length >= BENCHMARKS_MAX_METRICS_PER_GROUP) break;
        const metricKey = sanitizeDisplayString(rawMetricKey);
        if (metricKey === '') continue;
        metricEntries.push([metricKey, metricValue]);
      }
      boundedValue = Object.fromEntries(metricEntries);
    } else if (Array.isArray(value) && value.length > BENCHMARKS_MAX_METRICS_PER_GROUP) {
      boundedValue = value.slice(0, BENCHMARKS_MAX_METRICS_PER_GROUP);
    }
    entries.push([key, boundedValue]);
  }
  return Object.fromEntries(entries) as Record<string, unknown>;
}

/**
 * Declared model fields, exempt from the secret strip at the record root.
 * The public catalog is the ONLY payload persisted to disk, so it must be
 * the most-stripped set, not the least: the recursive strip (not a pick)
 * drops secret-shaped extras — by name anywhere below the root, or by
 * value (`sk-…`/`Bearer …` under any field, incl. array elements) —
 * including inside the `z.record(z.unknown())` containers
 * (`per_request_limits`/`default_parameters`/`links`/`playground_settings`,
 * none of which any screen reads) and the `endpoints` passthrough.
 */
/**
 * Declared NESTED catalog field names exempt from the strip's NAME check
 * (the value check still applies — see `stripSecretShapedFields`).
 * `min_prompt_tokens` / `max_completion_tokens` / `max_prompt_tokens`
 * normalise to names ending in `tokens`: without this exemption the strip
 * would delete the pricing-override threshold every long-context price
 * depends on, and the top-provider completion cap, nested inside every
 * catalog row it touches. The sets cover the pricing block and its
 * overrides, `architecture`, `top_provider`, `reasoning`, `alias_target`,
 * and the endpoint-shaped objects the model's `endpoints` passthrough
 * carries. Arbitrary record keys (`links`, `benchmarks`,
 * `perf_last_30m_by_workload`, …) are deliberately NOT listed.
 */
const CATALOG_NESTED_KNOWN_KEYS = new Set([
  // pricing + price overrides
  'prompt',
  'completion',
  'request',
  'image',
  'image_output',
  'audio',
  'audio_output',
  'web_search',
  'internal_reasoning',
  'input_cache_read',
  'input_cache_write',
  'input_cache_write_1h',
  'input_audio_cache',
  'overrides',
  'min_prompt_tokens',
  'utc_start',
  'utc_end',
  'utc_days',
  // architecture
  'modality',
  'input_modalities',
  'output_modalities',
  'tokenizer',
  'instruct_type',
  // top_provider
  'max_completion_tokens',
  'is_moderated',
  // reasoning
  'mandatory',
  'supported_efforts',
  'default_effort',
  // alias_target object + model-endpoint rows (incl. in `endpoints`)
  'name',
  'slug',
  'provider_name',
  'tag',
  'model_id',
  'model_name',
  'context_length',
  'max_prompt_tokens',
  'quantization',
  'supported_parameters',
  'supports_tool_choice',
  'supports_implicit_caching',
  'status',
  'uptime_last_5m',
  'uptime_last_30m',
  'uptime_last_1d',
  'latency_last_30m',
  'throughput_last_30m',
]);

const MODEL_KNOWN_KEYS = new Set([
  'id',
  'canonical_slug',
  'hugging_face_id',
  'name',
  'created',
  'description',
  'context_length',
  'architecture',
  'pricing',
  'top_provider',
  'per_request_limits',
  'supported_parameters',
  'default_parameters',
  'supported_voices',
  'knowledge_cutoff',
  'expiration_date',
  'links',
  'benchmarks',
  'reasoning',
  'alias_target',
  'endpoints',
  'playground_settings',
]);

export const modelSchema = z
  .looseObject({
    id: modelIdSchema,
    canonical_slug: trimmedStrOrNull,
    hugging_face_id: strOrNull,
    name: trimmedStrOrNull,
    created: numeric,
    description: proseStrOrNull,
    context_length: numeric,
    architecture: z
      .looseObject({
        modality: strOrNull,
        input_modalities: softStringArray.nullish(),
        output_modalities: softStringArray.nullish(),
        tokenizer: trimmedStrOrNull,
        instruct_type: trimmedStrOrNull,
      })
      .nullish()
      .catch(null),
    pricing: modelPricingSchema.nullish().catch(null),
    top_provider: z
      .looseObject({
        context_length: numeric,
        max_completion_tokens: numeric,
        is_moderated: softBool.nullish(),
      })
      .nullish()
      .catch(null),
    // Display-only containers: a drifted shape (a bare string where a record
    // was sent) drops the field to null instead of failing the whole model —
    // in the list the row would vanish, on detail the screen would not load.
    per_request_limits: z.record(z.string(), z.unknown()).nullish().catch(null),
    supported_parameters: boundedSoftStringArray.nullish(),
    default_parameters: z.record(z.string(), z.unknown()).nullish().catch(null),
    supported_voices: softStringArray.nullish(),
    /**
     * Both are **ISO-8601 date strings** (`"2026-02-16"`), not epoch numbers —
     * the spec declares `{"type": ["string", "null"]}` and 180 of 464 live
     * models send a string here. They were declared with the numeric helper,
     * which turned every one of those into `null`: the knowledge cutoff was
     * silently dropped from the Capabilities card on every model that reports
     * one, and the `expiration_date` was unreadable rather than wrong.
     */
    knowledge_cutoff: strOrNull,
    expiration_date: strOrNull,
    links: z.record(z.string(), z.unknown()).nullish().catch(null),
    benchmarks: z.record(z.string(), z.unknown()).transform(boundBenchmarks).nullish().catch(null),
    reasoning: z
      .looseObject({
        mandatory: softBool.nullish(),
        supported_efforts: boundedSoftStringArray.nullish(),
        default_effort: trimmedStrOrNull,
      })
      .nullish()
      .catch(null),
    /**
     * `alias_target` is an OBJECT `{ name, slug }`, not an array. It appears on
     * the `~`-prefixed redirect rows of the public list (verified 2026-09-28:
     * 18 of 458) and is absent entirely from `GET /models/user`. Declaring it as
     * an array failed the whole 458-row catalog on 4% of it, which rendered the
     * entire Models tab as a red error state.
     *
     * The array branch is kept only as a defensive fallback; nothing in the wire
     * format shows it today. `name` stays nullable — only `slug` was non-null on
     * every observed row.
     */
    alias_target: z
      .union([z.array(z.string()), z.looseObject({ name: trimmedStrOrNull, slug: z.string() })])
      .nullish()
      .catch(null),
    /** Present on `GET /api/v1/models/user`, absent from the public list. */
    endpoints: z.array(z.unknown()).nullish().catch(null),
    playground_settings: z.record(z.string(), z.unknown()).nullish().catch(null),
  })
  .transform(
    (v) => stripSecretShapedFields(v, MODEL_KNOWN_KEYS, CATALOG_NESTED_KNOWN_KEYS) as typeof v
  );

/** Per-row isolated: one malformed model drops, the other 627 survive. */
export const modelListSchema = envelope(isolateRows(modelSchema));

/**
 * `GET /api/v1/model/{author}/{slug}` — **singular** — returns `{ data: Model }`,
 * unlike `/models` which returns an array of them under the same `data` key.
 * Exported as its own schema so the detail fetcher cannot be pointed at a bare
 * `modelSchema` again: that reads `id` off a `{ data: … }` wrapper and fails
 * every model-detail load with a parse error.
 */
export const modelDetailSchema = envelope(modelSchema);

/**
 * The undocumented endpoint `status` code, shared by both endpoint routes.
 *
 * The wire sends an **integer** (0, -2 and -5 all observed live), never the
 * string the spec's `strOrNull` implied — and `/endpoints/zdr` sends the same
 * integer, so the two routes are normalised here rather than in two places
 * that could drift.
 *
 * The code is not documented, so this does not assert a meaning for every
 * value: 0 becomes `live` and negatives become `degraded` (both of which the
 * model screen's chip already matches on), and anything else stays `null` —
 * unavailable — rather than rendering a bare "3" as if it were a label.
 */
const endpointStatus = z
  .union([z.string(), z.number()])
  .nullish()
  .transform((v) => {
    if (v === null || v === undefined) return null;
    if (typeof v === 'string') {
      // Sanitised like every other display string (controls/BiDi/format
      // stripped, trimmed, capped at 256 code points) so a drifted status
      // cannot reorder the chip label, the spoken summary, or the price
      // text beside them; blank-after-sanitising is unavailable.
      // Numeric strings go through the number rule below, so codes never
      // render as bare digits (`'0'` → `live`, `'3'` → unavailable).
      const trimmed = v.trim();
      if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
        const n = Number(trimmed);
        if (n === 0) return 'live';
        if (n < 0) return 'degraded';
        return null;
      }
      const sanitized = sanitizeDisplayString(v);
      return sanitized === '' ? null : sanitized;
    }
    if (v === 0) return 'live';
    if (v < 0) return 'degraded';
    return null;
  });

/**
 * A per-provider endpoint from `/models/{author}/{slug}/endpoints`.
 *
 * These are NOT the same shape as the top-level `pricing` block: an endpoint
 * carries its own price, its own limits, live uptime/latency/throughput
 * samples, and a `tag` which is the provider routing slug you actually put in
 * a request. That tag is the field that makes "route to this provider"
 * answerable rather than merely "this provider exists".
 */
/** Declared model-endpoint fields, exempt from the secret strip at the root. */
const MODEL_ENDPOINT_KNOWN_KEYS = new Set([
  'name',
  'provider_name',
  'tag',
  'model_id',
  'model_name',
  'context_length',
  'max_prompt_tokens',
  'max_completion_tokens',
  'pricing',
  'quantization',
  'supported_parameters',
  'supports_tool_choice',
  'supports_implicit_caching',
  'status',
  'uptime_last_5m',
  'uptime_last_30m',
  'uptime_last_1d',
  'latency_last_30m',
  'throughput_last_30m',
  'perf_last_30m_by_workload',
]);

export const modelEndpointSchema = z
  .looseObject({
    name: trimmedStrOrNull,
    provider_name: trimmedStrOrNull,
    /** The provider routing slug, e.g. `openai`, `fireworks`, `together`. */
    tag: trimmedStrOrNull,
    model_id: strOrNull,
    model_name: strOrNull,
    context_length: numeric,
    max_prompt_tokens: numeric,
    max_completion_tokens: numeric,
    // Fail-soft like the model's own pricing: a drifted pricing container
    // must not drop the whole endpoint row (tag/uptime are still readable).
    pricing: modelPricingSchema.nullish().catch(null),
    quantization: strOrNull,
    supported_parameters: boundedSoftStringArray.nullish(),
    /**
     * The wire sends an OBJECT of per-mode flags, never a bare boolean:
     * `{"none":true,"auto":true,"required":true,"function":true}`. Declaring
     * `z.boolean()` failed all 99 sampled endpoints and took the whole Providers
     * section down for every model.
     *
     * `none: true` means the mode is NOT supported, so it is deliberately not
     * counted toward the summary boolean. `null` is preserved as unavailable
     * rather than collapsed to `false`, so a caller can distinguish "cannot" from
     * "OpenRouter did not say".
     */
    supports_tool_choice: z
      .union([
        z.boolean(),
        z.looseObject({
          none: z.boolean().nullish(),
          auto: z.boolean().nullish(),
          required: z.boolean().nullish(),
          function: z.boolean().nullish(),
        }),
      ])
      .nullish()
      .transform((v) => {
        if (v === null || v === undefined) return null;
        if (typeof v === 'boolean') return v;
        return v.auto === true || v.required === true || v.function === true;
      }),
    supports_implicit_caching: softBool.nullish(),
    status: endpointStatus,
    uptime_last_5m: numeric,
    uptime_last_30m: numeric,
    uptime_last_1d: numeric,
    latency_last_30m: numeric,
    throughput_last_30m: numeric,
    /** Present only on authenticated requests. */
    perf_last_30m_by_workload: z.record(z.string(), z.unknown()).nullish(),
  })
  .transform(
    (v) =>
      stripSecretShapedFields(v, MODEL_ENDPOINT_KNOWN_KEYS, CATALOG_NESTED_KNOWN_KEYS) as typeof v
  );

/**
 * The route returns the model *and* its endpoints together:
 * `{ data: { id, name, description, architecture, endpoints: [...] } }`.
 */
/** Declared endpoints-envelope fields, exempt from the secret strip at the root. */
const MODEL_ENDPOINTS_ENVELOPE_KNOWN_KEYS = new Set([
  'id',
  'name',
  'description',
  'architecture',
  'endpoints',
]);

export const modelEndpointsEnvelopeSchema = envelope(
  z
    .looseObject({
      id: strOrNull,
      name: trimmedStrOrNull,
      description: proseStrOrNull,
      // Fail-soft containers (see `modelSchema`): `architecture` is never
      // read downstream and `endpoints` is per-row isolated — a drifted
      // container (architecture as a string, endpoints as an object)
      // degrades to null (the designed no-providers surface) instead of
      // failing the whole envelope into a retry-forever ErrorState.
      architecture: z.record(z.string(), z.unknown()).nullish().catch(null),
      endpoints: isolateRows(modelEndpointSchema).nullish().catch(null),
    })
    .transform(
      (v) =>
        stripSecretShapedFields(
          v,
          MODEL_ENDPOINTS_ENVELOPE_KNOWN_KEYS,
          CATALOG_NESTED_KNOWN_KEYS
        ) as typeof v
    )
);

/* ----------------------------------------------------- catalog metadata -- */

/** `GET /api/v1/models/count`. Honors only `output_modalities`. */
export const modelCountSchema = envelope(z.looseObject({ count: numeric }));

/** Declared provider fields, exempt from the secret strip at the record root. */
const PROVIDER_KNOWN_KEYS = new Set([
  'name',
  'slug',
  'privacy_policy_url',
  'terms_of_service_url',
  'status_page_url',
  'headquarters',
  'datacenters',
]);

/**
 * `GET /api/v1/providers`. Use `slug`, never a slug derived from `name`.
 * Persisted to disk like the model catalog, so it gets the same recursive
 * secret strip (see `MODEL_KNOWN_KEYS`) rather than riding extras whole.
 */
export const providerSchema = z
  .looseObject({
    name: trimmedStrOrNull,
    slug: requiredSlug,
    privacy_policy_url: strOrNull,
    terms_of_service_url: strOrNull,
    status_page_url: strOrNull,
    headquarters: strOrNull,
    datacenters: z.array(z.string()).nullish(),
  })
  .transform((v) => stripSecretShapedFields(v, PROVIDER_KNOWN_KEYS) as typeof v);

/** Per-row isolated, like the catalog: a slugless provider row drops alone. */
export const providerListSchema = envelope(isolateRows(providerSchema));

/**
 * `GET /api/frontend/v1/all-providers` — the openrouter.ai site's own provider
 * list, **not** a documented API. Read for one field only: `icon.url`, which
 * the public `/providers` does not carry. Everything else is `loose` and
 * ignored, and the whole call degrades to the static logo table if the route
 * ever changes shape (a parse failure is an `ApiError`, not a crash).
 */
/** Declared frontend-provider fields, exempt from the secret strip at the root. */
const FRONTEND_PROVIDER_KNOWN_KEYS = new Set(['slug', 'name', 'displayName', 'icon']);

export const frontendProviderSchema = z
  .looseObject({
    slug: requiredSlug,
    name: trimmedStrOrNull,
    displayName: strOrNull,
    icon: z.looseObject({ url: strOrNull }).nullish(),
  })
  .transform((v) => stripSecretShapedFields(v, FRONTEND_PROVIDER_KNOWN_KEYS) as typeof v);

/** Per-row isolated, like the catalog: a slugless provider row drops alone. */
export const frontendProviderListSchema = envelope(isolateRows(frontendProviderSchema));

/**
 * `GET /api/v1/endpoints/zdr` — a flat list of endpoints, one per provider.
 *
 * `status` is the same undocumented integer code `/models/{id}/endpoints`
 * sends: all 925 rows sampled live on 2026-09-29 carry an integer, none a
 * string. Declaring `strOrNull` failed every row, and with it the whole list.
 */
/** Declared ZDR-endpoint fields, exempt from the secret strip at the root. */
const ZDR_ENDPOINT_KNOWN_KEYS = new Set([
  'id',
  'name',
  'provider_name',
  'tag',
  'model_id',
  'quantization',
  'context_length',
  'max_completion_tokens',
  'pricing',
  'status',
  'uptime_last_30m',
]);

export const zdrEndpointSchema = z
  .looseObject({
    id: strOrNull,
    name: trimmedStrOrNull,
    provider_name: trimmedStrOrNull,
    tag: trimmedStrOrNull,
    model_id: strOrNull,
    quantization: strOrNull,
    context_length: numeric,
    max_completion_tokens: numeric,
    pricing: modelPricingSchema.nullish(),
    status: endpointStatus,
    uptime_last_30m: numeric,
  })
  .transform(
    (v) =>
      stripSecretShapedFields(v, ZDR_ENDPOINT_KNOWN_KEYS, CATALOG_NESTED_KNOWN_KEYS) as typeof v
  );

/**
 * `/endpoints/zdr` is enveloped like every other OpenRouter route — a bare
 * array schema could only ever throw a parse error against the real body.
 */
export const zdrEndpointListSchema = envelope(isolateRows(zdrEndpointSchema));

/**
 * A member id: numeric ids coerce to string (one numeric id must not fail
 * the whole roster), and a blank/whitespace id becomes `null` — the
 * id-less path every consumer already handles — instead of `''` keying
 * dedupe and selection at nothing.
 */
const memberId = z
  .union([z.string(), z.number()])
  .nullish()
  .transform((v) => {
    if (v === null || v === undefined) return v;
    if (typeof v === 'number' && !Number.isFinite(v)) return null;
    const s = String(v).trim();
    return s === '' ? null : s;
  });

/** The declared member fields — the allowlist the parsed record is picked to. */
const MEMBER_KNOWN_KEYS = new Set(['id', 'first_name', 'last_name', 'email', 'role']);

/** `GET /api/v1/organization/members` — the only source of member email. */
export const organizationMemberSchema = z
  .looseObject({
    id: memberId,
    first_name: trimmedStrOrNull,
    last_name: trimmedStrOrNull,
    email: trimmedStrOrNull,
    role: trimmedStrOrNull,
  })
  // Members are the PII-densest record and the schema is loose: allowlist-pick
  // exactly the declared fields (the BYOK treatment) so no unknown extra —
  // invite/reset token, `session`, `token_value`, … — rides into cache or
  // screen state. A suffix denylist was bypassed one naming generation at a
  // time; the pick drops everything undeclared by default.
  .transform((v) => pickKnownFields(v, MEMBER_KNOWN_KEYS) as typeof v);

/**
 * One roster shape, `total_count` included (`null` when the route does not
 * report it). The previous `.or()` union narrowed to whichever branch
 * matched and dropped the sibling `total_count`, which is why the members
 * screen could only report the count the page happened to return and could
 * not tell a truncated roster from a complete one.
 */
export const organizationMemberListSchema = z.looseObject({
  data: z.array(organizationMemberSchema),
  total_count: totalCount,
});

/* ------------------------------------------------------------------ byok -- */

/**
 * `GET /api/v1/byok` — **Management key required.**
 *
 * A BYOK credential is an upstream provider's key that the user has given
 * OpenRouter. The raw key is encrypted at rest and is NEVER returned by any
 * route, so `label` is a masked snippet and that is all the app can ever show.
 * That is a stronger privacy property than OpenRouter's own account keys, which
 * are returned once in plaintext on creation.
 */
/**
 * The known BYOK credential fields. The parsed credential is built from
 * these keys ONLY (an allowlist pick): the schema is `looseObject`, and
 * loose passthrough is exactly how a server-sent secret would be carried —
 * invisibly — into the query cache, optimistic copies and screen state.
 * A denylist of exact secret-shaped names was bypassed by `api_keys`,
 * `key_value`, `keys`, `upstream_key`, `provider_api_key`, `access_key` and
 * every other variant outside the set; picking known keys drops any future
 * field, secret-shaped or not, by default — the safe direction for a
 * credential record, and the client-side enforcement of "the raw key is
 * never returned" rather than an assumption of the server.
 */
const BYOK_KNOWN_KEYS = new Set([
  'id',
  'provider',
  'label',
  'name',
  'workspace_id',
  'disabled',
  'is_fallback',
  'is_required',
  'is_byok_only',
  'declared_zdr',
  'allowed_models',
  'allowed_api_key_hashes',
  'allowed_user_ids',
  'sort_order',
  'created_at',
]);

export const byokCredentialSchema = z
  .looseObject({
    // Required non-empty (`requiredId`): a blank id keys rows at `''` and
    // turns actions into `PATCH /byok/` — one blank-id record fails honestly.
    id: requiredId,
    /** Stable public identifier, a UUID. */
    provider: strOrNull,
    label: trimmedStrOrNull,
    name: trimmedStrOrNull,
    /** Null when the credential is global rather than scoped to one workspace. */
    workspace_id: strOrNull,
    disabled: z.boolean().nullish(),
    /** Used only after non-fallback credentials for the same provider. */
    is_fallback: z.boolean().nullish(),
    is_required: z.boolean().nullish(),
    is_byok_only: z.boolean().nullish(),
    /** The user's own ZDR declaration; null inherits OpenRouter's default. */
    declared_zdr: z.boolean().nullish(),
    allowed_models: sanitizedContainmentList.nullish(),
    allowed_api_key_hashes: sanitizedContainmentList.nullish(),
    allowed_user_ids: sanitizedContainmentList.nullish(),
    sort_order: z.number().nullish(),
    created_at: strOrNull,
  })
  .transform((v) => pickKnownFields(v, BYOK_KNOWN_KEYS) as typeof v);

export const byokCredentialListSchema = z.looseObject({
  // `data` is required: a 200 envelope that omits it is "server said
  // nothing usable", not a genuine empty roster — coercing it to `[]`
  // would render "no BYOK credentials" on a containment surface.
  data: z.array(byokCredentialSchema),
  // Nullable numeric: a null/missing count means "unknown total", never a
  // zero — and it must not kill a list whose rows are fine. Consumers treat
  // null as unknown (no asserted total), not as `data.length`.
  total_count: totalCount,
});

/** Single-credential routes return `{ data: <BYOKKey> }`. */
export const getByokResponseSchema = envelope(byokCredentialSchema);

/* ------------------------------------------------------------ workspaces -- */

/**
 * `GET /api/v1/workspaces` — **Management key required.**
 *
 * A workspace is the scope an OpenRouter key spends in, so this is the list that
 * explains *which* usage the rest of the app is showing. `include_byok_in_budgets`
 * is the one field that changes a number the user sees, so it is kept.
 */
/**
 * A workspace id: numeric ids coerce to string so one numeric id cannot
 * fail the whole `/workspaces` parse, but a blank id still fails — an
 * honest whole-list error beats a card permanently stuck on a "checking
 * caps…" skeleton with budgets disabled forever (`enabled: Boolean(id)`).
 */
const workspaceId = z.union([z.string(), z.number()]).transform((v, ctx) => {
  if (typeof v === 'number' && !Number.isFinite(v)) {
    ctx.addIssue({ code: 'custom', message: 'Expected a finite workspace id' });
    return z.NEVER;
  }
  const s = String(v).trim();
  if (s === '') {
    ctx.addIssue({ code: 'custom', message: 'Expected a non-empty workspace id' });
    return z.NEVER;
  }
  return s;
});

/** The declared workspace fields — the allowlist the parsed record is picked to. */
const WORKSPACE_KNOWN_KEYS = new Set([
  'id',
  'name',
  'slug',
  'description',
  'default_text_model',
  'default_image_model',
  'default_provider_sort',
  'default_guardrail_id',
  'disabled_server_tools',
  'include_byok_in_budgets',
  'is_observability_io_logging_enabled',
  'is_observability_broadcast_enabled',
  'is_data_discount_logging_enabled',
  'io_logging_sampling_rate',
  'io_logging_api_key_ids',
  'created_at',
  'updated_at',
  'created_by',
]);

export const workspaceSchema = z
  .looseObject({
    id: workspaceId,
    name: displayRequiredString,
    slug: trimmedStrOrNull,
    description: trimmedStrOrNull,
    default_text_model: trimmedStrOrNull,
    default_image_model: trimmedStrOrNull,
    default_provider_sort: trimmedStrOrNull,
    default_guardrail_id: trimmedStrOrNull,
    disabled_server_tools: sanitizedContainmentList.nullish(),
    include_byok_in_budgets: z.boolean().nullish(),
    is_observability_io_logging_enabled: z.boolean().nullish(),
    is_observability_broadcast_enabled: z.boolean().nullish(),
    is_data_discount_logging_enabled: z.boolean().nullish(),
    io_logging_sampling_rate: z.number().nullish(),
    io_logging_api_key_ids: z.array(z.number()).nullish(),
    created_at: strOrNull,
    updated_at: strOrNull,
    created_by: strOrNull,
  })
  // Same allowlist boundary as the BYOK credential: exactly the declared
  // fields survive (`token_value`, `session`, … extras dropped), so no
  // secret-shaped field rides a loose workspace record into cache state.
  .transform((v) => pickKnownFields(v, WORKSPACE_KNOWN_KEYS) as typeof v);

export const workspaceListSchema = z.looseObject({
  // Required, like the member list: a missing `data` must surface as an
  // honest error, not a definitive empty workspace roster.
  data: z.array(workspaceSchema),
  // Nullable numeric: a null/missing count means "unknown total", never a
  // zero — and it must not kill a list whose rows are fine. Consumers treat
  // null as unknown (no asserted total), not as `data.length`.
  total_count: totalCount,
});

/**
 * A per-workspace spend cap. This is the closest thing OpenRouter has to a
 * budget, and it is the answer to "what happens if something goes wrong in this
 * workspace" — the same question the per-key cap answers elsewhere in the app.
 */
/** The declared budget fields — the allowlist the parsed record is picked to. */
const WORKSPACE_BUDGET_KNOWN_KEYS = new Set([
  'id',
  'workspace_id',
  'limit_usd',
  'reset_interval',
  'created_at',
  'updated_at',
]);

export const workspaceBudgetSchema = z
  .looseObject({
    id: strOrNull,
    workspace_id: strOrNull,
    // Strict on purpose (unlike the display quotas): a budget whose limit
    // cannot be read must fail visibly, never render as a confident $0 cap.
    limit_usd: numericRequired,
    /** Null means a lifetime (one-time) budget rather than a resetting one.
     * Open on read: a future cadence (e.g. `yearly`) parses verbatim. */
    reset_interval: resetIntervalSchema.nullish(),
    created_at: strOrNull,
    updated_at: strOrNull,
  })
  // Allowlist pick of exactly the declared fields (see `workspaceSchema`).
  .transform((v) => pickKnownFields(v, WORKSPACE_BUDGET_KNOWN_KEYS) as typeof v);

/**
 * `GET /workspaces/{ref}/budgets` answers `{ data: [...], include_byok_in_budgets }`
 * — the same envelope as every other OpenRouter route, and the same shape the
 * single-budget upsert returns.
 *
 * It was declared as a **bare array**, so every successful read failed to
 * parse. The Workspaces screen is the one surface whose whole reason for
 * existing is those cap rows, and a schema that rejects the documented body
 * means it renders an error where the spend caps belong.
 *
 * The bare-array form is still accepted as a second branch: the route has one
 * documented shape, but a list arriving unwrapped is a parse detail rather
 * than a reason to show the user an error.
 */
export const workspaceBudgetListSchema = z.union([
  envelope(z.array(workspaceBudgetSchema)),
  z.array(workspaceBudgetSchema),
]);

/** The single-budget route: the same envelope, with one budget inside. */
export const workspaceBudgetEnvelopeSchema = envelope(workspaceBudgetSchema);

/* ----------------------------------------------------------- guardrails -- */

/**
 * `/guardrails` is a policy surface: a guardrail restricts which models,
 * providers and data regions a set of keys may use, and can cap spend.
 *
 * The enums below were modelled closed (the spec publishes no
 * `x-speakeasy-unknown-values: allow` here), which meant one new server
 * value — a fourth data region, a new builtin filter, a new content-filter
 * action — failed parsing of the whole guardrail list and bricked the
 * containment-policy screen. They are **open on read** now (see
 * `openReadEnum`): unknown values parse verbatim and render as-is, while the
 * write-input unions in `openrouter.ts` stay narrow, so the app can display
 * a policy it cannot yet edit rather than refusing to show it at all. A
 * value that is not a string at all is still malformed and still fails.
 */
export const guardrailDataRegionSchema = openReadEnum(['global', 'europe', 'us']);
export const contentFilterActionSchema = openReadEnum(['redact', 'block', 'flag']);
export const promptInjectionScanScopeSchema = openReadEnum(['user_only', 'all_messages']);
export const contentFilterBuiltinSlugSchema = openReadEnum([
  'email',
  'phone',
  'ssn',
  'credit-card',
  'ip-address',
  'secrets',
  'person-name',
  'address',
  'regex-prompt-injection',
]);

export const contentFilterBuiltinEntrySchema = z.looseObject({
  slug: contentFilterBuiltinSlugSchema,
  action: contentFilterActionSchema,
  label: strOrNull,
  scan_scope: promptInjectionScanScopeSchema.nullish(),
});

export const contentFilterEntrySchema = z.looseObject({
  pattern: z.string(),
  action: contentFilterActionSchema,
  label: strOrNull,
});

/** Declared guardrail fields, exempt from the secret strip at the record root. */
const GUARDRAIL_KNOWN_KEYS = new Set([
  'id',
  'name',
  'description',
  'workspace_id',
  'limit_usd',
  'reset_interval',
  'include_byok_in_budgets',
  'allowed_models',
  'ignored_models',
  'allowed_providers',
  'ignored_providers',
  'allowed_data_regions',
  'enforce_zdr',
  'enforce_zdr_openai',
  'enforce_zdr_anthropic',
  'enforce_zdr_google',
  'enforce_zdr_xai',
  'enforce_zdr_other',
  'enable_free_model_training',
  'enable_paid_model_training',
  'enable_free_model_publication',
  'content_filters',
  'content_filter_builtins',
  'created_at',
  'updated_at',
]);

export const guardrailSchema = z
  .looseObject({
    // Required non-empty (`requiredId`): a blank id keys cards at `''` and
    // turns actions into `DELETE /guardrails/` — fails honestly instead.
    id: requiredId,
    name: displayRequiredString,
    description: trimmedStrOrNull,
    /** Null means the guardrail is account-wide rather than workspace-scoped. */
    workspace_id: strOrNull,
    limit_usd: numeric,
    reset_interval: resetIntervalSchema.nullish(),
    include_byok_in_budgets: z.boolean().nullish(),
    /**
     * `allowed_*` is an allow-list and `ignored_*` is a deny-list. Both are
     * nullable, and null is *not* the same as an empty array: null inherits
     * OpenRouter's default (everything permitted), while `[]` permits nothing.
     */
    allowed_models: sanitizedContainmentList.nullish(),
    ignored_models: sanitizedContainmentList.nullish(),
    allowed_providers: sanitizedContainmentList.nullish(),
    ignored_providers: sanitizedContainmentList.nullish(),
    allowed_data_regions: z.array(guardrailDataRegionSchema).nullish(),
    /** Master ZDR switch, plus the per-provider overrides it can be split into. */
    enforce_zdr: z.boolean().nullish(),
    enforce_zdr_openai: z.boolean().nullish(),
    enforce_zdr_anthropic: z.boolean().nullish(),
    enforce_zdr_google: z.boolean().nullish(),
    enforce_zdr_xai: z.boolean().nullish(),
    enforce_zdr_other: z.boolean().nullish(),
    /**
     * Training flags. These decide whether prompts may be used for training,
     * which is a privacy control rather than a performance one, so each is
     * nullable (unset) rather than a default-off boolean.
     */
    enable_free_model_training: z.boolean().nullish(),
    enable_paid_model_training: z.boolean().nullish(),
    enable_free_model_publication: z.boolean().nullish(),
    content_filters: z.array(contentFilterEntrySchema).nullish(),
    content_filter_builtins: z.array(contentFilterBuiltinEntrySchema).nullish(),
    created_at: strOrNull,
    updated_at: strOrNull,
  })
  // The containment-policy record (create/update responses included) gets the
  // same secret-strip boundary as the key records: no secret-shaped extra
  // rides a loose guardrail into the query cache or optimistic copies.
  .transform((v) => stripSecretShapedFields(v, GUARDRAIL_KNOWN_KEYS) as typeof v);

export const guardrailListSchema = z.looseObject({
  // Required: a missing `data` must not render as "no guardrails" — the
  // false-empty state on the containment-policy surface.
  data: z.array(guardrailSchema),
  // Nullable: null = unknown total (see `byokCredentialListSchema`).
  total_count: totalCount,
});

export const guardrailEnvelopeSchema = envelope(guardrailSchema);
export const deleteGuardrailResponseSchema = z.looseObject({ deleted: z.literal(true) });

/**
 * The four assignment writes answer a count and nothing else. Required and
 * numeric, so they go through the helper that refuses to invent a 0 — a
 * silently-zeroed count would report "assigned 0 keys" for a policy that is in
 * fact in force. Counts are also non-negative integers
 * (`nonNegativeIntRequired`): a negative/fractional delta folded into the
 * cached tallies would decrement on assign or print "Assigned 2.5 keys", so
 * a malformed count is a parse failure that rolls the mutation back.
 */
export const assignedCountSchema = z.looseObject({ assigned_count: nonNegativeIntRequired });
export const unassignedCountSchema = z.looseObject({ unassigned_count: nonNegativeIntRequired });

/**
 * Which keys a guardrail governs. The read side denormalises the key's own
 * `name`/`label` onto the assignment, so a list of assignments is readable
 * without a second call to `/keys`.
 */
/** Declared key-assignment fields, exempt from the secret strip at the root. */
const KEY_ASSIGNMENT_KNOWN_KEYS = new Set([
  'id',
  'guardrail_id',
  'key_hash',
  'key_name',
  'key_label',
  'assigned_by',
  'created_at',
]);

export const keyAssignmentSchema = z
  .looseObject({
    id: strOrNull,
    guardrail_id: strOrNull,
    // Required non-empty (`requiredId`): assignment rows key by `key_hash`;
    // a blank one collapses every such row onto `''` and bleeds row state.
    key_hash: requiredId,
    key_name: trimmedStrOrNull,
    key_label: trimmedStrOrNull,
    assigned_by: strOrNull,
    created_at: strOrNull,
  })
  // Assignment rows denormalise the key's name/label — the exact
  // neighbourhood where key material would appear — so they get the same
  // secret-strip boundary as the key records themselves.
  .transform((v) => stripSecretShapedFields(v, KEY_ASSIGNMENT_KNOWN_KEYS) as typeof v);

/** Declared member-assignment fields, exempt from the secret strip at the root. */
const MEMBER_ASSIGNMENT_KNOWN_KEYS = new Set([
  'id',
  'guardrail_id',
  'user_id',
  'organization_id',
  'assigned_by',
  'created_at',
]);

/** Which members a guardrail governs. Carries the org id, unlike the key form. */
export const memberAssignmentSchema = z
  .looseObject({
    id: strOrNull,
    guardrail_id: strOrNull,
    // Required non-empty (`requiredId`), like `key_hash` above.
    user_id: requiredId,
    organization_id: strOrNull,
    assigned_by: strOrNull,
    created_at: strOrNull,
  })
  .transform((v) => stripSecretShapedFields(v, MEMBER_ASSIGNMENT_KNOWN_KEYS) as typeof v);

export const keyAssignmentListSchema = z.looseObject({
  // Required, like every sibling list schema: a 200 envelope that omits
  // `data` is "server said nothing usable", not a genuine "0 assigned" —
  // coercing it to `[]` would render a guardrail governing nothing on the
  // containment surface. Genuine empty arrives as `data: []`.
  data: z.array(keyAssignmentSchema),
  // Nullable: null = unknown total (see `byokCredentialListSchema`).
  total_count: totalCount,
});

export const memberAssignmentListSchema = z.looseObject({
  // Required, like the key form above (see `keyAssignmentListSchema`).
  data: z.array(memberAssignmentSchema),
  total_count: totalCount,
});

/* ---------------------------------------------------------- /generation -- */

/** Declared provider-response fields, exempt from the secret strip at the root. */
const PROVIDER_RESPONSE_KNOWN_KEYS = new Set([
  'status',
  'endpoint_id',
  'id',
  'is_byok',
  'latency',
  'model_permaslug',
  'provider_name',
  'routed_service_tier',
]);

export const providerResponseSchema = z
  .looseObject({
    // A status code: negative/fractional degrades to null (`count`) so a
    // drifted `-1`/`200.5` never renders as a reported failure/success.
    status: count,
    endpoint_id: softDisplayStrOrNull,
    id: softDisplayStrOrNull,
    is_byok: softBool.nullish(),
    // A duration: negative is impossible and degrades to null.
    latency: nonNegativeNumeric,
    model_permaslug: softDisplayStrOrNull,
    /**
     * A ~160-value closed enum that OpenRouter marks `unknown-values: allow`, so
     * this stays a plain string and the UI renders unknown providers verbatim.
     */
    provider_name: trimmedStrOrNull.catch(null),
    /**
     * Also an open string: the spec declares `enum: ["flex","priority"]` with
     * `x-speakeasy-unknown-values: allow`, so a new tier would fail the whole
     * generation response. The only consumer renders the value verbatim as
     * `${tier} tier`, so it needs no narrowing.
     */
    routed_service_tier: softDisplayStrOrNull,
  })
  .transform((v) => stripSecretShapedFields(v, PROVIDER_RESPONSE_KNOWN_KEYS) as typeof v);

/**
 * `GET /api/v1/generation?id=`. 38 of 44 fields are required, but nearly all
 * are `T | null` — so they are modelled as nullable and the UI renders an
 * explicit placeholder rather than a blank.
 */
/**
 * Per-field fail-soft (see `activityItemSchema`): every nullable field
 * degrades independently — numerics inside `numeric`, strings via
 * `softStrOrNull`, booleans via `softBool` — so one drifted field renders
 * that field unavailable instead of failing the whole generation record.
 * `provider_responses` additionally isolates entries and catches to null:
 * one malformed attempt must not hide the generation (or its error) beside
 * it.
 */
/** Declared generation fields, exempt from the secret strip at the record root. */
const GENERATION_KNOWN_KEYS = new Set([
  'id',
  'upstream_id',
  'total_cost',
  'usage',
  'cache_discount',
  'upstream_inference_cost',
  'created_at',
  'model',
  'app_id',
  'streamed',
  'cancelled',
  'provider_name',
  'latency',
  'moderation_latency',
  'generation_time',
  'first_byte_time',
  'finish_reason',
  'native_finish_reason',
  'service_tier',
  'tokens_prompt',
  'tokens_completion',
  'native_tokens_prompt',
  'native_tokens_completion',
  'native_tokens_completion_images',
  'native_tokens_reasoning',
  'native_tokens_cached',
  'num_media_prompt',
  'num_input_audio_prompt',
  'num_media_completion',
  'num_search_results',
  'num_fetches',
  'web_search_engine',
  'origin',
  'is_byok',
  'external_user',
  'api_type',
  'preset_id',
  'router',
  'provider_responses',
  'user_agent',
  'http_referer',
  'data_region',
  'workspace_id',
  'request_id',
  'session_id',
  'response_cache_source_id',
]);

export const generationSchema = envelope(
  z
    .looseObject({
      // Fail-soft like every sibling field: an empty/garbage/missing
      // server id degrades to `null` instead of failing the whole fetch
      // with a parse error. `Generation['id']` is therefore `string | null`;
      // the detail screen narrows once (`validGenerationId(raw.id) ??
      // routeId`) before anything treats the id as a real generation id.
      // (`.nullable()` first so the catch value typechecks and the output
      // type really is `string | null`; runtime outcomes are identical.)
      id: generationIdSchema.nullable().catch(null),
      upstream_id: softMachineStrOrNull,
      total_cost: numeric,
      usage: numeric,
      // A discount and an upstream cost are never negative: a drifted
      // negative degrades to null ("Not reported") instead of rendering
      // a `-$5.00` amount discounted or inverting the cost difference.
      cache_discount: nonNegativeNumeric,
      upstream_inference_cost: nonNegativeNumeric,
      created_at: softDisplayStrOrNull,
      model: softDisplayStrOrNull,
      app_id: numeric,
      streamed: softBool.nullish(),
      cancelled: softBool.nullish(),
      provider_name: trimmedStrOrNull.catch(null),
      // Durations: negative is impossible and degrades to null, so the
      // screen's "Not reported" applies instead of a `-1.2 s` fact.
      latency: nonNegativeNumeric,
      moderation_latency: nonNegativeNumeric,
      generation_time: nonNegativeNumeric,
      first_byte_time: nonNegativeNumeric,
      finish_reason: softDisplayStrOrNull,
      native_finish_reason: softDisplayStrOrNull,
      service_tier: softDisplayStrOrNull,
      // Counts, not money: negative/fractional values degrade to null (`count`).
      tokens_prompt: count,
      tokens_completion: count,
      native_tokens_prompt: count,
      native_tokens_completion: count,
      native_tokens_completion_images: count,
      native_tokens_reasoning: count,
      native_tokens_cached: count,
      num_media_prompt: count,
      num_input_audio_prompt: count,
      num_media_completion: count,
      num_search_results: count,
      num_fetches: count,
      web_search_engine: softDisplayStrOrNull,
      origin: softDisplayStrOrNull,
      is_byok: softBool.nullish(),
      external_user: softMachineStrOrNull,
      api_type: softDisplayStrOrNull,
      preset_id: softDisplayStrOrNull,
      router: softDisplayStrOrNull,
      provider_responses: isolateRows(providerResponseSchema).nullish().catch(null),
      user_agent: softMachineStrOrNull,
      http_referer: softMachineStrOrNull,
      data_region: softDisplayStrOrNull,
      workspace_id: softMachineStrOrNull,
      request_id: softMachineStrOrNull,
      session_id: softMachineStrOrNull,
      response_cache_source_id: softMachineStrOrNull,
    })
    // Generation records sit beside stored prompt/content UI state: no
    // secret-shaped extra rides one into cache or screen state either.
    .transform((v) => stripSecretShapedFields(v, GENERATION_KNOWN_KEYS) as typeof v)
);

export const generationContentErrorAttemptSchema = z.looseObject({
  // Nullable like every sibling field: a non-HTTP provider failure may carry
  // no numeric code, and that must not fail the whole content envelope.
  // A code (like the provider `status`): negative/fractional → null (`count`).
  code: count,
  message: softStrOrNull,
  provider_name: trimmedStrOrNull.catch(null),
  raw: softStrOrNull,
});

export const generationContentErrorSchema = z.looseObject({
  // A status code: negative/fractional degrades to null (`count`).
  status: count,
  message: softStrOrNull,
  provider_name: trimmedStrOrNull.catch(null),
  raw: softStrOrNull,
  previous_errors: isolateRows(generationContentErrorAttemptSchema).nullish().catch(null),
});

/**
 * `GET /api/v1/generation/content?id=` — only populated when Input & Output
 * Logging was enabled *at the time the generation was made*; there is no
 * backfill, so a 403/404 here is a normal state the UI must handle.
 */
export const generationContentSchema = envelope(
  z.looseObject({
    // `input` is deliberately `unknown`: the stored shapes are `{prompt}`,
    // `{messages}` today and anything tomorrow (a bare string, `{blob}`,
    // `{}`). A strict union here failed the *whole* content envelope on an
    // unrecognised shape — completion/reasoning/error in the same payload
    // never rendered — while `resolveInput` in the generation screen
    // already owns runtime discrimination, including its "unrecognised
    // shape rendered as JSON rather than dropped" branch. Loosening here
    // makes that resolver the single owner, reachable in production.
    input: z.unknown().nullish(),
    output: z
      .looseObject({
        completion: softStrOrNull,
        reasoning: softStrOrNull,
      })
      .nullish()
      .catch(null),
    error: generationContentErrorSchema.nullish().catch(null),
  })
);

/** `DELETE /api/v1/keys/{hash}` — the whole body is `{ deleted: true }`. */
export const deleteKeyResponseSchema = z.looseObject({ deleted: z.literal(true) });

/**
 * `DELETE /api/v1/workspaces/{ref}/budgets/{interval}` — same confirmation
 * shape as a key deletion, and asserted the same positive way: only an
 * explicit `true` counts as a removal, so a 2xx with an unexpected body is
 * surfaced rather than reported as a budget the user believes they cleared.
 */
export const deleteBudgetResponseSchema = z.looseObject({ deleted: z.literal(true) });

/**
 * `DELETE /api/v1/byok/{id}` — the same confirmation shape as a key, budget
 * or guardrail deletion, asserted the same positive way: only an explicit
 * `{ deleted: true }` counts as a removal, so a 2xx with an unexpected body
 * is surfaced rather than reported as a credential the user believes is gone.
 */
export const deleteByokResponseSchema = z.looseObject({ deleted: z.literal(true) });

/* ----------------------------------------------------------------- oauth -- */

/**
 * `POST /api/v1/auth/keys` — the OAuth PKCE code exchange. Returns a real,
 * long-lived inference key; there is no refresh token and no revoke endpoint.
 *
 * The docs show the key at the top level, but every other OpenRouter route
 * wraps in `{ data }`, so both shapes are accepted and normalised by
 * `normalizeOAuthExchange`.
 */
// Bounded like `createdApiKeySchema.key`: real keys are ~73 chars, and an
// unbounded drifted/compromised string must not be retained whole in the
// connect flow's state. Over-long/empty fails here and
// `normalizeOAuthExchange` degrades to `{ key: '' }` (rejected upstream).
export const oauthExchangeBareSchema = z.looseObject({
  key: z.string().min(1).max(4096),
  user_id: strOrNull,
});

export const oauthExchangeWrappedSchema = envelope(oauthExchangeBareSchema);

export function normalizeOAuthExchange(raw: unknown): { key: string; user_id?: string | null } {
  const wrapped = oauthExchangeWrappedSchema.safeParse(raw);
  if (wrapped.success) return { key: wrapped.data.data.key, user_id: wrapped.data.data.user_id };
  const bare = oauthExchangeBareSchema.safeParse(raw);
  if (bare.success) return { key: bare.data.key, user_id: bare.data.user_id };
  return { key: '' };
}

/* --------------------------------------------------------------- types -- */

export type KeyInfo = z.infer<typeof keyInfoSchema>['data'];
export type Credits = z.infer<typeof creditsSchema>['data'];
export type ApiKey = z.infer<typeof apiKeySchema>;
export type CreatedApiKey = z.infer<typeof createdApiKeySchema>;
export type ActivityItem = z.infer<typeof activityItemSchema>;
export type AnalyticsMeta = z.infer<typeof analyticsMetaSchema>['data'];
export type AnalyticsQueryResponse = z.infer<typeof analyticsQuerySchema>;
export type AnalyticsRow = Record<string, unknown>;
export type Model = z.infer<typeof modelSchema>;
export type ModelPricing = z.infer<typeof modelPricingSchema>;
export type ModelEndpoint = z.infer<typeof modelEndpointSchema>;
export type Provider = z.infer<typeof providerSchema>;
export type FrontendProvider = z.infer<typeof frontendProviderSchema>;
export type ZdrEndpoint = z.infer<typeof zdrEndpointSchema>;
export type OrganizationMember = z.infer<typeof organizationMemberSchema>;
export type ByokCredential = z.infer<typeof byokCredentialSchema>;
export type Workspace = z.infer<typeof workspaceSchema>;
export type WorkspaceBudget = z.infer<typeof workspaceBudgetSchema>;
export type Guardrail = z.infer<typeof guardrailSchema>;
export type KeyAssignment = z.infer<typeof keyAssignmentSchema>;
export type MemberAssignment = z.infer<typeof memberAssignmentSchema>;
export type ContentFilterBuiltinSlug = z.infer<typeof contentFilterBuiltinSlugSchema>;
export type ContentFilterAction = z.infer<typeof contentFilterActionSchema>;
export type PromptInjectionScanScope = z.infer<typeof promptInjectionScanScopeSchema>;
export type GuardrailDataRegion = z.infer<typeof guardrailDataRegionSchema>;
export type Generation = z.infer<typeof generationSchema>['data'];
export type GenerationContent = z.infer<typeof generationContentSchema>['data'];
export type OAuthExchange = { key: string; user_id?: string | null };
export type ModelEndpointList = ModelEndpoint[];
/**
 * The *read* side of `limit_reset` is an open string (see `limitResetSchema`),
 * so an unreported cadence has to stay representable. The *write* side in
 * `KeyMutationInput` stays a closed union: that enum really is closed, and the
 * write path must not send a value the server will reject.
 */
export type LimitReset = string | null | undefined;

/** The closed set the `POST`/`PATCH /keys` body accepts. */
export type LimitResetChoice = 'daily' | 'weekly' | 'monthly';

export type ModelPricingOverride = NonNullable<ModelPricing['overrides']>[number];
