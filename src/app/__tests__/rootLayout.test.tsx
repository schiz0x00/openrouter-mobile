/**
 * Root layout — one visible heading per route (W4-4, org-screens#19).
 *
 * The contract under test is the props `RootLayout` hands the root `Stack`:
 * tab screens keep their in-body `ScreenTitle` (stack header suppressed),
 * secondary stack screens carry the stack title only, and the three routes
 * whose screens render their own in-body heading (`connect` title2, `byok`
 * title1, `+not-found`'s EmptyState title) suppress the stack title text
 * ('') so exactly one heading shows.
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
import * as ScreenCapture from 'expo-screen-capture';
import React from 'react';
import { AccessibilityInfo, AppState, InteractionManager, Platform } from 'react-native';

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
    // Reads a mutable global so a test can mount the root layout on a
    // chosen route (the screen-capture protection is pathname-driven).
    usePathname: () => {
      const store = globalThis as unknown as { __rootLayoutPathname?: string | null };
      return store.__rootLayoutPathname ?? '/';
    },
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

jest.mock('expo-screen-capture', () => ({
  preventScreenCaptureAsync: jest.fn(async () => undefined),
  allowScreenCaptureAsync: jest.fn(async () => undefined),
}));

function setRootPathname(pathname: string | null): void {
  (globalThis as unknown as { __rootLayoutPathname?: string | null }).__rootLayoutPathname =
    pathname;
}

type NetInfoListener = (state: {
  isConnected: boolean | null;
  isInternetReachable?: boolean | null;
}) => void;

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
    // +not-found's EmptyState title ('That screen does not exist') is sole.
    expect(routeOptions(captured, '+not-found').title).toBe('');
  });

  it('keeps exactly the stack titles for the stack-titled secondary routes', () => {
    expect(routeOptions(captured, 'model/[id]').title).toBe('Model');
    expect(routeOptions(captured, 'key/[hash]').title).toBe('API key');
    expect(routeOptions(captured, 'generation/[id]').title).toBe('Request');
    expect(routeOptions(captured, 'activity').title).toBe('Activity');
    expect(routeOptions(captured, 'workspaces').title).toBe('Workspaces');
    expect(routeOptions(captured, 'guardrails').title).toBe('Guardrails');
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

    // Captive portal / dead upstream: associated to Wi-Fi (`isConnected`
    // true) but nothing is reachable (`isInternetReachable` false). The app
    // must count itself OFFLINE here — queries pause and the offline
    // explanation can fire instead of first loads skeletoning to the 20s
    // API deadline against a black-holed radio.
    await act(async () => {
      listeners.forEach((listener) => listener({ isConnected: true, isInternetReachable: false }));
    });
    expect(onlineManager.isOnline()).toBe(false);

    // Reachability unknown (`null`) is online, exactly like connectivity:
    // `!== false` on both signals, never truthiness.
    await act(async () => {
      listeners.forEach((listener) => listener({ isConnected: true, isInternetReachable: null }));
    });
    expect(onlineManager.isOnline()).toBe(true);

    await act(async () => {
      listeners.forEach((listener) => listener({ isConnected: true, isInternetReachable: true }));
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

describe('auth-failure credential probe', () => {
  const layout = require('../_layout') as typeof import('../_layout');
  const errors = require('../../lib/api/errors') as typeof import('../../lib/api/errors');

  let verifySpy: jest.SpyInstance;
  let previousStatus: ReturnType<typeof useCredentialStore.getState>['status'];
  let previousEpoch: number;
  let previousError: ReturnType<typeof useCredentialStore.getState>['error'];

  beforeEach(() => {
    const state = useCredentialStore.getState();
    previousStatus = state.status;
    previousEpoch = state.epoch;
    previousError = state.error;
    verifySpy = jest.spyOn(state, 'verify').mockResolvedValue('verified');
  });

  afterEach(() => {
    verifySpy.mockRestore();
    useCredentialStore.setState({
      status: previousStatus,
      epoch: previousEpoch,
      error: previousError,
    });
  });

  function connect(epoch: number): void {
    useCredentialStore.setState({ status: 'connected', epoch, error: null });
  }

  // The trees mounted by the earlier describes in this file are still
  // subscribed to the store: flipping it to `connected` re-renders them
  // and their foreground effects re-subscribe, which the jest AppState mock
  // answers with an immediate 'active' — a legitimate
  // `verify({source:'foreground'})` sweep that is not the probe under test.
  // Probe assertions therefore count only `{force:true}` calls, and each
  // test clears the mock after connecting so those sweeps never leak in.
  function forceProbeCalls(): unknown[][] {
    return verifySpy.mock.calls.filter(
      (call) => (call[0] as { force?: boolean } | undefined)?.force === true
    );
  }

  function unauthorized(): never {
    throw new errors.ApiError({ kind: 'unauthorized', message: 'nope' });
  }

  async function failQuery(key: readonly unknown[], epochClient = layout.createQueryClient()) {
    await expect(epochClient.fetchQuery({ queryKey: key, queryFn: unauthorized })).rejects.toThrow(
      'nope'
    );
  }

  it('probes after a 401 on the guardrail member-assignments key (epoch not trailing)', async () => {
    connect(7);
    // `[...guardrailAssignments(tier, id, epoch), 'members']`: the epoch is
    // second-to-last, so a trailing-element check missed this key entirely
    // and a revoked credential stayed "connected" behind a dead screen.
    verifySpy.mockClear();
    await failQuery(['guardrails', 'g1', 'assignments', 'management', 7, 'members']);
    expect(forceProbeCalls()).toHaveLength(1);
    expect(verifySpy).toHaveBeenCalledWith({ force: true });
  });

  it('probes for credential-scoped models keys (exact public prefix, not head)', async () => {
    connect(8);
    // `['models','user',…]` shares the `models` head with the public
    // catalog but is credential-scoped — the exemption is the exact
    // public key, never the head.
    verifySpy.mockClear();
    await failQuery(['models', 'user', 'none', 8]);
    expect(forceProbeCalls()).toHaveLength(1);
  });

  it('never probes for the public catalog keys', async () => {
    connect(9);
    verifySpy.mockClear();
    await failQuery(['models', 'public']);
    await failQuery(['providers', 'icons']);
    await failQuery(['model', 'openai/gpt']);
    expect(forceProbeCalls()).toHaveLength(0);
  });

  it('never probes for a stale-epoch key under the current credential', async () => {
    connect(10);
    verifySpy.mockClear();
    await failQuery(['credits', 'none', 999]);
    expect(forceProbeCalls()).toHaveLength(0);
  });

  it('never probes while disconnected', async () => {
    useCredentialStore.setState({ status: 'disconnected', epoch: 10, error: null });
    verifySpy.mockClear();
    await failQuery(['credits', 'none', 10]);
    expect(forceProbeCalls()).toHaveLength(0);
  });

  it('probes after a mutation 401', async () => {
    connect(12);
    const client = layout.createQueryClient();
    const mutation = client.getMutationCache().build(client, {
      mutationKey: ['keys', 'create', 'none', 12],
      mutationFn: unauthorized,
    });
    verifySpy.mockClear();
    await expect(mutation.execute(undefined)).rejects.toThrow('nope');
    expect(forceProbeCalls()).toHaveLength(1);
    expect(verifySpy).toHaveBeenCalledWith({ force: true });
  });

  it('dedupes concurrent 401 probes to one verify per epoch', async () => {
    connect(11);
    let release: () => void = () => undefined;
    verifySpy.mockImplementation(
      () =>
        new Promise<'verified'>((resolve) => {
          release = () => resolve('verified');
        })
    );
    verifySpy.mockClear();
    await failQuery(['credits', 'none', 11]);
    await failQuery(['activity', 'none', 11]);
    expect(forceProbeCalls()).toHaveLength(1);
    expect(verifySpy).toHaveBeenCalledWith({ force: true });
    release();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  });
});

describe('web foreground sweep, capture protection and deferred restore', () => {
  it('classifies only the money routes for native capture protection', () => {
    const layout = require('../_layout') as typeof import('../_layout');
    expect(layout.isScreenCaptureProtectedPath('/')).toBe(true);
    expect(layout.isScreenCaptureProtectedPath('/usage')).toBe(true);
    expect(layout.isScreenCaptureProtectedPath('/models')).toBe(false);
    expect(layout.isScreenCaptureProtectedPath('/keys')).toBe(false);
    expect(layout.isScreenCaptureProtectedPath('/connect')).toBe(false);
    expect(layout.isScreenCaptureProtectedPath(null)).toBe(false);
  });

  it('engages FLAG_SECURE on a protected route and not on an unprotected one', async () => {
    const prevent = ScreenCapture.preventScreenCaptureAsync as jest.Mock;
    prevent.mockClear();
    setRootPathname('/usage');
    await renderRoot();
    expect(prevent).toHaveBeenCalledTimes(1);

    prevent.mockClear();
    setRootPathname('/models');
    await renderRoot();
    expect(prevent).not.toHaveBeenCalled();
    setRootPathname('/');
  });

  it('defers the catalog restore behind runAfterInteractions', async () => {
    const spy = jest.spyOn(InteractionManager, 'runAfterInteractions');
    try {
      setRootPathname('/models');
      await renderRoot();
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      setRootPathname('/');
    }
  });

  it('runs the foreground sweep on web visibility-visible, never on hidden', async () => {
    const platform = Platform as unknown as { OS: string };
    const originalOS = platform.OS;
    const listeners = new Map<string, (() => void)[]>();
    const fakeDocument = {
      hidden: false,
      addEventListener: jest.fn((event: string, callback: () => void) => {
        const list = listeners.get(event) ?? [];
        list.push(callback);
        listeners.set(event, list);
      }),
      removeEventListener: jest.fn(),
    };
    const globals = globalThis as unknown as Record<string, unknown>;
    globals.document = fakeDocument;
    globals.window = { addEventListener: jest.fn(), removeEventListener: jest.fn() };
    const verifySpy = jest
      .spyOn(useCredentialStore.getState(), 'verify')
      .mockResolvedValue('verified');
    platform.OS = 'web';
    try {
      await renderRoot();
      const callbacks = listeners.get('visibilitychange') ?? [];
      expect(callbacks.length).toBeGreaterThan(0);

      fakeDocument.hidden = false;
      await act(async () => {
        callbacks.forEach((callback) => callback());
      });
      expect(verifySpy).toHaveBeenCalledWith({ source: 'foreground' });

      verifySpy.mockClear();
      fakeDocument.hidden = true;
      await act(async () => {
        callbacks.forEach((callback) => callback());
      });
      expect(verifySpy).not.toHaveBeenCalled();
      fakeDocument.hidden = false;
    } finally {
      platform.OS = originalOS;
      verifySpy.mockRestore();
      // The document/window stubs intentionally stay installed: the
      // setup cleanup unmounts this tree after the test, and the web
      // effect cleanups reach `document`/`window` at unmount time.
    }
  });
});

describe('shared ref-counted screen-capture guard (#15)', () => {
  const layout = require('../_layout') as typeof import('../_layout');
  const { useScreenCaptureProtection } = layout;
  const prevent = ScreenCapture.preventScreenCaptureAsync as jest.Mock;
  const allow = ScreenCapture.allowScreenCaptureAsync as jest.Mock;

  function CaptureProbe() {
    useScreenCaptureProtection(true);
    return null;
  }

  function deferred(): {
    promise: Promise<void>;
    resolve: () => void;
    reject: (error: unknown) => void;
  } {
    let resolve: () => void = () => undefined;
    let reject: (error: unknown) => void = () => undefined;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  async function flushTicks(): Promise<void> {
    await act(async () => {
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });
  }

  beforeEach(() => {
    prevent.mockImplementation(async () => undefined);
    allow.mockImplementation(async () => undefined);
    prevent.mockClear();
    allow.mockClear();
    setRootPathname('/models');
  });

  afterEach(async () => {
    // Drain any queued platform op from the test just run so its calls
    // cannot land inside the next test's cleared mock counts, and restore
    // the factory implementations the gate tests replaced.
    await flushTicks();
    prevent.mockImplementation(async () => undefined);
    allow.mockImplementation(async () => undefined);
    setRootPathname('/');
  });

  it('allows capture only when the last stacked hold is released', async () => {
    const releaseA = await layout.acquireScreenCaptureProtection();
    const releaseB = await layout.acquireScreenCaptureProtection();
    // Two stacked secret surfaces, one platform engage.
    expect(prevent).toHaveBeenCalledTimes(1);

    // The top screen unmounting must not clear the flag under the revealed
    // secret still on screen underneath it.
    releaseA();
    await flushTicks();
    expect(allow).not.toHaveBeenCalled();

    releaseB();
    releaseB();
    await waitFor(() => expect(allow).toHaveBeenCalledTimes(1));
    expect(prevent).toHaveBeenCalledTimes(1);
  });

  it('hands a joiner its release only after the in-flight engage lands', async () => {
    const gate = deferred();
    prevent.mockImplementation(() => gate.promise);
    let aResolved = false;
    let bResolved = false;
    const holdA = layout.acquireScreenCaptureProtection().then((release) => {
      aResolved = true;
      return release;
    });
    const holdB = layout.acquireScreenCaptureProtection().then((release) => {
      bResolved = true;
      return release;
    });
    await flushTicks();
    // Both callers await the one flight: plaintext must not be revealed
    // (the `await acquire` in a toggle handler) before the flag is set.
    expect(prevent).toHaveBeenCalledTimes(1);
    expect(aResolved).toBe(false);
    expect(bResolved).toBe(false);

    gate.resolve();
    const releaseA = await holdA;
    const releaseB = await holdB;
    releaseA();
    await flushTicks();
    expect(allow).not.toHaveBeenCalled();
    releaseB();
    await waitFor(() => expect(allow).toHaveBeenCalledTimes(1));
  });

  it('releases an engage that lands after its holder already left', async () => {
    const gate = deferred();
    prevent.mockImplementation(() => gate.promise);
    const view = await render(<CaptureProbe />);
    await flushTicks();
    expect(prevent).toHaveBeenCalledTimes(1);

    // Unmount inside the flight: the hook's cancelled cleanup releases the
    // hold the moment it resolves, instead of stranding FLAG_SECURE.
    view.unmount();
    gate.resolve();
    await waitFor(() => expect(allow).toHaveBeenCalledTimes(1));
  });

  it('rejects on a failed engage, drops the hold, and retries next time', async () => {
    prevent.mockImplementationOnce(async () => {
      throw new Error('capture blocked unavailable');
    });
    await expect(layout.acquireScreenCaptureProtection()).rejects.toThrow(
      'capture blocked unavailable'
    );
    await flushTicks();
    // Nothing was ever engaged, so there is nothing to allow — and the
    // failed hold must not strand the count above zero.
    expect(allow).not.toHaveBeenCalled();

    const release = await layout.acquireScreenCaptureProtection();
    expect(prevent).toHaveBeenCalledTimes(2);
    release();
    await waitFor(() => expect(allow).toHaveBeenCalledTimes(1));
  });
});

describe('credential rejection announcement (#16)', () => {
  const REJECTED_MESSAGE = 'That key was rejected. OpenRouter no longer accepts the stored key.';
  const platform = Platform as unknown as { OS: string };

  let announceSpy: jest.SpyInstance;
  let focusSpy: jest.SpyInstance;
  let previousStatus: ReturnType<typeof useCredentialStore.getState>['status'];

  function rejectedAnnouncements(): number {
    return announceSpy.mock.calls.filter((call) => call[0] === REJECTED_MESSAGE).length;
  }

  async function setStatus(status: typeof previousStatus): Promise<void> {
    await act(async () => {
      useCredentialStore.setState({ status });
    });
  }

  beforeEach(() => {
    previousStatus = useCredentialStore.getState().status;
    announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(async () => true);
    focusSpy = jest.spyOn(AccessibilityInfo, 'setAccessibilityFocus').mockImplementation(() => {});
    setRootPathname('/models');
  });

  afterEach(async () => {
    announceSpy.mockRestore();
    focusSpy.mockRestore();
    await setStatus(previousStatus);
    setRootPathname('/');
  });

  it('stays silent on a cold launch that never connected, then announces a real rejection once on iOS', async () => {
    const originalOS = platform.OS;
    platform.OS = 'ios';
    try {
      await setStatus('disconnected');
      await renderRoot();
      await act(async () => {
        await Promise.resolve();
      });

      // Cold launch: checking → invalid was never a working session, so
      // there is no rejection to announce (and nothing to focus).
      await setStatus('checking');
      announceSpy.mockClear();
      focusSpy.mockClear();
      await setStatus('invalid');
      await act(async () => {
        await Promise.resolve();
      });
      expect(rejectedAnnouncements()).toBe(0);
      expect(focusSpy).not.toHaveBeenCalled();

      // A live session rejected mid-flight: iOS moves focus to the new
      // heading (which speaks the sentence) instead of announcing too.
      await setStatus('connected');
      announceSpy.mockClear();
      focusSpy.mockClear();
      await setStatus('invalid');
      await waitFor(() => expect(focusSpy).toHaveBeenCalled());
      expect(rejectedAnnouncements()).toBe(0);
      expect(
        screen.queryAllByTestId('credential-invalid-heading', { includeHiddenElements: true })
          .length
      ).toBeGreaterThan(0);

      // Staying invalid does not re-announce; a fresh connected → invalid
      // transition does (once per transition).
      const focusesAfterFirst = focusSpy.mock.calls.length;
      await setStatus('invalid');
      await act(async () => {
        await Promise.resolve();
      });
      expect(focusSpy.mock.calls.length).toBe(focusesAfterFirst);
      await setStatus('connected');
      await setStatus('invalid');
      await waitFor(() => expect(focusSpy.mock.calls.length).toBeGreaterThan(focusesAfterFirst));
    } finally {
      platform.OS = originalOS;
    }
  });

  it('announces instead of focusing off iOS', async () => {
    const originalOS = platform.OS;
    platform.OS = 'android';
    try {
      await setStatus('disconnected');
      await renderRoot();
      await act(async () => {
        await Promise.resolve();
      });
      await setStatus('connected');
      announceSpy.mockClear();
      focusSpy.mockClear();
      await setStatus('invalid');
      await waitFor(() => expect(rejectedAnnouncements()).toBeGreaterThan(0));
      expect(focusSpy).not.toHaveBeenCalled();
      // The focus heading is iOS-only; Android gets the announcement.
      expect(
        screen.queryAllByTestId('credential-invalid-heading', { includeHiddenElements: true })
          .length
      ).toBe(0);
    } finally {
      platform.OS = originalOS;
    }
  });
});
