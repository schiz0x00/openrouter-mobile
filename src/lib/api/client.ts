/**
 * The OpenRouter HTTP client.
 *
 * Responsibilities, and nothing else:
 *   - build the request (base URL, auth, attribution headers, JSON body)
 *   - enforce a timeout
 *   - retry *only* failures that a retry could fix
 *   - map transport/HTTP failures to `ApiError`
 *   - validate the body with the caller's zod schema
 *
 * Two rules govern the retry loop, and both exist because a wrong retry here
 * is not a slower screen — it is a wrong side effect:
 *
 *   - **Only idempotent requests are replayed.** `POST /keys` mints a live
 *     credential whose raw secret is returned exactly once; replaying it after
 *     a timeout leaves an orphan nobody can revoke. Non-idempotent calls fail
 *     fast and the user decides.
 *   - **`Retry-After` decides whether to retry, not just when.** A wait longer
 *     than `MAX_HONOURED_RETRY_AFTER_MS` ends the request instead of burning
 *     three more against a limit the server just named.
 *
 * It holds no state beyond an optional credential getter, so the same client
 * serves the public (unauthenticated) model catalog and the authenticated
 * analytics routes.
 */

import { z } from 'zod';

import { loadCredential } from '../storage/vault';
import { ApiError, errorFromResponse, timedOutError, toApiError } from './errors';

export const API_BASE_URL = 'https://openrouter.ai/api/v1';

/**
 * Attribution headers. Optional and client-controlled; they only affect public
 * app rankings. `HTTP-Referer` must be a real URL — the app is not a website,
 * so we point at the OpenRouter account page the user can actually see.
 */
const ATTRIBUTION_HEADERS: Record<string, string> = {
  'HTTP-Referer': 'https://openrouter.ai/settings/keys',
  'X-OpenRouter-Title': 'OpenRouter Mobile',
  'X-OpenRouter-Categories': 'cli-agent',
};

const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_ATTEMPTS = 3;
const BASE_BACKOFF_MS = 400;
/** Jitter so a burst of parallel queries does not retry in lockstep. */
const jitter = (ms: number) => ms * (0.7 + Math.random() * 0.6);

/**
 * The longest server-requested wait we will sit through before giving up
 * instead of replaying. A `Retry-After: 60` is an instruction, not a
 * suggestion: honouring it by *not* firing is correct on a phone, where
 * blocking a request for a minute is indistinguishable from a hang.
 */
const MAX_HONOURED_RETRY_AFTER_MS = 5_000;

/**
 * Methods that are safe to replay: the request has no effect beyond producing
 * its own response. PATCH belongs here because `PATCH /keys/{hash}` sets
 * fields to a value the caller already knows, so a duplicate application is a
 * no-op. POST is excluded by default — a replayed `POST /keys` mints a *second*
 * live credential whose secret the app can never show or revoke, because the
 * raw key is returned exactly once.
 */
const IDEMPOTENT_METHODS = new Set(['GET', 'DELETE', 'PATCH']);

function isIdempotentMethod(method: string): boolean {
  return IDEMPOTENT_METHODS.has(method);
}

export interface RequestOptions {
  method?: 'GET' | 'PUT' | 'POST' | 'PATCH' | 'DELETE';
  path: string;
  query?: Record<string, string | number | boolean | undefined | null>;
  body?: unknown;
  /** Pass `false` for endpoints that work unauthenticated. Defaults to true. */
  auth?: boolean;
  /** Override the per-attempt timeout. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /**
   * Safe to replay: the request has no side effect beyond the response.
   * Defaults to a method-based inference, so this only needs setting to opt a
   * POST (`/analytics/query` is a pure read) *into* retrying.
   */
  idempotent?: boolean;
}

export function buildQueryString(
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

/**
 * Sleeps, but gives up immediately if the caller's signal aborts first.
 * Without this a cancelled request still sat through the full backoff before
 * discovering it had nothing left to do.
 */
const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ApiError({ kind: 'cancelled', message: 'The request was cancelled.' }));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ApiError({ kind: 'cancelled', message: 'The request was cancelled.' }));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/**
 * `Retry-After` is either delta-seconds or an HTTP-date (RFC 9110). Returns
 * milliseconds to wait, or `undefined` when the header is absent, malformed, or
 * already in the past.
 */
export function parseRetryAfter(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return seconds > 0 ? seconds * 1000 : undefined;
  const at = Date.parse(raw);
  if (Number.isNaN(at)) return undefined;
  const delta = at - Date.now();
  return delta > 0 ? delta : undefined;
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status === 502 || status === 503 || status === 504;
}

function cancelled(): ApiError {
  return new ApiError({ kind: 'cancelled', message: 'The request was cancelled.' });
}

async function parseBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return { __raw: text.slice(0, 512) };
  }
}

/**
 * Performs one HTTP attempt. Exported for tests; application code should use
 * `request`, which adds retry.
 */
export async function attempt(options: RequestOptions): Promise<unknown> {
  const {
    method = 'GET',
    path,
    query,
    body,
    auth = true,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal,
  } = options;

  // Before the keychain round-trip, not after: there is no reason to unlock the
  // Keychain for a request that is already known to be dead.
  if (signal?.aborted) throw cancelled();

  const url = `${API_BASE_URL}${path}${buildQueryString(query)}`;

  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...ATTRIBUTION_HEADERS,
  };

  if (auth) {
    const secret = await loadCredential();
    if (!secret) {
      throw new ApiError({
        kind: 'unauthorized',
        message: 'No OpenRouter credential is connected.',
        remedy: 'Connect an API key in Settings.',
      });
    }
    headers.Authorization = `Bearer ${secret}`;
  }

  if (body !== undefined) headers['Content-Type'] = 'application/json';

  // The signal may have aborted during the credential read above, in which
  // case the listener is registered too late to ever fire.
  if (signal?.aborted) throw cancelled();

  const controller = new AbortController();
  // Latched rather than inferred: `controller.signal.aborted` is true for
  // either signal, so it cannot tell a deadline from a cancellation after the
  // fact. This is the only record of which one fired.
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onOuterAbort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener('abort', onOuterAbort);

  let response: Response;
  try {
    response = await fetch(url, {
      method: method as 'GET' | 'POST' | 'PATCH' | 'DELETE',
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (err) {
    if (signal?.aborted) {
      // The *caller* cancelled. Not a timeout: retrying would keep an
      // unmounted screen's request chain alive through the whole backoff.
      throw new ApiError({ kind: 'cancelled', message: 'The request was cancelled.', cause: err });
    }
    // The outer signal is intact, so the internal deadline is the only thing
    // that can have aborted this. `timedOut` latches that fact at the one
    // moment it is still knowable — `controller.signal.aborted` is true for
    // either signal and cannot answer it afterwards.
    //
    // Anything that is *not* an abort falls through to `toApiError`, which is
    // what maps a transport failure to `offline`. Routing every error through
    // the abort branch instead reported a dead connection as a cancellation:
    // unretryable, unrenderable, and silently wrong.
    if (timedOut) throw timedOutError(err);
    throw toApiError(err);
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', onOuterAbort);
  }

  const parsed = await parseBody(response);

  if (!response.ok) {
    const err = errorFromResponse(response.status, parsed);
    // `Retry-After` is an explicit instruction about *when* to come back. The
    // old code used it only to flip a boolean and then retried in 400ms, which
    // burned three requests against a limit the server had named. Carry the
    // value so the retry loop can respect it — and so the UI can say so.
    const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'));
    if (retryAfterMs !== undefined) {
      throw new ApiError({
        kind: err.kind,
        status: err.status,
        code: err.code,
        message: err.message,
        remedy: err.remedy,
        retryAfterMs,
        cause: err.cause,
      });
    }
    throw err;
  }

  return parsed;
}

/** Performs a request with bounded exponential backoff on transient failures. */
export async function request(options: RequestOptions): Promise<unknown> {
  let lastError: ApiError | null = null;
  const idempotent = options.idempotent ?? isIdempotentMethod(options.method ?? 'GET');

  for (let n = 0; n < MAX_ATTEMPTS; n++) {
    // A signal aborted during the backoff sleep must not start another attempt.
    if (options.signal?.aborted) throw cancelled();
    try {
      return await attempt(options);
    } catch (err) {
      const apiError = toApiError(err);
      // A non-idempotent call fails fast: the user decides whether a timed-out
      // `POST /keys` is worth repeating, because only they know whether the
      // first one landed.
      const status = apiError.status;
      const retryable =
        idempotent &&
        apiError.shouldAutoRetry &&
        (status === undefined || isRetryableStatus(status)) &&
        // A per-attempt deadline is spent, not retried. Replaying would put
        // `timeoutMs` in front of the user once per attempt — 20s × 3 with
        // backoff, so a stalled network reads as a minute of spinner. One
        // deadline is the honest answer; the retry button is the user's.
        apiError.kind !== 'timeout';
      if (!retryable || n === MAX_ATTEMPTS - 1) throw apiError;
      const delay = Math.max(apiError.retryAfterMs ?? 0, jitter(BASE_BACKOFF_MS * 2 ** n));
      // The server named a wait longer than we will sit through. Replaying
      // inside that window is a guaranteed failure, so say so instead.
      if (delay > MAX_HONOURED_RETRY_AFTER_MS) throw apiError;
      lastError = apiError;
      await sleep(delay, options.signal);
    }
  }

  throw lastError ?? new ApiError({ kind: 'unknown', message: 'Request failed.' });
}

/**
 * Performs a request and validates the response against a schema.
 *
 * A validation failure is surfaced as a `parse` ApiError rather than being
 * silently coerced: a dashboard that quietly renders wrong numbers is worse
 * than one that says it could not read the response.
 *
 * The `S extends z.ZodType<any, any, any>` constraint is load-bearing. Zod v4
 * gives `ZodType` a third `Internals` type parameter, so a bare
 * `S extends z.ZodType` constrains it to the `unknown` instantiations and
 * inference silently collapses to `unknown` for schemas built with
 * `.nullish()`/`.transform()` pipelines.
 */
export async function requestTyped<S extends z.ZodType<any, any, any>>(
  options: RequestOptions,
  schema: S
): Promise<z.infer<S>> {
  const raw = await request(options);
  const result = schema.safeParse(raw);
  if (!result.success) {
    throw new ApiError({
      kind: 'parse',
      message: 'OpenRouter returned a response this app could not read.',
      remedy: 'This usually means the API changed. Update the app.',
      cause: result.error,
    });
  }
  return result.data;
}
