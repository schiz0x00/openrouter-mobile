/**
 * Screen-test harness.
 *
 * Every route in this app is a plain component that reads three things from
 * context — the theme, the credential tier, and the query client — and routes
 * through expo-router. This mounts all of that once so a screen test reads as
 * "render the screen, assert what it says" instead of a page of provider
 * boilerplate, and so a change to the app's provider stack breaks one file
 * rather than nine.
 *
 * The API is **mocked at the module boundary** (`../lib/api/openrouter`), never
 * at `fetch`. Stubbing `fetch` would re-test the client, the retry loop and
 * the schema layer on every screen test, and a screen test that fails on a
 * schema change is a screen test nobody keeps.
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, waitFor, type RenderResult } from '@testing-library/react-native';
import React from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import * as openrouter from '../lib/api/openrouter';
import { ThemeProvider } from '../theme/ThemeProvider';
import { useCredentialStore } from '../state/credential';

const mockedOpenrouter = openrouter as jest.Mocked<typeof openrouter>;

/**
 * A fresh client per test, so one test's cache cannot answer another's query.
 *
 * `gcTime` stays at react-query's default **on purpose**. A zero gc collects an
 * entry the moment it resolves, and because a screen test reads the DOM right
 * after `waitFor`, the data was gone before the next render committed — the
 * screen silently fell back to its empty state and every assertion below it
 * failed for a reason that has nothing to do with the screen. `staleTime: 0`
 * is the useful half: every query is immediately stale, so a refetch is
 * always allowed without a wait.
 */
function makeClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 } } });
}

export interface ScreenHarnessOptions {
  /**
   * The tier the credential store reports. `null` is the disconnected case,
   * which several screens branch on before anything else.
   */
  tier?: 'regular' | 'management' | null;
  /** The connected key's redacted label, shown on the account surfaces. */
  label?: string;
}

/**
 * Puts the credential store into a known connected state.
 *
 * Called explicitly rather than in a `beforeEach` so each test states the
 * credential it is about: a management tier and a regular tier drive entirely
 * different branches on most of these screens, and a shared default would hide
 * which one is under test.
 */
export function givenCredential(tier: 'regular' | 'management' | null): void {
  useCredentialStore.setState({
    status: tier === null ? 'disconnected' : 'connected',
    profile: tier === null ? null : { label: 'sk-or-v1-test…test', tier, userId: 'user_1' },
    error: null,
    lastVerifiedAt: 1_757_000_000_000,
    epoch: 1,
  });
}

export function givenDisconnected(): void {
  givenCredential(null);
}

/** Renders a route with the app's providers, and returns the RNTL result. */
export async function renderScreen(
  element: React.ReactElement,
  options: ScreenHarnessOptions = {}
): Promise<RenderResult> {
  const { tier = 'management' } = options;
  givenCredential(tier);
  // Awaited: `@testing-library/react-native` 14 made `render` asynchronous, and
  // returning the pending promise meant the caller's `waitFor` began before
  // the tree was committed. Assertions then raced the first render and failed
  // on data that was about to arrive — which reads as a broken screen.
  return await render(
    <SafeAreaProvider
      initialMetrics={{
        frame: { x: 0, y: 0, width: 390, height: 844 },
        insets: { top: 47, left: 0, right: 0, bottom: 34 },
      }}
    >
      <QueryClientProvider client={makeClient()}>
        <ThemeProvider>{element}</ThemeProvider>
      </QueryClientProvider>
    </SafeAreaProvider>
  );
}

/**
 * Makes every API function resolve to a caller-supplied value.
 *
 * Only the routes named here are touched, so a call layers onto whatever the
 * previous one set up. Pair it with `resetApi()` in a `beforeEach` to get the
 * `null` default for everything else — which is what a screen sees for a route
 * the server has nothing on, and is what makes an un-stubbed call a quiet
 * empty state rather than a thrown `undefined`.
 */
export function givenApi(responses: Partial<Record<keyof typeof openrouter, unknown>>): void {
  for (const name of Object.keys(responses) as (keyof typeof openrouter)[]) {
    (mockedOpenrouter[name] as unknown as jest.Mock).mockResolvedValue(responses[name]);
  }
}

/**
 * Resets every API function to resolving `null`, and clears call history.
 *
 * Call from a `beforeEach` to start a test from a known-empty account; every
 * route a test then stubs is layered on top by `givenApi`.
 *
 * This is separate from `givenApi` on purpose. `givenApi` used to install the
 * `null` default on *every* call, so a second call in the same test reset every
 * route it did not name back to `null` — overriding one query silently blanked
 * the ones an earlier call had set up, and the screen rendered an empty list
 * for a reason that had nothing to do with the screen.
 */
export function resetApi(): void {
  jest.clearAllMocks();
  for (const name of Object.keys(mockedOpenrouter) as (keyof typeof openrouter)[]) {
    const fn = mockedOpenrouter[name] as unknown;
    // The module also exports types and a couple of constants, which the
    // automock leaves as non-functions.
    if (typeof fn !== 'function') continue;
    (fn as jest.Mock).mockReset();
    (fn as jest.Mock).mockResolvedValue(null);
  }
}

/**
 * Makes a single API call reject, so the screen's error branch is reachable.
 *
 * Call *after* `givenApi`, which installs the `null` default for everything
 * else; the two are ordered deliberately, because a failure set first would
 * be overwritten by the default pass on the next call.
 */
export function givenApiFailure(name: keyof typeof openrouter, error: unknown): void {
  (mockedOpenrouter[name] as unknown as jest.Mock).mockRejectedValue(error);
}

export { mockedOpenrouter };

export { render, waitFor };

/**
 * expo-router, stubbed once for every screen test.
 *
 * Placed here rather than repeated per file because the surface a screen
 * touches is small and stable — `Stack.Screen` for a header title, and the
 * navigation hooks for a push — and a per-file mock is where the third
 * hand-rolled variant of `useRouter` goes to be forgotten. `router` is a live
 * object, so a test can assert on where a press navigated.
 */
export const routerMock = {
  push: jest.fn(),
  back: jest.fn(),
  replace: jest.fn(),
  dismiss: jest.fn(),
  canGoBack: jest.fn(() => true),
};

/**
 * Flips a `Switch` to `next` and lets the change commit.
 *
 * React Native's `Switch` surfaces its handler as `onChange` (an event
 * receiver), not the `onValueChange` the component documents, and the state
 * update it triggers lands outside `act` unless the call is wrapped. Both facts
 * together produce a toggle that silently does nothing: the handler is called,
 * no assertion fails, and the switch still reads `false`. Doing it here means
 * the four call sites in the suite are not each rediscovering that.
 */
export async function setSwitch(result: RenderResult, label: string, next: boolean): Promise<void> {
  const control = result.getByLabelText(label);
  const handler = (control.props as { onChange?: (event: unknown) => void }).onChange;
  if (typeof handler !== 'function') {
    throw new Error(`No switch found for accessibility label "${label}"`);
  }
  await act(async () => {
    handler({ nativeEvent: { value: next } });
  });
}
