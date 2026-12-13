/**
 * Focus-gated polling, rolling now-buckets, and the single-call Overview
 * bundle (`useOverviewAnalytics`) — the query-core behaviours that keep a
 * five-mount NativeTabs session from polling every blurred tab forever.
 *
 * Focus is controllable because this file mocks `expo-router`'s
 * `useIsFocused`, the only router dependency of the hooks under test.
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
import {
  nowBucketStart,
  useKeyInfo,
  useNowBucket,
  useOverviewAnalytics,
  useTabFocused,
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

describe('focus-gated polling', () => {
  it('a blurred tab issues zero periodic requests', async () => {
    mockUseIsFocused.mockReturnValue(false);
    mockedOpenrouter.fetchKeyInfo.mockResolvedValue({} as never);
    const client = makeClient();

    await renderHook(() => useKeyInfo('management'), { wrapper: wrapper(client) });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    // The initial (warm) fetch still happens once.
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
    expect(mockedOpenrouter.fetchKeyInfo.mock.calls.length).toBeGreaterThan(1);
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
      expect.arrayContaining(['total_usage', 'request_count', 'tokens_prompt'])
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
