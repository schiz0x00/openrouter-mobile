/**
 * fix-16 lane pins for `src/hooks/queries.ts`:
 *
 *  - polling intervals gate on focused *and* app-active, and pause inside
 *    a `Retry-After` window (one scheduled refetch at the deadline);
 *  - the three create POSTs are exempt from the credential-write guard
 *    (no signal threaded; a verdict flip cannot strand a committed
 *    response), a `cancelled` create classifies as ambiguous, and
 *    `useCreateApiKey` carries no dead `onCreated` option;
 *  - hash-less key records patch the per-hash entry unconditionally and
 *    settle the list with a normal refetch (never matched by hash);
 *  - the optimistic assignment transforms are Set-based and preserve the
 *    duplicate-id behaviour of the nested-scan forms;
 *  - the walk/budget queries use a shared 5-minute stale window;
 *  - the public catalog/detail/icon queries refetch on same-tab
 *    foreground/reconnect when focused (and never when blurred).
 */

import {
  QueryClient,
  QueryClientProvider,
  focusManager,
  onlineManager,
} from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react-native';
import { AppState } from 'react-native';
import React from 'react';

jest.mock('expo-router', () => ({
  useIsFocused: jest.fn(),
}));

/* eslint-disable import/first -- the mock above must register before the imports below resolve `expo-router` */
import { useIsFocused } from 'expo-router';

import * as openrouter from '../../lib/api/openrouter';
import { ApiError } from '../../lib/api/errors';
import { useCredentialStore } from '../../state/credential';
import {
  addKeys,
  addMembers,
  queryKeys,
  removeKeys,
  removeMembers,
  useCreateApiKey,
  useCreateByokCredential,
  useCreateGuardrail,
  useCredits,
  useDeleteApiKey,
  useGuardrailAssignmentCounts,
  useGuardrailAssignments,
  useModel,
  useModels,
  useProviderIcons,
  useUpdateApiKey,
  useWorkspaceBudgetsWithEpoch,
} from '../queries';
/* eslint-enable import/first */

const mockUseIsFocused = useIsFocused as jest.MockedFunction<() => boolean>;
const mockedOpenrouter = openrouter as jest.Mocked<typeof openrouter>;

const EPOCH = 61;

function wrapper(client: QueryClient) {
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
}

const openClients: QueryClient[] = [];

function makeClient(): QueryClient {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 30 * 60_000 },
      mutations: { retry: false, gcTime: 60_000 },
    },
  });
  openClients.push(client);
  return client;
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function invalidateCallsWith(client: QueryClient, key: readonly unknown[]) {
  const spy = client.invalidateQueries as unknown as jest.Mock;
  return spy.mock.calls.filter((call) => JSON.stringify(call[0]?.queryKey) === JSON.stringify(key));
}

function optionsOf(client: QueryClient, key: readonly unknown[]) {
  return client
    .getQueryCache()
    .getAll()
    .find((q) => JSON.stringify(q.queryKey) === JSON.stringify(key))?.options as
    | {
        staleTime?: number;
        refetchOnWindowFocus?: unknown;
        refetchOnReconnect?: unknown;
      }
    | undefined;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockUseIsFocused.mockReturnValue(true);
  focusManager.setFocused(true);
  onlineManager.setOnline(true);
  useCredentialStore.setState({ epoch: EPOCH, status: 'connected' });
});

afterEach(() => {
  while (openClients.length > 0) {
    const client = openClients.pop();
    client?.clear();
    client?.unmount();
  }
  focusManager.setFocused(true);
  onlineManager.setOnline(true);
  jest.useRealTimers();
});

/* ------------------------------------------- app-active polling gate -- */

describe('polling gates on app-active (#0)', () => {
  const originalState = AppState.currentState;

  function setNativeState(state: string | null) {
    (AppState as { currentState: string | null }).currentState = state;
  }

  it('useCredits stops polling while backgrounded and refetches on foreground return', async () => {
    jest.useFakeTimers();
    const listeners: ((state: string) => void)[] = [];
    jest.spyOn(AppState, 'addEventListener').mockImplementation(((
      _type: string,
      cb: (s: string) => void
    ) => {
      listeners.push(cb);
      return { remove: jest.fn() };
    }) as never);
    setNativeState('active');
    mockUseIsFocused.mockReturnValue(true);
    mockedOpenrouter.fetchCredits.mockResolvedValue({} as never);
    const client = makeClient();

    try {
      await renderHook(() => useCredits('management'), { wrapper: wrapper(client) });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(mockedOpenrouter.fetchCredits).toHaveBeenCalledTimes(1);

      // One interval tick while focused + active.
      await act(async () => {
        await jest.advanceTimersByTimeAsync(60_000);
      });
      expect(mockedOpenrouter.fetchCredits).toHaveBeenCalledTimes(2);

      // Backgrounded: navigation focus is unchanged, but no tick may fire.
      setNativeState('background');
      await act(async () => {
        listeners.forEach((cb) => cb('background'));
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(180_000);
      });
      expect(mockedOpenrouter.fetchCredits).toHaveBeenCalledTimes(2);

      // Foreground return on the same tab: the return edge refetches the
      // now-stale balance at once instead of waiting for a restarted timer.
      setNativeState('active');
      await act(async () => {
        listeners.forEach((cb) => cb('active'));
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(mockedOpenrouter.fetchCredits).toHaveBeenCalledTimes(3);
    } finally {
      setNativeState(originalState as string | null);
      jest.restoreAllMocks();
    }
  });

  it('a Retry-After window pauses the interval and the focus edge; one refetch lands at the deadline', async () => {
    jest.useFakeTimers();
    mockUseIsFocused.mockReturnValue(true);
    mockedOpenrouter.fetchCredits
      .mockRejectedValueOnce(
        new ApiError({
          kind: 'rate_limited',
          status: 429,
          message: 'slow down',
          retryAfterUntil: Date.now() + 90_000,
        })
      )
      .mockResolvedValue({} as never);
    const client = makeClient();

    await renderHook(() => useCredits('management'), { wrapper: wrapper(client) });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(mockedOpenrouter.fetchCredits).toHaveBeenCalledTimes(1);

    // The 60s tick inside the window must not fire — it would earn a fresh
    // 90s deadline and freeze the balance indefinitely. A focus-manager
    // cycle inside the window must not fire either.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(60_000);
    });
    await act(async () => {
      focusManager.setFocused(false);
    });
    await act(async () => {
      focusManager.setFocused(true);
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(mockedOpenrouter.fetchCredits).toHaveBeenCalledTimes(1);

    // At the named deadline exactly one refetch lands, then the cadence
    // resumes.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(30_000);
    });
    expect(mockedOpenrouter.fetchCredits).toHaveBeenCalledTimes(2);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(60_000);
    });
    expect(mockedOpenrouter.fetchCredits).toHaveBeenCalledTimes(3);
  });
});

/* ------------------------------------- create-post guard exemption -- */

describe('create POSTs exempt from the credential-write guard (#1, #7)', () => {
  it('useCreateApiKey exposes no hook-level delivery option (per-call delivery is the contract)', () => {
    expect(useCreateApiKey.length).toBe(1);
  });

  it('BYOK and guardrail creates thread no guard signal', async () => {
    mockedOpenrouter.createByokCredential.mockResolvedValue({ id: 'byok_1' } as never);
    mockedOpenrouter.createGuardrail.mockResolvedValue({ id: 'gr_1' } as never);
    const client = makeClient();

    const byok = await renderHook(() => useCreateByokCredential('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await byok.result.current.mutateAsync({ provider: 'openai', key: 'k' } as never);
    });
    expect((mockedOpenrouter.createByokCredential as jest.Mock).mock.calls[0]?.[1]).toBeUndefined();

    const guardrail = await renderHook(() => useCreateGuardrail('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await guardrail.result.current.mutateAsync({ name: 'g' } as never);
    });
    expect((mockedOpenrouter.createGuardrail as jest.Mock).mock.calls[0]?.[1]).toBeUndefined();
  });

  it('a cancelled createApiKey invalidates the list (ambiguous: may have committed)', async () => {
    mockedOpenrouter.createApiKey.mockRejectedValue(
      new ApiError({ kind: 'cancelled', message: 'The request was cancelled.' })
    );
    const client = makeClient();
    jest.spyOn(client, 'invalidateQueries');
    const { result } = await renderHook(() => useCreateApiKey('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await result.current.mutateAsync({} as never).catch(() => undefined);
    });
    expect(invalidateCallsWith(client, queryKeys.apiKeys('management', EPOCH))).toHaveLength(1);
  });
});

/* ------------------------------------------- hash-less cache writes -- */

describe('hash-less key records (#2)', () => {
  const listKey = queryKeys.apiKeys('management', EPOCH);
  const oneKey = queryKeys.apiKey('routehash', 'management', EPOCH);
  const hashLess = { hash: null, name: 'Old name' };

  it('update patches the per-hash record optimistically and settles the list with a normal refetch', async () => {
    let releaseUpdate: (value: unknown) => void = () => {};
    mockedOpenrouter.updateApiKey.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseUpdate = resolve;
        }) as never
    );
    const client = makeClient();
    jest.spyOn(client, 'invalidateQueries');
    client.setQueryData(listKey, [{ ...hashLess }]);
    client.setQueryData(oneKey, { ...hashLess });
    const { result } = await renderHook(() => useUpdateApiKey('management'), {
      wrapper: wrapper(client),
    });

    let mutating!: Promise<unknown>;
    await act(async () => {
      mutating = result.current
        .mutateAsync({ hash: 'routehash', input: { name: 'New name' } })
        .catch(() => undefined);
    });
    await flush();

    // Optimistic: the per-hash record moved with the tap even though its
    // own `hash` is null and could never match `record.hash === hash`.
    expect(client.getQueryData<{ name: string }>(oneKey)?.name).toBe('New name');

    await act(async () => {
      releaseUpdate({ hash: null, name: 'New name', usage: 3 });
    });
    await flush();
    await mutating;

    expect(mockedOpenrouter.updateApiKey).toHaveBeenCalledWith(
      'routehash',
      { name: 'New name' },
      expect.anything()
    );
    // Server record landed under the per-hash key…
    expect(client.getQueryData<{ name: string; usage: number }>(oneKey)).toMatchObject({
      name: 'New name',
      usage: 3,
    });
    // …and the unmatched list settled with a normal refetch, not 'none'.
    const listCalls = invalidateCallsWith(client, listKey);
    expect(listCalls.length).toBeGreaterThan(0);
    expect(listCalls[listCalls.length - 1]?.[0]?.refetchType).toBeUndefined();
    const oneCalls = invalidateCallsWith(client, oneKey);
    expect(oneCalls[oneCalls.length - 1]?.[0]?.refetchType).toBe('none');
  });

  it('update of a hash-matched record still settles the list with refetchType none', async () => {
    mockedOpenrouter.updateApiKey.mockResolvedValue({
      hash: 'routehash',
      name: 'New name',
    } as never);
    const client = makeClient();
    jest.spyOn(client, 'invalidateQueries');
    client.setQueryData(listKey, [{ hash: 'routehash', name: 'Old name' }]);
    client.setQueryData(oneKey, { hash: 'routehash', name: 'Old name' });
    const { result } = await renderHook(() => useUpdateApiKey('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await result.current.mutateAsync({ hash: 'routehash', input: { name: 'New name' } });
    });
    await flush();
    expect(client.getQueryData<{ name: string }[]>(listKey)?.[0]?.name).toBe('New name');
    const listCalls = invalidateCallsWith(client, listKey);
    expect(listCalls[listCalls.length - 1]?.[0]?.refetchType).toBe('none');
  });

  it('delete of a hash-less record settles the list with a normal refetch and removes the per-hash entry', async () => {
    mockedOpenrouter.deleteApiKey.mockResolvedValue(undefined as never);
    const client = makeClient();
    jest.spyOn(client, 'invalidateQueries');
    client.setQueryData(listKey, [{ ...hashLess }]);
    client.setQueryData(oneKey, { ...hashLess });
    const { result } = await renderHook(() => useDeleteApiKey('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await result.current.mutateAsync('routehash');
    });
    await flush();
    await flush();

    expect(client.getQueryState(oneKey)).toBeUndefined();
    const listCalls = invalidateCallsWith(client, listKey);
    expect(listCalls.length).toBeGreaterThan(0);
    expect(listCalls[listCalls.length - 1]?.[0]?.refetchType).toBeUndefined();
  });

  it('delete of a hash-matched record filters locally and settles with refetchType none', async () => {
    mockedOpenrouter.deleteApiKey.mockResolvedValue(undefined as never);
    const client = makeClient();
    jest.spyOn(client, 'invalidateQueries');
    client.setQueryData(listKey, [{ hash: 'routehash', name: 'Old name' }]);
    client.setQueryData(oneKey, { hash: 'routehash', name: 'Old name' });
    const { result } = await renderHook(() => useDeleteApiKey('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await result.current.mutateAsync('routehash');
    });
    await flush();
    await flush();

    expect(client.getQueryData<unknown[]>(listKey)).toHaveLength(0);
    const listCalls = invalidateCallsWith(client, listKey);
    expect(listCalls[listCalls.length - 1]?.[0]?.refetchType).toBe('none');
  });
});

/* ------------------------------------------ assignment transforms -- */

describe('optimistic assignment transforms (#3)', () => {
  it('addKeys preserves duplicate-id behaviour against the original rows', () => {
    const list = {
      data: [{ key_hash: 'a' }],
      totalCount: 1,
    } as never;
    const next = addKeys(list, ['a', 'b', 'b', 'c']) as unknown as {
      data: { key_hash: string }[];
      totalCount: number | null;
    };
    expect(next.data.map((row) => row.key_hash)).toEqual(['a', 'b', 'b', 'c']);
    expect(next.totalCount).toBe(4);
  });

  it('removeKeys drops exactly the selected ids from a roster-sized list', () => {
    const rows = Array.from({ length: 1_000 }, (_, i) => ({ key_hash: `h_${i}` }));
    const ids = rows.slice(0, 500).map((row) => row.key_hash);
    const next = removeKeys({ data: rows, totalCount: 1_000 } as never, ids) as unknown as {
      data: { key_hash: string }[];
      totalCount: number | null;
    };
    expect(next.data).toHaveLength(500);
    expect(next.data[0]?.key_hash).toBe('h_500');
    expect(next.totalCount).toBe(500);
  });

  it('addMembers/removeMembers mirror the key transforms', () => {
    const list = {
      data: [{ user_id: 'u_1' }],
      totalCount: null,
    } as never;
    const added = addMembers(list, ['u_1', 'u_2']) as unknown as {
      data: { user_id: string }[];
      totalCount: number | null;
    };
    expect(added.data.map((row) => row.user_id)).toEqual(['u_1', 'u_2']);
    expect(added.totalCount).toBeNull();

    const removed = removeMembers(added as never, ['u_2']) as unknown as {
      data: { user_id: string }[];
    };
    expect(removed.data.map((row) => row.user_id)).toEqual(['u_1']);
  });
});

/* ------------------------------------------- walk stale windows -- */

describe('walk/budget stale windows (#4)', () => {
  it('counts, per-guardrail assignments and budgets all carry the shared 5-minute staleTime', async () => {
    mockedOpenrouter.fetchAllKeyAssignments.mockResolvedValue({ data: [] } as never);
    mockedOpenrouter.fetchAllMemberAssignments.mockResolvedValue({ data: [] } as never);
    mockedOpenrouter.fetchAllGuardrailKeyAssignments.mockResolvedValue({
      data: [],
      totalCount: 0,
    } as never);
    mockedOpenrouter.fetchAllGuardrailMemberAssignments.mockResolvedValue({
      data: [],
      totalCount: 0,
    } as never);
    mockedOpenrouter.fetchWorkspaceBudgets.mockResolvedValue([] as never);
    const client = makeClient();

    await renderHook(() => useGuardrailAssignmentCounts('management'), {
      wrapper: wrapper(client),
    });
    await renderHook(() => useGuardrailAssignments('management', 'gr_1', true), {
      wrapper: wrapper(client),
    });
    await renderHook(() => useWorkspaceBudgetsWithEpoch('management', 'ws_1', EPOCH), {
      wrapper: wrapper(client),
    });
    await flush();

    expect(
      optionsOf(client, queryKeys.guardrailAssignmentCounts('management', EPOCH))?.staleTime
    ).toBe(5 * 60_000);
    expect(
      optionsOf(client, queryKeys.guardrailAssignments('management', 'gr_1', EPOCH))?.staleTime
    ).toBe(5 * 60_000);
    expect(
      optionsOf(client, [
        'guardrails',
        'gr_1',
        'assignments',
        'management',
        'members',
        EPOCH,
      ] as const)?.staleTime
    ).toBe(5 * 60_000);
    expect(optionsOf(client, ['workspaces', 'budgets', 'ws_1', EPOCH] as const)?.staleTime).toBe(
      5 * 60_000
    );
  });

  it('budgets do not refire on tab return at 120s, and do once aged past 5 minutes', async () => {
    function useBudgetsWithFlippableFocus() {
      const [focused, setFocused] = React.useState(false);
      mockUseIsFocused.mockReturnValue(focused);
      return {
        query: useWorkspaceBudgetsWithEpoch('management', 'ws_1', EPOCH),
        setFocused,
      };
    }
    mockedOpenrouter.fetchWorkspaceBudgets.mockResolvedValue([] as never);
    const client = makeClient();
    const { result } = await renderHook(() => useBudgetsWithFlippableFocus(), {
      wrapper: wrapper(client),
    });
    await flush();
    expect(mockedOpenrouter.fetchWorkspaceBudgets).toHaveBeenCalledTimes(1);

    const budgetsKey = ['workspaces', 'budgets', 'ws_1', EPOCH] as const;
    await act(async () => {
      client.setQueryData(budgetsKey, [], { updatedAt: Date.now() - 120_000 });
    });
    await act(async () => {
      result.current.setFocused(true);
    });
    await flush();
    expect(mockedOpenrouter.fetchWorkspaceBudgets).toHaveBeenCalledTimes(1);

    await act(async () => {
      result.current.setFocused(false);
    });
    await act(async () => {
      client.setQueryData(budgetsKey, [], { updatedAt: Date.now() - 6 * 60_000 });
    });
    // The rising edge is staggered per workspace by up to 2s
    // (`(simpleHash(id) % 8) * 250ms`); fake timers must be installed
    // before the return edge so the stagger timer is driven by them.
    jest.useFakeTimers();
    await act(async () => {
      result.current.setFocused(true);
    });
    await act(async () => {
      jest.advanceTimersByTime(2_000);
    });
    jest.useRealTimers();
    await flush();
    expect(mockedOpenrouter.fetchWorkspaceBudgets).toHaveBeenCalledTimes(2);
  });
});

/* --------------------------------------------- public focus optics -- */

describe('public catalog focus/reconnect (#6)', () => {
  it('useModels/useProviderIcons/useModel gate both policies on focus', async () => {
    mockedOpenrouter.fetchModels.mockResolvedValue([] as never);
    mockedOpenrouter.fetchProviderIcons.mockResolvedValue([] as never);
    mockedOpenrouter.fetchModel.mockResolvedValue({ id: 'm_1' } as never);

    // One client per hook: `useModel` also mounts a disabled observer on
    // the catalog key, whose options would otherwise shadow `useModels`'
    // in the shared cache entry.
    const cases: { key: readonly unknown[]; render: (c: QueryClient) => Promise<unknown> }[] = [
      {
        key: queryKeys.models(),
        render: (c) => renderHook(() => useModels(), { wrapper: wrapper(c) }),
      },
      {
        key: queryKeys.providerIcons(),
        render: (c) => renderHook(() => useProviderIcons(), { wrapper: wrapper(c) }),
      },
      {
        key: queryKeys.model('m_1'),
        render: (c) => renderHook(() => useModel('m_1'), { wrapper: wrapper(c) }),
      },
    ];

    for (const focused of [true, false]) {
      mockUseIsFocused.mockReturnValue(focused);
      for (const { key, render } of cases) {
        jest.clearAllMocks();
        mockedOpenrouter.fetchModels.mockResolvedValue([] as never);
        mockedOpenrouter.fetchProviderIcons.mockResolvedValue([] as never);
        mockedOpenrouter.fetchModel.mockResolvedValue({ id: 'm_1' } as never);
        const client = makeClient();
        await render(client);
        await flush();
        expect(optionsOf(client, key)?.refetchOnWindowFocus).toBe(focused);
        expect(optionsOf(client, key)?.refetchOnReconnect).toBe(focused);
      }
    }
  });

  it('useModel refetches on a same-tab foreground return once stale', async () => {
    mockUseIsFocused.mockReturnValue(true);
    mockedOpenrouter.fetchModel.mockResolvedValue({ id: 'm_1' } as never);
    const client = makeClient();
    await renderHook(() => useModel('m_1'), { wrapper: wrapper(client) });
    await flush();
    expect(mockedOpenrouter.fetchModel).toHaveBeenCalledTimes(1);

    await client.invalidateQueries({ queryKey: queryKeys.model('m_1'), refetchType: 'none' });
    await act(async () => {
      focusManager.setFocused(false);
    });
    await act(async () => {
      focusManager.setFocused(true);
    });
    await flush();
    expect(mockedOpenrouter.fetchModel).toHaveBeenCalledTimes(2);
  });
});
