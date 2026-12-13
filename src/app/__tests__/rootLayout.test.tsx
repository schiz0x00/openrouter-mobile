/**
 * Root layout — one visible heading per route (W4-4, org-screens#19).
 *
 * The contract under test is the props `RootLayout` hands the root `Stack`:
 * tab screens keep their in-body `ScreenTitle` (stack header suppressed),
 * secondary stack screens carry the stack title only, and the two routes
 * whose screens render their own in-body heading (`connect` title2, `byok`
 * title1) suppress the stack title text ('') so exactly one heading shows.
 * `members`' fallback here is aligned to the screen's in-file 'Members'.
 *
 * The real navigator host needs a native runtime this suite does not have,
 * so `expo-router`'s `Stack` is mocked as a passthrough capturing its props
 * plus every `Stack.Screen` child's name/options — the same pattern as
 * `(tabs)/__tests__/tabsLayout.test.tsx`, for the same reason.
 *
 * The platform wiring `_layout` installs at module scope — `focusManager`
 * bound to `AppState`, `onlineManager` bound to NetInfo's `isConnected` —
 * is pinned behaviourally below by invoking the captured callbacks. Those
 * two predicates are what make `refetchOnWindowFocus` and offline pausing
 * fire on native at all; with the callbacks swallowed by noop mocks (the
 * previous shape here), inverting either one broke foreground refresh on
 * device while all 849 tests stayed green.
 */

import { focusManager, onlineManager } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { AppState } from 'react-native';

// `_layout` is imported lazily in `renderRoot`, *after* the AppState spy
// below is installed: its module scope registers the focusManager wiring
// (`AppState.addEventListener('change', …)` → `handleFocus(state ===
// 'active')`) at import time, so a spy installed afterwards would miss the
// very registration under test and the callback would be unreachable.
import { useCredentialStore } from '../../state/credential';
import { TypeScale, themes } from '../../theme/tokens';

interface CapturedRoute {
  name?: string;
  options?: Record<string, unknown>;
}

interface CapturedStack {
  screenOptions?: {
    headerTitleStyle?: Record<string, unknown>;
    [key: string]: unknown;
  };
  routes: CapturedRoute[];
}

const capture = (): CapturedStack => {
  const store = globalThis as unknown as { __rootLayoutCapture?: CapturedStack };
  store.__rootLayoutCapture ??= { routes: [] };
  return store.__rootLayoutCapture;
};

jest.mock('expo-router', () => {
  const ReactMock = require('react') as typeof React;

  function Stack(props: {
    screenOptions?: CapturedStack['screenOptions'];
    children?: React.ReactNode;
  }) {
    const store = globalThis as unknown as { __rootLayoutCapture?: CapturedStack };
    store.__rootLayoutCapture ??= { routes: [] };
    store.__rootLayoutCapture.screenOptions = props.screenOptions;
    return ReactMock.createElement(ReactMock.Fragment, null, props.children);
  }

  function StackScreen(props: CapturedRoute) {
    const store = globalThis as unknown as { __rootLayoutCapture?: CapturedStack };
    store.__rootLayoutCapture ??= { routes: [] };
    store.__rootLayoutCapture.routes.push({ name: props.name, options: props.options });
    return null;
  }

  Stack.Screen = StackScreen;
  return {
    Stack,
    router: { push: jest.fn(), back: jest.fn(), replace: jest.fn(), canGoBack: () => true },
    useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
    useLocalSearchParams: () => ({}),
    useIsFocused: () => true,
    Link: ({ children }: { children: React.ReactNode }) =>
      ReactMock.createElement(ReactMock.Fragment, null, children),
  };
});

// The real provider waits for a native inset measurement that never lands
// under jest (the screen harness passes `initialMetrics` for the same
// reason); the root navigator under test reads no insets, so a passthrough
// with zero insets is faithful for this contract.
jest.mock('react-native-safe-area-context', () => {
  const ReactMock = require('react') as typeof React;
  const insets = { top: 0, left: 0, right: 0, bottom: 0 };
  const frame = { x: 0, y: 0, width: 390, height: 844 };
  return {
    SafeAreaProvider: ({ children }: { children?: React.ReactNode }) =>
      ReactMock.createElement(ReactMock.Fragment, null, children),
    SafeAreaInsetsContext: ReactMock.createContext(insets),
    SafeAreaFrameContext: ReactMock.createContext(frame),
    useSafeAreaInsets: () => insets,
    useSafeAreaFrame: () => frame,
  };
});

jest.mock('expo-splash-screen', () => ({
  preventAutoHideAsync: jest.fn(async () => undefined),
  hideAsync: jest.fn(async () => undefined),
}));

type NetInfoListener = (state: { isConnected: boolean | null }) => void;

function netInfoListeners(): NetInfoListener[] {
  const store = globalThis as unknown as { __rootLayoutNetInfoListeners?: NetInfoListener[] };
  return store.__rootLayoutNetInfoListeners ?? [];
}

jest.mock('@react-native-community/netinfo', () => ({
  __esModule: true,
  default: {
    // Capture the callback instead of swallowing it: `_layout` binds
    // `onlineManager` to it at module scope (`setOnline(state.isConnected
    // !== false)`), and that predicate is the behaviour under test below.
    // The returned unsubscribe is deliberately a noop that keeps the
    // registry — the suite reads the historical registration after the
    // shared render has been cleaned up between tests.
    addEventListener: jest.fn((callback: NetInfoListener) => {
      const store = globalThis as unknown as { __rootLayoutNetInfoListeners?: NetInfoListener[] };
      store.__rootLayoutNetInfoListeners ??= [];
      store.__rootLayoutNetInfoListeners.push(callback);
      return () => undefined;
    }),
  },
}));

jest.mock('react-native-gesture-handler', () => {
  const ReactMock = require('react') as typeof React;
  return {
    GestureHandlerRootView: ({ children }: { children?: React.ReactNode }) =>
      ReactMock.createElement(ReactMock.Fragment, null, children),
  };
});

interface AppStateRegistration {
  event: string;
  callback: (state: string) => void;
}

/**
 * Every `AppState.addEventListener` registration, captured rather than
 * swallowed. Two registrations carry behaviour: focusManager's
 * module-scope binding (`handleFocus(state === 'active')`) and
 * `useForegroundVerification`'s mount-time listener (a `verify` on
 * `'active'` only). Inverting either predicate broke foreground refresh
 * on device while every test stayed green — `focusPolling.test.tsx`
 * drives `focusManager` directly and never exercised this wiring.
 */
const appStateRegistrations: AppStateRegistration[] = [];
const appStateSpy = jest.spyOn(AppState, 'addEventListener').mockImplementation(((
  event: string,
  callback: (state: string) => void
) => {
  appStateRegistrations.push({ event, callback });
  // Deliberately does not unregister from the registry above: the suite
  // renders once in `beforeAll` and the setup's `afterEach` cleanup
  // unmounts it after the first test, but the captured callbacks (and the
  // behaviour they pin) remain the ones the wiring registered.
  return { remove: jest.fn() };
}) as typeof AppState.addEventListener);

function fireAppState(state: string): void {
  for (const registration of appStateRegistrations) {
    if (registration.event === 'change') registration.callback(state);
  }
}

async function renderRoot(): Promise<CapturedStack> {
  (globalThis as unknown as { __rootLayoutCapture?: CapturedStack }).__rootLayoutCapture = {
    routes: [],
  };
  // `require`, not dynamic `import()`: this jest/babel transform has no
  // dynamic-import support ("invoked without --experimental-vm-modules").
  // Laziness is what matters — the first require evaluates `_layout`'s
  // module scope, after the AppState spy above is installed.
  const RootLayout = (require('../_layout') as typeof import('../_layout')).default;
  await render(<RootLayout />);
  await waitFor(() => expect(capture().routes.length).toBeGreaterThan(0));
  return capture();
}

function routeOptions(captured: CapturedStack, name: string): Record<string, unknown> {
  const route = captured.routes.find((r) => r.name === name);
  if (!route?.options) throw new Error(`route ${name} was not configured`);
  return route.options;
}

describe('root layout heading contract', () => {
  // One render serves every assertion: the tree under test is the same on
  // each read, and re-rendering per test would only multiply the boot
  // deadline timers below.
  let captured: CapturedStack;
  let verifySpy: jest.SpyInstance;

  beforeAll(async () => {
    // Spied before the first render so the foreground listener the
    // navigator registers on mount closes over the spy: invoking the
    // captured AppState callback with 'active' must reach it.
    verifySpy = jest.spyOn(useCredentialStore.getState(), 'verify');
    captured = await renderRoot();
  });

  afterAll(() => {
    // focusManager/onlineManager are process singletons and the wiring
    // tests below drive them offline/unfocused; restore them so no state
    // leaks into the next suite sharing this worker.
    onlineManager.setOnline(true);
    focusManager.setFocused(true);
    verifySpy.mockRestore();
    appStateSpy.mockRestore();
    // No fixed sleep for the boot/restore deadline timers: `_layout` now
    // clears both on unmount, and the setup's cleanup unmounts this render
    // after the first test.
  });

  it('sets the stack header title from the headline type token', () => {
    const titleStyle = captured.screenOptions?.headerTitleStyle;
    expect(titleStyle?.fontSize).toBe(TypeScale.headline.fontSize);
    expect(titleStyle?.fontWeight).toBe(TypeScale.headline.fontWeight);
    // The rendered theme under jest is the light system scheme.
    expect(titleStyle?.color).toBe(themes.light.colors.text);
  });

  it('suppresses the stack header for the tabs (in-body ScreenTitle is sole)', () => {
    expect(routeOptions(captured, '(tabs)').headerShown).toBe(false);
  });

  it('suppresses stack title text where the screen renders its own heading', () => {
    // connect keeps its modal chrome; only the title text is suppressed.
    expect(routeOptions(captured, 'connect')).toMatchObject({ title: '', presentation: 'modal' });
    // byok's in-body title1 ('BYOK credentials', both branches) is sole.
    expect(routeOptions(captured, 'byok').title).toBe('');
  });

  it('keeps exactly the stack titles for the stack-titled secondary routes', () => {
    expect(routeOptions(captured, 'model/[id]').title).toBe('Model');
    expect(routeOptions(captured, 'key/[hash]').title).toBe('API key');
    expect(routeOptions(captured, 'generation/[id]').title).toBe('Request');
    expect(routeOptions(captured, 'activity').title).toBe('Activity');
    expect(routeOptions(captured, 'workspaces').title).toBe('Workspaces');
    expect(routeOptions(captured, 'guardrails').title).toBe('Guardrails');
    expect(routeOptions(captured, '+not-found').title).toBe('Not found');
  });

  it("aligns the members fallback with the screen's own 'Members' title", () => {
    expect(routeOptions(captured, 'members').title).toBe('Members');
  });

  it('wires NetInfo connectivity into onlineManager (null counts as online)', async () => {
    const listeners = netInfoListeners();
    expect(listeners.length).toBeGreaterThan(0);

    await act(async () => {
      listeners.forEach((listener) => listener({ isConnected: false }));
    });
    expect(onlineManager.isOnline()).toBe(false);

    await act(async () => {
      listeners.forEach((listener) => listener({ isConnected: true }));
    });
    expect(onlineManager.isOnline()).toBe(true);

    // `null` means "not known yet" and must not hold queries back: the
    // predicate is `!== false`, not truthiness. Inverting it would pause
    // every query on an unanswered radio check.
    await act(async () => {
      listeners.forEach((listener) => listener({ isConnected: null }));
    });
    expect(onlineManager.isOnline()).toBe(true);
  });

  it('wires AppState into focusManager and foreground credential verification', async () => {
    expect(appStateRegistrations.some((registration) => registration.event === 'change')).toBe(
      true
    );
    verifySpy.mockClear();

    await act(async () => {
      fireAppState('background');
    });
    expect(focusManager.isFocused()).toBe(false);
    expect(verifySpy).not.toHaveBeenCalled();

    await act(async () => {
      fireAppState('active');
    });
    expect(focusManager.isFocused()).toBe(true);
    expect(verifySpy).toHaveBeenCalledWith({ source: 'foreground' });
  });
});

describe('query-client retry wiring and background cover (items 44/42)', () => {
  it('wires the shared shouldRetryQuery predicate as the QueryClient default', () => {
    const layout = require('../_layout') as typeof import('../_layout');
    const errors = require('../../lib/api/errors') as typeof import('../../lib/api/errors');
    const client = layout.createQueryClient();
    const retry = client.getDefaultOptions().queries?.retry;
    expect(retry).toBe(errors.shouldRetryQuery);
    const retryFn = retry as (count: number, error: unknown) => boolean;
    expect(retryFn(0, new errors.ApiError({ kind: 'server', message: 'x' }))).toBe(false);
    expect(retryFn(0, new Error('boom'))).toBe(true);
    expect(retryFn(2, new Error('boom'))).toBe(false);
  });

  it('covers the app while backgrounded and uncovers on active', async () => {
    // The first describe's afterAll restored the AppState spy; reinstall the
    // capturing implementation so this mount's registrations are reachable.
    jest.spyOn(AppState, 'addEventListener').mockImplementation(((
      event: string,
      callback: (state: string) => void
    ) => {
      appStateRegistrations.push({ event, callback });
      return { remove: jest.fn() };
    }) as typeof AppState.addEventListener);
    await renderRoot();
    await waitFor(() => expect(appStateRegistrations.length).toBeGreaterThan(3));
    await act(async () => {
      fireAppState('background');
    });
    await waitFor(() =>
      expect(
        screen.queryAllByTestId('background-cover', { includeHiddenElements: true }).length
      ).toBeGreaterThan(0)
    );
    await act(async () => {
      fireAppState('active');
    });
    await waitFor(() =>
      expect(
        screen.queryAllByTestId('background-cover', { includeHiddenElements: true })
      ).toHaveLength(0)
    );
  });
});
