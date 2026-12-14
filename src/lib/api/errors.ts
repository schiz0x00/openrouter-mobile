/**
 * Typed errors for the OpenRouter API layer.
 *
 * Every failure the app can encounter is funnelled into `ApiError` so that the
 * UI can branch on a stable discriminant instead of sniffing status codes at
 * fifteen call sites. The user-facing `message` is deliberately written to be
 * safe to render directly: it never embeds the credential, a raw response
 * body, or unbounded server text. The one exception is the 200-level
 * `{success:false, error:{message}}` envelope the client's `attempt` turns
 * into an `ApiError` (`client.ts`): even there the headline is app-owned
 * (`'OpenRouter rejected the request.'`) and the server's own words —
 * single-lined and word-boundary truncated — ride as the *remedy*, because
 * the refusal names the field the caller got wrong and hiding that is
 * worse than showing it at secondary size.
 */

import { formatWaitDuration } from '../format/dates';
import { CREDITS_URL, KEYS_URL, MANAGEMENT_KEYS_URL } from './capabilities';

export type ApiErrorKind =
  | 'offline'
  | 'timeout'
  /**
   * The caller aborted — the user left the screen, or a query was cancelled.
   * Distinct from `timeout` on purpose: a cancellation is a fact about *this*
   * app's lifecycle, and replaying the request would keep an unmounted
   * screen's request chain alive for the length of the whole backoff.
   */
  | 'cancelled'
  | 'unauthorized'
  | 'forbidden_management_key'
  /** 403 that is not about the credential class. */
  | 'forbidden'
  | 'insufficient_credits'
  | 'rate_limited'
  | 'not_found'
  | 'bad_request'
  | 'server'
  | 'parse'
  | 'unknown';

export interface ApiErrorOptions {
  kind: ApiErrorKind;
  status?: number;
  /** OpenRouter's `error.code`, when present. */
  code?: number | string;
  /** Short, safe-to-render explanation. */
  message: string;
  /**
   * What the user can do next. Rendered as a secondary line. `null` explicitly
   * suppresses the kind-default remedy — the `remedyUrl` pattern below,
   * applied to the text: without it a `server` error could never render
   * remedy-free, because `??` would resurrect the kind default. `undefined`
   * keeps the kind default.
   */
  remedy?: string | null;
  /**
   * Whether the failed request actually carried the credential. `false` is
   * only ever set by a transport that provably sent none (`auth: false` in
   * `client.ts`'s `attempt`, which attaches `Authorization` only when auth is
   * on): a 401/403 (or a credits/management hint on another 4xx) from such a
   * request cannot be the user's key's fault, so the classifier writes
   * neutral copy instead of key/account-blaming copy. Left
   * `undefined` by constructions that do not know (legacy/direct sites),
   * which read as "a key was presented" — the historical assumption.
   */
  authenticated?: boolean;
  /**
   * The tappable destination behind a URL-bearing remedy. A string overrides
   * the kind-derived link `ErrorState` would otherwise render (the tier-aware
   * 401 remedy: a Management key belongs on the management-keys page, not the
   * inference-keys page); `null` explicitly suppresses the link — the remedy
   * text names both pages, or the request carried no credential at all, so a
   * one-tap link derived from `kind` alone would send the reader to a page
   * for a key that does not apply. `undefined` keeps the kind default.
   */
  remedyUrl?: string | null;
  /** Whether retrying the identical request could plausibly succeed. */
  retryable?: boolean;
  /**
   * Milliseconds the server asked us to wait (`Retry-After`), when it sent one.
   * Carried on the error so the retry loop can decide whether the wait is short
   * enough to sit through, and the UI can say "try again in 60s" instead of the
   * vague "wait a moment".
   */
  retryAfterMs?: number;
  /**
   * Epoch-ms deadline the server-named wait ends at. Derived from
   * `retryAfterMs` at construction when not supplied, so a countdown in the UI
   * measures *remaining* time from the deadline instead of restarting the full
   * wait every time the error state remounts.
   */
  retryAfterUntil?: number;
  /**
   * The underlying failure, retained for diagnostics only — never rendered.
   * Stored non-enumerable (the vault's `VaultReadUnavailable` treatment) so
   * serialising or crash-reporting an `ApiError` cannot ship it, and bounded
   * by the constructor: a parsed wire body (anything that is not an `Error`)
   * is reduced to {@link ApiErrorCauseSummary} rather than retained whole
   * (see `summarizeApiErrorCause`).
   */
  cause?: unknown;
}

/**
 * The longest server-named `Retry-After` wait the client will sit through
 * itself (in `client.ts`'s retry loop). Above it the request fails fast with
 * the wait carried on the error, and {@link withRetryAfter} names the real
 * wait in the remedy instead of the generic "wait a moment".
 */
export const MAX_HONOURED_RETRY_AFTER_MS = 5_000;

/**
 * The longest server-named `Retry-After` wait this app will honour at all
 * (one hour). `client.ts`'s `parseRetryAfter` already clamps the wire header
 * to this bound, but {@link withRetryAfter} is also callable with a directly
 * constructed wait — the connect probe and any future caller included — so
 * the clamp lives here too, at the one rebuild both transport paths share:
 * an unbounded wait would otherwise stamp an unbounded `retryAfterUntil`
 * deadline gating `connect()`/`verify()` for the life of the process.
 */
export const MAX_RETRY_AFTER_MS = 3_600_000;

/**
 * The tier-blind 401 remedy: a rejected key of unknown class is told where
 * *both* credential classes are created — naming both full verified paths,
 * not the bare domain (a homepage-hunting detour through Settings was the
 * strand this copy once imposed on exactly the Connect user with a rejected
 * paste) — and carries no tappable link (`remedyUrl: null` below): two
 * destinations cannot share one link row, and linking the inference-keys
 * page from a revoked Management key silently downgraded the reader out of
 * Management capabilities. The verify/connect layer replaces this with the
 * tier-specific page via {@link withUnauthorizedTierRemedy} when the stored
 * profile's tier is known.
 */
export const UNAUTHORIZED_REMEDY_BOTH_PAGES =
  'Check the key, or create a new regular key at openrouter.ai/settings/keys, or a Management key at openrouter.ai/settings/management-keys.';

const KIND_DEFAULTS: Record<
  ApiErrorKind,
  { retryable: boolean; remedy?: string; remedyUrl?: string | null }
> = {
  offline: { retryable: true, remedy: 'Check your connection and try again.' },
  // No remedy: `timeout` is retryable, so `ErrorState` renders the filled
  // "Try again" button — a remedy paraphrasing it ("The request took too
  // long. Try again.") stacked the same sentence twice above the button,
  // the duplication already removed for `unknown` below. The headline
  // ("OpenRouter took too long to respond.") carries the fact; the button
  // carries the action.
  timeout: { retryable: true },
  // No remedy: a cancellation is never user-facing — the user is the one who
  // caused it, and react-query discards the error rather than rendering it.
  cancelled: { retryable: false },
  unauthorized: {
    retryable: false,
    remedy: UNAUTHORIZED_REMEDY_BOTH_PAGES,
    // No kind-derived link: the tier-blind remedy names two pages, and a
    // one-tap link to the inference-keys page is wrong for exactly the
    // Management-key readers this copy serves. The tier-aware rebuild
    // supplies the right URL when the tier is known.
    remedyUrl: null,
  },
  forbidden_management_key: {
    retryable: false,
    remedy:
      'This screen needs a Management API key, which is created on openrouter.ai/settings/management-keys.',
    remedyUrl: MANAGEMENT_KEYS_URL,
  },
  // No remedy: a generic 403 carries no actionable next step, and the previous
  // generation-specific copy ("returns a request to the key that made it")
  // leaked onto every screen that renders `ErrorState` — keys, budgets,
  // BYOK — where there is no request at all. The generation screen supplies
  // its own forbidden explanation (`GenerationErrorCard`), so nothing is lost
  // there; everywhere else the message alone says what happened.
  forbidden: { retryable: false },
  insufficient_credits: {
    retryable: false,
    // The settings path, not `openrouter.ai/credits`: the bare /credits URL
    // 308-redirects, and a remedy the user has to follow through a redirect is
    // a remedy that reads as a broken link.
    remedy: 'Add credits at openrouter.ai/settings/credits.',
    remedyUrl: CREDITS_URL,
  },
  rate_limited: { retryable: true, remedy: 'Wait a moment before retrying.' },
  not_found: { retryable: false },
  bad_request: { retryable: false },
  // No remedy, for the same reason as `timeout`/`unknown` above: retryable,
  // so the button already says "Try again" and a paraphrasing remedy
  // ("OpenRouter had a problem. Try again shortly.") only repeated it.
  server: { retryable: true },
  parse: { retryable: false },
  // No remedy: `unknown` is retryable, so `ErrorState` already renders a
  // filled "Try again" button above which a literal "Try again." remedy
  // read as the same sentence twice — and made card heights jump as the
  // failure kind changed between attempts (forbidden/not_found are
  // headline-only). The button says it; the remedy adds nothing.
  unknown: { retryable: true },
};

/**
 * The bounded shape a retained wire body is reduced to: the status, the
 * validated envelope code, and the server's message truncated to
 * {@link MAX_CAUSE_MESSAGE_CHARS}. Everything else a body carried (its data
 * payload, metadata, up to the client's 16MB buffer cap) is dropped — no
 * production code reads `ApiError.cause` for display, so retaining the whole
 * parsed body in a credential-store error or a days-long query-cache entry
 * bought nothing but memory on a low-end phone.
 */
export interface ApiErrorCauseSummary {
  status?: number;
  code?: number | string;
  message?: string;
}

/** The longest server message retained on a cause summary. */
export const MAX_CAUSE_MESSAGE_CHARS = 200;

function truncateCauseMessage(message: string): string {
  if (message.length <= MAX_CAUSE_MESSAGE_CHARS) return message;
  return `${message.slice(0, MAX_CAUSE_MESSAGE_CHARS - 1)}…`;
}

/**
 * Bounds a `cause` for retention on an `ApiError`. `Error` causes (transport
 * failures, schema/Zod errors, vault errors — app-generated, identity relied
 * on by diagnostics and tests) pass through unchanged. Anything else is a
 * parsed wire body or a thrown non-`Error` value: reduced to an
 * {@link ApiErrorCauseSummary} (status + validated code + truncated envelope
 * message), which is idempotent — re-bounding a summary (the
 * `withRetryAfter`/`withUnauthorizedTierRemedy` rebuilds pass `error.cause`
 * straight back through the constructor) yields the same summary.
 */
export function summarizeApiErrorCause(
  cause: unknown,
  status?: number,
  code?: number | string
): unknown {
  if (cause instanceof Error) return cause;
  const summary: ApiErrorCauseSummary = {};
  if (status !== undefined) summary.status = status;
  if (typeof cause === 'string') {
    if (code !== undefined) summary.code = code;
    summary.message = truncateCauseMessage(cause);
    return summary;
  }
  if (cause !== null && typeof cause === 'object') {
    const envelope = extractEnvelope(cause);
    const resolvedCode = envelope?.code ?? code;
    if (resolvedCode !== undefined) summary.code = resolvedCode;
    if (envelope?.message !== undefined) {
      summary.message = truncateCauseMessage(envelope.message);
    }
    return summary;
  }
  if (code !== undefined) summary.code = code;
  return summary;
}

export class ApiError extends Error {
  readonly kind: ApiErrorKind;
  readonly status?: number;
  readonly code?: number | string;
  readonly remedy?: string;
  readonly authenticated?: boolean;
  readonly remedyUrl?: string | null;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly retryAfterUntil?: number;

  constructor(options: ApiErrorOptions) {
    super(options.message);
    this.name = 'ApiError';
    this.kind = options.kind;
    this.status = options.status;
    this.code = options.code;
    // `!== undefined`, not bare `??`: `null` is an explicit "no remedy"
    // that must survive — `??` on its own would resurrect the kind default
    // (`server`'s "Try again shortly."), the same trap `remedyUrl` below
    // already avoids.
    this.remedy =
      options.remedy !== undefined
        ? (options.remedy ?? undefined)
        : KIND_DEFAULTS[options.kind].remedy;
    if (options.authenticated !== undefined) this.authenticated = options.authenticated;
    // `!== undefined`, not `??`: `null` is an explicit "no link" that must
    // survive — `??` would silently fall through to the kind default.
    this.remedyUrl =
      options.remedyUrl !== undefined ? options.remedyUrl : KIND_DEFAULTS[options.kind].remedyUrl;
    this.retryable = options.retryable ?? KIND_DEFAULTS[options.kind].retryable;
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
    if (options.retryAfterUntil !== undefined) {
      this.retryAfterUntil = options.retryAfterUntil;
    } else if (options.retryAfterMs !== undefined) {
      this.retryAfterUntil = Date.now() + options.retryAfterMs;
    }
    if (options.cause !== undefined) {
      // Non-enumerable, like the vault's errors: an `ApiError` lives in the
      // credential store and in query caches (`gcTime` up to days), and its
      // header promise is that observable state is "safe to serialise,
      // inspect and crash-report" — an enumerable `cause` broke that the
      // moment any serialiser walked the error. The retained value is also
      // bounded (`summarizeApiErrorCause`): a parsed wire body is reduced
      // to a small summary at this one construction point, so every caller
      // — including `client.ts`'s 2xx-envelope path, which passes its body
      // as `cause` — is covered without each site remembering to shrink it.
      Object.defineProperty(this, 'cause', {
        value: summarizeApiErrorCause(options.cause, options.status, options.code),
        enumerable: false,
      });
    }
  }

  /** True when the credential should be cleared and the user re-authenticated. */
  get isAuthFailure(): boolean {
    return this.kind === 'unauthorized';
  }

  /** True when a retry of the same request should be attempted automatically. */
  get shouldAutoRetry(): boolean {
    return this.retryable && this.kind !== 'unauthorized' && this.kind !== 'cancelled';
  }
}

export function isApiError(value: unknown): value is ApiError {
  return value instanceof ApiError;
}

/**
 * Milliseconds left of a server-named `Retry-After` wait, measured against the
 * deadline carried on the error — never a fresh restart of `retryAfterMs`, so
 * a remounted error state counts down what is actually left. Zero when the
 * wait has elapsed or the error carries no wait.
 */
export function retryAfterRemainingMs(error: ApiError, now: number = Date.now()): number {
  if (error.retryAfterUntil === undefined) return 0;
  return Math.max(0, error.retryAfterUntil - now);
}

/**
 * A bounded, never-understated wait duration in the app's compact dialect:
 * exact seconds under a minute ("45 seconds"), whole minutes rounded *up*
 * at/above it ("2m", "1h", "1h 30m") — the same rounding `ErrorState`'s
 * countdown uses (`formatWaitDuration` in `lib/format/dates.ts`), so
 * `formatCountdown`'s flooring (90s → "1m", inviting a retry 30s early) is
 * corrected by ceiling to the next whole minute first. One dialect for one
 * concept, at every magnitude: a raw-seconds rendering ("Wait 3600
 * seconds…") wrapped to two lines at 360dp and made the card a different
 * height depending on the server's wait.
 */
export function formatRetryAfterDuration(waitMs: number): string {
  if (!Number.isFinite(waitMs) || waitMs <= 0) return '1 second';
  // Ceil to whole seconds *first*: a fractional just-under-a-minute wait
  // (59_001–59_999ms — routine for an HTTP-date `Retry-After`, whose delta
  // is a whole-second target minus a fractional "now") would otherwise
  // delegate to `formatWaitDuration`, which switches on the raw ms and
  // ceils 59.5s to the wording "60 seconds" — while the same moment spoken
  // elsewhere reads "1m"/"1 minute". Seconds wording only when the ceiled
  // seconds are under a minute; at 60 ceiled seconds the minute-ceiling
  // dialect takes over.
  const seconds = Math.ceil(waitMs / 1000);
  if (seconds < 60) return formatWaitDuration(waitMs);
  return formatWaitDuration(seconds * 1000);
}

/**
 * The screen-reader form of {@link formatRetryAfterDuration}: the same
 * never-understated rounding (ceiled seconds, then ceiled minutes) with
 * units spelled out ("1 minute", "1 hour 30 minutes") instead of the
 * compact dialect a screen reader speaks letter-by-letter ("one em") or,
 * zero-padded, verbatim ("one h zero five em"). Visual copy keeps the
 * compact form; surfaces that expose the wait to assistive tech (retry
 * button names, hint labels, announcements) use this form, mirroring
 * `ErrorState`'s already-spelled retry-button name.
 */
export function formatRetryAfterDurationSpelled(waitMs: number): string {
  if (!Number.isFinite(waitMs) || waitMs <= 0) return '1 second';
  const seconds = Math.ceil(waitMs / 1000);
  if (seconds < 60) return `${seconds} second${seconds === 1 ? '' : 's'}`;
  const totalMinutes = Math.ceil(seconds / 60);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days} day${days === 1 ? '' : 's'}`);
  if (hours > 0) parts.push(`${hours} hour${hours === 1 ? '' : 's'}`);
  if (minutes > 0 || parts.length === 0) {
    parts.push(`${minutes} minute${minutes === 1 ? '' : 's'}`);
  }
  return parts.join(' ');
}

/** The remedy that names a server-requested wait: "Wait 1 second…" / "Wait 2m before trying again." / "Wait 1h …". */
export function retryAfterWaitRemedy(waitMs: number): string {
  return `Wait ${formatRetryAfterDuration(waitMs)} before trying again.`;
}

/** The spoken form of {@link retryAfterWaitRemedy}, for announcements/labels that are heard rather than seen. */
export function retryAfterWaitRemedySpelled(waitMs: number): string {
  return `Wait ${formatRetryAfterDurationSpelled(waitMs)} before trying again.`;
}

/**
 * Rebuilds `error` carrying a server-named `Retry-After` wait: the deadline is
 * stamped (`now + waitMs`) and, when the wait exceeds the window the client
 * will sit through ({@link MAX_HONOURED_RETRY_AFTER_MS}), the remedy names the
 * real wait instead of the vague default. Short waits keep the error's own
 * remedy. `retryable` is preserved explicitly — the kind default would lose
 * the one exception the classifier sets by hand (a 408's `retryable: true` on
 * kind `bad_request`).
 *
 * This is the one rebuild both transport paths share: the client's `attempt`
 * (`client.ts`) and the connect probe (`probeKey` in `state/credential.ts`),
 * which bypasses the client and previously dropped the header entirely.
 */
export function withRetryAfter(
  error: ApiError,
  retryAfterMs: number,
  now: number = Date.now()
): ApiError {
  const boundedRetryAfterMs = Math.min(retryAfterMs, MAX_RETRY_AFTER_MS);
  return new ApiError({
    kind: error.kind,
    status: error.status,
    code: error.code,
    message: error.message,
    // `?? null`, not bare `error.remedy`: an error whose remedy was
    // explicitly suppressed (`remedy: null` at construction) carries
    // `remedy === undefined`, and passing that back would resurrect the
    // kind default on the rebuild. `null` re-suppresses it.
    remedy:
      boundedRetryAfterMs > MAX_HONOURED_RETRY_AFTER_MS
        ? retryAfterWaitRemedy(boundedRetryAfterMs)
        : (error.remedy ?? null),
    retryable: error.retryable,
    authenticated: error.authenticated,
    remedyUrl: error.remedyUrl,
    retryAfterMs: boundedRetryAfterMs,
    retryAfterUntil: now + boundedRetryAfterMs,
    cause: error.cause,
  });
}

/**
 * Rebuilds a 401 carrying the remedy for the credential class that was
 * actually rejected. Non-`unauthorized` errors pass through unchanged.
 *
 * The tier is known only in the credential store (`state/credential.ts`):
 * the client cannot import it without a cycle, and a connect *candidate*
 * has no tier at all until the probe answers. So the layer that knows the
 * tier stamps it here — `verify()` from the stored profile, `connect()`
 * with `null` (tier unknown → the neutral both-pages remedy and no link).
 * A Management key rejected at launch verify is then sent to the
 * management-keys page instead of being silently downgraded by advice to
 * create a regular key.
 */
export function withUnauthorizedTierRemedy(
  error: ApiError,
  tier: 'management' | 'regular' | null | undefined
): ApiError {
  if (!error.isAuthFailure) return error;
  // A transport which provably sent no credential (`authenticated: false` —
  // client `attempt()` with no stored key: 'No key is connected.') must pass
  // through unchanged: rebuilding its remedy by tier would pair it with
  // contradictory 'create a new key at …/management-keys' advice.
  if (error.authenticated === false) return error;
  const base: ApiErrorOptions = {
    kind: error.kind,
    status: error.status,
    code: error.code,
    message: error.message,
    retryable: error.retryable,
    authenticated: error.authenticated,
    retryAfterMs: error.retryAfterMs,
    retryAfterUntil: error.retryAfterUntil,
    cause: error.cause,
  };
  if (tier === 'management') {
    return new ApiError({
      ...base,
      remedy: 'Check the key, or create a new one at openrouter.ai/settings/management-keys.',
      remedyUrl: MANAGEMENT_KEYS_URL,
    });
  }
  if (tier === 'regular') {
    return new ApiError({
      ...base,
      remedy: 'Check the key, or create a new one at openrouter.ai/settings/keys.',
      remedyUrl: KEYS_URL,
    });
  }
  return new ApiError({ ...base, remedy: UNAUTHORIZED_REMEDY_BOTH_PAGES, remedyUrl: null });
}

/**
 * The remedy as it should be *displayed* next to its tappable link row.
 *
 * A single-destination remedy embeds its full path in prose ("Add credits
 * at openrouter.ai/settings/credits.") and `ErrorState` then renders the
 * very same path again as the link row's label — the destination stated
 * twice, the prose URL orphaning onto its own line at narrow widths and
 * inflating the card for no gain. When the error carries a string
 * `remedyUrl` (so a link row will render), this strips the trailing path
 * from the prose ("Add credits."); the link row — and, on failure, the
 * "Couldn't open that page — go to … yourself." text — still name the
 * destination. With `remedyUrl: null` (the tier-blind both-pages remedy,
 * whose two paths have no link row) or no carried URL, the remedy is
 * returned unchanged, as it is for an unauthenticated error (no link ever
 * renders for one). The stored `error.remedy` is untouched, so surfaces
 * that render the remedy as plain text without a link row keep the full
 * destination. Callers must apply this only where the built-in link row
 * actually renders (not when a caller-supplied remedy action replaces it).
 */
export function displayRemedy(error: ApiError): string | undefined {
  const remedy = error.remedy;
  if (remedy === undefined) return undefined;
  if (error.authenticated === false) return remedy;
  const url = error.remedyUrl;
  if (typeof url !== 'string' || url === '') return remedy;
  const label = url.replace(/^https:\/\//, '');
  if (!remedy.includes(label)) return remedy;
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let shown = remedy
    // "…, which is created on <path>." → "…." (dropping the clause whole,
    // not leaving a dangling "which is created.").
    .replace(new RegExp(`,?\\s*(?:which|that) is created (?:at|on) ${escaped}`, 'i'), '')
    // "… at <path>." / "… on <path>." → "…."
    .replace(new RegExp(`\\s+(?:at|on|under) ${escaped}`), '')
    // Any remaining bare occurrence of the destination.
    .replace(label, '');
  shown = shown
    .replace(/\s+([.,;:!?])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim();
  // The remedy was nothing but the destination: the link row says it all.
  if (shown === '' || shown === '.') return undefined;
  if (!/[.!?]$/.test(shown)) shown += '.';
  return shown;
}

/* --------------------------------------------------------- retry budget -- */

/**
 * The one retry budget for a logical request: three HTTP attempts, owned by
 * the client (`client.ts`). React Query must not add its own attempts on top
 * of an `ApiError` — that multiplied a logical query to nine HTTP requests
 * (3 client attempts × 3 query executions). The QueryClient default therefore
 * retries only non-`ApiError` throws within a small failure budget
 * (`shouldRetryQuery(failureCount, error)` below, wired directly as the
 * QueryClient `retry` default in the root layout), which can only come
 * from programming faults outside the client's loop.
 */
export const API_MAX_ATTEMPTS = 3;

/**
 * The single retryable-status table, shared by the client loop and the
 * tests that pin it.
 *
 * 408/429/500/502/503/504 are transient by definition. 501 and 505 are
 * statements about the server that will still be true on a replay, so they
 * are excluded even though they classify as kind `server`; every other 4xx
 * (400 included, 401/402/403/404 as well) is a property of the request or the
 * credential, not of the moment, and replaying it only spends rate limit.
 */
const RETRYABLE_STATUSES: ReadonlySet<number> = new Set([408, 429, 500, 502, 503, 504]);

export function isRetryableStatus(status: number): boolean {
  return RETRYABLE_STATUSES.has(status);
}

/**
 * Whether the *client* should make another attempt after this failure.
 *
 * This is the eligibility predicate for one more client attempt, not for a
 * React Query replay: by the time an `ApiError` reaches React Query the
 * client has already spent `API_MAX_ATTEMPTS`, so the query layer retries
 * none of them (see `shouldRetryQuery`). The client loop additionally
 * honours a server-named `Retry-After` window that is too long to sit
 * through, which this predicate deliberately does not encode.
 *
 * A spent per-attempt deadline (`timeout`) is never replayed: replaying
 * would put a full `timeoutMs` of spinner in front of the user per attempt.
 */
export function shouldRetryApiError(error: unknown): boolean {
  const apiError = toApiError(error);
  if (apiError.kind === 'timeout') return false;
  if (!apiError.shouldAutoRetry) return false;
  if (apiError.status !== undefined && !isRetryableStatus(apiError.status)) return false;
  return true;
}

/**
 * The React Query gate: retry only failures the client never saw.
 *
 * Every fetch path in the app throws `ApiError` (the client converts
 * transport failures itself), so an `ApiError` here means the client's loop
 * already exhausted its budget or already decided the failure is final.
 * Anything else is a throw from outside that loop, where the query client's
 * small `failureCount < 2` budget remains a harmless safety net.
 */
export function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  return failureCount < 2 && !isApiError(error);
}

const MANAGEMENT_HINT = /only management keys|management key/i;
const CREDITS_HINT = /insufficient credits|not enough credits|add credits/i;

/**
 * Maps an HTTP response to an `ApiError`.
 *
 * OpenRouter's error envelope is `{ error: { code, message, metadata } }`, but
 * not every error path uses it, so the body is best-effort parsed and the
 * message is only ever used for *classification*, never for display — we build
 * our own display text so a hostile or malformed body cannot inject copy.
 *
 * `retryAfterMs` is the parsed `Retry-After` header when the caller read one
 * (the client does; the connect probe must too — see {@link withRetryAfter});
 * when supplied it is carried on the error with its deadline stamped.
 *
 * `options.authenticated` is threaded from the transport that made the
 * request (`client.ts` passes `(options.auth !== false)`): `false` means no
 * credential was attached, so a 401/402/403 is answered with neutral "this
 * request" copy — blaming "your key"/account for a refusal of a key-less public
 * request (a WAF/geo 403 on the catalog) sends a key-less reader hunting a
 * nonexistent key problem. `options.remedy`/`remedyUrl` let a caller that
 * knows more (the credential tier, via {@link withUnauthorizedTierRemedy}'s
 * sibling path) override the remedy and its link.
 */
export interface ErrorFromResponseOptions {
  authenticated?: boolean;
  remedy?: string | null;
  remedyUrl?: string | null;
}

export function errorFromResponse(
  status: number,
  body: unknown,
  retryAfterMs?: number,
  options?: ErrorFromResponseOptions
): ApiError {
  const error = errorFromResponseInternal(status, body, options);
  return retryAfterMs !== undefined ? withRetryAfter(error, retryAfterMs) : error;
}

/**
 * The bounded cause for a classified response error: the body's status,
 * validated envelope code and truncated message (see
 * {@link summarizeApiErrorCause}) — never the parsed body itself, which can
 * run to the client's 16MB buffer cap and would otherwise be retained whole
 * in credential/query state for days. (The `ApiError` constructor re-bounds
 * defensively, so a direct `cause: body` elsewhere is covered too; the
 * classifier sites pass the summary explicitly.)
 */
function responseBodyCause(
  status: number,
  body: unknown,
  envelope: ErrorEnvelope | null
): ApiErrorCauseSummary {
  return summarizeApiErrorCause(body, status, envelope?.code) as ApiErrorCauseSummary;
}

function errorFromResponseInternal(
  status: number,
  body: unknown,
  options?: ErrorFromResponseOptions
): ApiError {
  const envelope = extractEnvelope(body);
  const unauthenticated = options?.authenticated === false;

  if (status === 401) {
    if (unauthenticated) {
      // No key was presented, so no key can be blamed — and retrying is
      // plausible (a WAF edge rule clearing), which the presented-key 401
      // never is. `shouldAutoRetry` still excludes kind `unauthorized`, so
      // this only arms the manual retry affordances that read `retryable`.
      return new ApiError({
        kind: 'unauthorized',
        status,
        code: envelope?.code,
        message: 'OpenRouter did not accept this request.',
        // No default remedy: this branch is retryable, so the retry button
        // already says "Try again" — "Try again shortly." above it added
        // nothing (the caller may still supply its own via `options`).
        remedy: options?.remedy ?? null,
        remedyUrl: options?.remedyUrl ?? null,
        authenticated: false,
        retryable: true,
        cause: responseBodyCause(status, body, envelope),
      });
    }
    return new ApiError({
      kind: 'unauthorized',
      status,
      code: envelope?.code,
      message: 'OpenRouter did not accept this key.',
      remedy: options?.remedy,
      remedyUrl: options?.remedyUrl,
      authenticated: options?.authenticated,
      cause: responseBodyCause(status, body, envelope),
    });
  }

  if (status === 402) {
    if (unauthenticated) {
      // No credential was presented, so no account can be blamed: a 402
      // from a key-less public request (`auth: false` catalog/provider/icon
      // routes) must not render "Your OpenRouter account is out of
      // credits." plus the credits remedy/link — dead prose for a possibly
      // disconnected user, prescribing a top-up for a key never sent.
      // Mirror the unauthenticated 401/403 guards: neutral copy, no
      // link, retryable (a transient edge refusal can clear; the manual
      // retry affordances read `retryable`).
      return new ApiError({
        kind: 'insufficient_credits',
        status,
        code: envelope?.code,
        message: 'OpenRouter did not accept this request.',
        remedy: options?.remedy ?? null,
        remedyUrl: options?.remedyUrl ?? null,
        authenticated: false,
        retryable: true,
        cause: responseBodyCause(status, body, envelope),
      });
    }
    return new ApiError({
      kind: 'insufficient_credits',
      status,
      code: envelope?.code,
      message: 'Your OpenRouter account is out of credits.',
      remedy: options?.remedy,
      remedyUrl: options?.remedyUrl,
      authenticated: options?.authenticated,
      cause: responseBodyCause(status, body, envelope),
    });
  }

  if (status === 403) {
    // The unauthenticated guard runs *before* the management-hint test: a
    // key-less public request (the only `auth: false` routes) whose 403
    // body happens to mention "management key" must not be answered with
    // "create a Management key" copy (and its kind-default link) for a
    // credential that was never sent — creating one cannot fix a public
    // route. The request provably carried no key, so "your key" names
    // nothing; neutral copy, no link, and the same transient-retry
    // reading as the unauthenticated 401.
    if (unauthenticated) {
      return new ApiError({
        kind: 'forbidden',
        status,
        code: envelope?.code,
        message: 'OpenRouter did not allow this request.',
        // No default remedy, as on the unauthenticated 401: retryable, so
        // the button already says "Try again".
        remedy: options?.remedy ?? null,
        remedyUrl: options?.remedyUrl ?? null,
        authenticated: false,
        retryable: true,
        cause: responseBodyCause(status, body, envelope),
      });
    }
    const msg = envelope?.message ?? '';
    if (MANAGEMENT_HINT.test(msg)) {
      return new ApiError({
        kind: 'forbidden_management_key',
        status,
        code: envelope?.code,
        message: 'This feature requires a Management API key.',
        authenticated: options?.authenticated,
        cause: responseBodyCause(status, body, envelope),
      });
    }
    return new ApiError({
      // Not `forbidden_management_key`: this 403 is about permission for this
      // operation, not about the credential class. `GET /generation` is
      // available to a regular key, so telling the reader to create a
      // Management key is both false advice and, here, a class change that
      // would not fix it.
      kind: 'forbidden',
      status,
      code: envelope?.code,
      message: 'Your key is not allowed to perform this operation.',
      remedy: options?.remedy,
      remedyUrl: options?.remedyUrl,
      authenticated: options?.authenticated,
      cause: responseBodyCause(status, body, envelope),
    });
  }

  if (status === 429) {
    return new ApiError({
      kind: 'rate_limited',
      status,
      code: envelope?.code,
      message: 'Rate limit reached.',
      cause: responseBodyCause(status, body, envelope),
    });
  }

  if (status === 404) {
    return new ApiError({
      kind: 'not_found',
      status,
      code: envelope?.code,
      message: 'That resource no longer exists or is not available.',
      cause: responseBodyCause(status, body, envelope),
    });
  }

  if (status >= 500) {
    return new ApiError({
      kind: 'server',
      status,
      code: envelope?.code,
      message: 'OpenRouter returned a server error.',
      cause: responseBodyCause(status, body, envelope),
    });
  }

  if (status === 408) {
    // Explicit, and retryable: 408 is the one 4xx in the retryable-status
    // table (a server-side request timeout is transient by definition), but
    // the generic 4xx fallthrough below classifies it `bad_request` with
    // `retryable: false`, which silently made the client's inclusion of 408
    // dead code. The kind stays `bad_request` — the request was refused, not
    // the transport — and the retryable flag is what carries the exception.
    return new ApiError({
      kind: 'bad_request',
      status,
      code: envelope?.code,
      message: 'OpenRouter timed out the request.',
      // No remedy: `bad_request` has no kind-default remedy, and an explicit
      // "Try again." here only duplicated the filled retry button
      // `ErrorState` renders for this (retryable) error.
      retryable: true,
      cause: responseBodyCause(status, body, envelope),
    });
  }

  if (status >= 400) {
    const msg = envelope?.message ?? '';
    // The credits hint is gated on a credential having been presented, same
    // as the 401/403 guards above: a key-less public request whose 4xx body
    // mentions credits must not be told the (possibly disconnected) account
    // is out of credits. `remedyUrl` rides along with the hint — kind
    // `bad_request` is not one of `remedyLinkFor`'s link-deriving kinds, so
    // without the string URL the credits page was dead prose.
    const creditsHint = !unauthenticated && CREDITS_HINT.test(msg);
    return new ApiError({
      kind: 'bad_request',
      status,
      code: envelope?.code,
      message: creditsHint
        ? 'Your OpenRouter account is out of credits.'
        : 'OpenRouter rejected the request.',
      remedy: creditsHint ? 'Add credits at openrouter.ai/settings/credits.' : undefined,
      remedyUrl: creditsHint ? CREDITS_URL : undefined,
      authenticated: options?.authenticated,
      cause: responseBodyCause(status, body, envelope),
    });
  }

  return new ApiError({
    kind: 'unknown',
    status,
    message: 'This could not be loaded.',
    cause: responseBodyCause(status, body, envelope),
  });
}

interface ErrorEnvelope {
  code?: number | string;
  message?: string;
  metadata?: Record<string, unknown>;
}

function extractEnvelope(body: unknown): ErrorEnvelope | null {
  if (typeof body !== 'object' || body === null) return null;
  const outer = body as Record<string, unknown>;
  const source: Record<string, unknown> =
    typeof outer.error === 'object' && outer.error !== null
      ? (outer.error as Record<string, unknown>)
      : outer;
  // The wire fields are untrusted: a non-number/non-string `code` (object,
  // array, boolean, NaN/Infinity) must never be cast into `ApiError.code`
  // (typed `number | string`) — the same validation `client.ts` applies to
  // its 2xx-envelope path. Only a finite number or a non-empty string
  // survives; `message` likewise survives only as a string.
  const rawCode = source.code;
  const code =
    typeof rawCode === 'number' && Number.isFinite(rawCode)
      ? rawCode
      : typeof rawCode === 'string' && rawCode !== ''
        ? rawCode
        : undefined;
  const envelope: ErrorEnvelope = {};
  if (code !== undefined) envelope.code = code;
  if (typeof source.message === 'string') envelope.message = source.message;
  if (
    typeof source.metadata === 'object' &&
    source.metadata !== null &&
    !Array.isArray(source.metadata)
  ) {
    envelope.metadata = source.metadata as Record<string, unknown>;
  }
  return envelope;
}

export function toApiError(err: unknown): ApiError {
  if (isApiError(err)) return err;
  if (err instanceof Error) {
    if (err.name === 'AbortError') {
      // Which of the two fired cannot be told from the error alone: the
      // client's own deadline and the caller's signal both reach `fetch` as an
      // indistinguishable `AbortError`. `attempt` is the one place that knows,
      // and it diverts its own deadline to `timedOutError` before it gets here.
      // Every abort that arrives at this line is the caller's.
      return new ApiError({ kind: 'cancelled', message: 'The request was cancelled.', cause: err });
    }
    // Every transport-failure phrasing the engines actually ship: RN's
    // "Network request failed", Chromium/undici's "Failed to fetch" and
    // "fetch failed", Safari's "Load failed" and "NetworkError when
    // attempting to fetch resource", and the offline notices that spell
    // out "Internet connection". All are unambiguous dead-connection
    // failures — none is a server refusal or a programming fault — so
    // missing one (the old pattern missed Safari's) surfaces the generic
    // `unknown` copy on a dead connection instead of the offline remedy
    // screens branch on.
    if (
      /network request failed|failed to fetch|fetch failed|load failed|networkerror|network error|internet connection/i.test(
        err.message
      )
    ) {
      return new ApiError({
        kind: 'offline',
        message: 'Could not reach OpenRouter.',
        cause: err,
      });
    }
    return new ApiError({
      kind: 'unknown',
      message: 'This could not be loaded.',
      cause: err,
    });
  }
  return new ApiError({ kind: 'unknown', message: 'This could not be loaded.', cause: err });
}

/**
 * The client's own per-attempt deadline, as the one abort that is neither of
 * the other two things an `AbortError` can be.
 *
 * The deadline and the caller's cancellation are the same error to `fetch`, so
 * `attempt` decides between them at the moment it is still knowable and calls
 * this for the one that is a timeout.
 *
 * Getting this wrong is not cosmetic. `cancelled` is never retried at either
 * layer and is never rendered, so a real 20-second deadline on a metered
 * endpoint was being reported as a user action that did not happen — and the
 * request was not replayed, which is the one case where replaying is correct.
 */
export function timedOutError(err: unknown): ApiError {
  return new ApiError({
    kind: 'timeout',
    message: 'OpenRouter took too long to respond.',
    cause: err,
  });
}
