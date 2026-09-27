/**
 * Typed errors for the OpenRouter API layer.
 *
 * Every failure the app can encounter is funnelled into `ApiError` so that the
 * UI can branch on a stable discriminant instead of sniffing status codes at
 * fifteen call sites. The user-facing `message` is deliberately written to be
 * safe to render directly: it never embeds the credential, a raw response body,
 * or a URL that could carry a token.
 */

export type ApiErrorKind =
  | 'offline'
  | 'timeout'
  | 'unauthorized'
  | 'forbidden_management_key'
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
  cause?: unknown;
}

const KIND_DEFAULTS: Record<ApiErrorKind, { retryable: boolean; remedy?: string }> = {
  offline: { retryable: true, remedy: 'Check your connection and try again.' },
  timeout: { retryable: true, remedy: 'The request took too long. Try again.' },
  unauthorized: { retryable: false, remedy: 'Your API key is missing, invalid, or expired.' },
  forbidden_management_key: {
    retryable: false,
    remedy:
      'This screen needs a Management API key, which is created on openrouter.ai/settings/management-keys.',
  },
  insufficient_credits: { retryable: false, remedy: 'Add credits at openrouter.ai/credits.' },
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

  constructor(options: ApiErrorOptions) {
    super(options.message);
    this.name = 'ApiError';
    this.kind = options.kind;
    this.status = options.status;
    this.code = options.code;
    this.remedy = options.remedy ?? KIND_DEFAULTS[options.kind].remedy;
    this.retryable = options.retryable ?? KIND_DEFAULTS[options.kind].retryable;
    if (options.cause !== undefined) this.cause = options.cause;
  }

  /** True when the credential should be cleared and the user re-authenticated. */
  get isAuthFailure(): boolean {
    return this.kind === 'unauthorized';
  }

  /** True when a retry of the same request should be attempted automatically. */
  get shouldAutoRetry(): boolean {
    return this.retryable && this.kind !== 'unauthorized';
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
      kind: 'forbidden_management_key',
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
      return new ApiError({ kind: 'timeout', message: 'The request was cancelled.', cause: err });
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
