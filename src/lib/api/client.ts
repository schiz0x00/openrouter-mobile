/**
 * The OpenRouter HTTP client: builds requests, enforces a per-attempt
 * timeout, retries only idempotent transient failures, maps failures to
 * `ApiError`, and validates bodies with the caller's zod schema.
 *
 * Only idempotent requests are replayed — a retried `POST /keys` would mint
 * a second live credential whose secret is returned exactly once — and a
 * server `Retry-After` beyond the honoured window ends the request instead
 * of burning retries against a limit the server just named.
 */

import { z } from 'zod';

import { DISPLAY_CONTROL_RE } from '../format/display';
import { loadCredential, VaultReadUnavailable } from '../storage/vault';
import {
  API_MAX_ATTEMPTS,
  ApiError,
  MAX_HONOURED_RETRY_AFTER_MS,
  errorFromResponse,
  shouldRetryApiError,
  timedOutError,
  toApiError,
} from './errors';

export const API_BASE_URL = 'https://openrouter.ai/api/v1';

/**
 * Attribution headers, exported frozen so Settings discloses the exact wire
 * values. No `X-OpenRouter-Categories`: no recognised value describes this
 * monitoring client, and unrecognised ones are silently mis-filed.
 */
export const ATTRIBUTION_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'HTTP-Referer': 'https://openrouter.ai/settings/keys',
  'X-OpenRouter-Title': 'OpenRouter Mobile',
});

// `hidden` applies only when a request creates a brand-new app; it is
// ignored afterwards and never un-hides an existing one.
let appHiddenFromMarketplace = false;

/** Turns the marketplace-visibility preference on/off for later requests. */
export function setAppVisibility(hidden: boolean): void {
  appHiddenFromMarketplace = hidden;
}

/** The current preference. Read-only; the setter is the only way in. */
export function isAppHiddenFromMarketplace(): boolean {
  return appHiddenFromMarketplace;
}

const DEFAULT_TIMEOUT_MS = 20_000;
const BASE_BACKOFF_MS = 400;

// Largest buffered response body: well above the ~1MB catalog and generation
// payloads, low enough to stop a pathological body being buffered whole.
export const MAX_RESPONSE_BODY_BYTES = 16 * 1024 * 1024;
const SHARED_ENCODER: TextEncoder | null =
  typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
const encodeText = (value: string): Uint8Array =>
  SHARED_ENCODER ? SHARED_ENCODER.encode(value) : new TextEncoder().encode(value);
/** Jitter so a burst of parallel queries does not retry in lockstep. */
const jitter = (ms: number) => ms * (0.7 + Math.random() * 0.6);

// Safe to replay: no side effect beyond the response. POST is excluded —
// replaying `POST /keys` mints a second credential nobody can revoke.
const IDEMPOTENT_METHODS = new Set(['GET', 'PUT', 'DELETE', 'PATCH']);

function cancelled(cause?: unknown): ApiError {
  return new ApiError({
    kind: 'cancelled',
    message: 'The request was cancelled.',
    ...(cause !== undefined ? { cause } : {}),
  });
}

function secureStoreUnavailable(cause?: unknown): ApiError {
  return new ApiError({
    kind: 'unknown',
    message: 'Secure store unavailable.',
    retryable: true,
    ...(cause !== undefined ? { cause } : {}),
  });
}

/** The `AbortError` shape `fetch` itself produces, for a body read that loses the race. */
function abortError(): Error {
  const err = new Error('aborted');
  err.name = 'AbortError';
  return err;
}

/**
 * Rejects when `signal` aborts. The pre-attached catch keeps an unobserved
 * race loser from surfacing as an unhandled rejection.
 */
function abortRejection(signal: AbortSignal): Promise<never> {
  const rejected = new Promise<never>((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(abortError()), { once: true });
  });
  void rejected.catch(() => {});
  return rejected;
}

/** Sleeps, but rejects immediately if the caller's signal aborts first. */
const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(cancelled());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(cancelled());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

export interface RequestOptions {
  method?: 'GET' | 'PUT' | 'POST' | 'PATCH' | 'DELETE';
  path: string;
  /** Defaults to the public v1 API; only the unauthenticated icon lookup overrides it. */
  baseUrl?: string;
  query?: Record<string, string | number | boolean | undefined | null>;
  body?: unknown;
  /** Pass `false` for endpoints that work unauthenticated. Defaults to true. */
  auth?: boolean;
  /** Override the per-attempt timeout. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /**
   * Safe to replay. Defaults to method-based inference; set only to opt a
   * pure-read POST (e.g. `/analytics/query`) into retrying.
   */
  idempotent?: boolean;
}

function buildQueryString(
  query: Record<string, string | number | boolean | undefined | null> | undefined
): string {
  if (!query) return '';
  const parts: string[] = [];
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') continue;
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  }
  return parts.length ? `?${parts.join('&')}` : '';
}

// Longest `Retry-After` honoured at all (one hour). The value is stamped on
// the error as `retryAfterUntil` and gates connect/verify, so an unbounded
// server value must not brick the session for the life of the process.
export const MAX_RETRY_AFTER_MS = 3_600_000;

/** `Retry-After` (delta-seconds or HTTP-date) in ms, clamped; `undefined` if absent, malformed, or past. */
export function parseRetryAfter(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) {
    return seconds > 0 ? Math.min(seconds * 1000, MAX_RETRY_AFTER_MS) : undefined;
  }
  const at = Date.parse(raw);
  if (Number.isNaN(at)) return undefined;
  const delta = at - Date.now();
  return delta > 0 ? Math.min(delta, MAX_RETRY_AFTER_MS) : undefined;
}

/**
 * Leak guard: an authenticated request only ever targets the public v1 API.
 * Throws before any credential read, so pairing a `baseUrl` override with
 * `auth` can never send the Management key to a third-party host.
 */
function assertAuthenticatedBaseUrl(options: RequestOptions): void {
  if (!(options.auth ?? true)) return;
  const baseUrl = (options.baseUrl ?? API_BASE_URL).replace(/\/+$/, '');
  if (baseUrl !== API_BASE_URL) {
    throw new ApiError({
      kind: 'bad_request',
      message: 'This request was not sent: authenticated requests only go to OpenRouter.',
      retryable: false,
    });
  }
}

/**
 * The one schema-parse failure copy, shared with the connect probe in
 * `state/credential.ts` so the two cannot drift apart.
 */
export function parseResponseError(cause?: unknown): ApiError {
  return new ApiError({
    kind: 'parse',
    message: 'OpenRouter returned a response this app could not read.',
    remedy: 'This usually means the API changed. Update the app.',
    ...(cause !== undefined ? { cause } : {}),
  });
}

/**
 * The response exceeded the size cap. Deliberately no "update the app"
 * remedy: the cap is fixed, so no build could fix a legitimately huge body.
 */
export function bodyTooLarge(): ApiError {
  return new ApiError({
    kind: 'parse',
    message: 'This response is too large for this app to load.',
  });
}

/**
 * Reads a response body under the size cap and best-effort parses JSON.
 * Shared with the connect probe, which bypasses this client on purpose.
 * Overflow throws `bodyTooLarge`; non-JSON returns `{ __raw }` truncated.
 */
export async function parseBody(response: Response): Promise<unknown> {
  let text: string;
  const reader = (response.body as ReadableStream<unknown> | null)?.getReader?.();
  if (reader) {
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const bytes = value instanceof Uint8Array ? value : encodeText(String(value));
      total += bytes.byteLength;
      if (total > MAX_RESPONSE_BODY_BYTES) {
        try {
          await reader.cancel();
        } catch {
          /* already gone */
        }
        throw bodyTooLarge();
      }
      chunks.push(bytes);
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    text = new TextDecoder().decode(merged);
  } else {
    text = await response.text();
    // UTF-8 length <= 3x string length, so short bodies need no encode to
    // prove they are under the cap.
    if (text.length > MAX_RESPONSE_BODY_BYTES / 3) {
      const byteLength = SHARED_ENCODER ? SHARED_ENCODER.encode(text).byteLength : text.length;
      if (byteLength > MAX_RESPONSE_BODY_BYTES) throw bodyTooLarge();
    }
  }
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return { __raw: text.slice(0, 512) };
  }
}

// Server-authored detail is rendered only as a bounded remedy, never as the
// headline; the shared display-control set keeps BiDi/format chars out of it.
const MAX_SERVER_REMEDY_CHARS = 110;

function singleLine(value: string): string {
  return value.replace(DISPLAY_CONTROL_RE, ' ').replace(/\s+/g, ' ').trim();
}

/** Truncates at a word boundary (never mid-word), with a single ellipsis. */
function truncateAtWordBoundary(value: string, max: number): string {
  if (value.length <= max) return value;
  const slice = value.slice(0, max - 1);
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace > 0 ? slice.slice(0, lastSpace) : slice;
  return `${cut.trimEnd()}…`;
}

/**
 * A 2xx body that is an error envelope (`success: false` with an `error`
 * message): some routes validate after writing the status line, so `res.ok`
 * does not imply a usable payload. Narrow on purpose — anything else passes
 * through. Classified `bad_request` (never replayed), with our own headline
 * and the server's single-lined text as the remedy.
 */
function errorFromSuccessEnvelope(status: number, body: unknown): ApiError | null {
  if (typeof body !== 'object' || body === null) return null;
  const outer = body as Record<string, unknown>;
  if (outer.success !== false) return null;
  if (typeof outer.error !== 'object' || outer.error === null) return null;
  const inner = outer.error as Record<string, unknown>;
  const raw = inner.message;
  if (typeof raw !== 'string') return null;
  const serverText = singleLine(raw);
  if (serverText === '') return null;
  // The wire `code` is untrusted: only a finite number or non-empty string survives.
  const rawCode = inner.code;
  const code =
    typeof rawCode === 'number' && Number.isFinite(rawCode)
      ? rawCode
      : typeof rawCode === 'string' && rawCode !== ''
        ? rawCode
        : undefined;
  return new ApiError({
    kind: 'bad_request',
    status,
    code,
    message: 'OpenRouter rejected the request.',
    remedy: truncateAtWordBoundary(serverText, MAX_SERVER_REMEDY_CHARS),
    cause: body,
  });
}

/**
 * Reads the credential once for a whole logical request, raced against the
 * caller's signal and a short pin slice. Pinning keeps every retry on the
 * account the request started with; a swapped-in credential mid-flight must
 * never re-authenticate a write carrying the old account's payload.
 */
async function readPinnedCredential(
  signal: AbortSignal | undefined,
  timeoutMs: number
): Promise<string | null> {
  if (signal?.aborted) throw cancelled();
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  signal?.addEventListener('abort', onOuterAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const aborted = abortRejection(controller.signal);
  try {
    return await Promise.race([loadCredential(), aborted]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onOuterAbort);
  }
}

/**
 * Performs one HTTP attempt. Exported for tests; application code should use
 * `request`, which adds retry. `pinnedSecret` is the credential `request`
 * read once before its retry loop (`undefined` reads per attempt).
 */
export async function attempt(
  options: RequestOptions,
  pinnedSecret?: string | null
): Promise<unknown> {
  const {
    method = 'GET',
    path,
    query,
    body,
    auth = true,
    baseUrl = API_BASE_URL,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal,
  } = options;

  if (signal?.aborted) throw cancelled();
  assertAuthenticatedBaseUrl(options);

  const url = `${baseUrl}${path}${buildQueryString(query)}`;

  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...ATTRIBUTION_HEADERS,
  };

  // Only ever the literal `hidden`; any other value means "public app".
  if (appHiddenFromMarketplace) headers['X-OpenRouter-App-Visibility'] = 'hidden';

  if (body !== undefined) headers['Content-Type'] = 'application/json';

  // The deadline is armed before the credential read and races it: the vault
  // has no timeout of its own, so a hung keychain must still be bounded.
  // `timedOut` latches which signal fired — `signal.aborted` cannot tell.
  const controller = new AbortController();
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onOuterAbort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener('abort', onOuterAbort);
  const cleanup = () => {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', onOuterAbort);
  };
  const aborted = abortRejection(controller.signal);

  if (auth) {
    let secret: string | null;
    if (pinnedSecret !== undefined) {
      secret = pinnedSecret;
    } else {
      try {
        secret = await Promise.race([loadCredential(), aborted]);
      } catch (err) {
        cleanup();
        if (signal?.aborted) throw cancelled(err);
        if (timedOut) throw timedOutError(err);
        // Retryable, never unauthorized: a transient keychain failure must
        // not trigger the auth probe that disconnects the session.
        if (err instanceof VaultReadUnavailable) throw secureStoreUnavailable(err);
        throw toApiError(err);
      }
      if (signal?.aborted) {
        cleanup();
        throw cancelled();
      }
    }
    if (!secret) {
      cleanup();
      // Provably sent no credential: `authenticated: false` stops the store
      // swapping in key advice, and `remedyUrl: null` suppresses any link.
      throw new ApiError({
        kind: 'unauthorized',
        message: 'No key is connected.',
        remedy: 'Connect a key in Settings.',
        authenticated: false,
        remedyUrl: null,
      });
    }
    headers.Authorization = `Bearer ${secret}`;
  }

  if (signal?.aborted) {
    cleanup();
    throw cancelled();
  }

  let response: Response;
  let parsed: unknown;
  try {
    response = await fetch(url, {
      method: method as 'GET' | 'PUT' | 'POST' | 'PATCH' | 'DELETE',
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    const contentLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_BODY_BYTES) {
      throw bodyTooLarge();
    }
    // Inside the deadline on purpose: it covers the body read, not just headers.
    parsed = await Promise.race([parseBody(response), aborted]);
  } catch (err) {
    if (signal?.aborted) throw cancelled(err);
    if (timedOut) throw timedOutError(err);
    throw toApiError(err);
  } finally {
    cleanup();
  }

  if (!response.ok) {
    throw errorFromResponse(
      response.status,
      parsed,
      parseRetryAfter(response.headers.get('retry-after')),
      { authenticated: auth }
    );
  }

  const envelopeError = errorFromSuccessEnvelope(response.status, parsed);
  if (envelopeError) throw envelopeError;

  return parsed;
}

/** Performs a request with bounded exponential backoff on transient failures. */
export async function request(options: RequestOptions): Promise<unknown> {
  const idempotent = options.idempotent ?? IDEMPOTENT_METHODS.has(options.method ?? 'GET');

  // Pin the credential before the loop so every attempt authenticates as the
  // account the request started with. A failed pin fails closed for writes
  // (a per-attempt fallback could retry under a swapped-in account); GETs
  // keep the per-attempt fallback inside `attempt`.
  let pinnedSecret: string | null | undefined;
  if (options.auth ?? true) {
    if (options.signal?.aborted) throw cancelled();
    assertAuthenticatedBaseUrl(options);
    try {
      // Pin slice capped at 2s so a hung vault cannot burn two full deadlines.
      pinnedSecret = await readPinnedCredential(
        options.signal,
        Math.min(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 2_000)
      );
    } catch (pinErr) {
      if (options.signal?.aborted || (pinErr instanceof ApiError && pinErr.kind === 'cancelled')) {
        throw cancelled();
      }
      if ((options.method ?? 'GET').toUpperCase() !== 'GET') {
        // No HTTP request was sent, so this is a secure-store failure, not
        // an OpenRouter timeout.
        if (
          pinErr instanceof VaultReadUnavailable ||
          (pinErr instanceof Error && pinErr.name === 'AbortError')
        ) {
          throw secureStoreUnavailable(pinErr);
        }
        throw toApiError(pinErr);
      }
      pinnedSecret = undefined;
    }
  }

  // This loop alone owns the retry budget (`API_MAX_ATTEMPTS`); React Query
  // retries no `ApiError`, so a logical query costs at most that many calls.
  for (let n = 0; n < API_MAX_ATTEMPTS; n++) {
    if (options.signal?.aborted) throw cancelled();
    try {
      return await attempt(options, pinnedSecret);
    } catch (err) {
      const apiError = toApiError(err);
      const retryable = idempotent && shouldRetryApiError(apiError);
      if (!retryable || n === API_MAX_ATTEMPTS - 1) throw apiError;
      const delay = Math.max(apiError.retryAfterMs ?? 0, jitter(BASE_BACKOFF_MS * 2 ** n));
      // The server named a wait longer than we will sit through.
      if (delay > MAX_HONOURED_RETRY_AFTER_MS) throw apiError;
      await sleep(delay, options.signal);
    }
  }

  throw new ApiError({ kind: 'unknown', message: 'This could not be loaded.' });
}

/**
 * Performs a request and validates the response against a schema; a mismatch
 * is a `parse` ApiError, never silent coercion. The
 * `S extends z.ZodType<any, any, any>` constraint is load-bearing: a bare
 * `z.ZodType` collapses inference to `unknown` for `.nullish()`/`.transform()`
 * pipelines in Zod v4.
 */
export async function requestTyped<S extends z.ZodType<any, any, any>>(
  options: RequestOptions,
  schema: S
): Promise<z.infer<S>> {
  const raw = await request(options);
  // A throwing `.transform()`/`.refine()` escapes `safeParse` raw; map it to
  // the same parse ApiError so no raw non-ApiError reaches React Query.
  let result: z.ZodSafeParseResult<z.infer<S>>;
  try {
    result = schema.safeParse(raw);
  } catch (err) {
    throw parseResponseError(err);
  }
  if (!result.success) {
    throw parseResponseError(result.error);
  }
  return result.data;
}
