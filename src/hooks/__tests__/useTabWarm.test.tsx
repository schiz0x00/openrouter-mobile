/**
 * Fan-out pins the single-consumer suites cannot see: the shared stores
 * behind `useIsAppActive` / `useTabFocused` must register exactly one native
 * subscription (AppState, or one focus/blur pair per navigation) however
 * many consumers mount, torn down only by the last. Also pins `useTabWarm`'s
 * AppState subscription ending at delivery. Single-consumer semantics live
 * in `queries.test.tsx`.
 */

import { act, renderHook } from '@testing-library/react-native';
import { onlineManager } from '@tanstack/react-query';
import { AppState, Platform } from 'react-native';

jest.mock('expo-router', () => ({
  useIsFocused: jest.fn(),
  useNavigation: jest.fn(),
}));

/* eslint-disable import/first -- the mock above must register before the imports below resolve `expo-router` */
import { useIsFocused, useNavigation } from 'expo-router';

import {
  useIsAppActive,
  useIsOnline,
  useTabFocused,
  useTabWarm,
  WARM_AFTER_MS,
  WARM_MAX_DEFERRAL_MS,
} from '../useTabWarm';
/* eslint-enable import/first */

const mockUseIsFocused = useIsFocused as jest.MockedFunction<() => boolean>;

interface FakeNavigationRegistration {
  event: 'focus' | 'blur';
  handler: () => void;
  remove: jest.Mock;
}

interface FakeNavigation {
  isFocused: jest.Mock<boolean, []>;
  addListener: jest.Mock<() => void, ['focus' | 'blur', () => void]>;
  registrations: FakeNavigationRegistration[];
  setFocused: (next: boolean) => void;
  fire: (event: 'focus' | 'blur') => void;
}

/** Minimal navigation double: mutable `isFocused` flag, recorded
 * registrations with remove spies, and `fire` to deliver an event. */
function makeFakeNavigation(initialFocused: boolean): FakeNavigation {
  let focused = initialFocused;
  const registrations: FakeNavigationRegistration[] = [];
  const addListener = jest.fn((_event: 'focus' | 'blur', _handler: () => void) => () => undefined);
  addListener.mockImplementation((event, handler) => {
    const remove = jest.fn();
    registrations.push({ event, handler, remove });
    return remove;
  });
  return {
    isFocused: jest.fn(() => focused),
    addListener,
    registrations,
    setFocused: (next) => {
      focused = next;
    },
    fire: (event) => {
      for (const registration of registrations) {
        if (registration.event === event) registration.handler();
      }
    },
  };
}

const mockUseNavigation = useNavigation as unknown as jest.Mock<FakeNavigation | undefined, []>;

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

    // Three consumers, one native subscription.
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

      // Stable module identities: a re-render must not tear down and
      // re-add the onlineManager listener.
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

    // Settled without ever being focused: subscription already gone.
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

describe('useTabFocused shared store', () => {
  beforeEach(() => {
    // Default: no navigation to share, so the fallback reads `useIsFocused`
    // (the router-stub shape every other suite in this repo uses).
    mockUseNavigation.mockReturnValue(undefined);
    mockUseIsFocused.mockReturnValue(true);
  });

  it('shares one focus/blur pair across consumers under the same navigation', async () => {
    const navigation = makeFakeNavigation(true);
    mockUseNavigation.mockReturnValue(navigation);

    const first = await renderHook(() => useTabFocused());
    const second = await renderHook(() => useTabFocused());
    const third = await renderHook(() => useTabFocused());

    // Three consumers, one subscription pair.
    expect(navigation.addListener).toHaveBeenCalledTimes(2);
    expect(navigation.registrations.map((r) => r.event)).toEqual(['focus', 'blur']);
    expect(first.result.current).toBe(true);
    expect(second.result.current).toBe(true);
    expect(third.result.current).toBe(true);

    navigation.setFocused(false);
    await act(async () => {
      navigation.fire('blur');
    });
    expect(first.result.current).toBe(false);
    expect(second.result.current).toBe(false);
    expect(third.result.current).toBe(false);

    navigation.setFocused(true);
    await act(async () => {
      navigation.fire('focus');
    });
    expect(first.result.current).toBe(true);
    expect(third.result.current).toBe(true);

    // Unmounting while others remain mounted must not detach the shared
    // pair out from under them.
    await act(async () => {
      first.unmount();
    });
    await act(async () => {
      second.unmount();
    });
    for (const registration of navigation.registrations) {
      expect(registration.remove).not.toHaveBeenCalled();
    }

    await act(async () => {
      third.unmount();
    });
    for (const registration of navigation.registrations) {
      expect(registration.remove).toHaveBeenCalledTimes(1);
    }
  });

  it('reads the initial blurred state from isFocused() without an event', async () => {
    const navigation = makeFakeNavigation(false);
    mockUseNavigation.mockReturnValue(navigation);

    const { result, unmount } = await renderHook(() => useTabFocused());
    expect(result.current).toBe(false);

    navigation.setFocused(true);
    await act(async () => {
      navigation.fire('focus');
    });
    expect(result.current).toBe(true);

    await act(async () => {
      unmount();
    });
  });

  it('falls back to useIsFocused when there is no navigation to share', async () => {
    mockUseIsFocused.mockReturnValue(false);
    const { result, rerender, unmount } = await renderHook(() => useTabFocused());
    expect(result.current).toBe(false);

    mockUseIsFocused.mockReturnValue(true);
    await act(async () => {
      rerender({});
    });
    expect(result.current).toBe(true);

    // The unknown (null) state defaults to focused, as before.
    mockUseIsFocused.mockReturnValue(undefined as never);
    await act(async () => {
      rerender({});
    });
    expect(result.current).toBe(true);

    await act(async () => {
      unmount();
    });
  });
});
