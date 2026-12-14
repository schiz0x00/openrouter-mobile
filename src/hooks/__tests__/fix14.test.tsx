/**
 * fix-14 lane pins for `src/hooks/queries.ts`:
 *
 *  - `useApiKey` carries the list's 5-minute gated cadence, so a beyond-page
 *    key's detail keeps refreshing after the list observer switches off;
 *  - the catalog seed cancels the detail query `exact: true`, leaving an
 *    in-flight endpoints fetch alive to resolve (no permanent skeleton);
 *  - the Retry-After deadline timer honours the per-card stagger;
 *  - `withTotal` keeps array identity across a total-only refetch;
 *  - the credential-write revocation counter aborts a pinned-secret guard
 *    synchronously, while an ordinary supersession claim does not;
 *  - guardrail secondary reads stagger their return edge;
 *  - `useModels` keeps structural sharing so memoised rows bail out;
 *  - guardrail update/delete invalidate the list on error (a lost response
 *    may still have committed server-side).
 */

import {
  QueryClient,
  QueryClientProvider,
  focusManager,
  onlineManager,
} from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react-native';
import React from 'react';

jest.mock('expo-router', () => ({
  useIsFocused: jest.fn(),
}));

/* eslint-disable import/first -- the mock above must register before the imports below resolve `expo-router` */
import { useIsFocused } from 'expo-router';

import * as openrouter from '../../lib/api/openrouter';
import { ApiError } from '../../lib/api/errors';
import { claimCredentialSupersession } from '../../lib/storage/credentialSupersession';
import { useCredentialStore } from '../../state/credential';
import {
  claimCredentialWriteRevocation,
  settleCredentialWriteRevocation,
} from '../credentialWriteRevocation';
import {
  credentialWriteGuard,
  queryKeys,
  simpleHash,
  useApiKey,
  useDeleteGuardrail,
  useGuardrailAssignmentCounts,
  useModel,
  useModelEndpoints,
  useModels,
  useUpdateGuardrail,
  useWorkspaceBudgetsWithEpoch,
  withTotal,
} from '../queries';
/* eslint-enable import/first */

const mockUseIsFocused = useIsFocused as jest.MockedFunction<() => boolean>;
const mockedOpenrouter = openrouter as jest.Mocked<typeof openrouter>;

const EPOCH = 71;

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

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function invalidateCallsWith(client: QueryClient, key: readonly unknown[]) {
  const spy = client.invalidateQueries as unknown as jest.Mock;
  return spy.mock.calls.filter((call) => JSON.stringify(call[0]?.queryKey) === JSON.stringify(key));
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

/* ------------------------------------------------------------- #0 ------ */

describe('useApiKey polling cadence (#0)', () => {
  it('polls on the 5-minute list cadence while focused', async () => {
    jest.useFakeTimers();
    mockedOpenrouter.fetchApiKey.mockResolvedValue({ hash: 'h1' } as never);
    const client = makeClient();

    await renderHook(() => useApiKey('h1', 'management'), { wrapper: wrapper(client) });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(mockedOpenrouter.fetchApiKey).toHaveBeenCalledTimes(1);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(5 * 60_000);
    });
    expect(mockedOpenrouter.fetchApiKey).toHaveBeenCalledTimes(2);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(5 * 60_000);
    });
    expect(mockedOpenrouter.fetchApiKey).toHaveBeenCalledTimes(3);
  });

  it('never polls while blurred', async () => {
    jest.useFakeTimers();
    mockUseIsFocused.mockReturnValue(false);
    mockedOpenrouter.fetchApiKey.mockResolvedValue({ hash: 'h1' } as never);
    const client = makeClient();

    await renderHook(() => useApiKey('h1', 'management'), { wrapper: wrapper(client) });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(mockedOpenrouter.fetchApiKey).toHaveBeenCalledTimes(1);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(15 * 60_000);
    });
    expect(mockedOpenrouter.fetchApiKey).toHaveBeenCalledTimes(1);
  });
});

/* ------------------------------------------------------------- #1 ------ */

describe('catalog seed cancel is exact (#1)', () => {
  it('seeds the detail without aborting the in-flight endpoints fetch', async () => {
    const detailFetch = deferred<never>();
    const endpointsFetch = deferred<never>();
    mockedOpenrouter.fetchModel.mockImplementation(() => detailFetch.promise);
    mockedOpenrouter.fetchModelEndpoints.mockImplementation(() => endpointsFetch.promise);
    const client = makeClient();
    const cancelSpy = jest.spyOn(client, 'cancelQueries');

    const { result } = await renderHook(
      () => ({ model: useModel('m_1'), endpoints: useModelEndpoints('m_1') }),
      { wrapper: wrapper(client) }
    );
    await flush();
    expect(result.current.endpoints.data).toBeUndefined();

    await act(async () => {
      client.setQueryData(queryKeys.models(), [{ id: 'm_1', name: 'CatalogV1' }], {
        updatedAt: 1_000_000,
      });
    });
    await flush();
    await flush();
    await act(async () => {
      client.setQueryData(queryKeys.models(), [{ id: 'm_1', name: 'CatalogV2' }], {
        updatedAt: 2_000_000,
      });
    });
    await flush();
    await flush();

    // The seed cancel targeted the detail key exactly — never a prefix
    // that would also abort `['model', 'm_1', 'endpoints']`.
    const modelCancels = cancelSpy.mock.calls.filter(
      (c) => JSON.stringify(c[0]?.queryKey) === JSON.stringify(queryKeys.model('m_1'))
    );
    expect(modelCancels.length).toBeGreaterThan(0);
    expect(modelCancels.every((c) => c[0]?.exact === true)).toBe(true);

    // The endpoints fetch survives the seed and resolves normally.
    await act(async () => {
      endpointsFetch.resolve([{ provider: 'openai' }] as never);
    });
    await flush();
    expect(result.current.endpoints.data).toEqual([{ provider: 'openai' }]);
    expect(result.current.model.data).toMatchObject({ name: 'CatalogV2' });
  });
});

/* ------------------------------------------------------------- #2 ------ */

describe('Retry-After timer stagger (#2)', () => {
  it('fires the deadline refetch refetchDelayMs past the server-named wait', async () => {
    jest.useFakeTimers();
    // Pick an id with a non-zero stagger bucket.
    let workspaceId = 'ws_1';
    for (let i = 1; i < 50; i += 1) {
      if ((simpleHash(`ws_${i}`) % 8) * 250 > 0) {
        workspaceId = `ws_${i}`;
        break;
      }
    }
    const delayMs = (simpleHash(workspaceId) % 8) * 250;
    expect(delayMs).toBeGreaterThan(0);
    mockedOpenrouter.fetchWorkspaceBudgets
      .mockRejectedValueOnce(
        new ApiError({
          kind: 'rate_limited',
          status: 429,
          message: 'slow down',
          retryAfterUntil: Date.now() + 30_000,
        })
      )
      .mockResolvedValue([] as never);
    const client = makeClient();

    await renderHook(() => useWorkspaceBudgetsWithEpoch('management', workspaceId, EPOCH), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(mockedOpenrouter.fetchWorkspaceBudgets).toHaveBeenCalledTimes(1);

    // The server deadline passes, but the staggered timer has not fired.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(30_000);
    });
    expect(mockedOpenrouter.fetchWorkspaceBudgets).toHaveBeenCalledTimes(1);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(delayMs);
    });
    expect(mockedOpenrouter.fetchWorkspaceBudgets).toHaveBeenCalledTimes(2);
  });
});

/* ------------------------------------------------------------- #3 ------ */

describe('withTotal identity (#3)', () => {
  it('keeps the same array reference when only totalCount changes', () => {
    const rows = [{ id: 'a' }, { id: 'b' }];
    const first = withTotal(rows, 2);
    const second = withTotal(rows, 3);
    expect(second).toBe(first);
    expect(second.totalCount).toBe(3);
    expect([...second]).toEqual([{ id: 'a' }, { id: 'b' }]);
    expect(second.totalCount).toBe(3);
  });

  it('mints a new array for a new rows identity', () => {
    const rows = [{ id: 'a' }];
    const first = withTotal(rows, 1);
    const second = withTotal([...rows], 1);
    expect(second).not.toBe(first);
    expect(second).toEqual(first);
    expect(second.totalCount).toBe(1);
  });
});

/* ------------------------------------------------------------- #4 ------ */

describe('credential-write revocation (#4)', () => {
  it('a revocation claim aborts an in-flight guard synchronously; settle does not un-abort', () => {
    const guard = credentialWriteGuard();
    expect(guard.signal.aborted).toBe(false);

    const revocation = claimCredentialWriteRevocation();
    expect(guard.signal.aborted).toBe(true);
    guard.dispose();

    settleCredentialWriteRevocation(revocation);
    // The aborted signal stays aborted; a fresh guard starts clean.
    const fresh = credentialWriteGuard();
    expect(fresh.signal.aborted).toBe(false);
    fresh.dispose();
  });

  it('an ordinary supersession claim (every verify) does not abort writes', () => {
    const guard = credentialWriteGuard();
    claimCredentialSupersession();
    expect(guard.signal.aborted).toBe(false);
    guard.dispose();
  });
});

/* ------------------------------------------------------------- #5 ------ */

describe('guardrail return-edge stagger (#5)', () => {
  function useCountsWithFlippableFocus() {
    const [focused, setFocused] = React.useState(false);
    mockUseIsFocused.mockReturnValue(focused);
    return { query: useGuardrailAssignmentCounts('management'), setFocused };
  }

  it('the bulk counts walk is delayed on tab return, then fires', async () => {
    jest.useFakeTimers();
    mockedOpenrouter.fetchAllKeyAssignments.mockResolvedValue({ data: [], totalCount: 0 } as never);
    mockedOpenrouter.fetchAllMemberAssignments.mockResolvedValue({
      data: [],
      totalCount: 0,
    } as never);
    const client = makeClient();

    const { result } = await renderHook(() => useCountsWithFlippableFocus(), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(mockedOpenrouter.fetchAllKeyAssignments).toHaveBeenCalledTimes(1);

    // Age past the 5-minute stale window while blurred, then return.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(6 * 60_000);
    });
    await act(async () => {
      result.current.setFocused(true);
      await jest.advanceTimersByTimeAsync(0);
    });
    // Staggered: not fired in the return frame.
    expect(mockedOpenrouter.fetchAllKeyAssignments).toHaveBeenCalledTimes(1);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(500);
    });
    expect(mockedOpenrouter.fetchAllKeyAssignments).toHaveBeenCalledTimes(2);
  });
});

/* ------------------------------------------------------------- #6 ------ */

describe('useModels structural sharing (#6)', () => {
  it('reuses row identity across a byte-identical refetch', async () => {
    mockedOpenrouter.fetchModels.mockImplementation(() =>
      Promise.resolve([{ id: 'm_1', name: 'Same' }] as never)
    );
    const client = makeClient();

    const { result } = await renderHook(() => useModels(), { wrapper: wrapper(client) });
    await flush();
    await flush();
    const firstData = result.current.data;
    const firstRow = firstData?.[0];
    expect(firstRow).toBeDefined();

    await act(async () => {
      await result.current.refetch();
    });
    await flush();

    expect(result.current.data).toBe(firstData);
    expect(result.current.data?.[0]).toBe(firstRow);
  });
});

/* ------------------------------------------------------------- #8 ------ */

describe('guardrail mutation error invalidation (#8)', () => {
  it('useUpdateGuardrail invalidates the list on error', async () => {
    mockedOpenrouter.updateGuardrail.mockRejectedValue(
      new ApiError({ kind: 'server', status: 503, message: 'down' })
    );
    const client = makeClient();
    jest.spyOn(client, 'invalidateQueries');
    const listKey = queryKeys.guardrails('management', EPOCH);
    client.setQueryData(listKey, { data: [{ id: 'gr_1', name: 'Old' }], totalCount: 1 });

    const { result } = await renderHook(() => useUpdateGuardrail('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await result.current.mutateAsync({ id: 'gr_1', input: {} as never }).catch(() => undefined);
    });
    await flush();

    const calls = invalidateCallsWith(client, listKey);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c[0]?.refetchType !== 'none')).toBe(true);
  });

  it('useDeleteGuardrail invalidates the list on a genuine (non-converged) error', async () => {
    mockedOpenrouter.deleteGuardrail.mockRejectedValue(
      new ApiError({ kind: 'server', status: 503, message: 'down' })
    );
    const client = makeClient();
    jest.spyOn(client, 'invalidateQueries');
    const listKey = queryKeys.guardrails('management', EPOCH);
    client.setQueryData(listKey, { data: [{ id: 'gr_1' }], totalCount: 1 });

    const { result } = await renderHook(() => useDeleteGuardrail('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await result.current.mutateAsync('gr_1').catch(() => undefined);
    });
    await flush();

    expect(invalidateCallsWith(client, listKey).length).toBeGreaterThan(0);
  });
});
