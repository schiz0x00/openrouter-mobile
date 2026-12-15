/**
 * Pins for the jest-worker teardown in `jest.setup.ts` / `src/testing/screen.tsx`:
 * (1) the harness destroys mutations explicitly before `client.clear()`,
 * because `MutationCache.clear()` leaves their gc timers armed; (2) the
 * setup's unref'd `timeoutManager` provider delegates to the current
 * global timers, so gc timers cannot hold a worker open.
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

    // Unmount first: that arms the mutation's gc timer.
    await act(async () => {
      unmount();
    });

    clearHarnessQueryClients();

    // `destroy()` clears a mutation's gc timer; `client.clear()` alone
    // never reaches it — the leak this pins.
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
