/**
 * Typed errors for the API layer. Every failure funnels into `ApiError` so
 * the UI branches on `kind` instead of sniffing status codes. `message` is
 * safe to render: it never embeds the credential or a raw response body.
 * The one exception is the 200-level `{success:false}` envelope (`client.ts`):
 * its server words ride as the *remedy*, single-lined and truncated.
 */

import { formatWaitDuration, formatWaitDurationSpelled } from '../format/dates';
import { CREDITS_URL, KEYS_URL, MANAGEMENT_KEYS_URL } from './capabilities';

export type ApiErrorKind =
  | 'offline'
  | 'timeout'
  /** Caller aborted — distinct from `timeout`; replaying would outlive the screen. */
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
   * What the user can do next, rendered as a secondary line. `null`
   * explicitly suppresses the kind default; `undefined` keeps it.
   */
  remedy?: string | null;
  /**
   * Whether the request actually carried the credential. `false` (only set
   * by a transport that provably sent none) yields neutral copy instead of
   * key-blaming copy; `undefined` reads as "a key was presented".
   */
  authenticated?: boolean;
  /**
   * Tappable destination behind a URL-bearing remedy. A string overrides
   * the kind-derived link; `null` suppresses it; `undefined` keeps the default.
   */
  remedyUrl?: string | null;
  /** Whether retrying the identical request could plausibly succeed. */
  retryable?: boolean;
  /** Milliseconds the server asked us to wait (`Retry-After`), when sent. */
  retryAfterMs?: number;
  /** Deadline the wait ends at; derived from `retryAfterMs` when not supplied. */
  retryAfterUntil?: number;
  /**
   * Underlying failure, kept for diagnostics only and never rendered.
   * Stored non-enumerable; a non-`Error` body is reduced to a summary.
   */
  cause?: unknown;
}

/** Longest `Retry-After` wait the client sits through itself. */
export const MAX_HONOURED_RETRY_AFTER_MS = 5_000;

/** Longest `Retry-After` wait honoured at all (one hour); clamped here too. */
export const MAX_RETRY_AFTER_MS = 3_600_000;

/**
 * Tier-blind 401 remedy naming both credential pages, with no link
 * (`remedyUrl: null`): two destinations cannot share one link row.
 */
export const UNAUTHORIZED_REMEDY_BOTH_PAGES =
  'Check the key, or create a new regular key at openrouter.ai/settings/keys, or a Management key at openrouter.ai/settings/management-keys.';

// Retryable kinds with no remedy: `ErrorState`'s "Try again" button already
// says it, so a remedy line would only repeat it.
const KIND_DEFAULTS: Record<
  ApiErrorKind,
  { retryable: boolean; remedy?: string; remedyUrl?: string | null }
> = {
  offline: { retryable: true, remedy: 'Check your connection and try again.' },
  timeout: { retryable: true },
  cancelled: { retryable: false },
  unauthorized: {
    retryable: false,
    remedy: UNAUTHORIZED_REMEDY_BOTH_PAGES,
    remedyUrl: null,
  },
  forbidden_management_key: {
    retryable: false,
    remedy:
      'This screen needs a Management API key, which is created on openrouter.ai/settings/management-keys.',
    remedyUrl: MANAGEMENT_KEYS_URL,
  },
  forbidden: { retryable: false },
  insufficient_credits: {
    retryable: false,
    // Settings path, not bare `/credits` (which 308-redirects).
    remedy: 'Add credits at openrouter.ai/settings/credits.',
    remedyUrl: CREDITS_URL,
  },
  rate_limited: { retryable: true, remedy: 'Wait a moment before retrying.' },
  not_found: { retryable: false },
  bad_request: { retryable: false },
  server: { retryable: true },
  parse: { retryable: false },
  unknown: { retryable: true },
};

/** Bounded shape a retained wire body is reduced to; everything else is dropped. */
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
 * Bounds a `cause` for retention. `Error` causes pass through unchanged;
 * anything else becomes an {@link ApiErrorCauseSummary}. Idempotent, so the
 * rebuild helpers can pass `error.cause` straight back through.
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
    // `!== undefined`, not `??`: `null` is an explicit "no remedy".
    this.remedy =
      options.remedy !== undefined
        ? (options.remedy ?? undefined)
        : KIND_DEFAULTS[options.kind].remedy;
    if (options.authenticated !== undefined) this.authenticated = options.authenticated;
    // `!== undefined`, not `??`: `null` is an explicit "no link".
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
      // Non-enumerable so serialising an `ApiError` cannot ship the cause.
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

/** Milliseconds left of a server-named wait, from its deadline; 0 when elapsed/absent. */
export function retryAfterRemainingMs(error: ApiError, now: number = Date.now()): number {
  if (error.retryAfterUntil === undefined) return 0;
  return Math.max(0, error.retryAfterUntil - now);
}

/** Compact wait wording ("45 seconds", "2m", "1h 30m"), never understated. */
export function formatRetryAfterDuration(waitMs: number): string {
  if (!Number.isFinite(waitMs) || waitMs <= 0) return '1 second';
  return formatWaitDuration(waitMs);
}

/** Spelled-out wait wording for assistive tech, same rounding as above. */
export function formatRetryAfterDurationSpelled(waitMs: number): string {
  if (!Number.isFinite(waitMs) || waitMs <= 0) return '1 second';
  return formatWaitDurationSpelled(waitMs);
}

/** The remedy that names a server-requested wait: "Wait 1 second…" / "Wait 2m…". */
export function retryAfterWaitRemedy(waitMs: number): string {
  return `Wait ${formatRetryAfterDuration(waitMs)} before trying again.`;
}

/** Spoken form of {@link retryAfterWaitRemedy}. */
export function retryAfterWaitRemedySpelled(waitMs: number): string {
  return `Wait ${formatRetryAfterDurationSpelled(waitMs)} before trying again.`;
}

/**
 * Rebuilds `error` carrying a server-named wait: stamps the deadline and,
 * past {@link MAX_HONOURED_RETRY_AFTER_MS}, names the real wait in the
 * remedy. `retryable` is preserved explicitly (the 408 exception).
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
    // `?? null`: a suppressed remedy (`undefined` here) must re-suppress
    // (`null`), not resurrect the kind default.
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
 * Rebuilds a 401 with the remedy for the rejected credential's tier.
 * Non-`unauthorized` and unauthenticated errors pass through unchanged.
 */
export function withUnauthorizedTierRemedy(
  error: ApiError,
  tier: 'management' | 'regular' | null | undefined
): ApiError {
  if (!error.isAuthFailure) return error;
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
 * Remedy as displayed beside its link row: strips the trailing destination
 * path a string `remedyUrl` already names. Unchanged when no link row
 * renders (`remedyUrl` null/absent, or unauthenticated).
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
    // "…, which is created on <path>." → "…." (drop the clause whole)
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

/** The one retry budget for a logical request: three HTTP attempts, owned by the client. */
export const API_MAX_ATTEMPTS = 3;

/**
 * Retryable statuses: 408/429/500/502/503/504 are transient. 501/505 would
 * still be true on replay; other 4xx are properties of request/credential.
 */
const RETRYABLE_STATUSES: ReadonlySet<number> = new Set([408, 429, 500, 502, 503, 504]);

export function isRetryableStatus(status: number): boolean {
  return RETRYABLE_STATUSES.has(status);
}

/**
 * Whether the client should attempt again. A `timeout` is never replayed:
 * replaying would put a full `timeoutMs` of spinner per attempt.
 */
export function shouldRetryApiError(error: unknown): boolean {
  const apiError = toApiError(error);
  if (apiError.kind === 'timeout') return false;
  if (!apiError.shouldAutoRetry) return false;
  if (apiError.status !== undefined && !isRetryableStatus(apiError.status)) return false;
  return true;
}

/** React Query gate: retry only failures the client never saw (non-`ApiError`). */
export function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  return failureCount < 2 && !isApiError(error);
}

const MANAGEMENT_HINT = /only management keys|management key/i;
const CREDITS_HINT = /insufficient credits|not enough credits|add credits/i;

/**
 * Maps an HTTP response to an `ApiError`. The envelope message is used only
 * for classification, never display. `retryAfterMs` is the parsed header
 * when the caller read one; `authenticated: false` yields neutral copy.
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

/** Bounded cause for a classified error: status, validated code, truncated message. */
function responseBodyCause(
  status: number,
  body: unknown,
  envelope: ErrorEnvelope | null
): ApiErrorCauseSummary {
  return summarizeApiErrorCause(body, status, envelope?.code) as ApiErrorCauseSummary;
}

/** Neutral, retryable error for a refusal of a request that carried no credential. */
function unauthenticatedError(
  kind: ApiErrorKind,
  message: string,
  status: number,
  body: unknown,
  envelope: ErrorEnvelope | null,
  options?: ErrorFromResponseOptions
): ApiError {
  return new ApiError({
    kind,
    status,
    code: envelope?.code,
    message,
    remedy: options?.remedy ?? null,
    remedyUrl: options?.remedyUrl ?? null,
    authenticated: false,
    retryable: true,
    cause: responseBodyCause(status, body, envelope),
  });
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
      return unauthenticatedError(
        'unauthorized',
        'OpenRouter did not accept this request.',
        status,
        body,
        envelope,
        options
      );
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
      return unauthenticatedError(
        'insufficient_credits',
        'OpenRouter did not accept this request.',
        status,
        body,
        envelope,
        options
      );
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
    // Guard before the management hint: no credential was sent, so
    // "create a Management key" copy cannot fix this public route.
    if (unauthenticated) {
      return unauthenticatedError(
        'forbidden',
        'OpenRouter did not allow this request.',
        status,
        body,
        envelope,
        options
      );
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
    // `bad_request` kind, but retryable: the one transient 4xx.
    return new ApiError({
      kind: 'bad_request',
      status,
      code: envelope?.code,
      message: 'OpenRouter timed out the request.',
      retryable: true,
      cause: responseBodyCause(status, body, envelope),
    });
  }

  if (status >= 400) {
    const msg = envelope?.message ?? '';
    // Credits hint only when a credential was presented (see 401 guard).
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
}

function extractEnvelope(body: unknown): ErrorEnvelope | null {
  if (typeof body !== 'object' || body === null) return null;
  const outer = body as Record<string, unknown>;
  const source: Record<string, unknown> =
    typeof outer.error === 'object' && outer.error !== null
      ? (outer.error as Record<string, unknown>)
      : outer;
  // Wire fields are untrusted: only a finite number or non-empty string
  // survives as `code`; `message` survives only as a string.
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
  return envelope;
}

export function toApiError(err: unknown): ApiError {
  if (isApiError(err)) return err;
  if (err instanceof Error) {
    // Deadline and caller cancellation are indistinguishable here; every
    // abort reaching this line is the caller's (`attempt` diverts its own
    // deadline to `timedOutError` first).
    if (err.name === 'AbortError') {
      return new ApiError({ kind: 'cancelled', message: 'The request was cancelled.', cause: err });
    }
    // Transport-failure phrasings across engines, all dead-connection failures.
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

/** The client's per-attempt deadline — the one abort that is a timeout. */
export function timedOutError(err: unknown): ApiError {
  return new ApiError({
    kind: 'timeout',
    message: 'OpenRouter took too long to respond.',
    cause: err,
  });
}
