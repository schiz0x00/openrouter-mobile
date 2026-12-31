/** Behaviour pins for `src/hooks/queries.ts`. */

import { QueryClient, QueryClientProvider, focusManager } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react-native';
import React from 'react';
import { AppState, Platform } from 'react-native';

jest.mock('expo-router', () => ({
  useIsFocused: jest.fn(),
}));

/* eslint-disable import/first -- the mock above must register before the imports below resolve `expo-router` */
import { useIsFocused } from 'expo-router';

import * as openrouter from '../../lib/api/openrouter';
import { ApiError } from '../../lib/api/errors';
import { buildTimeRange, type TimeRange } from '../../lib/format/dates';
import {
  nowBucketStart,
  useAnalytics,
  useCreateByokCredential,
  useKeyInfo,
  useNowBucket,
  useOverviewAnalytics,
  queryKeys,
  useGuardrailAssignmentCounts,
  useProviderIconsWithMeta,
  useTabFocused,
  useUpdateByokCredential,
} from '../queries';
import { useIsAppActive, useTabWarm, WARM_AFTER_MS, WARM_MAX_DEFERRAL_MS } from '../useTabWarm';
/* eslint-enable import/first */

const mockUseIsFocused = useIsFocused as jest.MockedFunction<() => boolean>;
const mockedOpenrouter = openrouter as jest.Mocked<typeof openrouter>;

function wrapper(client: QueryClient) {
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
}

function makeClient(): QueryClient {
  // `retry: false` on the *test* client only: these tests count fetches, and
  // the app client's policy (retry no ApiError) is pinned in client.test.ts.
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

beforeEach(() => {
  jest.useFakeTimers();
  mockUseIsFocused.mockReturnValue(true);
  jest.clearAllMocks();
  mockUseIsFocused.mockReturnValue(true);
});

afterEach(() => {
  jest.useRealTimers();
});

describe('useTabFocused', () => {
  it('reports the mocked focus state', async () => {
    mockUseIsFocused.mockReturnValue(false);
    const { result } = await renderHook(() => useTabFocused());
    expect(result.current).toBe(false);
  });

  it('defaults to focused when the router reports no focus state', async () => {
    mockUseIsFocused.mockReturnValue(undefined as unknown as boolean);
    const { result } = await renderHook(() => useTabFocused());
    expect(result.current).toBe(true);
  });
});

describe('useTabWarm', () => {
  // The gate that stops five mounted tabs firing ~13 requests into the first
  // frame on a cold start. Every screen suite sees the global stub
  // `useIsFocused: () => true`, so tabs there are born warm and neither path
  // below — the settled timer, the focus latch — ever ran under test: a
  // latch that never engaged, or a timer that fired at mount, regressed
  // cold-start contention with no red test. Focus is controllable through
  // the mock above, as in `focusPolling.test.tsx`.
  it('a tab mounted blurred stays cold until the settled deadline', async () => {
    mockUseIsFocused.mockReturnValue(false);
    const { result } = await renderHook(() => useTabWarm());
    expect(result.current).toBe(false);

    await act(async () => {
      jest.advanceTimersByTime(WARM_AFTER_MS - 1);
    });
    expect(result.current).toBe(false);

    await act(async () => {
      jest.advanceTimersByTime(1);
      // Delivery is via InteractionManager.runAfterInteractions (setImmediate,
      // blocked under fake timers); the bounded max-deferral timer is the
      // guarantee that flushes it, so advance past that bound.
      jest.advanceTimersByTime(WARM_MAX_DEFERRAL_MS);
    });
    expect(result.current).toBe(true);
  });

  it('is warm immediately when mounted focused', async () => {
    mockUseIsFocused.mockReturnValue(true);
    const { result } = await renderHook(() => useTabWarm());
    expect(result.current).toBe(true);
  });

  it('latches warm once focused, even after blurring again', async () => {
    // Focus rolls through component state, not `rerender()`, whose commit
    // flushes on a macrotask that leaks into the next test under fake
    // timers (see the previous-period suite below).
    function useWarmWithFocus() {
      const [focused, setFocused] = React.useState(false);
      mockUseIsFocused.mockReturnValue(focused);
      return { warm: useTabWarm(), setFocused };
    }
    mockUseIsFocused.mockReturnValue(false);
    const { result } = await renderHook(() => useWarmWithFocus());
    expect(result.current.warm).toBe(false);

    await act(async () => {
      result.current.setFocused(true);
    });
    expect(result.current.warm).toBe(true);

    // Warmth is never lost: blurring again must not re-cold the tab (and
    // must not restart the settled timer either).
    await act(async () => {
      result.current.setFocused(false);
    });
    expect(result.current.warm).toBe(true);
  });

  it('clears its settled timer on unmount, so nothing updates after it', async () => {
    mockUseIsFocused.mockReturnValue(false);
    // Pin the exact timer the hook schedules (by its 4s delay) and require
    // unmount to clear that id. A timer count would not isolate it: the
    // act/render environment schedules timers of its own around unmount.
    const setTimeoutSpy = jest.spyOn(globalThis, 'setTimeout');
    const clearTimeoutSpy = jest.spyOn(globalThis, 'clearTimeout');
    try {
      const { result, unmount } = await renderHook(() => useTabWarm());
      expect(result.current).toBe(false);

      const settledIndex = setTimeoutSpy.mock.calls.findIndex((call) => call[1] === WARM_AFTER_MS);
      expect(settledIndex).toBeGreaterThan(-1);
      const settledId = setTimeoutSpy.mock.results[settledIndex]?.value;

      await act(async () => {
        unmount();
      });
      expect(clearTimeoutSpy).toHaveBeenCalledWith(settledId);

      // The deadline passing after unmount is a no-op, not a state update
      // on a dead hook.
      await act(async () => {
        jest.advanceTimersByTime(WARM_AFTER_MS);
      });
      expect(result.current).toBe(false);
    } finally {
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
    }
  });
});

describe('useIsAppActive', () => {
  // The app-active gate is the second half of every clock's pause contract:
  // navigation focus does not change when the app is backgrounded, so without
  // it a focused tab keeps ticking (and skeletons keep pulsing) unseen. These
  // pin the native AppState transitions, the unknown-state default, and the
  // web visibilitychange arm.
  const originalOS = Platform.OS;
  const originalState = AppState.currentState;

  function setNativeState(state: string | null) {
    (AppState as { currentState: string | null }).currentState = state;
  }

  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    setNativeState(originalState as string | null);
    jest.restoreAllMocks();
  });

  it('tracks AppState background/active transitions on native', async () => {
    const listeners: ((state: string) => void)[] = [];
    const remove = jest.fn();
    jest.spyOn(AppState, 'addEventListener').mockImplementation(((
      _type: string,
      cb: (s: string) => void
    ) => {
      listeners.push(cb);
      return { remove };
    }) as never);
    setNativeState('active');

    const { result, unmount } = await renderHook(() => useIsAppActive());
    expect(result.current).toBe(true);
    expect(listeners).toHaveLength(1);

    setNativeState('background');
    await act(async () => {
      listeners[0]?.('background');
    });
    expect(result.current).toBe(false);

    setNativeState('inactive');
    await act(async () => {
      listeners[0]?.('inactive');
    });
    expect(result.current).toBe(false);

    setNativeState('active');
    await act(async () => {
      listeners[0]?.('active');
    });
    expect(result.current).toBe(true);

    await act(async () => {
      unmount();
    });
    // The inline subscribe identity re-subscribes across snapshot flips, so
    // `remove` fires per subscription — what matters is that unmount (and
    // every resubscribe) detaches rather than leaking listeners.
    expect(remove).toHaveBeenCalled();
  });

  it('treats an unknown native state as active, so a transient null never freezes a clock', async () => {
    setNativeState(null);
    const { result } = await renderHook(() => useIsAppActive());
    expect(result.current).toBe(true);
  });

  it('tracks document visibility on web', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    const listeners: (() => void)[] = [];
    const fakeDocument = {
      hidden: false,
      addEventListener: jest.fn((_event: string, cb: () => void) => listeners.push(cb)),
      removeEventListener: jest.fn(),
    };
    const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'document');
    Object.defineProperty(globalThis, 'document', {
      value: fakeDocument,
      configurable: true,
    });
    try {
      const { result, unmount } = await renderHook(() => useIsAppActive());
      expect(result.current).toBe(true);
      expect(listeners).toHaveLength(1);

      fakeDocument.hidden = true;
      await act(async () => {
        listeners[0]?.();
      });
      expect(result.current).toBe(false);

      fakeDocument.hidden = false;
      await act(async () => {
        listeners[0]?.();
      });
      expect(result.current).toBe(true);

      await act(async () => {
        unmount();
      });
      expect(fakeDocument.removeEventListener).toHaveBeenCalledWith(
        'visibilitychange',
        listeners[0]
      );
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(globalThis, 'document', originalDescriptor);
      } else {
        delete (globalThis as { document?: unknown }).document;
      }
    }
  });
});

describe('focus-gated polling', () => {
  it('a blurred tab issues zero periodic requests', async () => {
    mockUseIsFocused.mockReturnValue(false);
    mockedOpenrouter.fetchKeyInfo.mockResolvedValue({} as never);
    const client = makeClient();

    await renderHook(() => useKeyInfo('management'), { wrapper: wrapper(client) });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    // `useKeyInfo` is not warm-gated (`useTabWarm` governs a screen's first
    // fetch, which this hook does not consult): the initial fetch happens
    // once even while blurred. Only its polling interval is focus-gated.
    expect(mockedOpenrouter.fetchKeyInfo).toHaveBeenCalledTimes(1);

    // Two interval periods pass: no periodic request while blurred.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(65_000);
    });
    expect(mockedOpenrouter.fetchKeyInfo).toHaveBeenCalledTimes(1);
    client.clear();
  });

  it('the focused tab polls on its interval', async () => {
    mockedOpenrouter.fetchKeyInfo.mockResolvedValue({} as never);
    const client = makeClient();

    await renderHook(() => useKeyInfo('management'), { wrapper: wrapper(client) });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(mockedOpenrouter.fetchKeyInfo).toHaveBeenCalledTimes(1);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(31_000);
    });
    // Exactly one 30s interval elapsed: the initial fetch plus one poll.
    expect(mockedOpenrouter.fetchKeyInfo.mock.calls.length).toBe(2);
    client.clear();
  });
});

describe('useNowBucket', () => {
  it('floors 24h to the hour and day ranges to UTC midnight', () => {
    const now = new Date('2026-01-01T10:59:30.000Z');
    expect(nowBucketStart('24h', now).toISOString()).toBe('2026-01-01T10:00:00.000Z');
    expect(nowBucketStart('7d', now).toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(nowBucketStart('30d', now).toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(nowBucketStart('90d', now).toISOString()).toBe('2026-01-01T00:00:00.000Z');
  });

  it('rolls the 24h bucket across the hour boundary', async () => {
    jest.setSystemTime(new Date('2026-01-01T10:59:30.000Z'));
    const { result } = await renderHook(() => useNowBucket('24h'));
    expect(result.current.toISOString()).toBe('2026-01-01T10:00:00.000Z');

    await act(async () => {
      jest.advanceTimersByTime(30_000);
    });
    expect(result.current.toISOString()).toBe('2026-01-01T11:00:00.000Z');
  });

  it('rolls a day bucket across UTC midnight, not 24h after mount', async () => {
    jest.setSystemTime(new Date('2026-01-01T23:59:30.000Z'));
    const { result } = await renderHook(() => useNowBucket('7d'));
    expect(result.current.toISOString()).toBe('2026-01-01T00:00:00.000Z');

    await act(async () => {
      jest.advanceTimersByTime(30_000);
    });
    expect(result.current.toISOString()).toBe('2026-01-02T00:00:00.000Z');
  });
});

describe('useProviderIconsWithMeta stamp', () => {
  it('shares one read across observers and stamps an identical-payload refetch', async () => {
    mockedOpenrouter.fetchProviderIcons.mockResolvedValue([] as never);
    const client = makeClient();
    const first = await renderHook(() => useProviderIconsWithMeta(), {
      wrapper: wrapper(client),
    });
    const second = await renderHook(() => useProviderIconsWithMeta(), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    // One deduped read for both observers.
    expect(mockedOpenrouter.fetchProviderIcons).toHaveBeenCalledTimes(1);
    expect(first.result.current.icons).toEqual({});
    const firstStamp = first.result.current.dataUpdatedAt;
    expect(firstStamp).toBeGreaterThan(0);

    // Identical payload keeps the same map under structural sharing —
    // only the stamp can say the refetch succeeded.
    await act(async () => {
      jest.advanceTimersByTime(5_000);
      await client.invalidateQueries({ queryKey: queryKeys.providerIcons() });
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(mockedOpenrouter.fetchProviderIcons).toHaveBeenCalledTimes(2);
    expect(first.result.current.icons).toEqual({});
    expect(second.result.current.dataUpdatedAt).toBeGreaterThan(firstStamp);
    client.clear();
  });
});

describe('useProviderIconsWithMeta', () => {
  it('returns map, stamp and null error from the single icons read', async () => {
    mockedOpenrouter.fetchProviderIcons.mockResolvedValue([
      {
        slug: 'openai',
        name: 'OpenAI',
        displayName: null,
        icon: { url: 'https://example.com/o.png' },
      },
    ] as never);
    const client = makeClient();
    const { result } = await renderHook(() => useProviderIconsWithMeta(), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(mockedOpenrouter.fetchProviderIcons).toHaveBeenCalledTimes(1);
    expect(result.current.icons).toEqual({ openai: 'https://example.com/o.png' });
    expect(result.current.dataUpdatedAt).toBeGreaterThan(0);
    expect(result.current.error).toBeNull();
    client.clear();
  });

  it('surfaces the read error (for Retry-After gating) with an empty map', async () => {
    const failure = new ApiError({
      kind: 'rate_limited',
      message: 'slow down',
      retryAfterMs: 60_000,
    });
    mockedOpenrouter.fetchProviderIcons.mockRejectedValue(failure);
    const client = makeClient();
    const { result } = await renderHook(() => useProviderIconsWithMeta(), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(result.current.icons).toEqual({});
    expect(result.current.dataUpdatedAt).toBe(0);
    expect(result.current.error).toBe(failure);
    expect(result.current.error?.retryAfterUntil).toBeGreaterThan(Date.now());
    client.clear();
  });
});

describe('useGuardrailAssignmentCounts walk retry', () => {
  const keyRows = { data: [{ guardrail_id: 'gr_1' }], totalCount: 1 } as never;
  const memberRows = {
    data: [{ guardrail_id: 'gr_1' }, { guardrail_id: 'gr_1' }],
    totalCount: 2,
  } as never;

  it('re-runs only the failed members walk once and keeps the completed keys walk', async () => {
    mockedOpenrouter.fetchAllKeyAssignments.mockResolvedValue(keyRows);
    mockedOpenrouter.fetchAllMemberAssignments
      .mockRejectedValueOnce(new ApiError({ kind: 'server', message: 'boom' }))
      .mockResolvedValue(memberRows);
    const client = makeClient();
    const { result } = await renderHook(() => useGuardrailAssignmentCounts('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(mockedOpenrouter.fetchAllKeyAssignments).toHaveBeenCalledTimes(1);
    expect(mockedOpenrouter.fetchAllMemberAssignments).toHaveBeenCalledTimes(2);
    expect(result.current.data).toEqual({
      byGuardrailId: { gr_1: { keyCount: 1, memberCount: 2 } },
      keyCount: 1,
      memberCount: 2,
    });
    client.clear();
  });

  it('throws when the single retry also fails — never partial counts', async () => {
    const retryFailure = new ApiError({ kind: 'server', message: 'still boom' });
    mockedOpenrouter.fetchAllKeyAssignments.mockResolvedValue(keyRows);
    mockedOpenrouter.fetchAllMemberAssignments
      .mockRejectedValueOnce(new ApiError({ kind: 'server', message: 'boom' }))
      .mockRejectedValueOnce(retryFailure);
    const client = makeClient();
    const { result } = await renderHook(() => useGuardrailAssignmentCounts('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(mockedOpenrouter.fetchAllKeyAssignments).toHaveBeenCalledTimes(1);
    expect(mockedOpenrouter.fetchAllMemberAssignments).toHaveBeenCalledTimes(2);
    expect(result.current.data).toBeUndefined();
    expect(result.current.error).toBe(retryFailure);
    client.clear();
  });

  it('rethrows a cancelled rejection immediately without retrying either walk', async () => {
    const cancelled = new ApiError({ kind: 'cancelled', message: 'cancelled' });
    mockedOpenrouter.fetchAllKeyAssignments.mockResolvedValue(keyRows);
    mockedOpenrouter.fetchAllMemberAssignments.mockRejectedValue(cancelled);
    const client = makeClient();
    const { result } = await renderHook(() => useGuardrailAssignmentCounts('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(mockedOpenrouter.fetchAllKeyAssignments).toHaveBeenCalledTimes(1);
    expect(mockedOpenrouter.fetchAllMemberAssignments).toHaveBeenCalledTimes(1);
    expect(result.current.data).toBeUndefined();
    expect(result.current.error).toBe(cancelled);
    client.clear();
  });

  it('when both walks fail there is no retry and no partial counts', async () => {
    const keysFailure = new ApiError({ kind: 'server', message: 'keys boom' });
    mockedOpenrouter.fetchAllKeyAssignments.mockRejectedValue(keysFailure);
    mockedOpenrouter.fetchAllMemberAssignments.mockRejectedValue(
      new ApiError({ kind: 'server', message: 'members boom' })
    );
    const client = makeClient();
    const { result } = await renderHook(() => useGuardrailAssignmentCounts('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(mockedOpenrouter.fetchAllKeyAssignments).toHaveBeenCalledTimes(1);
    expect(mockedOpenrouter.fetchAllMemberAssignments).toHaveBeenCalledTimes(1);
    expect(result.current.data).toBeUndefined();
    expect(result.current.error).toBe(keysFailure);
    client.clear();
  });
});

describe('useOverviewAnalytics', () => {
  it('issues one analytics call and derives the series from its spend column', async () => {
    jest.setSystemTime(new Date('2026-01-08T12:00:00.000Z'));
    mockedOpenrouter.queryAnalytics.mockResolvedValue({
      data: {
        data: [
          {
            date__day: '2026-01-01T00:00:00.000Z',
            total_usage: 2,
            request_count: 4,
            tokens_prompt: 10,
            tokens_completion: 5,
            reasoning_tokens: 0,
          },
          {
            date__day: '2026-01-02T00:00:00.000Z',
            total_usage: 1,
            request_count: 2,
            tokens_prompt: 3,
            tokens_completion: 1,
            reasoning_tokens: 0,
          },
        ],
        metadata: { row_count: 2, truncated: false, query_time_ms: 1 },
      },
    } as unknown as Awaited<ReturnType<typeof openrouter.queryAnalytics>>);
    const client = makeClient();

    const { result } = await renderHook(() => useOverviewAnalytics('management', '7d'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });

    expect(mockedOpenrouter.queryAnalytics).toHaveBeenCalledTimes(1);
    const input = mockedOpenrouter.queryAnalytics.mock.calls[0]?.[0];
    expect(input?.metrics).toEqual(
      expect.arrayContaining(['total_usage', 'request_count', 'tokens_prompt', 'byok_usage'])
    );
    expect(result.current.data?.series.total).toBe(3);
    expect(result.current.data?.adaptedRows).toHaveLength(2);

    // A completed 7d window does not poll: a further interval period passes
    // with no second request (the bucket roll at UTC midnight is what
    // refetches a completed window, exactly once).
    await act(async () => {
      await jest.advanceTimersByTimeAsync(31_000);
    });
    expect(mockedOpenrouter.queryAnalytics).toHaveBeenCalledTimes(1);
    client.clear();
  });
});

describe('useAnalytics polling policy', () => {
  const EMPTY_RESPONSE = {
    data: { data: [], metadata: { row_count: 0, truncated: false, query_time_ms: 1 } },
  } as unknown as Awaited<ReturnType<typeof openrouter.queryAnalytics>>;

  const previousWindow = (start: string, end: string): TimeRange => ({
    key: '7d',
    start: new Date(start),
    end: new Date(end),
    granularity: 'day',
    label: 'Previous 7 days',
    shortLabel: 'Prev 7d',
  });

  it('a current 24h window does not poll: the bucket roll re-keys it instead', async () => {
    jest.setSystemTime(new Date('2026-01-08T12:00:00.000Z'));
    mockedOpenrouter.queryAnalytics.mockResolvedValue(EMPTY_RESPONSE);
    const client = makeClient();

    await renderHook(
      () => useAnalytics({ tier: 'management', range: '24h', metrics: ['total_usage'] }),
      { wrapper: wrapper(client) }
    );
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(mockedOpenrouter.queryAnalytics).toHaveBeenCalledTimes(1);

    // Several live intervals pass on a focused tab. The derived window is
    // frozen within its hour bucket, so polling could only re-read
    // byte-identical rows; the query must stay silent until the roll.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(95_000);
    });
    expect(mockedOpenrouter.queryAnalytics).toHaveBeenCalledTimes(1);
    client.clear();
  });

  it('a previous-period window never refetches on foreground return, even after the bucket rolls', async () => {
    jest.setSystemTime(new Date('2026-01-08T23:59:00.000Z'));
    mockedOpenrouter.queryAnalytics.mockResolvedValue(EMPTY_RESPONSE);
    const client = makeClient();

    // The window rolls through component state, as a caller's own live
    // bucket would roll it \u2014 not `rerender()`, whose commit flushes on a
    // macrotask that leaks into the next test under fake timers.
    function usePreviousPeriodAnalytics() {
      const [timeRange, setTimeRange] = React.useState<TimeRange>(() =>
        previousWindow('2025-12-25T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
      );
      const query = useAnalytics({
        tier: 'management',
        range: '7d',
        timeRange,
        metrics: ['total_usage'],
      });
      return { query, setTimeRange };
    }

    const { result } = await renderHook(() => usePreviousPeriodAnalytics(), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(mockedOpenrouter.queryAnalytics).toHaveBeenCalledTimes(1);

    // UTC midnight passes and the caller rolls its window: the new previous
    // period ends at the new current start (2026-01-02). The hook's own
    // bucket is parked (explicit window), but the previous-period comparison
    // is made against a live bucket, so this is still recognised as a
    // previous \u2014 immutable \u2014 window rather than flipping to a polling one.
    jest.setSystemTime(new Date('2026-01-09T00:01:00.000Z'));
    await act(async () => {
      result.current.setTimeRange(
        previousWindow('2025-12-26T00:00:00.000Z', '2026-01-02T00:00:00.000Z')
      );
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    // The rolled window is a new key: exactly one fetch for it.
    expect(mockedOpenrouter.queryAnalytics).toHaveBeenCalledTimes(2);

    // Foreground return must not refetch the immutable window.
    await client.invalidateQueries({ refetchType: 'none' });
    await act(async () => {
      focusManager.setFocused(false);
    });
    await act(async () => {
      focusManager.setFocused(true);
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(mockedOpenrouter.queryAnalytics).toHaveBeenCalledTimes(2);
    focusManager.setFocused(true);
    client.clear();
  });

  // Everything above pins the *foreground* vector. These two pin the
  // *timer* vector the finding named, simulating Overview exactly: its own
  // live bucket builds the previous window, the bucket rolls, and the
  // rebuilt previous window (a *new* explicit range — a static one would
  // not catch the flip) is handed back in. The hook's own bucket stays
  // parked for an explicit window, so only the synchronous live-bucket
  // comparison keeps the rolled previous window recognised as immutable.
  const previousOf = (current: TimeRange): TimeRange => {
    const spanMs = current.end.getTime() - current.start.getTime();
    return {
      ...current,
      start: new Date(current.start.getTime() - spanMs),
      end: new Date(current.start.getTime()),
    };
  };
  const previousAt = (range: TimeRange['key'], now: Date): TimeRange =>
    previousOf(buildTimeRange(range, nowBucketStart(range, now)));

  function useRolledPreviousPeriod(range: TimeRange['key']) {
    const [timeRange, setTimeRange] = React.useState<TimeRange>(() =>
      previousAt(range, new Date())
    );
    const query = useAnalytics({ tier: 'management', range, timeRange, metrics: ['total_usage'] });
    const rollPrevious = React.useCallback(() => {
      setTimeRange(previousAt(range, new Date()));
    }, [range]);
    return { query, rollPrevious };
  }

  it('a rebuilt 24h previous window does not poll after the hourly roll', async () => {
    jest.setSystemTime(new Date('2026-01-08T10:59:30.000Z'));
    mockedOpenrouter.queryAnalytics.mockResolvedValue(EMPTY_RESPONSE);
    const client = makeClient();

    const { result } = await renderHook(() => useRolledPreviousPeriod('24h'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(mockedOpenrouter.queryAnalytics).toHaveBeenCalledTimes(1);

    // The hour rolls and Overview rebuilds its previous window from its own
    // ticking bucket: a new key, fetched exactly once.
    await act(async () => {
      jest.advanceTimersByTime(30_000);
    });
    await act(async () => {
      result.current.rollPrevious();
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(mockedOpenrouter.queryAnalytics).toHaveBeenCalledTimes(2);

    // More than two old 30s poll intervals pass: the immutable rolled
    // window is not re-fetched on a timer.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(65_000);
    });
    expect(mockedOpenrouter.queryAnalytics).toHaveBeenCalledTimes(2);
    client.clear();
  });

  it('a rebuilt 90d previous window does not poll after the weekly roll', async () => {
    // 2026-01-06→07 is a week-step boundary for the 90d window: its start
    // (and therefore the previous window's end) moves Oct 2 → Oct 9 at that
    // UTC midnight.
    jest.setSystemTime(new Date('2026-01-06T23:59:30.000Z'));
    mockedOpenrouter.queryAnalytics.mockResolvedValue(EMPTY_RESPONSE);
    const client = makeClient();

    const { result } = await renderHook(() => useRolledPreviousPeriod('90d'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(mockedOpenrouter.queryAnalytics).toHaveBeenCalledTimes(1);

    await act(async () => {
      jest.advanceTimersByTime(30_000);
    });
    await act(async () => {
      result.current.rollPrevious();
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(mockedOpenrouter.queryAnalytics).toHaveBeenCalledTimes(2);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(65_000);
    });
    expect(mockedOpenrouter.queryAnalytics).toHaveBeenCalledTimes(2);
    client.clear();
  });

  it('a current window still refetches on foreground return when stale', async () => {
    jest.setSystemTime(new Date('2026-01-08T12:00:00.000Z'));
    mockedOpenrouter.queryAnalytics.mockResolvedValue(EMPTY_RESPONSE);
    const client = makeClient();

    await renderHook(
      () => useAnalytics({ tier: 'management', range: '24h', metrics: ['total_usage'] }),
      { wrapper: wrapper(client) }
    );
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(mockedOpenrouter.queryAnalytics).toHaveBeenCalledTimes(1);

    await client.invalidateQueries({ refetchType: 'none' });
    await act(async () => {
      focusManager.setFocused(false);
    });
    await act(async () => {
      focusManager.setFocused(true);
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(mockedOpenrouter.queryAnalytics).toHaveBeenCalledTimes(2);
    focusManager.setFocused(true);
    client.clear();
  });
});

describe('BYOK mutation secret retention', () => {
  const SECRET = 'sk-provider-secret-value';

  it('the create mutation (secret in variables) leaves the cache when the sheet resets', async () => {
    mockedOpenrouter.createByokCredential.mockResolvedValue({ id: 'byok_1' } as never);
    const client = makeClient();

    const { result } = await renderHook(() => useCreateByokCredential('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await result.current.mutateAsync({ provider: 'openai', key: SECRET } as never);
    });
    // While the record lives, its variables really do carry the raw key —
    // the copy this test exists to evict.
    const settled = client.getMutationCache().getAll();
    expect(settled).toHaveLength(1);
    expect(JSON.stringify(settled.map((mutation) => mutation.state.variables))).toContain(SECRET);

    // The sheet's `reset()` detaches the observer, which schedules the gc;
    // with `gcTime: 0` the record (variables included) is gone on the next
    // tick, not after TanStack's default five minutes.
    await act(async () => {
      result.current.reset();
    });
    await act(async () => {
      jest.advanceTimersByTime(1);
    });
    expect(client.getMutationCache().getAll()).toHaveLength(0);
    client.clear();
  });

  it('the update mutation also carries a zero gc (defense in depth)', async () => {
    mockedOpenrouter.updateByokCredential.mockResolvedValue({ id: 'byok_1' } as never);
    const client = makeClient();

    const { result } = await renderHook(() => useUpdateByokCredential('management'), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await result.current.mutateAsync({ id: 'byok_1', input: { disabled: true } } as never);
    });
    expect(client.getMutationCache().getAll()).toHaveLength(1);

    await act(async () => {
      result.current.reset();
    });
    await act(async () => {
      jest.advanceTimersByTime(1);
    });
    expect(client.getMutationCache().getAll()).toHaveLength(0);
    client.clear();
  });
});

describe('useAnalytics warnings', () => {
  it.each([
    [['Could not resolve a filter value'], ['Could not resolve a filter value']],
    [undefined, []],
  ])('passes %j through as %j', async (sent, expected) => {
    mockedOpenrouter.queryAnalytics.mockResolvedValue({
      data: {
        data: [],
        metadata: { row_count: 0, truncated: false, query_time_ms: 1 },
        warnings: sent,
      },
    } as unknown as Awaited<ReturnType<typeof openrouter.queryAnalytics>>);
    const client = makeClient();

    const { result } = await renderHook(
      () => useAnalytics({ tier: 'management', range: '7d', metrics: ['total_usage'] }),
      { wrapper: wrapper(client) }
    );
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });

    expect(result.current.data?.warnings).toEqual(expected);
    client.clear();
  });
});
