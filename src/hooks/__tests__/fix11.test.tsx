/**
 * fix-11 lane pins for `src/hooks/queries.ts`:
 *
 *  - the now-bucket timer parks while its tab is blurred and re-buckets
 *    exactly once on return (no periodic fetches for tabs nobody sees);
 *  - `useModel` seeds reactively from a catalog that lands after mount, and
 *    a newer catalog record replaces a cached detail record;
 *  - per-model/generation queries carry the 5-minute gcTime;
 *  - the member-assignments key ends with the credential epoch;
 *  - structural sharing is back on for members/workspaces (stable data
 *    identity across byte-identical refetches);
 *  - stack-screen roster/budget hooks gate focus+reconnect refetch on
 *    navigation focus, and `useModels` refreshes on tab return but never
 *    on reconnect;
 *  - `normalizeListResponse` never invents a total for a bare array;
 *  - the three mutations that lacked the epoch guard (delete BYOK, upsert
 *    budget, delete budget) invalidate nothing after a swap, budget writes
 *    abort their pinned-secret retries on swap, and budget saves no longer
 *    refetch the workspaces list;
 *  - converged (404) budget/guardrail deletes settle as success inside the
 *    mutationFn, while a `bad_request` still fails.
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react-native';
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
  guardrailMemberAssignmentsKey,
  normalizeListResponse,
  queryKeys,
  useAllApiKeys,
  useAllOrganizationMembers,
  useDeleteByokCredential,
  useDeleteGuardrail as useDeleteGuardrailHook,
  useDeleteWorkspaceBudget,
  useGeneration,
  useGuardrailAssignments,
  useModel,
  useModelEndpoints,
  useModels,
  useNowBucket,
  useOrganizationMembers,
  useUnassignMembers,
  useUpsertWorkspaceBudget,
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
      // Mirrors `_layout`'s client default so inherited gcTime reads truthfully.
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

async function swapEpoch() {
  await act(async () => {
    useCredentialStore.setState({ epoch: EPOCH_AFTER });
  });
}

function invalidateCallsWith(client: QueryClient, queryKey: readonly unknown[]) {
  const spy = client.invalidateQueries as unknown as jest.Mock;
  return spy.mock.calls.filter(
    (call) => JSON.stringify(call[0]?.queryKey) === JSON.stringify(queryKey)
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  mockUseIsFocused.mockReturnValue(true);
  useCredentialStore.setState({ epoch: EPOCH_BEFORE, status: 'connected' });
});

/* ------------------------------------------------------------ now bucket -- */

describe('useNowBucket focus parking', () => {
  function useBucketWithFlippableFocus() {
    const [focused, setFocused] = React.useState(false);
    mockUseIsFocused.mockReturnValue(focused);
    return { bucket: useNowBucket('24h', true), setFocused };
  }

  it('does not roll while blurred, and re-buckets once on return', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-01-01T10:59:30.000Z'));
    const { result } = await renderHook(() => useBucketWithFlippableFocus());
    expect(result.current.bucket.toISOString()).toBe('2026-01-01T10:00:00.000Z');

    // The hour boundary passes blurred: no timer, no roll.
    await act(async () => {
      jest.advanceTimersByTime(120_000);
    });
    expect(result.current.bucket.toISOString()).toBe('2026-01-01T10:00:00.000Z');

    // Return: the render-phase re-bucket recomputes synchronously.
    await act(async () => {
      result.current.setFocused(true);
    });
    expect(result.current.bucket.toISOString()).toBe('2026-01-01T11:00:00.000Z');
  });
});

/* --------------------------------------------------------------- useModel -- */

describe('useModel catalog seed', () => {
  it('seeds from a catalog that lands after mount, and a newer catalog replaces the detail record', async () => {
    mockedOpenrouter.fetchModel.mockImplementation(() => new Promise(() => undefined));
    const client = makeClient();
    const { result } = await renderHook(() => useModel('m_1'), { wrapper: wrapper(client) });
    await flush();
    expect(result.current.data).toBeUndefined();

    await act(async () => {
      client.setQueryData(queryKeys.models(), [{ id: 'm_1', name: 'CatalogV1' }], {
        updatedAt: 1_000_000,
      });
    });
    await flush();
    expect(result.current.data).toMatchObject({ name: 'CatalogV1' });

    // A pull-to-refresh elsewhere brings v2; the next detail visit must not
    // keep serving v1 from cache.
    await act(async () => {
      client.setQueryData(queryKeys.models(), [{ id: 'm_1', name: 'CatalogV2' }], {
        updatedAt: 2_000_000,
      });
    });
    await flush();
    await flush();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(result.current.data).toMatchObject({ name: 'CatalogV2' });

    // An older catalog snapshot never overwrites the newer detail record.
    await act(async () => {
      client.setQueryData(queryKeys.models(), [{ id: 'm_1', name: 'CatalogV0' }], {
        updatedAt: 1_500_000,
      });
    });
    await flush();
    expect(result.current.data).toMatchObject({ name: 'CatalogV2' });
  });
});

/* ---------------------------------------------------------------- gcTime -- */

describe('gcTime on per-model keys', () => {
  it('useModelEndpoints/useModel gcTime covers their 60m staleTime; useGeneration inherits the 30m default over its 10m staleTime', async () => {
    mockedOpenrouter.fetchModelEndpoints.mockResolvedValue([] as never);
    mockedOpenrouter.fetchModel.mockResolvedValue({ id: 'm_1' } as never);
    mockedOpenrouter.fetchGeneration.mockResolvedValue({ id: 'g_1' } as never);
    const client = makeClient();
    await renderHook(() => useModelEndpoints('m_1'), { wrapper: wrapper(client) });
    await renderHook(() => useModel('m_1'), { wrapper: wrapper(client) });
    await renderHook(() => useGeneration('g_1'), { wrapper: wrapper(client) });
    await flush();

    const gcOf = (key: readonly unknown[]) =>
      client
        .getQueryCache()
        .getAll()
        .find((q) => JSON.stringify(q.queryKey) === JSON.stringify(key))?.options.gcTime;
    expect(gcOf(queryKeys.modelEndpoints('m_1'))).toBe(60 * 60_000);
    expect(gcOf(queryKeys.model('m_1'))).toBe(60 * 60_000);
    // No override: inherits the client default (30m, mirrored by the
    // harness above), which outlives the 10m staleTime — unlike the old
    // 5m override that deleted retained data inside its freshness window.
    expect(gcOf(queryKeys.generation('g_1', EPOCH_BEFORE))).toBe(30 * 60_000);
  });

  it('useModelEndpoints refetches on window focus (small payload, 60m staleTime)', async () => {
    mockedOpenrouter.fetchModelEndpoints.mockResolvedValue([] as never);
    const client = makeClient();
    await renderHook(() => useModelEndpoints('m_1'), { wrapper: wrapper(client) });
    await flush();
    const options = client
      .getQueryCache()
      .getAll()
      .find((q) => JSON.stringify(q.queryKey) === JSON.stringify(queryKeys.modelEndpoints('m_1')))
      ?.options as { refetchOnWindowFocus?: unknown } | undefined;
    expect(options?.refetchOnWindowFocus).toBe(true);
  });
});

/* ------------------------------------------------- members key epoch tail -- */

describe('member-assignments key', () => {
  it('ends with the credential epoch', async () => {
    mockedOpenrouter.fetchAllGuardrailKeyAssignments.mockResolvedValue({
      data: [],
      totalCount: 0,
    } as never);
    mockedOpenrouter.fetchAllGuardrailMemberAssignments.mockResolvedValue({
      data: [],
      totalCount: 0,
    } as never);
    const client = makeClient();
    await renderHook(() => useGuardrailAssignments('management', 'gr_1', true), {
      wrapper: wrapper(client),
    });
    await flush();

    const keys = client
      .getQueryCache()
      .getAll()
      .map((q) => q.queryKey);
    const members = keys.find(
      (k) =>
        JSON.stringify(k) ===
        JSON.stringify(guardrailMemberAssignmentsKey('management', 'gr_1', EPOCH_BEFORE))
    );
    expect(members).toBeDefined();
    expect(members?.[members.length - 1]).toBe(EPOCH_BEFORE);
    expect(typeof members?.[members.length - 1]).toBe('number');
  });
});

/* ------------------------------------------------------ structural sharing -- */

describe('structural sharing on rosters', () => {
  it('a byte-identical refetch keeps the previous data identity', async () => {
    const row = { id: 'u_1', email: 'a@example.com' };
    mockedOpenrouter.fetchOrganizationMembers.mockImplementation(
      async () => ({ data: [{ ...row }], totalCount: 1 }) as never
    );
    const client = makeClient();
    const { result } = await renderHook(() => useOrganizationMembers('management'), {
      wrapper: wrapper(client),
    });
    await flush();
    const first = result.current.data;
    expect(first?.length).toBe(1);
    expect(first?.[0]).toMatchObject({ id: 'u_1' });

    await act(async () => {
      await result.current.refetch();
    });
    expect(result.current.data).toBe(first);
  });
});

/* ----------------------------------------------------------- focus gating -- */

describe('focus-gated refetch policies', () => {
  function optionsOf(client: QueryClient, key: readonly unknown[]) {
    return client
      .getQueryCache()
      .getAll()
      .find((q) => JSON.stringify(q.queryKey) === JSON.stringify(key))?.options as
      | {
          gcTime?: number;
          refetchOnWindowFocus?: unknown;
          refetchOnReconnect?: unknown;
        }
      | undefined;
  }

  it('stack-screen hooks gate window-focus and reconnect on navigation focus', async () => {
    mockUseIsFocused.mockReturnValue(false);
    mockedOpenrouter.fetchOrganizationMembers.mockResolvedValue({
      data: [],
      totalCount: 0,
    } as never);
    mockedOpenrouter.fetchWorkspaces.mockResolvedValue({ data: [], totalCount: 0 } as never);
    mockedOpenrouter.fetchAllApiKeys.mockResolvedValue([] as never);
    mockedOpenrouter.fetchWorkspaceBudgets.mockResolvedValue([] as never);
    const client = makeClient();
    await renderHook(() => useOrganizationMembers('management'), { wrapper: wrapper(client) });
    await renderHook(() => useAllApiKeys('management'), { wrapper: wrapper(client) });
    await renderHook(() => useAllOrganizationMembers('management'), { wrapper: wrapper(client) });
    await renderHook(() => useWorkspaceBudgetsWithEpoch('management', 'ws_1', EPOCH_BEFORE), {
      wrapper: wrapper(client),
    });
    await flush();

    expect(
      optionsOf(client, queryKeys.organizationMembers('management', EPOCH_BEFORE))
        ?.refetchOnWindowFocus
    ).toBe(false);
    expect(
      optionsOf(client, ['organization', 'members-all', 'management', EPOCH_BEFORE])
        ?.refetchOnWindowFocus
    ).toBe(false);
    expect(
      optionsOf(client, ['organization', 'members-all', 'management', EPOCH_BEFORE])
        ?.refetchOnReconnect
    ).toBe(false);
    expect(
      optionsOf(client, ['keys', 'list-all', 'management', EPOCH_BEFORE])?.refetchOnReconnect
    ).toBe(false);
    expect(
      optionsOf(client, ['workspaces', 'budgets', 'ws_1', EPOCH_BEFORE])?.refetchOnWindowFocus
    ).toBe(false);

    // The public catalog never refetches on reconnect, blurred or not.
    mockedOpenrouter.fetchModels.mockResolvedValue([] as never);
    await renderHook(() => useModels(), { wrapper: wrapper(client) });
    await flush();
    expect(optionsOf(client, queryKeys.models())?.refetchOnReconnect).toBe(false);
    expect(optionsOf(client, queryKeys.models())?.refetchOnWindowFocus).toBe(false);
    // Member rosters (emails) are retained only 5 minutes once unmounted.
    expect(
      optionsOf(client, queryKeys.organizationMembers('management', EPOCH_BEFORE))?.gcTime
    ).toBe(5 * 60_000);
    expect(
      optionsOf(client, ['organization', 'members-all', 'management', EPOCH_BEFORE])?.gcTime
    ).toBe(5 * 60_000);
  });
});

describe('useModels tab return', () => {
  function useModelsWithFlippableFocus() {
    const [focused, setFocused] = React.useState(false);
    mockUseIsFocused.mockReturnValue(focused);
    return { query: useModels(), setFocused };
  }

  it('refetches a stale catalog once on tab return, not on reconnect', async () => {
    mockedOpenrouter.fetchModels.mockResolvedValue([{ id: 'm_1' }] as never);
    const client = makeClient();
    const { result } = await renderHook(() => useModelsWithFlippableFocus(), {
      wrapper: wrapper(client),
    });
    await flush();
    expect(mockedOpenrouter.fetchModels).toHaveBeenCalledTimes(1);

    // Age the catalog past its 1h staleTime, then return to the tab.
    await act(async () => {
      client.setQueryData(queryKeys.models(), [{ id: 'm_1' }], {
        updatedAt: Date.now() - 2 * 60 * 60_000,
      });
    });
    await act(async () => {
      result.current.setFocused(true);
    });
    await flush();
    expect(mockedOpenrouter.fetchModels).toHaveBeenCalledTimes(2);
  });
});

/* ---------------------------------------------------- normalizeListResponse -- */

describe('normalizeListResponse', () => {
  it('reports an unknown total for a bare array, never its length', () => {
    expect(normalizeListResponse([1, 2, 3])).toEqual({ data: [1, 2, 3], totalCount: null });
  });

  it('keeps an explicit object total, including beyond the page held', () => {
    expect(normalizeListResponse({ data: [1], totalCount: 42 })).toEqual({
      data: [1],
      totalCount: 42,
    });
    expect(normalizeListResponse({ data: [1], total_count: 7 })).toEqual({
      data: [1],
      totalCount: 7,
    });
  });
});

/* ---------------------------------------------------------- epoch guards -- */

describe('delete BYOK epoch guard', () => {
  it('invalidates epoch-qualified BYOK key on success in the same epoch', async () => {
    mockedOpenrouter.deleteByokCredential.mockResolvedValue(undefined as never);
    const client = makeClient();
    jest.spyOn(client, 'invalidateQueries');
    const { result } = await renderHook(() => useDeleteByokCredential('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await result.current.mutateAsync('byok_1');
    });
    expect(invalidateCallsWith(client, ['byok', 'management', EPOCH_BEFORE])).toHaveLength(1);
  });

  it('a delete settling after a swap invalidates nothing under either epoch', async () => {
    const pending = deferred<never>();
    mockedOpenrouter.deleteByokCredential.mockImplementation(() => pending.promise);
    const client = makeClient();
    jest.spyOn(client, 'invalidateQueries');
    const { result } = await renderHook(() => useDeleteByokCredential('management'), {
      wrapper: wrapper(client),
    });
    let mutating!: Promise<unknown>;
    await act(async () => {
      mutating = result.current.mutateAsync('byok_1').catch(() => undefined);
    });
    await flush();
    await swapEpoch();
    pending.resolve(undefined as never);
    await act(async () => {
      await mutating;
    });
    await flush();
    expect(invalidateCallsWith(client, ['byok', 'management', EPOCH_AFTER])).toHaveLength(0);
    expect(invalidateCallsWith(client, ['byok', 'management', EPOCH_BEFORE])).toHaveLength(0);
  });
});

describe('workspace budget mutations', () => {
  const budgetsKey = (epoch: number) => ['workspaces', 'budgets', 'ws_1', epoch] as const;
  const listKey = (epoch: number) => ['workspaces', 'management', epoch] as const;

  it('upsert invalidates budgets only — never the workspaces list — in the same epoch', async () => {
    mockedOpenrouter.upsertWorkspaceBudget.mockResolvedValue({} as never);
    const client = makeClient();
    jest.spyOn(client, 'invalidateQueries');
    const { result } = await renderHook(() => useUpsertWorkspaceBudget('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await result.current.mutateAsync({
        workspaceId: 'ws_1',
        interval: 'monthly',
        limitUsd: 10,
      });
    });
    expect(invalidateCallsWith(client, budgetsKey(EPOCH_BEFORE))).toHaveLength(1);
    expect(invalidateCallsWith(client, listKey(EPOCH_BEFORE))).toHaveLength(0);
  });

  it('a failed upsert still invalidates budgets in the same epoch (lost-response re-read)', async () => {
    mockedOpenrouter.upsertWorkspaceBudget.mockRejectedValue(new Error('response lost'));
    const client = makeClient();
    jest.spyOn(client, 'invalidateQueries');
    const { result } = await renderHook(() => useUpsertWorkspaceBudget('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await result.current
        .mutateAsync({ workspaceId: 'ws_1', interval: 'monthly', limitUsd: 10 })
        .catch(() => undefined);
    });
    await flush();
    expect(invalidateCallsWith(client, budgetsKey(EPOCH_BEFORE))).toHaveLength(1);
  });

  it('a failed delete still invalidates budgets in the same epoch', async () => {
    mockedOpenrouter.deleteWorkspaceBudget.mockRejectedValue(new Error('response lost'));
    const client = makeClient();
    jest.spyOn(client, 'invalidateQueries');
    const { result } = await renderHook(() => useDeleteWorkspaceBudget('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await result.current
        .mutateAsync({ workspaceId: 'ws_1', interval: 'monthly' })
        .catch(() => undefined);
    });
    await flush();
    expect(invalidateCallsWith(client, budgetsKey(EPOCH_BEFORE))).toHaveLength(1);
  });

  it('a failed upsert settling after a swap invalidates nothing', async () => {
    const pending = deferred<never>();
    mockedOpenrouter.upsertWorkspaceBudget.mockImplementation(() => pending.promise);
    const client = makeClient();
    jest.spyOn(client, 'invalidateQueries');
    const { result } = await renderHook(() => useUpsertWorkspaceBudget('management'), {
      wrapper: wrapper(client),
    });
    let mutating!: Promise<unknown>;
    await act(async () => {
      mutating = result.current
        .mutateAsync({ workspaceId: 'ws_1', interval: 'monthly', limitUsd: 10 })
        .catch(() => undefined);
    });
    await flush();
    await swapEpoch();
    pending.reject(new Error('response lost'));
    await act(async () => {
      await mutating;
    });
    await flush();
    expect(invalidateCallsWith(client, budgetsKey(EPOCH_AFTER))).toHaveLength(0);
    expect(invalidateCallsWith(client, budgetsKey(EPOCH_BEFORE))).toHaveLength(0);
  });

  it('an upsert settling after a swap invalidates nothing', async () => {
    const pending = deferred<never>();
    mockedOpenrouter.upsertWorkspaceBudget.mockImplementation(() => pending.promise);
    const client = makeClient();
    jest.spyOn(client, 'invalidateQueries');
    const { result } = await renderHook(() => useUpsertWorkspaceBudget('management'), {
      wrapper: wrapper(client),
    });
    let mutating!: Promise<unknown>;
    await act(async () => {
      mutating = result.current
        .mutateAsync({ workspaceId: 'ws_1', interval: 'monthly', limitUsd: 10 })
        .catch(() => undefined);
    });
    await flush();
    await swapEpoch();
    pending.resolve({} as never);
    await act(async () => {
      await mutating;
    });
    await flush();
    expect(invalidateCallsWith(client, budgetsKey(EPOCH_AFTER))).toHaveLength(0);
    expect(invalidateCallsWith(client, budgetsKey(EPOCH_BEFORE))).toHaveLength(0);
    expect(invalidateCallsWith(client, listKey(EPOCH_AFTER))).toHaveLength(0);
  });

  it('aborts the pinned-secret write signal when the credential swaps mid-flight', async () => {
    let capturedSignal: AbortSignal | undefined;
    mockedOpenrouter.upsertWorkspaceBudget.mockImplementation(
      (_ws: string, _interval: string, _limit: number, signal?: AbortSignal) =>
        new Promise((_resolve, reject) => {
          capturedSignal = signal;
          signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        })
    );
    const client = makeClient();
    const { result } = await renderHook(() => useUpsertWorkspaceBudget('management'), {
      wrapper: wrapper(client),
    });
    let settled = false;
    await act(async () => {
      void result.current
        .mutateAsync({ workspaceId: 'ws_1', interval: 'monthly', limitUsd: 10 })
        .catch(() => undefined)
        .then(() => {
          settled = true;
        });
    });
    await flush();
    expect(capturedSignal).toBeDefined();

    await swapEpoch();
    // The guard polls at 50ms; give it room under real timers.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    expect(capturedSignal?.aborted).toBe(true);
    expect(settled).toBe(true);
    expect(mockedOpenrouter.upsertWorkspaceBudget).toHaveBeenCalledTimes(1);
  });

  it('a converged 404 budget delete settles as success and invalidates budgets', async () => {
    mockedOpenrouter.deleteWorkspaceBudget.mockRejectedValue(
      new ApiError({ kind: 'not_found', status: 404, message: 'gone' })
    );
    const client = makeClient();
    jest.spyOn(client, 'invalidateQueries');
    const { result } = await renderHook(() => useDeleteWorkspaceBudget('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await result.current.mutateAsync({ workspaceId: 'ws_1', interval: 'monthly' });
    });
    expect(invalidateCallsWith(client, budgetsKey(EPOCH_BEFORE))).toHaveLength(1);
    expect(invalidateCallsWith(client, listKey(EPOCH_BEFORE))).toHaveLength(0);
  });

  it('a bad_request budget delete (failed deleted:true assertion) still fails', async () => {
    mockedOpenrouter.deleteWorkspaceBudget.mockRejectedValue(
      new ApiError({ kind: 'bad_request', status: 400, message: 'not confirmed' })
    );
    const client = makeClient();
    const { result } = await renderHook(() => useDeleteWorkspaceBudget('management'), {
      wrapper: wrapper(client),
    });
    let caught: unknown;
    await act(async () => {
      await result.current
        .mutateAsync({ workspaceId: 'ws_1', interval: 'monthly' })
        .catch((e: unknown) => {
          caught = e;
        });
    });
    expect(caught).toBeInstanceOf(ApiError);
  });
});

describe('converged guardrail delete', () => {
  it('a 404 delete settles as success (onSuccess cleanup runs) and invalidates only the list', async () => {
    mockedOpenrouter.deleteGuardrail.mockRejectedValue(
      new ApiError({ kind: 'not_found', status: 404, message: 'gone' })
    );
    const client = makeClient();
    jest.spyOn(client, 'invalidateQueries');
    const { result } = await renderHook(() => useDeleteGuardrailHook('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await result.current.mutateAsync('gr_1');
    });
    expect(
      invalidateCallsWith(client, queryKeys.guardrails('management', EPOCH_BEFORE))
    ).toHaveLength(1);
    // Counts are folded locally on delete now (no entry left to read), so
    // the two account-wide walks are not re-fired.
    expect(
      invalidateCallsWith(client, queryKeys.guardrailAssignmentCounts('management', EPOCH_BEFORE))
    ).toHaveLength(0);
  });
});

/* ------------------------------------------------------- assignment deltas -- */

describe('assignment mutation delta folding', () => {
  it('an unassign folds -delta into cached counts without any counts/list refetch', async () => {
    mockedOpenrouter.unassignMembersFromGuardrail.mockResolvedValue(1 as never);
    const client = makeClient();
    jest.spyOn(client, 'invalidateQueries');
    const countsKey = queryKeys.guardrailAssignmentCounts('management', EPOCH_BEFORE);
    client.setQueryData(countsKey, {
      byGuardrailId: { gr_1: { keyCount: 1, memberCount: 2 } },
      keyCount: 5,
      memberCount: 7,
    });
    const { result } = await renderHook(() => useUnassignMembers('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await result.current.mutateAsync({ guardrailId: 'gr_1', ids: ['user_1'] });
    });
    expect(client.getQueryData(countsKey)).toEqual({
      byGuardrailId: { gr_1: { keyCount: 1, memberCount: 1 } },
      keyCount: 5,
      memberCount: 6,
    });
    expect(invalidateCallsWith(client, countsKey)).toHaveLength(0);
    expect(
      invalidateCallsWith(client, queryKeys.guardrails('management', EPOCH_BEFORE))
    ).toHaveLength(0);
  });

  it('a failed assignment leaves cached counts untouched but invalidates them for a server re-read', async () => {
    mockedOpenrouter.unassignMembersFromGuardrail.mockRejectedValue(new Error('boom'));
    const client = makeClient();
    jest.spyOn(client, 'invalidateQueries');
    const countsKey = queryKeys.guardrailAssignmentCounts('management', EPOCH_BEFORE);
    const seeded = {
      byGuardrailId: { gr_1: { keyCount: 1, memberCount: 2 } },
      keyCount: 5,
      memberCount: 7,
    };
    client.setQueryData(countsKey, seeded);
    const { result } = await renderHook(() => useUnassignMembers('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await result.current
        .mutateAsync({ guardrailId: 'gr_1', ids: ['user_1'] })
        .catch(() => undefined);
    });
    expect(client.getQueryData(countsKey)).toEqual(seeded);
    // Counts are invalidated (never folded) on error: the write may have
    // committed server-side despite the lost response, so only the server's
    // totals can correct the cache.
    expect(invalidateCallsWith(client, countsKey)).toHaveLength(1);
    // The guardrail's own assignment lists still re-read on settle.
    expect(
      invalidateCallsWith(client, guardrailMemberAssignmentsKey('management', 'gr_1', EPOCH_BEFORE))
    ).toHaveLength(1);
  });
});
