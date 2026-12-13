/**
 * Pins for the jest-worker teardown in `jest.setup.ts` / `src/testing/screen.tsx`.
 *
 * The full suite used to end with "A worker process has failed to exit
 * gracefully": gc timers scheduled through React Query's `timeoutManager`
 * kept the worker's event loop alive after every suite had passed. Two
 * mechanisms now prevent that, and each gets a pin here so neither can be
 * quietly removed:
 *
 *   1. The harness teardown destroys mutations explicitly before
 *      `client.clear()`, because `MutationCache.clear()` in the installed
 *      query-core empties the cache without destroying the mutations (their
 *      gc timers stay armed; `destroy()` is what disarms them).
 *   2. The setup installs an unref'd `timeoutManager` provider that delegates
 *      to the *current* global timers at call time, so a gc timer cannot
 *      hold a worker open even for a non-harness client or an orphaned entry,
 *      while suites under jest fake timers still drive those timers.
 */

import {
  QueryClient,
  QueryClientProvider,
  timeoutManager,
  useMutation,
} from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react-native';
import React from 'react';

import { clearHarnessQueryClients, registerHarnessQueryClient } from '../screen';

describe('harness QueryClient teardown', () => {
  it('destroys mutations (not just queries) so no gc timer survives', async () => {
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, gcTime: 60_000 },
        mutations: { retry: false, gcTime: 60_000 },
      },
    });
    registerHarnessQueryClient(client);

    const { result, unmount } = await renderHook(
      () => useMutation({ mutationFn: async () => 'ok', gcTime: 60_000 }),
      {
        wrapper: ({ children }: { children: React.ReactNode }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      }
    );
    await act(async () => {
      await result.current.mutateAsync(undefined);
    });

    const mutation = client.getMutationCache().getAll()[0];
    expect(mutation).toBeDefined();
    const destroySpy = jest.spyOn(mutation as NonNullable<typeof mutation>, 'destroy');

    // Unmount first (as the setup's afterEach does via RNTL cleanup): that is
    // what arms the mutation's gc timer (`removeObserver` → `scheduleGc`).
    await act(async () => {
      unmount();
    });

    clearHarnessQueryClients();

    // `destroy()` is the call that clears a mutation's gc timer
    // (`Removable.destroy` → `clearGcTimeout`); `client.clear()` alone never
    // reaches it, which is the leak this pins. The timer itself is
    // additionally covered by the unref'd-provider pin below.
    expect(destroySpy).toHaveBeenCalled();
    expect(client.getMutationCache().getAll()).toHaveLength(0);
    expect(client.getQueryCache().getAll()).toHaveLength(0);
  });
});

describe('the setup timeoutManager provider', () => {
  it('unrefs timers so a pending gc timer cannot keep the worker alive', () => {
    const id = timeoutManager.setTimeout(() => {}, 60_000);
    try {
      const timer = id as unknown as { hasRef?: () => boolean };
      expect(typeof timer.hasRef).toBe('function');
      expect(timer.hasRef?.()).toBe(false);
    } finally {
      timeoutManager.clearTimeout(id);
    }
  });

  it('delegates to the current global timers, so jest fake timers still drive it', () => {
    jest.useFakeTimers();
    try {
      const callback = jest.fn();
      timeoutManager.setTimeout(callback, 1_000);
      jest.advanceTimersByTime(999);
      expect(callback).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(callback).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });
});
