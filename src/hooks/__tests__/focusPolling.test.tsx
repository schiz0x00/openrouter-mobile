/**
 * Focus-gated polling closure (performance#0/#10, Wave 5).
 *
 * `queries.test.tsx` already proves the interval gate (a blurred tab polls
 * never; a focused tab polls). This suite pins the other half of the
 * contract — what a *foreground return* does, per query class:
 *
 *   - a credential query that opted in (`useCredits`, via the
 *     Retry-After-gated return edge) refetches exactly once when it is stale;
 *   - the public catalog (`useModels`, focus-gated booleans like
 *     `useModelEndpoints`) refetches on focus when stale and focused — a
 *     same-tab foreground return is not a navigation-focus change, so the
 *     tab-return edge alone left it arbitrarily stale — and never while
 *     blurred.
 *
 * Foreground return is simulated through React Query's own `focusManager`,
 * the same signal the root layout wires to `AppState`, not through a mock
 * of the app's wiring.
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
  // `retry: false` on the *test* client only: these tests count fetches.
  // No global `refetchOnWindowFocus` default is set, so the per-query
  // explicit policies under test are the only ones in play.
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
  await act(async () => {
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
    await act(async () => {
      await jest.advanceTimersByTimeAsync(61_000);
    });
    expect(mockedOpenrouter.fetchCredits).toHaveBeenCalledTimes(1);
    client.clear();
  });
});

describe('tab return (blurred \u2192 focused)', () => {
  // Focus flips through real component state, not `rerender()`: the hook
  // re-renders exactly as it would when navigation focus changes, and no
  // scheduler work is left pending on the fake clock when the test ends
  // (a mid-test `rerender()` commits on a macrotask that leaks into the
  // next test's mount under fake timers).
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

    // The 60s stale window passes blurred: no poll fires\u2026
    await act(async () => {
      await jest.advanceTimersByTimeAsync(61_000);
    });
    expect(mockedOpenrouter.fetchCredits).toHaveBeenCalledTimes(1);

    // \u2026and returning to the tab refetches at once. Before the rising-edge
    // effect this waited for the restarted interval's first tick, up to a
    // full 60s after the user was already looking at the tab.
    await act(async () => {
      result.current.setFocused(true);
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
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

    await act(async () => {
      await jest.advanceTimersByTimeAsync(10_000);
    });
    await act(async () => {
      result.current.setFocused(true);
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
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
    await act(async () => {
      await jest.advanceTimersByTimeAsync(31_000);
    });
    expect(mockedOpenrouter.fetchApiKeys).toHaveBeenCalledTimes(1);

    await act(async () => {
      result.current.setFocused(true);
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    // The keys return edge is staggered (500 ms): the heaviest parse in
    // the burst must not land in the first frame beside the verify probe.
    expect(mockedOpenrouter.fetchApiKeys).toHaveBeenCalledTimes(1);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(500);
    });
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

    // A manual refetch fails a moment later: data is still well inside
    // the 24 h stale window (TanStack `isStale` false), but the live
    // error is newer than the data — the reconnect/foreground edge must
    // not strand that failure notice until the window expires.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(1_000);
    });
    mockedOpenrouter.fetchAnalyticsMeta.mockRejectedValueOnce(new Error('boom') as never);
    await act(async () => {
      await result.current.query.refetch().catch(() => undefined);
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(mockedOpenrouter.fetchAnalyticsMeta).toHaveBeenCalledTimes(2);
    expect(result.current.query.error).not.toBeNull();
    mockedOpenrouter.fetchAnalyticsMeta.mockResolvedValue({} as never);

    await act(async () => {
      result.current.setFocused(false);
    });
    await act(async () => {
      result.current.setFocused(true);
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(mockedOpenrouter.fetchAnalyticsMeta).toHaveBeenCalledTimes(3);
    client.clear();
  });

  // Direct pin of the edge predicate, with the observer's own `isStale`
  // held false and the data fresh by timestamp — only the
  // error-newer-than-data condition can fire the refetch.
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
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(result.current.refetch).toHaveBeenCalledTimes(1);
    expect(result.current.refetch).toHaveBeenCalledWith({ cancelRefetch: false });
  });

  it('an error older than the data does not refetch a fresh query on return', async () => {
    const { result } = await renderHook(() => useFakeTabReturn(false));
    await settleInitial();
    await act(async () => {
      result.current.setSignals((s) => ({ ...s, windowFocused: true }));
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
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

    // Age the entry past its staleTime without refetching, then return to
    // the foreground: exactly one refetch, not a burst.
    await client.invalidateQueries({
      queryKey: queryKeys.credits('management', useCredentialStore.getState().epoch),
      refetchType: 'none',
    });
    await act(async () => {
      focusManager.setFocused(false);
    });
    await act(async () => {
      focusManager.setFocused(true);
      await jest.advanceTimersByTimeAsync(0);
    });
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
    await act(async () => {
      focusManager.setFocused(false);
    });
    await act(async () => {
      focusManager.setFocused(true);
      await jest.advanceTimersByTimeAsync(0);
    });
    // Stale + focused: exactly one re-read. The 60-minute staleTime, not a
    // blanket opt-out, is what keeps this from becoming a refetch storm.
    expect(mockedOpenrouter.fetchModels).toHaveBeenCalledTimes(2);
    client.clear();
  });

  it('a fresh credential query is not refetched on focus', async () => {
    mockedOpenrouter.fetchCredits.mockResolvedValue({} as never);
    const client = makeClient();

    await renderHook(() => useCredits('management'), { wrapper: wrapper(client) });
    await settleInitial();
    expect(mockedOpenrouter.fetchCredits).toHaveBeenCalledTimes(1);

    await act(async () => {
      focusManager.setFocused(false);
    });
    await act(async () => {
      focusManager.setFocused(true);
      await jest.advanceTimersByTimeAsync(0);
    });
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

    // Foreground return while the first fetch is still in flight and
    // the (absent) data is stale: the edge refetch joins the running
    // fetch instead of cancelling and re-paying for it — several
    // observers of one query fire this edge in the same commit.
    await act(async () => {
      focusManager.setFocused(false);
    });
    await act(async () => {
      focusManager.setFocused(true);
      await jest.advanceTimersByTimeAsync(0);
    });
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

describe('blurred tabs do not refetch on foreground return (item 18)', () => {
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
    await act(async () => {
      focusManager.setFocused(false);
    });
    await act(async () => {
      focusManager.setFocused(true);
      await jest.advanceTimersByTimeAsync(0);
    });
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

    await act(async () => {
      await jest.advanceTimersByTimeAsync(31_000);
    });
    await act(async () => {
      focusManager.setFocused(false);
    });
    await act(async () => {
      focusManager.setFocused(true);
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(mockedOpenrouter.queryAnalytics).toHaveBeenCalledTimes(1);

    await act(async () => {
      result.current.setFocused(true);
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(mockedOpenrouter.queryAnalytics).toHaveBeenCalledTimes(2);
    client.clear();
  });
});
