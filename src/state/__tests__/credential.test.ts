/**
 * Credential-store concurrency.
 *
 * The store's operations probe the network, so two of them can overlap: a
 * pull-to-refresh verification still in flight when the user disconnects, or a
 * slow `connect` resolving after a faster one. Without a supersession token
 * the loser wins, and it wins destructively — a `verify()` for a revoked key A
 * can delete a key B the user connected in the meantime, and a `verify()` for
 * A can repopulate the account card after the user signed out of A.
 */

import { useCredentialStore, setQueryClient } from '../credential';
import type { ApiError } from '../../lib/api/errors';
import { clearCredential, loadCredential, saveCredential } from '../../lib/storage/vault';

const KEY_A = 'sk-or-v1-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const KEY_B = 'sk-or-v1-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

const PROFILE_A = { label: 'sk-or-v1-aaaa…aaaa', tier: 'regular' as const, userId: 'user-a' };
const PROFILE_B = { label: 'sk-or-v1-bbbb…bbbb', tier: 'management' as const, userId: 'user-b' };

interface Probe {
  auth: string | null;
  succeed(body: unknown): void;
  rejectWith401(): void;
}

/**
 * A controllable `GET /api/v1/key`.
 *
 * Each probe is held open until the test answers it, which is the whole point:
 * the bugs under test only appear when a verification is *still in flight*
 * while a later connect or disconnect lands.
 */
function stubKeyRoute() {
  const pending: Probe[] = [];
  (globalThis as { fetch: unknown }).fetch = jest.fn(
    (_url: string, init: RequestInit = {}) =>
      new Promise((resolve) => {
        const headers = (init.headers ?? {}) as Record<string, string>;
        pending.push({
          auth: headers.Authorization ?? null,
          succeed: (body) =>
            resolve({
              ok: true,
              status: 200,
              headers: { get: () => null },
              json: async () => body,
            }),
          rejectWith401: () =>
            resolve({
              ok: false,
              status: 401,
              headers: { get: () => null },
              json: async () => ({ error: { message: 'No auth' } }),
            }),
        });
      })
  );
  return {
    /** Lets the credential read resolve so the fetch is really in flight. */
    async settle() {
      await new Promise((r) => setTimeout(r, 0));
    },
    /** Probes waiting right now, oldest first. Does not consume them. */
    peek(): Probe[] {
      return [...pending];
    },
    /** Takes the probes waiting right now, oldest first. */
    drain(): Probe[] {
      return pending.splice(0);
    },
  };
}

beforeEach(async () => {
  useCredentialStore.setState({
    status: 'disconnected',
    profile: null,
    error: null,
    lastVerifiedAt: null,
    epoch: 0,
  });
  await clearCredential();
  setQueryClient(null);
  jest.clearAllMocks();
});

describe('epoch: an in-flight verify cannot resurrect a signed-out credential', () => {
  it('leaves the store disconnected when disconnect lands first', async () => {
    const route = stubKeyRoute();
    await saveCredential(KEY_A, PROFILE_A);
    useCredentialStore.setState({ status: 'connected', profile: PROFILE_A });

    const verifying = useCredentialStore.getState().verify();
    await route.settle();
    expect(route.peek()).toHaveLength(1);

    await useCredentialStore.getState().disconnect();

    // Now let the probe land. Before the epoch guard this resolved to
    // 'connected' with A's profile while the vault held nothing — an account
    // card, showing the redacted label and user id, for a key just signed out.
    route.drain().forEach((probe) =>
      probe.succeed({
        data: { label: PROFILE_A.label, is_management_key: false, creator_user_id: 'user-a' },
      })
    );
    await verifying;

    const state = useCredentialStore.getState();
    expect(state.status).toBe('disconnected');
    expect(state.profile).toBeNull();
    expect(await loadCredential()).toBeNull();
  });
});

describe('epoch: a superseded verify cannot delete a newer credential', () => {
  it('does not clear a key B connected while A was being verified', async () => {
    const route = stubKeyRoute();
    await saveCredential(KEY_A, PROFILE_A);
    useCredentialStore.setState({ status: 'connected', profile: PROFILE_A });

    const verifyingA = useCredentialStore.getState().verify();
    await route.settle();
    // Hold A's probe rather than answering it, so its 401 lands *after* B.
    const [probeA] = route.drain();

    const connectingB = useCredentialStore.getState().connect(KEY_B);
    await route.settle();
    route.drain().forEach((probe) =>
      probe.succeed({
        data: { label: PROFILE_B.label, is_management_key: true, creator_user_id: 'user-b' },
      })
    );
    await connectingB;

    // A's 401 arrives late. The store must ignore it entirely: acting on it
    // would clear the vault and destroy the key the user just connected.
    expect(probeA?.auth).toBe(`Bearer ${KEY_A}`);
    probeA?.rejectWith401();
    await verifyingA;

    expect(await loadCredential()).toBe(KEY_B);
    expect(useCredentialStore.getState().profile?.userId).toBe('user-b');
    expect(useCredentialStore.getState().status).toBe('connected');
  });
});

describe('epoch: a slow connect cannot overwrite a faster one', () => {
  it('keeps the last connect that actually completed', async () => {
    const route = stubKeyRoute();

    const slow = useCredentialStore.getState().connect(KEY_A);
    await route.settle();
    const fast = useCredentialStore.getState().connect(KEY_B);
    await route.settle();

    // B answers first and wins the race.
    route.peek()[1]?.succeed({
      data: { label: PROFILE_B.label, is_management_key: true, creator_user_id: 'user-b' },
    });
    await fast;
    route.peek()[0]?.succeed({
      data: { label: PROFILE_A.label, is_management_key: false, creator_user_id: 'user-a' },
    });
    await slow;

    const state = useCredentialStore.getState();
    expect(state.status).toBe('connected');
    expect(state.profile?.userId).toBe('user-b');
    expect(await loadCredential()).toBe(KEY_B);
  });
});

describe('connect: a rejected candidate does not disown a working credential', () => {
  it('keeps the previous profile and leaves the vault untouched', async () => {
    await saveCredential(KEY_A, PROFILE_A);
    useCredentialStore.setState({ status: 'connected', profile: PROFILE_A, epoch: 1 });
    (globalThis as { fetch: unknown }).fetch = jest.fn(async () => ({
      ok: false,
      status: 401,
      headers: { get: () => null },
      json: async () => ({ error: { message: 'No auth' } }),
    }));

    await expect(useCredentialStore.getState().connect('sk-or-v1-typo')).rejects.toBeTruthy();

    const state = useCredentialStore.getState();
    // The stored credential was never probed, so it is still live and still the
    // one the app is describing. Setting 'invalid' here told the user they had
    // no key while A kept authenticating every request.
    expect(state.status).toBe('connected');
    expect(state.profile?.userId).toBe('user-a');
    expect(state.error).toBeNull();
    expect(await loadCredential()).toBe(KEY_A);
  });

  it('does report invalid when there was nothing to preserve', async () => {
    (globalThis as { fetch: unknown }).fetch = jest.fn(async () => ({
      ok: false,
      status: 401,
      headers: { get: () => null },
      json: async () => ({ error: { message: 'No auth' } }),
    }));

    await expect(useCredentialStore.getState().connect('sk-or-v1-typo')).rejects.toBeTruthy();

    const state = useCredentialStore.getState();
    expect(state.status).toBe('invalid');
    expect(state.profile).toBeNull();
    expect(state.error).not.toBeNull();
  });
});

describe('the cache does not outlive the credential that filled it', () => {
  it('cancels before clearing, so no in-flight response repopulates it', async () => {
    const order: string[] = [];
    setQueryClient({
      cancelQueries: async () => {
        order.push('cancel');
        return 0;
      },
      clear: () => {
        order.push('clear');
      },
    });
    const route = stubKeyRoute();

    const connecting = useCredentialStore.getState().connect(KEY_B);
    await route.settle();
    route.drain().forEach((probe) =>
      probe.succeed({
        data: { label: PROFILE_B.label, is_management_key: true, creator_user_id: 'user-b' },
      })
    );
    await connecting;

    // Cancel-then-clear is the load-bearing order: `clear()` drops entries,
    // but only cancelling stops a request issued under the *old* key from
    // landing afterwards and being served to the new one.
    expect(order).toEqual(['cancel', 'clear']);
  });

  it('bumps the query epoch so a stale entry can never be served again', async () => {
    const route = stubKeyRoute();
    const before = useCredentialStore.getState().epoch;

    const connecting = useCredentialStore.getState().connect(KEY_B);
    await route.settle();
    route.drain().forEach((probe) =>
      probe.succeed({
        data: { label: PROFILE_B.label, is_management_key: true, creator_user_id: 'user-b' },
      })
    );
    await connecting;

    expect(useCredentialStore.getState().epoch).toBeGreaterThan(before);

    await useCredentialStore.getState().disconnect();
    expect(useCredentialStore.getState().epoch).toBeGreaterThan(before + 1);
  });
});

describe('the key probe has a deadline', () => {
  it('reports a spent deadline as a timeout, not a cancellation', async () => {
    // `toApiError` resolves every `AbortError` as `cancelled`, which is
    // unretryable and — because `connect()` keeps a working credential on any
    // rejection — made a slow network look like the paste was simply ignored.
    // The probe is the one request in the app that bypasses the API client, so
    // it has to make the same distinction the client does.
    jest.useFakeTimers();
    (globalThis as { fetch: unknown }).fetch = jest.fn(
      (_url: string, init: RequestInit = {}) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        })
    );

    const connecting = useCredentialStore
      .getState()
      .connect(KEY_A)
      .catch((e: unknown) => e);
    // Past the probe's own deadline, which the test cannot wait out in real
    // time.
    await jest.advanceTimersByTimeAsync(20_000);
    const error = (await connecting) as ApiError;
    jest.useRealTimers();

    expect(error.kind).toBe('timeout');
    expect(error.retryable).toBe(true);
    // A rejected candidate never reaches the keychain, whatever went wrong.
    expect(await loadCredential()).toBeNull();
  });

  it('passes an abort signal to the probe, so a deadline is possible at all', async () => {
    const route = stubKeyRoute();
    const connecting = useCredentialStore.getState().connect(KEY_A);
    await route.settle();
    const init = ((globalThis as { fetch: unknown }).fetch as jest.Mock).mock.calls[0]?.[1] as
      RequestInit | undefined;
    expect(init?.signal).toBeDefined();
    route
      .drain()
      .forEach((probe) =>
        probe.succeed({ data: { label: PROFILE_A.label, is_management_key: false } })
      );
    await connecting;
  });
});
