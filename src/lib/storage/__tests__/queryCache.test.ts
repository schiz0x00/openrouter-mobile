/**
 * The persisted slice of the query cache holds public data and nothing else.
 *
 * The allow-list is the privacy contract: the Settings copy says account data
 * is kept in memory, so the one thing these tests must never let through is a
 * balance, a key list or a roster reaching the dehydrated state.
 */

import { QueryClient, type Query } from '@tanstack/query-core';
import { dehydrate } from '@tanstack/react-query';
import { AppState, InteractionManager } from 'react-native';

import { queryKeys } from '../../../hooks/queryKeys';
import {
  FILE_OP_TIMEOUT_MS,
  isPersistedPublicQuery,
  PUBLIC_QUERY_CACHE_FILE,
  PUBLIC_QUERY_CACHE_FILES,
  PERSIST_MAX_DEFERRAL_MS,
  RESTORE_VALIDATION_CHUNK_ROWS,
  WRITE_DEBOUNCE_MS,
} from '../queryCache';

const MODELS_URI = `file:///docs/${PUBLIC_QUERY_CACHE_FILES.models}`;
const PROVIDERS_URI = `file:///docs/${PUBLIC_QUERY_CACHE_FILES.providers}`;
const LEGACY_URI = `file:///docs/${PUBLIC_QUERY_CACHE_FILE}`;

/** Spies installed by a test; restored by the top-level `afterEach` below. */
const activeSpies: { mockRestore: () => unknown }[] = [];

/**
 * Holds `runAfterInteractions` callbacks instead of running them, so a test
 * can prove a deferred write waits for interactions (and flushes at the
 * bounded deferral, or on background) rather than on a fixed timer.
 */
function holdInteractions() {
  const queued: (() => void)[] = [];
  const cancels: jest.Mock[] = [];
  const spy = jest.spyOn(InteractionManager, 'runAfterInteractions').mockImplementation((task) => {
    queued.push(typeof task === 'function' ? task : () => {});
    const cancel = jest.fn();
    cancels.push(cancel);
    return {
      cancel,
      then: () => Promise.resolve(undefined),
    } as unknown as ReturnType<typeof InteractionManager.runAfterInteractions>;
  });
  activeSpies.push(spy);
  return {
    spy,
    cancels,
    release() {
      for (const callback of queued.splice(0)) callback();
    },
  };
}

/** Captures the `AppState` listener the persister registers, to fire it manually. */
function captureAppState() {
  const registrations: { callback: (state: string) => void }[] = [];
  const spy = jest.spyOn(AppState, 'addEventListener').mockImplementation(((
    _event: string,
    callback: (state: string) => void
  ) => {
    registrations.push({ callback });
    return { remove: jest.fn() };
  }) as typeof AppState.addEventListener);
  activeSpies.push(spy);
  return {
    fire(state: string) {
      for (const registration of registrations) registration.callback(state);
    },
  };
}

// A controllable in-memory filesystem. The module-scope suppression flag in
// `queryCache` is process-lifetime by design, so the persist tests below run
// against *isolated* module instances (fresh suppress/timer/writing state)
// rather than the statically imported one.
jest.mock('expo-file-system/legacy', () => {
  const store = new Map<string, string>();
  return {
    __store: store,
    documentDirectory: 'file:///docs/',
    readAsStringAsync: jest.fn(async (uri: string) => {
      const value = store.get(uri);
      if (value === undefined) throw new Error('no file');
      return value;
    }),
    writeAsStringAsync: jest.fn(async (uri: string, data: string) => {
      store.set(uri, data);
    }),
    deleteAsync: jest.fn(async (uri: string) => {
      store.delete(uri);
    }),
  };
});

const openClients: QueryClient[] = [];
afterEach(() => {
  for (const spy of activeSpies.splice(0)) spy.mockRestore();
  for (const client of openClients.splice(0)) client.clear();
});

function clientWith(entries: { key: readonly unknown[]; data: unknown }[]): QueryClient {
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } });
  openClients.push(client);
  for (const entry of entries) client.setQueryData(entry.key, entry.data);
  return client;
}

describe('isPersistedPublicQuery', () => {
  it('keeps the model catalog and the provider icons', () => {
    const client = clientWith([
      { key: queryKeys.models(), data: [{ id: 'openai/gpt' }] },
      { key: queryKeys.providerIcons(), data: [{ slug: 'openai' }] },
    ]);
    const kept = dehydrate(client, { shouldDehydrateQuery: isPersistedPublicQuery }).queries.map(
      (q) => q.queryKey
    );
    expect(kept).toEqual(expect.arrayContaining([queryKeys.models(), queryKeys.providerIcons()]));
    expect(kept).toHaveLength(2);
  });

  it('never keeps anything credential-scoped', () => {
    const client = clientWith([
      { key: queryKeys.models(), data: [] },
      { key: queryKeys.keyInfo('management', 1), data: { usage: 1 } },
      { key: queryKeys.credits('management', 1), data: { total_credits: 20 } },
      { key: queryKeys.apiKeys('management', 1), data: [{ hash: 'h' }] },
      { key: queryKeys.organizationMembers('management', 1), data: [{ email: 'a@b' }] },
      { key: queryKeys.analytics('management', '7d:day', '{}', 1), data: { rows: [] } },
      { key: queryKeys.userModels('management', 1), data: [] },
      { key: queryKeys.generation('gen-1', 1), data: {} },
      { key: ['byok', 'management', 1], data: { data: [] } },
      { key: ['workspaces', 'management', 1], data: [] },
    ]);
    const kept = dehydrate(client, { shouldDehydrateQuery: isPersistedPublicQuery }).queries.map(
      (q) => q.queryKey
    );
    expect(kept).toEqual([queryKeys.models()]);
  });

  it('does not keep a query that has not succeeded', () => {
    const client = clientWith([]);
    // A failed catalog read has nothing worth storing.
    client.getQueryCache().build(client, { queryKey: queryKeys.models() });
    expect(dehydrate(client, { shouldDehydrateQuery: isPersistedPublicQuery }).queries).toEqual([]);
  });
});

/* ------------------------------------------- persist / clear coordination -- */

type QueryCacheModule = typeof import('../queryCache');
type FileSystemMock = {
  __store: Map<string, string>;
  writeAsStringAsync: jest.Mock;
  deleteAsync: jest.Mock;
  readAsStringAsync: jest.Mock;
};

/**
 * A fresh `queryCache` module (fresh module-scope suppression state) against
 * a fresh fake filesystem, per test.
 */
function freshQueryCache(): { qc: QueryCacheModule; fs: FileSystemMock } {
  const out = {} as { qc: QueryCacheModule; fs: FileSystemMock };
  jest.isolateModules(() => {
    out.qc = require('../queryCache') as QueryCacheModule;
    out.fs = require('expo-file-system/legacy') as FileSystemMock;
  });
  // The `queryCache` module is genuinely fresh under isolation, but the
  // mocked filesystem module is shared — reset its history and defaults so
  // call-count assertions measure this test only.
  out.fs.__store.clear();
  out.fs.writeAsStringAsync.mockReset();
  out.fs.writeAsStringAsync.mockImplementation(async (uri: string, data: string) => {
    out.fs.__store.set(uri, data);
  });
  out.fs.deleteAsync.mockReset();
  out.fs.deleteAsync.mockImplementation(async (uri: string) => {
    out.fs.__store.delete(uri);
  });
  out.fs.readAsStringAsync.mockReset();
  out.fs.readAsStringAsync.mockImplementation(async (uri: string) => {
    const value = out.fs.__store.get(uri);
    if (value === undefined) throw new Error('no file');
    return value;
  });
  return out;
}

function persistClient(): QueryClient {
  // A long gcTime, unlike the predicate tests above: `gcTime: 0` would
  // collect the seeded query before the debounce fires (the fake clock
  // advances straight past its collection timer), dehydrating an empty cache.
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: 60_000 } } });
  openClients.push(client);
  return client;
}

describe('persistPublicQueryCache + clearPublicQueryCache', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it('persists a successful catalog read after the debounce, never synchronously', async () => {
    const { qc, fs } = freshQueryCache();
    const client = persistClient();
    const stop = qc.persistPublicQueryCache(client);

    client.setQueryData(queryKeys.models(), [{ id: 'openai/gpt' }]);
    expect(fs.writeAsStringAsync).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(WRITE_DEBOUNCE_MS);
    expect(fs.writeAsStringAsync).toHaveBeenCalledTimes(1);
    expect(fs.writeAsStringAsync).toHaveBeenCalledWith(MODELS_URI, expect.any(String));
    const stored = JSON.parse(fs.__store.get(MODELS_URI) ?? '{}') as {
      state: { queries: { queryKey: unknown }[] };
    };
    expect(stored.state.queries).toHaveLength(1);
    stop();
  });

  it('a persist:deferred query still persists, but only after interactions finish', async () => {
    const { qc, fs } = freshQueryCache();
    const held = holdInteractions();
    const client = persistClient();
    client.getQueryCache().build(client, {
      queryKey: queryKeys.models(),
      meta: { persist: 'deferred' },
    });
    const stop = qc.persistPublicQueryCache(client);

    client.setQueryData(queryKeys.models(), [{ id: 'openai/gpt' }]);
    expect(fs.writeAsStringAsync).not.toHaveBeenCalled();

    // Past the coalescing debounce the write must be queued behind the
    // running interactions — not fired on a fixed timer, however long the
    // old 1.5s delay was.
    await jest.advanceTimersByTimeAsync(WRITE_DEBOUNCE_MS);
    expect(held.spy).toHaveBeenCalledTimes(1);
    expect(fs.writeAsStringAsync).not.toHaveBeenCalled();

    held.release();
    await jest.advanceTimersByTimeAsync(1);
    expect(fs.writeAsStringAsync).toHaveBeenCalledTimes(1);
    expect(fs.writeAsStringAsync).toHaveBeenCalledWith(MODELS_URI, expect.any(String));
    stop();
  });

  it('a providers-only success writes only the providers file, never the catalog', async () => {
    const { qc, fs } = freshQueryCache();
    const client = persistClient();
    // Seeded before subscribing, so no catalog success is pending: the
    // providers event that follows is the only flush trigger.
    client.setQueryData(queryKeys.models(), [{ id: 'openai/gpt' }]);
    const stop = qc.persistPublicQueryCache(client);

    client.setQueryData(queryKeys.providerIcons(), [{ slug: 'openai' }]);
    await jest.advanceTimersByTimeAsync(WRITE_DEBOUNCE_MS);

    expect(fs.writeAsStringAsync).toHaveBeenCalledTimes(1);
    expect(fs.writeAsStringAsync).toHaveBeenCalledWith(PROVIDERS_URI, expect.any(String));
    expect(fs.__store.has(MODELS_URI)).toBe(false);
    const stored = JSON.parse(fs.__store.get(PROVIDERS_URI) ?? '{}') as {
      state: { queries: { queryKey: unknown }[] };
    };
    expect(stored.state.queries.map((q) => q.queryKey)).toEqual([queryKeys.providerIcons()]);
    stop();
  });

  it('a providers change after the catalog was written leaves the catalog file untouched', async () => {
    const { qc, fs } = freshQueryCache();
    const client = persistClient();
    const stop = qc.persistPublicQueryCache(client);

    client.setQueryData(queryKeys.models(), [{ id: 'openai/gpt' }]);
    await jest.advanceTimersByTimeAsync(WRITE_DEBOUNCE_MS);
    expect(fs.writeAsStringAsync).toHaveBeenCalledTimes(1);
    const catalogPayload = fs.__store.get(MODELS_URI);

    client.setQueryData(queryKeys.providerIcons(), [{ slug: 'openai' }]);
    await jest.advanceTimersByTimeAsync(WRITE_DEBOUNCE_MS);

    expect(fs.writeAsStringAsync).toHaveBeenCalledTimes(2);
    expect(fs.writeAsStringAsync).toHaveBeenLastCalledWith(PROVIDERS_URI, expect.any(String));
    // Byte-identical: the megabyte catalog was not re-serialised for a
    // small providers change.
    expect(fs.__store.get(MODELS_URI)).toBe(catalogPayload);
    stop();
  });

  it('a providers event cannot downgrade a deferred catalog write (OR semantics)', async () => {
    const { qc, fs } = freshQueryCache();
    const held = holdInteractions();
    const client = persistClient();
    client.getQueryCache().build(client, {
      queryKey: queryKeys.models(),
      meta: { persist: 'deferred' },
    });
    const stop = qc.persistPublicQueryCache(client);

    // Catalog first (deferred), then a plain providers success in the same
    // burst. The old code assigned the flag per event, so the providers
    // event silently undeferred the pending catalog write.
    client.setQueryData(queryKeys.models(), [{ id: 'openai/gpt' }]);
    client.setQueryData(queryKeys.providerIcons(), [{ slug: 'openai' }]);

    await jest.advanceTimersByTimeAsync(WRITE_DEBOUNCE_MS);
    expect(held.spy).toHaveBeenCalledTimes(1);
    expect(fs.writeAsStringAsync).not.toHaveBeenCalled();

    held.release();
    await jest.advanceTimersByTimeAsync(1);
    const writtenUris = fs.writeAsStringAsync.mock.calls.map(([uri]) => uri).sort();
    expect(writtenUris).toEqual([MODELS_URI, PROVIDERS_URI].sort());
    stop();
  });

  it('a deferred write held by endless interactions flushes at the bounded deferral', async () => {
    const { qc, fs } = freshQueryCache();
    const held = holdInteractions();
    const client = persistClient();
    client.getQueryCache().build(client, {
      queryKey: queryKeys.models(),
      meta: { persist: 'deferred' },
    });
    const stop = qc.persistPublicQueryCache(client);

    client.setQueryData(queryKeys.models(), [{ id: 'openai/gpt' }]);
    await jest.advanceTimersByTimeAsync(WRITE_DEBOUNCE_MS);
    expect(fs.writeAsStringAsync).not.toHaveBeenCalled();

    // Interactions never finish (continuous scroll): the bounded timer
    // flushes anyway instead of deferring forever.
    await jest.advanceTimersByTimeAsync(PERSIST_MAX_DEFERRAL_MS);
    expect(fs.writeAsStringAsync).toHaveBeenCalledTimes(1);
    expect(fs.writeAsStringAsync).toHaveBeenCalledWith(MODELS_URI, expect.any(String));
    expect(held.cancels[0]).toHaveBeenCalled();
    stop();
  });

  it('a pending write flushes immediately when the app backgrounds', async () => {
    const { qc, fs } = freshQueryCache();
    const held = holdInteractions();
    const appState = captureAppState();
    const client = persistClient();
    client.getQueryCache().build(client, {
      queryKey: queryKeys.models(),
      meta: { persist: 'deferred' },
    });
    const stop = qc.persistPublicQueryCache(client);

    client.setQueryData(queryKeys.models(), [{ id: 'openai/gpt' }]);
    await jest.advanceTimersByTimeAsync(WRITE_DEBOUNCE_MS);
    expect(fs.writeAsStringAsync).not.toHaveBeenCalled();

    // No interaction release, no timer advance: backgrounding alone lands
    // the held write (and cancels the queued interaction callback).
    appState.fire('background');
    await jest.advanceTimersByTimeAsync(1);
    expect(fs.writeAsStringAsync).toHaveBeenCalledTimes(1);
    expect(fs.writeAsStringAsync).toHaveBeenCalledWith(MODELS_URI, expect.any(String));
    expect(held.cancels[0]).toHaveBeenCalled();
    stop();
  });

  it('skips the serialisation when the bucket is unchanged since the last write', async () => {
    const { qc, fs } = freshQueryCache();
    const client = persistClient();
    const stop = qc.persistPublicQueryCache(client);
    const data = [{ id: 'openai/gpt' }];

    client.setQueryData(queryKeys.models(), data);
    const firstUpdatedAt = client.getQueryState(queryKeys.models())?.dataUpdatedAt;
    if (typeof firstUpdatedAt !== 'number') throw new Error('expected a success timestamp');
    await jest.advanceTimersByTimeAsync(WRITE_DEBOUNCE_MS);
    expect(fs.writeAsStringAsync).toHaveBeenCalledTimes(1);

    // A duplicate success notification for the same data at the same
    // `dataUpdatedAt` (rewind the fake clock to that instant): the
    // fingerprint still matches, so no second dehydrate/stringify/write.
    jest.setSystemTime(firstUpdatedAt);
    client.setQueryData(queryKeys.models(), data);
    await jest.advanceTimersByTimeAsync(WRITE_DEBOUNCE_MS);
    expect(fs.writeAsStringAsync).toHaveBeenCalledTimes(1);
    stop();
  });

  it('evicts the fingerprint when the query leaves the cache, instead of retaining the catalog', async () => {
    const { qc, fs } = freshQueryCache();
    const client = persistClient();
    const stop = qc.persistPublicQueryCache(client);
    const data = [{ id: 'openai/gpt' }];

    client.setQueryData(queryKeys.models(), data);
    const firstUpdatedAt = client.getQueryState(queryKeys.models())?.dataUpdatedAt;
    if (typeof firstUpdatedAt !== 'number') throw new Error('expected a success timestamp');
    await jest.advanceTimersByTimeAsync(WRITE_DEBOUNCE_MS);
    expect(fs.writeAsStringAsync).toHaveBeenCalledTimes(1);

    // A credential swap drops the whole QueryClient; `clear()` emits a
    // `removed` event per query, which must evict the fingerprint (the only
    // other strong reference to the full catalog) rather than leaving it
    // resident until some later flush replaces it.
    client.clear();

    // Re-seed the identical reference at the identical timestamp: had the
    // fingerprint survived, this flush would fingerprint-match and skip the
    // write. Evicted, it writes again.
    jest.setSystemTime(firstUpdatedAt);
    client.setQueryData(queryKeys.models(), data);
    await jest.advanceTimersByTimeAsync(WRITE_DEBOUNCE_MS);
    expect(fs.writeAsStringAsync).toHaveBeenCalledTimes(2);
    stop();
  });

  it('a write in flight when the cache clears does not resurrect the evicted fingerprint', async () => {
    const { qc, fs } = freshQueryCache();
    const client = persistClient();
    let releaseWrite!: () => void;
    let writeEntered = false;
    fs.writeAsStringAsync.mockImplementationOnce(async (uri: string, data: string) => {
      writeEntered = true;
      await new Promise<void>((resolve) => {
        releaseWrite = resolve;
      });
      fs.__store.set(uri, data);
    });
    const stop = qc.persistPublicQueryCache(client);
    const data = [{ id: 'openai/gpt' }];

    client.setQueryData(queryKeys.models(), data);
    const firstUpdatedAt = client.getQueryState(queryKeys.models())?.dataUpdatedAt;
    if (typeof firstUpdatedAt !== 'number') throw new Error('expected a success timestamp');
    await jest.advanceTimersByTimeAsync(WRITE_DEBOUNCE_MS);
    expect(writeEntered).toBe(true);
    expect(fs.writeAsStringAsync).toHaveBeenCalledTimes(1);

    // The clear lands while the write is still on disk; its promise then
    // resolves. The generation captured at flush time no longer matches, so
    // the late assignment must not bring the fingerprint (and the catalog
    // reference) back.
    client.clear();
    releaseWrite();
    await jest.advanceTimersByTimeAsync(1);

    jest.setSystemTime(firstUpdatedAt);
    client.setQueryData(queryKeys.models(), data);
    await jest.advanceTimersByTimeAsync(WRITE_DEBOUNCE_MS);
    expect(fs.writeAsStringAsync).toHaveBeenCalledTimes(2);
    stop();
  });

  it('clear cancels the armed write and suppresses every later write this process', async () => {
    const { qc, fs } = freshQueryCache();
    const client = persistClient();
    const stop = qc.persistPublicQueryCache(client);
    // Pre-existing files from an earlier session: the legacy single file
    // and both bucket files must all go.
    for (const uri of [LEGACY_URI, MODELS_URI, PROVIDERS_URI]) fs.__store.set(uri, '{}');

    client.setQueryData(queryKeys.models(), [{ id: 'openai/gpt' }]);
    await qc.clearPublicQueryCache();
    expect(fs.deleteAsync).toHaveBeenCalledTimes(3);
    expect(fs.__store.size).toBe(0);

    // The schedule armed before the wipe must not fire the write after it.
    await jest.advanceTimersByTimeAsync(3_000);
    expect(fs.writeAsStringAsync).not.toHaveBeenCalled();

    // Nor may a fresh catalog success after the wipe resurrect the files.
    client.setQueryData(queryKeys.models(), [{ id: 'openai/gpt-again' }]);
    await jest.advanceTimersByTimeAsync(3_000);
    expect(fs.writeAsStringAsync).not.toHaveBeenCalled();
    expect(fs.__store.size).toBe(0);
    stop();
  });

  it('clearPersistSuppressed re-enables persistence after a wipe (the reconnect path)', async () => {
    const { qc, fs } = freshQueryCache();
    const client = persistClient();
    const stop = qc.persistPublicQueryCache(client);

    client.setQueryData(queryKeys.models(), [{ id: 'openai/gpt' }]);
    await qc.clearPublicQueryCache();
    fs.writeAsStringAsync.mockClear();

    // A fresh catalog success after the wipe still resurrects nothing...
    client.setQueryData(queryKeys.models(), [{ id: 'openai/gpt-again' }]);
    await jest.advanceTimersByTimeAsync(3_000);
    expect(fs.writeAsStringAsync).not.toHaveBeenCalled();

    // ...until an explicit reconnect clears the suppression (the vault's
    // saveCredential does this), after which the next success persists.
    qc.clearPersistSuppressed();
    client.setQueryData(queryKeys.models(), [{ id: 'openai/gpt-reconnected' }]);
    await jest.advanceTimersByTimeAsync(WRITE_DEBOUNCE_MS);
    expect(fs.writeAsStringAsync).toHaveBeenCalledWith(MODELS_URI, expect.any(String));
    stop();
  });

  it('clear awaits the in-flight write chain before deleting', async () => {
    const { qc, fs } = freshQueryCache();
    const client = persistClient();
    const order: string[] = [];
    let releaseWrite!: () => void;
    let writeEntered = false;
    fs.writeAsStringAsync.mockImplementationOnce(async (uri: string, data: string) => {
      writeEntered = true;
      await new Promise<void>((resolve) => {
        releaseWrite = resolve;
      });
      fs.__store.set(uri, data);
      order.push('write');
    });
    fs.deleteAsync.mockImplementation(async (uri: string) => {
      fs.__store.delete(uri);
      order.push('delete');
    });

    const stop = qc.persistPublicQueryCache(client);
    client.setQueryData(queryKeys.models(), [{ id: 'openai/gpt' }]);
    await jest.advanceTimersByTimeAsync(WRITE_DEBOUNCE_MS);
    expect(fs.writeAsStringAsync).toHaveBeenCalledTimes(1);
    expect(writeEntered).toBe(true);

    const clearing = qc.clearPublicQueryCache();
    // Delete is gated on the write landing first — never the other way round.
    await Promise.resolve();
    expect(fs.deleteAsync).not.toHaveBeenCalled();

    releaseWrite();
    await clearing;
    // One write landed first; then every stored file (legacy + both
    // buckets) was deleted.
    expect(order).toEqual(['write', 'delete', 'delete', 'delete']);
    expect(fs.__store.has(MODELS_URI)).toBe(false);
    stop();
  });

  it('a timed-out write holds the chain tail until it settles, so the older payload cannot overwrite the newer one', async () => {
    const { qc, fs } = freshQueryCache();
    const client = persistClient();
    let releaseWrite!: () => void;
    let writeEntered = false;
    fs.writeAsStringAsync.mockImplementationOnce(async (uri: string, data: string) => {
      writeEntered = true;
      await new Promise<void>((resolve) => {
        releaseWrite = resolve;
      });
      fs.__store.set(uri, data);
    });
    const stop = qc.persistPublicQueryCache(client);
    client.setQueryData(queryKeys.models(), [{ id: 'openai/gpt' }]);
    await jest.advanceTimersByTimeAsync(WRITE_DEBOUNCE_MS);
    expect(writeEntered).toBe(true);

    // The deadline passes for the reporting race, but the chain tail waits
    // on the raw native write: a newer success queued now must not invoke
    // its write while the abandoned older one is still in flight, or the
    // older payload landing late would overwrite the newer file.
    await jest.advanceTimersByTimeAsync(FILE_OP_TIMEOUT_MS);
    client.setQueryData(queryKeys.models(), [{ id: 'openai/gpt-2' }]);
    await jest.advanceTimersByTimeAsync(WRITE_DEBOUNCE_MS);
    expect(fs.writeAsStringAsync).toHaveBeenCalledTimes(1);
    expect(fs.__store.has(MODELS_URI)).toBe(false);

    // The stranded write settles; only then does the chain advance and the
    // newer payload write — last, so it is what stays on disk.
    releaseWrite();
    await jest.advanceTimersByTimeAsync(1);
    expect(fs.writeAsStringAsync).toHaveBeenCalledTimes(2);
    const stored = JSON.parse(fs.__store.get(MODELS_URI) ?? '{}') as {
      state: { queries: { state: { data: { id: string }[] } }[] };
    };
    expect(stored.state.queries[0]?.state.data.map((m) => m.id)).toEqual(['openai/gpt-2']);
    stop();
  });

  it('a timed-out write records no fingerprint, so the next flush retries it', async () => {
    const { qc, fs } = freshQueryCache();
    const client = persistClient();
    let releaseWrite!: () => void;
    fs.writeAsStringAsync.mockImplementationOnce(async (uri: string, data: string) => {
      await new Promise<void>((resolve) => {
        releaseWrite = resolve;
      });
      fs.__store.set(uri, data);
    });
    const stop = qc.persistPublicQueryCache(client);
    const data = [{ id: 'openai/gpt' }];
    client.setQueryData(queryKeys.models(), data);
    const firstUpdatedAt = client.getQueryState(queryKeys.models())?.dataUpdatedAt;
    if (typeof firstUpdatedAt !== 'number') throw new Error('expected a success timestamp');
    await jest.advanceTimersByTimeAsync(WRITE_DEBOUNCE_MS);
    expect(fs.writeAsStringAsync).toHaveBeenCalledTimes(1);

    // The write misses its deadline but still lands when released. Because
    // the deadline governs fingerprint recording, the landed bytes are not
    // marked done...
    await jest.advanceTimersByTimeAsync(FILE_OP_TIMEOUT_MS);
    releaseWrite();
    await jest.advanceTimersByTimeAsync(1);

    // ...so re-notifying the identical data at the identical timestamp
    // writes again instead of fingerprint-matching and skipping.
    jest.setSystemTime(firstUpdatedAt);
    client.setQueryData(queryKeys.models(), data);
    await jest.advanceTimersByTimeAsync(WRITE_DEBOUNCE_MS);
    expect(fs.writeAsStringAsync).toHaveBeenCalledTimes(2);
    stop();
  });

  it('clear times out a stranded write, still deletes in the foreground, then re-deletes behind it', async () => {
    const { qc, fs } = freshQueryCache();
    const client = persistClient();
    for (const uri of [LEGACY_URI, MODELS_URI, PROVIDERS_URI]) fs.__store.set(uri, '{}');
    let releaseWrite!: () => void;
    let writeEntered = false;
    fs.writeAsStringAsync.mockImplementationOnce(async (uri: string, data: string) => {
      writeEntered = true;
      await new Promise<void>((resolve) => {
        releaseWrite = resolve;
      });
      fs.__store.set(uri, data);
    });
    const stop = qc.persistPublicQueryCache(client);
    client.setQueryData(queryKeys.models(), [{ id: 'openai/gpt' }]);
    await jest.advanceTimersByTimeAsync(WRITE_DEBOUNCE_MS);
    expect(writeEntered).toBe(true);

    const assertion = expect(qc.clearPublicQueryCache()).rejects.toThrow(/timed out/);
    await jest.advanceTimersByTimeAsync(FILE_OP_TIMEOUT_MS);
    // The wipe reports the timeout (its partial-failure line) instead of
    // hanging, but every foreground delete was still attempted.
    await assertion;
    expect(fs.deleteAsync).toHaveBeenCalledTimes(3);
    expect(fs.__store.size).toBe(0);

    // The stranded native write finally lands and resurrects the bucket
    // file; the background follow-up chained behind it removes it again.
    releaseWrite();
    for (let i = 0; i < 5; i += 1) {
      for (let j = 0; j < 20; j += 1) await Promise.resolve();
      await jest.advanceTimersByTimeAsync(0);
    }
    expect(fs.__store.has(MODELS_URI)).toBe(false);
    expect(fs.deleteAsync.mock.calls.length).toBeGreaterThan(3);
    stop();
  });

  it("a wipe's follow-up delete does not erase the reconnected session's freshly persisted catalog", async () => {
    const { qc, fs } = freshQueryCache();
    const client = persistClient();
    for (const uri of [LEGACY_URI, MODELS_URI, PROVIDERS_URI]) fs.__store.set(uri, '{}');
    let releaseWrite!: () => void;
    let writeEntered = false;
    fs.writeAsStringAsync.mockImplementationOnce(async (uri: string, data: string) => {
      writeEntered = true;
      await new Promise<void>((resolve) => {
        releaseWrite = resolve;
      });
      fs.__store.set(uri, data);
    });
    const stop = qc.persistPublicQueryCache(client);
    client.setQueryData(queryKeys.models(), [{ id: 'openai/gpt-old' }]);
    await jest.advanceTimersByTimeAsync(WRITE_DEBOUNCE_MS);
    expect(writeEntered).toBe(true);

    // The wipe times out behind the stranded write: foreground deletes run,
    // the timeout is reported, and a follow-up delete is chained behind
    // the stranded write to remove whatever it resurrects.
    const assertion = expect(qc.clearPublicQueryCache()).rejects.toThrow(/timed out/);
    await jest.advanceTimersByTimeAsync(FILE_OP_TIMEOUT_MS);
    await assertion;
    expect(fs.deleteAsync).toHaveBeenCalledTimes(3);
    expect(fs.__store.size).toBe(0);

    // Same-process reconnect before the stranded write lands: suppression
    // lifts and the fresh catalog queues its write behind the stranded one.
    qc.clearPersistSuppressed();
    client.setQueryData(queryKeys.models(), [{ id: 'openai/gpt-new' }]);
    await jest.advanceTimersByTimeAsync(WRITE_DEBOUNCE_MS);
    expect(fs.writeAsStringAsync).toHaveBeenCalledTimes(1);

    // The stranded write lands, the chain advances, and the reconnected
    // session's catalog reaches disk (recording its fingerprint, so no
    // later flush would rewrite it if the follow-up deleted it).
    releaseWrite();
    for (let i = 0; i < 5; i += 1) {
      for (let j = 0; j < 20; j += 1) await Promise.resolve();
      await jest.advanceTimersByTimeAsync(0);
    }
    expect(fs.writeAsStringAsync).toHaveBeenCalledTimes(2);
    // The wipe's generation moved at the reconnect, so its follow-up aborted
    // before deleting: no further deletes, and the new catalog survives.
    expect(fs.deleteAsync).toHaveBeenCalledTimes(3);
    expect(fs.__store.get(MODELS_URI)).toContain('gpt-new');
    stop();
  });

  it('clear rejects instead of hanging when a delete never settles', async () => {
    const { qc, fs } = freshQueryCache();
    fs.deleteAsync.mockImplementation(() => new Promise<never>(() => {}));
    const assertion = expect(qc.clearPublicQueryCache()).rejects.toThrow(/timed out/);
    await jest.advanceTimersByTimeAsync(FILE_OP_TIMEOUT_MS);
    await assertion;
    // Every delete was attempted; each raced its own deadline.
    expect(fs.deleteAsync).toHaveBeenCalledTimes(3);
  });
});

/* ------------------------------------------------------- restore paths -- */

describe('restorePublicQueryCache', () => {
  function storedPayload(
    source: QueryClient,
    shouldDehydrateQuery: (query: Pick<Query, 'queryKey' | 'state'>) => boolean,
    savedAt = Date.now()
  ): string {
    return JSON.stringify({
      version: 1,
      savedAt,
      state: dehydrate(source, { shouldDehydrateQuery }),
    });
  }

  it('restores the per-bucket files', async () => {
    const { qc, fs } = freshQueryCache();
    const source = clientWith([
      { key: queryKeys.models(), data: [{ id: 'openai/gpt' }] },
      { key: queryKeys.providerIcons(), data: [{ slug: 'openai' }] },
    ]);
    fs.__store.set(
      MODELS_URI,
      storedPayload(source, (q) => q.queryKey[0] === 'models')
    );
    fs.__store.set(
      PROVIDERS_URI,
      storedPayload(source, (q) => q.queryKey[0] === 'providers')
    );

    const target = clientWith([]);
    await expect(qc.restorePublicQueryCache(target)).resolves.toBe(true);
    expect(target.getQueryData(queryKeys.models())).toEqual([
      expect.objectContaining({ id: 'openai/gpt' }),
    ]);
    expect(target.getQueryData(queryKeys.providerIcons())).toEqual([{ slug: 'openai' }]);
  });

  it('falls back to the legacy single file and migrates (deletes) it', async () => {
    const { qc, fs } = freshQueryCache();
    const source = clientWith([
      { key: queryKeys.models(), data: [{ id: 'openai/gpt' }] },
      { key: queryKeys.providerIcons(), data: [{ slug: 'openai' }] },
    ]);
    fs.__store.set(LEGACY_URI, storedPayload(source, isPersistedPublicQuery));

    const target = clientWith([]);
    await expect(qc.restorePublicQueryCache(target)).resolves.toBe(true);
    expect(target.getQueryData(queryKeys.models())).toEqual([
      expect.objectContaining({ id: 'openai/gpt' }),
    ]);
    expect(target.getQueryData(queryKeys.providerIcons())).toEqual([{ slug: 'openai' }]);
    // Migrated: the legacy file is gone so it can never shadow a bucket file.
    expect(fs.__store.has(LEGACY_URI)).toBe(false);
    expect(fs.deleteAsync).toHaveBeenCalledWith(LEGACY_URI, { idempotent: true });
  });

  it('ignores a stale bucket file instead of hydrating it', async () => {
    const { qc, fs } = freshQueryCache();
    const source = clientWith([{ key: queryKeys.models(), data: [{ id: 'openai/gpt' }] }]);
    const weekMs = 7 * 24 * 60 * 60 * 1000;
    fs.__store.set(
      MODELS_URI,
      storedPayload(source, (q) => q.queryKey[0] === 'models', Date.now() - weekMs - 1)
    );

    const target = clientWith([]);
    await expect(qc.restorePublicQueryCache(target)).resolves.toBe(false);
    expect(target.getQueryData(queryKeys.models())).toBeUndefined();
  });

  /** Lets pending `readAsStringAsync` continuations run so a restore reaches its deferral point. */
  async function flushMicrotasks(times = 20): Promise<void> {
    for (let i = 0; i < times; i += 1) await Promise.resolve();
  }

  it('does not hydrate credential-shaped keys crafted into a stored file', async () => {
    const { qc, fs } = freshQueryCache();
    const source = clientWith([
      { key: queryKeys.models(), data: [{ id: 'openai/gpt' }] },
      { key: queryKeys.credits('management', 1), data: { total_credits: 20 } },
      { key: queryKeys.userModels('management', 1), data: [{ id: 'mine/gpt' }] },
      { key: queryKeys.providerIcons(), data: [{ slug: 'openai' }] },
      { key: ['providers', 'public'], data: [{ slug: 'openai' }] },
      { key: ['providers', 'management', 1], data: { secret: true } },
    ]);
    // One hostile payload in both bucket files: the write allow-list would
    // never have produced it, so restore must filter it again on the way in.
    const hostile = storedPayload(source, () => true);
    fs.__store.set(MODELS_URI, hostile);
    fs.__store.set(PROVIDERS_URI, hostile);

    const target = clientWith([]);
    await expect(qc.restorePublicQueryCache(target)).resolves.toBe(true);
    expect(target.getQueryData(queryKeys.models())).toEqual([
      expect.objectContaining({ id: 'openai/gpt' }),
    ]);
    expect(target.getQueryData(queryKeys.providerIcons())).toEqual([{ slug: 'openai' }]);
    expect(target.getQueryData(['providers', 'public'])).toEqual([{ slug: 'openai' }]);
    expect(target.getQueryData(queryKeys.credits('management', 1))).toBeUndefined();
    expect(target.getQueryData(queryKeys.userModels('management', 1))).toBeUndefined();
    expect(target.getQueryData(['providers', 'management', 1])).toBeUndefined();
  });

  it('rejects a bucket file whose savedAt is far in the future', async () => {
    const { qc, fs } = freshQueryCache();
    const source = clientWith([{ key: queryKeys.models(), data: [{ id: 'openai/gpt' }] }]);
    fs.__store.set(
      MODELS_URI,
      storedPayload(source, (q) => q.queryKey[0] === 'models', Date.now() + 60 * 60_000)
    );

    const target = clientWith([]);
    await expect(qc.restorePublicQueryCache(target)).resolves.toBe(false);
    expect(target.getQueryData(queryKeys.models())).toBeUndefined();
  });

  it('drops a query whose dataUpdatedAt is far in the future instead of pinning it fresh', async () => {
    const { qc, fs } = freshQueryCache();
    const source = clientWith([{ key: queryKeys.models(), data: [{ id: 'openai/gpt' }] }]);
    const payload = JSON.parse(storedPayload(source, (q) => q.queryKey[0] === 'models')) as {
      state: { queries: { state: { dataUpdatedAt: number } }[] };
    };
    const firstQuery = payload.state.queries[0];
    if (!firstQuery) throw new Error('expected one stored query');
    firstQuery.state.dataUpdatedAt = Date.now() + 60 * 60_000;
    fs.__store.set(MODELS_URI, JSON.stringify(payload));

    const target = clientWith([]);
    await expect(qc.restorePublicQueryCache(target)).resolves.toBe(false);
    expect(target.getQueryData(queryKeys.models())).toBeUndefined();
  });

  it('deletes a leftover legacy file once a bucket file has restored', async () => {
    const { qc, fs } = freshQueryCache();
    const source = clientWith([{ key: queryKeys.models(), data: [{ id: 'openai/gpt' }] }]);
    const payload = storedPayload(source, (q) => q.queryKey[0] === 'models');
    fs.__store.set(MODELS_URI, payload);
    fs.__store.set(LEGACY_URI, payload);

    const target = clientWith([]);
    await expect(qc.restorePublicQueryCache(target)).resolves.toBe(true);
    expect(fs.__store.has(LEGACY_URI)).toBe(false);
    expect(fs.deleteAsync).toHaveBeenCalledWith(LEGACY_URI, { idempotent: true });
  });

  it('writes the migrated bucket files before deleting the legacy file', async () => {
    const { qc, fs } = freshQueryCache();
    const source = clientWith([
      { key: queryKeys.models(), data: [{ id: 'openai/gpt' }] },
      { key: queryKeys.providerIcons(), data: [{ slug: 'openai' }] },
    ]);
    fs.__store.set(LEGACY_URI, storedPayload(source, isPersistedPublicQuery));

    const target = clientWith([]);
    await expect(qc.restorePublicQueryCache(target)).resolves.toBe(true);
    expect(fs.__store.has(MODELS_URI)).toBe(true);
    expect(fs.__store.has(PROVIDERS_URI)).toBe(true);
    expect(fs.__store.has(LEGACY_URI)).toBe(false);
    const firstWrite = fs.writeAsStringAsync.mock.invocationCallOrder[0] ?? Number.MAX_SAFE_INTEGER;
    const legacyDelete = fs.deleteAsync.mock.invocationCallOrder[0] ?? -1;
    expect(firstWrite).toBeLessThan(legacyDelete);
  });

  it('keeps the legacy file when the migration bucket write fails', async () => {
    const { qc, fs } = freshQueryCache();
    const source = clientWith([{ key: queryKeys.models(), data: [{ id: 'openai/gpt' }] }]);
    fs.__store.set(LEGACY_URI, storedPayload(source, isPersistedPublicQuery));
    fs.writeAsStringAsync.mockRejectedValue(new Error('disk full'));

    const target = clientWith([]);
    // The catalog still hydrates in memory for this launch…
    await expect(qc.restorePublicQueryCache(target)).resolves.toBe(true);
    expect(target.getQueryData(queryKeys.models())).toEqual([
      expect.objectContaining({ id: 'openai/gpt' }),
    ]);
    // …but the fallback survives, so the next launch can retry the migration
    // instead of cold-downloading a catalog that was right there.
    expect(fs.__store.has(LEGACY_URI)).toBe(true);
    expect(fs.__store.has(MODELS_URI)).toBe(false);
  });

  it('defers parse + hydrate behind running interactions', async () => {
    const { qc, fs } = freshQueryCache();
    const held = holdInteractions();
    const source = clientWith([{ key: queryKeys.models(), data: [{ id: 'openai/gpt' }] }]);
    fs.__store.set(
      MODELS_URI,
      storedPayload(source, (q) => q.queryKey[0] === 'models')
    );

    const target = clientWith([]);
    const restoring = qc.restorePublicQueryCache(target);
    await flushMicrotasks();
    expect(held.spy).toHaveBeenCalled();
    expect(target.getQueryData(queryKeys.models())).toBeUndefined();

    held.release();
    await expect(restoring).resolves.toBe(true);
    expect(target.getQueryData(queryKeys.models())).toEqual([
      expect.objectContaining({ id: 'openai/gpt' }),
    ]);
  });

  it('hydrates at the bounded deferral when interactions never finish', async () => {
    jest.useFakeTimers();
    try {
      const { qc, fs } = freshQueryCache();
      const held = holdInteractions();
      const source = clientWith([{ key: queryKeys.models(), data: [{ id: 'openai/gpt' }] }]);
      fs.__store.set(
        MODELS_URI,
        storedPayload(source, (q) => q.queryKey[0] === 'models')
      );

      const target = persistClient();
      const restoring = qc.restorePublicQueryCache(target);
      await flushMicrotasks();
      expect(target.getQueryData(queryKeys.models())).toBeUndefined();

      await jest.advanceTimersByTimeAsync(PERSIST_MAX_DEFERRAL_MS);
      await expect(restoring).resolves.toBe(true);
      expect(target.getQueryData(queryKeys.models())).toEqual([
        expect.objectContaining({ id: 'openai/gpt' }),
      ]);
      expect(held.cancels[0]).toHaveBeenCalled();
    } finally {
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  it('a wipe landing while the restore read is in flight wins over the hydrate', async () => {
    const { qc, fs } = freshQueryCache();
    const held = holdInteractions();
    const source = clientWith([{ key: queryKeys.models(), data: [{ id: 'openai/gpt' }] }]);
    fs.__store.set(
      MODELS_URI,
      storedPayload(source, (q) => q.queryKey[0] === 'models')
    );

    const target = clientWith([]);
    const restoring = qc.restorePublicQueryCache(target);
    await flushMicrotasks();
    expect(held.spy).toHaveBeenCalled();

    await qc.clearPublicQueryCache();
    held.release();
    await expect(restoring).resolves.toBe(false);
    expect(target.getQueryData(queryKeys.models())).toBeUndefined();
    expect(fs.__store.has(MODELS_URI)).toBe(false);
  });

  it('revalidates restored rows: malformed catalog rows drop, good rows survive', async () => {
    const { qc, fs } = freshQueryCache();
    const source = clientWith([
      {
        key: queryKeys.models(),
        data: [null, { id: 123 }, { id: 'openai/gpt' }, 'junk'],
      },
    ]);
    fs.__store.set(
      MODELS_URI,
      storedPayload(source, (q) => q.queryKey[0] === 'models')
    );

    const target = clientWith([]);
    await expect(qc.restorePublicQueryCache(target)).resolves.toBe(true);
    const restored = target.getQueryData(queryKeys.models()) as { id: unknown }[];
    expect(restored.map((m) => m.id)).toEqual(['openai/gpt']);
  });

  it('drops a bucket whose catalog envelope is not an array instead of hydrating it', async () => {
    const { qc, fs } = freshQueryCache();
    const source = clientWith([{ key: queryKeys.models(), data: {} }]);
    fs.__store.set(
      MODELS_URI,
      storedPayload(source, (q) => q.queryKey[0] === 'models')
    );

    const target = clientWith([]);
    await expect(qc.restorePublicQueryCache(target)).resolves.toBe(false);
    expect(target.getQueryData(queryKeys.models())).toBeUndefined();
  });

  it('normalises a negative stored price and wrong-typed containers instead of rendering -$1,000,000', async () => {
    const { qc, fs } = freshQueryCache();
    const source = clientWith([
      {
        key: queryKeys.models(),
        data: [
          {
            id: 'openai/gpt',
            architecture: { input_modalities: 'text', output_modalities: [1, 'text'] },
            pricing: {
              prompt: -1,
              completion: '0.5',
              overrides: [{ utc_days: 5, prompt: 1 }],
            },
          },
        ],
      },
    ]);
    fs.__store.set(
      MODELS_URI,
      storedPayload(source, (q) => q.queryKey[0] === 'models')
    );

    const target = clientWith([]);
    await expect(qc.restorePublicQueryCache(target)).resolves.toBe(true);
    const restored = target.getQueryData(queryKeys.models()) as [
      {
        pricing: {
          prompt: unknown;
          completion: unknown;
          overrides: { utc_days: unknown }[] | null;
        } | null;
        architecture: { input_modalities: unknown; output_modalities: unknown } | null;
      },
    ];
    expect(restored).toHaveLength(1);
    expect(restored[0]?.pricing?.prompt).toBeNull();
    expect(restored[0]?.pricing?.completion).toBe(0.5);
    expect(restored[0]?.pricing?.overrides?.[0]?.utc_days).toBeNull();
    expect(restored[0]?.architecture?.input_modalities).toBeNull();
    expect(restored[0]?.architecture?.output_modalities).toEqual(['text']);
  });

  it('revalidates provider rows: non-string slugs and names drop alone', async () => {
    const { qc, fs } = freshQueryCache();
    const source = clientWith([
      {
        key: queryKeys.providerIcons(),
        data: [{ slug: 42 }, { slug: 'openai', displayName: { name: 'x' } }, { slug: 'anthropic' }],
      },
      { key: ['providers', 'public'], data: [{ slug: { bad: true } }, { slug: 'openai' }] },
    ]);
    fs.__store.set(
      PROVIDERS_URI,
      storedPayload(source, (q) => q.queryKey[0] === 'providers')
    );

    const target = clientWith([]);
    await expect(qc.restorePublicQueryCache(target)).resolves.toBe(true);
    expect(
      (target.getQueryData(queryKeys.providerIcons()) as { slug: unknown }[]).map((p) => p.slug)
    ).toEqual(['anthropic']);
    expect(
      (target.getQueryData(['providers', 'public']) as { slug: unknown }[]).map((p) => p.slug)
    ).toEqual(['openai']);
  });

  it('chunked restore: a large catalog revalidates across slices, a fully-invalid slice drops alone', async () => {
    const { qc, fs } = freshQueryCache();
    // Slice 0 (50 rows): one malformed row, then valid rows. Slice 1: every
    // row malformed — under `isolateRows` a slice parse fails only when all
    // its rows fail, so this slice contributes nothing without failing the
    // whole catalog. Slice 2: valid rows again. The survivors must match
    // the whole-payload parse exactly, in order.
    const chunk = RESTORE_VALIDATION_CHUNK_ROWS;
    const rows: unknown[] = [null];
    for (let i = 0; i < chunk - 1; i += 1) rows.push({ id: `openai/v${i}` });
    for (let i = 0; i < chunk; i += 1) rows.push({ id: 42 });
    for (let i = chunk - 1; i < chunk + 9; i += 1) rows.push({ id: `openai/v${i}` });
    const source = clientWith([{ key: queryKeys.models(), data: rows }]);
    fs.__store.set(
      MODELS_URI,
      storedPayload(source, (q) => q.queryKey[0] === 'models')
    );

    const target = clientWith([]);
    await expect(qc.restorePublicQueryCache(target)).resolves.toBe(true);
    const restored = target.getQueryData(queryKeys.models()) as { id: string }[];
    expect(restored.map((m) => m.id)).toEqual(
      Array.from({ length: chunk + 9 }, (_unused, i) => `openai/v${i}`)
    );
  });

  it('a wipe landing during chunked validation wins over the hydrate', async () => {
    jest.useFakeTimers();
    try {
      const { qc, fs } = freshQueryCache();
      const held = holdInteractions();
      const rows = Array.from({ length: RESTORE_VALIDATION_CHUNK_ROWS * 3 }, (_unused, i) => ({
        id: `openai/v${i}`,
      }));
      const source = clientWith([{ key: queryKeys.models(), data: rows }]);
      fs.__store.set(
        MODELS_URI,
        storedPayload(source, (q) => q.queryKey[0] === 'models')
      );

      const target = clientWith([]);
      const restoring = qc.restorePublicQueryCache(target);
      await flushMicrotasks();
      expect(held.spy).toHaveBeenCalled();

      // Interactions finish: parse + first slice run, then validation waits
      // on a macrotask yield. The wipe lands inside that window.
      held.release();
      await qc.clearPublicQueryCache();

      await jest.advanceTimersByTimeAsync(1_000);
      await expect(restoring).resolves.toBe(false);
      expect(target.getQueryData(queryKeys.models())).toBeUndefined();
    } finally {
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  it('does not hydrate a restored query that is not a success payload', async () => {
    const { qc, fs } = freshQueryCache();
    const source = clientWith([{ key: queryKeys.models(), data: [{ id: 'openai/gpt' }] }]);
    const payload = JSON.parse(storedPayload(source, (q) => q.queryKey[0] === 'models')) as {
      state: { queries: { state: { status: string } }[] };
    };
    const firstQuery = payload.state.queries[0];
    if (!firstQuery) throw new Error('expected one stored query');
    firstQuery.state.status = 'pending';
    fs.__store.set(MODELS_URI, JSON.stringify(payload));

    const target = clientWith([]);
    await expect(qc.restorePublicQueryCache(target)).resolves.toBe(false);
    expect(target.getQueryData(queryKeys.models())).toBeUndefined();
  });
});
