/**
 * "Delete all local data" — after this runs, nothing derived from the
 * connected account is on the device. Seeds every surface, wipes, then
 * reads each surface back through the app's own accessors.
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
 * The mocks expose their backing Maps: asserting against the raw store
 * proves bytes were deleted, not merely made unreadable.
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
 * The shared mock must expose `multiRemove` (the pinned 2.x bulk-delete name).
 */
if (typeof asyncStorageMock.multiRemove !== 'function') {
  asyncStorageMock.multiRemove = async (keys: string[]) => {
    for (const key of keys) asyncStorageMock.__store.delete(key);
  };
}

const clipMock = Clipboard as unknown as {
  __state: { current: string };
  getStringAsync: jest.Mock;
};
const getItemAsyncMock = (SecureStore as unknown as { getItemAsync: jest.Mock }).getItemAsync;

/** Advances fake 5s deadlines until `isSettled` flips (bounded). */
async function advanceUntilSettled(isSettled: () => boolean): Promise<void> {
  for (let i = 0; i < 30 && !isSettled(); i++) {
    await jest.advanceTimersByTimeAsync(5_000);
  }
  expect(isSettled()).toBe(true);
}

function rawStores() {
  return { secure: secureStoreMock.__store, async: asyncStorageMock.__store };
}

const openClients: QueryClient[] = [];

/**
 * `gcTime: 0` keeps real QueryClient GC timers from outliving the test;
 * collecting clients in afterEach lets the suite exit cleanly.
 */
function makeClient() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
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
  // A wipe launches from the foreground UI, so the app is active and an
  // empty clipboard reads as conclusively replaced, not inconclusive.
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

    // The secret is gone from the keychain and every accessor.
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
    // Exactly the seeded keys (coordination keys are never counted).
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

    // Still running at delete time, resolving to account data: cancelling
    // first stops that response repopulating the cleared cache.
    let release: (value: { balance: number }) => void = () => {};
    client.setQueryData(['credits'], undefined);
    const inFlight = client
      .fetchQuery({
        queryKey: ['credits'],
        queryFn: () => new Promise<{ balance: number }>((resolve) => (release = resolve)),
      })
      .catch(() => undefined);

    const result = await clearAllLocalData(client);

    // The report is the count cancellation could have applied to, not a
    // claim that each entry was in flight.
    expect(result.queriesInCacheAtStart).toBe(1);
    expect(client.getQueryCache().getAll()).toHaveLength(0);

    // The response arrives late, as a real one would. It must change nothing.
    release({ balance: 99 });
    await inFlight;
    expect(client.getQueryCache().getAll()).toHaveLength(0);
    expect(client.getQueryData(['credits'])).toBeUndefined();
  });

  it('waits for a pending mutation to settle before clearing the cache', async () => {
    // A mid-flight mutation can setQueryData from onSuccess: settle pending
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
     * Minimal mutation-cache double: flips pending->settled, with
     * `subscribeMode` present/absent/throws and an optional settle-on-subscribe.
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
        // A real clear() empties the mutation cache; mirror that here.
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

      // The evented wait reads nothing until the cache actually signals.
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
    // Synchrony lets `budgetWriteGuard` drop its poll: abort must land
    // before the retry loop fires. Asserted without awaiting the wipe.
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
    // Both claims must land before the wipe's first await settles (the
    // stub's cancelQueries hangs until released below).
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
    // A write landing during the settle (after the baseline inventory)
    // must still be swept: the sweep re-enumerates and unions.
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
    // Claim before the wipe, wipe claims after: the pre-wipe token no
    // longer reads current, stopping a pre-wipe connect/verify resuming.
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
    // Nothing was stored, so nothing is reported removed.
    expect(result.storageKeysRemoved).toEqual([]);
  });

  it('reports only the keys that were actually present', async () => {
    // One enumerated key present, the rest absent: report only that one.
    const { async: asyncStorage } = rawStores();
    asyncStorage.set(PERSISTED_STORAGE_KEYS[0]!, '{\"tier\":\"regular\"}');

    const result = await clearAllLocalData(makeClient());

    expect(result.storageKeysRemoved).toEqual([PERSISTED_STORAGE_KEYS[0]]);
  });

  it('sweeps the cross-tab coordination keys without counting them as removed', async () => {
    // Coordination keys are swept but never counted: the caller's follow-up
    // disconnect rewrites them after this sweep. PERSISTED_STORAGE_KEYS lists
    // them, and the stale copies present here must still be deleted.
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
    // A truthful delete removes this app's keys only.
    const { async: asyncStorage } = rawStores();
    asyncStorage.set('third-party.library.key', 'not ours');

    await clearAllLocalData(makeClient());

    expect(asyncStorage.get('third-party.library.key')).toBe('not ours');
  });

  it('reports failure instead of claiming a clean sweep', async () => {
    // A throwing keychain must surface as an error (the delete is retried
    // once, so failure is reported only when both attempts refuse).
    secureStoreMock.deleteItemAsync
      .mockRejectedValueOnce(new Error('keychain locked'))
      .mockRejectedValueOnce(new Error('keychain locked'));

    const result = await clearAllLocalData(makeClient());

    expect(result.ok).toBe(false);
    expect(result.keychainCleared).toBe(false);
    expect(result.errors.join(' ')).toMatch(/secure store/i);
    // The other surfaces are still wiped, even though one of them failed.
    expect(result.cacheCleared).toBe(true);
    expect(result.storageKeysRemoved).toEqual([]);
  });

  it('keeps native failure reasons out of the user-facing errors', async () => {
    // errors[] renders verbatim in Settings: native reasons (file URIs etc.)
    // must not leak into the sentence the user reads.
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
     * Drives a wipe whose store calls settle only when fake 5s deadlines fire.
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
      await advanceUntilSettled(() => settled);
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
        // Only the verified key is counted; absent fallbacks are not.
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
      // A wedged native write holds the vault queue: the wipe's clear is
      // bounded at enqueue, resolves `keychainCleared: false`, and completes.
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
        // Enqueue the wedged save; its caller deadline elapses, the queue tail waits.
        const saving = saveCredential(RAW_KEY, PROFILE);
        const savingAssertion = expect(saving).rejects.toThrow(/timed out/i);
        await jest.advanceTimersByTimeAsync(5_000);
        await savingAssertion;

        let settled = false;
        const wiping = clearAllLocalData(makeClient()).then((result) => {
          settled = true;
          return result;
        });
        // Each advance fires the next 5s deadline the wipe reaches.
        await advanceUntilSettled(() => settled);
        const result = await wiping;

        expect(result.ok).toBe(false);
        expect(result.keychainCleared).toBe(false);
        expect(result.errors).toContain(
          'The secure store refused the delete. The key may still be on this device.'
        );
        // The rest of the wipe still completed behind the bounded clear.
        expect(result.cacheCleared).toBe(true);
        // The clear never started, so the entry is honestly still there.
        expect(secure.has('or.credential.v1')).toBe(true);
      } finally {
        jest.useRealTimers();
        if (originalSetItem) setItemAsync.mockImplementation(originalSetItem);
        // Release the wedged write so the queue drains for later tests.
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
    const clip = clipMock;
    clip.__state.current = RAW_KEY;
    rememberCopiedSecret(RAW_KEY);
    const result = await clearAllLocalData(new QueryClient());
    expect(result.errors.join(' ')).not.toMatch(/clipboard/i);
    expect(clip.__state.current).toBe('');
    resetClipboardSecretRegistry();
  });

  it('reports failure when the clipboard read keeps failing', async () => {
    const clip = clipMock;
    clip.__state.current = RAW_KEY;
    rememberCopiedSecret(RAW_KEY);
    clip.getStringAsync.mockRejectedValueOnce(new Error('clipboard busy'));
    const result = await clearAllLocalData(new QueryClient());
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/clipboard/i);
    // Either sweep failing is reported, even though the second clears it.
    expect(clip.__state.current).toBe('');
    clip.getStringAsync.mockResolvedValue(RAW_KEY);
    resetClipboardSecretRegistry();
  });

  it('compare-clears a prior-process copy of the connected key even with an empty registry', async () => {
    // No registry entry exists for a prior-process copy: capture the
    // connected secret before the delete and compare-clear against it.
    await saveCredential(RAW_KEY, PROFILE);
    const clip = clipMock;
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
    const clip = clipMock;
    clip.__state.current = RAW_KEY;
    resetClipboardSecretRegistry();
    // The rejection lands on the after-capture compare read, which fails
    // and restores the registration — the copy remains, reported.
    clip.getStringAsync.mockRejectedValueOnce(new Error('clipboard busy'));
    const result = await clearAllLocalData(makeClient());
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/clipboard/i);
    expect(clip.__state.current).toBe(RAW_KEY);
    clip.getStringAsync.mockResolvedValue(RAW_KEY);
    resetClipboardSecretRegistry();
  });

  it('clears a live pasted (secondary) secret before registering the captured connected secret', async () => {
    // A pasted secondary secret sits in the clipboard: sweep before
    // registering the captured secret replaces that slot, then sweep again.
    await saveCredential(RAW_KEY, PROFILE);
    const PASTED_KEY = 'sk-or-v1-ccccccccccccccccdddddddddddddddd';
    const clip = clipMock;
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
    // First read throws, the retry succeeds and returns the secret.
    const { secure } = rawStores();
    await clearCredential(); // drop any mirror a previous test left behind
    secure.set('or.credential.v1', RAW_KEY);
    const getItemAsync = getItemAsyncMock;
    getItemAsync.mockRejectedValueOnce(new Error('keystore busy'));
    const clip = clipMock;
    clip.__state.current = RAW_KEY;
    resetClipboardSecretRegistry();
    const result = await clearAllLocalData(makeClient());
    expect(result.ok).toBe(true);
    expect(result.errors.join(' ')).not.toMatch(/clipboard/i);
    expect(clip.__state.current).toBe('');
    resetClipboardSecretRegistry();
  });

  it('reports the clipboard as not cleared when the credential capture fails twice', async () => {
    // Both capture reads threw: inconclusive, not absence. No sweep could
    // compare against the connected key, so the failure must be reported.
    const { secure } = rawStores();
    await clearCredential(); // drop any mirror a previous test left behind
    secure.set('or.credential.v1', RAW_KEY);
    const getItemAsync = getItemAsyncMock;
    getItemAsync
      .mockRejectedValueOnce(new Error('keystore busy'))
      .mockRejectedValueOnce(new Error('keystore busy'));
    const clip = clipMock;
    clip.__state.current = RAW_KEY;
    resetClipboardSecretRegistry();
    const result = await clearAllLocalData(makeClient());
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/clipboard/i);
    expect(clip.__state.current).toBe(RAW_KEY);
    resetClipboardSecretRegistry();
  });

  it('does not report a clipboard failure when the capture fails twice but the pre-capture sweep matched-and-blanked a registered secret', async () => {
    // The pre-capture sweep matched-and-blanked a registered secret, so the
    // clipboard is provably blank and the failed capture must not report failure.
    const { secure } = rawStores();
    await clearCredential(); // drop any mirror a previous test left behind
    secure.set('or.credential.v1', RAW_KEY);
    const getItemAsync = getItemAsyncMock;
    getItemAsync
      .mockRejectedValueOnce(new Error('keystore busy'))
      .mockRejectedValueOnce(new Error('keystore busy'));
    const clip = clipMock;
    clip.__state.current = RAW_KEY;
    resetClipboardSecretRegistry();
    rememberCopiedSecretSecondary(RAW_KEY);
    const result = await clearAllLocalData(makeClient());
    expect(result.errors.join(' ')).not.toMatch(/clipboard/i);
    expect(clip.__state.current).toBe('');
    resetClipboardSecretRegistry();
  });

  it('drops the persisted clipboard comparator even when the clipboard clear fails', async () => {
    // The persisted comparator is credential-derived data at rest: drop it
    // regardless of the clipboard outcome (failure still reported).
    const clip = clipMock;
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
      // Let any fire-and-forget comparator persist land, then seed it.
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
    // The loaded set describes the caches cleared in the same step.
    markLoaded('https://example.test/logo.png');
    const epochBefore = loadedEpoch();
    const result = await clearAllLocalData(makeClient());
    expect(result.errors.join(' ')).not.toMatch(/cached images/i);
    expect(LOADED_URIS.has('https://example.test/logo.png')).toBe(false);
    expect(loadedEpoch()).toBe(epochBefore + 1);
  });

  it('does not hang when a native image-cache clear never settles: the 5s deadline reports the partial failure', async () => {
    // expo-image clears race the same 5s deadline: a wedged clear must
    // report the partial failure, not hang Delete-all.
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
      await advanceUntilSettled(() => settled);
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
