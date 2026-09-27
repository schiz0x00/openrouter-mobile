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
 * It holds no state beyond an optional credential getter, so the same client
 * serves the public (unauthenticated) model catalog and the authenticated
 * analytics routes.
 */

import { z } from 'zod';

import { loadCredential } from '../storage/vault';
import { ApiError, errorFromResponse, toApiError } from './errors';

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

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  path: string;
  query?: Record<string, string | number | boolean | undefined | null>;
  body?: unknown;
  /** Pass `false` for endpoints that work unauthenticated. Defaults to true. */
  auth?: boolean;
  /** Override the per-attempt timeout. */
  timeoutMs?: number;
  signal?: AbortSignal;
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

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status === 502 || status === 503 || status === 504;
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

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const onOuterAbort = () => controller.abort();
  signal?.addEventListener('abort', onOuterAbort);

  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (err) {
    if (signal?.aborted) {
      throw new ApiError({ kind: 'timeout', message: 'The request was cancelled.', cause: err });
    }
    throw toApiError(err);
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', onOuterAbort);
  }

  const parsed = await parseBody(response);

  if (!response.ok) {
    const err = errorFromResponse(response.status, parsed);
    // A `Retry-After` header is an explicit server instruction to come back, so
    // it overrides the status-derived retryability. Re-wrap rather than mutate,
    // because `ApiError` is immutable by design.
    const retryAfter = Number(response.headers.get('retry-after'));
    if (Number.isFinite(retryAfter) && retryAfter > 0) {
      throw new ApiError({
        kind: err.kind,
        status: err.status,
        code: err.code,
        message: err.message,
        remedy: err.remedy,
        retryable: true,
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

  for (let n = 0; n < MAX_ATTEMPTS; n++) {
    try {
      return await attempt(options);
    } catch (err) {
      const apiError = toApiError(err);
      const status = apiError.status;
      const retryable =
        apiError.shouldAutoRetry && (status === undefined || isRetryableStatus(status));
      if (!retryable || n === MAX_ATTEMPTS - 1) throw apiError;
      lastError = apiError;
      await sleep(jitter(BASE_BACKOFF_MS * 2 ** n));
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
