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

/* ------------------------------------------------------------------ utils -- */

/** Accepts a JSON number, or a numeric string (OpenRouter sends some as strings). */
const numeric = z
  .union([z.number(), z.string()])
  .nullish()
  .transform((v) => {
    // Trim first, mirroring `readNumber` in `lib/analytics/rows.ts`:
    // `Number(' ')` is a finite 0, so a whitespace-only cell would otherwise
    // coerce to a confident zero instead of unavailable (null). Genuine
    // padded values stay valid (' 1.25 ' → 1.25, ' 0 ' → 0).
    const s = typeof v === 'string' ? v.trim() : v;
    if (s === null || s === undefined || s === '') return null;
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

const strOrNull = z.string().nullable().optional();

/**
 * A display-name field (`name`, `provider_name`, `tag`) at the schema
 * boundary.
 *
 * `strOrNull` admits `''`, which slips straight through the `??` fallbacks
 * consumers write — a blank provider title, an empty React key, a tappable
 * copy of nothing (the model screen's `toProviderRow` already trims locally;
 * this moves that guard to the boundary so every consumer gets it). The
 * value is trimmed, and a value that is nothing but whitespace becomes
 * `undefined` — *unsaid*, exactly like a missing field — while an explicit
 * `null` stays `null`, so "server said none" and "blank cell" remain
 * distinguishable for the fields that already draw that line.
 */
const trimmedStrOrNull = strOrNull.transform((v) => {
  if (v === null || v === undefined) return v;
  const trimmed = v.trim();
  return trimmed === '' ? undefined : trimmed;
});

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

/** Fail-soft string array: non-strings filtered, non-arrays become null. */
const softStringArray = z.unknown().transform((v): string[] | null => {
  if (v === null || v === undefined) return null;
  if (!Array.isArray(v)) return null;
  return v.filter((x): x is string => typeof x === 'string');
});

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
const boundedSoftStringArray = z.unknown().transform((v): string[] | null => {
  if (v === null || v === undefined) return null;
  if (!Array.isArray(v)) return null;
  return v.filter((x): x is string => typeof x === 'string').slice(0, BOUNDED_STRING_LIST_MAX);
});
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
  return z.union([z.enum(values), z.string()]).transform((v) => v as T[number]);
}

/** The reset cadences both budget reads accept — now open to future values. */
const resetIntervalSchema = openReadEnum(['daily', 'weekly', 'monthly']);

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
 * non-array `data` still fails — that is a wrong envelope, not a bad row.
 */
function isolateRows<T extends z.ZodType>(rowSchema: T) {
  return z.array(z.unknown()).transform((rows) => {
    const kept: z.infer<T>[] = [];
    for (const row of rows) {
      const parsed = rowSchema.safeParse(row);
      if (parsed.success) kept.push(parsed.data);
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
export const limitResetSchema = z.string().nullish();

export const freeModelQuotaSchema = z
  .looseObject({
    limit: numericRequired,
    used: numericRequired,
    remaining: numericRequired,
  })
  .nullish();

/**
 * `GET /api/v1/key` — the only key-introspection route a regular API key can
 * call. `is_management_key` replaced the deprecated `is_provisioning_key`; we
 * read the new name and never branch on the old alias.
 */
export const keyInfoSchema = envelope(
  z.looseObject({
    label: strOrNull,
    limit: numeric,
    limit_remaining: numeric,
    limit_reset: limitResetSchema,
    include_byok_in_limit: z.boolean().nullish(),
    usage: numeric,
    usage_daily: numeric,
    usage_weekly: numeric,
    usage_monthly: numeric,
    byok_usage: numeric,
    byok_usage_daily: numeric,
    byok_usage_weekly: numeric,
    byok_usage_monthly: numeric,
    is_free_tier: z.boolean().nullish(),
    is_management_key: z.boolean().nullish(),
    is_provisioning_key: z.boolean().nullish(),
    creator_user_id: strOrNull,
    organization_id: strOrNull,
    workspace_id: strOrNull,
    allowed_data_regions: z.array(z.string()).nullish(),
    free_model_daily_requests: freeModelQuotaSchema,
    expires_at: strOrNull,
  })
);

/* ---------------------------------------------------- GET /api/v1/credits -- */

/**
 * `GET /api/v1/credits` — management key only. `total_usage` is documented as
 * total credits *used*; the app treats it as a magnitude and never as a
 * negative, so that a sign change server-side cannot flip the UI.
 */
export const creditsSchema = envelope(
  z.looseObject({
    total_credits: numeric,
    total_usage: numeric,
  })
);

/* ------------------------------------------------------------ /keys CRUD -- */

export const apiKeySchema = z.looseObject({
  hash: strOrNull,
  name: trimmedStrOrNull,
  label: strOrNull,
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
  is_free_tier: z.boolean().nullish(),
  is_provisioning_key: z.boolean().nullish(),
  is_management_key: z.boolean().nullish(),
  /** The real field name. There is no `blocked`; sending it is silently ignored. */
  disabled: z.boolean().nullish(),
  include_byok_in_limit: z.boolean().nullish(),
  external_user: strOrNull,
  creator_user_id: strOrNull,
  workspace_id: strOrNull,
  expires_at: strOrNull,
  created_at: strOrNull,
  updated_at: strOrNull,
});

export const apiKeyListSchema = envelope(z.array(apiKeySchema));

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
export const apiKeyEnvelopeSchema = envelope(apiKeySchema);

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
    key: z.string(),
    data: apiKeySchema,
  })
  .transform((res) => ({ ...res.data, key: res.key }));

/* -------------------------------------------------------- GET /activity -- */

/**
 * `GET /api/v1/activity` is a 30-completed-UTC-day rollup grouped by
 * (date × model × endpoint) — there is no per-request row and no pagination.
 * Management key required.
 */
export const activityItemSchema = z.looseObject({
  date: strOrNull,
  model: strOrNull,
  model_permaslug: strOrNull,
  endpoint_id: strOrNull,
  provider_name: trimmedStrOrNull,
  usage: numeric,
  byok_usage_inference: numeric,
  requests: numeric,
  prompt_tokens: numeric,
  completion_tokens: numeric,
  reasoning_tokens: numeric,
  workspace_id: strOrNull,
});

export const activitySchema = envelope(z.array(activityItemSchema));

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
    data: z.array(z.record(z.string(), z.unknown())),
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

export const modelSchema = z.looseObject({
  id: z.string(),
  canonical_slug: strOrNull,
  hugging_face_id: strOrNull,
  name: trimmedStrOrNull,
  created: numeric,
  description: strOrNull,
  context_length: numeric,
  architecture: z
    .looseObject({
      modality: strOrNull,
      input_modalities: softStringArray.nullish(),
      output_modalities: softStringArray.nullish(),
      tokenizer: strOrNull,
      instruct_type: strOrNull,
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
  benchmarks: z.record(z.string(), z.unknown()).nullish().catch(null),
  reasoning: z
    .looseObject({
      mandatory: softBool.nullish(),
      supported_efforts: boundedSoftStringArray.nullish(),
      default_effort: strOrNull,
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
});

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
    if (typeof v === 'string') return v.length > 0 ? v : null;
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
export const modelEndpointSchema = z.looseObject({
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
});

/**
 * The route returns the model *and* its endpoints together:
 * `{ data: { id, name, description, architecture, endpoints: [...] } }`.
 */
export const modelEndpointsEnvelopeSchema = envelope(
  z.looseObject({
    id: strOrNull,
    name: trimmedStrOrNull,
    description: strOrNull,
    architecture: z.record(z.string(), z.unknown()).nullish(),
    endpoints: isolateRows(modelEndpointSchema).nullish(),
  })
);

/* ----------------------------------------------------- catalog metadata -- */

/** `GET /api/v1/models/count`. Honors only `output_modalities`. */
export const modelCountSchema = envelope(z.looseObject({ count: numeric }));

/** `GET /api/v1/providers`. Use `slug`, never a slug derived from `name`. */
export const providerSchema = z.looseObject({
  name: trimmedStrOrNull,
  slug: z.string(),
  privacy_policy_url: strOrNull,
  terms_of_service_url: strOrNull,
  status_page_url: strOrNull,
  headquarters: strOrNull,
  datacenters: z.array(z.string()).nullish(),
});

/** Per-row isolated, like the catalog: a slugless provider row drops alone. */
export const providerListSchema = envelope(isolateRows(providerSchema));

/**
 * `GET /api/frontend/v1/all-providers` — the openrouter.ai site's own provider
 * list, **not** a documented API. Read for one field only: `icon.url`, which
 * the public `/providers` does not carry. Everything else is `loose` and
 * ignored, and the whole call degrades to the static logo table if the route
 * ever changes shape (a parse failure is an `ApiError`, not a crash).
 */
export const frontendProviderSchema = z.looseObject({
  slug: z.string(),
  name: trimmedStrOrNull,
  displayName: strOrNull,
  icon: z.looseObject({ url: strOrNull }).nullish(),
});

/** Per-row isolated, like the catalog: a slugless provider row drops alone. */
export const frontendProviderListSchema = envelope(isolateRows(frontendProviderSchema));

/**
 * `GET /api/v1/endpoints/zdr` — a flat list of endpoints, one per provider.
 *
 * `status` is the same undocumented integer code `/models/{id}/endpoints`
 * sends: all 925 rows sampled live on 2026-09-29 carry an integer, none a
 * string. Declaring `strOrNull` failed every row, and with it the whole list.
 */
export const zdrEndpointSchema = z.looseObject({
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
});

/**
 * `/endpoints/zdr` is enveloped like every other OpenRouter route — a bare
 * array schema could only ever throw a parse error against the real body.
 */
export const zdrEndpointListSchema = envelope(isolateRows(zdrEndpointSchema));

/** `GET /api/v1/organization/members` — the only source of member email. */
export const organizationMemberSchema = z.looseObject({
  id: strOrNull,
  first_name: strOrNull,
  last_name: strOrNull,
  email: strOrNull,
  role: strOrNull,
});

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
 * Field names (lowercased, with `_`/`-`/spaces stripped, so `api_key`,
 * `apiKey` and `API-KEY` all land on `apikey`) that must never ride along
 * in a parsed credential. The schema is `looseObject` for forward
 * compatibility, but loose passthrough is exactly how a server-sent secret
 * would otherwise be carried — invisibly — into the query cache, optimistic
 * copies and screen state. Stripping at this boundary keeps the "the raw
 * key is never returned" property enforced by the client rather than
 * assumed of the server; a future API field with one of these names is
 * dropped, which is the safe direction for a credential record.
 */
const SECRET_SHAPED = new Set([
  'key',
  'secret',
  'apikey',
  'token',
  'accesstoken',
  'authtoken',
  'password',
  'passwd',
  'credential',
  'credentials',
  'rawkey',
  'plaintext',
  'plaintextkey',
  'privatekey',
  'secretkey',
  'clientsecret',
  'providerkey',
  'authkey',
  'bearer',
]);

function isSecretShapedField(name: string): boolean {
  return SECRET_SHAPED.has(name.toLowerCase().replace(/[-_\s]/g, ''));
}
export const byokCredentialSchema = z
  .looseObject({
    id: z.string(),
    /** Stable public identifier, a UUID. */
    provider: strOrNull,
    label: strOrNull,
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
    allowed_models: z.array(z.string()).nullish(),
    allowed_api_key_hashes: z.array(z.string()).nullish(),
    allowed_user_ids: z.array(z.string()).nullish(),
    sort_order: z.number().nullish(),
    created_at: strOrNull,
  })
  .transform((v) => {
    const out: Record<string, unknown> = { ...(v as Record<string, unknown>) };
    for (const k of Object.keys(out)) if (isSecretShapedField(k)) delete out[k];
    return out as typeof v;
  });

export const byokCredentialListSchema = z.looseObject({
  data: z.array(byokCredentialSchema).nullish(),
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
export const workspaceSchema = z.looseObject({
  id: z.string(),
  name: z.string(),
  slug: strOrNull,
  description: strOrNull,
  default_text_model: strOrNull,
  default_image_model: strOrNull,
  default_provider_sort: strOrNull,
  default_guardrail_id: strOrNull,
  disabled_server_tools: z.array(z.string()).nullish(),
  include_byok_in_budgets: z.boolean().nullish(),
  is_observability_io_logging_enabled: z.boolean().nullish(),
  is_observability_broadcast_enabled: z.boolean().nullish(),
  is_data_discount_logging_enabled: z.boolean().nullish(),
  io_logging_sampling_rate: z.number().nullish(),
  io_logging_api_key_ids: z.array(z.number()).nullish(),
  created_at: strOrNull,
  updated_at: strOrNull,
  created_by: strOrNull,
});

export const workspaceListSchema = z.looseObject({
  data: z.array(workspaceSchema).nullish(),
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
export const workspaceBudgetSchema = z.looseObject({
  id: strOrNull,
  workspace_id: strOrNull,
  limit_usd: numericRequired,
  /** Null means a lifetime (one-time) budget rather than a resetting one.
   * Open on read: a future cadence (e.g. `yearly`) parses verbatim. */
  reset_interval: resetIntervalSchema.nullish(),
  created_at: strOrNull,
  updated_at: strOrNull,
});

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

export const guardrailSchema = z.looseObject({
  id: z.string(),
  name: z.string(),
  description: strOrNull,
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
  allowed_models: z.array(z.string()).nullish(),
  ignored_models: z.array(z.string()).nullish(),
  allowed_providers: z.array(z.string()).nullish(),
  ignored_providers: z.array(z.string()).nullish(),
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
});

export const guardrailListSchema = z.looseObject({
  data: z.array(guardrailSchema).nullish(),
  // Nullable: null = unknown total (see `byokCredentialListSchema`).
  total_count: totalCount,
});

export const guardrailEnvelopeSchema = envelope(guardrailSchema);
export const deleteGuardrailResponseSchema = z.looseObject({ deleted: z.literal(true) });

/**
 * The four assignment writes answer a count and nothing else. Required and
 * numeric, so they go through the helper that refuses to invent a 0 — a
 * silently-zeroed count would report "assigned 0 keys" for a policy that is in
 * fact in force.
 */
export const assignedCountSchema = z.looseObject({ assigned_count: numericRequired });
export const unassignedCountSchema = z.looseObject({ unassigned_count: numericRequired });

/**
 * Which keys a guardrail governs. The read side denormalises the key's own
 * `name`/`label` onto the assignment, so a list of assignments is readable
 * without a second call to `/keys`.
 */
export const keyAssignmentSchema = z.looseObject({
  id: strOrNull,
  guardrail_id: strOrNull,
  key_hash: z.string(),
  key_name: strOrNull,
  key_label: strOrNull,
  assigned_by: strOrNull,
  created_at: strOrNull,
});

/** Which members a guardrail governs. Carries the org id, unlike the key form. */
export const memberAssignmentSchema = z.looseObject({
  id: strOrNull,
  guardrail_id: strOrNull,
  user_id: z.string(),
  organization_id: strOrNull,
  assigned_by: strOrNull,
  created_at: strOrNull,
});

export const keyAssignmentListSchema = z.looseObject({
  data: z.array(keyAssignmentSchema).nullish(),
  // Nullable: null = unknown total (see `byokCredentialListSchema`).
  total_count: totalCount,
});

export const memberAssignmentListSchema = z.looseObject({
  data: z.array(memberAssignmentSchema).nullish(),
  total_count: totalCount,
});

/* ---------------------------------------------------------- /generation -- */

export const providerResponseSchema = z.looseObject({
  status: numeric,
  endpoint_id: strOrNull,
  id: strOrNull,
  is_byok: z.boolean().nullish(),
  latency: numeric,
  model_permaslug: strOrNull,
  /**
   * A ~160-value closed enum that OpenRouter marks `unknown-values: allow`, so
   * this stays a plain string and the UI renders unknown providers verbatim.
   */
  provider_name: trimmedStrOrNull,
  /**
   * Also an open string: the spec declares `enum: ["flex","priority"]` with
   * `x-speakeasy-unknown-values: allow`, so a new tier would fail the whole
   * generation response. The only consumer renders the value verbatim as
   * `${tier} tier`, so it needs no narrowing.
   */
  routed_service_tier: strOrNull,
});

/**
 * `GET /api/v1/generation?id=`. 38 of 44 fields are required, but nearly all
 * are `T | null` — so they are modelled as nullable and the UI renders an
 * explicit placeholder rather than a blank.
 */
export const generationSchema = envelope(
  z.looseObject({
    id: z.string(),
    upstream_id: strOrNull,
    total_cost: numeric,
    usage: numeric,
    cache_discount: numeric,
    upstream_inference_cost: numeric,
    created_at: strOrNull,
    model: strOrNull,
    app_id: numeric,
    streamed: z.boolean().nullish(),
    cancelled: z.boolean().nullish(),
    provider_name: trimmedStrOrNull,
    latency: numeric,
    moderation_latency: numeric,
    generation_time: numeric,
    first_byte_time: numeric,
    finish_reason: strOrNull,
    native_finish_reason: strOrNull,
    service_tier: strOrNull,
    tokens_prompt: numeric,
    tokens_completion: numeric,
    native_tokens_prompt: numeric,
    native_tokens_completion: numeric,
    native_tokens_completion_images: numeric,
    native_tokens_reasoning: numeric,
    native_tokens_cached: numeric,
    num_media_prompt: numeric,
    num_input_audio_prompt: numeric,
    num_media_completion: numeric,
    num_search_results: numeric,
    num_fetches: numeric,
    web_search_engine: strOrNull,
    origin: strOrNull,
    is_byok: z.boolean().nullish(),
    external_user: strOrNull,
    api_type: strOrNull,
    preset_id: strOrNull,
    router: strOrNull,
    provider_responses: z.array(providerResponseSchema).nullish(),
    user_agent: strOrNull,
    http_referer: strOrNull,
    data_region: strOrNull,
    workspace_id: strOrNull,
    request_id: strOrNull,
    session_id: strOrNull,
    response_cache_source_id: strOrNull,
  })
);

export const generationContentErrorAttemptSchema = z.looseObject({
  // Nullable like every sibling field: a non-HTTP provider failure may carry
  // no numeric code, and that must not fail the whole content envelope.
  code: numeric,
  message: strOrNull,
  provider_name: trimmedStrOrNull,
  raw: strOrNull,
});

export const generationContentErrorSchema = z.looseObject({
  status: numeric,
  message: strOrNull,
  provider_name: trimmedStrOrNull,
  raw: strOrNull,
  previous_errors: z.array(generationContentErrorAttemptSchema).nullish(),
});

/**
 * `GET /api/v1/generation/content?id=` — only populated when Input & Output
 * Logging was enabled *at the time the generation was made*; there is no
 * backfill, so a 403/404 here is a normal state the UI must handle.
 */
export const generationContentSchema = envelope(
  z.looseObject({
    input: z
      .union([
        z.looseObject({ prompt: z.string() }),
        z.looseObject({ messages: z.array(z.unknown()) }),
      ])
      .nullish(),
    output: z
      .looseObject({
        completion: strOrNull,
        reasoning: strOrNull,
      })
      .nullish(),
    error: generationContentErrorSchema.nullish(),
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
export const oauthExchangeBareSchema = z.looseObject({ key: z.string(), user_id: strOrNull });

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
