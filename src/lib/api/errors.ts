/**
 * Typed errors for the OpenRouter API layer.
 *
 * Every failure the app can encounter is funnelled into `ApiError` so that the
 * UI can branch on a stable discriminant instead of sniffing status codes at
 * fifteen call sites. The user-facing `message` is deliberately written to be
 * safe to render directly: it never embeds the credential, a raw response body,
 * The one message that is *not* written here is the 200-level
 * `{success:false, error:{message}}` envelope the client's `attempt` turns
 * into an `ApiError` (`client.ts`), which does carry the server's own words —
 * single-lined and truncated, because the refusal names the field the caller
 * got wrong and hiding that is worse than showing it.
 */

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
  /** What the user can do next. Rendered as a secondary line. */
  remedy?: string;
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
  cause?: unknown;
}

/**
 * The longest server-named `Retry-After` wait the client will sit through
 * itself (in `client.ts`'s retry loop). Above it the request fails fast with
 * the wait carried on the error, and {@link withRetryAfter} names the real
 * wait in the remedy instead of the generic "wait a moment".
 */
export const MAX_HONOURED_RETRY_AFTER_MS = 5_000;

const KIND_DEFAULTS: Record<ApiErrorKind, { retryable: boolean; remedy?: string }> = {
  offline: { retryable: true, remedy: 'Check your connection and try again.' },
  timeout: { retryable: true, remedy: 'The request took too long. Try again.' },
  // No remedy: a cancellation is never user-facing — the user is the one who
  // caused it, and react-query discards the error rather than rendering it.
  cancelled: { retryable: false },
  unauthorized: {
    retryable: false,
    remedy: 'Check the key, or create a new one at openrouter.ai/settings/keys.',
  },
  forbidden_management_key: {
    retryable: false,
    remedy:
      'This screen needs a Management API key, which is created on openrouter.ai/settings/management-keys.',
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
  },
  rate_limited: { retryable: true, remedy: 'Wait a moment before retrying.' },
  not_found: { retryable: false },
  bad_request: { retryable: false },
  server: { retryable: true, remedy: 'OpenRouter had a problem. Try again shortly.' },
  parse: { retryable: false },
  unknown: { retryable: true, remedy: 'Try again. If it keeps failing, pull to refresh.' },
};

export class ApiError extends Error {
  readonly kind: ApiErrorKind;
  readonly status?: number;
  readonly code?: number | string;
  readonly remedy?: string;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly retryAfterUntil?: number;

  constructor(options: ApiErrorOptions) {
    super(options.message);
    this.name = 'ApiError';
    this.kind = options.kind;
    this.status = options.status;
    this.code = options.code;
    this.remedy = options.remedy ?? KIND_DEFAULTS[options.kind].remedy;
    this.retryable = options.retryable ?? KIND_DEFAULTS[options.kind].retryable;
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
    if (options.retryAfterUntil !== undefined) {
      this.retryAfterUntil = options.retryAfterUntil;
    } else if (options.retryAfterMs !== undefined) {
      this.retryAfterUntil = Date.now() + options.retryAfterMs;
    }
    if (options.cause !== undefined) this.cause = options.cause;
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

/** The remedy that names a server-requested wait, pluralised: "Wait 1 second…" / "Wait 60 seconds…". */
export function retryAfterWaitRemedy(waitMs: number): string {
  const seconds = Math.max(1, Math.ceil(waitMs / 1000));
  return `Wait ${seconds} second${seconds === 1 ? '' : 's'} before trying again.`;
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
  return new ApiError({
    kind: error.kind,
    status: error.status,
    code: error.code,
    message: error.message,
    remedy:
      retryAfterMs > MAX_HONOURED_RETRY_AFTER_MS
        ? retryAfterWaitRemedy(retryAfterMs)
        : error.remedy,
    retryable: error.retryable,
    retryAfterMs,
    retryAfterUntil: now + retryAfterMs,
    cause: error.cause,
  });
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
 */
export function errorFromResponse(status: number, body: unknown, retryAfterMs?: number): ApiError {
  const error = errorFromResponseInternal(status, body);
  return retryAfterMs !== undefined ? withRetryAfter(error, retryAfterMs) : error;
}

function errorFromResponseInternal(status: number, body: unknown): ApiError {
  const envelope = extractEnvelope(body);

  if (status === 401) {
    return new ApiError({
      kind: 'unauthorized',
      status,
      code: envelope?.code,
      message: 'OpenRouter did not accept this key.',
      cause: body,
    });
  }

  if (status === 402) {
    return new ApiError({
      kind: 'insufficient_credits',
      status,
      code: envelope?.code,
      message: 'Your OpenRouter account is out of credits.',
      cause: body,
    });
  }

  if (status === 403) {
    const msg = envelope?.message ?? '';
    if (MANAGEMENT_HINT.test(msg)) {
      return new ApiError({
        kind: 'forbidden_management_key',
        status,
        code: envelope?.code,
        message: 'This feature requires a Management API key.',
        cause: body,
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
      cause: body,
    });
  }

  if (status === 429) {
    return new ApiError({
      kind: 'rate_limited',
      status,
      code: envelope?.code,
      message: 'Rate limit reached.',
      cause: body,
    });
  }

  if (status === 404) {
    return new ApiError({
      kind: 'not_found',
      status,
      code: envelope?.code,
      message: 'That resource no longer exists or is not available.',
      cause: body,
    });
  }

  if (status >= 500) {
    return new ApiError({
      kind: 'server',
      status,
      code: envelope?.code,
      message: 'OpenRouter returned a server error.',
      cause: body,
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
      remedy: 'Try again.',
      retryable: true,
      cause: body,
    });
  }

  if (status >= 400) {
    const msg = envelope?.message ?? '';
    return new ApiError({
      kind: 'bad_request',
      status,
      code: envelope?.code,
      message: CREDITS_HINT.test(msg)
        ? 'Your OpenRouter account is out of credits.'
        : 'OpenRouter rejected the request.',
      remedy: CREDITS_HINT.test(msg) ? 'Add credits at openrouter.ai/settings/credits.' : undefined,
      cause: body,
    });
  }

  return new ApiError({
    kind: 'unknown',
    status,
    message: 'This could not be loaded.',
    cause: body,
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
  const inner = typeof outer.error === 'object' && outer.error !== null ? outer.error : null;
  if (inner) return inner as ErrorEnvelope;
  return outer as ErrorEnvelope;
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
    if (/network request failed|failed to fetch|networkerror/i.test(err.message)) {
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
