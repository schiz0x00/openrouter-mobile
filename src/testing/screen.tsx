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
/**
 * Every client `makeClient` has created and not yet torn down.
 *
 * Reachable through `globalThis` because `jest.setup.ts` — which owns the
 * `afterEach` that must clear them — cannot import this module without
 * dragging the whole harness (and its own `beforeEach`) into every suite,
 * including the unit suites that never render a screen.
 *
 * Clearing matters beyond tidiness: a query whose observer unmounts leaves
 * a gc timer pending for the client's `gcTime` (5 minutes by default, up to
 * 7 days for the catalog), and so does a mutation. A worker that ran screen
 * suites used to stay alive on those timers until jest-worker force-killed
 * it — the baseline "worker process has failed to exit gracefully" warning —
 * and `--detectOpenHandles` never identified them (silent in band mode, a
 * hang on a single screen suite), so the suite had no working diagnostic for
 * its own loudest symptom.
 *
 * `client.clear()` is only half the teardown: it destroys queries, which
 * clears their gc timers, but `MutationCache.clear()` merely empties the
 * cache map and leaves each mutation's gc timer armed (verified against the
 * installed query-core; bisected to one suite idling for its full 60s
 * mutation `gcTime` after its results printed). `clearHarnessQueryClients`
 * therefore destroys every mutation explicitly before clearing, while
 * leaving the deliberate default-`gcTime` semantics above untouched during
 * the test. Belt and braces: `jest.setup.ts` also installs an unref'd
 * `timeoutManager` provider, so a gc timer a suite's own teardown leaves
 * armed (a non-harness client, or a `clear()` before unmount rescheduling
 * one on the orphan) cannot hold the worker open either.
 */
const harnessClientsStore = globalThis as unknown as {
  __openrouterHarnessQueryClients?: QueryClient[];
};
export const harnessQueryClients: QueryClient[] =
  (harnessClientsStore.__openrouterHarnessQueryClients ??= []);

/**
 * Destroys every harness client created so far, clearing their gc timers.
 *
 * Mutations are destroyed explicitly first: `MutationCache.clear()` does not
 * call `destroy()` on them (see the registry note above), so `clear()` alone
 * would leave each mutation's gc timer armed. Callers must unmount observers
 * first (the setup's `afterEach` runs RNTL cleanup before this), or the
 * unmount reschedules a gc timer on the orphaned entries.
 */
export function clearHarnessQueryClients(): void {
  for (const client of harnessQueryClients.splice(0)) {
    for (const mutation of client.getMutationCache().getAll()) {
      mutation.destroy();
    }
    client.clear();
  }
}

/**
 * Registers a client a test created itself (e.g. to spy on
 * `invalidateQueries`) for the same after-cleanup teardown.
 *
 * Registering rather than calling `client.clear()` at the end of the test
 * is load-bearing: clearing while observers are still mounted destroys the
 * queries, but the later unmount then reschedules a gc timer on the
 * orphaned query objects (`removeObserver` → `scheduleGc`), which no
 * subsequent `clear()` can reach because they are no longer in the cache.
 * The setup's `afterEach` clears in the only safe order — unmount first,
 * destroy second.
 */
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
  /**
   * The credential epoch to seed. Defaults to the state a real session is
   * in: `0` for a never-connected disconnected store (the first-run case
   * Connect's autoFocus gate reads), `1` once a credential exists. Pass it
   * explicitly to model a just-disconnected store (`epoch >= 1`, no
   * profile), which is a different state from never-connected.
   */
  epoch?: number;
  /**
   * Whether the credential vault has settled. Defaults to `true` (a settled
   * store); pass `false` to model a cold-start deep link that mounts while
   * hydration is still in flight.
   */
  hydrated?: boolean;
}

/**
 * The credential store's pristine actions, snapshotted at harness module
 * load — the one moment the singleton is guaranteed real.
 *
 * A test that replaces a store action (e.g. swapping `verify` for a spy)
 * mutates the module-singleton store in place (`setState({verify: mock})`);
 * without a restore, every later test in the file inherits the mock —
 * the Overview checking-retry test used to hand-save/restore `verify` in
 * a `try/finally` for exactly this reason. Capturing at *seed* time
 * instead would preserve an already-leaked mock as the "pristine" value,
 * so the snapshot is taken here, at load, and restored at the
 * between-tests boundary (the harness `beforeEach` below) — deliberately
 * NOT inside `givenCredential`: suites legitimately install their own
 * action stub (a `connect`/`verify` spy) *before* `renderScreen`, and
 * restoring there would wipe the very stub under test. Between tests is
 * the leak boundary: a replaced action from test N is pristine again
 * before test N+1's setup runs.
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

/**
 * Puts the credential store into a known connected state.
 *
 * Called explicitly rather than in a `beforeEach` so each test states the
 * credential it is about: a management tier and a regular tier drive entirely
 * different branches on most of these screens, and a shared default would hide
 * which one is under test.
 */
export function givenCredential(
  tier: 'regular' | 'management' | null,
  epoch: number = tier === null ? 0 : 1,
  hydrated = true
): void {
  // Reset every *state* field a probe can leave dirty — including
  // `isRevalidating` and `invalidOrigin`, which the seed used to omit.
  // A leaked `isRevalidating: true` (a test unmounting mid-probe against
  // a never-resolving mock) silently disables the checking-state retry
  // in the *next* test, because `credentialBusy` includes `verifying`.
  // Store *actions* are restored between tests (see
  // `PRISTINE_CREDENTIAL_ACTIONS`), not here — a suite's own action stub
  // installed before `renderScreen` must survive the seed.
  useCredentialStore.setState({
    status: tier === null ? 'disconnected' : 'connected',
    profile: tier === null ? null : { label: 'sk-or-v1-test…test', tier, userId: 'user_1' },
    // Seeded hydrated by default: `renderScreen` mounts against a settled
    // store; `hydrated: false` models a load still in flight.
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
  // Stated here rather than left to `givenCredential` because this is the last
  // word before the render: a test that sets a tier and then calls
  // `renderScreen(el)` *without* `options` gets the management tier, silently,
  // and every capability branch on the screen takes the wrong arm. Passing it
  // twice is cheap; discovering it from a green test is not.
  givenCredential(tier, epoch, hydrated);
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
 * List fetchers whose real return shape is `{data, totalCount}`. A bare-array
 * stub for one of these is a *complete fixture list*, so `givenApi` wraps it
 * as `{data, totalCount: data.length}` (below): passed through bare, the
 * production `normalizeListResponse` honestly reports `totalCount: null` for
 * an array — correct for a wire response that carries no total, wrong for a
 * fixture whose length *is* the total the test set up. Object-form stubs
 * pass through untouched, totals and all.
 */
const LIST_FETCHER_NAMES: ReadonlySet<string> = new Set([
  'fetchOrganizationMembers',
  'fetchWorkspaces',
  'fetchByokCredentials',
  'fetchAllOrganizationMembers',
]);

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
    const fn = mockedOpenrouter[name] as unknown;
    // `keyof typeof openrouter` includes the module's constants, not only its
    // functions, so a typo that names a constant reached straight for
    // `.mockResolvedValue` on a string and threw a TypeError about a string
    // having no mock methods — which reads as "the harness is broken" rather
    // than "that route does not exist". `resetApi` already guards this; the two
    // helpers have to agree about what is mockable.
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
    // The module also exports types, a couple of constants, and the pure
    // helpers the setup restores by reference (`analyticsRows`), which the
    // automock leaves as non-mocks. Resetting those would replace a real
    // implementation with a jest mock and, one line later, with `null` —
    // which is how a "why is every chart empty?" hunt starts.
    if (typeof fn !== 'function' || typeof (fn as jest.Mock).mockReset !== 'function') continue;
    (fn as jest.Mock).mockReset();
    (fn as jest.Mock).mockResolvedValue(null);
  }
  // Fetch-all walkers delegate to the stubbed page fetchers: suites stub
  // `fetchApiKeys`/`fetchOrganizationMembers` with a complete fixture list,
  // and the picker-scoped fetch-all hooks must read that same fixture rather
  // than the null default. A rejection from the page fetcher (givenApiFailure)
  // propagates through the delegation.
  mockedOpenrouter.fetchAllApiKeys.mockImplementation(async (signal) => {
    const page = await mockedOpenrouter.fetchApiKeys({ offset: 0, includeDisabled: true }, signal);
    return Array.isArray(page) ? page : [];
  });
  mockedOpenrouter.fetchAllOrganizationMembers.mockImplementation(async (signal) => {
    const res = await mockedOpenrouter.fetchOrganizationMembers({ offset: 0, limit: 100 }, signal);
    if (Array.isArray(res)) return { data: res, totalCount: res.length };
    return res ?? { data: [], totalCount: null };
  });
  // Same delegation for the per-guardrail assignment walks: suites stub the
  // single-page fetchers, and `useGuardrailAssignments` reads through the
  // fetch-all wrappers (a rejection from a page fetcher propagates). The
  // guardrails suite itself is the exception: it stubs the `fetchAll*`
  // wrappers directly (offset-aware page data folded into walked results),
  // because production `useGuardrailAssignments` reads *them* — asserting
  // the single-page delegation there pinned the harness, not the wiring,
  // and let a regression to one page pass green. `mockResolvedValue` from
  // `givenApi` replaces this implementation, which is what that suite
  // relies on; the delegation remains for suites that only model rosters.
  mockedOpenrouter.fetchAllGuardrailKeyAssignments.mockImplementation(
    (guardrailId, params, signal) =>
      mockedOpenrouter.fetchGuardrailKeyAssignments(guardrailId, params, signal)
  );
  mockedOpenrouter.fetchAllGuardrailMemberAssignments.mockImplementation(
    (guardrailId, params, signal) =>
      mockedOpenrouter.fetchGuardrailMemberAssignments(guardrailId, params, signal)
  );
}

/**
 * Makes a single API call reject, so the screen's error branch is reachable.
 *
 * Call *after* `givenApi`, which installs the `null` default for everything
 * else; the two are ordered deliberately, because a failure set first would
 * be overwritten by the default pass on the next call.
 */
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
 * Every API function starts each test resolving `null`, whatever the test did
 * before it.
 *
 * This used to be a convention — each suite remembered to call `resetApi()` in
 * its own `beforeEach` — and a convention is exactly what a screen test that
 * "usually passes" gets wrong once. A suite that forgets inherits the previous
 * test's fixtures, and the visible symptom is a render that is confidently
 * full of data it was never given, which is the failure mode this harness
 * exists to make impossible.
 *
 * Registered at module scope, so it is queued **before** any `beforeEach` in a
 * file that imports this module: the reset runs first and the suite's own
 * `beforeEach` layers its fixtures on top, which is the order the helpers were
 * already written for. Suites that still call `resetApi()` themselves are
 * unaffected — it is idempotent.
 *
 * `clearAllMocks` also clears the expo-router stub's call history, so a "did
 * this press navigate?" assertion cannot pass on the previous test's push.
 */
beforeEach(async () => {
  // The vault is per-test state too. A test that saves a credential (the
  // Overview pull-latch test seeds one so its real `verify()` probes)
  // otherwise leaves the secret in the secure-store mock for every later
  // test in the file — and a later test whose pull-to-refresh runs the
  // real `verify()` then takes the bare-`fetch` probe path against the
  // jest environment's never-settling fetch, pinning the worker on the
  // probe's 20s deadline timer ("did not exit" / force-exited worker)
  // and making the hang depend on test order inside the file. Clearing
  // here restores the no-secret baseline `givenCredential` assumes;
  // suites that seed the vault do so in their own `beforeEach` (which
  // runs after this one) or inside the test body.
  await clearCredential();
  resetApi();
  // Store actions are per-test state too: a replaced `verify` (or any
  // other action) restored here cannot leak into a later test that never
  // calls `givenCredential`. See `PRISTINE_CREDENTIAL_ACTIONS`.
  restorePristineCredentialActions();
  // Route params are per-test state too: a `key/[hash]` test that leaves a hash
  // behind would answer the *next* test's render with the wrong record.
  setSearchParams({});
  // Focus is per-test state for the same reason: a blur-during-flight test
  // that leaves the stub blurred would render the *next* test's screen
  // covered — polling paused, focus effects never run — for a reason that
  // has nothing to do with that test.
  setIsFocused(true);
});

/**
 * expo-router, stubbed once for every screen test.
 *
 * The stub itself is registered in `jest.setup.ts`, because a `jest.mock`
 * factory is only hoisted above imports in a setup file. This re-export is how
 * a test reaches the **same** router object the screens get from
 * `useRouter()`, so "did this press navigate?" is answerable.
 *
 * It used to be a hand-built object of `jest.fn()`s declared in this file. It
 * read as "the router" and was not: a press navigated through the mock's
 * router while the assertion watched this one, so the answer was always a
 * confident *no*. Importing the real stub removes the second object.
 */
export { router as routerMock } from 'expo-router';

/**
 * Sets the params the next render sees from `useLocalSearchParams()`.
 *
 * Route params are how a detail screen knows *which* record it is showing, so a
 * test of one has to be able to answer them. Registered in `jest.setup.ts`
 * beside the expo-router stub (see the note there) and re-exported here so a
 * test never reaches into the stub's internals.
 *
 * The default is `{}` and each call replaces the whole object rather than
 * merging, because a leftover param from the previous test is exactly the kind
 * of fixture leak this harness exists to prevent.
 */
export { setSearchParams } from './routerParams';

/**
 * Sets the focus the next render sees from `useIsFocused()` /
 * `useFocusEffect`.
 *
 * The stub's contract is "every screen under test is focused", so the
 * default is `true` and each call states the focus for the next render
 * rather than toggling blindly. Flipping it mid-flight is how a test
 * models a tab switch or a pushed screen: blur while a fetch is in flight
 * and the completion must not be consumed, refocus (paired with whatever
 * re-render the screen already has — see `routerFocus.ts`) and it is
 * delivered. The harness resets it to `true` between tests.
 */
export { setIsFocused } from './routerFocus';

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

/**
 * Accessibility assertions shared by screen suites (Wave 5 test closure).
 *
 * design#13 (magic-literal sweep) is deliberately *deferred*: as of this
 * writing a grep for raw numeric layout values (`minHeight`/`height`/
 * `padding*`/`margin*`/`gap`/`borderRadius` set to a literal) still finds
 * ~90 occurrences across `components/ui` primitives and the screens. That
 * count is recorded here as information only — no snapshot or count
 * assertion pins it, because a brittle count would fail on unrelated work
 * and teach nobody anything. Tokenise opportunistically in owned files.
 */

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

/**
 * The effective touch-target height of a node: its declared box
 * (`height`/`minHeight`, whichever the style asserts) or its vertical
 * padding box, whichever is larger, plus any vertical `hitSlop`. This is
 * the geometry a finger actually gets, which is why the small `Button`
 * variant (36pt box + 4pt hitSlop each side) honestly measures 44.
 */
export function effectiveTouchTargetHeight(node: AnyNode): number {
  const flat = flattenNodeStyle(node);
  const num = (value: unknown): number =>
    typeof value === 'number' && Number.isFinite(value) ? value : 0;
  const padTop = num(flat.paddingTop ?? flat.paddingVertical ?? flat.padding);
  const padBottom = num(flat.paddingBottom ?? flat.paddingVertical ?? flat.padding);
  const box = Math.max(num(flat.minHeight), num(flat.height), padTop + padBottom);
  const hitSlop = node.props.hitSlop;
  const slopVertical =
    typeof hitSlop === 'number'
      ? hitSlop * 2
      : hitSlop && typeof hitSlop === 'object'
        ? num((hitSlop as { top?: number }).top) + num((hitSlop as { bottom?: number }).bottom)
        : 0;
  return box + slopVertical;
}

/**
 * Asserts a control presents at least `min` points of effective touch-target
 * **height**. Height only — see `expectDeclaredMinTouchTargetWidth` for the
 * width half and why it cannot be asserted symmetrically for every control.
 */
export function expectMinTouchTargetHeight(node: AnyNode, min = 44): number {
  const effective = effectiveTouchTargetHeight(node);
  expect(effective).toBeGreaterThanOrEqual(min);
  return effective;
}

/**
 * The style-declared touch-target width of a node: its declared box
 * (`width`/`minWidth`) or its horizontal padding box, whichever is larger,
 * plus any horizontal `hitSlop`.
 *
 * Only meaningful where the style actually declares a horizontal floor —
 * an explicit `width`/`minWidth`, or `paddingHorizontal` wide enough to
 * clear the minimum on its own. Auto-width controls have no such floor to
 * read: a `Button`'s width is its label plus `paddingHorizontal`, and a
 * `Segmented` option is `flex: 1` of a track whose width no style here
 * declares. RNTL performs no layout, so flattened styles cannot measure
 * either rendered width; a true width guarantee for those controls needs
 * layout-driven node bounds (e.g. `onLayout` measurements), not style
 * flattening. Call `expectDeclaredMinTouchTargetWidth` only on controls
 * that declare the floor (the default `IconButton`'s `width: 44` is the
 * current example) so the assertion name stays honest about what it proves.
 */
export function effectiveTouchTargetWidth(node: AnyNode): number {
  const flat = flattenNodeStyle(node);
  const num = (value: unknown): number =>
    typeof value === 'number' && Number.isFinite(value) ? value : 0;
  const padLeft = num(flat.paddingLeft ?? flat.paddingHorizontal ?? flat.padding);
  const padRight = num(flat.paddingRight ?? flat.paddingHorizontal ?? flat.padding);
  const box = Math.max(num(flat.minWidth), num(flat.width), padLeft + padRight);
  const hitSlop = node.props.hitSlop;
  const slopHorizontal =
    typeof hitSlop === 'number'
      ? hitSlop * 2
      : hitSlop && typeof hitSlop === 'object'
        ? num((hitSlop as { left?: number }).left) + num((hitSlop as { right?: number }).right)
        : 0;
  return box + slopHorizontal;
}

/**
 * Asserts a control's style-declared width floor clears `min` points. Only
 * call this where the style declares that floor — see
 * `effectiveTouchTargetWidth` for why a blanket width assertion would
 * false-fail the legitimate auto-width controls.
 */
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

/**
 * Finds the screen heading (`accessibilityRole="header"`) carrying `text`.
 * Throws via the underlying query when absent, so a missing title fails
 * with the heading list it actually found rather than a bare `undefined`.
 */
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

/**
 * Asserts a foreground/background token pair clears `minRatio` (4.5:1 for
 * text by default). Callers pass pairs straight from the theme tokens, e.g.
 * `themes.dark.colors.text` on `themes.dark.colors.surface`.
 */
export function expectContrastPair(foreground: string, background: string, minRatio = 4.5): number {
  const ratio = contrastRatio(foreground, background);
  expect(ratio).toBeGreaterThanOrEqual(minRatio);
  return ratio;
}
