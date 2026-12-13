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
 */

import { render, waitFor } from '@testing-library/react-native';
import React from 'react';

import RootLayout from '../_layout';
import { TypeScale } from '../../theme/tokens';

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

jest.mock('@react-native-community/netinfo', () => ({
  __esModule: true,
  default: {
    addEventListener: jest.fn(() => () => undefined),
  },
}));

jest.mock('react-native-gesture-handler', () => {
  const ReactMock = require('react') as typeof React;
  return {
    GestureHandlerRootView: ({ children }: { children?: React.ReactNode }) =>
      ReactMock.createElement(ReactMock.Fragment, null, children),
  };
});

async function renderRoot(): Promise<CapturedStack> {
  (globalThis as unknown as { __rootLayoutCapture?: CapturedStack }).__rootLayoutCapture = {
    routes: [],
  };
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

  beforeAll(async () => {
    captured = await renderRoot();
  });

  afterAll(async () => {
    // The boot gate races the preference read against a 1_500ms deadline
    // timer that nothing clears on unmount; let it fire so the worker exits
    // clean instead of being force-exited over the dangling handle.
    await new Promise((resolve) => setTimeout(resolve, 1_600));
  });

  it('sets the stack header title from the headline type token', () => {
    const titleStyle = captured.screenOptions?.headerTitleStyle;
    expect(titleStyle?.fontSize).toBe(TypeScale.headline.fontSize);
    expect(titleStyle?.fontWeight).toBe(TypeScale.headline.fontWeight);
    expect(typeof titleStyle?.color).toBe('string');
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
});
