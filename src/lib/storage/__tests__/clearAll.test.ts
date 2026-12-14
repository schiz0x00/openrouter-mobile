/**
 * "Delete all local data" — the test that has to keep holding.
 *
 * The contract being defended is the one printed on the confirmation dialog:
 * after this runs, nothing derived from the connected OpenRouter account is on
 * the device. A regression here is not a cosmetic bug — it is a false promise
 * in an App Store submission, and the failure mode is silent (the user believes
 * they are signed out and the balance and key list are still in memory).
 *
 * So this seeds every surface the app writes, runs the wipe, and then reads
 * each surface back *through the app's own accessors* rather than through the
 * raw mocks, because the accessors are the thing that has to be right.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState } from 'react-native';
import { QueryClient } from '@tanstack/query-core';
import * as SecureStore from 'expo-secure-store';
import * as Clipboard from 'expo-clipboard';
import { Image } from 'expo-image';
import { LOADED_URIS, loadedEpoch, markLoaded } from '../../catalog/vendorLogos';
import {
  rememberCopiedSecret,
  rememberCopiedSecretSecondary,
  resetClipboardSecretRegistry,
} from '../clipboardSecret';

import {
  clearAllLocalData,
  currentWipeGeneration,
  isWipeGenerationCurrent,
  PERSISTED_STORAGE_KEYS,
  subscribeWipeGeneration,
} from '../clearAll';
import {
  claimCredentialSupersession,
  credentialSuperseded,
  currentCredentialSupersession,
  isCredentialSupersessionCurrent,
} from '../credentialSupersession';
import { isAppStorageWriteSuppressed } from '../storageWriteSuppression';
import { clearCredential, loadCredential, loadProfile, saveCredential } from '../vault';

jest.mock('expo-clipboard', () => {
  const state = { current: '' };
  return {
    __state: state,
    getStringAsync: jest.fn(async () => state.current),
    setStringAsync: jest.fn(async (v: string) => {
      state.current = v;
      return true;
    }),
  };
});

const RAW_KEY = 'sk-or-v1-aaaaaaaaaaaaaaaaabbbbbbbbbbbbbbbb';
const PROFILE = { label: 'sk-or-v1-aaaa…bbbb', tier: 'management' as const, userId: 'user_1' };

/**
 * The mocks in jest.setup.ts expose their backing Maps, which is the point:
 * asserting against the raw store is the only way to prove a delete actually
 * removed bytes, rather than merely stopped the app from reading them.
 */
const asyncStorageMock = AsyncStorage as unknown as {
  __store: Map<string, string>;
  multiRemove?: (keys: string[]) => Promise<void>;
};
const secureStoreMock = SecureStore as unknown as {
  __store: Map<string, string>;
  deleteItemAsync: jest.Mock;
};

/**
 * The bulk-delete assertions read `__store` back, so the shared mock has to
 * keep the real method name this project pins. `removeMany` is the 3.x name;
 * SDK 57 pairs with 2.2.0, where the bulk delete is `multiRemove`.
 */
if (typeof asyncStorageMock.multiRemove !== 'function') {
  asyncStorageMock.multiRemove = async (keys: string[]) => {
    for (const key of keys) asyncStorageMock.__store.delete(key);
  };
}

function rawStores() {
  return { secure: secureStoreMock.__store, async: asyncStorageMock.__store };
}

const openClients: QueryClient[] = [];

/**
 * `gcTime: 0` is not a test shortcut — a real `QueryClient` schedules a GC
 * timer per query, and those timers outlive the test and keep Jest's event
 * loop alive. Collecting the clients and unmounting them in `afterEach` is
 * what makes the suite exit cleanly.
 */
function makeClient() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      // Mutations schedule the same 5-minute GC timer, and a mutation left
      // un-collected is enough to keep the process alive after the run.
      mutations: { gcTime: 0 },
    },
  });
  openClients.push(client);
  return client;
}

afterEach(() => {
  while (openClients.length > 0) {
    const client = openClients.pop();
    client?.clear();
    client?.unmount();
  }
});

beforeEach(() => {
  jest.clearAllMocks();
  const { secure, async: asyncStorage } = rawStores();
  secure.clear();
  asyncStorage.clear();
  // A wipe is always launched from the foreground Settings UI, so the app
  // is active — and an empty clipboard then reads as conclusively "the user
  // replaced it", not as Android's backgrounded-read inconclusive ''. RN's
  // jest environment leaves `currentState` undefined, which the clipboard
  // sweep (correctly, on a real device) refuses to treat as conclusive.
  Object.defineProperty(AppState, 'currentState', { value: 'active', configurable: true });
});

describe('clearAllLocalData', () => {
  it('leaves nothing behind when the app has been used', async () => {
    // --- seed: keychain, AsyncStorage, and a cache full of account data ----
    await saveCredential(RAW_KEY, PROFILE);
    const { secure, async: asyncStorage } = rawStores();
    asyncStorage.set('or.theme.v1', 'dark');
    asyncStorage.set('or.appVisibility.v1', 'hidden');
    asyncStorage.set('or.someFutureKey.v1', JSON.stringify({ note: 'added by a later module' }));
    asyncStorage.set('third-party.library.key', 'not ours');

    const client = makeClient();
    client.setQueryData(['credits'], { total_credits: 42.5, total_usage: 12.25 });
    client.setQueryData(['activity'], [{ date: '2026-09-27', requests: 3 }]);
    client.setQueryData(['analytics', 'spend'], [{ date: '2026-09-27', spend: 9.99 }]);
    client
      .getMutationCache()
      .build(client, {
        mutationFn: async () => undefined,
      })
      .execute({ key: RAW_KEY });

    expect(secure.size).toBe(1);
    expect(asyncStorage.size).toBeGreaterThan(0);
    expect(client.getQueryCache().getAll().length).toBeGreaterThan(0);

    // --- act ---------------------------------------------------------------
    const result = await clearAllLocalData(client);

    // --- assert, through the app's own accessors ---------------------------
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);

    // The secret is gone from the keychain, from memory, and from every
    // accessor the app could use to recover it.
    expect(secure.size).toBe(0);
    expect(await loadCredential()).toBeNull();
    expect(await loadProfile()).toBeNull();

    // The mirrored profile and every namespaced key are gone.
    expect(asyncStorage.has('or.credentialProfile.v1')).toBe(false);
    expect(asyncStorage.has('or.theme.v1')).toBe(false);
    expect(asyncStorage.has('or.appVisibility.v1')).toBe(false);
    expect(asyncStorage.has('or.someFutureKey.v1')).toBe(false);

    // No account-derived data survives in memory.
    expect(client.getQueryCache().getAll()).toHaveLength(0);
    expect(client.getMutationCache().getAll()).toHaveLength(0);
    expect(client.getQueryData(['credits'])).toBeUndefined();
    expect(client.getQueryData(['analytics', 'spend'])).toBeUndefined();

    // Reported honestly: what was removed, and that the keychain went.
    expect(result.keychainCleared).toBe(true);
    expect(result.cacheCleared).toBe(true);
    expect(result.queriesDiscarded).toBe(3);
    // Exactly the keys seeded above. The two web coordination keys in
    // `PERSISTED_STORAGE_KEYS` were not seeded here (and are never counted
    // even when present — see the coordination-keys test below).
    expect(result.storageKeysRemoved).toEqual(
      expect.arrayContaining([
        'or.credentialProfile.v1',
        'or.theme.v1',
        'or.appVisibility.v1',
        'or.someFutureKey.v1',
      ])
    );
  });

  it('removes the raw key from the keychain, not just the memory copy', async () => {
    await saveCredential(RAW_KEY, PROFILE);
    const { secure } = rawStores();
    expect(secure.get('or.credential.v1')).toBe(RAW_KEY);

    const client = makeClient();
    await clearAllLocalData(client);

    // The in-memory copy is the easy half. This is the one that matters: a
    // key still in the keychain after the user deleted their data is exactly
    // the leak this control exists to prevent.
    expect(secure.has('or.credential.v1')).toBe(false);
    expect(Array.from(secure.values())).not.toContain(RAW_KEY);
  });

  it('cancels in-flight requests before the cache is emptied', async () => {
    const client = makeClient();

    // A request that is still running when the user hits delete, and which
    // resolves to account data. If the wipe cleared the cache without
    // cancelling first, this response would land *after* the clear and
    // repopulate it — the exact silent-failure race the ordering prevents.
    let release: (value: { balance: number }) => void = () => {};
    client.setQueryData(['credits'], undefined);
    const inFlight = client
      .fetchQuery({
        queryKey: ['credits'],
        queryFn: () => new Promise<{ balance: number }>((resolve) => (release = resolve)),
      })
      .catch(() => undefined);

    const result = await clearAllLocalData(client);

    // The in-flight query is gone, not merely emptied. The report is the count
    // of what the cancellation could have applied to, not a claim that each
    // entry was in flight — `cancelQueries` returns that number and the app
    // keeps no observer for it, so asserting a per-entry count here would be
    // asserting the field was never really measured.
    expect(result.queriesInCacheAtStart).toBe(1);
    expect(client.getQueryCache().getAll()).toHaveLength(0);

    // The response arrives late, as a real one would. It must change nothing.
    release({ balance: 99 });
    await inFlight;
    expect(client.getQueryCache().getAll()).toHaveLength(0);
    expect(client.getQueryData(['credits'])).toBeUndefined();
  });

  it('waits for a pending mutation to settle before clearing the cache', async () => {
    // A mutation mid-flight can `setQueryData` account rows from its
    // `onSuccess` when it lands. Clearing first would let that late success
    // resurrect rows into the emptied cache, so the wipe settles pending
    // mutations (credential already cleared) before the cache clear.
    const client = makeClient();
    client.setQueryData(['credits'], { total_credits: 1 });

    let releaseMutation!: (value: string) => void;
    const mutating = client
      .getMutationCache()
      .build(client, {
        mutationFn: () =>
          new Promise<string>((resolve) => {
            releaseMutation = resolve;
          }),
        onSuccess: (value) => {
          client.setQueryData(['credits'], { total_credits: value });
        },
      })
      .execute(undefined);
    // Let the mutation actually start (status `pending`) before the wipe.
    await new Promise((r) => setTimeout(r, 0));
    expect(
      client
        .getMutationCache()
        .getAll()
        .some((m) => m.state.status === 'pending')
    ).toBe(true);

    let wipeSettled = false;
    const wiping = clearAllLocalData(client).then((result) => {
      wipeSettled = true;
      return result;
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(wipeSettled).toBe(false);

    releaseMutation('99');
    await mutating.catch(() => undefined);
    const result = await wiping;

    expect(result.ok).toBe(true);
    // The mutation's write landed *before* the clear, so nothing resurrects.
    expect(client.getQueryCache().getAll()).toHaveLength(0);
    expect(client.getQueryData(['credits'])).toBeUndefined();
  });

  describe('mutation settle wait (subscribe, not poll)', () => {
    /**
     * A minimal client double whose mutation cache is one array the test
     * flips from `pending` to settled. `subscribeMode` models the three
     * cache shapes the settle wait must handle: a real TanStack cache
     * (`present`), a minimal double with no `subscribe` (`absent`), and one
     * whose `subscribe` throws (`throws`); `flipOnSubscribe` models a
     * mutation settling in the window between subscription and first check.
     */
    function makeSettleStub(
      mutations: { state: { status: string } }[],
      options: {
        subscribeMode?: 'present' | 'absent' | 'throws';
        flipOnSubscribe?: boolean;
      } = {}
    ) {
      let listener: (() => void) | null = null;
      const unsubscribe = jest.fn(() => {
        listener = null;
      });
      const getAll = jest.fn(() => mutations);
      const subscribe = jest.fn((cb: () => void) => {
        if (options.subscribeMode === 'throws') throw new Error('subscribe unavailable');
        listener = cb;
        if (options.flipOnSubscribe) mutations[0] = { state: { status: 'success' } };
        return unsubscribe;
      });
      const mutationCache = {
        getAll,
        ...(options.subscribeMode === 'absent' ? {} : { subscribe }),
      };
      const stub = {
        cancelQueries: jest.fn(async () => undefined),
        // A real `clear()` empties the mutation cache; mirror that so the
        // wipe's post-clear verification reads an empty cache, not the
        // settled-but-present entries the test arranged.
        clear: jest.fn(() => {
          mutations.length = 0;
        }),
        getQueryCache: () => ({ getAll: () => [] }),
        getMutationCache: () => mutationCache,
      };
      return {
        stub,
        getAll,
        subscribe,
        unsubscribe,
        notify: () => listener?.(),
      };
    }

    async function until(condition: () => boolean): Promise<void> {
      for (let i = 0; i < 100 && !condition(); i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(condition()).toBe(true);
    }

    it('resolves on a mutation-cache event without polling getAll every 10ms', async () => {
      const mutations = [{ state: { status: 'pending' } }];
      const { stub, getAll, subscribe, unsubscribe, notify } = makeSettleStub(mutations);

      let settled = false;
      const wiping = clearAllLocalData(stub).then((result) => {
        settled = true;
        return result;
      });
      await until(() => subscribe.mock.calls.length === 1);
      const callsAtSubscribe = getAll.mock.calls.length;

      // Busy-waiting would re-read the cache ~6 times in 60ms; the evented
      // wait reads nothing until the cache actually says something.
      await new Promise((r) => setTimeout(r, 60));
      expect(settled).toBe(false);
      expect(getAll.mock.calls.length).toBe(callsAtSubscribe);

      mutations[0] = { state: { status: 'success' } };
      notify();
      const result = await wiping;

      expect(result.ok).toBe(true);
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    });

    it('does not miss a mutation that settles between subscribe and the first check', async () => {
      const mutations = [{ state: { status: 'pending' } }];
      const { stub, unsubscribe } = makeSettleStub(mutations, { flipOnSubscribe: true });

      const result = await clearAllLocalData(stub);

      expect(result.ok).toBe(true);
      expect(result.errors.join(' ')).not.toMatch(/still finishing/i);
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    });

    it('falls back to polling when the mutation cache has no subscribe', async () => {
      const mutations = [{ state: { status: 'pending' } }];
      const { stub, getAll } = makeSettleStub(mutations, { subscribeMode: 'absent' });

      let settled = false;
      const wiping = clearAllLocalData(stub).then((result) => {
        settled = true;
        return result;
      });
      // The poll is observable: repeated reads while still pending.
      await until(() => getAll.mock.calls.length >= 3);
      expect(settled).toBe(false);

      mutations[0] = { state: { status: 'success' } };
      const result = await wiping;
      expect(result.ok).toBe(true);
    });

    it('falls back to polling when subscribe throws', async () => {
      const mutations = [{ state: { status: 'pending' } }];
      const { stub, getAll, subscribe } = makeSettleStub(mutations, { subscribeMode: 'throws' });

      const wiping = clearAllLocalData(stub);
      await until(() => getAll.mock.calls.length >= 3);
      expect(subscribe).toHaveBeenCalledTimes(1);

      mutations[0] = { state: { status: 'success' } };
      const result = await wiping;
      expect(result.ok).toBe(true);
    });

    it('still honours the 2s bound on the subscribe path and unsubscribes', async () => {
      const mutations = [{ state: { status: 'pending' } }];
      const { stub, unsubscribe, notify } = makeSettleStub(mutations);

      jest.useFakeTimers();
      try {
        let settled = false;
        const wiping = clearAllLocalData(stub).then((result) => {
          settled = true;
          return result;
        });
        // A cache event that still reports pending must not settle early.
        await jest.advanceTimersByTimeAsync(100);
        notify();
        await jest.advanceTimersByTimeAsync(100);
        expect(settled).toBe(false);

        for (let i = 0; i < 40 && !settled; i++) {
          await jest.advanceTimersByTimeAsync(100);
        }
        expect(settled).toBe(true);

        const result = await wiping;
        expect(result.ok).toBe(false);
        expect(result.errors.join(' ')).toMatch(/still finishing/i);
        expect(unsubscribe).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });
  });

  it('bumps the wipe generation so superseded mutation handlers can refuse to write', async () => {
    const before = currentWipeGeneration();
    const result = await clearAllLocalData(makeClient());
    expect(result.ok).toBe(true);
    expect(currentWipeGeneration()).toBe(before + 1);
    expect(isWipeGenerationCurrent(before)).toBe(false);
    expect(isWipeGenerationCurrent(currentWipeGeneration())).toBe(true);
  });

  it('notifies wipe subscribers synchronously with the new generation, before any await', async () => {
    // Synchrony is what lets `budgetWriteGuard` drop its 50ms poll: the
    // listener aborts the pinned-secret write signal, and the abort must land
    // before the client's retry loop can fire again. If notification were
    // deferred past an await, this assertion — made without awaiting the
    // wipe — would still see no call.
    const seen: number[] = [];
    const unsubscribe = subscribeWipeGeneration((generation) => {
      seen.push(generation);
    });
    const before = currentWipeGeneration();

    const wiping = clearAllLocalData(makeClient());
    expect(seen).toEqual([before + 1]);
    const result = await wiping;
    expect(result.ok).toBe(true);
    expect(seen).toEqual([currentWipeGeneration()]);
    unsubscribe();
  });

  it('stops notifying after unsubscribe, and unsubscribe is idempotent', async () => {
    const listener = jest.fn();
    const unsubscribe = subscribeWipeGeneration(listener);
    unsubscribe();
    unsubscribe();

    const result = await clearAllLocalData(makeClient());

    expect(result.ok).toBe(true);
    expect(listener).not.toHaveBeenCalled();
  });

  it('a throwing subscriber neither aborts the wipe nor starves later subscribers', async () => {
    const later = jest.fn();
    const unsubscribeThrowing = subscribeWipeGeneration(() => {
      throw new Error('observer fault');
    });
    const unsubscribeLater = subscribeWipeGeneration(later);

    const result = await clearAllLocalData(makeClient());

    expect(result.ok).toBe(true);
    expect(later).toHaveBeenCalledWith(currentWipeGeneration());
    unsubscribeThrowing();
    unsubscribeLater();
  });

  it('claims the credential supersession token and storage-write suppression synchronously at wipe start', async () => {
    // Both claims must land before the wipe's first await settles: an
    // in-flight connect/verify resuming after either claim must already see
    // itself superseded, and a preference write already in flight must find
    // the suppression set. Asserted here without awaiting the wipe — the
    // stub's `cancelQueries` hangs until released below, so anything not yet
    // claimed by this line cannot be a later step either.
    let releaseCancel!: (value: unknown) => void;
    const cancelPromise = new Promise<unknown>((resolve) => {
      releaseCancel = resolve;
    });
    const stub = {
      cancelQueries: jest.fn(() => cancelPromise),
      clear: jest.fn(),
      getQueryCache: () => ({ getAll: () => [] }),
      getMutationCache: () => ({ getAll: () => [] }),
    };

    const tokenBefore = currentCredentialSupersession();
    const wiping = clearAllLocalData(stub);
    expect(currentCredentialSupersession()).toBe(tokenBefore + 1);
    expect(isCredentialSupersessionCurrent(tokenBefore)).toBe(false);
    expect(credentialSuperseded(tokenBefore)).toBe(true);
    expect(isAppStorageWriteSuppressed()).toBe(true);

    releaseCancel(undefined);
    const result = await wiping;
    expect(result.ok).toBe(true);
  });

  it('sweeps a namespaced key that lands during the wipe settle, via re-enumeration', async () => {
    // The baseline inventory runs before `cancelQueries`; a theme write
    // landing during the settle (the window the old snapshot-only sweep
    // missed) must still be swept and reported — the sweep re-enumerates
    // and unions. (A write landing after the `multiRemove` itself is the
    // suppression half of the fix, claimed synchronously above.)
    const { async: asyncStorage } = rawStores();
    const stub = {
      cancelQueries: jest.fn(async () => {
        asyncStorage.set('or.theme.v1', 'dark');
        return undefined;
      }),
      clear: jest.fn(),
      getQueryCache: () => ({ getAll: () => [] }),
      getMutationCache: () => ({ getAll: () => [] }),
    };

    const result = await clearAllLocalData(stub);

    expect(asyncStorage.has('or.theme.v1')).toBe(false);
    expect(result.storageKeysRemoved).toContain('or.theme.v1');
    expect(result.ok).toBe(true);
  });

  it('the wipe token supersedes a token claimed before the wipe (connect-resume shape)', () => {
    // Mirrors the credential store's resume check: claim before the wipe,
    // wipe claims after, the pre-wipe token no longer reads current — which
    // is what stops a pre-wipe connect from reaching `saveCredential` and a
    // pre-wipe verify from reaching `persistProfile` after the wipe.
    const mine = claimCredentialSupersession();
    expect(isCredentialSupersessionCurrent(mine)).toBe(true);
    claimCredentialSupersession(); // the wipe's synchronous claim
    expect(isCredentialSupersessionCurrent(mine)).toBe(false);
    expect(credentialSuperseded(mine)).toBe(true);
  });

  it('works with nothing stored — the control must not require a key', async () => {
    // A user who has already disconnected must still be able to run this.
    const client = makeClient();
    client.setQueryData(['models'], [{ id: 'openai/gpt-4o' }]);

    const result = await clearAllLocalData(client);

    expect(result.ok).toBe(true);
    expect(client.getQueryCache().getAll()).toHaveLength(0);
    // Nothing was stored, so nothing was removed — and the report has to say
    // so. This used to assert that the enumerated keys came back regardless,
    // which is precisely how a wipe that deleted nothing could claim it had
    // deleted two settings.
    expect(result.storageKeysRemoved).toEqual([]);
  });

  it('reports only the keys that were actually present', async () => {
    // The real-app case: one key present, one enumerated but absent. The
    // count the user reads back must match what was on the device.
    const { async: asyncStorage } = rawStores();
    asyncStorage.set(PERSISTED_STORAGE_KEYS[0]!, '{\"tier\":\"regular\"}');

    const result = await clearAllLocalData(makeClient());

    expect(result.storageKeysRemoved).toEqual([PERSISTED_STORAGE_KEYS[0]]);
  });

  it('sweeps the cross-tab coordination keys without counting them as removed', async () => {
    // Both web coordination keys are inventoried as persisted keys and are
    // swept like any other `or.` key — but never counted in
    // `storageKeysRemoved`: they are rewritten during the wipe itself and
    // again by the caller's follow-up `disconnect()` after the sweep, so
    // counting them would claim a clean removal the full Settings flow
    // only achieves once it clears the rewritten copies after that
    // reconciliation. The count must stay conservative; the sweep must
    // still delete the stale copies present at wipe time.
    expect(PERSISTED_STORAGE_KEYS).toEqual(
      expect.arrayContaining(['or.credentialCleared.v1', 'or.credentialWipe.v1'])
    );
    const { async: asyncStorage } = rawStores();
    asyncStorage.set('or.credentialCleared.v1', '{"type":"cleared","nonce":"n","at":1}');
    asyncStorage.set('or.credentialWipe.v1', '1234567890');
    asyncStorage.set('or.theme.v1', 'dark');

    const result = await clearAllLocalData(makeClient());

    expect(result.ok).toBe(true);
    expect(asyncStorage.has('or.credentialCleared.v1')).toBe(false);
    expect(asyncStorage.has('or.credentialWipe.v1')).toBe(false);
    expect(result.storageKeysRemoved).toEqual(['or.theme.v1']);
  });

  it('leaves storage it does not own alone', async () => {
    // AsyncStorage is shared with any dependency. A truthful delete removes
    // this app's keys and does not reach into someone else's namespace.
    const { async: asyncStorage } = rawStores();
    asyncStorage.set('third-party.library.key', 'not ours');

    await clearAllLocalData(makeClient());

    expect(asyncStorage.get('third-party.library.key')).toBe('not ours');
  });

  it('reports failure instead of claiming a clean sweep', async () => {
    // The worst outcome for a compliance control is a green check over a wipe
    // that did not happen. A throwing keychain must surface as an error, not
    // be swallowed into a cheerful `ok: true`.
    // The keychain delete is retried once (mirroring `disconnect()`), so a
    // failure is only reported once both attempts refuse.
    secureStoreMock.deleteItemAsync
      .mockRejectedValueOnce(new Error('keychain locked'))
      .mockRejectedValueOnce(new Error('keychain locked'));

    const result = await clearAllLocalData(makeClient());

    expect(result.ok).toBe(false);
    expect(result.keychainCleared).toBe(false);
    expect(result.errors.join(' ')).toMatch(/secure store/i);
    // The other surfaces are still wiped, even though one of them failed.
    expect(result.cacheCleared).toBe(true);
    // Nothing was ever stored here, so the honest count is zero. Asserting a
    // non-zero one is how a wipe that removed nothing could report that it had
    // removed something.
    expect(result.storageKeysRemoved).toEqual([]);
  });

  it('keeps native failure reasons out of the user-facing errors', async () => {
    // errors[] is rendered verbatim in Settings. A native secure-store
    // failure carries a developer-facing message (here a file URI); it must
    // not leak into the sentence the user reads, and every line must stand
    // alone as a sentence when the lines are joined for display.
    secureStoreMock.deleteItemAsync
      .mockRejectedValueOnce(
        new Error('ENOENT file:///data/data/ai.openrouter/files/or.credential.v1')
      )
      .mockRejectedValueOnce(
        new Error('ENOENT file:///data/data/ai.openrouter/files/or.credential.v1')
      );

    const result = await clearAllLocalData(makeClient());

    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/secure store/i);
    expect(result.errors.join(' ')).not.toMatch(/file:\/\/|ENOENT|keychain/i);
    expect(result.errors.every((line) => line.endsWith('.'))).toBe(true);
  });

  it('flags a missing query cache rather than silently passing', async () => {
    const result = await clearAllLocalData(null);

    expect(result.ok).toBe(false);
    expect(result.cacheCleared).toBe(false);
    expect(result.errors.join(' ')).toMatch(/in memory/i);
  });

  describe('AsyncStorage deadlines', () => {
    const getAllKeysMock = (AsyncStorage as unknown as { getAllKeys: jest.Mock }).getAllKeys;
    const multiRemoveMock = (AsyncStorage as unknown as { multiRemove: jest.Mock }).multiRemove;
    const neverSettles = () => new Promise<never>(() => {});

    /**
     * Drives a wipe whose store calls only settle when the fake 5s deadlines
     * fire. Each advance flushes microtasks between timers, so the wipe
     * proceeds deadline-to-deadline instead of hanging on the first one.
     */
    async function runWedgeScenario<T>(wiping: Promise<T>): Promise<T> {
      let settled = false;
      void wiping.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        }
      );
      for (let i = 0; i < 30 && !settled; i++) {
        await jest.advanceTimersByTimeAsync(5_000);
      }
      expect(settled).toBe(true);
      return wiping;
    }

    it('does not hang on a wedged inventory: times out, still clears the keychain, sweeps the known keys unverified', async () => {
      await saveCredential(RAW_KEY, PROFILE);
      const { secure, async: asyncStorage } = rawStores();
      asyncStorage.set('or.theme.v1', 'dark');
      asyncStorage.set('or.appVisibility.v1', 'hidden');
      expect(secure.size).toBe(1);

      const client = makeClient();
      const originalGetAllKeys = getAllKeysMock.getMockImplementation();
      getAllKeysMock.mockImplementation(neverSettles);
      jest.useFakeTimers();
      try {
        const result = await runWedgeScenario(clearAllLocalData(client));

        // The wipe completed despite an inventory that never settles.
        expect(result.ok).toBe(false);
        expect(result.errors.join(' ')).toMatch(/enumerate stored app data in time/i);
        // The keychain step ran (it sits behind the bounded inventory).
        expect(result.keychainCleared).toBe(true);
        expect(secure.size).toBe(0);
        expect(result.cacheCleared).toBe(true);
        // Fallback sweep targets are the enumerated persisted keys...
        expect(multiRemoveMock).toHaveBeenCalledWith(
          expect.arrayContaining([...PERSISTED_STORAGE_KEYS])
        );
        expect(asyncStorage.has('or.theme.v1')).toBe(false);
        expect(asyncStorage.has('or.appVisibility.v1')).toBe(false);
        // ...but nothing was verified present, so nothing is counted removed.
        expect(result.storageKeysRemoved).toEqual([]);
      } finally {
        jest.useRealTimers();
        if (originalGetAllKeys) getAllKeysMock.mockImplementation(originalGetAllKeys);
      }
    });

    it('does not hang on a wedged sweep: multiRemove times out, is reported, and the rest of the wipe still completes', async () => {
      const { async: asyncStorage } = rawStores();
      asyncStorage.set('or.theme.v1', 'dark');
      asyncStorage.set('or.appVisibility.v1', 'hidden');

      const client = makeClient();
      const originalMultiRemove = multiRemoveMock.getMockImplementation();
      multiRemoveMock.mockImplementation(neverSettles);
      jest.useFakeTimers();
      try {
        const result = await runWedgeScenario(clearAllLocalData(client));

        expect(result.ok).toBe(false);
        expect(result.errors.join(' ')).toMatch(/remove stored app data in time/i);
        expect(result.keychainCleared).toBe(true);
        expect(result.cacheCleared).toBe(true);
        // The removal never landed within the bound, so nothing is counted.
        expect(result.storageKeysRemoved).toEqual([]);
        expect(asyncStorage.has('or.theme.v1')).toBe(true);
      } finally {
        jest.useRealTimers();
        if (originalMultiRemove) multiRemoveMock.mockImplementation(originalMultiRemove);
      }
    });

    it('counts only sweep-verified keys when the baseline inventory wedges but re-enumeration succeeds', async () => {
      const { async: asyncStorage } = rawStores();
      asyncStorage.set('or.theme.v1', 'dark');

      const client = makeClient();
      const originalGetAllKeys = getAllKeysMock.getMockImplementation();
      let calls = 0;
      getAllKeysMock.mockImplementation(async () => {
        calls += 1;
        if (calls === 1) return neverSettles();
        return Array.from(asyncStorage.keys());
      });
      jest.useFakeTimers();
      try {
        const result = await runWedgeScenario(clearAllLocalData(client));

        expect(result.ok).toBe(false);
        expect(result.errors.join(' ')).toMatch(/enumerate stored app data in time/i);
        // Only the key the successful sweep enumeration saw is counted; the
        // fallback persisted keys that were absent are swept, not reported.
        expect(result.storageKeysRemoved).toEqual(['or.theme.v1']);
        expect(asyncStorage.has('or.theme.v1')).toBe(false);
      } finally {
        jest.useRealTimers();
        if (originalGetAllKeys) getAllKeysMock.mockImplementation(originalGetAllKeys);
      }
    });
  });

  describe('a wedged SecureStore op ahead of the wipe', () => {
    it('bounds the wipe keychain clear at the enqueue deadline instead of hanging', async () => {
      // The vault queue is serialised: a native write that never settles
      // holds every later mutation's slot behind it. The wipe's
      // `clearCredential()` enqueues behind that wedged write, so its slot —
      // and the in-slot timeout races inside it — never start. The contract
      // (vault.test.ts pins it for `clearCredential()` itself) is that the
      // enqueue-time deadline still bounds the caller: the wipe must resolve
      // with `keychainCleared: false` and the refused-delete line in
      // `errors`, complete the rest of the sweep, and never hang or reject.
      await saveCredential(RAW_KEY, PROFILE);
      const { secure } = rawStores();
      expect(secure.get('or.credential.v1')).toBe(RAW_KEY);

      const setItemAsync = (SecureStore as unknown as { setItemAsync: jest.Mock }).setItemAsync;
      const originalSetItem = setItemAsync.getMockImplementation();
      let releaseWrite: () => void = () => {};
      const wedgedWrite = new Promise<void>((resolve) => {
        releaseWrite = resolve;
      });
      setItemAsync.mockImplementationOnce(async (key: string, value: string) => {
        await wedgedWrite;
        secure.set(key, value);
      });

      jest.useFakeTimers();
      try {
        // Enqueue the wedged save and let its own caller deadline elapse:
        // the caller is told it timed out, but the queue tail still waits on
        // the underlying native write, which has not settled.
        const saving = saveCredential(RAW_KEY, PROFILE);
        const savingAssertion = expect(saving).rejects.toThrow(/timed out/i);
        await jest.advanceTimersByTimeAsync(5_000);
        await savingAssertion;

        let settled = false;
        const wiping = clearAllLocalData(makeClient()).then((result) => {
          settled = true;
          return result;
        });
        // Each advance fires the next 5s deadline the wipe reaches: the two
        // credential-capture reads (each bounded awaiting the wedged queue),
        // then the clear's enqueue deadline.
        for (let i = 0; i < 30 && !settled; i++) {
          await jest.advanceTimersByTimeAsync(5_000);
        }
        expect(settled).toBe(true);
        const result = await wiping;

        expect(result.ok).toBe(false);
        expect(result.keychainCleared).toBe(false);
        expect(result.errors).toContain(
          'The secure store refused the delete. The key may still be on this device.'
        );
        // The rest of the wipe still completed behind the bounded clear.
        expect(result.cacheCleared).toBe(true);
        // The clear's slot never started, so the entry is honestly still
        // there — exactly what the refused-delete line above reports.
        expect(secure.has('or.credential.v1')).toBe(true);
      } finally {
        jest.useRealTimers();
        if (originalSetItem) setItemAsync.mockImplementation(originalSetItem);
        // Release the wedged write so the queue drains: the wipe's clear
        // slot still applies, in order, after the abandoned write lands.
        // Left wedged, it would poison every later vault call in this file.
        releaseWrite();
      }

      for (let i = 0; i < 10; i++) {
        await new Promise((r) => setTimeout(r, 0));
      }
      expect(secure.has('or.credential.v1')).toBe(false);
      expect(await loadCredential()).toBeNull();
    });
  });
});

describe('wipe with a registered clipboard secret', () => {
  it('clears the copied secret as part of the wipe', async () => {
    const clip = Clipboard as unknown as { __state: { current: string } };
    clip.__state.current = RAW_KEY;
    rememberCopiedSecret(RAW_KEY);
    const result = await clearAllLocalData(new QueryClient());
    expect(result.errors.join(' ')).not.toMatch(/clipboard/i);
    expect(clip.__state.current).toBe('');
    resetClipboardSecretRegistry();
  });

  it('reports failure when the clipboard read keeps failing', async () => {
    const clip = Clipboard as unknown as {
      __state: { current: string };
      getStringAsync: jest.Mock;
    };
    clip.__state.current = RAW_KEY;
    rememberCopiedSecret(RAW_KEY);
    clip.getStringAsync.mockRejectedValueOnce(new Error('clipboard busy'));
    const result = await clearAllLocalData(new QueryClient());
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/clipboard/i);
    // The one rejected read fails the *first* sweep; the post-capture sweep
    // then reads fine and clears the copy — but the wipe still reports the
    // failure, because either sweep failing is reported (see step 3c).
    expect(clip.__state.current).toBe('');
    clip.getStringAsync.mockResolvedValue(RAW_KEY);
    resetClipboardSecretRegistry();
  });

  it('compare-clears a prior-process copy of the connected key even with an empty registry', async () => {
    // The copy was made in an earlier process (or before any registration):
    // no registry entry and no stored comparator exist, so the empty-registry
    // path alone would report a clean sweep without ever looking. The wipe
    // captures the connected secret before the keychain delete and
    // compare-clears against it, so the still-pasteable key is removed.
    await saveCredential(RAW_KEY, PROFILE);
    const clip = Clipboard as unknown as { __state: { current: string } };
    clip.__state.current = RAW_KEY;
    resetClipboardSecretRegistry();
    const result = await clearAllLocalData(makeClient());
    expect(result.ok).toBe(true);
    expect(result.errors.join(' ')).not.toMatch(/clipboard/i);
    expect(clip.__state.current).toBe('');
    resetClipboardSecretRegistry();
  });

  it('reports the clipboard failure for a prior-process copy when the compare read fails', async () => {
    await saveCredential(RAW_KEY, PROFILE);
    const clip = Clipboard as unknown as {
      __state: { current: string };
      getStringAsync: jest.Mock;
    };
    clip.__state.current = RAW_KEY;
    resetClipboardSecretRegistry();
    // The before-capture sweep has nothing to compare against and takes
    // the empty path without reading; the single rejection therefore
    // lands on the after-capture compare read, which fails and restores
    // the registration — the copy remains and the failure is reported.
    clip.getStringAsync.mockRejectedValueOnce(new Error('clipboard busy'));
    const result = await clearAllLocalData(makeClient());
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/clipboard/i);
    expect(clip.__state.current).toBe(RAW_KEY);
    clip.getStringAsync.mockResolvedValue(RAW_KEY);
    resetClipboardSecretRegistry();
  });

  it('clears a live pasted (secondary) secret before registering the captured connected secret', async () => {
    // A BYOK key pasted seconds ago sits in the secondary slot with the
    // clipboard holding *it*, not the connected key. Registering the
    // captured connected secret would replace that slot, so the wipe
    // sweeps first (against the live secondary registration) and only then
    // registers the capture and sweeps again — both secrets are covered
    // and neither sweep reports a failure.
    await saveCredential(RAW_KEY, PROFILE);
    const PASTED_KEY = 'sk-or-v1-ccccccccccccccccdddddddddddddddd';
    const clip = Clipboard as unknown as { __state: { current: string } };
    clip.__state.current = PASTED_KEY;
    resetClipboardSecretRegistry();
    rememberCopiedSecretSecondary(PASTED_KEY);
    const result = await clearAllLocalData(makeClient());
    expect(result.ok).toBe(true);
    expect(result.errors.join(' ')).not.toMatch(/clipboard/i);
    expect(clip.__state.current).toBe('');
    resetClipboardSecretRegistry();
  });

  it('retries a failed credential capture once and still compare-clears a prior-process copy', async () => {
    // First keychain read throws (transient), the retry succeeds: only a
    // successful read may settle absence, and here the retry returns the
    // secret, so the prior-process copy is compare-cleared as usual.
    const { secure } = rawStores();
    await clearCredential(); // drop any mirror a previous test left behind
    secure.set('or.credential.v1', RAW_KEY);
    const getItemAsync = (SecureStore as unknown as { getItemAsync: jest.Mock }).getItemAsync;
    getItemAsync.mockRejectedValueOnce(new Error('keystore busy'));
    const clip = Clipboard as unknown as { __state: { current: string } };
    clip.__state.current = RAW_KEY;
    resetClipboardSecretRegistry();
    const result = await clearAllLocalData(makeClient());
    expect(result.ok).toBe(true);
    expect(result.errors.join(' ')).not.toMatch(/clipboard/i);
    expect(clip.__state.current).toBe('');
    resetClipboardSecretRegistry();
  });

  it('reports the clipboard as not cleared when the credential capture fails twice', async () => {
    // Both capture reads throw: inconclusive, not absence. No secret is
    // registered, so neither sweep can compare against the connected key
    // and both take the empty path's `true` without looking — the failed
    // capture must force the honest clipboard failure instead of letting
    // that `true` settle the wipe as clean while the copy stays pasteable.
    const { secure } = rawStores();
    await clearCredential(); // drop any mirror a previous test left behind
    secure.set('or.credential.v1', RAW_KEY);
    const getItemAsync = (SecureStore as unknown as { getItemAsync: jest.Mock }).getItemAsync;
    getItemAsync
      .mockRejectedValueOnce(new Error('keystore busy'))
      .mockRejectedValueOnce(new Error('keystore busy'));
    const clip = Clipboard as unknown as { __state: { current: string } };
    clip.__state.current = RAW_KEY;
    resetClipboardSecretRegistry();
    const result = await clearAllLocalData(makeClient());
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/clipboard/i);
    // Nothing could compare against the copy, so it remains — reported,
    // never silently waved through.
    expect(clip.__state.current).toBe(RAW_KEY);
    resetClipboardSecretRegistry();
  });

  it('does not report a clipboard failure when the capture fails twice but the pre-capture sweep matched-and-blanked a registered secret', async () => {
    // Mirror of the credential store's disconnect test: the connected key
    // is live on the clipboard under a registered (secondary) entry, and
    // the vault reads that would capture it keep failing. The pre-capture
    // sweep compares against that live registration, matched-and-blanks
    // it, and the clipboard — which holds at most one thing — is now
    // provably blank, so the failed capture must not resurrect a
    // "copied key could not be cleared" verdict over it (exactly as in
    // `disconnect()`).
    const { secure } = rawStores();
    await clearCredential(); // drop any mirror a previous test left behind
    secure.set('or.credential.v1', RAW_KEY);
    const getItemAsync = (SecureStore as unknown as { getItemAsync: jest.Mock }).getItemAsync;
    getItemAsync
      .mockRejectedValueOnce(new Error('keystore busy'))
      .mockRejectedValueOnce(new Error('keystore busy'));
    const clip = Clipboard as unknown as { __state: { current: string } };
    clip.__state.current = RAW_KEY;
    resetClipboardSecretRegistry();
    rememberCopiedSecretSecondary(RAW_KEY);
    const result = await clearAllLocalData(makeClient());
    expect(result.errors.join(' ')).not.toMatch(/clipboard/i);
    expect(clip.__state.current).toBe('');
    resetClipboardSecretRegistry();
  });

  it('drops the persisted clipboard comparator even when the clipboard clear fails', async () => {
    // The SHA-256 comparator in sessionStorage is credential-derived data
    // at rest: "delete all" must drop it regardless of the clipboard
    // outcome, while still reporting the clipboard failure honestly. The
    // in-memory registration is untouched, so a later retry can still work.
    const clip = Clipboard as unknown as {
      __state: { current: string };
      getStringAsync: jest.Mock;
    };
    const backing = new Map<string, string>();
    const globals = globalThis as { sessionStorage?: unknown };
    const savedStorage = globals.sessionStorage;
    globals.sessionStorage = {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => {
        backing.set(key, value);
      },
      removeItem: (key: string) => {
        backing.delete(key);
      },
    };
    try {
      clip.__state.current = RAW_KEY;
      rememberCopiedSecret(RAW_KEY);
      // Let any fire-and-forget comparator persist land, then seed the
      // stored comparator exactly as a reload-surviving entry would sit.
      await new Promise((r) => setTimeout(r, 0));
      backing.set(
        'openrouter.clipboard-secret-comparator',
        JSON.stringify({ hash: 'a'.repeat(64), deadline: Date.now() + 60_000 })
      );
      clip.getStringAsync.mockRejectedValueOnce(new Error('clipboard busy'));
      const result = await clearAllLocalData(new QueryClient());
      expect(result.ok).toBe(false);
      expect(result.errors.join(' ')).toMatch(/clipboard/i);
      expect(backing.size).toBe(0);
    } finally {
      resetClipboardSecretRegistry();
      globals.sessionStorage = savedStorage;
    }
  });
});

describe('wipe with vendor logo caches', () => {
  it('clears the module-level loaded set alongside the expo-image caches', async () => {
    // The loaded set describes entries in the disk/memory caches the wipe
    // clears; left behind, a remounted cell would skip its initials while
    // re-downloading. Step 3c clears it in the same try as the image clears.
    markLoaded('https://example.test/logo.png');
    const epochBefore = loadedEpoch();
    const result = await clearAllLocalData(makeClient());
    expect(result.errors.join(' ')).not.toMatch(/cached images/i);
    expect(LOADED_URIS.has('https://example.test/logo.png')).toBe(false);
    expect(loadedEpoch()).toBe(epochBefore + 1);
  });

  it('does not hang when a native image-cache clear never settles: the 5s deadline reports the partial failure', async () => {
    // Both expo-image clears race the same 5s storage deadline as the
    // AsyncStorage calls: a wedged `clearDiskCache` must complete the wipe
    // with the cached-images line reported, not hold Delete-all open.
    const spy = jest
      .spyOn(Image, 'clearDiskCache')
      .mockImplementation(() => new Promise<boolean>(() => {}));
    jest.useFakeTimers();
    try {
      let settled = false;
      const wiping = clearAllLocalData(makeClient()).then((result) => {
        settled = true;
        return result;
      });
      for (let i = 0; i < 30 && !settled; i++) {
        await jest.advanceTimersByTimeAsync(5_000);
      }
      expect(settled).toBe(true);
      const result = await wiping;
      expect(result.ok).toBe(false);
      expect(result.errors.join(' ')).toMatch(/cached images/i);
      // The rest of the wipe still completed behind the timed-out clear.
      expect(result.cacheCleared).toBe(true);
    } finally {
      jest.useRealTimers();
      spy.mockRestore();
    }
  });
});
