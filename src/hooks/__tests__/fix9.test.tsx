/**
 * fix-9 lane pins for `src/hooks/queries.ts`:
 *
 *  - `settleOrPaused` resolves via the cache subscription when a query
 *    pauses mid-flight (epochGuard suite);
 *  - API-key delete cancels both keys, filters locally and marks stale
 *    with `refetchType: 'none'` — no guaranteed-404 / just-deleted-
 *    credential refetch;
 *  - API-key update cancels again at the top of `onSuccess`, so a stale
 *    refetch landing after the save cannot overwrite the saved record;
 *  - the catalog seed cancels the in-flight detail fetch before writing,
 *    so an older snapshot cannot stamp a later `dataUpdatedAt` and block
 *    re-seeding;
 *  - generation content evicts sibling content entries (bounded count of
 *    multi-MB payloads) while gcTime stays >= staleTime everywhere;
 *  - the seven stack-screen hooks gate focus+reconnect on navigation
 *    focus, `useKeyInfo` gates reconnect, `useModel` never refetches on
 *    reconnect;
 *  - the now-bucket timer parks while the app is backgrounded;
 *  - every credentialed mutation threads the credential-write guard
 *    signal (aborts on disconnect-status and on epoch swap);
 *  - server-supplied guardrail ids `constructor`/`__proto__` cannot
 *    corrupt assignment counts;
 *  - BYOK/guardrail updates settle with `refetchType: 'none'` after
 *    writing the server record; assignment settles touch only their own
 *    side;
 *  - `isAmbiguousCreateFailure` classification and the three create
 *    mutations' ambiguous-failure invalidations.
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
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
  countGuardrailAssignments,
  guardrailMemberAssignmentsKey,
  isAmbiguousCreateFailure,
  queryKeys,
  settleOrPaused,
  useAllApiKeys,
  useApiKey,
  useAssignKeys,
  useCreateApiKey,
  useCreateByokCredential,
  useCreateGuardrail,
  useDeleteApiKey,
  useGeneration,
  useGenerationContent,
  useGuardrailAssignmentCounts,
  useGuardrailAssignments,
  useGuardrails,
  useByokCredentials,
  useKeyInfo,
  useModel,
  useModelEndpoints,
  useNowBucket,
  useUnassignMembers,
  useUpdateApiKey,
  useUpdateByokCredential,
  useUpdateGuardrail,
  useWorkspaceBudgetsWithEpoch,
} from '../queries';
/* eslint-enable import/first */

const mockUseIsFocused = useIsFocused as jest.MockedFunction<() => boolean>;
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
      // Mirrors `_layout`'s client default so an inherited gcTime reads as
      // the production 30 minutes, not a harness artifact.
      queries: { retry: false, gcTime: 30 * 60_000 },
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
  jest.useRealTimers();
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

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function invalidateCallsWith(client: QueryClient, queryKey: readonly unknown[]) {
  const spy = client.invalidateQueries as unknown as jest.Mock;
  return spy.mock.calls.filter(
    (call) => JSON.stringify(call[0]?.queryKey) === JSON.stringify(queryKey)
  );
}

function optionsOf(client: QueryClient, key: readonly unknown[]) {
  return client
    .getQueryCache()
    .getAll()
    .find((q) => JSON.stringify(q.queryKey) === JSON.stringify(key))?.options as
    | {
        gcTime?: number;
        staleTime?: number;
        refetchOnWindowFocus?: unknown;
        refetchOnReconnect?: unknown;
      }
    | undefined;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockUseIsFocused.mockReturnValue(true);
  useCredentialStore.setState({ epoch: EPOCH_BEFORE, status: 'connected' });
});

/* ------------------------------------------------------- settleOrPaused -- */

describe('settleOrPaused mid-flight pause (subscription path)', () => {
  it('resolves when the cache listener fires after the query flips to paused', async () => {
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
});

/* ------------------------------------------------------ delete API key -- */

describe('useDeleteApiKey settle', () => {
  const listKey = () => queryKeys.apiKeys('management', EPOCH_BEFORE);
  const oneKey = (hash: string) => queryKeys.apiKey(hash, 'management', EPOCH_BEFORE);

  it('cancels both keys, filters the row locally, removes the per-hash entry and marks stale without refetching', async () => {
    mockedOpenrouter.deleteApiKey.mockResolvedValue(undefined as never);
    const client = makeClient();
    jest.spyOn(client, 'invalidateQueries');
    const cancelSpy = jest.spyOn(client, 'cancelQueries');
    client.setQueryData(listKey(), [{ hash: 'h1' }, { hash: 'h2' }]);
    client.setQueryData(oneKey('h1'), { hash: 'h1' });

    const { result } = await renderHook(() => useDeleteApiKey('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await result.current.mutateAsync('h1');
    });
    await flush();
    await flush();

    expect(client.getQueryData(listKey())).toEqual([{ hash: 'h2' }]);
    expect(client.getQueryState(oneKey('h1'))).toBeUndefined();
    expect(
      cancelSpy.mock.calls.some((c) => JSON.stringify(c[0]?.queryKey) === JSON.stringify(listKey()))
    ).toBe(true);
    for (const key of [listKey(), oneKey('h1')]) {
      const calls = invalidateCallsWith(client, key);
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.every((c) => c[0]?.refetchType === 'none')).toBe(true);
    }
  });

  it('a converged 404 delete takes the same no-refetch settle path', async () => {
    mockedOpenrouter.deleteApiKey.mockRejectedValue(
      new ApiError({ kind: 'not_found', status: 404, message: 'gone' })
    );
    const client = makeClient();
    jest.spyOn(client, 'invalidateQueries');
    client.setQueryData(listKey(), [{ hash: 'h1' }]);

    const { result } = await renderHook(() => useDeleteApiKey('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await result.current.mutateAsync('h1').catch(() => undefined);
    });
    await flush();
    await flush();

    expect(client.getQueryData(listKey())).toEqual([]);
    const calls = invalidateCallsWith(client, listKey());
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c[0]?.refetchType === 'none')).toBe(true);
  });
});

/* ------------------------------------------------------ update API key -- */

describe('useUpdateApiKey save vs stale refetch', () => {
  it('cancels both keys synchronously in onSuccess before writing the server record', async () => {
    const pending = deferred<never>();
    mockedOpenrouter.updateApiKey.mockImplementation(() => pending.promise);
    const client = makeClient();
    const listKey = queryKeys.apiKeys('management', EPOCH_BEFORE);
    const oneKey = queryKeys.apiKey('h1', 'management', EPOCH_BEFORE);
    client.setQueryData(listKey, [{ hash: 'h1', name: 'Before' }]);
    client.setQueryData(oneKey, { hash: 'h1', name: 'Before' });

    const events: string[] = [];
    const realCancel = client.cancelQueries.bind(client);
    jest.spyOn(client, 'cancelQueries').mockImplementation(((filters: {
      queryKey?: readonly unknown[];
    }) => {
      events.push(`cancel:${JSON.stringify(filters.queryKey)}`);
      return realCancel(filters);
    }) as never);
    const realSet = client.setQueryData.bind(client);
    jest.spyOn(client, 'setQueryData').mockImplementation(((
      key: readonly unknown[],
      ...rest: unknown[]
    ) => {
      events.push(`set:${JSON.stringify(key)}`);
      return (realSet as (...args: unknown[]) => unknown)(key, ...rest);
    }) as never);

    const { result } = await renderHook(() => useUpdateApiKey('management'), {
      wrapper: wrapper(client),
    });
    let mutating!: Promise<unknown>;
    await act(async () => {
      mutating = result.current.mutateAsync({
        hash: 'h1',
        input: { name: 'After' } as never,
      });
    });
    await flush();
    // onMutate's cancels/writes are done; only the onSuccess ordering counts now.
    events.length = 0;
    await act(async () => {
      pending.resolve({ hash: 'h1', name: 'After' } as never);
      await mutating;
    });
    await flush();

    expect(client.getQueryData(oneKey)).toMatchObject({ name: 'After' });
    const firstSet = events.findIndex((e) => e.startsWith('set:'));
    const cancelsBeforeSet = events.slice(0, firstSet).filter((e) => e.startsWith('cancel:'));
    expect(firstSet).toBeGreaterThan(-1);
    expect(cancelsBeforeSet).toContain(`cancel:${JSON.stringify(listKey)}`);
    expect(cancelsBeforeSet).toContain(`cancel:${JSON.stringify(oneKey)}`);
  });
});

/* ------------------------------------------------------------ useModel -- */

describe('useModel seed vs in-flight detail fetch', () => {
  it('cancels the in-flight detail fetch on seed, so its older snapshot cannot overwrite the newer catalog record', async () => {
    const detailFetch = deferred<never>();
    mockedOpenrouter.fetchModel.mockImplementation(() => detailFetch.promise);
    const client = makeClient();
    const cancelSpy = jest.spyOn(client, 'cancelQueries');

    const { result } = await renderHook(() => useModel('m_1'), { wrapper: wrapper(client) });
    await flush();
    expect(result.current.data).toBeUndefined();

    // V1 lands first (served via initialData/placeholder while the detail
    // fetch is still in flight), then the pull-refresh V2: now the seed
    // effect — not initialData — must cancel the stale fetch and write.
    await act(async () => {
      client.setQueryData(queryKeys.models(), [{ id: 'm_1', name: 'CatalogV1' }], {
        updatedAt: 1_000_000,
      });
    });
    await flush();
    await act(async () => {
      client.setQueryData(queryKeys.models(), [{ id: 'm_1', name: 'CatalogV2' }], {
        updatedAt: 2_000_000,
      });
    });
    await flush();
    await flush();
    expect(result.current.data).toMatchObject({ name: 'CatalogV2' });
    expect(
      cancelSpy.mock.calls.some(
        (c) => JSON.stringify(c[0]?.queryKey) === JSON.stringify(queryKeys.model('m_1'))
      )
    ).toBe(true);

    // The earlier detail fetch resolves last with the older snapshot.
    await act(async () => {
      detailFetch.resolve({ id: 'm_1', name: 'DetailV0' } as never);
    });
    await flush();
    expect(result.current.data).toMatchObject({ name: 'CatalogV2' });
  });
});

/* ------------------------------------------------- generation gc/evict -- */

describe('generation content retention', () => {
  it('evicts sibling content entries when a new one lands, retaining only the most recent', async () => {
    mockedOpenrouter.fetchGenerationContent.mockResolvedValue({ id: 'gen-g3' } as never);
    const client = makeClient();
    client.setQueryData(queryKeys.generationContent('gen-g1', EPOCH_BEFORE), { id: 'gen-g1' });
    client.setQueryData(queryKeys.generationContent('gen-g2', EPOCH_BEFORE), { id: 'gen-g2' });

    await renderHook(() => useGenerationContent('gen-g3'), { wrapper: wrapper(client) });
    await flush();
    await flush();

    expect(
      client.getQueryState(queryKeys.generationContent('gen-g1', EPOCH_BEFORE))
    ).toBeUndefined();
    expect(
      client.getQueryState(queryKeys.generationContent('gen-g2', EPOCH_BEFORE))
    ).toBeUndefined();
    expect(client.getQueryState(queryKeys.generationContent('gen-g3', EPOCH_BEFORE))).toBeDefined();
  });

  it('generation and generation-content gcTime is not below their staleTime', async () => {
    mockedOpenrouter.fetchGeneration.mockResolvedValue({ id: 'gen-g1' } as never);
    mockedOpenrouter.fetchGenerationContent.mockResolvedValue({ id: 'gen-g1' } as never);
    const client = makeClient();
    await renderHook(() => useGeneration('gen-g1'), { wrapper: wrapper(client) });
    await renderHook(() => useGenerationContent('gen-g1'), { wrapper: wrapper(client) });
    await flush();

    for (const key of [
      queryKeys.generation('gen-g1', EPOCH_BEFORE),
      queryKeys.generationContent('gen-g1', EPOCH_BEFORE),
    ]) {
      const options = optionsOf(client, key);
      // No override: inherits the client default (30m in `_layout`), which
      // outlives the 10m staleTime. An explicit override must too.
      expect(options?.gcTime === undefined || options.gcTime >= (options?.staleTime ?? 0)).toBe(
        true
      );
    }
  });

  it('picker rosters and per-guardrail assignment walks retain only 5 minutes', async () => {
    mockedOpenrouter.fetchAllApiKeys.mockResolvedValue([] as never);
    mockedOpenrouter.fetchAllGuardrailKeyAssignments.mockResolvedValue({
      data: [],
      totalCount: 0,
    } as never);
    mockedOpenrouter.fetchAllGuardrailMemberAssignments.mockResolvedValue({
      data: [],
      totalCount: 0,
    } as never);
    mockedOpenrouter.fetchModelEndpoints.mockResolvedValue([] as never);
    const client = makeClient();
    await renderHook(() => useModelEndpoints('m_1'), { wrapper: wrapper(client) });
    await renderHook(() => useAllApiKeys('management'), { wrapper: wrapper(client) });
    await renderHook(() => useGuardrailAssignments('management', 'gr_1', true), {
      wrapper: wrapper(client),
    });
    await flush();

    expect(optionsOf(client, ['keys', 'list-all', 'management', EPOCH_BEFORE])?.gcTime).toBe(
      5 * 60_000
    );
    expect(
      optionsOf(client, queryKeys.guardrailAssignments('management', 'gr_1', EPOCH_BEFORE))?.gcTime
    ).toBe(5 * 60_000);
    expect(
      optionsOf(client, guardrailMemberAssignmentsKey('management', 'gr_1', EPOCH_BEFORE))?.gcTime
    ).toBe(5 * 60_000);
  });
});

/* ------------------------------------------- spillover id/hash guards -- */

describe('useGenerationContent id validation (spillover #2)', () => {
  it.each([
    null,
    '',
    '   ',
    'g1',
    'gen-',
    'gen-ab cd',
    'gen-ab/cd',
    'gen-ab\\cd',
    `gen-${'a'.repeat(200)}`,
  ])('never fetches content for malformed id %j', async (id) => {
    mockedOpenrouter.fetchGenerationContent.mockResolvedValue({ id: 'gen-x' } as never);
    const client = makeClient();
    const { result } = await renderHook(() => useGenerationContent(id as string | null), {
      wrapper: wrapper(client),
    });
    await flush();
    expect(mockedOpenrouter.fetchGenerationContent).not.toHaveBeenCalled();
    expect(result.current.fetchStatus).toBe('idle');
  });

  it('trims a padded valid id before keying and fetching', async () => {
    mockedOpenrouter.fetchGenerationContent.mockResolvedValue({ id: 'gen-padded1' } as never);
    const client = makeClient();
    await renderHook(() => useGenerationContent('  gen-padded1  '), {
      wrapper: wrapper(client),
    });
    await flush();
    expect(mockedOpenrouter.fetchGenerationContent).toHaveBeenCalledWith(
      'gen-padded1',
      expect.anything()
    );
    expect(
      client.getQueryState(queryKeys.generationContent('gen-padded1', EPOCH_BEFORE))
    ).toBeDefined();
  });
});

describe('useApiKey hash charset guard (spillover #10)', () => {
  it.each(['a.b', 'a/b', 'a b', 'a\tb', 'ab', 'a'.repeat(129)])(
    'never fetches for malformed hash %j',
    async (hash) => {
      mockedOpenrouter.fetchApiKey.mockResolvedValue({ hash: 'h1' } as never);
      const client = makeClient();
      const { result } = await renderHook(() => useApiKey(hash, 'management'), {
        wrapper: wrapper(client),
      });
      await flush();
      expect(mockedOpenrouter.fetchApiKey).not.toHaveBeenCalled();
      expect(result.current.fetchStatus).toBe('idle');
    }
  );

  it('still fetches a well-formed hash', async () => {
    mockedOpenrouter.fetchApiKey.mockResolvedValue({ hash: 'h1' } as never);
    const client = makeClient();
    await renderHook(() => useApiKey('h1', 'management'), { wrapper: wrapper(client) });
    await flush();
    expect(mockedOpenrouter.fetchApiKey).toHaveBeenCalledWith('h1', expect.anything());
  });
});

describe('useWorkspaceBudgetsWithEpoch tab return (spillover #18)', () => {
  function useBudgetsWithFlippableFocus() {
    const [focused, setFocused] = React.useState(false);
    mockUseIsFocused.mockReturnValue(focused);
    return {
      query: useWorkspaceBudgetsWithEpoch('management', 'ws_1', EPOCH_BEFORE),
      setFocused,
    };
  }

  it('refetches stale budgets once on tab return', async () => {
    mockedOpenrouter.fetchWorkspaceBudgets.mockResolvedValue([] as never);
    const client = makeClient();
    const { result } = await renderHook(() => useBudgetsWithFlippableFocus(), {
      wrapper: wrapper(client),
    });
    await flush();
    expect(mockedOpenrouter.fetchWorkspaceBudgets).toHaveBeenCalledTimes(1);

    // Age the budgets past their 60s staleTime, then return to the tab.
    await act(async () => {
      client.setQueryData(['workspaces', 'budgets', 'ws_1', EPOCH_BEFORE], [], {
        updatedAt: Date.now() - 120_000,
      });
    });
    await act(async () => {
      result.current.setFocused(true);
    });
    await flush();
    expect(mockedOpenrouter.fetchWorkspaceBudgets).toHaveBeenCalledTimes(2);
  });
});

/* --------------------------------------------------------- focus gating -- */

describe('focus/reconnect gating on the seven stack-screen hooks', () => {
  async function renderAll(client: QueryClient) {
    mockedOpenrouter.fetchModelEndpoints.mockResolvedValue([] as never);
    mockedOpenrouter.fetchApiKey.mockResolvedValue({ hash: 'h1' } as never);
    mockedOpenrouter.fetchByokCredentials.mockResolvedValue({
      data: [],
      totalCount: 0,
    } as never);
    mockedOpenrouter.fetchGuardrails.mockResolvedValue({ data: [], totalCount: 0 } as never);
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
    mockedOpenrouter.fetchKeyInfo.mockResolvedValue({} as never);
    mockedOpenrouter.fetchModel.mockResolvedValue({ id: 'm_1' } as never);

    await renderHook(() => useModelEndpoints('m_1'), { wrapper: wrapper(client) });
    await renderHook(() => useApiKey('h1', 'management'), { wrapper: wrapper(client) });
    await renderHook(() => useByokCredentials('management'), { wrapper: wrapper(client) });
    await renderHook(() => useGuardrails('management'), { wrapper: wrapper(client) });
    await renderHook(() => useGuardrailAssignmentCounts('management'), {
      wrapper: wrapper(client),
    });
    await renderHook(() => useGuardrailAssignments('management', 'gr_1', true), {
      wrapper: wrapper(client),
    });
    await renderHook(() => useKeyInfo('management'), { wrapper: wrapper(client) });
    await renderHook(() => useModel('m_1'), { wrapper: wrapper(client) });
    await flush();
  }

  const sevenKeys = () => [
    queryKeys.modelEndpoints('m_1'),
    queryKeys.apiKey('h1', 'management', EPOCH_BEFORE),
    ['byok', 'management', EPOCH_BEFORE] as const,
    queryKeys.guardrails('management', EPOCH_BEFORE),
    queryKeys.guardrailAssignmentCounts('management', EPOCH_BEFORE),
    queryKeys.guardrailAssignments('management', 'gr_1', EPOCH_BEFORE),
    guardrailMemberAssignmentsKey('management', 'gr_1', EPOCH_BEFORE),
  ];

  it('blurred: all seven gate both policies off, useKeyInfo reconnect off, useModel reconnect off', async () => {
    mockUseIsFocused.mockReturnValue(false);
    const client = makeClient();
    await renderAll(client);

    for (const key of sevenKeys()) {
      expect(optionsOf(client, key)?.refetchOnWindowFocus).toBe(false);
      expect(optionsOf(client, key)?.refetchOnReconnect).toBe(false);
    }
    expect(
      optionsOf(client, queryKeys.keyInfo('management', EPOCH_BEFORE))?.refetchOnReconnect
    ).toBe(false);
    expect(optionsOf(client, queryKeys.model('m_1'))?.refetchOnReconnect).toBe(false);
  });

  it('focused: the seven gate both policies on; useModel still never refetches on reconnect', async () => {
    mockUseIsFocused.mockReturnValue(true);
    const client = makeClient();
    await renderAll(client);

    for (const key of sevenKeys()) {
      expect(optionsOf(client, key)?.refetchOnWindowFocus).toBe(true);
      expect(optionsOf(client, key)?.refetchOnReconnect).toBe(true);
    }
    expect(
      optionsOf(client, queryKeys.keyInfo('management', EPOCH_BEFORE))?.refetchOnReconnect
    ).toBe(true);
    expect(optionsOf(client, queryKeys.model('m_1'))?.refetchOnReconnect).toBe(false);
    expect(optionsOf(client, queryKeys.model('m_1'))?.refetchOnWindowFocus).toBe(false);
  });
});

/* --------------------------------------------------------- now bucket -- */

describe('useNowBucket app-active parking', () => {
  const originalState = AppState.currentState;

  function setNativeState(state: string | null) {
    (AppState as { currentState: string | null }).currentState = state;
  }

  it('does not roll while the app is backgrounded, and re-buckets on foreground return', async () => {
    const listeners: ((state: string) => void)[] = [];
    jest.spyOn(AppState, 'addEventListener').mockImplementation(((
      _type: string,
      cb: (s: string) => void
    ) => {
      listeners.push(cb);
      return { remove: jest.fn() };
    }) as never);
    try {
      jest.useFakeTimers();
      jest.setSystemTime(new Date('2026-01-01T10:59:30.000Z'));
      setNativeState('active');
      mockUseIsFocused.mockReturnValue(true);
      const { result } = await renderHook(() => useNowBucket('24h', true));
      expect(result.current.toISOString()).toBe('2026-01-01T10:00:00.000Z');
      expect(listeners.length).toBeGreaterThan(0);

      setNativeState('background');
      await act(async () => {
        listeners[0]?.('background');
      });
      await act(async () => {
        jest.advanceTimersByTime(120_000);
      });
      expect(result.current.toISOString()).toBe('2026-01-01T10:00:00.000Z');

      setNativeState('active');
      await act(async () => {
        listeners[0]?.('active');
      });
      expect(result.current.toISOString()).toBe('2026-01-01T11:00:00.000Z');
    } finally {
      setNativeState(originalState as string | null);
      jest.restoreAllMocks();
    }
  });
});

/* ------------------------------------------- credentialed-write guard -- */

describe('credentialed mutation write guard', () => {
  function signalCapturing<T>(pending: Promise<T>) {
    let captured: AbortSignal | undefined;
    const impl = ((_input: unknown, signal?: AbortSignal) =>
      new Promise<T>((resolve, reject) => {
        captured = signal;
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        void pending.then(resolve, reject);
      })) as never;
    return { impl, signal: () => captured };
  }

  it('createApiKey threads a signal that aborts when the store leaves connected (no epoch bump)', async () => {
    const capture = signalCapturing(new Promise(() => undefined) as Promise<never>);
    mockedOpenrouter.createApiKey.mockImplementation(capture.impl);
    const client = makeClient();
    const { result } = await renderHook(() => useCreateApiKey('management'), {
      wrapper: wrapper(client),
    });
    let settled = false;
    await act(async () => {
      void result.current
        .mutateAsync({} as never)
        .catch(() => undefined)
        .then(() => {
          settled = true;
        });
    });
    await flush();
    expect(capture.signal()).toBeDefined();
    expect(capture.signal()?.aborted).toBe(false);

    await act(async () => {
      useCredentialStore.setState({ status: 'disconnected' });
    });
    await flush();
    expect(capture.signal()?.aborted).toBe(true);
    expect(settled).toBe(true);
  });

  it('assignment writes thread a signal that aborts on an epoch swap', async () => {
    let captured: AbortSignal | undefined;
    mockedOpenrouter.assignKeysToGuardrail.mockImplementation(
      ((_guardrailId: string, _ids: string[], signal?: AbortSignal) =>
        new Promise((_resolve, reject) => {
          captured = signal;
          signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        })) as never
    );
    const capture = { signal: () => captured };
    const client = makeClient();
    const { result } = await renderHook(() => useAssignKeys('management'), {
      wrapper: wrapper(client),
    });
    let settled = false;
    await act(async () => {
      void result.current
        .mutateAsync({ guardrailId: 'gr_1', ids: ['h1'] })
        .catch(() => undefined)
        .then(() => {
          settled = true;
        });
    });
    await flush();
    expect(capture.signal()).toBeDefined();

    await act(async () => {
      useCredentialStore.setState({ epoch: EPOCH_AFTER });
    });
    await flush();
    expect(capture.signal()?.aborted).toBe(true);
    expect(settled).toBe(true);
  });
});

/* ----------------------------------------------------- hostile ids -- */

describe('guardrail-id hardening', () => {
  it('countGuardrailAssignments counts constructor/__proto__ ids as own entries without polluting globals', () => {
    const counts = countGuardrailAssignments(
      [
        { guardrail_id: 'constructor' },
        { guardrail_id: '__proto__' },
        { guardrail_id: 'constructor' },
      ] as never,
      [{ guardrail_id: '__proto__' }] as never
    );
    expect(Object.keys(counts.byGuardrailId).sort()).toEqual(['__proto__', 'constructor']);
    expect(counts.byGuardrailId['constructor']).toEqual({ keyCount: 2, memberCount: 0 });
    expect(counts.byGuardrailId['__proto__']).toEqual({ keyCount: 1, memberCount: 1 });
    expect((Object as unknown as Record<string, unknown>)['keyCount']).toBeUndefined();
    expect(Object.getPrototypeOf(counts.byGuardrailId)).toBeNull();
  });

  it('the assignment delta fold creates a numeric __proto__ entry instead of folding into Object.prototype', async () => {
    mockedOpenrouter.assignKeysToGuardrail.mockResolvedValue(2 as never);
    const client = makeClient();
    const countsKey = queryKeys.guardrailAssignmentCounts('management', EPOCH_BEFORE);
    client.setQueryData(countsKey, {
      byGuardrailId: {},
      keyCount: 0,
      memberCount: 0,
    });
    const { result } = await renderHook(() => useAssignKeys('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await result.current.mutateAsync({ guardrailId: '__proto__', ids: ['h1', 'h2'] });
    });
    const counts = client.getQueryData<{
      byGuardrailId: Record<string, { keyCount: number; memberCount: number }>;
      keyCount: number;
      memberCount: number;
    }>(countsKey);
    expect(counts?.byGuardrailId['__proto__']).toEqual({ keyCount: 2, memberCount: 0 });
    expect(counts?.keyCount).toBe(2);
    expect(Number.isNaN(counts?.byGuardrailId['__proto__']?.keyCount)).toBe(false);
  });
});

/* ------------------------------------- refetchType-none settles -- */

describe('update settles that already wrote the server record', () => {
  it('useUpdateByokCredential invalidates with refetchType none on success', async () => {
    mockedOpenrouter.updateByokCredential.mockResolvedValue({ id: 'b1' } as never);
    const client = makeClient();
    jest.spyOn(client, 'invalidateQueries');
    const listKey = ['byok', 'management', EPOCH_BEFORE] as const;
    client.setQueryData(listKey, { data: [{ id: 'b1' }], totalCount: 1 });
    const { result } = await renderHook(() => useUpdateByokCredential('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await result.current.mutateAsync({ id: 'b1', input: {} as never });
    });
    const calls = invalidateCallsWith(client, listKey);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c[0]?.refetchType === 'none')).toBe(true);
  });

  it('useUpdateGuardrail invalidates with refetchType none on success', async () => {
    mockedOpenrouter.updateGuardrail.mockResolvedValue({ id: 'gr_1' } as never);
    const client = makeClient();
    jest.spyOn(client, 'invalidateQueries');
    const listKey = queryKeys.guardrails('management', EPOCH_BEFORE);
    client.setQueryData(listKey, { data: [{ id: 'gr_1' }], totalCount: 1 });
    const { result } = await renderHook(() => useUpdateGuardrail('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await result.current.mutateAsync({ id: 'gr_1', input: {} as never });
    });
    const calls = invalidateCallsWith(client, listKey);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c[0]?.refetchType === 'none')).toBe(true);
  });

  it('a members assignment settle invalidates only the members list, not the keys walk', async () => {
    mockedOpenrouter.unassignMembersFromGuardrail.mockResolvedValue(1 as never);
    const client = makeClient();
    jest.spyOn(client, 'invalidateQueries');
    const { result } = await renderHook(() => useUnassignMembers('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await result.current.mutateAsync({ guardrailId: 'gr_1', ids: ['u1'] });
    });
    expect(
      invalidateCallsWith(client, guardrailMemberAssignmentsKey('management', 'gr_1', EPOCH_BEFORE))
    ).toHaveLength(1);
    expect(
      invalidateCallsWith(
        client,
        queryKeys.guardrailAssignments('management', 'gr_1', EPOCH_BEFORE)
      )
    ).toHaveLength(0);
  });
});

/* ------------------------------------------- ambiguous-create classifier -- */

describe('isAmbiguousCreateFailure', () => {
  const err = (kind: ConstructorParameters<typeof ApiError>[0]['kind'], status?: number) =>
    new ApiError({ kind, status, message: 'x' });

  it.each([
    ['timeout', err('timeout')],
    ['offline', err('offline')],
    ['server', err('server', 500)],
    ['unknown', err('unknown')],
    ['parse', err('parse')],
    ['bad_request 408', err('bad_request', 408)],
  ] as const)('classifies %s as ambiguous (may have committed)', (_label, error) => {
    expect(isAmbiguousCreateFailure(error)).toBe(true);
  });

  it.each([
    ['bad_request 400', err('bad_request', 400)],
    ['bad_request no status', err('bad_request')],
    ['unauthorized', err('unauthorized', 401)],
    ['forbidden', err('forbidden', 403)],
    ['forbidden_management_key', err('forbidden_management_key', 403)],
    ['rate_limited', err('rate_limited', 429)],
    ['not_found', err('not_found', 404)],
    ['insufficient_credits', err('insufficient_credits', 402)],
    ['cancelled', err('cancelled')],
  ] as const)('classifies %s as safe to retry plainly', (_label, error) => {
    expect(isAmbiguousCreateFailure(error)).toBe(false);
  });

  it.each([
    ['plain Error', new Error('boom')],
    ['string', 'boom'],
    ['null', null],
    ['undefined', undefined],
  ] as const)('classifies non-ApiError %s as not ambiguous', (_label, error) => {
    expect(isAmbiguousCreateFailure(error)).toBe(false);
  });
});

describe('create mutations invalidate the list only on ambiguous failure', () => {
  const timeout = () => new ApiError({ kind: 'timeout', message: 'slow' });
  const badRequest = () => new ApiError({ kind: 'bad_request', status: 400, message: 'no' });

  it('useCreateApiKey: timeout invalidates the list, 400 does not', async () => {
    const client = makeClient();
    jest.spyOn(client, 'invalidateQueries');
    const listKey = queryKeys.apiKeys('management', EPOCH_BEFORE);
    mockedOpenrouter.createApiKey.mockRejectedValue(timeout());
    const first = await renderHook(() => useCreateApiKey('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await first.result.current.mutateAsync({} as never).catch(() => undefined);
    });
    expect(invalidateCallsWith(client, listKey)).toHaveLength(1);

    jest.clearAllMocks();
    mockedOpenrouter.createApiKey.mockRejectedValue(badRequest());
    const second = await renderHook(() => useCreateApiKey('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await second.result.current.mutateAsync({} as never).catch(() => undefined);
    });
    expect(invalidateCallsWith(client, listKey)).toHaveLength(0);
  });

  it('useCreateByokCredential: timeout invalidates the list, 400 does not', async () => {
    const client = makeClient();
    jest.spyOn(client, 'invalidateQueries');
    const listKey = ['byok', 'management', EPOCH_BEFORE] as const;
    mockedOpenrouter.createByokCredential.mockRejectedValue(timeout());
    const first = await renderHook(() => useCreateByokCredential('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await first.result.current.mutateAsync({} as never).catch(() => undefined);
    });
    expect(invalidateCallsWith(client, listKey)).toHaveLength(1);

    jest.clearAllMocks();
    mockedOpenrouter.createByokCredential.mockRejectedValue(badRequest());
    const second = await renderHook(() => useCreateByokCredential('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await second.result.current.mutateAsync({} as never).catch(() => undefined);
    });
    expect(invalidateCallsWith(client, listKey)).toHaveLength(0);
  });

  it('useCreateGuardrail: timeout invalidates the list (never counts), 400 does not', async () => {
    const client = makeClient();
    jest.spyOn(client, 'invalidateQueries');
    const listKey = queryKeys.guardrails('management', EPOCH_BEFORE);
    const countsKey = queryKeys.guardrailAssignmentCounts('management', EPOCH_BEFORE);
    mockedOpenrouter.createGuardrail.mockRejectedValue(timeout());
    const first = await renderHook(() => useCreateGuardrail('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await first.result.current.mutateAsync({} as never).catch(() => undefined);
    });
    expect(invalidateCallsWith(client, listKey)).toHaveLength(1);
    expect(invalidateCallsWith(client, countsKey)).toHaveLength(0);

    jest.clearAllMocks();
    mockedOpenrouter.createGuardrail.mockRejectedValue(badRequest());
    const second = await renderHook(() => useCreateGuardrail('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await second.result.current.mutateAsync({} as never).catch(() => undefined);
    });
    expect(invalidateCallsWith(client, listKey)).toHaveLength(0);
    expect(invalidateCallsWith(client, countsKey)).toHaveLength(0);
  });

  it('useCreateGuardrail success invalidates the list only, never the counts walks', async () => {
    mockedOpenrouter.createGuardrail.mockResolvedValue({ id: 'gr_9' } as never);
    const client = makeClient();
    jest.spyOn(client, 'invalidateQueries');
    const { result } = await renderHook(() => useCreateGuardrail('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await result.current.mutateAsync({} as never);
    });
    expect(
      invalidateCallsWith(client, queryKeys.guardrails('management', EPOCH_BEFORE))
    ).toHaveLength(1);
    expect(
      invalidateCallsWith(client, queryKeys.guardrailAssignmentCounts('management', EPOCH_BEFORE))
    ).toHaveLength(0);
  });
});
