/**
 * The shared AppState subscription behind `useIsAppActive`, and the
 * AppState teardown inside `useTabWarm`'s delivery.
 *
 * `queries.test.tsx` pins single-consumer semantics (transitions, the
 * unknown-state default, the web arm) against the same mocks used here.
 * What it cannot see — because it renders one hook at a time — is the
 * fan-out: every mounted `SkeletonPulse`, `RefreshLine`, `FreshnessNote`
 * and `ResetCountdown` used to register its own native AppState listener,
 * dozens of JS callbacks for one foreground event, exactly during the
 * verify+refetch burst. The singleton store must register exactly one
 * native listener no matter how many consumers mount, and tear it down
 * only when the last consumer leaves. Likewise a never-focused tab's
 * warm-up subscription must end at delivery, not outlive it for the whole
 * session checking dead flags.
 */

import { act, renderHook } from '@testing-library/react-native';
import { onlineManager } from '@tanstack/react-query';
import { AppState, Platform } from 'react-native';

jest.mock('expo-router', () => ({
  useIsFocused: jest.fn(),
}));

/* eslint-disable import/first -- the mock above must register before the imports below resolve `expo-router` */
import { useIsFocused } from 'expo-router';

import {
  useIsAppActive,
  useIsOnline,
  useTabWarm,
  WARM_AFTER_MS,
  WARM_MAX_DEFERRAL_MS,
} from '../useTabWarm';
/* eslint-enable import/first */

const mockUseIsFocused = useIsFocused as jest.MockedFunction<() => boolean>;

const originalOS = Platform.OS;
const originalState = AppState.currentState;

function setNativeState(state: string | null) {
  (AppState as { currentState: string | null }).currentState = state;
}

/** Captures every native AppState listener registration with its remove spy. */
function captureAppStateRegistrations() {
  const listeners: ((state: string) => void)[] = [];
  const remove = jest.fn();
  const spy = jest.spyOn(AppState, 'addEventListener').mockImplementation(((
    _type: string,
    cb: (s: string) => void
  ) => {
    listeners.push(cb);
    return { remove };
  }) as never);
  return { listeners, remove, spy };
}

afterEach(() => {
  Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
  setNativeState(originalState as string | null);
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('useIsAppActive singleton subscription', () => {
  it('registers one native listener for many consumers and removes it with the last', async () => {
    const { listeners, remove } = captureAppStateRegistrations();
    setNativeState('active');

    const first = await renderHook(() => useIsAppActive());
    const second = await renderHook(() => useIsAppActive());
    const third = await renderHook(() => useIsAppActive());

    // Three mounted consumers, one native subscription: the fan-out is the
    // store's listener set, not RN's.
    expect(listeners).toHaveLength(1);
    expect(first.result.current).toBe(true);

    setNativeState('background');
    await act(async () => {
      listeners[0]?.('background');
    });
    expect(first.result.current).toBe(false);
    expect(second.result.current).toBe(false);
    expect(third.result.current).toBe(false);

    setNativeState('active');
    await act(async () => {
      listeners[0]?.('active');
    });
    expect(second.result.current).toBe(true);

    // Unmounting while others remain mounted must not detach the shared
    // listener out from under them.
    await act(async () => {
      first.unmount();
    });
    expect(remove).not.toHaveBeenCalled();
    await act(async () => {
      second.unmount();
    });
    expect(remove).not.toHaveBeenCalled();

    await act(async () => {
      third.unmount();
    });
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('registers one web visibility listener for many consumers', async () => {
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
      const first = await renderHook(() => useIsAppActive());
      const second = await renderHook(() => useIsAppActive());
      expect(listeners).toHaveLength(1);
      expect(first.result.current).toBe(true);

      fakeDocument.hidden = true;
      await act(async () => {
        listeners[0]?.();
      });
      expect(first.result.current).toBe(false);
      expect(second.result.current).toBe(false);

      await act(async () => {
        first.unmount();
      });
      expect(fakeDocument.removeEventListener).not.toHaveBeenCalled();

      await act(async () => {
        second.unmount();
      });
      expect(fakeDocument.removeEventListener).toHaveBeenCalledTimes(1);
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

describe('useIsOnline stable subscription', () => {
  it('subscribes once per mount across re-renders, and tracks onlineManager flips', async () => {
    const subscribeSpy = jest.spyOn(onlineManager, 'subscribe');
    try {
      onlineManager.setOnline(true);
      const { result, rerender, unmount } = await renderHook(() => useIsOnline());
      expect(result.current).toBe(true);
      const callsAfterMount = subscribeSpy.mock.calls.length;
      expect(callsAfterMount).toBeGreaterThan(0);

      // The whole point of the stable module identities: a re-render must
      // not tear down and re-add the onlineManager listener. Inline
      // subscribe/getSnapshot closures changed identity every render, so
      // every consumer (screen roots, FreshnessNotes, ~18 VendorLogos)
      // re-subscribed on each poll/focus flip.
      await act(async () => {
        rerender({});
      });
      await act(async () => {
        rerender({});
      });
      expect(subscribeSpy.mock.calls.length).toBe(callsAfterMount);

      await act(async () => {
        onlineManager.setOnline(false);
      });
      expect(result.current).toBe(false);

      await act(async () => {
        onlineManager.setOnline(true);
      });
      expect(result.current).toBe(true);

      await act(async () => {
        unmount();
      });
    } finally {
      onlineManager.setOnline(true);
      subscribeSpy.mockRestore();
    }
  });
});

describe('useTabWarm delivery teardown', () => {
  it('unsubscribes from AppState inside deliver(), before unmount', async () => {
    jest.useFakeTimers();
    mockUseIsFocused.mockReturnValue(false);
    const { listeners, remove } = captureAppStateRegistrations();

    const { result, unmount } = await renderHook(() => useTabWarm());
    expect(result.current).toBe(false);
    // The pending-flush subscription is live while the tab is cold.
    expect(listeners).toHaveLength(1);
    expect(remove).not.toHaveBeenCalled();

    // Delivery arrives via the bounded max-deferral timer in tests
    // (InteractionManager's setImmediate is blocked under fake timers, as
    // in queries.test.tsx).
    await act(async () => {
      jest.advanceTimersByTime(WARM_AFTER_MS);
      jest.advanceTimersByTime(WARM_MAX_DEFERRAL_MS);
    });
    expect(result.current).toBe(true);

    // Settled without ever being focused: the subscription must already be
    // gone — it previously lingered all session because the effect cleanup
    // only ran on unmount/dep change.
    expect(remove).toHaveBeenCalledTimes(1);

    // A late transition reaches nobody, and unmount does not remove twice.
    await act(async () => {
      listeners[0]?.('active');
    });
    await act(async () => {
      unmount();
    });
    expect(remove).toHaveBeenCalledTimes(1);
  });
});
