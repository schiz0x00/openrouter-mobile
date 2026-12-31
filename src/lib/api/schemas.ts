/** Zod schemas for the OpenRouter v1 API. Loose objects: unknown fields and
 * new enum values must not fail a whole payload. Unparseable display numbers
 * degrade to null (unavailable), never NaN or an invented 0. */

import { z } from 'zod';
import { DISPLAY_CONTROL_RE, isDisplayStrippedCodePoint } from '../format/display';
import { isSafeIdentifier } from './openrouterModelId';

/* ------------------------------------------------------------------ utils -- */

/** Trimmed numeric conversion shared by the helpers below. Trimming matters:
 * Number(' ') is a finite 0, so blank must read as unavailable, not zero. */
function trimmedNumber(v: number | string): { text: string | number; value: number } {
  const text = typeof v === 'string' ? v.trim() : v;
  return { text, value: typeof text === 'number' ? text : Number(text) };
}

/** Number or numeric string; anything else (or blank) becomes null, so one
 * drifted field degrades alone instead of failing its whole record. */
const numeric = z
  .unknown()
  .nullish()
  .transform((v) => {
    if (typeof v !== 'number' && typeof v !== 'string') return null;
    const { text, value } = trimmedNumber(v);
    if (text === '') return null;
    return Number.isFinite(value) ? value : null;
  });

/** Required numeric: unparseable input is a parse failure, never an invented 0. */
const numericRequired = z.union([z.number(), z.string()]).transform((v, ctx) => {
  const { text, value } = trimmedNumber(v);
  if (text === '' || !Number.isFinite(value)) {
    ctx.addIssue({ code: 'custom', message: 'Expected a number' });
    return z.NEVER;
  }
  return value;
});

/** Non-negative integer count; negative/fractional/unparseable become null. */
const count = numeric.transform((v) => (v !== null && Number.isInteger(v) && v >= 0 ? v : null));

/** Non-negative number (durations, cache_discount); negatives become null. */
const nonNegativeNumeric = numeric.transform((v) => (v !== null && v >= 0 ? v : null));

/** Required non-negative integer (assignment counts): malformed input fails
 * the parse so a bogus delta cannot fold into cached tallies. */
const nonNegativeIntRequired = z.union([z.number(), z.string()]).transform((v, ctx) => {
  const { text, value } = trimmedNumber(v);
  const isDecimalString = typeof text !== 'string' || /^-?\d+(?:\.\d+)?$/.test(text);
  if (text === '' || !isDecimalString || !Number.isInteger(value) || value < 0) {
    ctx.addIssue({ code: 'custom', message: 'Expected a non-negative integer' });
    return z.NEVER;
  }
  return value;
});

const nullableString = z.string().nullable().optional();

/** Display-string sanitisation mirrors `readString` in `lib/analytics/rows.ts`:
 * strips controls/BiDi/format spoofers via the shared class in
 * `lib/format/display`, trims, and caps length (see helpers below). The prose
 * variant keeps tab/newline; exported for the model screen's render strip. */
export const PROSE_DISPLAY_CONTROL_RE =
  /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00AD\u034F\u061C\u115F\u1160\u17B4-\u17B5\u180E\u200B\u200E\u200F\u2028\u2029\u202A-\u202E\u2060-\u2069\u20D0-\u20FF\u3164\uFEFF\uFFA0\uFFF9-\uFFFB\u{E0001}\u{E0020}-\u{E007F}]/gu;
const WHITESPACE_CP_RE = /^\s$/u;

/** The display class minus tab/newline. */
function isProseStrippedCodePoint(cp: number): boolean {
  return cp !== 0x09 && cp !== 0x0a && isDisplayStrippedCodePoint(cp);
}

/** Strip + trim + cap at `maxCodePoints` without materialising the whole
 * string: short values take a plain replace; long ones scan and stop at the
 * cap, so oversized values cost O(cap) memory, not O(n). */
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
  // Trailing whitespace is held back (dropped) instead of filling the cap;
  // only the first `maxCodePoints` of an internal run are buffered.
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

/** Single-line display strip (controls including tab/newline removed).
 * Exported so `lib/storage/vault` shares this one implementation instead of
 * mirroring it; the vault tests pin parity with the schemas below. */
export function sanitizeBoundedString(value: string, maxCodePoints: number): string {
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

/** Machine string (ids, urls, hashes): sanitised, trimmed, capped at 4096
 * code points; blank becomes null so empty ids never reach clients. */
const MACHINE_STRING_MAX_CODEPOINTS = 4096;
const strOrNull = nullableString.transform((v) => {
  if (v === null || v === undefined) return v;
  const sanitized = sanitizeBoundedString(v, MACHINE_STRING_MAX_CODEPOINTS);
  return sanitized === '' ? null : sanitized;
});

/** Long prose (model descriptions): prose strip (tab/newline kept), trimmed,
 * capped at 8192 code points; blank becomes null. Null/missing preserved. */
const PROSE_STRING_MAX_CODEPOINTS = 8192;
const proseStrOrNull = nullableString.transform((v) => {
  if (v === null || v === undefined) return v;
  const sanitized = sanitizeBoundedProseString(v, PROSE_STRING_MAX_CODEPOINTS);
  return sanitized === '' ? null : sanitized;
});

/** Generation id rule (`gen-` + URL-safe tail, <=128 chars), shared with the
 * generation/activity screens so the bound cannot drift. */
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

/** Required model id: trimmed, rejected unless `isSafeIdentifier` passes.
 * The caller trims first, so the shared check sees exactly what the former
 * local mirror saw. (`openrouterModelId` imports only `./errors`, so this
 * import cannot cycle back into schemas.) */
const modelIdSchema = z.string().transform((v, ctx) => {
  const trimmed = v.trim();
  if (!isSafeIdentifier(trimmed)) {
    ctx.addIssue({ code: 'custom', message: 'Expected a safe model id' });
    return z.NEVER;
  }
  return trimmed;
});

/** Display name: sanitised and capped; blank becomes undefined (unsaid, so
 * `??` fallbacks fire) while explicit null stays null. */
const trimmedStrOrNull = nullableString.transform((v) => {
  if (v === null || v === undefined) return v;
  const sanitized = sanitizeDisplayString(v);
  return sanitized === '' ? undefined : sanitized;
});

/** Required display string whose type stays `string`: blank/missing/null
 * becomes 'Untitled' rather than failing the whole list over a cosmetic field. */
const displayRequiredString = z
  .union([z.string(), z.number()])
  .nullish()
  .transform((v) => {
    if (v === null || v === undefined) return 'Untitled';
    const sanitized = sanitizeDisplayString(String(v));
    return sanitized === '' ? 'Untitled' : sanitized;
  });

/** Required slug: sanitised; blank fails the row so maps never key at ''. */
const requiredSlug = z.string().transform((v, ctx) => {
  const sanitized = sanitizeDisplayString(v);
  if (sanitized === '') {
    ctx.addIssue({ code: 'custom', message: 'Expected a non-empty slug' });
    return z.NEVER;
  }
  return sanitized;
});

/** Required id: numeric ids coerce; blank/non-finite fails, so '' never keys
 * rows or builds degenerate `PATCH /byok/`-style calls. */
function requiredIdWith(label: string) {
  return z.union([z.string(), z.number()]).transform((v, ctx) => {
    if (typeof v === 'number' && !Number.isFinite(v)) {
      ctx.addIssue({ code: 'custom', message: `Expected a finite ${label}` });
      return z.NEVER;
    }
    const s = String(v).trim();
    if (s === '') {
      ctx.addIssue({ code: 'custom', message: `Expected a non-empty ${label}` });
      return z.NEVER;
    }
    return s;
  });
}
const requiredId = requiredIdWith('id');

/** Nullable string that degrades to null on type drift, preserving its record. */
const softStrOrNull = z.string().nullish().catch(null);

/** Fail-soft `trimmedStrOrNull`: drifted type -> null, blank -> undefined. */
const softDisplayStrOrNull = trimmedStrOrNull.catch(null);

/** Fail-soft `strOrNull` (4096 cap) for verbatim routing ids: a 256 cap would
 * silently truncate values the generation screen shows as complete/copyable. */
const softMachineStrOrNull = strOrNull.catch(null);

/** List total: same rule as `count` — non-negative integer, else null (unknown). */
const totalCount = count;

/** Sanitise a string list: strings only, trimmed/stripped/capped, blanks
 * dropped, deduped in order. [] stays [] (distinct from null "not stated"). */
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

/** Fail-soft string array capped at 24, matching what screens render, so an
 * unbounded server list is not retained whole in the persisted catalog. */
const BOUNDED_STRING_LIST_MAX = 24;
const boundedSoftStringArray = z
  .unknown()
  .transform((v): string[] | null => normalizeStringList(v, BOUNDED_STRING_LIST_MAX));

/** Containment list sanitised per entry (strip/trim/cap) but length-preserving:
 * blanks stay '' in place and null/[]/missing stay distinct, unlike the deduping
 * `softStringArray`. Non-string entries still fail. */
const sanitizedContainmentList = z.array(z.string().transform((v) => sanitizeDisplayString(v)));

/** Secret-shaped field names must never ride loose records into cache/state:
 * normalised name (lowercase, separators/trailing digits dropped) ending in a
 * credential suffix, an exact carrier name (bearer/auth/cookie/...), or a
 * secret stem + hash/value/material/data/payload/raw. No `hash` exemption:
 * declared hash fields are protected at the root by `knownKeys`. */
/** Credential stems whose `hash`/`value`-family compounds are secret-shaped. */
const SECRET_STEM_RE =
  /(key|secret|token|password|passwd|passphrase|pwd|pass|credential|auth|bearer|plaintext|api)/;

function isSecretShapedField(name: string): boolean {
  // Trailing digits stripped first so `key1`/`auth_token_2` match the rules
  // below; benign names (`sha256` -> `sha`) still match nothing.
  const n = name
    .toLowerCase()
    .replace(/[-_\s]/g, '')
    .replace(/\d+$/, '');
  // Canonical carriers (Authorization/Cookie/...) match neither rule below.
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
  // Secret stem + `hash` (e.g. `key_hash` with plaintext); declared hash
  // fields survive via root `knownKeys`. Bare `hash`/`metadata` are benign.
  if (n.includes('hash') && SECRET_STEM_RE.test(n)) {
    return true;
  }
  // No bare `data` suffix (`metadata` is benign; `*_data` hits the stem rule).
  // Collateral on unknown nested fields is the accepted safe direction.
  if (
    /(?:keys|key|secrets|secret|tokens|token|passwords|password|passwd|passphrase|pwd|pass|credentials|credential|plaintext|payloads|payload|raw|values)$/.test(
      n
    )
  ) {
    return true;
  }
  // Secret stem + value/material/data/payload/raw suffix (`token_value`,
  // `key_data`, ...); a benign stem (`somevalue`) is not.
  for (const suffix of ['value', 'values', 'material', 'data', 'payload', 'raw'] as const) {
    if (n.length > suffix.length && n.endsWith(suffix)) {
      const stem = n.slice(0, -suffix.length);
      if (SECRET_STEM_RE.test(stem)) {
        return true;
      }
    }
  }
  return false;
}

/** Secret-shaped VALUES under any name (`sk-...`, `Bearer ...`) are key
 * material too. Root-declared fields (`knownKeys`) are exempt (see strip). */
const SECRET_VALUE_RE = /sk-(?:or-v1|[a-z]+)-[A-Za-z0-9_-]{8,}/i;

function isSecretShapedValue(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  if (SECRET_VALUE_RE.test(value)) return true;
  // Any whitespace run after `Bearer` (tab-separated credentials included).
  return /^bearer\s+/i.test(value.trimStart());
}

/** Strip depth cap: JSON.parse accepts ~30k-deep nesting; beyond 64 the
 * subtree is replaced with {} (unknown extras by definition). */
const SECRET_STRIP_MAX_DEPTH = 64;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Recursively delete secret-shaped fields/values from a loose record
 * (iterative, depth-capped). `knownKeys` exempts declared root fields only;
 * `nestedKnownKeys` additionally exempts declared nested NAMES (the value
 * check still applies), for fields like `min_prompt_tokens`. */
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
    // Array elements have no name: redact secret values to '' (keep indices).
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

/** Allowlist pick: keep only declared fields, dropping every unknown extra
 * on the PII-densest records (members, workspaces, budgets, BYOK, credits). */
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

/** Read-side enum the server may extend: any string parses (known values
 * verbatim; unknown ones display-sanitised) and is cast to the known union.
 * Display code must render verbatim, never assume exhaustiveness. */
function openReadEnum<const T extends readonly [string, ...string[]]>(values: T) {
  return z.union([z.enum(values), z.string()]).transform((v) => {
    // Known values pass verbatim; unknown ones render as labels, so they
    // alone go through the display sanitiser.
    if ((values as readonly string[]).includes(v)) return v as T[number];
    return sanitizeDisplayString(v) as T[number];
  });
}

/** Reset cadence, normalised: trim/lowercase, blank -> 'lifetime'. Unknown
 * cadences survive lowercased, cast to the known union (render verbatim). */
const resetIntervalSchema = z.string().transform((v) => {
  const n = v.trim().toLowerCase();
  return (n === '' ? 'lifetime' : n) as 'daily' | 'weekly' | 'monthly';
});

/** Per-row isolation for public catalog lists only: one bad row drops alone,
 * but a non-empty array with zero survivors fails (total shape drift, not an
 * empty catalog). Security records (guardrails, BYOK, ...) stay strict. */
function isolateRows<T extends z.ZodType>(rowSchema: T) {
  return z.array(z.unknown()).transform((rows, ctx) => {
    const kept: z.infer<T>[] = [];
    for (const row of rows) {
      const parsed = rowSchema.safeParse(row);
      if (parsed.success) kept.push(parsed.data);
    }
    // Zero survivors from a non-empty array is shape drift, not an empty
    // catalog: fail here; `.catch(null)` sites still swallow it to null.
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

/** `limit_reset` is open on the wire: unknown cadences parse verbatim (never
 * swallowed to undefined, which means "never resets"). Narrow at display. */
export const limitResetSchema = z
  .string()
  .nullish()
  .transform((v) => {
    if (v === null || v === undefined) return v;
    // Sanitised like `trimmedStrOrNull`; blank after stripping reads as null.
    const sanitized = sanitizeDisplayString(v);
    return sanitized === '' ? null : sanitized;
  })
  .catch(null);

/** Free-tier quota: any drift degrades the whole block to null rather than
 * failing the `/key` parse the app uses to discover its credential class. */
export const freeModelQuotaSchema = z
  .looseObject({
    limit: numericRequired,
    used: numericRequired,
    remaining: numericRequired,
  })
  .nullish()
  .catch(null);

/** `GET /api/v1/key`. Declared fields exempt from the secret strip at the
 * root (`is_management_key` ends in `key`); the record seeds the query cache. */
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
      // Blank label -> undefined so the mask fallback fires, not a blank name.
      label: trimmedStrOrNull,
      limit: numeric,
      limit_remaining: numeric,
      limit_reset: limitResetSchema,
      // Fail-soft booleans: drift -> null, never a failed `/key` parse.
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

/** `GET /api/v1/credits` (management key): flat record, allowlist-picked. */
const CREDITS_KNOWN_KEYS = new Set(['total_credits', 'total_usage']);

/** Allowlist-picked so no unknown extra rides the credits record into cache. */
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
  // No `include_usage` on this route; `include_byok_in_limit` is optional
  // (unspecified), not "off".
  usage: numeric,
  usage_daily: numeric,
  usage_weekly: numeric,
  usage_monthly: numeric,
  // BYOK spend (own upstream keys), distinct from the `usage*` figures above.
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

/** `/keys` is loose and its POST sibling is the raw secret, so recursively
 * strip secret-shaped extras from the data record (the one-time `key` on
 * `createdApiKeySchema` is added afterwards and survives). */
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
  // Public hashes: exempt at root; unknown nested `*hash*` fields still strip.
  'allowed_api_key_hashes',
]);

const apiKeyRecordSchema = apiKeySchema.transform(
  (v) => stripSecretShapedFields(v, API_KEY_KNOWN_KEYS) as typeof v
);
export type ApiKeyRecord = z.infer<typeof apiKeyRecordSchema>;

export const apiKeyListSchema = envelope(z.array(apiKeyRecordSchema));

/** Single-record envelope `{data: <key>}` for GET/PATCH `/keys/{hash}`
 * (list and POST wrap differently around the same record). */
export const apiKeyEnvelopeSchema = envelope(apiKeyRecordSchema);

/** `POST /api/v1/keys`: the only raw-key return. Body is `{data, key}` with
 * the secret as a top-level sibling; output flattens the record plus `key`. */
export const createdApiKeySchema = z
  .looseObject({
    // Bounded at 4096 like `strOrNull`; never truncate: over-long fails the
    // parse (the create flow treats that as an ambiguous, maybe-minted key).
    key: z.string().min(1).max(4096),
    data: apiKeyRecordSchema,
  })
  .transform((res) => ({ ...res.data, key: res.key }));

/* -------------------------------------------------------- GET /activity -- */

/** `GET /api/v1/activity`: 30-day rollup by (date x model x endpoint).
 * Per-field fail-soft; row allowlist-picked; per-row isolated on parse. */
/** Per-field fail-soft: one drifted column degrades to null, not the rollup. */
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

/** Flat row, allowlist-picked: extras never ride into cache/screen state. */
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

/** Per-row isolation: a non-object row drops alone; drifted fields -> null. */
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

/** Analytics rows are dynamic string-or-number maps; `lib/analytics/rows.ts`
 * narrows cells at read time. Per-row isolated so one bad row cannot fail
 * every analytics screen. */
export const analyticsQuerySchema = z.looseObject({
  data: z.looseObject({
    // Cells arrive as strings or numbers; narrowing happens at read time in
    // `lib/analytics/rows.ts`. Per-row isolated so one bad row drops alone.
    data: isolateRows(z.record(z.string(), z.unknown())),
    metadata: z.looseObject({
      // Unused metadata: null/missing must not kill otherwise-good rows.
      query_time_ms: numeric,
      row_count: numeric,
      // Optional: malformed drops to undefined, never the rows.
      truncated: z.boolean().nullish().catch(undefined),
    }),
    cachedAt: numeric,
    // Optional, like `truncated`. An unreadable entry is still a warning:
    // dropping the array would pass off unfiltered figures as filtered.
    warnings: z
      .array(z.unknown())
      .transform((entries) =>
        entries.map((entry) => (typeof entry === 'string' ? entry : 'Unreadable warning'))
      )
      .nullish()
      .catch(undefined),
  }),
});

/* -------------------------------------------------------------- /models -- */

/** Prices arrive as stringified decimals; `-1` means "not priced" -> null. */
const priceString = z
  .unknown()
  .transform((v) => {
    // Only number/numeric-string is a price; anything else is unpriced (null),
    // never coerced (Number(true)=1, Number([])=0 would render wrong prices).
    if (typeof v !== 'string' && typeof v !== 'number') return null;
    const { text, value } = trimmedNumber(v);
    if (text === '' || !Number.isFinite(value) || value < 0) return null;
    return value;
  })
  // Outermost nullish: omitted pricing fields parse as undefined.
  .nullish();

/** Conditional price: applies only when ALL its present conditions match
 * (prompt-token threshold and/or daily UTC window, possibly wrapping midnight,
 * and/or utc_days). Every condition is independently optional: declaring one
 * required once failed the entire catalog over clock-window-only entries. */
/** Price fields shared by the pricing block and its overrides. */
const priceFields = {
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
};

const priceOverrideSchema = z.looseObject({
  min_prompt_tokens: numeric,
  /** Inclusive start of a daily UTC window, as an HHMM clock number. */
  utc_start: numeric,
  /** Exclusive end; `utc_start > utc_end` means the window wraps midnight. */
  utc_end: numeric,
  /** Weekday names, e.g. `["saturday", "sunday"]`. */
  utc_days: softStringArray.nullish(),
  ...priceFields,
});

export const modelPricingSchema = z.looseObject({
  ...priceFields,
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

/** Bounds for the server-shaped `benchmarks` bucket retained in the persisted
 * catalog: 32 groups x 32 metrics, far above real sets. */
const BENCHMARKS_MAX_GROUPS = 32;
const BENCHMARKS_MAX_METRICS_PER_GROUP = 32;

/** Sanitise group/metric keys (drop blank-after-sanitising) and cap retention.
 * Values stay unknown; the model screen re-bounds at render. */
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

/** Declared catalog fields exempt from the secret strip at the root; the
 * persisted catalog gets the recursive strip incl. record-unknown containers. */
/** Declared nested catalog names exempt from the strip's NAME check (value
 * check still applies): e.g. `min_prompt_tokens` ends in `tokens` but is a
 * pricing threshold declared fields depend on. */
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
    /** ISO-8601 date strings (not epoch numbers): declared numeric, every live
     * string value was silently dropped to null. */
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
    /** `alias_target` is an object `{name, slug}` on `~` redirect rows (absent
     * from `/models/user`); the array branch is a defensive fallback only. */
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

/** Endpoint `status`: wire sends integers (0/-2/-5 observed). 0 -> 'live',
 * negatives -> 'degraded', anything else -> null (unavailable). String forms
 * go through the same number rule; word statuses pass sanitised. */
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

/** Per-provider endpoint: own price/limits/uptime samples, and `tag` (the
 * routing slug). Fail-soft pricing so drift cannot drop the whole row. */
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

/** `{data: {id, name, description, architecture, endpoints}}` envelope. */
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

const PROVIDER_KNOWN_KEYS = new Set([
  'name',
  'slug',
  'privacy_policy_url',
  'terms_of_service_url',
  'status_page_url',
  'headquarters',
  'datacenters',
]);

/** `GET /api/v1/providers`: use `slug`, never one derived from `name`.
 * Persisted like the catalog, so it gets the same recursive secret strip. */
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

/** `GET /api/frontend/v1/all-providers` (undocumented site route): read only
 * for `icon.url`; a parse failure degrades to the static logo table. */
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

/** Member id: numeric coerces to string; blank/non-finite becomes null (the
 * id-less path consumers already handle) instead of '' keying dedupe. */
const memberId = z
  .union([z.string(), z.number()])
  .nullish()
  .transform((v) => {
    if (v === null || v === undefined) return v;
    if (typeof v === 'number' && !Number.isFinite(v)) return null;
    const s = String(v).trim();
    return s === '' ? null : s;
  });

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

/** One roster shape with `total_count` (null = unreported), so a truncated
 * roster is distinguishable from a complete one. */
export const organizationMemberListSchema = z.looseObject({
  data: z.array(organizationMemberSchema),
  total_count: totalCount,
});

/* ------------------------------------------------------------------ byok -- */

/** `GET /api/v1/byok` (management key): the raw upstream key is never
 * returned; `label` is a masked snippet. Records are allowlist-picked. */
/** BYOK fields kept by allowlist pick: loose passthrough is how a server-sent
 * secret would reach cache/optimistic copies/screen state invisibly. */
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

/** `GET /api/v1/workspaces` (management key). A blank id fails honestly
 * (whole-list error beats a permanently stuck skeleton). */
/** Workspace id: numeric coerces; blank/non-finite fails the parse. */
const workspaceId = requiredIdWith('workspace id');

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

/** Per-workspace spend cap, allowlist-picked like the workspace record. */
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

/** Budgets list: enveloped `{data: [...]}` (same shape as the upsert reply);
 * a bare array is also accepted rather than erroring on an unwrapped reply. */
export const workspaceBudgetListSchema = z.union([
  envelope(z.array(workspaceBudgetSchema)),
  z.array(workspaceBudgetSchema),
]);

/** The single-budget route: the same envelope, with one budget inside. */
export const workspaceBudgetEnvelopeSchema = envelope(workspaceBudgetSchema);

/* ----------------------------------------------------------- guardrails -- */

/** `/guardrails` policy enums are open on read (unknown values parse and
 * render verbatim; write unions in `openrouter.ts` stay narrow). Non-strings
 * still fail. */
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
/** Shared delete confirmation: only `{deleted: true}` counts as a removal. */
const deletedResponseSchema = z.looseObject({ deleted: z.literal(true) });
export const deleteGuardrailResponseSchema = deletedResponseSchema;

/** Assignment counts: required non-negative integers. A malformed count is a
 * parse failure (rollback), never an invented 0 folded into cached tallies. */
export const assignedCountSchema = z.looseObject({ assigned_count: nonNegativeIntRequired });
export const unassignedCountSchema = z.looseObject({ unassigned_count: nonNegativeIntRequired });

/** Keys a guardrail governs; the read side denormalises name/label onto it. */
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

const MEMBER_ASSIGNMENT_KNOWN_KEYS = new Set([
  'id',
  'guardrail_id',
  'user_id',
  'organization_id',
  'assigned_by',
  'created_at',
]);

/** Members a guardrail governs; carries the org id, unlike the key form. */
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

/** `GET /api/v1/generation?id=`: nearly all fields are `T | null`, modelled
 * nullable. Per-field fail-soft; `provider_responses` isolates entries. */
/** Per-field fail-soft: one drifted field renders unavailable, alone. */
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

/** Generation content: only populated when logging was on at capture time;
 * 403/404 is a normal state. `input` stays unknown: the screen's resolver
 * owns shape discrimination. */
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

export const deleteKeyResponseSchema = deletedResponseSchema;
export const deleteBudgetResponseSchema = deletedResponseSchema;
export const deleteByokResponseSchema = deletedResponseSchema;

/* ----------------------------------------------------------------- oauth -- */

/** OAuth PKCE exchange: both `{data:{key}}` and bare `{key}` bodies accepted,
 * normalised by `normalizeOAuthExchange`. Key bounded like created keys:
 * over-long/empty fails here and degrades to `{key: ''}` upstream. */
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
/** Read-side `limit_reset` is open (see `limitResetSchema`). */
export type LimitReset = string | null | undefined;

export type ModelPricingOverride = NonNullable<ModelPricing['overrides']>[number];
