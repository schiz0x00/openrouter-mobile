/**
 * Focus-gated polling: blurred tabs never poll; on return a stale query
 * refetches once (credential via tab-return edge, catalog via
 * focusManager), fresh queries never. Foreground return is simulated via
 * React Query's focusManager (same signal as AppState).
 */

import { QueryClient, QueryClientProvider, focusManager } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react-native';
import React from 'react';

jest.mock('expo-router', () => ({
  useIsFocused: jest.fn(),
}));

/* eslint-disable import/first -- the mock above must register before the imports below resolve `expo-router` */
import { useIsFocused } from 'expo-router';

import * as openrouter from '../../lib/api/openrouter';
import { useCredentialStore } from '../../state/credential';
import { queryKeys } from '../queryKeys';
import {
  type ForegroundSignals,
  type TabReturnQuery,
  useAnalytics,
  useAnalyticsMeta,
  useApiKeys,
  useCredits,
  useModels,
  useRefetchWithForegroundSignals,
} from '../queries';
/* eslint-enable import/first */

const mockUseIsFocused = useIsFocused as jest.MockedFunction<() => boolean>;
const mockedOpenrouter = openrouter as jest.Mocked<typeof openrouter>;

function wrapper(client: QueryClient) {
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
}

function makeClient(): QueryClient {
  // retry:false on test client only (tests count fetches); no global
  // refetchOnWindowFocus, so per-query policies are what run.
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  mockUseIsFocused.mockReturnValue(true);
  focusManager.setFocused(true);
});

afterEach(() => {
  focusManager.setFocused(true);
  jest.useRealTimers();
});

/** Settles the initial fetch under fake timers. */
async function settleInitial(): Promise<void> {
  await advance(0);
}

/** Advance fake timers inside act. */
async function advance(ms: number): Promise<void> {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
}

/** App background -> foreground cycle (focusManager false then true, settled). */
async function foregroundCycle(): Promise<void> {
  await act(async () => {
    focusManager.setFocused(false);
  });
  await act(async () => {
    focusManager.setFocused(true);
    await jest.advanceTimersByTimeAsync(0);
  });
}

describe('blurred tabs issue zero periodic requests', () => {
  it('useCredits on a blurred tab fetches once and never polls over 60s', async () => {
    mockUseIsFocused.mockReturnValue(false);
    mockedOpenrouter.fetchCredits.mockResolvedValue({} as never);
    const client = makeClient();

    await renderHook(() => useCredits('management'), { wrapper: wrapper(client) });
    await settleInitial();
    // The initial (warm) fetch still happens once.
    expect(mockedOpenrouter.fetchCredits).toHaveBeenCalledTimes(1);

    // A full stale window (the 60s credits interval) passes blurred.
    await advance(61_000);
    expect(mockedOpenrouter.fetchCredits).toHaveBeenCalledTimes(1);
    client.clear();
  });
});

describe('tab return (blurred \u2192 focused)', () => {
  // Flip focus via component state (not rerender) so no fake-timer work
  // leaks into the next test.
  function useCreditsWithFlippableFocus() {
    const [focused, setFocused] = React.useState(false);
    mockUseIsFocused.mockReturnValue(focused);
    return { query: useCredits('management'), setFocused };
  }

  function useApiKeysWithFlippableFocus() {
    const [focused, setFocused] = React.useState(false);
    mockUseIsFocused.mockReturnValue(focused);
    return { query: useApiKeys('management'), setFocused };
  }

  it('refetches a stale query immediately on return, not a full interval later', async () => {
    mockedOpenrouter.fetchCredits.mockResolvedValue({} as never);
    const client = makeClient();

    const { result } = await renderHook(() => useCreditsWithFlippableFocus(), {
      wrapper: wrapper(client),
    });
    await settleInitial();
    expect(mockedOpenrouter.fetchCredits).toHaveBeenCalledTimes(1);

    // Stale window passes blurred: no poll.
    await advance(61_000);
    expect(mockedOpenrouter.fetchCredits).toHaveBeenCalledTimes(1);

    // Return refetches at once, not a full interval later.
    await act(async () => {
      result.current.setFocused(true);
    });
    await advance(0);
    expect(mockedOpenrouter.fetchCredits).toHaveBeenCalledTimes(2);
    client.clear();
  });

  it('does not refetch on return while the data is still fresh', async () => {
    mockedOpenrouter.fetchCredits.mockResolvedValue({} as never);
    const client = makeClient();

    const { result } = await renderHook(() => useCreditsWithFlippableFocus(), {
      wrapper: wrapper(client),
    });
    await settleInitial();
    expect(mockedOpenrouter.fetchCredits).toHaveBeenCalledTimes(1);

    await advance(10_000);
    await act(async () => {
      result.current.setFocused(true);
    });
    await advance(0);
    // 10s < 60s staleTime: the return is free.
    expect(mockedOpenrouter.fetchCredits).toHaveBeenCalledTimes(1);
    client.clear();
  });

  it('the key list refetches on return instead of waiting out its 5-minute cadence', async () => {
    mockedOpenrouter.fetchApiKeys.mockResolvedValue([] as never);
    const client = makeClient();

    const { result } = await renderHook(() => useApiKeysWithFlippableFocus(), {
      wrapper: wrapper(client),
    });
    await settleInitial();
    expect(mockedOpenrouter.fetchApiKeys).toHaveBeenCalledTimes(1);

    // Past the list's 30s staleTime, far short of its 5-minute interval.
    await advance(31_000);
    expect(mockedOpenrouter.fetchApiKeys).toHaveBeenCalledTimes(1);

    await act(async () => {
      result.current.setFocused(true);
    });
    await advance(0);
    // Keys return edge is staggered 500ms (heaviest parse not in first frame).
    expect(mockedOpenrouter.fetchApiKeys).toHaveBeenCalledTimes(1);
    await advance(500);
    expect(mockedOpenrouter.fetchApiKeys).toHaveBeenCalledTimes(2);
    client.clear();
  });

  it('refetches on return when the last refetch failed inside the stale window (errored-but-fresh)', async () => {
    mockedOpenrouter.fetchAnalyticsMeta.mockResolvedValue({} as never);
    const client = makeClient();

    function useAnalyticsMetaWithFlippableFocus() {
      const [focused, setFocused] = React.useState(true);
      mockUseIsFocused.mockReturnValue(focused);
      return { query: useAnalyticsMeta('management'), setFocused };
    }

    const { result } = await renderHook(() => useAnalyticsMetaWithFlippableFocus(), {
      wrapper: wrapper(client),
    });
    await settleInitial();
    expect(mockedOpenrouter.fetchAnalyticsMeta).toHaveBeenCalledTimes(1);

    // Manual refetch fails inside 24h stale window (isStale false), but
    // error is newer than data: return edge must not strand the failure.
    await advance(1_000);
    mockedOpenrouter.fetchAnalyticsMeta.mockRejectedValueOnce(new Error('boom') as never);
    await act(async () => {
      await result.current.query.refetch().catch(() => undefined);
    });
    await advance(0);
    expect(mockedOpenrouter.fetchAnalyticsMeta).toHaveBeenCalledTimes(2);
    expect(result.current.query.error).not.toBeNull();
    mockedOpenrouter.fetchAnalyticsMeta.mockResolvedValue({} as never);

    await act(async () => {
      result.current.setFocused(false);
    });
    await act(async () => {
      result.current.setFocused(true);
    });
    await advance(0);
    expect(mockedOpenrouter.fetchAnalyticsMeta).toHaveBeenCalledTimes(3);
    client.clear();
  });

  // Predicate pin: isStale held false, error-newer-than-data is sole trigger.
  function useFakeTabReturn(errorNewerThanData: boolean) {
    const [signals, setSignals] = React.useState<ForegroundSignals>({
      focused: true,
      appActive: true,
      windowFocused: false,
      isOnline: true,
    });
    const refetch = jest.fn().mockResolvedValue(undefined);
    const now = Date.now();
    const query: TabReturnQuery = {
      dataUpdatedAt: now,
      errorUpdatedAt: errorNewerThanData ? now + 1_000 : now - 1_000,
      error: new Error('boom'),
      isStale: false,
      refetch,
    };
    useRefetchWithForegroundSignals(query, 60_000, true, signals);
    return { refetch, setSignals };
  }

  it('errorUpdatedAt newer than dataUpdatedAt counts as stale on the return edge', async () => {
    const { result } = await renderHook(() => useFakeTabReturn(true));
    await settleInitial();
    expect(result.current.refetch).not.toHaveBeenCalled();
    await act(async () => {
      result.current.setSignals((s) => ({ ...s, windowFocused: true }));
    });
    await advance(0);
    expect(result.current.refetch).toHaveBeenCalledTimes(1);
    expect(result.current.refetch).toHaveBeenCalledWith({ cancelRefetch: false });
  });

  it('an error older than the data does not refetch a fresh query on return', async () => {
    const { result } = await renderHook(() => useFakeTabReturn(false));
    await settleInitial();
    await act(async () => {
      result.current.setSignals((s) => ({ ...s, windowFocused: true }));
    });
    await advance(0);
    expect(result.current.refetch).not.toHaveBeenCalled();
  });
});

describe('foreground return', () => {
  it('a stale credential query refetches exactly once on focus', async () => {
    mockedOpenrouter.fetchCredits.mockResolvedValue({} as never);
    const client = makeClient();

    await renderHook(() => useCredits('management'), { wrapper: wrapper(client) });
    await settleInitial();
    expect(mockedOpenrouter.fetchCredits).toHaveBeenCalledTimes(1);

    // Age past staleTime without refetching, then foreground-return: one refetch.
    await client.invalidateQueries({
      queryKey: queryKeys.credits('management', useCredentialStore.getState().epoch),
      refetchType: 'none',
    });
    await foregroundCycle();
    expect(mockedOpenrouter.fetchCredits).toHaveBeenCalledTimes(2);
    client.clear();
  });

  it('the public catalog refetches on focus when stale (same-tab foreground return)', async () => {
    mockedOpenrouter.fetchModels.mockResolvedValue([] as never);
    const client = makeClient();

    await renderHook(() => useModels(), { wrapper: wrapper(client) });
    await settleInitial();
    expect(mockedOpenrouter.fetchModels).toHaveBeenCalledTimes(1);

    await client.invalidateQueries({ queryKey: queryKeys.models(), refetchType: 'none' });
    await foregroundCycle();
    // Stale + focused: exactly one re-read (60m staleTime prevents storm).
    expect(mockedOpenrouter.fetchModels).toHaveBeenCalledTimes(2);
    client.clear();
  });

  it('a fresh credential query is not refetched on focus', async () => {
    mockedOpenrouter.fetchCredits.mockResolvedValue({} as never);
    const client = makeClient();

    await renderHook(() => useCredits('management'), { wrapper: wrapper(client) });
    await settleInitial();
    expect(mockedOpenrouter.fetchCredits).toHaveBeenCalledTimes(1);

    await foregroundCycle();
    // Still within staleTime: the foreground return is free.
    expect(mockedOpenrouter.fetchCredits).toHaveBeenCalledTimes(1);
    client.clear();
  });

  it('a stale return does not cancel-restart an in-flight fetch', async () => {
    let releaseFetch!: (value: unknown) => void;
    mockedOpenrouter.fetchCredits.mockImplementation(
      (() =>
        new Promise((resolve) => {
          releaseFetch = resolve;
        })) as never
    );
    const client = makeClient();

    const { result } = await renderHook(() => useCredits('management'), {
      wrapper: wrapper(client),
    });
    await settleInitial();
    expect(mockedOpenrouter.fetchCredits).toHaveBeenCalledTimes(1);
    expect(result.current.status).toBe('pending');

    // In-flight fetch: edge refetch joins it instead of cancel-restarting
    // (several observers fire the edge in same commit).
    await foregroundCycle();
    expect(mockedOpenrouter.fetchCredits).toHaveBeenCalledTimes(1);

    await act(async () => {
      releaseFetch({});
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(result.current.status).toBe('success');
    expect(mockedOpenrouter.fetchCredits).toHaveBeenCalledTimes(1);
    client.clear();
  });
});

describe('blurred tabs do not refetch on foreground return', () => {
  it('useCredits blurred: focusManager cycle causes no refetch while stale', async () => {
    mockUseIsFocused.mockReturnValue(false);
    mockedOpenrouter.fetchCredits.mockResolvedValue({} as never);
    const client = makeClient();
    await renderHook(() => useCredits('management'), { wrapper: wrapper(client) });
    await settleInitial();
    expect(mockedOpenrouter.fetchCredits).toHaveBeenCalledTimes(1);
    await client.invalidateQueries({
      queryKey: queryKeys.credits('management', useCredentialStore.getState().epoch),
      refetchType: 'none',
    });
    await foregroundCycle();
    expect(mockedOpenrouter.fetchCredits).toHaveBeenCalledTimes(1);
    client.clear();
  });

  it('useAnalytics blurred: no foreground refetch; tab return refetches once stale', async () => {
    mockUseIsFocused.mockReturnValue(false);
    mockedOpenrouter.queryAnalytics.mockResolvedValue({
      data: { data: [], metadata: { truncated: false, row_count: 0 } },
    } as never);
    const client = makeClient();
    function useAnalyticsWithFlippableFocus() {
      const [focused, setFocused] = React.useState(false);
      mockUseIsFocused.mockReturnValue(focused);
      return {
        query: useAnalytics({ tier: 'management', range: '7d', metrics: ['total_usage'] }),
        setFocused,
      };
    }
    const { result } = await renderHook(() => useAnalyticsWithFlippableFocus(), {
      wrapper: wrapper(client),
    });
    await settleInitial();
    expect(mockedOpenrouter.queryAnalytics).toHaveBeenCalledTimes(1);

    await advance(31_000);
    await foregroundCycle();
    expect(mockedOpenrouter.queryAnalytics).toHaveBeenCalledTimes(1);

    await act(async () => {
      result.current.setFocused(true);
    });
    await advance(0);
    expect(mockedOpenrouter.queryAnalytics).toHaveBeenCalledTimes(2);
    client.clear();
  });
});
