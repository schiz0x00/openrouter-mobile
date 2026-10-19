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
  cause?: unknown;
}

const KIND_DEFAULTS: Record<ApiErrorKind, { retryable: boolean; remedy?: string }> = {
  offline: { retryable: true, remedy: 'Check your connection and try again.' },
  timeout: { retryable: true, remedy: 'The request took too long. Try again.' },
  // No remedy: a cancellation is never user-facing — the user is the one who
  // caused it, and react-query discards the error rather than rendering it.
  cancelled: { retryable: false },
  unauthorized: { retryable: false, remedy: 'Your API key is missing, invalid, or expired.' },
  forbidden_management_key: {
    retryable: false,
    remedy:
      'This screen needs a Management API key, which is created on openrouter.ai/settings/management-keys.',
  },
  forbidden: {
    retryable: false,
    remedy:
      'This key cannot see this record. OpenRouter returns a request to the key that made it.',
  },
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
  unknown: { retryable: true },
};

export class ApiError extends Error {
  readonly kind: ApiErrorKind;
  readonly status?: number;
  readonly code?: number | string;
  readonly remedy?: string;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;

  constructor(options: ApiErrorOptions) {
    super(options.message);
    this.name = 'ApiError';
    this.kind = options.kind;
    this.status = options.status;
    this.code = options.code;
    this.remedy = options.remedy ?? KIND_DEFAULTS[options.kind].remedy;
    this.retryable = options.retryable ?? KIND_DEFAULTS[options.kind].retryable;
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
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

const MANAGEMENT_HINT = /only management keys|management key/i;
const CREDITS_HINT = /insufficient credits|not enough credits|add credits/i;

/**
 * Maps an HTTP response to an `ApiError`.
 *
 * OpenRouter's error envelope is `{ error: { code, message, metadata } }`, but
 * not every error path uses it, so the body is best-effort parsed and the
 * message is only ever used for *classification*, never for display — we build
 * our own display text so a hostile or malformed body cannot inject copy.
 */
export function errorFromResponse(status: number, body: unknown): ApiError {
  const envelope = extractEnvelope(body);

  if (status === 401) {
    const msg = envelope?.message ?? '';
    return new ApiError({
      kind: 'unauthorized',
      status,
      code: envelope?.code,
      message: /cookie/i.test(msg)
        ? 'OpenRouter did not accept the stored key.'
        : 'Your OpenRouter API key was rejected.',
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
      // Not `forbidden_management_key`: this 403 is about *this record*, not
      // about the credential class. `GET /generation` is available to a regular
      // key, so telling the reader to create a Management key is both false
      // advice and, here, a class change that would not fix it.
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
      message: 'That resource no longer exists or is not visible to this key.',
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

  if (status >= 400) {
    const msg = envelope?.message ?? '';
    return new ApiError({
      kind: 'bad_request',
      status,
      code: envelope?.code,
      message: CREDITS_HINT.test(msg)
        ? 'Your OpenRouter account is out of credits.'
        : 'OpenRouter rejected the request.',
      cause: body,
    });
  }

  return new ApiError({ kind: 'unknown', status, message: 'Something went wrong.', cause: body });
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
      message: err.message || 'Something went wrong.',
      cause: err,
    });
  }
  return new ApiError({ kind: 'unknown', message: 'Something went wrong.', cause: err });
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
