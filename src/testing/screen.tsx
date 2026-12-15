/**
 * Screen-test harness: mounts theme, credential tier, query client and the
 * expo-router stub once, so a screen test reads as "render the screen,
 * assert what it says". The API is mocked at the module boundary
 * (`../lib/api/openrouter`), never at `fetch` — stubbing `fetch` would
 * re-test the client and schema layer on every screen test.
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, waitFor, type RenderResult } from '@testing-library/react-native';
import React from 'react';
import { StyleSheet } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import * as openrouter from '../lib/api/openrouter';
import { clearCredential } from '../lib/storage/vault';
import { ThemeProvider } from '../theme/ThemeProvider';
import { useCredentialStore } from '../state/credential';
import { setIsFocused } from './routerFocus';
import { setSearchParams } from './routerParams';

const mockedOpenrouter = openrouter as jest.Mocked<typeof openrouter>;

/**
 * Clients created and not yet torn down, reachable via `globalThis` because
 * `jest.setup.ts` (which owns the clearing `afterEach`) cannot import this
 * module without dragging the harness into every suite.
 *
 * Teardown matters: an unmounted observer leaves a gc timer armed for up to
 * the client's `gcTime`, which keeps jest workers alive. `client.clear()`
 * destroys queries but `MutationCache.clear()` does not destroy mutations,
 * so `clearHarnessQueryClients` destroys those explicitly first.
 *
 * `makeClient` keeps the default `gcTime` on purpose — zeroing it collects
 * entries before a test can read them after `waitFor` — with `staleTime: 0`
 * so a refetch is always allowed.
 */
const harnessClientsStore = globalThis as unknown as {
  __openrouterHarnessQueryClients?: QueryClient[];
};
export const harnessQueryClients: QueryClient[] =
  (harnessClientsStore.__openrouterHarnessQueryClients ??= []);

/** Destroys every harness client, clearing gc timers. Observers must
 * unmount first (the setup's `afterEach` does), or unmount reschedules a
 * timer on the orphaned entries. */
export function clearHarnessQueryClients(): void {
  for (const client of harnessQueryClients.splice(0)) {
    for (const mutation of client.getMutationCache().getAll()) {
      mutation.destroy();
    }
    client.clear();
  }
}

/** Registers a test-created client for the same teardown. Registering
 * (rather than clearing mid-test) keeps the safe order: unmount observers
 * first, destroy second — clearing while mounted lets the later unmount
 * reschedule a gc timer on orphaned entries no `clear()` can reach. */
export function registerHarnessQueryClient(client: QueryClient): void {
  harnessQueryClients.push(client);
}

function makeClient(): QueryClient {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 } } });
  harnessQueryClients.push(client);
  return client;
}

export interface ScreenHarnessOptions {
  /**
   * The tier the credential store reports. `null` is the disconnected case,
   * which several screens branch on before anything else.
   */
  tier?: 'regular' | 'management' | null;
  /** The connected key's redacted label, shown on the account surfaces. */
  label?: string;
  /** Credential epoch: `0` never-connected (default when disconnected),
   * `1` once a credential exists; pass explicitly to model a
   * just-disconnected store (`epoch >= 1`, no profile). */
  epoch?: number;
  /**
   * Whether the credential vault has settled. Defaults to `true` (a settled
   * store); pass `false` to model a cold-start deep link that mounts while
   * hydration is still in flight.
   */
  hydrated?: boolean;
}

/**
 * The store's pristine actions, snapshotted at module load — the one moment
 * the singleton is guaranteed real. Restored between tests (not in
 * `givenCredential`, which would wipe a suite's own stub installed before
 * `renderScreen`); captured at load, not seed time, so an already-leaked
 * mock is never preserved as "pristine".
 */
const PRISTINE_CREDENTIAL_ACTIONS: Record<string, unknown> = (() => {
  const actions: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(useCredentialStore.getState())) {
    if (typeof value === 'function') actions[name] = value;
  }
  return actions;
})();

function restorePristineCredentialActions(): void {
  useCredentialStore.setState(
    PRISTINE_CREDENTIAL_ACTIONS as Partial<ReturnType<typeof useCredentialStore.getState>>
  );
}

/** Puts the credential store into a known state. Called explicitly (not in
 * a `beforeEach`) so each test states which tier it is about. */
export function givenCredential(
  tier: 'regular' | 'management' | null,
  epoch: number = tier === null ? 0 : 1,
  hydrated = true
): void {
  // Reset every state field a probe can leave dirty: a leaked
  // `isRevalidating: true` silently disables the next test's retry
  // (`credentialBusy` includes `verifying`). Actions are restored between
  // tests, not here, so a suite's own stub survives the seed.
  useCredentialStore.setState({
    status: tier === null ? 'disconnected' : 'connected',
    profile: tier === null ? null : { label: 'sk-or-v1-test…test', tier, userId: 'user_1' },
    // `hydrated: false` models a load still in flight.
    hydrated,
    error: null,
    lastVerifiedAt: 1_757_000_000_000,
    invalidOrigin: null,
    isRevalidating: false,
    epoch,
  });
}

/** Renders a route with the app's providers, and returns the RNTL result. */
export async function renderScreen(
  element: React.ReactElement,
  options: ScreenHarnessOptions = {}
): Promise<RenderResult> {
  const { tier = 'management', epoch, hydrated } = options;
  // Restated here as the last word before render: `renderScreen(el)` with
  // no options must still get the stated tier, not silently `management`.
  givenCredential(tier, epoch, hydrated);
  // Awaited: RNTL 14 made `render` async; returning the pending promise let
  // the caller's `waitFor` race the first commit.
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

// List fetchers returning `{data, totalCount}`: a bare-array stub is a
// complete fixture list, so `givenApi` wraps it with its length as the total.

const LIST_FETCHER_NAMES: ReadonlySet<string> = new Set([
  'fetchOrganizationMembers',
  'fetchWorkspaces',
  'fetchByokCredentials',
  'fetchAllOrganizationMembers',
]);

/**
 * Makes the named API functions resolve to caller-supplied values, layering
 * onto previous calls. Pair with `resetApi()` for the `null` default elsewhere.
 */
export function givenApi(responses: Partial<Record<keyof typeof openrouter, unknown>>): void {
  for (const name of Object.keys(responses) as (keyof typeof openrouter)[]) {
    const fn = mockedOpenrouter[name] as unknown;
    // Constants are keys too; skip non-functions so a typo'd name is a no-op.
    if (typeof fn !== 'function') continue;
    const value = responses[name];
    const resolved =
      LIST_FETCHER_NAMES.has(name) && Array.isArray(value)
        ? { data: value, totalCount: value.length }
        : value;
    (fn as jest.Mock).mockResolvedValue(resolved);
  }
}

/**
 * Resets every API function to resolving `null` and clears call history.
 * Separate from `givenApi` so a second `givenApi` call never blanks routes
 * an earlier call set up.
 */
export function resetApi(): void {
  jest.clearAllMocks();
  for (const name of Object.keys(mockedOpenrouter) as (keyof typeof openrouter)[]) {
    const fn = mockedOpenrouter[name] as unknown;
    // Skip non-mocks (constants, pure helpers restored by reference):
    // resetting those would replace a real implementation with `null`.
    if (typeof fn !== 'function' || typeof (fn as jest.Mock).mockReset !== 'function') continue;
    (fn as jest.Mock).mockReset();
    (fn as jest.Mock).mockResolvedValue(null);
  }
  // Fetch-all walkers delegate to the stubbed page fetchers, so suites stub
  // only the page fetchers (rejections propagate through the delegation).
  mockedOpenrouter.fetchAllApiKeys.mockImplementation(async (signal) => {
    const page = await mockedOpenrouter.fetchApiKeys({ offset: 0, includeDisabled: true }, signal);
    return Array.isArray(page) ? page : [];
  });
  mockedOpenrouter.fetchAllOrganizationMembers.mockImplementation(async (signal) => {
    const res = await mockedOpenrouter.fetchOrganizationMembers({ offset: 0, limit: 100 }, signal);
    if (Array.isArray(res)) return { data: res, totalCount: res.length };
    return res ?? { data: [], totalCount: null };
  });
  // Same delegation for guardrail assignment walks; the guardrails suite
  // stubs the `fetchAll*` wrappers directly via `givenApi`, which replaces
  // this implementation.
  mockedOpenrouter.fetchAllGuardrailKeyAssignments.mockImplementation(
    (guardrailId, params, signal) =>
      mockedOpenrouter.fetchGuardrailKeyAssignments(guardrailId, params, signal)
  );
  mockedOpenrouter.fetchAllGuardrailMemberAssignments.mockImplementation(
    (guardrailId, params, signal) =>
      mockedOpenrouter.fetchGuardrailMemberAssignments(guardrailId, params, signal)
  );
}

/** Makes one API call reject. Call *after* `givenApi`, whose defaults
 * would otherwise overwrite the failure. */
export function givenApiFailure(name: keyof typeof openrouter, error: unknown): void {
  const fn = mockedOpenrouter[name] as unknown;
  if (typeof fn !== 'function') {
    throw new Error(`"${String(name)}" is not an API function, so it cannot be made to fail`);
  }
  (fn as jest.Mock).mockRejectedValue(error);
}

export { mockedOpenrouter };

export { render, waitFor };

/**
 * Per-test reset, registered at module scope so it runs **before** any
 * suite's own `beforeEach`: clears the vault, API mocks, store actions,
 * route params and focus, so no test inherits another's fixtures. Clearing
 * mocks also clears router call history.
 */
beforeEach(async () => {
  // Clear the vault: a leftover secret makes a later real `verify()` take
  // the bare-`fetch` path against jest's never-settling fetch, pinning the
  // worker on the probe's deadline timer.
  await clearCredential();
  resetApi();
  // Restore replaced store actions (see `PRISTINE_CREDENTIAL_ACTIONS`).
  restorePristineCredentialActions();
  // Route params and focus are per-test state too.
  setSearchParams({});
  setIsFocused(true);
});

// The expo-router stub (registered in `jest.setup.ts`): re-exported so a
// test reaches the same router object screens get from `useRouter()`.

export { router as routerMock } from 'expo-router';

// Params for `useLocalSearchParams()`; each call replaces the whole object.

export { setSearchParams } from './routerParams';

// Focus for `useIsFocused()`/`useFocusEffect` (default `true`, reset
// between tests). Flipping it mid-flight models a tab switch.

export { setIsFocused } from './routerFocus';

type AnyNode = {
  props: { style?: unknown; hitSlop?: unknown; children?: unknown };
};

/** Flattens a node's style, invoking a Pressable style callback in its rest state. */
function flattenNodeStyle(node: AnyNode): Record<string, number> {
  const style = node.props.style;
  const resolved =
    typeof style === 'function'
      ? (style as (state: { pressed: boolean; hovered: boolean; focused: boolean }) => unknown)({
          pressed: false,
          hovered: false,
          focused: false,
        })
      : style;
  return (StyleSheet.flatten(resolved as never) ?? {}) as Record<string, number>;
}

/** Effective touch-target size along one axis: the declared box
 * (`height`/`minHeight` or `width`/`minWidth`) or the padding box, whichever
 * is larger, plus `hitSlop` on that axis — the geometry a finger gets (the
 * small `Button` variant honestly measures 44: 36pt box + 4pt slop a side). */
function effectiveTouchTarget(node: AnyNode, horizontal: boolean): number {
  const flat = flattenNodeStyle(node);
  const num = (value: unknown): number =>
    typeof value === 'number' && Number.isFinite(value) ? value : 0;
  const pad = (specific: string, axis: string) => num(flat[specific] ?? flat[axis] ?? flat.padding);
  const padStart = horizontal
    ? pad('paddingLeft', 'paddingHorizontal')
    : pad('paddingTop', 'paddingVertical');
  const padEnd = horizontal
    ? pad('paddingRight', 'paddingHorizontal')
    : pad('paddingBottom', 'paddingVertical');
  const box = Math.max(
    num(horizontal ? flat.minWidth : flat.minHeight),
    num(horizontal ? flat.width : flat.height),
    padStart + padEnd
  );
  const hitSlop = node.props.hitSlop;
  const [startKey, endKey] = horizontal ? ['left', 'right'] : ['top', 'bottom'];
  const slop =
    typeof hitSlop === 'number'
      ? hitSlop * 2
      : hitSlop && typeof hitSlop === 'object'
        ? num((hitSlop as Record<string, unknown>)[startKey]) +
          num((hitSlop as Record<string, unknown>)[endKey])
        : 0;
  return box + slop;
}

export function effectiveTouchTargetHeight(node: AnyNode): number {
  return effectiveTouchTarget(node, false);
}

/** Asserts at least `min` points of effective touch-target **height**. */
export function expectMinTouchTargetHeight(node: AnyNode, min = 44): number {
  const effective = effectiveTouchTargetHeight(node);
  expect(effective).toBeGreaterThanOrEqual(min);
  return effective;
}

/**
 * The style-declared touch-target width. Only meaningful where the style
 * declares a horizontal floor (`width`/`minWidth`, or padding wide enough
 * alone): auto-width controls (`Button`, flex `Segmented` options) declare
 * none, and RNTL performs no layout to measure one.
 */
export function effectiveTouchTargetWidth(node: AnyNode): number {
  return effectiveTouchTarget(node, true);
}

/** Asserts the declared width floor clears `min` points. */
export function expectDeclaredMinTouchTargetWidth(node: AnyNode, min = 44): number {
  const effective = effectiveTouchTargetWidth(node);
  expect(effective).toBeGreaterThanOrEqual(min);
  return effective;
}

/** Recursively collects the string children of a rendered node. */
function textOf(node: unknown): string {
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node && typeof node === 'object') {
    const children = (node as { props?: { children?: unknown } }).props?.children;
    return children === undefined ? '' : textOf(children);
  }
  return '';
}

// Finds the `accessibilityRole="header"` heading carrying `text`; throws
// listing the headings found when absent.
export function findHeading(result: RenderResult, text: string) {
  const headings = result.getAllByRole('header');
  const match = headings.find((heading) => textOf(heading.props.children).includes(text));
  if (!match) {
    const found = headings.map((heading) => textOf(heading.props.children)).join('", "');
    throw new Error(`No heading containing "${text}". Headings found: "${found}"`);
  }
  return match;
}

/** WCAG relative-luminance contrast ratio between two `#RRGGBB` colours. */
export function contrastRatio(foreground: string, background: string): number {
  const luminance = (hex: string): number => {
    const channel = (start: number): number => {
      const value = parseInt(hex.slice(start, start + 2), 16) / 255;
      return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
  };
  const sorted = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  const lighter = sorted[0] ?? 0;
  const darker = sorted[1] ?? 0;
  return (lighter + 0.05) / (darker + 0.05);
}

// Asserts a token pair clears `minRatio` (4.5:1 for text by default).
export function expectContrastPair(foreground: string, background: string, minRatio = 4.5): number {
  const ratio = contrastRatio(foreground, background);
  expect(ratio).toBeGreaterThanOrEqual(minRatio);
  return ratio;
}
