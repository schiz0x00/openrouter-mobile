/**
 * The persisted slice of the query cache holds public data and nothing else.
 *
 * The allow-list is the privacy contract: the Settings copy says account data
 * is kept in memory, so the one thing these tests must never let through is a
 * balance, a key list or a roster reaching the dehydrated state.
 */

import { QueryClient } from '@tanstack/query-core';
import { dehydrate } from '@tanstack/react-query';

import { queryKeys } from '../../../hooks/queryKeys';
import { isPersistedPublicQuery } from '../queryCache';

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
  // collect the seeded query before the 1.5s debounce fires (the fake clock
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

    await jest.advanceTimersByTimeAsync(1_500);
    expect(fs.writeAsStringAsync).toHaveBeenCalledTimes(1);
    const stored = JSON.parse(fs.__store.get('file:///docs/or.queryCache.v1.json') ?? '{}') as {
      state: { queries: { queryKey: unknown }[] };
    };
    expect(stored.state.queries).toHaveLength(1);
    stop();
  });

  it('a persist:deferred query still persists, off the commit frame', async () => {
    const { qc, fs } = freshQueryCache();
    const client = persistClient();
    client.getQueryCache().build(client, {
      queryKey: queryKeys.models(),
      meta: { persist: 'deferred' },
    });
    const stop = qc.persistPublicQueryCache(client);

    client.setQueryData(queryKeys.models(), [{ id: 'openai/gpt' }]);
    expect(fs.writeAsStringAsync).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1_500);
    // The deferred write yields one macrotask past the debounce before
    // serializing; step the clock over that yield.
    await jest.advanceTimersByTimeAsync(1);
    expect(fs.writeAsStringAsync).toHaveBeenCalledTimes(1);
    stop();
  });

  it('clear cancels the armed write and suppresses every later write this process', async () => {
    const { qc, fs } = freshQueryCache();
    const client = persistClient();
    const stop = qc.persistPublicQueryCache(client);

    client.setQueryData(queryKeys.models(), [{ id: 'openai/gpt' }]);
    await qc.clearPublicQueryCache();
    expect(fs.deleteAsync).toHaveBeenCalledTimes(1);

    // The debounce armed before the wipe must not fire the write after it.
    await jest.advanceTimersByTimeAsync(3_000);
    expect(fs.writeAsStringAsync).not.toHaveBeenCalled();

    // Nor may a fresh catalog success after the wipe resurrect the file.
    client.setQueryData(queryKeys.models(), [{ id: 'openai/gpt-again' }]);
    await jest.advanceTimersByTimeAsync(3_000);
    expect(fs.writeAsStringAsync).not.toHaveBeenCalled();
    expect(fs.__store.size).toBe(0);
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
    await jest.advanceTimersByTimeAsync(1_500);
    expect(fs.writeAsStringAsync).toHaveBeenCalledTimes(1);
    expect(writeEntered).toBe(true);

    const clearing = qc.clearPublicQueryCache();
    // Delete is gated on the write landing first — never the other way round.
    await Promise.resolve();
    expect(fs.deleteAsync).not.toHaveBeenCalled();

    releaseWrite();
    await clearing;
    expect(order).toEqual(['write', 'delete']);
    expect(fs.__store.has('file:///docs/or.queryCache.v1.json')).toBe(false);
    stop();
  });
});
