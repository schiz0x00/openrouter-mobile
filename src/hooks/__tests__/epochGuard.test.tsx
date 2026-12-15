/**
 * Credential-epoch guard on optimistic mutations: a mutation still in
 * flight when the credential swaps must not write the previous account's
 * optimistic snapshot or server record under the new account's epoch keys.
 * Also pins bulk assignment-count folding (no full collection refetch on
 * assignment writes/deletion).
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react-native';
import React from 'react';

jest.mock('expo-router', () => ({
  useIsFocused: jest.fn(() => true),
}));

/* eslint-disable import/first -- the mock above must register before the imports below resolve `expo-router` */
import * as openrouter from '../../lib/api/openrouter';
import { useCredentialStore } from '../../state/credential';
import {
  guardrailMemberAssignmentsKey,
  queryKeys,
  settleOrPaused,
  useAssignKeys,
  useAssignMembers,
  useUnassignMembers,
  useDeleteGuardrail,
  useUpdateApiKey,
  useUpdateByokCredential,
  useUpdateGuardrail,
} from '../queries';
/* eslint-enable import/first */

const mockedOpenrouter = openrouter as jest.Mocked<typeof openrouter>;

const EPOCH_BEFORE = 41;
const EPOCH_AFTER = 42;

function wrapper(client: QueryClient) {
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
}

const openClients: QueryClient[] = [];

function makeClient(): QueryClient {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 60_000 },
      mutations: { retry: false, gcTime: 60_000 },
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

/** Simulates a disconnect/connect credential swap mid-flight. */
async function swapEpoch() {
  await act(async () => {
    useCredentialStore.setState({ epoch: EPOCH_AFTER });
  });
}

/** Swaps the epoch, settles the in-flight mutation, and flushes. */
async function settleAfterSwap(mutating: Promise<unknown>, settle: () => void) {
  await swapEpoch();
  settle();
  await act(async () => {
    await mutating;
  });
  await flush();
}

function invalidateCallsWith(client: QueryClient, queryKey: readonly unknown[]) {
  const spy = client.invalidateQueries as unknown as jest.Mock;
  return spy.mock.calls.filter(
    (call) => JSON.stringify(call[0]?.queryKey) === JSON.stringify(queryKey)
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  useCredentialStore.setState({ epoch: EPOCH_BEFORE, status: 'connected' });
});

describe('useUpdateApiKey across a credential swap', () => {
  it('does not write the old account’s server record under the new epoch on success', async () => {
    const listBefore = queryKeys.apiKeys('management', EPOCH_BEFORE);
    const oneBefore = queryKeys.apiKey('hash_1', 'management', EPOCH_BEFORE);
    const listAfter = queryKeys.apiKeys('management', EPOCH_AFTER);
    const oneAfter = queryKeys.apiKey('hash_1', 'management', EPOCH_AFTER);
    const client = makeClient();
    const original = { hash: 'hash_1', name: 'Before' };
    client.setQueryData(listBefore, [original]);
    client.setQueryData(oneBefore, original);

    const pending = deferred<never>();
    mockedOpenrouter.updateApiKey.mockImplementation(() => pending.promise);

    const { result } = await renderHook(() => useUpdateApiKey('management'), {
      wrapper: wrapper(client),
    });
    let mutating!: Promise<unknown>;
    await act(async () => {
      mutating = result.current
        .mutateAsync({ hash: 'hash_1', input: { name: 'Optimistic' } as never })
        .catch(() => undefined);
    });
    await flush();
    expect(client.getQueryData(listBefore)).toEqual([{ hash: 'hash_1', name: 'Optimistic' }]);

    await settleAfterSwap(mutating, () =>
      pending.resolve({ hash: 'hash_1', name: 'ServerRecord' } as never)
    );

    expect(client.getQueryData(listAfter)).toBeUndefined();
    expect(client.getQueryData(oneAfter)).toBeUndefined();
    expect(client.getQueryData(oneBefore)).toEqual({ hash: 'hash_1', name: 'Optimistic' });
    expect(client.getQueryData(listBefore)).toEqual([{ hash: 'hash_1', name: 'Optimistic' }]);
  });

  it('does not restore the old account’s snapshot under the new epoch on error', async () => {
    const listBefore = queryKeys.apiKeys('management', EPOCH_BEFORE);
    const listAfter = queryKeys.apiKeys('management', EPOCH_AFTER);
    const oneAfter = queryKeys.apiKey('hash_1', 'management', EPOCH_AFTER);
    const client = makeClient();
    const original = { hash: 'hash_1', name: 'Before' };
    client.setQueryData(listBefore, [original]);
    client.setQueryData(queryKeys.apiKey('hash_1', 'management', EPOCH_BEFORE), original);

    const pending = deferred<never>();
    mockedOpenrouter.updateApiKey.mockImplementation(() => pending.promise);

    const { result } = await renderHook(() => useUpdateApiKey('management'), {
      wrapper: wrapper(client),
    });
    let mutating!: Promise<unknown>;
    await act(async () => {
      mutating = result.current
        .mutateAsync({ hash: 'hash_1', input: { name: 'Optimistic' } as never })
        .catch(() => undefined);
    });
    await flush();

    await settleAfterSwap(mutating, () => pending.reject(new Error('network down')));

    expect(client.getQueryData(listAfter)).toBeUndefined();
    expect(client.getQueryData(oneAfter)).toBeUndefined();
    // The superseded mutation settles silently: no restore anywhere.
    expect(client.getQueryData(listBefore)).toEqual([{ hash: 'hash_1', name: 'Optimistic' }]);
  });

  it('still restores the snapshot on error when the epoch is unchanged', async () => {
    const listKey = queryKeys.apiKeys('management', EPOCH_BEFORE);
    const client = makeClient();
    const original = { hash: 'hash_1', name: 'Before' };
    client.setQueryData(listKey, [original]);
    mockedOpenrouter.updateApiKey.mockRejectedValue(new Error('network down'));

    const { result } = await renderHook(() => useUpdateApiKey('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await result.current
        .mutateAsync({ hash: 'hash_1', input: { name: 'Optimistic' } as never })
        .catch(() => undefined);
    });

    expect(client.getQueryData(listKey)).toEqual([original]);
  });
});

describe('useUpdateByokCredential across a credential swap', () => {
  it('does not write the old account’s record under the new epoch on success', async () => {
    const listBefore = ['byok', 'management', EPOCH_BEFORE] as const;
    const listAfter = ['byok', 'management', EPOCH_AFTER] as const;
    const client = makeClient();
    client.setQueryData(listBefore, {
      data: [{ id: 'byok_1', name: 'Before' }],
      totalCount: 1,
    });

    const pending = deferred<never>();
    mockedOpenrouter.updateByokCredential.mockImplementation(() => pending.promise);

    const { result } = await renderHook(() => useUpdateByokCredential('management'), {
      wrapper: wrapper(client),
    });
    let mutating!: Promise<unknown>;
    await act(async () => {
      mutating = result.current
        .mutateAsync({ id: 'byok_1', input: { name: 'Optimistic' } as never })
        .catch(() => undefined);
    });
    await flush();

    await settleAfterSwap(mutating, () =>
      pending.resolve({ id: 'byok_1', name: 'ServerRecord' } as never)
    );

    expect(client.getQueryData(listAfter)).toBeUndefined();
    expect(client.getQueryData(listBefore)).toEqual({
      data: [{ id: 'byok_1', name: 'Optimistic' }],
      totalCount: 1,
    });
  });
});

describe('useUpdateGuardrail across a credential swap', () => {
  it('does not write the old account’s record under the new epoch on success', async () => {
    const listBefore = queryKeys.guardrails('management', EPOCH_BEFORE);
    const listAfter = queryKeys.guardrails('management', EPOCH_AFTER);
    const client = makeClient();
    client.setQueryData(listBefore, { data: [{ id: 'gr_1', name: 'Before' }], totalCount: 1 });

    const pending = deferred<never>();
    mockedOpenrouter.updateGuardrail.mockImplementation(() => pending.promise);

    const { result } = await renderHook(() => useUpdateGuardrail('management'), {
      wrapper: wrapper(client),
    });
    let mutating!: Promise<unknown>;
    await act(async () => {
      mutating = result.current
        .mutateAsync({ id: 'gr_1', input: { name: 'Optimistic' } as never })
        .catch(() => undefined);
    });
    await flush();

    await settleAfterSwap(mutating, () =>
      pending.resolve({ id: 'gr_1', name: 'ServerRecord' } as never)
    );

    expect(client.getQueryData(listAfter)).toBeUndefined();
    expect(client.getQueryData(listBefore)).toEqual({
      data: [{ id: 'gr_1', name: 'Before' }],
      totalCount: 1,
    });
  });
});

describe('assignment counts invalidation', () => {
  it('an assignment write folds the returned delta into the cached bulk counts, invalidating neither counts nor the guardrail list', async () => {
    const client = makeClient();
    jest.spyOn(client, 'invalidateQueries');
    mockedOpenrouter.assignKeysToGuardrail.mockResolvedValue(2 as never);
    const countsKey = queryKeys.guardrailAssignmentCounts('management', EPOCH_BEFORE);
    client.setQueryData(countsKey, {
      byGuardrailId: { gr_1: { keyCount: 1, memberCount: 2 } },
      keyCount: 5,
      memberCount: 7,
    });

    const { result } = await renderHook(() => useAssignKeys('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await result.current.mutateAsync({ guardrailId: 'gr_1', ids: ['hash_1', 'hash_2'] });
    });

    expect(client.getQueryData(countsKey)).toEqual({
      byGuardrailId: { gr_1: { keyCount: 3, memberCount: 2 } },
      keyCount: 7,
      memberCount: 7,
    });
    // Only the touched side's assignment list invalidates on settle.
    expect(invalidateCallsWith(client, countsKey)).toHaveLength(0);
    expect(
      invalidateCallsWith(client, queryKeys.guardrails('management', EPOCH_BEFORE))
    ).toHaveLength(0);
    expect(
      invalidateCallsWith(
        client,
        queryKeys.guardrailAssignments('management', 'gr_1', EPOCH_BEFORE)
      )
    ).toHaveLength(1);
    expect(
      invalidateCallsWith(client, guardrailMemberAssignmentsKey('management', 'gr_1', EPOCH_BEFORE))
    ).toHaveLength(0);
  });

  it('a guardrail deletion folds into the cached bulk counts locally, invalidating only the list', async () => {
    const client = makeClient();
    jest.spyOn(client, 'invalidateQueries');
    mockedOpenrouter.deleteGuardrail.mockResolvedValue({} as never);
    const countsKey = queryKeys.guardrailAssignmentCounts('management', EPOCH_BEFORE);
    client.setQueryData(countsKey, {
      byGuardrailId: {
        gr_1: { keyCount: 2, memberCount: 3 },
        gr_2: { keyCount: 1, memberCount: 1 },
      },
      keyCount: 3,
      memberCount: 4,
    });

    const { result } = await renderHook(() => useDeleteGuardrail('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await result.current.mutateAsync('gr_1');
    });

    expect(client.getQueryData(countsKey)).toEqual({
      byGuardrailId: { gr_2: { keyCount: 1, memberCount: 1 } },
      keyCount: 1,
      memberCount: 1,
    });
    expect(invalidateCallsWith(client, countsKey)).toHaveLength(0);
    expect(
      invalidateCallsWith(client, queryKeys.guardrails('management', EPOCH_BEFORE))
    ).toHaveLength(1);
  });

  it('an assignment settling after a swap invalidates nothing under the new epoch', async () => {
    const client = makeClient();
    jest.spyOn(client, 'invalidateQueries');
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

    await settleAfterSwap(mutating, () => pending.resolve(1 as never));

    expect(
      invalidateCallsWith(client, queryKeys.guardrailAssignmentCounts('management', EPOCH_AFTER))
    ).toHaveLength(0);
    expect(
      invalidateCallsWith(client, queryKeys.guardrails('management', EPOCH_AFTER))
    ).toHaveLength(0);
    expect(
      invalidateCallsWith(client, queryKeys.guardrailAssignments('management', 'gr_1', EPOCH_AFTER))
    ).toHaveLength(0);
  });
});

describe('member guardrail assignments (useAssignMembers/useUnassignMembers)', () => {
  const membersKey = (epoch: number) => guardrailMemberAssignmentsKey('management', 'gr_1', epoch);
  const seedRow = {
    id: 'as_1',
    guardrail_id: 'gr_1',
    user_id: 'user_1',
    organization_id: 'org_1',
    assigned_by: null,
    created_at: null,
  };

  it('calls the member API and applies a deduped optimistic row with a shifted total', async () => {
    const client = makeClient();
    const pending = deferred<never>();
    mockedOpenrouter.assignMembersToGuardrail.mockImplementation(() => pending.promise);
    client.setQueryData(membersKey(EPOCH_BEFORE), { data: [seedRow], totalCount: 1 });

    const { result } = await renderHook(() => useAssignMembers('management'), {
      wrapper: wrapper(client),
    });
    let mutating!: Promise<unknown>;
    await act(async () => {
      mutating = result.current
        .mutateAsync({ guardrailId: 'gr_1', ids: ['user_1', 'user_2'] })
        .catch(() => undefined);
    });
    await flush();

    expect(mockedOpenrouter.assignMembersToGuardrail).toHaveBeenCalledWith(
      'gr_1',
      ['user_1', 'user_2'],
      expect.any(AbortSignal)
    );
    expect(mockedOpenrouter.assignKeysToGuardrail).not.toHaveBeenCalled();
    expect(client.getQueryData(membersKey(EPOCH_BEFORE))).toEqual({
      data: [
        seedRow,
        {
          id: null,
          guardrail_id: null,
          user_id: 'user_2',
          organization_id: null,
          assigned_by: null,
          created_at: null,
        },
      ],
      totalCount: 2,
    });

    pending.resolve(1 as never);
    await act(async () => {
      await mutating;
    });
  });

  it('keeps a null total null', async () => {
    const client = makeClient();
    mockedOpenrouter.assignMembersToGuardrail.mockResolvedValue(1 as never);
    client.setQueryData(membersKey(EPOCH_BEFORE), { data: [], totalCount: null });
    const { result } = await renderHook(() => useAssignMembers('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await result.current.mutateAsync({ guardrailId: 'gr_1', ids: ['user_9'] });
    });
    expect(client.getQueryData(membersKey(EPOCH_BEFORE))).toMatchObject({ totalCount: null });
  });

  it('restores the exact snapshot on rejection', async () => {
    const client = makeClient();
    const snapshot = { data: [seedRow], totalCount: 1 };
    mockedOpenrouter.assignMembersToGuardrail.mockRejectedValue(new Error('boom'));
    client.setQueryData(membersKey(EPOCH_BEFORE), snapshot);
    const { result } = await renderHook(() => useAssignMembers('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await result.current
        .mutateAsync({ guardrailId: 'gr_1', ids: ['user_2'] })
        .catch(() => undefined);
    });
    await flush();
    expect(client.getQueryData(membersKey(EPOCH_BEFORE))).toEqual(snapshot);
  });

  it('unassign removes by user_id and shifts the total down, invalidating on settle', async () => {
    const client = makeClient();
    const invalidateSpy = jest.spyOn(client, 'invalidateQueries');
    mockedOpenrouter.unassignMembersFromGuardrail.mockResolvedValue(1 as never);
    client.setQueryData(membersKey(EPOCH_BEFORE), { data: [seedRow], totalCount: 3 });
    const { result } = await renderHook(() => useUnassignMembers('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await result.current.mutateAsync({ guardrailId: 'gr_1', ids: ['user_1'] });
    });
    expect(mockedOpenrouter.unassignMembersFromGuardrail).toHaveBeenCalledWith(
      'gr_1',
      ['user_1'],
      expect.any(AbortSignal)
    );
    expect(client.getQueryData(membersKey(EPOCH_BEFORE))).toEqual({ data: [], totalCount: 2 });
    // Only the touched side's assignment list invalidates on settle.
    expect(
      invalidateCallsWith(client, queryKeys.guardrails('management', EPOCH_BEFORE))
    ).toHaveLength(0);
    expect(
      invalidateCallsWith(
        client,
        queryKeys.guardrailAssignments('management', 'gr_1', EPOCH_BEFORE)
      )
    ).toHaveLength(0);
    expect(invalidateCallsWith(client, membersKey(EPOCH_BEFORE))).toHaveLength(1);
    expect(
      invalidateCallsWith(client, queryKeys.guardrailAssignmentCounts('management', EPOCH_BEFORE))
    ).toHaveLength(0);
    expect(
      invalidateSpy.mock.calls.some((c) =>
        JSON.stringify(c[0]?.queryKey).includes(String(EPOCH_AFTER))
      )
    ).toBe(false);
  });
});

describe('settleOrPaused', () => {
  it('resolves promptly when a query is paused, even though the task never settles', async () => {
    const fakeClient = {
      getQueryCache: () => ({
        subscribe: () => () => undefined,
        getAll: () => [{ state: { fetchStatus: 'paused' } }],
      }),
    };
    const never = new Promise(() => undefined);
    await expect(
      Promise.race([
        settleOrPaused(fakeClient as never, [never]).then(() => 'resolved'),
        new Promise((resolve) => setTimeout(() => resolve('timed-out'), 500)),
      ])
    ).resolves.toBe('resolved');
  });

  it('resolves via the cache subscription when a query pauses mid-flight', async () => {
    // The connection dropped mid-flight: only the subscription listener can
    // see the pause (the synchronous check cannot). Deleting `subscribe`
    // must turn this red.
    let listener: (() => void) | undefined;
    const unsubscribe = jest.fn();
    let fetchStatus = 'fetching';
    const fakeClient = {
      getQueryCache: () => ({
        subscribe: (cb: () => void) => {
          listener = cb;
          return unsubscribe;
        },
        getAll: () => [{ state: { fetchStatus } }],
      }),
    };
    const never = new Promise(() => undefined);
    const settling = settleOrPaused(fakeClient as never, [never]).then(() => 'resolved');
    expect(typeof listener).toBe('function');
    fetchStatus = 'paused';
    listener?.();
    await expect(
      Promise.race([
        settling,
        new Promise((resolve) => setTimeout(() => resolve('timed-out'), 500)),
      ])
    ).resolves.toBe('resolved');
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('resolves when tasks settle with nothing paused', async () => {
    const fakeClient = {
      getQueryCache: () => ({
        subscribe: () => () => undefined,
        getAll: () => [{ state: { fetchStatus: 'idle' } }],
      }),
    };
    await expect(
      settleOrPaused(fakeClient as never, [Promise.resolve(1)])
    ).resolves.toBeUndefined();
  });
});
