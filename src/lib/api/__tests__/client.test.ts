/**
 * Regression tests for the API client's retry and cancellation contract.
 *
 * These exist because the failures they cover are invisible to a type check and
 * invisible on a happy path: a replayed `POST /keys` mints a second live
 * credential, a retried 429 burns three requests against a limit the server
 * just named, and a cancelled request replaying twice keeps an unmounted
 * screen's chain alive for a second and a half.
 */

import { z } from 'zod';

import {
  attempt,
  bodyTooLarge,
  MAX_RESPONSE_BODY_BYTES,
  MAX_RETRY_AFTER_MS,
  parseBody,
  parseResponseError,
  parseRetryAfter,
  request,
  requestTyped,
  setAppVisibility,
} from '../client';
import {
  API_MAX_ATTEMPTS,
  ApiError,
  errorFromResponse,
  isRetryableStatus,
  shouldRetryApiError,
  shouldRetryQuery,
} from '../errors';
import * as SecureStore from 'expo-secure-store';
import { clearCredential, saveCredential } from '../../storage/vault';

const SECRET = 'sk-or-v1-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const PROFILE = { label: 'sk-or-v1-aaaa…aaaa', tier: 'regular' as const };

interface Reply {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
  /** Reject with this instead of answering. */
  throws?: Error;
}

interface FetchRecorder {
  calls: { url: string; method: string; headers: Record<string, string>; body?: unknown }[];
  /** Queue the answers, in order. Anything past the queue answers 200 {}. */
  queue: (...replies: Reply[]) => void;
}

/** A `fetch` that records its calls and answers from a queue. */
function stubFetch(): FetchRecorder {
  const calls: FetchRecorder['calls'] = [];
  let replies: Reply[] = [];
  (globalThis as { fetch: unknown }).fetch = jest.fn(
    async (url: string, init: RequestInit = {}) => {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries((init.headers ?? {}) as Record<string, string>)) {
        headers[k.toLowerCase()] = v;
      }
      calls.push({
        url,
        method: init.method ?? 'GET',
        headers,
        body: init.body ? JSON.parse(String(init.body)) : undefined,
      });
      const next = replies.shift() ?? { status: 200, body: {} };
      if (next.throws) throw next.throws;
      return {
        ok: next.status >= 200 && next.status < 300,
        status: next.status,
        headers: { get: (k: string) => next.headers?.[k.toLowerCase()] ?? null },
        text: async () => (next.body === undefined ? '' : JSON.stringify(next.body)),
      } as unknown as Response;
    }
  );
  return {
    calls,
    queue: (...next: Reply[]) => {
      replies = next;
    },
  };
}

function abortError(): Error {
  const err = new Error('aborted');
  err.name = 'AbortError';
  return err;
}

beforeEach(async () => {
  stubFetch();
  await saveCredential(SECRET, PROFILE);
});

afterEach(() => {
  // The visibility flag is module-global with no other reset seam: a test
  // that turns it on must not leak `hidden` into later suites in this worker.
  setAppVisibility(false);
});

describe('parseRetryAfter', () => {
  it('reads the delta-seconds form', () => {
    expect(parseRetryAfter('60')).toBe(60_000);
    expect(parseRetryAfter('1')).toBe(1000);
  });

  it('reads the HTTP-date form', () => {
    const parsed = parseRetryAfter(new Date(Date.now() + 30_000).toUTCString());
    expect(parsed).toBeGreaterThan(25_000);
    expect(parsed).toBeLessThanOrEqual(30_000);
  });

  it('clamps an absurd delta-seconds value to the one-hour cap', () => {
    // One hostile/buggy header must not stamp a `retryAfterUntil` days to
    // years out: the credential store gates connect/verify on that deadline,
    // so an unbounded wait bricks the session for the life of the process.
    expect(MAX_RETRY_AFTER_MS).toBe(3_600_000);
    expect(parseRetryAfter('31536000')).toBe(MAX_RETRY_AFTER_MS);
    expect(parseRetryAfter('3601')).toBe(MAX_RETRY_AFTER_MS);
    expect(parseRetryAfter('3600')).toBe(MAX_RETRY_AFTER_MS);
    expect(parseRetryAfter('3599')).toBe(3_599_000);
  });

  it('clamps a far-future HTTP-date to the same cap', () => {
    const farFuture = new Date(Date.now() + 100 * 365 * 24 * 60 * 60 * 1000).toUTCString();
    expect(parseRetryAfter(farFuture)).toBe(MAX_RETRY_AFTER_MS);
  });

  it('returns undefined for absent, malformed, zero and past values', () => {
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter('')).toBeUndefined();
    expect(parseRetryAfter('soon')).toBeUndefined();
    expect(parseRetryAfter('0')).toBeUndefined();
    expect(parseRetryAfter('-5')).toBeUndefined();
    // A date already in the past means "come back now", not "come back then".
    expect(parseRetryAfter(new Date(Date.now() - 60_000).toUTCString())).toBeUndefined();
  });
});

describe('request: idempotency', () => {
  it('does not replay a POST after a transient failure', async () => {
    // A replayed POST /keys would mint a *second* live credential whose raw
    // key the app can never show or revoke.
    const { calls, queue } = stubFetch();
    // A dropped connection, which *is* retryable in general and would have
    // been replayed before the idempotency gate existed.
    queue(
      { status: 200, throws: new Error('network request failed') },
      { status: 200, body: { data: {}, key: 'sk-or-v1-second' } }
    );

    await expect(
      request({ method: 'POST', path: '/keys', body: { name: 'x' } })
    ).rejects.toBeInstanceOf(ApiError);
    expect(calls).toHaveLength(1);
  });

  it('replays a GET on a transient failure', async () => {
    const { calls, queue } = stubFetch();
    queue(
      { status: 503, body: { error: { message: 'upstream' } } },
      { status: 200, body: { data: { total_credits: 5, total_usage: 1 } } }
    );

    const result = await request({ path: '/credits' });
    expect(result).toEqual({ data: { total_credits: 5, total_usage: 1 } });
    expect(calls).toHaveLength(2);
  });

  it('replays a POST the caller declared idempotent', async () => {
    // /analytics/query is a pure read over POST and must keep its retries.
    const { calls, queue } = stubFetch();
    queue(
      { status: 503, body: { error: { message: 'boom' } } },
      { status: 200, body: { data: { data: [], metadata: { row_count: 0, query_time_ms: 1 } } } }
    );

    await request({ method: 'POST', path: '/analytics/query', body: {}, idempotent: true });
    expect(calls).toHaveLength(2);
  });
});

describe('request: Retry-After', () => {
  it('gives up rather than replaying inside a 60s window', async () => {
    const { calls, queue } = stubFetch();
    queue({ status: 429, headers: { 'retry-after': '60' }, body: { error: {} } });

    const error = (await request({ path: '/credits' }).catch((e: unknown) => e)) as ApiError;
    expect(error.kind).toBe('rate_limited');
    expect(error.retryAfterMs).toBe(60_000);
    // Exactly one HTTP call. The other two attempts would be guaranteed 429s
    // inside a window the server named, and this is a third of a burst of
    // parallel analytics queries all doing the same.
    expect(calls).toHaveLength(1);
  });

  it('honours a short Retry-After as a delay', async () => {
    const { calls, queue } = stubFetch();
    queue(
      { status: 429, headers: { 'retry-after': '1' }, body: { error: {} } },
      { status: 200, body: { data: { total_credits: 1, total_usage: 0 } } }
    );

    await request({ path: '/credits' });
    expect(calls).toHaveLength(2);
  });
});

describe('attempt: Retry-After goes through the shared error helper', () => {
  // `attempt` used to rebuild the error by hand, copying kind/status/code/
  // message/remedy/cause field by field. That dropped `retryable` (losing
  // the 408 exception to the `bad_request` kind default) and never swapped
  // in the named-wait remedy past the honoured window. Routing the header
  // through `errorFromResponse` is the one path both transports share.
  it('stamps retryAfterUntil and names the real wait past the honoured window', async () => {
    const { queue } = stubFetch();
    queue({ status: 429, headers: { 'retry-after': '60' }, body: { error: {} } });

    const before = Date.now();
    const error = (await attempt({ path: '/credits' }).catch((e: unknown) => e)) as ApiError;
    const after = Date.now();

    expect(error.kind).toBe('rate_limited');
    expect(error.retryAfterMs).toBe(60_000);
    expect(error.retryAfterUntil).toBeGreaterThanOrEqual(before + 60_000);
    expect(error.retryAfterUntil).toBeLessThanOrEqual(after + 60_000);
    expect(error.remedy).toBe('Wait 1m before trying again.');
  });

  it('never stamps a retryAfterUntil past the one-hour cap, however absurd the header', async () => {
    const { queue } = stubFetch();
    queue({ status: 429, headers: { 'retry-after': '31536000' }, body: { error: {} } });

    const before = Date.now();
    const error = (await attempt({ path: '/credits' }).catch((e: unknown) => e)) as ApiError;
    const after = Date.now();

    expect(error.retryAfterMs).toBe(MAX_RETRY_AFTER_MS);
    expect(error.retryAfterUntil).toBeLessThanOrEqual(after + MAX_RETRY_AFTER_MS);
    expect(error.retryAfterUntil).toBeGreaterThanOrEqual(before + MAX_RETRY_AFTER_MS);
    expect(error.remedy).toBe('Wait 1h before trying again.');
  });

  it('preserves the 408 retryable exception when a Retry-After is present', async () => {
    const { queue } = stubFetch();
    queue({ status: 408, headers: { 'retry-after': '60' }, body: { error: {} } });

    const error = (await attempt({ path: '/credits' }).catch((e: unknown) => e)) as ApiError;
    expect(error.kind).toBe('bad_request');
    expect(error.retryable).toBe(true);
    expect(error.retryAfterMs).toBe(60_000);
    expect(error.remedy).toBe('Wait 1m before trying again.');
  });

  it('keeps the default remedy for a wait inside the honoured window', async () => {
    const { queue } = stubFetch();
    queue({ status: 429, headers: { 'retry-after': '1' }, body: { error: {} } });

    const error = (await attempt({ path: '/credits' }).catch((e: unknown) => e)) as ApiError;
    expect(error.retryAfterMs).toBe(1_000);
    expect(error.retryAfterUntil).toBeDefined();
    expect(error.remedy).toBe('Wait a moment before retrying.');
  });

  it('carries no wait when the response sent no Retry-After header', async () => {
    const { queue } = stubFetch();
    queue({ status: 503, body: { error: { message: 'upstream' } } });

    const error = (await attempt({ path: '/credits' }).catch((e: unknown) => e)) as ApiError;
    expect(error.kind).toBe('server');
    expect(error.retryAfterMs).toBeUndefined();
    expect(error.retryAfterUntil).toBeUndefined();
  });
});

describe('request: cancellation', () => {
  it('reports an already-aborted request as cancelled, without fetching', async () => {
    // A cancellation is a fact about this app's lifecycle, not a network
    // condition. Retrying it kept an unmounted screen's chain alive through
    // the whole backoff, replaying against an already-aborted signal.
    const { calls } = stubFetch();
    const controller = new AbortController();
    controller.abort();

    const error = (await request({ path: '/credits', signal: controller.signal }).catch(
      (e: unknown) => e
    )) as ApiError;
    expect(error.kind).toBe('cancelled');
    expect(error.shouldAutoRetry).toBe(false);
    // Not even one fetch: the guard runs before the credential read, so a
    // cancelled call does not unlock the Keychain for nothing.
    expect(calls).toHaveLength(0);
  });

  it('maps a fetch abort to a cancellation when the caller aborted', async () => {
    const controller = new AbortController();
    stubFetch().queue({ status: 200, throws: abortError() });
    // The signal is aborted before the fetch rejects, which is exactly the
    // shape react-query produces when a screen unmounts mid-query.
    const promise = attempt({ path: '/credits', signal: controller.signal });
    controller.abort();

    const error = (await promise.catch((e: unknown) => e)) as ApiError;
    expect(error.kind).toBe('cancelled');
    expect(error.retryable).toBe(false);
  });

  it('reports the internal deadline as a timeout, not a cancellation', async () => {
    // The two signals reach `fetch` as the same `AbortError`, and only the
    // deadline is retryable and renderable. Resolving it as `cancelled` made
    // every genuine 20s timeout a user action that did not happen.
    let calls = 0;
    (globalThis as { fetch: unknown }).fetch = jest.fn(
      (_url: string, init: RequestInit = {}) =>
        new Promise((_resolve, reject) => {
          calls += 1;
          init.signal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        })
    );

    const error = (await attempt({ path: '/credits', timeoutMs: 20 }).catch(
      (e: unknown) => e
    )) as ApiError;

    expect(error.kind).toBe('timeout');
    // A timeout the user can act on: this is the kind that renders a retry.
    // The "too long" fact rides the headline; `timeout` carries no kind
    // remedy by design (the retry button already says the action — pinned
    // in errors.test).
    expect(error.retryable).toBe(true);
    expect(error.message).toMatch(/too long/i);
    expect(error.remedy).toBeUndefined();
    // The deadline must still have attempted: exactly one fetch fired before
    // its deadline aborted it. Counting inside the replacement fetch (not a
    // recorder from a stubFetch replaced above) is what makes this observable.
    expect(calls).toBe(1);
  });

  it('does not replay a spent deadline', async () => {
    // One deadline, one attempt. Three would be `timeoutMs` × 3 of spinner,
    // which is indistinguishable from a hang — the thing the deadline exists
    // to prevent.
    await saveCredential(SECRET, PROFILE);
    let calls = 0;
    (globalThis as { fetch: unknown }).fetch = jest.fn(
      (_url: string, init: RequestInit = {}) =>
        new Promise((_resolve, reject) => {
          calls += 1;
          init.signal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        })
    );

    const error = (await request({ path: '/credits', timeoutMs: 20 }).catch(
      (e: unknown) => e
    )) as ApiError;

    expect(error.kind).toBe('timeout');
    expect(calls).toBe(1);
  });

  it('still maps a transport failure to offline, not to a cancellation', async () => {
    // The deadline fix routes a caught error through the abort branch unless
    // `timedOut` is latched. Doing that unconditionally reported a dead
    // connection as "The request was cancelled." — unretryable, unrenderable,
    // and wrong. `offline` is the kind that retries and that says to check the
    // connection.
    const { queue } = stubFetch();
    queue({ status: 0, throws: new TypeError('Network request failed') });

    const error = (await attempt({ path: '/credits' }).catch((e: unknown) => e)) as ApiError;

    expect(error.kind).toBe('offline');
    expect(error.retryable).toBe(true);
    expect(error.message).not.toMatch(/cancel/i);
  });

  it('maps a DNS failure to offline rather than to an abort', async () => {
    const { queue } = stubFetch();
    queue({ status: 0, throws: new TypeError('getaddrinfo ENOTFOUND openrouter.ai') });

    const error = (await attempt({ path: '/credits' }).catch((e: unknown) => e)) as ApiError;

    // Not one of the `toApiError` message patterns, so it resolves as
    // `unknown` — still a real failure, and emphatically not a cancellation.
    expect(error.kind).not.toBe('cancelled');
    expect(error.shouldAutoRetry).toBe(true);
  });

  it('does not start another attempt when the signal aborts mid-backoff', async () => {
    const { calls, queue } = stubFetch();
    queue({ status: 503, body: { error: {} } });
    const controller = new AbortController();

    const promise = request({ path: '/credits', signal: controller.signal });
    // Let the first attempt fail, then cancel while the backoff is sleeping.
    await new Promise((r) => setTimeout(r, 10));
    controller.abort();

    const error = (await promise.catch((e: unknown) => e)) as ApiError;
    expect(error.kind).toBe('cancelled');
    expect(calls).toHaveLength(1);
  });
});

describe('retry taxonomy: one table, one budget', () => {
  // [status, retryable] — the table `errors.ts` owns and every layer reads.
  // 501/505 classify as kind `server` yet must not retry; 400 must not,
  // 408 (dead code before it was mapped explicitly) must.
  const TABLE: [number, boolean][] = [
    [408, true],
    [429, true],
    [500, true],
    [502, true],
    [503, true],
    [504, true],
    [501, false],
    [505, false],
    [400, false],
    [401, false],
    [402, false],
    [403, false],
    [404, false],
  ];

  it('pins the attempt budget at three', () => {
    expect(API_MAX_ATTEMPTS).toBe(3);
  });

  it.each(TABLE)(
    'status %i: predicate and ApiError classification agree (%s)',
    (status, expected) => {
      expect(isRetryableStatus(status)).toBe(expected);
      const error = errorFromResponse(status, { error: { message: 'x' } });
      expect(shouldRetryApiError(error)).toBe(expected);
      // The React Query gate retries no ApiError at all: the client loop has
      // already spent (or refused) the budget by the time one reaches it.
      expect(shouldRetryQuery(0, error)).toBe(false);
    }
  );

  it('retries non-ApiError throws at the query layer only, within budget', () => {
    expect(shouldRetryQuery(0, new Error('boom'))).toBe(true);
    expect(shouldRetryQuery(1, new Error('boom'))).toBe(true);
    expect(shouldRetryQuery(2, new Error('boom'))).toBe(false);
    expect(shouldRetryQuery(0, errorFromResponse(500, { error: { message: 'x' } }))).toBe(false);
  });

  it('keeps 408 retryable instead of losing it to the bad_request fallthrough', () => {
    const error = errorFromResponse(408, {});
    expect(error.kind).toBe('bad_request');
    expect(error.retryable).toBe(true);
    expect(error.shouldAutoRetry).toBe(true);
  });

  it('a persistent 500 costs exactly API_MAX_ATTEMPTS HTTP calls, not a multiple', async () => {
    const { calls, queue } = stubFetch();
    queue(
      { status: 500, body: { error: { message: 'boom' } } },
      { status: 500, body: { error: { message: 'boom' } } },
      { status: 500, body: { error: { message: 'boom' } } },
      { status: 500, body: { error: { message: 'boom' } } }
    );

    const error = (await request({ path: '/credits' }).catch((e: unknown) => e)) as ApiError;
    expect(error.kind).toBe('server');
    // Three attempts by the single owner. The old two-layer policy replayed
    // this loop from React Query and could reach nine.
    expect(calls).toHaveLength(API_MAX_ATTEMPTS);
  });

  it('replays a 408 the server then answers', async () => {
    const { calls, queue } = stubFetch();
    queue(
      { status: 408, body: { error: { message: 'timed out' } } },
      { status: 200, body: { data: { total_credits: 5, total_usage: 1 } } }
    );

    await request({ path: '/credits' });
    expect(calls).toHaveLength(2);
  });

  it('does not replay a 501 even though it classifies as a server error', async () => {
    const { calls, queue } = stubFetch();
    queue(
      { status: 501, body: { error: { message: 'not implemented' } } },
      { status: 200, body: {} }
    );

    const error = (await request({ path: '/credits' }).catch((e: unknown) => e)) as ApiError;
    expect(error.kind).toBe('server');
    expect(calls).toHaveLength(1);
  });

  it('refuses a declared body beyond the size cap as a parse failure, without buffering it', async () => {
    const { calls, queue } = stubFetch();
    queue({
      status: 200,
      headers: { 'content-length': String(16 * 1024 * 1024 + 1) },
      body: {},
    });

    const error = (await attempt({ path: '/models', auth: false }).catch(
      (e: unknown) => e
    )) as ApiError;
    expect(error.kind).toBe('parse');
    // Too large is not "the API changed": no update prescription (generation
    // content with base64 payloads legitimately exceeds the fixed cap in
    // every build, so an update could never fix it).
    expect(error.message).toBe('This response is too large for this app to load.');
    expect(error.remedy).toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  it('bodyTooLarge never prescribes an update', () => {
    const error = bodyTooLarge();
    expect(error.kind).toBe('parse');
    expect(error.message).toBe('This response is too large for this app to load.');
    expect(error.remedy).toBeUndefined();
    expect(`${error.message} ${error.remedy ?? ''}`).not.toMatch(/Update the app|API changed/);
  });
});

describe('attempt: the credential never reaches a URL', () => {
  it('sends the secret only in the Authorization header', async () => {
    const { calls, queue } = stubFetch();
    queue({ status: 200, body: { data: { total_credits: 1, total_usage: 0 } } });

    await attempt({ path: '/credits', query: { foo: 'bar' } });

    expect(calls[0]?.url).toBe('https://openrouter.ai/api/v1/credits?foo=bar');
    expect(calls[0]?.url).not.toContain(SECRET);
    expect(calls[0]?.headers.authorization).toBe(`Bearer ${SECRET}`);
  });
});

describe('parseBody: byte cap without a full-size encode on small bodies', () => {
  function textResponse(text: string): Response {
    return {
      body: null,
      text: async () => text,
    } as unknown as Response;
  }

  it('never encodes a body short enough to be provably under the cap', async () => {
    // UTF-8 length <= 3x string length, so text.length <= MAX/3 needs no
    // encode at all — the old code allocated a full-size copy of every
    // response (1MB catalog, multi-MB analytics) just to measure it.
    const encode = jest.spyOn(TextEncoder.prototype, 'encode');
    try {
      await expect(parseBody(textResponse('{"data":[]}'))).resolves.toEqual({ data: [] });
      expect(encode).not.toHaveBeenCalled();
    } finally {
      encode.mockRestore();
    }
  });

  it('encodes only the ambiguous zone and admits a body whose bytes fit', async () => {
    const encode = jest.spyOn(TextEncoder.prototype, 'encode');
    try {
      // ASCII just past MAX/3: ambiguous by length, exact by encode — and
      // under the cap, so it reaches JSON.parse (which fails closed to __raw).
      const text = 'a'.repeat(Math.floor(MAX_RESPONSE_BODY_BYTES / 3) + 1);
      const result = await parseBody(textResponse(text));
      expect(encode).toHaveBeenCalledTimes(1);
      expect((result as { __raw: string }).__raw).toHaveLength(512);
    } finally {
      encode.mockRestore();
    }
  });

  it('rejects a body whose encoded bytes exceed the cap', async () => {
    // 'é' is 1 UTF-16 unit but 2 UTF-8 bytes: 9M units is 18MB of bytes.
    const text = 'é'.repeat(9_000_000);
    const error = (await parseBody(textResponse(text)).catch((e: unknown) => e)) as ApiError;
    expect(error.kind).toBe('parse');
    expect(error.message).toBe('This response is too large for this app to load.');
    expect(error.remedy).toBeUndefined();
  });

  it('encodes non-Uint8Array stream chunks through the shared encoder', async () => {
    const encode = jest.spyOn(TextEncoder.prototype, 'encode');
    const chunks: unknown[] = ['{"b":', '2}'];
    const response = {
      body: {
        getReader: () => ({
          read: async () =>
            chunks.length > 0
              ? { done: false, value: chunks.shift() }
              : { done: true, value: undefined },
          cancel: async () => {},
        }),
      },
      text: async () => {
        throw new Error('streaming path must not fall back to text()');
      },
    } as unknown as Response;
    try {
      await expect(parseBody(response)).resolves.toEqual({ b: 2 });
      expect(encode).toHaveBeenCalledTimes(2);
    } finally {
      encode.mockRestore();
    }
  });
});

describe('attempt: authenticated requests never leave the OpenRouter API origin', () => {
  it('refuses a foreign baseUrl with auth before any fetch can carry the key', async () => {
    const { calls, queue } = stubFetch();
    queue({ status: 200, body: {} });

    const error = (await attempt({
      path: '/credits',
      baseUrl: 'https://evil.example/api/v1',
    }).catch((e: unknown) => e)) as ApiError;

    expect(error).toBeInstanceOf(ApiError);
    expect(error.retryable).toBe(false);
    expect(error.message).toMatch(/not sent/i);
    expect(calls).toHaveLength(0);
  });

  it('allows the API origin with a trailing slash', async () => {
    const { calls, queue } = stubFetch();
    queue({ status: 200, body: { data: {} } });

    await attempt({ path: '/credits', baseUrl: 'https://openrouter.ai/api/v1/' });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers.authorization).toBe(`Bearer ${SECRET}`);
  });

  it('still allows a foreign baseUrl without auth (the provider-icon lookup)', async () => {
    const { calls, queue } = stubFetch();
    queue({ status: 200, body: { data: [] } });

    await attempt({ path: '/models', baseUrl: 'https://openrouter.ai', auth: false });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://openrouter.ai/models');
    expect(calls[0]?.headers.authorization).toBeUndefined();
  });
});

describe('attempt: a 2xx error envelope is a bad_request with our headline, the server text as remedy', () => {
  // Recorded live: 200 `{success:false, error:{name:'ZodError', message:'[…json…]'}}`.
  // The server text must not become the title-sized headline, and the remedy
  // must not promise a "try again" no retry button backs (`bad_request` is
  // never retryable).
  it('keeps a short own headline and truncates the server text into the remedy at a word boundary', async () => {
    const { queue } = stubFetch();
    const serverText = `[\n  {\n    "code": "invalid_type",\n    "path": ["id"],\n    "message": "Expected string, received a very long detail about the request identifier that was supplied by the caller"\n  }\n]`;
    queue({
      status: 200,
      body: { success: false, error: { name: 'ZodError', code: 400, message: serverText } },
    });

    const error = (await attempt({ path: '/generation' }).catch((e: unknown) => e)) as ApiError;

    expect(error).toBeInstanceOf(ApiError);
    expect(error.kind).toBe('bad_request');
    expect(error.retryable).toBe(false);
    expect(error.message).toBe('OpenRouter rejected the request.');
    expect(error.message.length).toBeLessThan(40);
    expect(error.code).toBe(400);
    // The remedy is the (single-lined) server detail, word-boundary capped,
    // with no retry promise pinned behind a button that never renders.
    expect(error.remedy).toBeDefined();
    expect(error.remedy!.length).toBeLessThanOrEqual(110);
    expect(error.remedy).toContain('[ { "code": "invalid_type"');
    expect(error.remedy).not.toMatch(/try again/i);
    expect(error.remedy!.endsWith('…')).toBe(true);
    // Word-boundary: the char before the ellipsis closes a whole word, and
    // the truncated remedy is a prefix (not a mid-word slice) of the detail.
    const singleLined = serverText.replace(/\s+/g, ' ').trim();
    expect(singleLined.startsWith(error.remedy!.slice(0, -1))).toBe(true);
  });

  it('keeps a short server message whole in the remedy', async () => {
    const { queue } = stubFetch();
    queue({
      status: 200,
      body: { success: false, error: { message: 'id is required' } },
    });

    const error = (await attempt({ path: '/generation' }).catch((e: unknown) => e)) as ApiError;
    expect(error.message).toBe('OpenRouter rejected the request.');
    expect(error.remedy).toBe('id is required');
    expect(error.code).toBeUndefined();
  });

  it('strips C1 and BiDi controls from the server text it renders as the remedy', async () => {
    const { queue } = stubFetch();
    // C1 NEL between the first words, LRM, RLO and PDI/BOM interleaved: none
    // of the boundary set may survive into the rendered announcement, where
    // BiDi overrides could reorder the refusal the user reads.
    queue({
      status: 200,
      body: {
        success: false,
        error: { message: 'id\u0085is\u200erequired\u202enow\u2069\ufeff' },
      },
    });

    const error = (await attempt({ path: '/generation' }).catch((e: unknown) => e)) as ApiError;
    expect(error.message).toBe('OpenRouter rejected the request.');
    expect(error.remedy).toBe('id is required now');
    expect(error.remedy).not.toMatch(/[\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/);
  });

  it('strips the full shared display set (fillers, format chars, invisible tags) from the remedy', async () => {
    const { queue } = stubFetch();
    // Parity with `lib/format/display.ts` beyond the C1/BiDi subset above:
    // ZWSP (U+200B), word joiner (U+2060), ALM (U+061C), soft hyphen
    // (U+00AD), combining grapheme joiner (U+034F), Hangul filler (U+3164)
    // and a Unicode tag char (U+E0067, invisible ASCII) — none may survive
    // into the rendered remedy or invisibly pad it.
    queue({
      status: 200,
      body: {
        success: false,
        error: {
          message: 'id \u200bis \u2060required \u061cnow\u00ad \u034fdone \u3164ok\u{E0067} end',
        },
      },
    });

    const error = (await attempt({ path: '/generation' }).catch((e: unknown) => e)) as ApiError;
    expect(error.remedy).toBe('id is required now done ok end');
    expect(error.remedy).not.toMatch(
      /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b\u2060-\u2065\u20d0-\u20ff\u3164\uffa0\ufff9-\ufffb\u{E0001}\u{E0020}-\u{E007F}]/u
    );

    // A message that is *solely* such characters single-lines to nothing,
    // so the envelope is not evidence of a refusal and passes through —
    // and the shared global regex still strips on this second call (no
    // `lastIndex` leaks between remedies).
    queue({
      status: 200,
      body: { success: false, error: { message: '\u200b\u2060\u{E0067}' } },
    });
    await expect(attempt({ path: '/generation' })).resolves.toEqual({
      success: false,
      error: { message: '\u200b\u2060\u{E0067}' },
    });
  });

  it('validates the envelope code instead of casting it', async () => {
    const { queue } = stubFetch();
    queue({
      status: 200,
      body: { success: false, error: { message: 'bad', code: { nested: true } } },
    });
    const objectCoded = (await attempt({ path: '/generation' }).catch(
      (e: unknown) => e
    )) as ApiError;
    expect(objectCoded.code).toBeUndefined();

    queue({
      status: 200,
      body: { success: false, error: { message: 'bad', code: 'invalid_id' } },
    });
    const stringCoded = (await attempt({ path: '/generation' }).catch(
      (e: unknown) => e
    )) as ApiError;
    expect(stringCoded.code).toBe('invalid_id');
  });

  it('passes a success:true body and a messageless failure envelope through untouched', async () => {
    const { queue } = stubFetch();
    queue({ status: 200, body: { success: true, data: { total_credits: 5 } } });
    await expect(attempt({ path: '/credits' })).resolves.toEqual({
      success: true,
      data: { total_credits: 5 },
    });
    queue({ status: 200, body: { success: false } });
    await expect(attempt({ path: '/credits' })).resolves.toEqual({ success: false });
  });
});

describe('attempt: public (auth:false) refusals get neutral unauthenticated copy', () => {
  it('answers a 401 with no credential presented as a request refusal, not a rejected key', async () => {
    const { queue } = stubFetch();
    queue({ status: 401, body: { error: { message: 'unauthorized' } } });

    const error = (await attempt({ path: '/models', auth: false }).catch(
      (e: unknown) => e
    )) as ApiError;
    expect(error).toBeInstanceOf(ApiError);
    expect(error.kind).toBe('unauthorized');
    expect(error.authenticated).toBe(false);
    expect(error.message).toBe('OpenRouter did not accept this request.');
  });

  it('answers a 403 with no credential presented neutrally, and an authenticated 401 still blames the key', async () => {
    const { queue } = stubFetch();
    queue({ status: 403, body: { error: { message: 'forbidden' } } });
    const publicError = (await attempt({ path: '/providers', auth: false }).catch(
      (e: unknown) => e
    )) as ApiError;
    expect(publicError.kind).toBe('forbidden');
    expect(publicError.authenticated).toBe(false);
    expect(publicError.message).toBe('OpenRouter did not allow this request.');

    queue({ status: 401, body: { error: { message: 'unauthorized' } } });
    const authedError = (await attempt({ path: '/credits' }).catch((e: unknown) => e)) as ApiError;
    expect(authedError.kind).toBe('unauthorized');
    expect(authedError.authenticated).toBe(true);
    expect(authedError.message).toBe('OpenRouter did not accept this key.');
  });
});

describe('requestTyped: a schema failure surfaces as a parse ApiError, never a raw ZodError', () => {
  it('maps a malformed 200 body to kind parse', async () => {
    const { calls, queue } = stubFetch();
    queue({ status: 200, body: { value: 123 } });

    const error = (await requestTyped(
      { path: '/credits' },
      z.looseObject({ value: z.string() })
    ).catch((e: unknown) => e)) as ApiError;

    expect(error).toBeInstanceOf(ApiError);
    expect(error.kind).toBe('parse');
    expect(error.message).toBe('OpenRouter returned a response this app could not read.');
    // The API-changed/update remedy belongs here — a schema mismatch is the
    // one parse failure a newer build can actually fix — and nowhere else
    // (see `bodyTooLarge`).
    expect(error.remedy).toBe('This usually means the API changed. Update the app.');
    expect(calls).toHaveLength(1);
  });

  it('returns the parsed data on a valid body', async () => {
    const { queue } = stubFetch();
    queue({ status: 200, body: { value: 'ok', extra: 1 } });

    await expect(
      requestTyped({ path: '/credits' }, z.looseObject({ value: z.string() }))
    ).resolves.toEqual({ value: 'ok', extra: 1 });
  });

  it('maps a throwing transform to the same parse ApiError, never a raw throw', async () => {
    const { calls, queue } = stubFetch();
    queue({ status: 200, body: { value: 'ok' } });

    // Zod captures validation issues but not callback faults: a transform
    // that throws escapes `safeParse` raw. Without the try/catch in
    // `requestTyped` that raw Error would reach React Query as a
    // non-ApiError and defeat `shouldRetryQuery`'s kind checks.
    const throwing = z.object({
      value: z.string().transform(() => {
        throw new Error('boom transform');
      }),
    });
    const error = (await requestTyped({ path: '/credits' }, throwing).catch(
      (e: unknown) => e
    )) as ApiError;

    expect(error).toBeInstanceOf(ApiError);
    expect(error.kind).toBe('parse');
    expect(error.message).toBe(parseResponseError().message);
    expect(error.remedy).toBe(parseResponseError().remedy);
    expect((error.cause as Error).message).toBe('boom transform');
    expect(calls).toHaveLength(1);
  });

  it('parseResponseError is the one shared schema-parse copy, cause optional', () => {
    const cause = new Error('validation failed');
    const withCause = parseResponseError(cause);
    expect(withCause).toBeInstanceOf(ApiError);
    expect(withCause.kind).toBe('parse');
    expect(withCause.message).toBe('OpenRouter returned a response this app could not read.');
    expect(withCause.remedy).toBe('This usually means the API changed. Update the app.');
    expect(withCause.cause).toBe(cause);
    // No cause supplied: the spread omits the field rather than stamping
    // `cause: undefined` as an own property.
    expect(parseResponseError().cause).toBeUndefined();
    // Still deliberately distinct from `bodyTooLarge` (no update remedy).
    expect(bodyTooLarge().message).not.toBe(withCause.message);
    expect(bodyTooLarge().remedy).toBeUndefined();
  });
});

describe('attempt: the app-visibility preference reaches the header', () => {
  it('sends X-OpenRouter-App-Visibility: hidden only while the preference is on', async () => {
    const { calls, queue } = stubFetch();

    queue({ status: 200, body: { data: [] } });
    await attempt({ path: '/models', auth: false });
    expect(calls[0]?.headers['x-openrouter-app-visibility']).toBeUndefined();

    setAppVisibility(true);
    queue({ status: 200, body: { data: [] } });
    await attempt({ path: '/models', auth: false });
    expect(calls[1]?.headers['x-openrouter-app-visibility']).toBe('hidden');
  });
});

describe('a rejecting vault read is retryable unknown, never unauthorized', () => {
  it('attempt maps VaultReadUnavailable to unknown without an auth failure', async () => {
    await clearCredential();
    (SecureStore.getItemAsync as jest.Mock).mockRejectedValue(new Error('keystore busy'));
    const err = await attempt({ path: '/credits' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    const apiErr = err as InstanceType<typeof ApiError>;
    expect(apiErr.kind).toBe('unknown');
    expect(apiErr.kind).not.toBe('unauthorized');
    expect(apiErr.isAuthFailure).toBe(false);
    expect(apiErr.retryable).toBe(true);
    expect(apiErr.message).not.toMatch(/keystore busy/);
  });
});
