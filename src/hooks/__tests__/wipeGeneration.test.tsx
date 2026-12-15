/**
 * The wipe-generation guard: a mutation pending past the wipe's 2s settle
 * bound must not resurrect rows when it settles after the clear. Real
 * timers (the bound is a real poll); the post-wipe control proves the
 * guard does not block legitimate writes.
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
  // Generous gcTime (not 0, which would collect unobserved seeds on the
  // next tick); the afterEach below unmounts every client created.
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
  // Unmount before clearing: clearing first orphans queries whose later
  // unmount reschedules unreachable gc timers.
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

function seedKeyRows(client: QueryClient, epoch: number) {
  const listKey = queryKeys.apiKeys('management', epoch);
  const oneKey = queryKeys.apiKey('hash_1', 'management', epoch);
  client.setQueryData(listKey, [{ hash: 'hash_1', name: 'Before' }]);
  client.setQueryData(oneKey, { hash: 'hash_1', name: 'Before' });
  return { listKey, oneKey };
}

describe('wipe-generation guard', () => {
  it('does not resurrect key rows when an update settles after the wipe settle bound', async () => {
    const epoch = useCredentialStore.getState().epoch;
    const client = makeClient();
    const { listKey, oneKey } = seedKeyRows(client, epoch);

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

    // Wipe waits its bounded 2s, reports the pending mutation, clears anyway.
    const wipeResult = await clearAllLocalData(client);
    expect(wipeResult.ok).toBe(false);
    expect(wipeResult.errors.join(' ')).toMatch(/still finishing/i);
    expect(client.getQueryCache().getAll()).toHaveLength(0);

    // Settling after the clear must not resurrect rows (onSuccess/onSettled).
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

    // Failure after the clear must not restore the optimistic list.
    pending.reject(new Error('network down'));
    await act(async () => {
      await mutating;
    });
    await flush();

    expect(client.getQueryCache().getAll()).toHaveLength(0);
    expect(client.getQueryData(key)).toBeUndefined();
  }, 20_000);

  it('still writes cache data for a mutation started after the wipe', async () => {
    // Positive control: a post-wipe mutation captures the new generation.
    const epoch = useCredentialStore.getState().epoch;
    const client = makeClient();
    const wipeResult = await clearAllLocalData(client);
    expect(wipeResult.ok).toBe(true);

    const { listKey, oneKey } = seedKeyRows(client, epoch);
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
