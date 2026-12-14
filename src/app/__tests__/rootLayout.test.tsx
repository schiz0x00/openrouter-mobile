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

import AsyncStorage from '@react-native-async-storage/async-storage';
import { focusManager, onlineManager } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import * as ScreenCapture from 'expo-screen-capture';
import * as SplashScreen from 'expo-splash-screen';
import React from 'react';
import {
  AccessibilityInfo,
  AppState,
  InteractionManager,
  Platform,
  StyleSheet,
} from 'react-native';

// `_layout` is imported lazily in `renderRoot`, *after* the AppState spy
// below is installed: its module scope registers the focusManager wiring
// (`AppState.addEventListener('change', …)` → `handleFocus(state ===
// 'active')`) at import time, so a spy installed afterwards would miss the
// very registration under test and the callback would be unreachable.
import * as screenCaptureGuard from '../../lib/screenCapture';
import { PERSIST_MAX_DEFERRAL_MS } from '../../lib/storage/queryCache';
import { useCredentialStore } from '../../state/credential';
import { BOOT_DEADLINE_MS, resetStoredThemePreferenceForTests } from '../../theme/ThemeProvider';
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
  enableAppSwitcherProtectionAsync: jest.fn(async () => undefined),
  disableAppSwitcherProtectionAsync: jest.fn(async () => undefined),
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

  it('derives the web document title per route instead of one constant', () => {
    const layout = require('../_layout') as typeof import('../_layout');
    // Tab labels mirror `_layout.web.tsx`; stack titles mirror the
    // Stack.Screen titles, with byok/connect naming their in-body headings.
    expect(layout.documentTitleForPathname('/')).toBe('Overview · OpenRouter Mobile');
    expect(layout.documentTitleForPathname('/usage')).toBe('Usage · OpenRouter Mobile');
    expect(layout.documentTitleForPathname('/models')).toBe('Models · OpenRouter Mobile');
    expect(layout.documentTitleForPathname('/keys')).toBe('Keys · OpenRouter Mobile');
    expect(layout.documentTitleForPathname('/settings')).toBe('Settings · OpenRouter Mobile');
    expect(layout.documentTitleForPathname('/activity')).toBe('Activity · OpenRouter Mobile');
    expect(layout.documentTitleForPathname('/members')).toBe('Members · OpenRouter Mobile');
    expect(layout.documentTitleForPathname('/workspaces')).toBe('Workspaces · OpenRouter Mobile');
    expect(layout.documentTitleForPathname('/guardrails')).toBe('Guardrails · OpenRouter Mobile');
    expect(layout.documentTitleForPathname('/byok')).toBe('BYOK credentials · OpenRouter Mobile');
    expect(layout.documentTitleForPathname('/connect')).toBe('Connect · OpenRouter Mobile');
    expect(layout.documentTitleForPathname('/model/openai/gpt-5')).toBe(
      'Model · OpenRouter Mobile'
    );
    expect(layout.documentTitleForPathname('/key/abc123')).toBe('API key · OpenRouter Mobile');
    expect(layout.documentTitleForPathname('/generation/gen-1')).toBe(
      'Request · OpenRouter Mobile'
    );
    expect(layout.documentTitleForPathname('/no-such-route')).toBe('OpenRouter Mobile');
    expect(layout.documentTitleForPathname(null)).toBe('OpenRouter Mobile');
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

  it('pins production gcTime/staleTime defaults so gc outlives the 10m generation staleTimes', () => {
    const layout = require('../_layout') as typeof import('../_layout');
    const client = layout.createQueryClient();
    const defaults = client.getDefaultOptions().queries;
    expect(defaults?.staleTime).toBe(60_000);
    expect(defaults?.gcTime).toBe(30 * 60_000);
    expect((defaults?.gcTime ?? 0) >= 10 * 60_000).toBe(true);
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

  it('does not cover the first frame when the initial AppState is unknown (null)', async () => {
    // `null` is a real native state before the first AppState event, and an
    // app that simply starts active may never fire one — initializing the
    // cover to `currentState !== 'active'` mounted the opaque cover over
    // the launch frame with nothing queued to clear it. Unknown counts as
    // active here, exactly as `useTabWarm`'s snapshot treats it.
    const appState = AppState as unknown as { currentState: string | null };
    const originalState = appState.currentState;
    appState.currentState = null;
    try {
      await renderRoot();
      expect(
        screen.queryAllByTestId('background-cover', { includeHiddenElements: true })
      ).toHaveLength(0);

      // The cover still engages on a real backgrounding after launch.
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
    } finally {
      appState.currentState = originalState;
    }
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
  it('classifies every route showing account money for native capture protection', () => {
    const layout = require('../_layout') as typeof import('../_layout');
    // Overview (balance/per-key spend), Usage (per-key spend), Keys (total +
    // per-key spend), Key detail (usage/limit remaining), Activity (the
    // 30-day rollup + lookup) and Workspaces (cap amounts): the same figures
    // protected on one route were capturable on the others while the
    // predicate was `/` + `/usage` only. Members is protected for the email
    // roster — third parties' addresses, capturable in recents while every
    // money figure was blanked.
    expect(layout.isScreenCaptureProtectedPath('/')).toBe(true);
    expect(layout.isScreenCaptureProtectedPath('/usage')).toBe(true);
    expect(layout.isScreenCaptureProtectedPath('/activity')).toBe(true);
    expect(layout.isScreenCaptureProtectedPath('/keys')).toBe(true);
    expect(layout.isScreenCaptureProtectedPath('/key/abc123')).toBe(true);
    expect(layout.isScreenCaptureProtectedPath('/members')).toBe(true);
    expect(layout.isScreenCaptureProtectedPath('/workspaces')).toBe(true);
    // Guardrails renders its dollar caps at rest in the primary tone and
    // BYOK's list permanently renders each credential's masked snippet —
    // the same figure/snippet classes protected above, capturable until the
    // predicate named them.
    expect(layout.isScreenCaptureProtectedPath('/guardrails')).toBe(true);
    expect(layout.isScreenCaptureProtectedPath('/byok')).toBe(true);
    // Generation detail renders a single request's charged cost beside its
    // generation id and routing identifiers — protected from navigation,
    // with the stored-content reveal keeping its own gate inside (#29).
    expect(layout.isScreenCaptureProtectedPath('/generation/abc')).toBe(true);
    // The public catalog stays exempt, as do the reveal-only surfaces (they
    // hold through the guard themselves), Settings (audited exemption: masked
    // label + tier + last-verified only, no figure) and near-miss prefixes.
    expect(layout.isScreenCaptureProtectedPath('/settings')).toBe(false);
    expect(layout.isScreenCaptureProtectedPath('/guardrails-export')).toBe(false);
    expect(layout.isScreenCaptureProtectedPath('/models')).toBe(false);
    expect(layout.isScreenCaptureProtectedPath('/model/openai/gpt-5')).toBe(false);
    expect(layout.isScreenCaptureProtectedPath('/keys-export')).toBe(false);
    expect(layout.isScreenCaptureProtectedPath('/key')).toBe(false);
    expect(layout.isScreenCaptureProtectedPath('/connect')).toBe(false);
    expect(layout.isScreenCaptureProtectedPath('/generation')).toBe(false);
    expect(layout.isScreenCaptureProtectedPath('/generation-export')).toBe(false);
    expect(layout.isScreenCaptureProtectedPath(null)).toBe(false);
  });

  it('engages FLAG_SECURE on a protected route and not on an unprotected one', async () => {
    const prevent = ScreenCapture.preventScreenCaptureAsync as jest.Mock;
    const enable = ScreenCapture.enableAppSwitcherProtectionAsync as jest.Mock;
    prevent.mockClear();
    enable.mockClear();
    setRootPathname('/usage');
    await renderRoot();
    expect(prevent).toHaveBeenCalledTimes(1);
    // iOS recents blur rides the same first hold (jest's platform is ios);
    // `prevent…` alone would leave the app-switcher thumbnail exposed.
    expect(enable).toHaveBeenCalledTimes(1);

    prevent.mockClear();
    enable.mockClear();
    setRootPathname('/models');
    await renderRoot();
    expect(prevent).not.toHaveBeenCalled();
    expect(enable).not.toHaveBeenCalled();
    setRootPathname('/');
  });

  it('starts the catalog restore on mount with no outer InteractionManager deferral', async () => {
    // The restore layer's own per-bucket deferral is the only deferral: an
    // outer runAfterInteractions task here stacked a second independent 3s
    // bound in front of it (the read waited ~3s, the parse could land ~6s).
    // The restore must therefore be *called* on mount without any captured
    // interaction task ever firing.
    const queryCacheModule =
      require('../../lib/storage/queryCache') as typeof import('../../lib/storage/queryCache');
    const restoreSpy = jest
      .spyOn(queryCacheModule, 'restorePublicQueryCache')
      .mockResolvedValue(false);
    const tasks: (() => void)[] = [];
    const interactionSpy = jest
      .spyOn(InteractionManager, 'runAfterInteractions')
      .mockImplementation(((task: () => void) => {
        tasks.push(task);
        return { cancel: jest.fn() };
      }) as unknown as typeof InteractionManager.runAfterInteractions);
    try {
      setRootPathname('/models');
      await renderRoot();
      await waitFor(() => expect(restoreSpy).toHaveBeenCalled());
      expect(restoreSpy.mock.calls[0]?.[0]).toBeDefined();
      // No captured task was fired to get here: the call above is the pin.
      expect(tasks).toEqual(expect.any(Array));
    } finally {
      interactionSpy.mockRestore();
      restoreSpy.mockRestore();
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
    const windowListeners = new Map<string, (() => void)[]>();
    const globals = globalThis as unknown as Record<string, unknown>;
    globals.document = fakeDocument;
    globals.window = {
      addEventListener: jest.fn((event: string, callback: () => void) => {
        const list = windowListeners.get(event) ?? [];
        list.push(callback);
        windowListeners.set(event, list);
      }),
      removeEventListener: jest.fn(),
    };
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

      // The window-focus arm of the same sweep: a web tab regaining focus
      // without a visibilitychange (alt-tab back into a visible tab) must
      // sweep too — retrieving and firing the captured callback is what
      // pins the registration, which a bare `jest.fn()` window never did.
      const focusCallbacks = windowListeners.get('focus') ?? [];
      expect(focusCallbacks.length).toBeGreaterThan(0);
      verifySpy.mockClear();
      await act(async () => {
        focusCallbacks.forEach((callback) => callback());
      });
      expect(verifySpy).toHaveBeenCalledWith({ source: 'foreground' });
    } finally {
      platform.OS = originalOS;
      verifySpy.mockRestore();
      // The document/window stubs intentionally stay installed: the
      // setup cleanup unmounts this tree after the test, and the web
      // effect cleanups reach `document`/`window` at unmount time.
    }
  });

  it('announces capture failure in neutral screen wording, never as a balance or figure claim', async () => {
    const prevent = ScreenCapture.preventScreenCaptureAsync as jest.Mock;
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(async () => true);
    prevent.mockClear();
    prevent.mockImplementationOnce(async () => {
      throw new Error('capture unavailable');
    });
    setRootPathname('/usage');
    try {
      await renderRoot();
      await waitFor(() =>
        expect(announceSpy).toHaveBeenCalledWith(
          'Screen-capture protection is unavailable, so this screen can be captured.'
        )
      );
      // Sighted half of the same failure: the sentence is also rendered, so
      // the user looking at the capturable screen actually sees the warning
      // instead of only a screen-reader announcement existing.
      await waitFor(() =>
        expect(
          screen.queryAllByTestId('capture-protection-unavailable', { includeHiddenElements: true })
            .length
        ).toBeGreaterThan(0)
      );
      expect(
        screen.getAllByText(
          'Screen-capture protection is unavailable, so this screen can be captured.'
        ).length
      ).toBeGreaterThan(0);
      // "Balances" misnamed screens/tiers with no balance (per-key spend
      // captions, no-key prompts, Usage); "figures" misnames Members, whose
      // roster is email addresses. The protected set now spans both, so the
      // claim is about the screen itself.
      expect(announceSpy).not.toHaveBeenCalledWith(
        'Screen-capture protection is unavailable, so balances on this screen can be captured.'
      );
      expect(announceSpy).not.toHaveBeenCalledWith(
        'Screen-capture protection is unavailable, so figures on this screen can be captured.'
      );
    } finally {
      announceSpy.mockRestore();
      prevent.mockImplementation(async () => undefined);
      setRootPathname('/');
    }
  });

  it('warns when iOS blocks screenshots but the app-switcher thumbnail is uncovered', async () => {
    const enable = ScreenCapture.enableAppSwitcherProtectionAsync as jest.Mock;
    const prevent = ScreenCapture.preventScreenCaptureAsync as jest.Mock;
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(async () => true);
    prevent.mockClear();
    enable.mockClear();
    enable.mockImplementationOnce(async () => {
      throw new Error('app-switcher protection unavailable');
    });
    // Members is the exact exposure: the recents thumbnail is a roster of
    // third-party email addresses, and the guard resolves with screenshots
    // blocked while that thumbnail stays uncovered.
    setRootPathname('/members');
    try {
      await renderRoot();
      await waitFor(() =>
        expect(announceSpy).toHaveBeenCalledWith(
          'Screen-capture protection is unavailable, so this screen can be captured.'
        )
      );
      await waitFor(() =>
        expect(
          screen.queryAllByTestId('capture-protection-unavailable', { includeHiddenElements: true })
            .length
        ).toBeGreaterThan(0)
      );
      // Stack route: the banner sits below the native header (44pt iOS bar
      // over the zero mocked inset), never over its title/back button.
      const banner = screen.getAllByTestId('capture-protection-unavailable')[0];
      expect(banner?.props.style.top).toBe(44 + themes.light.spacing.sm);
    } finally {
      announceSpy.mockRestore();
      enable.mockImplementation(async () => undefined);
      prevent.mockImplementation(async () => undefined);
      setRootPathname('/');
    }
  });

  it('retries a failed engage once per protected entry and clears only on success', async () => {
    const prevent = ScreenCapture.preventScreenCaptureAsync as jest.Mock;
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(async () => true);
    prevent.mockClear();
    prevent
      .mockImplementationOnce(async () => {
        throw new Error('capture unavailable');
      })
      .mockImplementation(async () => undefined);
    const RootLayout = require('../_layout') as typeof import('../_layout');
    function Harness() {
      return <RootLayout.default />;
    }
    setRootPathname('/');
    const view = await render(<Harness />);
    try {
      await waitFor(() =>
        expect(
          screen.queryAllByTestId('capture-protection-unavailable', { includeHiddenElements: true })
            .length
        ).toBeGreaterThan(0)
      );
      // Tab route: no stack header, so the banner sits below the inset
      // (zero mocked) plus the small gap alone.
      const banner = screen.getAllByTestId('capture-protection-unavailable')[0];
      expect(banner?.props.style.top).toBe(themes.light.spacing.sm);
      expect(prevent.mock.calls.length).toBe(1);

      // A protected→protected move is a new entry: the failed engage
      // retries there (the bounded backoff is cancelled by the switch)
      // instead of stranding the warning for the whole session.
      setRootPathname('/usage');
      await view.rerender(<Harness />);
      await waitFor(() =>
        expect(
          screen.queryAllByTestId('capture-protection-unavailable', { includeHiddenElements: true })
        ).toHaveLength(0)
      );
      expect(prevent.mock.calls.length).toBe(2);
    } finally {
      announceSpy.mockRestore();
      prevent.mockImplementation(async () => undefined);
      setRootPathname('/');
    }
  });

  it('retries a failed engage once after a bounded backoff while still protected', async () => {
    const prevent = ScreenCapture.preventScreenCaptureAsync as jest.Mock;
    // Spied (and restored) like the neighbouring capture tests: roots
    // accumulate in this suite, and an unspied announcement lands on the
    // preset mock's shared history, leaking into the next spy's counts.
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(async () => true);
    prevent.mockClear();
    prevent
      .mockImplementationOnce(async () => {
        throw new Error('capture unavailable');
      })
      .mockImplementation(async () => undefined);
    setRootPathname('/usage');
    try {
      await renderRoot();
      await waitFor(() =>
        expect(
          screen.queryAllByTestId('capture-protection-unavailable', { includeHiddenElements: true })
            .length
        ).toBeGreaterThan(0)
      );
      // No navigation: the one 1500ms backoff retry lands the engage and
      // clears the warning on success.
      await waitFor(
        () =>
          expect(
            screen.queryAllByTestId('capture-protection-unavailable', {
              includeHiddenElements: true,
            })
          ).toHaveLength(0),
        { timeout: 4000 }
      );
      expect(prevent.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      announceSpy.mockRestore();
      prevent.mockImplementation(async () => undefined);
      setRootPathname('/');
    }
  });

  it('seeds the web background cover when the tab loads already hidden', async () => {
    const platform = Platform as unknown as { OS: string };
    const originalOS = platform.OS;
    const globals = globalThis as unknown as Record<string, unknown>;
    globals.document = {
      hidden: true,
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
    };
    globals.window = { addEventListener: jest.fn(), removeEventListener: jest.fn() };
    platform.OS = 'web';
    setRootPathname('/usage');
    try {
      await renderRoot();
      // A background tab (ctrl-click / session restore) starts covered:
      // no future visibilitychange fires while it stays hidden.
      await waitFor(() =>
        expect(
          screen.queryAllByTestId('background-cover', { includeHiddenElements: true }).length
        ).toBeGreaterThan(0)
      );
    } finally {
      platform.OS = originalOS;
      setRootPathname('/');
    }
  });

  it('never engages or announces capture protection on web', async () => {
    const prevent = ScreenCapture.preventScreenCaptureAsync as jest.Mock;
    const platform = Platform as unknown as { OS: string };
    const originalOS = platform.OS;
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(async () => true);
    const globals = globalThis as unknown as Record<string, unknown>;
    globals.document = {
      hidden: false,
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
    };
    globals.window = { addEventListener: jest.fn(), removeEventListener: jest.fn() };
    prevent.mockClear();
    platform.OS = 'web';
    setRootPathname('/usage');
    try {
      await renderRoot();
      await act(async () => {
        await Promise.resolve();
      });
      // Web acquire is a noop resolve: there is no native flag to fail, so
      // the failure announcement must not fire there either.
      expect(prevent).not.toHaveBeenCalled();
      expect(announceSpy).not.toHaveBeenCalledWith(
        'Screen-capture protection is unavailable, so this screen can be captured.'
      );
    } finally {
      platform.OS = originalOS;
      announceSpy.mockRestore();
      setRootPathname('/');
    }
  });
});

describe('shared ref-counted screen-capture guard (#15)', () => {
  const layout = require('../_layout') as typeof import('../_layout');
  const { useScreenCaptureProtection } = layout;
  const prevent = ScreenCapture.preventScreenCaptureAsync as jest.Mock;
  const allow = ScreenCapture.allowScreenCaptureAsync as jest.Mock;
  const enable = ScreenCapture.enableAppSwitcherProtectionAsync as jest.Mock;
  const disable = ScreenCapture.disableAppSwitcherProtectionAsync as jest.Mock;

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
    enable.mockImplementation(async () => undefined);
    disable.mockImplementation(async () => undefined);
    prevent.mockClear();
    allow.mockClear();
    enable.mockClear();
    disable.mockClear();
    setRootPathname('/models');
  });

  afterEach(async () => {
    // Drain any queued platform op from the test just run so its calls
    // cannot land inside the next test's cleared mock counts, and restore
    // the factory implementations the gate tests replaced.
    await flushTicks();
    prevent.mockImplementation(async () => undefined);
    allow.mockImplementation(async () => undefined);
    enable.mockImplementation(async () => undefined);
    disable.mockImplementation(async () => undefined);
    setRootPathname('/');
  });

  it('re-exports the lib guard from the root layout (one counter, one module)', () => {
    // connect/generation import the guard from `_layout`; Sheet and the
    // remaining secret surfaces import `lib/screenCapture`. Both spellings
    // must be the same functions over the same module state, or the counts
    // split into two guards that clear each other's flags.
    expect(layout.acquireScreenCaptureProtection).toBe(
      screenCaptureGuard.acquireScreenCaptureProtection
    );
    expect(layout.useScreenCaptureProtection).toBe(screenCaptureGuard.useScreenCaptureProtection);
  });

  it('allows capture only when the last stacked hold is released', async () => {
    const releaseA = await layout.acquireScreenCaptureProtection();
    const releaseB = await layout.acquireScreenCaptureProtection();
    // Two stacked secret surfaces, one platform engage — including the iOS
    // app-switcher blur, engaged with the first hold.
    expect(prevent).toHaveBeenCalledTimes(1);
    expect(enable).toHaveBeenCalledTimes(1);

    // The top screen unmounting must not clear the flag (or the recents
    // blur) under the revealed secret still on screen underneath it.
    releaseA();
    await flushTicks();
    expect(allow).not.toHaveBeenCalled();
    expect(disable).not.toHaveBeenCalled();

    releaseB();
    releaseB();
    await waitFor(() => expect(allow).toHaveBeenCalledTimes(1));
    expect(prevent).toHaveBeenCalledTimes(1);
    expect(disable).toHaveBeenCalledTimes(1);
    // Blur comes off before capture is re-allowed, never the reverse gap.
    expect(disable.mock.invocationCallOrder[0] as number).toBeLessThan(
      allow.mock.invocationCallOrder[0] as number
    );
  });

  it('keeps the hold when only the app-switcher blur fails to engage', async () => {
    enable.mockImplementationOnce(async () => {
      throw new Error('app-switcher protection unavailable');
    });
    // Screenshots/recordings stay blocked by the engaged `prevent…`; the
    // failed blur must not drop the hold or reject into the reveal path.
    const release = await layout.acquireScreenCaptureProtection();
    expect(prevent).toHaveBeenCalledTimes(1);
    expect(enable).toHaveBeenCalledTimes(1);

    release();
    await waitFor(() => expect(allow).toHaveBeenCalledTimes(1));
    // Nothing was ever blurred, so there is nothing to un-blur.
    expect(disable).not.toHaveBeenCalled();
  });

  it('hands joiners their release only after the app-switcher flight lands', async () => {
    const gate = deferred();
    enable.mockImplementationOnce(() => gate.promise);
    let aResolved = false;
    const holdA = layout.acquireScreenCaptureProtection().then((release) => {
      aResolved = true;
      return release;
    });
    await flushTicks();
    expect(prevent).toHaveBeenCalledTimes(1);
    expect(enable).toHaveBeenCalledTimes(1);
    // Awaiting acquire before revealing must cover the recents blur too,
    // not just the screenshot flag that landed first.
    expect(aResolved).toBe(false);

    gate.resolve();
    const releaseA = await holdA;
    releaseA();
    await waitFor(() => expect(allow).toHaveBeenCalledTimes(1));
    expect(disable).toHaveBeenCalledTimes(1);
  });

  it('never engages app-switcher protection off iOS', async () => {
    const platform = Platform as unknown as { OS: string };
    const originalOS = platform.OS;
    platform.OS = 'android';
    try {
      const release = await layout.acquireScreenCaptureProtection();
      expect(prevent).toHaveBeenCalledTimes(1);
      // Android recents are already blanked by FLAG_SECURE, and the native
      // blur API does not exist there — calling it would only throw.
      expect(enable).not.toHaveBeenCalled();
      release();
      await waitFor(() => expect(allow).toHaveBeenCalledTimes(1));
      expect(disable).not.toHaveBeenCalled();
    } finally {
      platform.OS = originalOS;
    }
  });

  it('keeps money-route protection when a stacked secret surface unmounts', async () => {
    // Integration shape production actually stacks: the root layout's hold
    // on a money route underneath a reveal surface's own hold. Neither
    // release may clear the platform flags under the other. One harness
    // tree toggled by rerender (never a manual `unmount()` mid-suite, which
    // poisons later RNTL renders in this file); the setup cleanup unmounts
    // it after the test, as every other render here relies on.
    const RootLayout = require('../_layout') as typeof import('../_layout');
    function StackedHarness({ probeOn }: { probeOn: boolean }) {
      return (
        <>
          <RootLayout.default />
          {probeOn ? <CaptureProbe /> : null}
        </>
      );
    }
    setRootPathname('/usage');
    const view = await render(<StackedHarness probeOn={false} />);
    await waitFor(() => expect(prevent).toHaveBeenCalledTimes(1));
    expect(enable).toHaveBeenCalledTimes(1);

    await view.rerender(<StackedHarness probeOn />);
    await flushTicks();
    // The stacked hold joins the engaged flight — no second platform call.
    expect(prevent).toHaveBeenCalledTimes(1);
    expect(enable).toHaveBeenCalledTimes(1);

    // The reveal surface leaves: its release must not clear the flags
    // under the money route still holding its own.
    await view.rerender(<StackedHarness probeOn={false} />);
    await flushTicks();
    expect(allow).not.toHaveBeenCalled();
    expect(disable).not.toHaveBeenCalled();

    // Leaving the money route for an unprotected one releases the last
    // hold, and only then do the platform flags come off.
    setRootPathname('/models');
    await view.rerender(<StackedHarness probeOn={false} />);
    await waitFor(() => expect(allow).toHaveBeenCalledTimes(1));
    expect(disable).toHaveBeenCalledTimes(1);
  });

  it('keeps one hold across protected→protected switches — no release/re-acquire window', async () => {
    // The capture effect keys on protected-ness, not the raw pathname:
    // `/` → `/usage` → `/keys` must not release (platform allow enqueued) and
    // re-acquire (prevent enqueued behind it) with the money screen visible
    // and unprotected in between.
    const RootLayout = require('../_layout') as typeof import('../_layout');
    function Harness() {
      return <RootLayout.default />;
    }
    setRootPathname('/');
    const view = await render(<Harness />);
    await waitFor(() => expect(prevent).toHaveBeenCalledTimes(1));
    expect(enable).toHaveBeenCalledTimes(1);

    setRootPathname('/usage');
    await view.rerender(<Harness />);
    await flushTicks();
    expect(prevent).toHaveBeenCalledTimes(1);
    expect(enable).toHaveBeenCalledTimes(1);
    expect(allow).not.toHaveBeenCalled();
    expect(disable).not.toHaveBeenCalled();

    setRootPathname('/keys');
    await view.rerender(<Harness />);
    await flushTicks();
    expect(prevent).toHaveBeenCalledTimes(1);
    expect(enable).toHaveBeenCalledTimes(1);
    expect(allow).not.toHaveBeenCalled();

    // Only leaving the protected set releases the hold.
    setRootPathname('/models');
    await view.rerender(<Harness />);
    await waitFor(() => expect(allow).toHaveBeenCalledTimes(1));
    expect(disable).toHaveBeenCalledTimes(1);
    setRootPathname('/');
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
  let previousInvalidOrigin: ReturnType<typeof useCredentialStore.getState>['invalidOrigin'];

  function rejectedAnnouncements(): number {
    return announceSpy.mock.calls.filter((call) => call[0] === REJECTED_MESSAGE).length;
  }

  // Drives status and origin together: the announcer fires only for a
  // `'verify'`-origin entry into invalid, so a status-only drive (origin
  // left at whatever a prior hydrate stamped) would pin nothing.
  async function setStatus(
    status: typeof previousStatus,
    invalidOrigin: typeof previousInvalidOrigin = null
  ): Promise<void> {
    await act(async () => {
      useCredentialStore.setState({ status, invalidOrigin });
    });
  }

  beforeEach(() => {
    previousStatus = useCredentialStore.getState().status;
    previousInvalidOrigin = useCredentialStore.getState().invalidOrigin;
    announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(async () => true);
    focusSpy = jest.spyOn(AccessibilityInfo, 'setAccessibilityFocus').mockImplementation(() => {});
    setRootPathname('/models');
  });

  afterEach(async () => {
    announceSpy.mockRestore();
    focusSpy.mockRestore();
    await setStatus(previousStatus, previousInvalidOrigin);
    setRootPathname('/');
  });

  it('announces verify-origin entries into invalid once on iOS — cold launch included, never connect-origin', async () => {
    const originalOS = platform.OS;
    platform.OS = 'ios';
    try {
      // Mounted already invalid: the seeded-null previous status only
      // records, so mounting straight into the rejected state is silent.
      await setStatus('invalid', 'verify');
      await renderRoot();
      await act(async () => {
        await Promise.resolve();
      });
      announceSpy.mockClear();
      focusSpy.mockClear();
      await act(async () => {
        await Promise.resolve();
      });
      expect(rejectedAnnouncements()).toBe(0);
      expect(focusSpy).not.toHaveBeenCalled();

      // Cold-launch first probe: checking → invalid with origin 'verify'
      // is a rejection of the stored key the user returned to — announced
      // (focused) exactly once, even though `connected` never rendered.
      await setStatus('checking');
      announceSpy.mockClear();
      focusSpy.mockClear();
      await setStatus('invalid', 'verify');
      await waitFor(() => expect(focusSpy).toHaveBeenCalled());
      expect(rejectedAnnouncements()).toBe(0);
      expect(
        screen.queryAllByTestId('credential-invalid-heading', { includeHiddenElements: true })
          .length
      ).toBeGreaterThan(0);
      // The root focus-landing node is not a heading: the screens'
      // NoKeyState headline is the one header-role stop, and a second
      // invisible header made VoiceOver's rotor land twice on the claim.
      for (const node of screen.queryAllByTestId('credential-invalid-heading', {
        includeHiddenElements: true,
      })) {
        expect(node.props.accessibilityRole).toBeUndefined();
      }

      // Connect-origin: the Connect screen surfaces that throw itself, so
      // the root announcer stays silent (no focus move, no announcement).
      await setStatus('connected');
      announceSpy.mockClear();
      focusSpy.mockClear();
      await setStatus('invalid', 'connect');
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
      await setStatus('invalid', 'verify');
      await waitFor(() => expect(focusSpy).toHaveBeenCalled());
      expect(rejectedAnnouncements()).toBe(0);

      // Staying invalid does not re-announce; a fresh connected → invalid
      // transition does (once per transition).
      const focusesAfterFirst = focusSpy.mock.calls.length;
      await setStatus('invalid', 'verify');
      await act(async () => {
        await Promise.resolve();
      });
      expect(focusSpy.mock.calls.length).toBe(focusesAfterFirst);
      await setStatus('connected');
      await setStatus('invalid', 'verify');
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
      // Connect-origin rejections are announced by the Connect screen that
      // surfaces the throw — never here.
      await setStatus('connected');
      announceSpy.mockClear();
      focusSpy.mockClear();
      await setStatus('invalid', 'connect');
      await act(async () => {
        await Promise.resolve();
      });
      expect(rejectedAnnouncements()).toBe(0);
      expect(focusSpy).not.toHaveBeenCalled();

      await setStatus('connected');
      announceSpy.mockClear();
      focusSpy.mockClear();
      await setStatus('invalid', 'verify');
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

describe('root ErrorBoundary', () => {
  const layout = require('../_layout') as typeof import('../_layout');

  it('is exported from the root layout so Expo Router wraps the routes in Try', () => {
    // `fromImport` in expo-router only installs its boundary when the layout
    // module exports one; without this export a render throw blanked the
    // whole app with no recovery surface at all.
    expect(typeof layout.ErrorBoundary).toBe('function');
  });

  it('renders provider-free recovery copy, hides the splash, retries, and can go home', async () => {
    const { ErrorBoundary } = layout;
    const retry = jest.fn(async () => undefined);
    const hide = SplashScreen.hideAsync as jest.Mock;
    hide.mockClear();
    const replace = (require('expo-router') as { router: { replace: jest.Mock } }).router.replace;
    replace.mockClear();
    // Both recovery paths await the public-catalog clear before retrying
    // (pinned by ordering below); stub it resolved here so the real
    // disk deletion (and its process-lifetime persist suppression) does
    // not leak into the rest of this suite.
    const queryCacheModule =
      require('../../lib/storage/queryCache') as typeof import('../../lib/storage/queryCache');
    const clearSpy = jest
      .spyOn(queryCacheModule, 'clearPublicQueryCache')
      .mockResolvedValue(undefined);

    // Rendered bare — no ThemeProvider, QueryClientProvider or SafeArea —
    // exactly the state of the tree when the boundary replaces it. Any
    // provider hook here would throw inside the fallback itself.
    await render(<ErrorBoundary error={new Error('catalog exploded for key abc')} retry={retry} />);

    expect(screen.getByTestId('root-error-boundary')).toBeTruthy();
    // Scrollable (flexGrow-centred content): at 2x type in landscape the
    // column is taller than the viewport and a centred fixed column would
    // clip the recovery buttons off both ends.
    expect(screen.getByTestId('root-error-scroll')).toBeTruthy();
    expect(screen.getByText('Something went wrong')).toBeTruthy();
    // Honest recovery copy: the keychain key survives, but the persisted
    // public catalog is cleared and the throwing screen's state is not —
    // no blanket "everything else is untouched" promise.
    expect(screen.getByText(/saved public catalog is cleared/)).toBeTruthy();
    expect(screen.queryByText(/untouched/)).toBeNull();
    // The thrown message (which can carry identifiers from the bad datum)
    // is never put on screen.
    expect(screen.queryByText(/catalog exploded/)).toBeNull();
    // A first-render throw never reaches the navigator's splash-hide
    // effect, so the fallback hides the launch screen itself.
    await waitFor(() => expect(hide).toHaveBeenCalled());

    await act(async () => {
      fireEvent.press(screen.getByTestId('root-error-retry'));
    });
    expect(retry).toHaveBeenCalledTimes(1);

    // One-shot latch: a fast double-tap must not queue a second retry
    // before the re-render lands (mirrors `+not-found`'s sole-CTA guard).
    await act(async () => {
      fireEvent.press(screen.getByTestId('root-error-retry'));
    });
    expect(retry).toHaveBeenCalledTimes(1);

    // The failsafe re-arms after 1500ms, so a retry that rethrows without
    // remounting this fallback does not leave a dead button.
    await act(async () => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 1600);
      });
    });

    // "Back to Overview" leaves the throwing route first (navigation lives
    // outside the boundary), then retries into the fresh tree.
    await act(async () => {
      fireEvent.press(screen.getByTestId('root-error-home'));
    });
    expect(replace).toHaveBeenCalledWith('/');
    expect(retry).toHaveBeenCalledTimes(2);

    // The same latch covers the home action: an immediate second tap does
    // not replace + retry again.
    await act(async () => {
      fireEvent.press(screen.getByTestId('root-error-home'));
    });
    expect(replace).toHaveBeenCalledTimes(1);
    expect(retry).toHaveBeenCalledTimes(2);
    // Both escapes cleared the persisted catalog exactly once each (the
    // awaited-before-retry ordering itself is pinned separately below).
    expect(clearSpy).toHaveBeenCalledTimes(2);
    clearSpy.mockRestore();
  });

  it('gives both recovery buttons Button press/hover/focus feedback at radius.md', async () => {
    const { ErrorBoundary } = layout;
    await render(
      <ErrorBoundary error={new Error('catalog exploded')} retry={jest.fn(async () => undefined)} />
    );
    const light = themes.light;
    // Flatten the composite Pressable's style callback for the host at a
    // given state (the Button.test.tsx pattern): RNTL's tree is host-only
    // and the host style arrives pre-resolved at idle, so walk the fiber
    // chain to the nearest Pressable carrying the function style.
    // `hovered`/`focused` are web-runtime supplies — invoking the callback
    // with them is the contract under test on native.
    const flatStyle = (
      testID: string,
      state: { pressed: boolean; hovered?: boolean; focused?: boolean }
    ): Record<string, unknown> => {
      type Fiber = {
        type?: unknown;
        memoizedProps?: Record<string, unknown>;
        return?: Fiber | null;
      };
      let fiber = (screen.getByTestId(testID) as unknown as { unstable_fiber?: Fiber })
        .unstable_fiber;
      while (fiber) {
        if (
          typeof fiber.type === 'function' &&
          (fiber.type as { name?: string }).name === 'Pressable' &&
          typeof fiber.memoizedProps?.style === 'function'
        ) {
          const styleFn = fiber.memoizedProps.style as (s: typeof state) => unknown;
          return (StyleSheet.flatten(styleFn(state) as never) ?? {}) as Record<string, unknown>;
        }
        fiber = fiber.return ?? undefined;
      }
      throw new Error('no Pressable style callback found above host');
    };

    // Primary: resting accent fill at Button's radius.md; press and hover
    // wash to accentPressed; web focus gets the 2dp accent outline.
    expect(flatStyle('root-error-retry', { pressed: false })).toMatchObject({
      backgroundColor: light.colors.accent,
      borderRadius: light.radius.md,
    });
    expect(flatStyle('root-error-retry', { pressed: true }).backgroundColor).toBe(
      light.colors.accentPressed
    );
    expect(flatStyle('root-error-retry', { pressed: false, hovered: true }).backgroundColor).toBe(
      light.colors.accentPressed
    );
    expect(flatStyle('root-error-retry', { pressed: false, focused: true })).toMatchObject({
      outlineColor: light.colors.accent,
      outlineWidth: 2,
      outlineStyle: 'solid',
    });

    // Secondary: radius.md rest; press/hover wash to surfacePressed; same
    // focus outline.
    expect(flatStyle('root-error-home', { pressed: false }).borderRadius).toBe(light.radius.md);
    expect(flatStyle('root-error-home', { pressed: true }).backgroundColor).toBe(
      light.colors.surfacePressed
    );
    expect(flatStyle('root-error-home', { pressed: false, hovered: true }).backgroundColor).toBe(
      light.colors.surfacePressed
    );
    expect(flatStyle('root-error-home', { pressed: false, focused: true })).toMatchObject({
      outlineColor: light.colors.accent,
      outlineWidth: 2,
      outlineStyle: 'solid',
    });
  });

  it('caps the fallback measure at the house 640pt instead of stretching edge-to-edge', async () => {
    const { ErrorBoundary } = layout;
    await render(
      <ErrorBoundary error={new Error('catalog exploded')} retry={jest.fn(async () => undefined)} />
    );
    // Screen's central arrangement: full width, 640 cap, centred — the
    // xl gutter still applies inside it. Without the cap a tablet/desktop
    // crash screen sets ~950px lines from a 20pt gutter.
    expect(screen.getByTestId('root-error-scroll').props.contentContainerStyle).toMatchObject({
      width: '100%',
      maxWidth: 640,
      alignSelf: 'center',
      flexGrow: 1,
      justifyContent: 'center',
    });
    expect(screen.getByTestId('root-error-heading')).toBeTruthy();
  });

  it('awaits the public-cache clear before retrying, never racing the rehydration', async () => {
    const { ErrorBoundary } = layout;
    const queryCacheModule =
      require('../../lib/storage/queryCache') as typeof import('../../lib/storage/queryCache');
    const order: string[] = [];
    let resolveClear: (() => void) | undefined;
    const pending = new Promise<void>((resolve) => {
      resolveClear = () => {
        order.push('clear:done');
        resolve();
      };
    });
    const clearSpy = jest
      .spyOn(queryCacheModule, 'clearPublicQueryCache')
      .mockImplementation(() => {
        order.push('clear:start');
        return pending;
      });
    const retry = jest.fn(async () => {
      order.push('retry');
    });
    try {
      await render(<ErrorBoundary error={new Error('persisted datum')} retry={retry} />);
      await act(async () => {
        fireEvent.press(screen.getByTestId('root-error-retry'));
      });
      // Clear in flight: the retry must not have fired yet — a synchronous
      // retry can rehydrate the poisoned datum before the delete lands.
      expect(order).toEqual(['clear:start']);
      expect(retry).not.toHaveBeenCalled();
      await act(async () => {
        resolveClear?.();
        await pending;
      });
      await waitFor(() => expect(retry).toHaveBeenCalledTimes(1));
      expect(order).toEqual(['clear:start', 'clear:done', 'retry']);
    } finally {
      clearSpy.mockRestore();
    }
  });

  it('awaits the public-cache clear on the home path too, replacing only as the retry lands', async () => {
    const { ErrorBoundary } = layout;
    const queryCacheModule =
      require('../../lib/storage/queryCache') as typeof import('../../lib/storage/queryCache');
    const replace = (require('expo-router') as { router: { replace: jest.Mock } }).router.replace;
    const order: string[] = [];
    let resolveClear: (() => void) | undefined;
    const pending = new Promise<void>((resolve) => {
      resolveClear = () => {
        order.push('clear:done');
        resolve();
      };
    });
    const clearSpy = jest
      .spyOn(queryCacheModule, 'clearPublicQueryCache')
      .mockImplementation(() => {
        order.push('clear:start');
        return pending;
      });
    replace.mockClear();
    replace.mockImplementation(() => {
      order.push('replace');
    });
    const retry = jest.fn(async () => {
      order.push('retry');
    });
    try {
      await render(<ErrorBoundary error={new Error('persisted datum')} retry={retry} />);
      await act(async () => {
        fireEvent.press(screen.getByTestId('root-error-home'));
      });
      // Neither the route replacement nor the retry fires under the
      // still-mounted fallback while the delete is in flight: Overview
      // reads the same catalog, so replacing early buys nothing.
      expect(order).toEqual(['clear:start']);
      expect(replace).not.toHaveBeenCalled();
      expect(retry).not.toHaveBeenCalled();
      await act(async () => {
        resolveClear?.();
        await pending;
      });
      await waitFor(() => expect(retry).toHaveBeenCalledTimes(1));
      expect(order).toEqual(['clear:start', 'clear:done', 'replace', 'retry']);
      expect(replace).toHaveBeenCalledWith('/');
    } finally {
      clearSpy.mockRestore();
      replace.mockImplementation(() => undefined);
      replace.mockClear();
    }
  });

  it('announces the failure on Android instead of focusing, once per mount', async () => {
    const { ErrorBoundary } = layout;
    const platform = Platform as unknown as { OS: string };
    const originalOS = platform.OS;
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(async () => true);
    const focusSpy = jest
      .spyOn(AccessibilityInfo, 'setAccessibilityFocus')
      .mockImplementation(() => {});
    platform.OS = 'android';
    // The RN accessibility mock is process-shared across this suite's
    // earlier iOS renders; clear its history so only this mount counts.
    announceSpy.mockClear();
    focusSpy.mockClear();
    try {
      const retry = jest.fn(async () => undefined);
      const utils = await render(<ErrorBoundary error={new Error('boom')} retry={retry} />);
      await waitFor(() =>
        expect(announceSpy).toHaveBeenCalledWith(
          'Something went wrong. This screen couldn’t be shown.'
        )
      );
      expect(focusSpy).not.toHaveBeenCalled();
      // Mount-once: the same boundary instance re-rendered (e.g. a retry
      // rethrow landing back here) does not re-announce.
      const callsAfterMount = announceSpy.mock.calls.length;
      await utils.rerender(<ErrorBoundary error={new Error('again')} retry={retry} />);
      expect(announceSpy.mock.calls.length).toBe(callsAfterMount);
    } finally {
      platform.OS = originalOS;
      announceSpy.mockRestore();
      focusSpy.mockRestore();
    }
  });

  it('moves focus to the heading on iOS instead of announcing', async () => {
    const { ErrorBoundary } = layout;
    const platform = Platform as unknown as { OS: string };
    const originalOS = platform.OS;
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(async () => true);
    const focusSpy = jest
      .spyOn(AccessibilityInfo, 'setAccessibilityFocus')
      .mockImplementation(() => {});
    platform.OS = 'ios';
    announceSpy.mockClear();
    focusSpy.mockClear();
    try {
      await render(
        <ErrorBoundary error={new Error('boom')} retry={jest.fn(async () => undefined)} />
      );
      await waitFor(() => expect(focusSpy).toHaveBeenCalled());
      // Never both on one platform (double-speak) — the invalid-credential
      // transition's platform split, applied to the crash swap.
      expect(announceSpy).not.toHaveBeenCalledWith(
        'Something went wrong. This screen couldn’t be shown.'
      );
    } finally {
      platform.OS = originalOS;
      announceSpy.mockRestore();
      focusSpy.mockRestore();
    }
  });
});

describe('web bfcache restore cover', () => {
  const layout = require('../_layout') as typeof import('../_layout');
  const globals = globalThis as unknown as Record<string, unknown>;

  interface FakeCoverElement {
    style: Record<string, string>;
    setAttribute: jest.Mock;
    appendChild: jest.Mock;
  }

  interface BfcacheFakes {
    created: FakeCoverElement[];
    appended: FakeCoverElement[];
    reload: jest.Mock;
  }

  function installBfcacheFakes(computedBackground: string, prefersDark: boolean): BfcacheFakes {
    const created: FakeCoverElement[] = [];
    const appended: FakeCoverElement[] = [];
    const reload = jest.fn();
    const makeElement = (): FakeCoverElement => {
      const el: FakeCoverElement = {
        style: {},
        setAttribute: jest.fn(),
        appendChild: jest.fn((child: FakeCoverElement) => {
          appended.push(child);
        }),
      };
      return el;
    };
    const body = makeElement();
    globals.window = {
      getComputedStyle: () => ({ backgroundColor: computedBackground }),
      matchMedia: () => ({ matches: prefersDark }),
      location: { reload },
      addEventListener: jest.fn(),
    };
    globals.document = {
      documentElement: makeElement(),
      body,
      createElement: () => {
        const el = makeElement();
        created.push(el);
        return el;
      },
    };
    return { created, appended, reload };
  }

  let prevWindow: unknown;
  let prevDocument: unknown;

  beforeEach(() => {
    prevWindow = globals.window;
    prevDocument = globals.document;
  });

  afterEach(() => {
    if (prevWindow === undefined) delete globals.window;
    else globals.window = prevWindow;
    if (prevDocument === undefined) delete globals.document;
    else globals.document = prevDocument;
  });

  it('paints the opaque cover synchronously before the sweep, and reloads only after it settles', async () => {
    const { created, appended, reload } = installBfcacheFakes('rgb(3, 8, 10)', true);
    const clipboardModule =
      require('../../lib/storage/clipboardSecret') as typeof import('../../lib/storage/clipboardSecret');
    let resolveClear: (() => void) | undefined;
    const pending = new Promise<boolean>((resolve) => {
      resolveClear = () => resolve(true);
    });
    const clearSpy = jest
      .spyOn(clipboardModule, 'clearIfExpired')
      .mockImplementation(() => pending);
    try {
      // A non-persisted pageshow is the normal load: no cover, no sweep.
      layout.handlePersistedPageshow({ persisted: false });
      expect(created).toHaveLength(0);
      expect(clearSpy).not.toHaveBeenCalled();

      layout.handlePersistedPageshow({ persisted: true });
      // Synchronous assertions — no await since the handler ran: the cover
      // already exists (computed theme colour, fixed inset, max z-index,
      // pointer-blocking) while the sweep is still pending, so the frozen
      // authenticated tree never sits painted/interactive under it. The
      // reload has NOT fired yet: the sweep must finish first (it may be
      // clearing a retained clipboard candidate only the frozen heap sees).
      expect(clearSpy).toHaveBeenCalledTimes(1);
      expect(created).toHaveLength(1);
      expect(created[0]?.style).toMatchObject({
        position: 'fixed',
        top: '0',
        right: '0',
        bottom: '0',
        left: '0',
        zIndex: '2147483647',
        pointerEvents: 'auto',
        backgroundColor: 'rgb(3, 8, 10)',
      });
      expect(created[0]?.setAttribute).toHaveBeenCalledWith('aria-hidden', 'true');
      expect(appended).toContain(created[0]);
      expect(reload).not.toHaveBeenCalled();

      await act(async () => {
        resolveClear?.();
        await pending;
      });
      await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    } finally {
      clearSpy.mockRestore();
    }
  });

  it('falls back to the theme token ground when the roots compute transparent', () => {
    // Both roots transparent (the app ground lives on the RN root view,
    // not <html>): the cover takes the token for the OS scheme — no
    // hardcoded hex, and dark keeps a dark cover under a dark restore.
    const dark = installBfcacheFakes('rgba(0, 0, 0, 0)', true);
    layout.paintBfcacheCover();
    expect(dark.created).toHaveLength(1);
    expect(dark.created[0]?.style.backgroundColor).toBe(themes.dark.colors.background);

    const light = installBfcacheFakes('rgba(0, 0, 0, 0)', false);
    layout.paintBfcacheCover();
    expect(light.created).toHaveLength(1);
    expect(light.created[0]?.style.backgroundColor).toBe(themes.light.colors.background);
  });
});

describe('root safety arms (foreground reconnect, restore start, boot gate)', () => {
  const layout = require('../_layout') as typeof import('../_layout');
  const errors = require('../../lib/api/errors') as typeof import('../../lib/api/errors');
  const queryCacheModule =
    require('../../lib/storage/queryCache') as typeof import('../../lib/storage/queryCache');

  async function flushMicrotasks(): Promise<void> {
    await act(async () => {
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
    });
  }

  describe('onlineManager reconnect arm', () => {
    let verifySpy: jest.SpyInstance;
    let previousStatus: ReturnType<typeof useCredentialStore.getState>['status'];
    let previousError: ReturnType<typeof useCredentialStore.getState>['error'];

    beforeEach(() => {
      const state = useCredentialStore.getState();
      previousStatus = state.status;
      previousError = state.error;
      verifySpy = jest.spyOn(state, 'verify').mockResolvedValue('verified');
    });

    afterEach(async () => {
      verifySpy.mockRestore();
      await act(async () => {
        useCredentialStore.setState({ status: previousStatus, error: previousError });
      });
      // onlineManager is a process singleton: never leak an offline state
      // into the next suite sharing this worker.
      onlineManager.setOnline(true);
    });

    async function toggleOnline(): Promise<void> {
      await act(async () => {
        onlineManager.setOnline(false);
        onlineManager.setOnline(true);
      });
    }

    it('re-verifies any retryable non-disconnected credential when connectivity returns', async () => {
      setRootPathname('/models');
      await renderRoot();
      // Transport failures settle as checking / connected / invalid with the
      // retryable error retained (credential.ts): an in-app reconnect with
      // no foreground edge must re-probe all three, or fresh account data
      // sits under the stale credential error indefinitely. The probe goes
      // through the foreground path so verify's recency guard applies.
      for (const status of ['checking', 'connected', 'invalid'] as const) {
        await act(async () => {
          useCredentialStore.setState({
            status,
            error: new errors.ApiError({ kind: 'offline', message: 'offline' }),
          });
        });
        verifySpy.mockClear();
        await toggleOnline();
        expect(verifySpy).toHaveBeenCalledTimes(1);
        expect(verifySpy).toHaveBeenCalledWith({ source: 'foreground' });
      }

      // A non-retryable failure is terminal for this arm: reconnecting must
      // not re-probe a credential the server definitively refused to parse
      // (a genuine 401 settles retryable:false, so it never reaches here).
      await act(async () => {
        useCredentialStore.setState({
          status: 'checking',
          error: new errors.ApiError({ kind: 'parse', message: 'bad payload' }),
        });
      });
      verifySpy.mockClear();
      await toggleOnline();
      expect(verifySpy).not.toHaveBeenCalled();

      // Disconnected holds no credential to re-probe.
      await act(async () => {
        useCredentialStore.setState({
          status: 'disconnected',
          error: new errors.ApiError({ kind: 'offline', message: 'offline' }),
        });
      });
      verifySpy.mockClear();
      await toggleOnline();
      expect(verifySpy).not.toHaveBeenCalled();
      setRootPathname('/');
    });
  });

  describe('catalog restore start (no outer deferral)', () => {
    interface CapturedRestore {
      tasks: (() => void)[];
      cancel: jest.Mock;
      restoreSpy: jest.SpyInstance;
      interactionSpy: jest.SpyInstance;
    }

    function captureRestore(): CapturedRestore {
      const tasks: (() => void)[] = [];
      const cancel = jest.fn();
      const interactionSpy = jest
        .spyOn(InteractionManager, 'runAfterInteractions')
        .mockImplementation(((task: () => void) => {
          tasks.push(task);
          return { cancel };
        }) as unknown as typeof InteractionManager.runAfterInteractions);
      const restoreSpy = jest
        .spyOn(queryCacheModule, 'restorePublicQueryCache')
        .mockResolvedValue(false);
      return { tasks, cancel, restoreSpy, interactionSpy };
    }

    // Fires every captured interaction task. The restore must already have
    // started before any of these run — that is the no-outer-deferral pin —
    // and firing them afterwards must not start a second restore.
    async function runCapturedTasks(captured: CapturedRestore): Promise<void> {
      for (const task of captured.tasks) task();
      await flushMicrotasks();
    }

    function releaseCapture(captured: CapturedRestore): void {
      captured.interactionSpy.mockRestore();
      captured.restoreSpy.mockRestore();
    }

    function resetCaptureStore(): void {
      (globalThis as unknown as { __rootLayoutCapture?: CapturedStack }).__rootLayoutCapture = {
        routes: [],
      };
    }

    it('starts the restore on mount, once, with no outer interaction deferral', async () => {
      const captured = captureRestore();
      setRootPathname('/models');
      try {
        await renderRoot();
        await flushMicrotasks();
        // Started by the mount effect itself: no captured interaction task
        // has fired, and the per-bucket deferral inside the restore layer is
        // the only one left (see `deferRestoreHydrate`).
        expect(captured.restoreSpy).toHaveBeenCalledTimes(1);

        await runCapturedTasks(captured);
        expect(captured.restoreSpy).toHaveBeenCalledTimes(1);
        expect(captured.cancel).not.toHaveBeenCalled();
      } finally {
        releaseCapture(captured);
        setRootPathname('/');
      }
    });

    it('leaves no outer 3s bound behind: advancing time starts no second restore', async () => {
      const captured = captureRestore();
      jest.useFakeTimers();
      setRootPathname('/models');
      resetCaptureStore();
      try {
        await render(<layout.default />);
        await flushMicrotasks();
        expect(captured.restoreSpy).toHaveBeenCalledTimes(1);

        await act(async () => {
          jest.advanceTimersByTime(PERSIST_MAX_DEFERRAL_MS * 2);
        });
        await flushMicrotasks();
        // The old shape cancelled its interaction handle at this bound and
        // restored then; there is no outer bound any more, so nothing fires
        // and nothing is cancelled — the restore already ran at mount.
        expect(captured.cancel).not.toHaveBeenCalled();
        expect(captured.restoreSpy).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
        releaseCapture(captured);
        setRootPathname('/');
      }
    });

    it('does not restart or cancel the restore when the layout unmounts', async () => {
      const captured = captureRestore();
      setRootPathname('/models');
      resetCaptureStore();
      // Unmount by rerendering the layout out of the tree (its effects
      // clean up exactly as on a real unmount) rather than calling
      // `view.unmount()` — a manual unmount of a root-layout tree here
      // poisons later RNTL renders in this file.
      function Harness({ mounted }: { mounted: boolean }) {
        return mounted ? <layout.default /> : null;
      }
      try {
        const view = await render(<Harness mounted />);
        await flushMicrotasks();
        expect(captured.restoreSpy).toHaveBeenCalledTimes(1);

        await view.rerender(<Harness mounted={false} />);
        await flushMicrotasks();
        // No deferred task or timer outlived the effect to cancel, and a
        // late-firing captured task cannot start a second restore.
        expect(captured.cancel).not.toHaveBeenCalled();
        await runCapturedTasks(captured);
        expect(captured.restoreSpy).toHaveBeenCalledTimes(1);
      } finally {
        releaseCapture(captured);
        setRootPathname('/');
      }
    });
  });

  describe('root boot gate', () => {
    it('withholds the navigator until the theme read settles or BOOT_DEADLINE_MS passes', async () => {
      // Hang only the theme-preference read; every other storage read
      // answers normally. The reset seam re-arms the lazy promise so the
      // hang is what this mount consumes.
      const getItemSpy = jest
        .spyOn(AsyncStorage, 'getItem')
        .mockImplementation((key: string) =>
          key === 'or.theme.v1' ? new Promise<string | null>(() => {}) : Promise.resolve(null)
        );
      resetStoredThemePreferenceForTests();
      jest.useFakeTimers();
      setRootPathname('/models');
      (globalThis as unknown as { __rootLayoutCapture?: CapturedStack }).__rootLayoutCapture = {
        routes: [],
      };
      try {
        await render(<layout.default />);
        await flushMicrotasks();
        // RootNavigator (and therefore the Stack) is withheld behind the
        // gate while the read hangs — the splash is the first frame.
        expect(capture().routes).toHaveLength(0);

        await act(async () => {
          jest.advanceTimersByTime(BOOT_DEADLINE_MS);
        });
        await flushMicrotasks();
        expect(capture().routes.length).toBeGreaterThan(0);
      } finally {
        jest.useRealTimers();
        getItemSpy.mockRestore();
        // Re-arm a fresh lazy read against the restored storage mock so
        // later mounts in this process settle instead of hanging.
        resetStoredThemePreferenceForTests();
        setRootPathname('/');
      }
    });
  });
});

describe('cross-tab wipe propagation (web)', () => {
  const crossTab = require('../crossTabWipe') as typeof import('../crossTabWipe');
  const platform = Platform as unknown as { OS: string };
  const globals = globalThis as unknown as Record<string, unknown>;

  type BCListener = (event: { data: unknown }) => void;

  class FakeBroadcastChannel {
    static instances: FakeBroadcastChannel[] = [];

    readonly name: string;
    listeners = new Set<BCListener>();
    onmessage: BCListener | null = null;
    closed = false;

    constructor(name: string) {
      this.name = name;
      FakeBroadcastChannel.instances.push(this);
    }

    addEventListener(type: string, callback: BCListener): void {
      if (type === 'message') this.listeners.add(callback);
    }

    removeEventListener(type: string, callback: BCListener): void {
      if (type === 'message') this.listeners.delete(callback);
    }

    postMessage(message: unknown): void {
      for (const instance of FakeBroadcastChannel.instances) {
        if (instance === this || instance.closed || instance.name !== this.name) continue;
        instance.listeners.forEach((callback) => callback({ data: message }));
        instance.onmessage?.({ data: message });
      }
    }

    close(): void {
      this.closed = true;
      this.listeners.clear();
    }
  }

  interface FakeAnnounceNode {
    textContent: string;
    style: { cssText: string };
    setAttribute: jest.Mock;
  }

  interface FakeWindow {
    storage: Map<string, string>;
    windowListeners: Map<string, (() => void)[]>;
    documentListeners: Map<string, (() => void)[]>;
    announceNodes: FakeAnnounceNode[];
  }

  function installWebFakes(): FakeWindow {
    const storage = new Map<string, string>();
    const windowListeners = new Map<string, (() => void)[]>();
    const documentListeners = new Map<string, (() => void)[]>();
    // The web `announce()` singleton live region (`States.webAnnounceRegion`)
    // creates its node through `document.createElement`: the fake document
    // must provide it (and a `body` to append to), or a receipt-path
    // announcement throws inside the handler under test.
    const announceNodes: FakeAnnounceNode[] = [];
    const makeAnnounceNode = (): FakeAnnounceNode => {
      const node: FakeAnnounceNode = {
        textContent: '',
        style: { cssText: '' },
        setAttribute: jest.fn(),
      };
      announceNodes.push(node);
      return node;
    };
    FakeBroadcastChannel.instances = [];
    globals.BroadcastChannel = FakeBroadcastChannel;
    globals.window = {
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => {
          storage.set(key, value);
        },
        removeItem: (key: string) => {
          storage.delete(key);
        },
      },
      addEventListener: (type: string, callback: () => void) => {
        const list = windowListeners.get(type) ?? [];
        list.push(callback);
        windowListeners.set(type, list);
      },
      removeEventListener: jest.fn(),
    };
    globals.document = {
      hidden: false,
      body: {
        contains: () => false,
        appendChild: jest.fn(),
      },
      documentElement: {
        appendChild: jest.fn(),
      },
      createElement: () => makeAnnounceNode(),
      addEventListener: (type: string, callback: () => void) => {
        const list = documentListeners.get(type) ?? [];
        list.push(callback);
        documentListeners.set(type, list);
      },
      removeEventListener: jest.fn(),
    };
    platform.OS = 'web';
    return { storage, windowListeners, documentListeners, announceNodes };
  }

  let previousStatus: ReturnType<typeof useCredentialStore.getState>['status'];
  let previousProfile: ReturnType<typeof useCredentialStore.getState>['profile'];
  let previousEpoch: number;
  let previousError: ReturnType<typeof useCredentialStore.getState>['error'];

  beforeEach(() => {
    const state = useCredentialStore.getState();
    previousStatus = state.status;
    previousProfile = state.profile;
    previousEpoch = state.epoch;
    previousError = state.error;
    // The boot-gate test above spies `AsyncStorage.getItem` and restores it;
    // on this jest mock that restore leaves `getItem` returning `undefined`,
    // which every earlier (iOS-path) test tolerated but the web theme/vault
    // reads in these tests do not. Re-arm the factory implementation against
    // the mock's own store so these mounts read like any other.
    const getItemMock = AsyncStorage.getItem as unknown as jest.Mock;
    if (typeof getItemMock?.mockImplementation === 'function') {
      const store = (AsyncStorage as unknown as { __store?: Map<string, string> }).__store;
      getItemMock.mockImplementation(async (key: string) => store?.get(key) ?? null);
    }
    crossTab.resetCrossTabWipeForTests();
    // Start disconnected with no profile; each test connects *after* mount so
    // the layout's subscription records this session's connected-at baseline.
    useCredentialStore.setState({ status: 'disconnected', profile: null, error: null });
  });

  afterEach(async () => {
    crossTab.resetCrossTabWipeForTests();
    platform.OS = 'ios';
    delete globals.BroadcastChannel;
    await act(async () => {
      useCredentialStore.setState({
        status: previousStatus,
        profile: previousProfile,
        epoch: previousEpoch,
        error: previousError,
      });
    });
    setRootPathname('/');
  });

  async function connectAfterMount(): Promise<void> {
    await act(async () => {
      useCredentialStore.setState({
        status: 'connected',
        profile: { label: 'sk-or-v1-abcd…wxyz', tier: 'regular', userId: null },
        error: null,
      });
    });
  }

  it('disconnects this tab when another tab broadcasts a wipe', async () => {
    installWebFakes();
    const statesModule =
      require('../../components/ui/States') as typeof import('../../components/ui/States');
    const announceSpy = jest.spyOn(statesModule, 'announce');
    try {
      setRootPathname('/models');
      await renderRoot();
      await connectAfterMount();

      // No `disconnect` spy: spying on the zustand action and restoring it
      // leaves the store's `disconnect` returning `undefined` for later tests
      // in this file (the same restore pathology as the AsyncStorage mock
      // above). The outcome assertions below *are* the proof it ran — the
      // receipt handler's only path to `disconnected` + null profile is the
      // real `disconnect()` settling.
      const otherTab = new FakeBroadcastChannel(crossTab.CROSS_TAB_WIPE_CHANNEL);
      await act(async () => {
        // Timestamped after this session connected (future-proofed a few
        // seconds against same-ms equality in the baseline comparison).
        otherTab.postMessage({
          type: 'or.credential-wiped',
          at: Date.now() + 5_000,
          source: 'tab-a',
        });
      });
      await waitFor(() => expect(useCredentialStore.getState().status).toBe('disconnected'));
      expect(useCredentialStore.getState().profile).toBeNull();
      // The layout receipt is the transport that dropped this session, so it
      // speaks the kind-specific settle (the vault listener's kind-neutral
      // claim stays silent — one announcement, claimed once). This is the
      // suite's first receipt, so the claim token is unspent. Asserted on
      // the `announce` call, not the live-region text: the disconnect's own
      // epoch bump legitimately clears the region right after.
      expect(announceSpy.mock.calls.map((call) => call[0])).toContain(
        'Disconnected in another tab. This tab is now disconnected.'
      );
    } finally {
      announceSpy.mockRestore();
    }
  });

  it('defers the layout-receipt settle announcement while hidden and speaks it on return', async () => {
    // The residual race: the vault transport defers while `document.hidden`,
    // but the layout receipt claimed the shared token and announced bare —
    // into a live region nobody could hear, spending the token so the
    // deferring path stayed silent. Driving the real broadcast receipt
    // (not the helper in isolation) pins both halves: silent while hidden,
    // spoken exactly once on the `visibilitychange` to visible.
    const { documentListeners } = installWebFakes();
    (globals.document as unknown as { hidden: boolean }).hidden = true;
    const statesModule =
      require('../../components/ui/States') as typeof import('../../components/ui/States');
    const announceSpy = jest.spyOn(statesModule, 'announce');
    const verifySpy = jest
      .spyOn(useCredentialStore.getState(), 'verify')
      .mockResolvedValue('verified');
    // Jump the shared claim token's clock past any earlier suite claim
    // (the token has no test reset; +60s puts this receipt outside its
    // 3s window regardless of declaration order).
    const nowBase = Date.now() + 60_000;
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(nowBase);
    const settleMessage = 'Disconnected in another tab. This tab is now disconnected.';
    try {
      setRootPathname('/models');
      await renderRoot();
      await connectAfterMount();
      announceSpy.mockClear();

      const otherTab = new FakeBroadcastChannel(crossTab.CROSS_TAB_WIPE_CHANNEL);
      await act(async () => {
        otherTab.postMessage({
          type: 'or.credential-wiped',
          at: nowBase + 5_000,
          kind: 'disconnect',
          source: 'tab-a',
        });
      });
      await waitFor(() => expect(useCredentialStore.getState().status).toBe('disconnected'));
      // Dropped while hidden, but not spoken into the unheard live region.
      expect(announceSpy.mock.calls.map((call) => call[0])).not.toContain(settleMessage);

      // Return to the tab: the deferred announcement lands exactly once.
      (globals.document as unknown as { hidden: boolean }).hidden = false;
      const visibilityCallbacks = documentListeners.get('visibilitychange') ?? [];
      expect(visibilityCallbacks.length).toBeGreaterThan(0);
      await act(async () => {
        visibilityCallbacks.forEach((callback) => callback());
      });
      const settleCalls = () =>
        announceSpy.mock.calls.map((call) => call[0]).filter((m) => m === settleMessage);
      expect(settleCalls()).toHaveLength(1);

      // A further visibility flip does not re-speak the settled message.
      await act(async () => {
        visibilityCallbacks.forEach((callback) => callback());
      });
      expect(settleCalls()).toHaveLength(1);
    } finally {
      announceSpy.mockRestore();
      verifySpy.mockRestore();
      nowSpy.mockRestore();
    }
  });

  it('does not clear the public query cache on a plain disconnect-kind receipt', async () => {
    installWebFakes();
    setRootPathname('/models');
    const queryCacheModule =
      require('../../lib/storage/queryCache') as typeof import('../../lib/storage/queryCache');
    const clearSpy = jest
      .spyOn(queryCacheModule, 'clearPublicQueryCache')
      .mockResolvedValue(undefined);
    try {
      await renderRoot();
      await connectAfterMount();
      clearSpy.mockClear();

      const otherTab = new FakeBroadcastChannel(crossTab.CROSS_TAB_WIPE_CHANNEL);
      await act(async () => {
        otherTab.postMessage({
          type: 'or.credential-wiped',
          at: Date.now() + 5_000,
          kind: 'disconnect',
          source: 'tab-a',
        });
      });
      await waitFor(() => expect(useCredentialStore.getState().status).toBe('disconnected'));
      // A plain Disconnect leaves the public catalog intact in the
      // publishing tab; the receiving tab must match it, not clear wider
      // than the action that reached it.
      expect(clearSpy).not.toHaveBeenCalled();
    } finally {
      clearSpy.mockRestore();
    }
  });

  it('clears the public query cache on a wipe-kind receipt alongside the disconnect', async () => {
    installWebFakes();
    setRootPathname('/models');
    const queryCacheModule =
      require('../../lib/storage/queryCache') as typeof import('../../lib/storage/queryCache');
    const clearSpy = jest
      .spyOn(queryCacheModule, 'clearPublicQueryCache')
      .mockResolvedValue(undefined);
    try {
      await renderRoot();
      await connectAfterMount();
      clearSpy.mockClear();

      const otherTab = new FakeBroadcastChannel(crossTab.CROSS_TAB_WIPE_CHANNEL);
      await act(async () => {
        otherTab.postMessage({
          type: 'or.credential-wiped',
          at: Date.now() + 5_000,
          kind: 'wipe',
          source: 'tab-a',
        });
      });
      await waitFor(() => expect(useCredentialStore.getState().status).toBe('disconnected'));
      // The other tab's Delete-all deleted the shared public-catalog files;
      // this receipt suppresses this process's persist and deletes its
      // bucket files too, or the next public refetch resurrects them.
      expect(clearSpy).toHaveBeenCalledTimes(1);
    } finally {
      clearSpy.mockRestore();
    }
  });

  it('re-checks the sentinel in the foreground sweep instead of re-verifying a wiped key', async () => {
    const { storage, windowListeners } = installWebFakes();
    setRootPathname('/models');
    const verifySpy = jest
      .spyOn(useCredentialStore.getState(), 'verify')
      .mockResolvedValue('verified');
    try {
      await renderRoot();
      await connectAfterMount();

      // Tab A wiped while this tab was hidden: only the sentinel survived.
      storage.set(crossTab.CROSS_TAB_WIPE_STORAGE_KEY, String(Date.now() + 5_000));
      verifySpy.mockClear();
      const focusCallbacks = windowListeners.get('focus') ?? [];
      expect(focusCallbacks.length).toBeGreaterThan(0);
      await act(async () => {
        focusCallbacks.forEach((callback) => callback());
      });
      await waitFor(() => expect(useCredentialStore.getState().status).toBe('disconnected'));
      // The sweep disconnected instead of probing the wiped credential.
      expect(verifySpy).not.toHaveBeenCalledWith({ source: 'foreground' });
    } finally {
      verifySpy.mockRestore();
    }
  });

  it('publishes a timestamp-only sentinel and broadcast when this tab disconnects', async () => {
    const { storage } = installWebFakes();
    setRootPathname('/models');
    await renderRoot();
    const otherTab = new FakeBroadcastChannel(crossTab.CROSS_TAB_WIPE_CHANNEL);
    const received: unknown[] = [];
    otherTab.addEventListener('message', (event) => {
      received.push(event.data);
    });
    await connectAfterMount();
    // Connecting cleared any sentinel; the disconnect must re-stamp it.
    expect(storage.has(crossTab.CROSS_TAB_WIPE_STORAGE_KEY)).toBe(false);

    await act(async () => {
      useCredentialStore.setState({ status: 'disconnected', profile: null });
    });
    await waitFor(() => expect(storage.get(crossTab.CROSS_TAB_WIPE_STORAGE_KEY)).toBeTruthy());
    const sentinel = storage.get(crossTab.CROSS_TAB_WIPE_STORAGE_KEY) ?? '';
    // Timestamp only — no secret, no account data rides the sentinel.
    expect(Number(sentinel)).toBeGreaterThan(0);
    expect(sentinel).not.toContain('sk-or');
    await waitFor(() => expect(received.length).toBeGreaterThan(0));
    // A store-transition disconnect announces kind 'disconnect' (the wipe
    // generation publishes 'wipe' instead) — receiving tabs must be able
    // to tell the two apart.
    expect(received[0]).toMatchObject({
      type: 'or.credential-wiped',
      kind: 'disconnect',
      source: expect.any(String),
    });
  });

  it('clears the web announce region on a credential epoch change and on disconnect', async () => {
    installWebFakes();
    const statesModule =
      require('../../components/ui/States') as typeof import('../../components/ui/States');
    const clearSpy = jest.spyOn(statesModule, 'clearAnnounceRegion');
    try {
      setRootPathname('/models');
      await renderRoot();
      await connectAfterMount();
      clearSpy.mockClear();

      // An epoch-only change (status unchanged) must still clear: the early
      // return for an unchanged status runs after the epoch check, so
      // account-derived text from the previous epoch cannot outlive it in
      // the permanent aria-live node.
      const epoch = useCredentialStore.getState().epoch;
      await act(async () => {
        useCredentialStore.setState({ epoch: epoch + 1 });
      });
      expect(clearSpy).toHaveBeenCalled();

      // A disconnect transition clears even without an epoch bump.
      clearSpy.mockClear();
      await act(async () => {
        useCredentialStore.setState({ status: 'disconnected', profile: null });
      });
      expect(clearSpy).toHaveBeenCalled();
    } finally {
      clearSpy.mockRestore();
    }
  });

  it('does not republish the wipe sentinel for the wipe-caused disconnect, then publishes again after reconnect', async () => {
    const { storage } = installWebFakes();
    setRootPathname('/models');
    await renderRoot();
    const otherTab = new FakeBroadcastChannel(crossTab.CROSS_TAB_WIPE_CHANNEL);
    const received: { kind?: unknown }[] = [];
    otherTab.addEventListener('message', (event) => {
      received.push(event.data as { kind?: unknown });
    });
    await connectAfterMount();
    expect(storage.has(crossTab.CROSS_TAB_WIPE_STORAGE_KEY)).toBe(false);

    const clearAll =
      require('../../lib/storage/clearAll') as typeof import('../../lib/storage/clearAll');
    // The generation claim is synchronous (before the wipe's first await):
    // the `'wipe'` publish and the publish-suppression claim for this wipe's
    // own follow-up disconnect both land immediately.
    const wiping = clearAll.clearAllLocalData(null);
    await waitFor(() => expect(received.some((message) => message.kind === 'wipe')).toBe(true));
    const wipeSentinel = storage.get(crossTab.CROSS_TAB_WIPE_STORAGE_KEY);
    expect(wipeSentinel).toBeTruthy();
    const receivedAfterWipe = received.length;

    // The wipe-caused disconnect must not republish: a second sentinel would
    // land after the sweep reported the first one removed (#11).
    await act(async () => {
      useCredentialStore.setState({ status: 'disconnected', profile: null });
    });
    expect(received.length).toBe(receivedAfterWipe);
    expect(storage.get(crossTab.CROSS_TAB_WIPE_STORAGE_KEY)).toBe(wipeSentinel);

    // Reconnecting supersedes the consumed claim: this session's own later
    // disconnect publishes normally.
    await act(async () => {
      useCredentialStore.setState({
        status: 'connected',
        profile: { label: 'sk-or-v1-abcd…wxyz', tier: 'regular', userId: null },
        error: null,
      });
    });
    await act(async () => {
      useCredentialStore.setState({ status: 'disconnected', profile: null });
    });
    await waitFor(() => expect(received.length).toBeGreaterThan(receivedAfterWipe));
    expect(storage.get(crossTab.CROSS_TAB_WIPE_STORAGE_KEY)).not.toBe(wipeSentinel);

    // Let the wipe's sweeps settle so nothing dangles past the test.
    await wiping;
  });
});
