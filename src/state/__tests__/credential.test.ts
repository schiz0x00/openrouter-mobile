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

import { renderHook } from '@testing-library/react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { onlineManager, QueryClient } from '@tanstack/react-query';

import { useCredentialPending, useCredentialStore, setQueryClient } from '../credential';
import { queryKeys } from '../../hooks/queryKeys';
import { KEYS_URL, MANAGEMENT_KEYS_URL } from '../../lib/api/capabilities';
import { setAppVisibility } from '../../lib/api/client';
import { ApiError, UNAUTHORIZED_REMEDY_BOTH_PAGES } from '../../lib/api/errors';
import { clearAllLocalData } from '../../lib/storage/clearAll';
import { claimCredentialSupersession } from '../../lib/storage/credentialSupersession';
import * as SecureStore from 'expo-secure-store';
import {
  clearCredential,
  loadCredential,
  loadProfile,
  maskSecret,
  saveCredential,
} from '../../lib/storage/vault';

// `jest.setup.ts` automocks `lib/api/openrouter` for screen tests; the
// offline-probe regression below drives the real `fetchKeyInfo` through a
// real QueryClient, so opt back in (hoisted above the imports anyway).
jest.unmock('../../lib/api/openrouter');

const KEY_A = 'sk-or-v1-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const KEY_B = 'sk-or-v1-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

const PROFILE_A = { label: 'sk-or-v1-aaaa…aaaa', tier: 'regular' as const, userId: 'user-a' };
const PROFILE_B = { label: 'sk-or-v1-bbbb…bbbb', tier: 'management' as const, userId: 'user-b' };

function defer<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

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
              body: null,
              text: async () => JSON.stringify(body),
              json: async () => body,
            }),
          rejectWith401: () =>
            resolve({
              ok: false,
              status: 401,
              headers: { get: () => null },
              body: null,
              text: async () => JSON.stringify({ error: { message: 'No auth' } }),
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

/**
 * The `fetch` in place before any test stubs it. Restored after every test
 * (below) and in the deadline tests' own `finally`: those tests install
 * fake timers *and* replace `globalThis.fetch`, and a failure in exactly
 * the hang/throw path they guard against must not leave either behind for
 * every subsequent test in the file to trip over as a cascade of
 * misleading timeouts.
 */
const originalFetch = globalThis.fetch;

beforeEach(async () => {
  useCredentialStore.setState({
    status: 'disconnected',
    profile: null,
    // Explicitly un-hydrated: omitting it let a previous test's `true` leak
    // in and mask exactly the stuck-pending defect the hydrate-race test
    // below pins.
    hydrated: false,
    error: null,
    lastVerifiedAt: null,
    invalidOrigin: null,
    isRevalidating: false,
    epoch: 0,
  });
  await clearCredential();
  setQueryClient(null);
  jest.clearAllMocks();
});

afterEach(() => {
  jest.useRealTimers();
  (globalThis as { fetch: unknown }).fetch = originalFetch;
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

    const slow = useCredentialStore
      .getState()
      .connect(KEY_A)
      .catch((e: unknown) => e);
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
    // Superseded: the loser must reject as cancelled, not resolve as if its
    // (discarded) probe had connected — otherwise any caller other than the
    // Connect screen reads a no-op as success.
    expect(((await slow) as ApiError).kind).toBe('cancelled');

    const state = useCredentialStore.getState();
    expect(state.status).toBe('connected');
    expect(state.profile?.userId).toBe('user-b');
    expect(await loadCredential()).toBe(KEY_B);
  });

  it('rejects cancelled when a disconnect lands during the cache teardown', async () => {
    // The post-probe checkpoints matter as much as the first one: teardown
    // awaits, so a sign-out can land after a successful probe. Resolving
    // there would report a disconnected-away connect as success to callers
    // other than the Connect screen (and, at the save checkpoint, would
    // write the key back after sign-out).
    const route = stubKeyRoute();
    await saveCredential(KEY_A, PROFILE_A);
    useCredentialStore.setState({ status: 'connected', profile: PROFILE_A, epoch: 1 });
    const gate = defer<void>();
    let cancelCalls = 0;
    setQueryClient({
      cancelQueries: async () => {
        cancelCalls += 1;
        if (cancelCalls === 1) await gate.promise;
        return 0;
      },
      clear: () => undefined,
    });

    const connecting = useCredentialStore
      .getState()
      .connect(KEY_B)
      .catch((e: unknown) => e);
    await route.settle();
    route.drain().forEach((probe) =>
      probe.succeed({
        data: { label: PROFILE_B.label, is_management_key: true, creator_user_id: 'user-b' },
      })
    );
    // Let the probe land so connect is parked in dropAccountCache's cancel.
    await route.settle();

    await useCredentialStore.getState().disconnect();
    gate.resolve();

    expect(((await connecting) as ApiError).kind).toBe('cancelled');
    const state = useCredentialStore.getState();
    expect(state.status).toBe('disconnected');
    expect(state.profile).toBeNull();
    expect(await loadCredential()).toBeNull();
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
      body: null,
      text: async () => JSON.stringify({ error: { message: 'No auth' } }),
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
      body: null,
      text: async () => JSON.stringify({ error: { message: 'No auth' } }),
      json: async () => ({ error: { message: 'No auth' } }),
    }));

    await expect(useCredentialStore.getState().connect('sk-or-v1-typo')).rejects.toBeTruthy();

    const state = useCredentialStore.getState();
    expect(state.status).toBe('invalid');
    expect(state.profile).toBeNull();
    expect(state.error).not.toBeNull();
    expect(state.hydrated).toBe(true);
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

describe('epoch: the app checking on its own never swallows a connect', () => {
  it('lets a connect stand when the launch hydration resolves after it', async () => {
    const route = stubKeyRoute();
    // The launch keychain read is held open, so the paste can land first.
    const read = defer<string | null>();
    (SecureStore.getItemAsync as jest.Mock).mockImplementationOnce(() => read.promise);

    const hydrating = useCredentialStore.getState().hydrate();

    const connecting = useCredentialStore.getState().connect(KEY_B);
    await route.settle();
    route.drain().forEach((probe) =>
      probe.succeed({
        data: { label: PROFILE_B.label, is_management_key: true, creator_user_id: 'user-b' },
      })
    );
    await connecting;
    expect(useCredentialStore.getState().profile?.userId).toBe('user-b');
    // The connect itself is a settled verdict — even though the launch
    // hydrate is still in flight (and will return superseded without ever
    // setting the flag), `hydrated` must already be true, or
    // `useCredentialPending` keeps every gated screen on its skeleton for
    // the whole session.
    expect(useCredentialStore.getState().hydrated).toBe(true);

    // The launch read — which saw an empty keychain, because that is what was
    // there when it started — finally answers. Acting on it would move the
    // store back to 'checking' under a profile from the previous session, and
    // its follow-up verification would probe a credential the user has
    // replaced.
    read.resolve(null);
    await route.settle();
    expect(useCredentialStore.getState().status).toBe('connected');
    expect(useCredentialStore.getState().profile?.userId).toBe('user-b');
    expect(useCredentialStore.getState().hydrated).toBe(true);

    // Leave no probe unaccounted for.
    route.drain().forEach((probe) => probe.succeed({ data: { label: PROFILE_B.label } }));
    await hydrating;
  });

  it('does not let a foreground verify supersede a paste still in flight', async () => {
    const route = stubKeyRoute();
    await saveCredential(KEY_A, PROFILE_A);
    useCredentialStore.setState({ status: 'connected', profile: PROFILE_A, epoch: 1 });

    const connecting = useCredentialStore.getState().connect(KEY_B);
    await route.settle();

    // The app comes back to the foreground while the paste is being probed.
    const verifying = useCredentialStore.getState().verify();
    await route.settle();
    // Exactly one request is in flight, and it is the user's. A verify that
    // claimed the newest token here would probe A, win the race, and leave the
    // paste looking like it succeeded while A stayed in the vault.
    expect(route.peek()).toHaveLength(1);
    await verifying;

    route.drain().forEach((probe) =>
      probe.succeed({
        data: { label: PROFILE_B.label, is_management_key: true, creator_user_id: 'user-b' },
      })
    );
    await connecting;

    const state = useCredentialStore.getState();
    expect(state.status).toBe('connected');
    expect(state.profile?.userId).toBe('user-b');
    expect(await loadCredential()).toBe(KEY_B);
  });

  it('does not stamp the store invalid after a connect won the cache teardown', async () => {
    const route = stubKeyRoute();
    await saveCredential(KEY_A, PROFILE_A);
    useCredentialStore.setState({ status: 'connected', profile: PROFILE_A, epoch: 1 });

    // A 401 on A tears the account cache down; hold that teardown open so a
    // connect can land inside it.
    const cacheWork = defer<void>();
    let cacheCalls = 0;
    setQueryClient({
      cancelQueries: async () => {
        cacheCalls += 1;
        if (cacheCalls === 1) await cacheWork.promise;
        return 0;
      },
      clear: () => undefined,
    });

    const verifyingA = useCredentialStore.getState().verify();
    await route.settle();
    const [probeA] = route.drain();
    expect(probeA).toBeDefined();
    probeA?.rejectWith401();
    await route.settle();

    const connectingB = useCredentialStore.getState().connect(KEY_B);
    await route.settle();
    route.drain().forEach((probe) =>
      probe.succeed({
        data: { label: PROFILE_B.label, is_management_key: true, creator_user_id: 'user-b' },
      })
    );
    await connectingB;
    expect(useCredentialStore.getState().profile?.userId).toBe('user-b');

    cacheWork.resolve();
    await verifyingA;

    // Without the ownership check after the teardown, the late 401 writes
    // 'invalid' and a null profile over the connect that just succeeded — with
    // B's key still in the vault.
    const state = useCredentialStore.getState();
    expect(state.status).toBe('connected');
    expect(state.profile?.userId).toBe('user-b');
    expect(await loadCredential()).toBe(KEY_B);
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

    try {
      const connecting = useCredentialStore
        .getState()
        .connect(KEY_A)
        .catch((e: unknown) => e);
      // Past the probe's own deadline, which the test cannot wait out in real
      // time.
      await jest.advanceTimersByTimeAsync(20_000);
      const error = (await connecting) as ApiError;

      expect(error.kind).toBe('timeout');
      expect(error.retryable).toBe(true);
      // A rejected candidate never reaches the keychain, whatever went wrong.
      expect(await loadCredential()).toBeNull();
    } finally {
      jest.useRealTimers();
      (globalThis as { fetch: unknown }).fetch = originalFetch;
    }
  });

  it('rejects on a body that never arrives — the deadline covers the parse, not just headers', async () => {
    // Headers arrive instantly; the body stalls forever (captive portal,
    // half-open connection). Clearing the timer after `fetch` resolved —
    // the old shape — hung connect() here indefinitely.
    jest.useFakeTimers();
    (globalThis as { fetch: unknown }).fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      body: null,
      text: () => new Promise(() => {}),
      json: () => new Promise(() => {}),
    }));

    try {
      const connecting = useCredentialStore
        .getState()
        .connect(KEY_A)
        .catch((e: unknown) => e);
      await jest.advanceTimersByTimeAsync(20_000);
      const error = (await connecting) as ApiError;

      expect(error.kind).toBe('timeout');
      expect(await loadCredential()).toBeNull();
    } finally {
      jest.useRealTimers();
      (globalThis as { fetch: unknown }).fetch = originalFetch;
    }
  });

  it('rejects a declared-oversize body as parse, without consuming it or persisting the key', async () => {
    const text = jest.fn(async () => '{"data":{}}');
    const getReader = jest.fn(() => ({
      read: jest.fn(async () => ({ done: true, value: undefined })),
      cancel: jest.fn(async () => undefined),
    }));
    (globalThis as { fetch: unknown }).fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      headers: {
        get: (name: string) => (name === 'content-length' ? String(16 * 1024 * 1024 + 1) : null),
      },
      body: { getReader },
      text,
      json: async () => ({ data: { label: 'hostile' } }),
    }));

    const error = (await useCredentialStore
      .getState()
      .connect(KEY_A)
      .catch((e: unknown) => e)) as ApiError;

    expect(error.kind).toBe('parse');
    // The pre-check fires before any buffering: neither reader was touched.
    expect(text).not.toHaveBeenCalled();
    expect(getReader).not.toHaveBeenCalled();
    expect(await loadCredential()).toBeNull();
  });

  it('cancels and rejects a streamed body that exceeds the cap, without persisting the key', async () => {
    // Full-size byteLength metadata over 1-byte buffers: the cap is enforced
    // on the running byte count, and the overflow throws before any merge,
    // so the test need not allocate 17 MB.
    const chunk = (bytes: number) => {
      const value = new Uint8Array(1);
      Object.defineProperty(value, 'byteLength', { value: bytes });
      return value;
    };
    const mib = 1024 * 1024;
    const cancel = jest.fn(async () => undefined);
    const read = jest
      .fn()
      .mockResolvedValueOnce({ done: false, value: chunk(9 * mib) })
      .mockResolvedValueOnce({ done: false, value: chunk(9 * mib) });
    (globalThis as { fetch: unknown }).fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      body: { getReader: () => ({ read, cancel }) },
      text: async () => '{"data":{"label":"hostile"}}',
      json: async () => ({ data: { label: 'hostile' } }),
    }));

    const error = (await useCredentialStore
      .getState()
      .connect(KEY_A)
      .catch((e: unknown) => e)) as ApiError;

    expect(error.kind).toBe('parse');
    expect(cancel).toHaveBeenCalledTimes(1);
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

  it('carries a 429 Retry-After from the probe instead of dropping the header', async () => {
    // The probe bypasses lib/api/client, so it must read the header itself:
    // otherwise a rate-limited connect loses the server-named wait (deadline
    // + remedy naming the real wait) the client path would have carried.
    (globalThis as { fetch: unknown }).fetch = jest.fn(async () => ({
      ok: false,
      status: 429,
      headers: {
        get: (name: string) => (name.toLowerCase() === 'retry-after' ? '60' : null),
      },
      body: null,
      text: async () => JSON.stringify({ error: { message: 'Too many requests' } }),
      json: async () => ({ error: { message: 'Too many requests' } }),
    }));

    const before = Date.now();
    const error = (await useCredentialStore
      .getState()
      .connect(KEY_A)
      .catch((e: unknown) => e)) as ApiError;
    const after = Date.now();

    expect(error.kind).toBe('rate_limited');
    expect(error.retryAfterMs).toBe(60_000);
    expect(error.retryAfterUntil).toBeGreaterThanOrEqual(before + 60_000);
    expect(error.retryAfterUntil).toBeLessThanOrEqual(after + 60_000);
    expect(error.remedy).toContain('60 seconds');
    expect(await loadCredential()).toBeNull();
  });
});

describe('verify: the foreground recency guard', () => {
  it('skips the probe on the foreground path when verified seconds ago', async () => {
    const route = stubKeyRoute();
    await saveCredential(KEY_A, PROFILE_A);
    useCredentialStore.setState({
      status: 'connected',
      profile: PROFILE_A,
      lastVerifiedAt: Date.now(),
    });

    await useCredentialStore.getState().verify({ source: 'foreground' });
    await route.settle();

    expect(route.peek()).toHaveLength(0);
    expect(useCredentialStore.getState().isRevalidating).toBe(false);
  });

  it('still probes when forced, and on an explicit bare verify()', async () => {
    const route = stubKeyRoute();
    await saveCredential(KEY_A, PROFILE_A);
    useCredentialStore.setState({
      status: 'connected',
      profile: PROFILE_A,
      lastVerifiedAt: Date.now(),
    });

    const forced = useCredentialStore.getState().verify({ source: 'foreground', force: true });
    await route.settle();
    expect(route.peek()).toHaveLength(1);
    route.drain().forEach((p) =>
      p.succeed({
        data: { label: PROFILE_A.label, is_management_key: false, creator_user_id: 'user-a' },
      })
    );
    await forced;

    // An explicit verify (pull-to-refresh) always probes, guard or not.
    const explicit = useCredentialStore.getState().verify();
    await route.settle();
    expect(route.peek()).toHaveLength(1);
    route.drain().forEach((p) =>
      p.succeed({
        data: { label: PROFILE_A.label, is_management_key: false, creator_user_id: 'user-a' },
      })
    );
    await explicit;
  });

  it('probes on the foreground path once the window has passed', async () => {
    const route = stubKeyRoute();
    await saveCredential(KEY_A, PROFILE_A);
    useCredentialStore.setState({
      status: 'connected',
      profile: PROFILE_A,
      lastVerifiedAt: Date.now() - 31_000,
    });

    const verifying = useCredentialStore.getState().verify({ source: 'foreground' });
    await route.settle();
    expect(route.peek()).toHaveLength(1);
    route.drain().forEach((p) =>
      p.succeed({
        data: { label: PROFILE_A.label, is_management_key: false, creator_user_id: 'user-a' },
      })
    );
    await verifying;
  });
});

describe('verify: profile identity and persistence', () => {
  it('reuses the previous profile object when label/tier/userId are unchanged', async () => {
    const route = stubKeyRoute();
    await saveCredential(KEY_A, PROFILE_A);
    const before = { ...PROFILE_A };
    useCredentialStore.setState({ status: 'connected', profile: before, lastVerifiedAt: 1 });

    const verifying = useCredentialStore.getState().verify();
    await route.settle();
    route.drain().forEach((p) =>
      p.succeed({
        data: { label: PROFILE_A.label, is_management_key: false, creator_user_id: 'user-a' },
      })
    );
    await verifying;

    const state = useCredentialStore.getState();
    // Same reference: subscribers selecting the profile do not re-render for
    // a probe that changed nothing. Only the timestamp moved.
    expect(state.profile).toBe(before);
    expect(state.lastVerifiedAt).toBeGreaterThan(1);
  });

  it('replaces the profile and persists it when the server reports a rename', async () => {
    const route = stubKeyRoute();
    await saveCredential(KEY_A, PROFILE_A);
    useCredentialStore.setState({ status: 'connected', profile: PROFILE_A });

    const verifying = useCredentialStore.getState().verify();
    await route.settle();
    route.drain().forEach((p) =>
      p.succeed({
        data: { label: 'renamed-key', is_management_key: false, creator_user_id: 'user-a' },
      })
    );
    await verifying;

    expect(useCredentialStore.getState().profile?.label).toBe('renamed-key');
    // The refreshed profile reached storage: the next launch starts from it
    // instead of repeating the cold checking path with a stale label.
    expect(await loadProfile()).toMatchObject({ label: 'renamed-key' });
  });
});

describe('vault read unavailable: hydrate/verify stay retryable, never disconnected', () => {
  it('hydrate settles checking with a retryable error, then verify recovers', async () => {
    const route = stubKeyRoute();
    const secure = SecureStore as unknown as { __store: Map<string, string> };
    secure.__store.set('or.credential.v1', KEY_A);
    (SecureStore.getItemAsync as jest.Mock).mockImplementationOnce(() =>
      Promise.reject(new Error('keystore locked native detail'))
    );

    await useCredentialStore.getState().hydrate();
    let state = useCredentialStore.getState();
    expect(state.status).toBe('checking');
    expect(state.hydrated).toBe(true);
    expect(state.error?.kind).toBe('unknown');
    expect(state.error?.retryable).toBe(true);
    expect(state.error?.message).not.toMatch(/native detail/);

    // A second rejecting read inside verify() must not disconnect either.
    (SecureStore.getItemAsync as jest.Mock).mockImplementationOnce(() =>
      Promise.reject(new Error('still busy'))
    );
    await useCredentialStore.getState().verify();
    state = useCredentialStore.getState();
    expect(state.status).not.toBe('disconnected');
    expect(state.status).not.toBe('invalid');

    // A later read succeeds and verify recovers the session.
    const verifying = useCredentialStore.getState().verify();
    await route.settle();
    route.drain().forEach((probe) =>
      probe.succeed({
        data: { label: PROFILE_A.label, is_management_key: false, creator_user_id: 'user-a' },
      })
    );
    await verifying;
    state = useCredentialStore.getState();
    expect(state.status).toBe('connected');
    expect(state.profile?.tier).toBe('regular');
    expect(state.hydrated).toBe(true);
  });

  it('verify settles hydrated when the vault holds no secret', async () => {
    // `beforeEach` cleared the vault and left `hydrated: false`; status is
    // forced connected so verify actually runs its read.
    useCredentialStore.setState({ status: 'connected', profile: PROFILE_A });

    await useCredentialStore.getState().verify();

    const state = useCredentialStore.getState();
    expect(state.status).toBe('disconnected');
    expect(state.profile).toBeNull();
    expect(state.hydrated).toBe(true);
  });

  it('verify settles hydrated on an auth-failure rejection', async () => {
    const route = stubKeyRoute();
    await saveCredential(KEY_A, PROFILE_A);
    useCredentialStore.setState({ status: 'connected', profile: PROFILE_A });

    const verifying = useCredentialStore.getState().verify();
    await route.settle();
    route.drain().forEach((probe) => probe.rejectWith401());
    await verifying;

    const state = useCredentialStore.getState();
    expect(state.status).toBe('invalid');
    expect(state.profile).toBeNull();
    expect(state.hydrated).toBe(true);
  });
});

describe('verify: a settled checking error is pending (its screens gate on pending && error), and keeps its message', () => {
  it('maps a vault-read failure to a retryable Secure store error, not generic unknown copy', async () => {
    useCredentialStore.setState({ status: 'checking', profile: null, hydrated: true });
    (SecureStore.getItemAsync as jest.Mock).mockImplementationOnce(() =>
      Promise.reject(new Error('keystore locked native detail'))
    );

    await useCredentialStore.getState().verify();

    const state = useCredentialStore.getState();
    expect(state.status).toBe('checking');
    expect(state.error?.message).toBe('Secure store unavailable. Try again.');
    expect(state.error?.retryable).toBe(true);
  });

  it('useCredentialPending is true for settled checking+error as well as bare checking', async () => {
    useCredentialStore.setState({ status: 'checking', profile: null, hydrated: true, error: null });
    const bare = await renderHook(() => useCredentialPending());
    expect(bare.result.current).toBe(true);
    bare.unmount();

    // The settled shape must stay pending: BYOK/Guardrails gate their
    // retryable ErrorState on `pending && error`, which excluding the error
    // case made unreachable — after a failed first probe they fell through
    // to a tier gate / "Connect a key" with no retry. Pending-with-error is
    // their ErrorState; pending-without-error is the skeleton.
    useCredentialStore.setState({
      status: 'checking',
      profile: null,
      hydrated: true,
      error: { message: 'offline', retryable: true } as unknown as ApiError,
    });
    const settled = await renderHook(() => useCredentialPending());
    expect(settled.result.current).toBe(true);
    settled.unmount();
  });

  it('vault-unavailable hydrate with a stored profile settles connected+error, not stranded checking', async () => {
    // Profile in storage, secret only in the keychain: with empty in-memory
    // mirrors the cold secret read really reaches SecureStore (a
    // saveCredential here would short-circuit it from memory and leave the
    // one-shot rejection queued to poison later tests).
    const secure = SecureStore as unknown as { __store: Map<string, string> };
    secure.__store.set('or.credential.v1', KEY_A);
    await AsyncStorage.setItem(
      'or.credentialProfile.v1',
      JSON.stringify({ ...PROFILE_A, verifiedAt: 4242 })
    );
    (SecureStore.getItemAsync as jest.Mock).mockImplementationOnce(() =>
      Promise.reject(new Error('keystore busy'))
    );

    await useCredentialStore.getState().hydrate();

    const state = useCredentialStore.getState();
    expect(state.status).toBe('connected');
    expect(state.profile?.userId).toBe('user-a');
    expect(state.error?.message).toBe('Secure store unavailable. Try again.');
    expect(state.lastVerifiedAt).toBe(4242);
  });
});

describe('verify: invalid is not degraded to disconnected on the next foreground', () => {
  it('restores invalid + the rejection error when no secret remains', async () => {
    const route = stubKeyRoute();
    await saveCredential(KEY_A, PROFILE_A);
    useCredentialStore.setState({ status: 'connected', profile: PROFILE_A });

    const first = useCredentialStore.getState().verify();
    await route.settle();
    route.drain().forEach((probe) => probe.rejectWith401());
    await first;
    expect(useCredentialStore.getState().status).toBe('invalid');
    const rejection = useCredentialStore.getState().error;
    expect(rejection).not.toBeNull();

    await useCredentialStore.getState().verify({ source: 'foreground' });

    const state = useCredentialStore.getState();
    expect(state.status).toBe('invalid');
    expect(state.error).toBe(rejection);
  });
});

describe('verify: the probe joins the key-info cache fetch when the tier is known', () => {
  it('routes through fetchQuery under the hook key with staleTime 0 (client 5xx retries accepted)', async () => {
    // fetchKeyInfo (via the client) retries transient 5xx where the bare
    // probeKey attempted once; joining the cache fetch is worth that.
    const route = stubKeyRoute();
    await saveCredential(KEY_A, PROFILE_A);
    useCredentialStore.setState({ status: 'connected', profile: PROFILE_A, epoch: 2 });
    const fetchQuery = jest.fn(
      async (_options: {
        queryKey: readonly unknown[];
        queryFn: (context: { signal?: AbortSignal }) => Promise<unknown>;
        staleTime?: number;
      }) => ({
        label: PROFILE_A.label,
        is_management_key: false,
        creator_user_id: 'user-a',
      })
    );
    setQueryClient({
      cancelQueries: async () => 0,
      clear: () => undefined,
      setQueryData: (_key: readonly unknown[], data: unknown) => data,
      fetchQuery,
    } as never);

    const outcome = await useCredentialStore.getState().verify();

    expect(outcome).toBe('verified');
    expect(fetchQuery).toHaveBeenCalledTimes(1);
    expect(fetchQuery.mock.calls[0]?.[0]).toMatchObject({
      queryKey: queryKeys.keyInfo('regular', 2),
      staleTime: 0,
      // Offline the queryFn still runs (and fails through the client's
      // bounded attempts) instead of pausing until reconnect.
      networkMode: 'always',
    });
    // No bare probe was issued: the cache fetch is the deduplication point.
    expect(route.peek()).toHaveLength(0);
    expect(useCredentialStore.getState().status).toBe('connected');
  });
});

describe('verify: profile persistence is not on the critical path', () => {
  it('skips the storage write entirely when unchanged and stored verifiedAt is fresh', async () => {
    const route = stubKeyRoute();
    const fresh = { ...PROFILE_A, verifiedAt: Date.now() };
    await saveCredential(KEY_A, fresh);
    useCredentialStore.setState({ status: 'connected', profile: fresh });
    (AsyncStorage.setItem as jest.Mock).mockClear();

    const verifying = useCredentialStore.getState().verify();
    await route.settle();
    route.drain().forEach((p) =>
      p.succeed({
        data: { label: PROFILE_A.label, is_management_key: false, creator_user_id: 'user-a' },
      })
    );
    await verifying;
    await route.settle();

    expect(AsyncStorage.setItem).not.toHaveBeenCalled();
  });

  it('re-persists (without blocking the store write) once stored verifiedAt is stale', async () => {
    const route = stubKeyRoute();
    const stale = { ...PROFILE_A, verifiedAt: Date.now() - 2 * 60 * 60 * 1000 };
    await saveCredential(KEY_A, stale);
    useCredentialStore.setState({ status: 'connected', profile: stale });
    const before = Date.now();

    const verifying = useCredentialStore.getState().verify();
    await route.settle();
    route.drain().forEach((p) =>
      p.succeed({
        data: { label: PROFILE_A.label, is_management_key: false, creator_user_id: 'user-a' },
      })
    );
    await verifying;

    expect(useCredentialStore.getState().lastVerifiedAt).toBeGreaterThanOrEqual(before);
    // loadProfile awaits applied vault mutations, so the fire-and-forget
    // persist has landed by the time it answers.
    const stored = await loadProfile();
    expect(stored?.verifiedAt).toBeGreaterThanOrEqual(before);
  });
});

describe('dropAccountCache: public queries survive a credential swap', () => {
  it('cancels/removes only account queries and clears the mutation cache explicitly', async () => {
    await saveCredential(KEY_A, PROFILE_A);
    useCredentialStore.setState({ status: 'connected', profile: PROFILE_A });
    const seen: {
      cancel?: (q: { queryKey: readonly unknown[] }) => boolean;
      remove?: (q: { queryKey: readonly unknown[] }) => boolean;
    } = {};
    const mutationClear = jest.fn();
    setQueryClient({
      cancelQueries: async (filters?: {
        predicate?: (q: { queryKey: readonly unknown[] }) => boolean;
      }) => {
        seen.cancel = filters?.predicate;
        return 0;
      },
      clear: jest.fn(),
      removeQueries: (filters?: {
        predicate?: (q: { queryKey: readonly unknown[] }) => boolean;
      }) => {
        seen.remove = filters?.predicate;
      },
      getMutationCache: () => ({ getAll: () => [], clear: mutationClear }),
    } as never);

    await useCredentialStore.getState().disconnect();

    expect(mutationClear).toHaveBeenCalledTimes(1);
    const predicate = seen.remove ?? seen.cancel;
    expect(predicate).toBeDefined();
    // Preserved (public, epoch-free):
    expect(predicate?.({ queryKey: ['models', 'public'] })).toBe(false);
    expect(predicate?.({ queryKey: ['model', 'openai/gpt-5'] })).toBe(false);
    expect(predicate?.({ queryKey: ['model', 'x', 'endpoints'] })).toBe(false);
    expect(predicate?.({ queryKey: ['providers', 'icons'] })).toBe(false);
    // Removed (account-scoped):
    expect(predicate?.({ queryKey: ['models', 'user', 'regular', 3] })).toBe(true);
    expect(predicate?.({ queryKey: ['credits', 'management', 3] })).toBe(true);
    expect(predicate?.({ queryKey: ['keys', 'list', 'regular', 3] })).toBe(true);
  });
});

describe('disconnect: a failed keychain delete is not a clean disconnect', () => {
  it('retries once, keeps the session described, sets a retryable error and returns false', async () => {
    await saveCredential(KEY_A, PROFILE_A);
    useCredentialStore.setState({ status: 'connected', profile: PROFILE_A });
    (SecureStore.deleteItemAsync as jest.Mock).mockRejectedValue(new Error('keystore locked'));

    const cleared = await useCredentialStore.getState().disconnect();

    expect(cleared).toBe(false);
    // Two attempts: the initial delete plus the one retry.
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledTimes(2);
    const state = useCredentialStore.getState();
    expect(state.status).toBe('connected');
    expect(state.profile?.userId).toBe('user-a');
    expect(state.error?.message).toMatch(/could not be removed from this device/);
    expect(state.error?.remedy).toMatch(/Delete all local data/);
    expect(state.error?.retryable).toBe(true);
  });

  it('aborts when a connect claimed after disconnect started (cache-teardown window)', async () => {
    // Restore the setup delete behaviour (the previous test rejected it
    // persistently, and clearAllMocks does not drop implementations).
    const secure = SecureStore as unknown as { __store: Map<string, string> };
    (SecureStore.deleteItemAsync as jest.Mock).mockImplementation(async (k: string) => {
      secure.__store.delete(k);
    });
    const route = stubKeyRoute();
    await saveCredential(KEY_A, PROFILE_A);
    useCredentialStore.setState({ status: 'connected', profile: PROFILE_A, epoch: 1 });
    const gate = defer<void>();
    let cancelCalls = 0;
    setQueryClient({
      cancelQueries: async () => {
        cancelCalls += 1;
        if (cancelCalls === 1) await gate.promise;
        return 0;
      },
      clear: () => undefined,
    });

    const disconnecting = useCredentialStore.getState().disconnect();
    await route.settle();

    const connectingB = useCredentialStore.getState().connect(KEY_B);
    await route.settle();
    route.drain().forEach((probe) =>
      probe.succeed({
        data: { label: PROFILE_B.label, is_management_key: true, creator_user_id: 'user-b' },
      })
    );
    await connectingB;
    expect(useCredentialStore.getState().profile?.userId).toBe('user-b');

    gate.resolve();
    await expect(disconnecting).resolves.toBe(false);

    const state = useCredentialStore.getState();
    expect(state.status).toBe('connected');
    expect(state.profile?.userId).toBe('user-b');
    expect(await loadCredential()).toBe(KEY_B);
  });
});

describe('the probe sends the same attribution headers as every other request', () => {
  it('includes attribution always, and visibility only when the app is hidden', async () => {
    const seen: Record<string, string>[] = [];
    (globalThis as { fetch: unknown }).fetch = jest.fn(
      async (_url: string, init: RequestInit = {}) => {
        seen.push((init.headers ?? {}) as Record<string, string>);
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          body: null,
          text: async () => JSON.stringify({ data: { label: 'x', is_management_key: false } }),
          json: async () => ({ data: { label: 'x', is_management_key: false } }),
        };
      }
    );

    try {
      await useCredentialStore.getState().connect(KEY_A);
      expect(seen[0]?.['HTTP-Referer']).toBeDefined();
      expect(seen[0]?.['X-OpenRouter-Title']).toBe('OpenRouter Mobile');
      expect(seen[0]?.['X-OpenRouter-App-Visibility']).toBeUndefined();

      setAppVisibility(true);
      await useCredentialStore.getState().connect(KEY_B);
      expect(seen[1]?.['X-OpenRouter-App-Visibility']).toBe('hidden');
    } finally {
      setAppVisibility(false);
    }
  });
});

describe('verify: a checking-state retry carries the busy flag', () => {
  it('sets isRevalidating while a settled checking+error retry probe runs', async () => {
    const route = stubKeyRoute();
    await saveCredential(KEY_A, PROFILE_A);
    useCredentialStore.setState({
      status: 'checking',
      profile: null,
      hydrated: true,
      error: new ApiError({ kind: 'offline', message: 'offline', retryable: true }),
    });

    const verifying = useCredentialStore.getState().verify();
    await route.settle();

    // The ErrorState screens render `busy={isRevalidating}` in exactly this
    // shape. Without the flag the retry button stayed idle/enabled for the
    // whole probe, and each repeat tap superseded the probe being waited on.
    expect(useCredentialStore.getState().status).toBe('checking');
    expect(useCredentialStore.getState().isRevalidating).toBe(true);
    // The retained error survives for the whole probe (never collapses to a
    // bare skeleton mid-retry).
    expect(useCredentialStore.getState().error?.message).toBe('offline');

    route.drain().forEach((probe) =>
      probe.succeed({
        data: { label: PROFILE_A.label, is_management_key: false, creator_user_id: 'user-a' },
      })
    );
    await verifying;
    expect(useCredentialStore.getState().status).toBe('connected');
    expect(useCredentialStore.getState().isRevalidating).toBe(false);
  });

  it('sets isRevalidating while an invalid-state retry probe runs', async () => {
    const route = stubKeyRoute();
    await saveCredential(KEY_A, PROFILE_A);
    useCredentialStore.setState({
      status: 'invalid',
      profile: null,
      hydrated: true,
      error: new ApiError({ kind: 'unauthorized', message: 'rejected' }),
    });

    const verifying = useCredentialStore.getState().verify();
    await route.settle();
    expect(useCredentialStore.getState().isRevalidating).toBe(true);

    route.drain().forEach((probe) =>
      probe.succeed({
        data: { label: PROFILE_A.label, is_management_key: false, creator_user_id: 'user-a' },
      })
    );
    await verifying;
    expect(useCredentialStore.getState().isRevalidating).toBe(false);
  });

  it('a superseded verify does not clear the busy flag owned by its replacement', async () => {
    const route = stubKeyRoute();
    await saveCredential(KEY_A, PROFILE_A);
    useCredentialStore.setState({
      status: 'checking',
      profile: null,
      hydrated: true,
      error: new ApiError({ kind: 'offline', message: 'offline', retryable: true }),
    });

    const first = useCredentialStore.getState().verify();
    await route.settle();
    const second = useCredentialStore.getState().verify();
    await route.settle();
    expect(route.peek()).toHaveLength(2);

    // The first probe lands late and is superseded: returning 'skipped' must
    // not switch off the second probe's spinner.
    route.peek()[0]?.succeed({
      data: { label: PROFILE_A.label, is_management_key: false, creator_user_id: 'user-a' },
    });
    expect(await first).toBe('skipped');
    expect(useCredentialStore.getState().isRevalidating).toBe(true);

    route.peek()[1]?.succeed({
      data: { label: PROFILE_A.label, is_management_key: false, creator_user_id: 'user-a' },
    });
    expect(await second).toBe('verified');
    expect(useCredentialStore.getState().isRevalidating).toBe(false);
  });
});

describe('connect: replacing a live key never blanks the session', () => {
  it('keeps status/profile during the probe and carries busy via isRevalidating', async () => {
    const route = stubKeyRoute();
    await saveCredential(KEY_A, PROFILE_A);
    useCredentialStore.setState({ status: 'connected', profile: PROFILE_A, hydrated: true });

    const connecting = useCredentialStore.getState().connect(KEY_B);
    await route.settle();

    // Mid-probe (up to the 20s deadline): tabs behind Connect still see the
    // working credential, not a checking skeleton / disconnected state.
    const mid = useCredentialStore.getState();
    expect(mid.status).toBe('connected');
    expect(mid.profile?.userId).toBe('user-a');
    expect(mid.isRevalidating).toBe(true);

    route.drain().forEach((probe) =>
      probe.succeed({
        data: { label: PROFILE_B.label, is_management_key: true, creator_user_id: 'user-b' },
      })
    );
    await connecting;

    const state = useCredentialStore.getState();
    expect(state.status).toBe('connected');
    expect(state.profile?.userId).toBe('user-b');
    expect(state.isRevalidating).toBe(false);
  });

  it('restores the live session and clears busy on a transport failure', async () => {
    await saveCredential(KEY_A, PROFILE_A);
    useCredentialStore.setState({ status: 'connected', profile: PROFILE_A, hydrated: true });
    (globalThis as { fetch: unknown }).fetch = jest.fn(async () => {
      throw new TypeError('Network request failed');
    });

    await expect(useCredentialStore.getState().connect(KEY_B)).rejects.toBeTruthy();

    const state = useCredentialStore.getState();
    expect(state.status).toBe('connected');
    expect(state.profile?.userId).toBe('user-a');
    expect(state.isRevalidating).toBe(false);
    expect(await loadCredential()).toBe(KEY_A);
  });

  it('a first connect (nothing to preserve) still reports checking', async () => {
    const route = stubKeyRoute();

    const connecting = useCredentialStore.getState().connect(KEY_A);
    await route.settle();

    expect(useCredentialStore.getState().status).toBe('checking');
    expect(useCredentialStore.getState().isRevalidating).toBe(false);

    route.drain().forEach((probe) =>
      probe.succeed({
        data: { label: PROFILE_A.label, is_management_key: false, creator_user_id: 'user-a' },
      })
    );
    await connecting;
    expect(useCredentialStore.getState().status).toBe('connected');
  });
});

describe('connect failure racing launch hydration settles hydrated', () => {
  /** Fetch stub: KEY_B's probe fails at transport level; anything else is held. */
  function stubTransportFailForB() {
    const pending: Probe[] = [];
    (globalThis as { fetch: unknown }).fetch = jest.fn(
      (_url: string, init: RequestInit = {}) =>
        new Promise((resolve, reject) => {
          const headers = (init.headers ?? {}) as Record<string, string>;
          if (headers.Authorization === `Bearer ${KEY_B}`) {
            reject(new TypeError('Network request failed'));
            return;
          }
          pending.push({
            auth: headers.Authorization ?? null,
            succeed: (body) =>
              resolve({
                ok: true,
                status: 200,
                headers: { get: () => null },
                body: null,
                text: async () => JSON.stringify(body),
                json: async () => body,
              }),
            rejectWith401: () =>
              resolve({
                ok: false,
                status: 401,
                headers: { get: () => null },
                body: null,
                text: async () => JSON.stringify({ error: { message: 'No auth' } }),
                json: async () => ({ error: { message: 'No auth' } }),
              }),
          });
        })
    );
    return {
      async settle() {
        for (let i = 0; i < 5; i += 1) await new Promise((r) => setTimeout(r, 0));
      },
      peek(): Probe[] {
        return [...pending];
      },
      drain(): Probe[] {
        return pending.splice(0);
      },
    };
  }

  it('hydrated is true after the failure, and stays settled once the hung read lands', async () => {
    stubTransportFailForB();
    const read = defer<string | null>();
    (SecureStore.getItemAsync as jest.Mock).mockImplementationOnce(() => read.promise);

    const hydrating = useCredentialStore.getState().hydrate();
    const connecting = useCredentialStore
      .getState()
      .connect(KEY_B)
      .catch((e: unknown) => e);
    const error = (await connecting) as ApiError;

    expect(error.kind).not.toBe('cancelled');
    // The success branch already settled this; the failure branches must too
    // — otherwise `useCredentialPending` pinned every gated screen to its
    // skeleton for the whole session and `verify()` (disconnected →
    // 'skipped') could never recover it.
    expect(useCredentialStore.getState().hydrated).toBe(true);

    read.resolve(null);
    await hydrating;
    await new Promise((r) => setTimeout(r, 0));

    const state = useCredentialStore.getState();
    expect(state.hydrated).toBe(true);
    expect(state.status).toBe('disconnected');
    expect(state.profile).toBeNull();
    expect(state.isRevalidating).toBe(false);
  });

  it('re-settles from vault truth when a stored secret was mid-read', async () => {
    const route = stubTransportFailForB();
    // Stored secret + profile the launch hydrate has not finished reading:
    // pre-connect the store only holds the `disconnected` placeholder, so a
    // bare status restore would describe a session the vault contradicts.
    const secure = SecureStore as unknown as { __store: Map<string, string> };
    secure.__store.set('or.credential.v1', KEY_A);
    await AsyncStorage.setItem(
      'or.credentialProfile.v1',
      JSON.stringify({ ...PROFILE_A, verifiedAt: 4242 })
    );
    const read = defer<string | null>();
    (SecureStore.getItemAsync as jest.Mock).mockImplementationOnce(() => read.promise);

    const hydrating = useCredentialStore.getState().hydrate();
    const connecting = useCredentialStore
      .getState()
      .connect(KEY_B)
      .catch((e: unknown) => e);
    const error = (await connecting) as ApiError;
    expect(error.kind).not.toBe('cancelled');

    // The hung launch read finally answers with the stored key. It is
    // superseded and must not win — but the failure path's re-hydrate reads
    // the same vault truth on its own and probes it.
    read.resolve(KEY_A);
    await route.settle();

    expect(route.peek()).toHaveLength(1);
    route.drain().forEach((probe) =>
      probe.succeed({
        data: { label: PROFILE_A.label, is_management_key: false, creator_user_id: 'user-a' },
      })
    );
    await hydrating;
    await route.settle();

    const state = useCredentialStore.getState();
    expect(state.status).toBe('connected');
    expect(state.profile?.userId).toBe('user-a');
    expect(state.hydrated).toBe(true);
    expect(state.isRevalidating).toBe(false);
  });
});

describe('disconnect: a failed keychain delete clears a superseded verify busy flag', () => {
  it('leaves isRevalidating false instead of sticking every spinner on', async () => {
    await saveCredential(KEY_A, PROFILE_A);
    // A foreground verify was in flight (flag set) when the disconnect claimed
    // the token; its ownership-guarded `finally` will never clear the flag.
    useCredentialStore.setState({
      status: 'connected',
      profile: PROFILE_A,
      isRevalidating: true,
    });
    (SecureStore.deleteItemAsync as jest.Mock).mockRejectedValue(new Error('keystore locked'));

    const cleared = await useCredentialStore.getState().disconnect();

    expect(cleared).toBe(false);
    const state = useCredentialStore.getState();
    expect(state.status).toBe('connected');
    expect(state.isRevalidating).toBe(false);
  });
});

describe('verify: a paused key-info cache fetch falls back to the bare probe', () => {
  it('does not join (or even call) an already-paused fetch', async () => {
    const route = stubKeyRoute();
    await saveCredential(KEY_A, PROFILE_A);
    useCredentialStore.setState({
      status: 'connected',
      profile: PROFILE_A,
      epoch: 2,
      hydrated: true,
    });
    const fetchQuery = jest.fn(() => new Promise(() => undefined));
    setQueryClient({
      cancelQueries: async () => 0,
      clear: () => undefined,
      setQueryData: (_key: readonly unknown[], data: unknown) => data,
      fetchQuery,
      getQueryCache: () => ({
        getAll: () => [
          { queryKey: queryKeys.keyInfo('regular', 2), state: { fetchStatus: 'paused' } },
        ],
        subscribe: () => () => undefined,
      }),
    } as never);

    const verifying = useCredentialStore.getState().verify();
    await route.settle();

    // Offline-paused: joining would hang verify (and `isRevalidating`) until
    // reconnect. The bare probe fails fast instead — observable as the one
    // direct fetch, with `fetchQuery` never called.
    expect(fetchQuery).not.toHaveBeenCalled();
    expect(route.peek()).toHaveLength(1);

    route.drain().forEach((probe) =>
      probe.succeed({
        data: { label: PROFILE_A.label, is_management_key: false, creator_user_id: 'user-a' },
      })
    );
    await expect(verifying).resolves.toBe('verified');
    expect(useCredentialStore.getState().isRevalidating).toBe(false);
  });

  it('abandons the cache fetch when the query pauses mid-flight, without unhandled rejection', async () => {
    const route = stubKeyRoute();
    await saveCredential(KEY_A, PROFILE_A);
    useCredentialStore.setState({
      status: 'connected',
      profile: PROFILE_A,
      epoch: 2,
      hydrated: true,
    });
    const entry = {
      queryKey: queryKeys.keyInfo('regular', 2),
      state: { fetchStatus: 'fetching' },
    };
    // Holder objects, not bare `let`s: TS narrows a `let` last assigned
    // `null` in this scope to `never` at the call sites below, because the
    // assignments happen inside the subscribe/fetch closures.
    const listenerHolder: { cb: (() => void) | null } = { cb: null };
    const rejectHolder: { reject: ((err: unknown) => void) | null } = { reject: null };
    const fetchQuery = jest.fn(
      () =>
        new Promise((_resolve, reject) => {
          rejectHolder.reject = reject;
        })
    );
    setQueryClient({
      cancelQueries: async () => 0,
      clear: () => undefined,
      setQueryData: (_key: readonly unknown[], data: unknown) => data,
      fetchQuery,
      getQueryCache: () => ({
        getAll: () => [entry],
        subscribe: (cb: () => void) => {
          listenerHolder.cb = cb;
          return () => {
            listenerHolder.cb = null;
          };
        },
      }),
    } as never);

    const verifying = useCredentialStore.getState().verify();
    await route.settle();
    expect(fetchQuery).toHaveBeenCalledTimes(1);
    expect(route.peek()).toHaveLength(0);

    // The device goes offline mid-probe: the cache entry pauses.
    entry.state.fetchStatus = 'paused';
    listenerHolder.cb?.();
    await route.settle();

    // The race abandoned `fetchQuery` and the bare probe took over.
    expect(route.peek()).toHaveLength(1);
    route.drain().forEach((probe) =>
      probe.succeed({
        data: { label: PROFILE_A.label, is_management_key: false, creator_user_id: 'user-a' },
      })
    );
    await expect(verifying).resolves.toBe('verified');
    expect(useCredentialStore.getState().isRevalidating).toBe(false);
    expect(listenerHolder.cb).toBeNull();

    // The abandoned fetch settles late (on "reconnect"); its rejection was
    // given a catch up front, so nothing surfaces as unhandled.
    rejectHolder.reject?.(new Error('late offline failure'));
    await route.settle();
  });
});

describe("invalidOrigin: only verify-driven rejections are the root announcer's", () => {
  it('stamps verify on a connected → invalid foreground rejection', async () => {
    const route = stubKeyRoute();
    await saveCredential(KEY_A, PROFILE_A);
    useCredentialStore.setState({ status: 'connected', profile: PROFILE_A });

    const verifying = useCredentialStore.getState().verify();
    await route.settle();
    route.drain().forEach((probe) => probe.rejectWith401());
    await verifying;

    expect(useCredentialStore.getState().status).toBe('invalid');
    expect(useCredentialStore.getState().invalidOrigin).toBe('verify');
  });

  it('stamps verify on the cold-launch checking → invalid first probe', async () => {
    const route = stubKeyRoute();
    await saveCredential(KEY_A, PROFILE_A);
    // Secret stored, no profile yet: the session sits on the checking
    // skeleton the user is looking at when the 401 lands.
    useCredentialStore.setState({ status: 'checking', profile: null, hydrated: true });

    const verifying = useCredentialStore.getState().verify();
    await route.settle();
    route.drain().forEach((probe) => probe.rejectWith401());
    await verifying;

    expect(useCredentialStore.getState().status).toBe('invalid');
    expect(useCredentialStore.getState().invalidOrigin).toBe('verify');
  });

  it('stamps connect on a connect-driven rejection, and clears it on the next success', async () => {
    (globalThis as { fetch: unknown }).fetch = jest.fn(async () => ({
      ok: false,
      status: 401,
      headers: { get: () => null },
      body: null,
      text: async () => JSON.stringify({ error: { message: 'No auth' } }),
      json: async () => ({ error: { message: 'No auth' } }),
    }));

    await expect(useCredentialStore.getState().connect(KEY_A)).rejects.toBeTruthy();
    expect(useCredentialStore.getState().status).toBe('invalid');
    expect(useCredentialStore.getState().invalidOrigin).toBe('connect');

    const route = stubKeyRoute();
    const connecting = useCredentialStore.getState().connect(KEY_B);
    await route.settle();
    route.drain().forEach((probe) =>
      probe.succeed({
        data: { label: PROFILE_B.label, is_management_key: true, creator_user_id: 'user-b' },
      })
    );
    await connecting;
    expect(useCredentialStore.getState().invalidOrigin).toBeNull();
  });

  it('clears the origin when a verify from invalid succeeds', async () => {
    const route = stubKeyRoute();
    await saveCredential(KEY_A, PROFILE_A);
    useCredentialStore.setState({
      status: 'invalid',
      profile: null,
      hydrated: true,
      invalidOrigin: 'verify',
      error: new ApiError({ kind: 'unauthorized', message: 'rejected' }),
    });

    const verifying = useCredentialStore.getState().verify();
    await route.settle();
    route.drain().forEach((probe) =>
      probe.succeed({
        data: { label: PROFILE_A.label, is_management_key: false, creator_user_id: 'user-a' },
      })
    );
    await verifying;

    expect(useCredentialStore.getState().status).toBe('connected');
    expect(useCredentialStore.getState().invalidOrigin).toBeNull();
  });
});

describe('retryClipboardClear: the disconnected clipboard error has a working retry', () => {
  const clipboardError = () =>
    new ApiError({
      kind: 'unknown',
      message: 'The copied key could not be cleared from the clipboard.',
      remedy: 'Copy something else to replace the stored key on the clipboard.',
      retryable: true,
    });

  it('clears the clipboard error when the clear now succeeds', async () => {
    useCredentialStore.setState({
      status: 'disconnected',
      profile: null,
      hydrated: true,
      error: clipboardError(),
    });

    // No copied secret is registered in this suite, so the clear succeeds —
    // the state `verify()` (disconnected → 'skipped') could never resolve.
    await expect(useCredentialStore.getState().retryClipboardClear()).resolves.toBe(true);
    expect(useCredentialStore.getState().error).toBeNull();
    expect(useCredentialStore.getState().status).toBe('disconnected');
  });

  it('never rewrites a newer credential state', async () => {
    useCredentialStore.setState({
      status: 'connected',
      profile: PROFILE_A,
      hydrated: true,
      error: clipboardError(),
    });

    await useCredentialStore.getState().retryClipboardClear();

    const state = useCredentialStore.getState();
    expect(state.status).toBe('connected');
    expect(state.profile?.userId).toBe('user-a');
    expect(state.error?.message).toMatch(/could not be cleared from the clipboard/);
  });
});

describe('verify: a tier-known probe runs offline instead of pausing forever', () => {
  it('settles with isRevalidating cleared when onlineManager is offline', async () => {
    await saveCredential(KEY_A, PROFILE_A);
    useCredentialStore.setState({
      status: 'connected',
      profile: PROFILE_A,
      epoch: 2,
      hydrated: true,
    });
    // A real client, so TanStack's own offline pausing is in play: without
    // `networkMode: 'always'` on the probe's `fetchQuery`, the queryFn would
    // not run at all while `onlineManager` reports offline and the fetch
    // promise would settle only on reconnect. `gcTime: 0` keeps this
    // client's timers from outliving the test.
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, gcTime: 0 },
        mutations: { gcTime: 0 },
      },
    });
    const fetchQuerySpy = jest.spyOn(client, 'fetchQuery');
    setQueryClient(client);
    // A fast-failing answer (401, no client retry): the point under test is
    // that the queryFn *ran* offline, not the retry economics.
    const fetchMock = jest.fn(async () => ({
      ok: false,
      status: 401,
      headers: { get: () => null },
      body: null,
      text: async () => JSON.stringify({ error: { message: 'No auth' } }),
      json: async () => ({ error: { message: 'No auth' } }),
    }));
    (globalThis as { fetch: unknown }).fetch = fetchMock;
    onlineManager.setOnline(false);

    try {
      const outcome = await useCredentialStore.getState().verify();

      expect(fetchQuerySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          queryKey: queryKeys.keyInfo('regular', 2),
          networkMode: 'always',
        })
      );
      expect(fetchMock).toHaveBeenCalled();
      expect(outcome).toBe('failed');
      expect(useCredentialStore.getState().status).toBe('invalid');
      expect(useCredentialStore.getState().isRevalidating).toBe(false);
    } finally {
      onlineManager.setOnline(true);
      fetchQuerySpy.mockRestore();
      client.clear();
      client.unmount();
      setQueryClient(null);
    }
  });
});

describe('unauthorized remedies carry the rejected key class', () => {
  it('verify stamps the management-keys remedy on a rejected stored Management key', async () => {
    const route = stubKeyRoute();
    await saveCredential(KEY_B, PROFILE_B);
    useCredentialStore.setState({ status: 'connected', profile: PROFILE_B, epoch: 1 });

    const verifying = useCredentialStore.getState().verify();
    await route.settle();
    route.drain().forEach((probe) => probe.rejectWith401());
    await verifying;

    const state = useCredentialStore.getState();
    expect(state.status).toBe('invalid');
    // Not the inference-keys page: a Management key belongs under Management
    // Keys, and the tappable link must say so too.
    expect(state.error?.remedy).toBe(
      'Check the key, or create a new one at openrouter.ai/settings/management-keys.'
    );
    expect(state.error?.remedyUrl).toBe(MANAGEMENT_KEYS_URL);
  });

  it('verify stamps the keys remedy on a rejected stored regular key', async () => {
    const route = stubKeyRoute();
    await saveCredential(KEY_A, PROFILE_A);
    useCredentialStore.setState({ status: 'connected', profile: PROFILE_A, epoch: 1 });

    const verifying = useCredentialStore.getState().verify();
    await route.settle();
    route.drain().forEach((probe) => probe.rejectWith401());
    await verifying;

    const state = useCredentialStore.getState();
    expect(state.status).toBe('invalid');
    expect(state.error?.remedy).toBe(
      'Check the key, or create a new one at openrouter.ai/settings/keys.'
    );
    expect(state.error?.remedyUrl).toBe(KEYS_URL);
  });

  it('connect stamps the neutral both-pages remedy, with no link, on a rejected candidate', async () => {
    (globalThis as { fetch: unknown }).fetch = jest.fn(async () => ({
      ok: false,
      status: 401,
      headers: { get: () => null },
      body: null,
      text: async () => JSON.stringify({ error: { message: 'No auth' } }),
      json: async () => ({ error: { message: 'No auth' } }),
    }));

    const error = (await useCredentialStore
      .getState()
      .connect(KEY_A)
      .catch((e: unknown) => e)) as ApiError;

    // The candidate's tier is exactly what the failed probe never revealed,
    // so neither page can be picked for it.
    expect(error.kind).toBe('unauthorized');
    expect(error.remedy).toBe(UNAUTHORIZED_REMEDY_BOTH_PAGES);
    expect(error.remedyUrl).toBeNull();
  });
});

describe('disconnect: a failed keychain delete names the tier keys page', () => {
  afterEach(() => {
    // Restore the setup delete behaviour for whatever runs next (the
    // wipe tests below delete through the same mock).
    const secure = SecureStore as unknown as { __store: Map<string, string> };
    (SecureStore.deleteItemAsync as jest.Mock).mockImplementation(async (k: string) => {
      secure.__store.delete(k);
    });
  });

  it('management tier points at the management-keys page', async () => {
    await saveCredential(KEY_B, PROFILE_B);
    useCredentialStore.setState({ status: 'connected', profile: PROFILE_B });
    (SecureStore.deleteItemAsync as jest.Mock).mockRejectedValue(new Error('keystore locked'));

    await expect(useCredentialStore.getState().disconnect()).resolves.toBe(false);

    expect(useCredentialStore.getState().error?.remedy).toBe(
      'Use Delete all local data in Settings, or revoke the key at openrouter.ai/settings/management-keys.'
    );
  });

  it('regular tier points at the keys page', async () => {
    await saveCredential(KEY_A, PROFILE_A);
    useCredentialStore.setState({ status: 'connected', profile: PROFILE_A });
    (SecureStore.deleteItemAsync as jest.Mock).mockRejectedValue(new Error('keystore locked'));

    await expect(useCredentialStore.getState().disconnect()).resolves.toBe(false);

    expect(useCredentialStore.getState().error?.remedy).toBe(
      'Use Delete all local data in Settings, or revoke the key at openrouter.ai/settings/keys.'
    );
  });
});

describe('labels: a blank fresh label never persists', () => {
  it('connect masks a whitespace-only label instead of storing it', async () => {
    const route = stubKeyRoute();

    const connecting = useCredentialStore.getState().connect(KEY_A);
    await route.settle();
    route.drain().forEach((probe) =>
      probe.succeed({
        data: { label: '   ', is_management_key: false, creator_user_id: 'user-a' },
      })
    );
    await connecting;

    expect(useCredentialStore.getState().profile?.label).toBe(maskSecret(KEY_A));
    expect(useCredentialStore.getState().profile?.label.trim()).not.toBe('');
  });

  it('verify masks when both the fresh and the stored label are blank', async () => {
    const route = stubKeyRoute();
    await saveCredential(KEY_A, PROFILE_A);
    useCredentialStore.setState({
      status: 'connected',
      profile: { label: '   ', tier: 'regular', userId: 'user-a' },
    });

    const verifying = useCredentialStore.getState().verify();
    await route.settle();
    route.drain().forEach((probe) =>
      probe.succeed({
        data: { label: '  ', is_management_key: false, creator_user_id: 'user-a' },
      })
    );
    await verifying;

    expect(useCredentialStore.getState().profile?.label).toBe(maskSecret(KEY_A));
  });
});

// This describe runs last in the file on purpose: the real wipe claims
// process-lifetime storage-write suppression (see `storageWriteSuppression`),
// so nothing after it may rely on a fresh app-storage writer.
describe('supersession: the wipe claims the shared credential token', () => {
  function wipeStubClient() {
    return {
      cancelQueries: jest.fn(async () => 0),
      clear: jest.fn(),
      getQueryCache: () => ({ getAll: () => [] as unknown[] }),
      getMutationCache: () => ({ getAll: () => [] as unknown[] }),
    };
  }

  it('a connect started before clearAllLocalData rejects cancelled and never reaches the vault', async () => {
    const route = stubKeyRoute();

    const connecting = useCredentialStore
      .getState()
      .connect(KEY_B)
      .catch((e: unknown) => e);
    await route.settle();
    expect(route.peek()).toHaveLength(1);

    // The wipe claims the shared supersession token synchronously, before
    // its first await — the pre-wipe connect must fail closed on resume.
    const wiping = clearAllLocalData(wipeStubClient());

    route.drain().forEach((probe) =>
      probe.succeed({
        data: { label: PROFILE_B.label, is_management_key: true, creator_user_id: 'user-b' },
      })
    );

    expect(((await connecting) as ApiError).kind).toBe('cancelled');
    await wiping;

    // No resurrection: the candidate never reached `saveCredential`, through
    // which the secret keychain write is the only path.
    const secretWrites = (SecureStore.setItemAsync as jest.Mock).mock.calls.filter(
      ([key]) => key === 'or.credential.v1'
    );
    expect(secretWrites).toHaveLength(0);
    expect(await loadCredential()).toBeNull();
    expect(await loadProfile()).toBeNull();
  });

  it('a verify claimed over by the wipe token does not persist the refreshed profile', async () => {
    const route = stubKeyRoute();
    await saveCredential(KEY_A, PROFILE_A);
    useCredentialStore.setState({ status: 'connected', profile: PROFILE_A, epoch: 1 });

    const verifying = useCredentialStore.getState().verify();
    await route.settle();
    expect(route.peek()).toHaveLength(1);

    // The claim `clearAllLocalData` makes synchronously at wipe start.
    claimCredentialSupersession();

    route.drain().forEach((probe) =>
      probe.succeed({
        data: { label: 'renamed-after-wipe', is_management_key: false, creator_user_id: 'user-a' },
      })
    );

    await expect(verifying).resolves.toBe('skipped');
    // The renamed label the probe reported must not have been persisted:
    // `loadProfile` awaits applied vault mutations, so a `persistProfile`
    // would be visible here had one run.
    expect((await loadProfile())?.label).toBe(PROFILE_A.label);
    expect(useCredentialStore.getState().profile?.label).toBe(PROFILE_A.label);
  });
});
