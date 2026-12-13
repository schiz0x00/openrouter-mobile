/**
 * Focus-gated polling closure (performance#0/#10, Wave 5).
 *
 * `queries.test.tsx` already proves the interval gate (a blurred tab polls
 * never; a focused tab polls). This suite pins the other half of the
 * contract — what a *foreground return* does, per query class:
 *
 *   - a credential query that opted in (`useCredits`,
 *     `refetchOnWindowFocus: true`) refetches exactly once when it is stale;
 *   - the public catalog (`useModels`, explicitly `false` since Wave 5)
 *     does not refetch on focus even when stale — the megabyte catalog is
 *     never re-read because the user peeked at the app switcher.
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
import { useCredits, useModels } from '../queries';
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

  it('the public catalog does not refetch on focus even when stale', async () => {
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
    expect(mockedOpenrouter.fetchModels).toHaveBeenCalledTimes(1);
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
});
