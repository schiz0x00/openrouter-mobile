/**
 * The wipe-generation guard on optimistic mutations.
 *
 * `clearAllLocalData` waits a bounded 2s for in-flight mutations to settle
 * before clearing the cache. A mutation still pending at that bound lands its
 * `onSuccess`/`onError` *after* the clear, and without the generation guard
 * those handlers write account rows straight back into the emptied cache —
 * the exact resurrection the wipe exists to prevent. These tests hold a
 * mutation open past the bound, run the real wipe, and only then settle it.
 *
 * Real timers on purpose: the bound is a real 2s poll in `clearAll.ts`, so
 * each past-the-bound test takes ~2s. The positive control (a mutation
 * started *after* a wipe) settles immediately and proves the guard does not
 * block legitimate post-wipe writes.
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook } from '@testing-library/react-native';
import React from 'react';

jest.mock('expo-router', () => ({
  useIsFocused: jest.fn(() => true),
}));

/* eslint-disable import/first -- the mock above must register before the imports below resolve `expo-router` */
import * as openrouter from '../../lib/api/openrouter';
import { clearAllLocalData } from '../../lib/storage/clearAll';
import { useCredentialStore } from '../../state/credential';
import { queryKeys, useAssignKeys, useUpdateApiKey } from '../queries';
/* eslint-enable import/first */

const mockedOpenrouter = openrouter as jest.Mocked<typeof openrouter>;

function wrapper(client: QueryClient) {
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
}

const openClients: QueryClient[] = [];

function makeClient(): QueryClient {
  // A generous `gcTime`, *not* 0: the seeded entries have no observers, so a
  // zero gcTime collects them on the next tick — before the optimistic write
  // the test asserts on. The timers this leaves behind are stopped by the
  // `afterEach` below, which unmounts every client the test created (the
  // same pattern as `clearAll.test.ts`).
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 60_000 },
      mutations: { retry: false, gcTime: 60_000 },
    },
  });
  openClients.push(client);
  return client;
}

afterEach(async () => {
  // Unmount *before* clearing, explicitly: this hook can run ahead of the
  // setup's cleanup `afterEach`, and clearing first destroys the queries
  // while their observers are still mounted — the unmount that follows
  // then reschedules a gc timer on each orphaned query, which no later
  // clear can reach because it is no longer in the cache. That orphaned
  // 60s timer is what kept this suite's worker alive past teardown.
  await cleanup();
  while (openClients.length > 0) {
    const client = openClients.pop();
    client?.clear();
    client?.unmount();
  }
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** One macrotask turn, so an `onMutate` has run before the next assertion. */
async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('wipe-generation guard', () => {
  it('does not resurrect key rows when an update settles after the wipe settle bound', async () => {
    const epoch = useCredentialStore.getState().epoch;
    const listKey = queryKeys.apiKeys('management', epoch);
    const oneKey = queryKeys.apiKey('hash_1', 'management', epoch);
    const client = makeClient();
    const original = { hash: 'hash_1', name: 'Before' };
    client.setQueryData(listKey, [original]);
    client.setQueryData(oneKey, original);

    const pending = deferred<never>();
    mockedOpenrouter.updateApiKey.mockImplementation(() => pending.promise);

    const { result } = await renderHook(() => useUpdateApiKey('management'), {
      wrapper: wrapper(client),
    });
    let mutating!: Promise<unknown>;
    await act(async () => {
      mutating = result.current
        .mutateAsync({ hash: 'hash_1', input: { name: 'After' } as never })
        .catch(() => undefined);
    });
    await flush();
    // The optimistic edit is in the cache before the wipe starts.
    expect(client.getQueryData(listKey)).toEqual([{ hash: 'hash_1', name: 'After' }]);

    // The wipe bumps the generation and waits its bounded 2s for this
    // mutation; the mutation is still pending, so the wipe reports it and
    // clears the cache anyway.
    const wipeResult = await clearAllLocalData(client);
    expect(wipeResult.ok).toBe(false);
    expect(wipeResult.errors.join(' ')).toMatch(/still finishing/i);
    expect(client.getQueryCache().getAll()).toHaveLength(0);

    // The mutation settles *after* the bound and after the clear. Its
    // `onSuccess` must not write the server record back, and its
    // `onSettled` must not invalidate anything back into existence.
    pending.resolve({ hash: 'hash_1', name: 'After' } as never);
    await act(async () => {
      await mutating;
    });
    await flush();

    expect(client.getQueryCache().getAll()).toHaveLength(0);
    expect(client.getQueryData(listKey)).toBeUndefined();
    expect(client.getQueryData(oneKey)).toBeUndefined();
  }, 20_000);

  it('does not resurrect an assignment list when the mutation fails after the wipe settle bound', async () => {
    const epoch = useCredentialStore.getState().epoch;
    const key = queryKeys.guardrailAssignments('management', 'gr_1', epoch);
    const client = makeClient();
    client.setQueryData(key, { data: [], totalCount: 0 });

    const pending = deferred<never>();
    mockedOpenrouter.assignKeysToGuardrail.mockImplementation(() => pending.promise);

    const { result } = await renderHook(() => useAssignKeys('management'), {
      wrapper: wrapper(client),
    });
    let mutating!: Promise<unknown>;
    await act(async () => {
      mutating = result.current
        .mutateAsync({ guardrailId: 'gr_1', ids: ['hash_1'] })
        .catch(() => undefined);
    });
    await flush();
    // The optimistic assignment row is in the cache before the wipe starts.
    expect(client.getQueryData<{ data: unknown[] }>(key)?.data).toHaveLength(1);

    const wipeResult = await clearAllLocalData(client);
    expect(wipeResult.ok).toBe(false);
    expect(client.getQueryCache().getAll()).toHaveLength(0);

    // The failure lands after the bound and after the clear. The optimistic
    // restore in `onError` must not write the pre-edit list back.
    pending.reject(new Error('network down'));
    await act(async () => {
      await mutating;
    });
    await flush();

    expect(client.getQueryCache().getAll()).toHaveLength(0);
    expect(client.getQueryData(key)).toBeUndefined();
  }, 20_000);

  it('still writes cache data for a mutation started after the wipe', async () => {
    // Positive control: the guard compares generations, it does not disable
    // mutations. A mutation that starts after the wipe captures the new
    // generation and must settle exactly as it did before the guard existed.
    const epoch = useCredentialStore.getState().epoch;
    const listKey = queryKeys.apiKeys('management', epoch);
    const oneKey = queryKeys.apiKey('hash_1', 'management', epoch);
    const client = makeClient();
    const wipeResult = await clearAllLocalData(client);
    expect(wipeResult.ok).toBe(true);

    client.setQueryData(listKey, [{ hash: 'hash_1', name: 'Before' }]);
    client.setQueryData(oneKey, { hash: 'hash_1', name: 'Before' });
    mockedOpenrouter.updateApiKey.mockResolvedValue({
      hash: 'hash_1',
      name: 'After',
    } as never);

    const { result } = await renderHook(() => useUpdateApiKey('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await result.current.mutateAsync({ hash: 'hash_1', input: { name: 'After' } as never });
    });

    expect(client.getQueryData(oneKey)).toEqual({ hash: 'hash_1', name: 'After' });
    expect(client.getQueryData(listKey)).toEqual([{ hash: 'hash_1', name: 'After' }]);
  });
});
