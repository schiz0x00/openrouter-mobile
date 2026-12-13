/**
 * Credential pinning across the retry loop.
 *
 * A logical request's attempts must all authenticate as the account the
 * request started with. Before the pin, `request` re-read the vault on every
 * attempt, so a credential swap landing between attempts re-authenticated
 * the retry as the *new* account — replaying an old account's PATCH/PUT/
 * DELETE payload against the new account.
 *
 * The vault is mocked here (the sibling suite drives the real one) so the
 * read count and a mid-loop swap are directly observable.
 */

jest.mock('../../storage/vault', () => ({
  loadCredential: jest.fn(),
}));

/* eslint-disable import/first -- the mock above must register before the imports below resolve the vault */
import { request } from '../client';
import { loadCredential } from '../../storage/vault';
import { ApiError } from '../errors';
/* eslint-enable import/first */

const SECRET_A = 'sk-or-v1-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SECRET_B = 'sk-or-v1-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

const mockLoadCredential = loadCredential as jest.MockedFunction<() => Promise<string | null>>;

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
}

interface Reply {
  status: number;
  body?: unknown;
}

function stubFetch(replies: Reply[]): RecordedCall[] {
  const calls: RecordedCall[] = [];
  const queue = [...replies];
  (globalThis as { fetch: unknown }).fetch = jest.fn(
    async (url: string, init: RequestInit = {}) => {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries((init.headers ?? {}) as Record<string, string>)) {
        headers[k.toLowerCase()] = v;
      }
      calls.push({ url: String(url), method: init.method ?? 'GET', headers });
      const next = queue.shift() ?? { status: 200, body: {} };
      return {
        ok: next.status >= 200 && next.status < 300,
        status: next.status,
        headers: { get: () => null },
        text: async () => (next.body === undefined ? '' : JSON.stringify(next.body)),
      } as unknown as Response;
    }
  );
  return calls;
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('request: the credential is pinned for the whole logical request', () => {
  it('reads the vault once and reuses it on every attempt', async () => {
    mockLoadCredential.mockResolvedValue(SECRET_A);
    const calls = stubFetch([
      { status: 503, body: { error: { message: 'upstream' } } },
      { status: 200, body: { data: { total_credits: 5, total_usage: 1 } } },
    ]);

    const result = await request({ path: '/credits' });

    expect(result).toEqual({ data: { total_credits: 5, total_usage: 1 } });
    expect(mockLoadCredential).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.headers.authorization).toBe(`Bearer ${SECRET_A}`);
    expect(calls[1]?.headers.authorization).toBe(`Bearer ${SECRET_A}`);
  });

  it('never re-authenticates a retry as a swapped-in credential', async () => {
    // The vault would answer with the new account's secret from the second
    // read on — the swap landed between attempts. The retry must still go
    // out under the credential the logical request started with.
    mockLoadCredential.mockResolvedValueOnce(SECRET_A).mockResolvedValue(SECRET_B);
    const calls = stubFetch([
      { status: 503, body: { error: { message: 'upstream' } } },
      { status: 200, body: { data: {} } },
    ]);

    await request({ method: 'PATCH', path: '/keys/hash_1', body: { name: 'After' } });

    expect(mockLoadCredential).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.headers.authorization).toBe(`Bearer ${SECRET_A}`);
    expect(calls[1]?.headers.authorization).toBe(`Bearer ${SECRET_A}`);
    expect(calls[1]?.headers.authorization).not.toContain(SECRET_B);
  });

  it('falls back to per-attempt reads when the pin read fails', async () => {
    mockLoadCredential.mockRejectedValueOnce(new Error('vault locked')).mockResolvedValue(SECRET_A);
    const calls = stubFetch([
      { status: 503, body: { error: { message: 'upstream' } } },
      { status: 200, body: { data: { total_credits: 1, total_usage: 0 } } },
    ]);

    const result = await request({ path: '/credits' });

    expect(result).toEqual({ data: { total_credits: 1, total_usage: 0 } });
    // Pin attempt + one read per attempt.
    expect(mockLoadCredential).toHaveBeenCalledTimes(3);
    expect(calls[0]?.headers.authorization).toBe(`Bearer ${SECRET_A}`);
    expect(calls[1]?.headers.authorization).toBe(`Bearer ${SECRET_A}`);
  });

  it('fails fast as unauthorized when the pinned read finds no credential', async () => {
    mockLoadCredential.mockResolvedValue(null);
    const calls = stubFetch([{ status: 200, body: {} }]);

    const error = (await request({ path: '/credits' }).catch((e: unknown) => e)) as ApiError;

    expect(error.kind).toBe('unauthorized');
    expect(mockLoadCredential).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(0);
  });

  it('does not touch the vault for an already-aborted request', async () => {
    mockLoadCredential.mockResolvedValue(SECRET_A);
    const calls = stubFetch([{ status: 200, body: {} }]);
    const controller = new AbortController();
    controller.abort();

    const error = (await request({ path: '/credits', signal: controller.signal }).catch(
      (e: unknown) => e
    )) as ApiError;

    expect(error.kind).toBe('cancelled');
    expect(mockLoadCredential).toHaveBeenCalledTimes(0);
    expect(calls).toHaveLength(0);
  });

  it('does not pin (or read) the vault for a public request', async () => {
    mockLoadCredential.mockResolvedValue(SECRET_A);
    const calls = stubFetch([{ status: 200, body: { data: [] } }]);

    await request({ path: '/models', auth: false });

    expect(mockLoadCredential).toHaveBeenCalledTimes(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers.authorization).toBeUndefined();
  });
});
