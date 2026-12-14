/**
 * Jest setup. Registers the React Native Testing Library matchers and installs
 * deterministic fakes for the native modules the app touches.
 */

// Imported for its `afterEach` side effect below. Required *outside* the hook:
// a `require` inside a hook body is read by jest-circus as a hook being defined
// inside a test, and every non-RTL suite failed with "Hooks cannot be defined
// inside tests".
import { cleanup } from '@testing-library/react-native';
import { timeoutManager, type TimeoutProvider } from '@tanstack/react-query';

// React Query resolves its promises on a macrotask, so a query that settles
// after a `render` produces a state update outside `act`. Every screen test
// asserts with `waitFor`, which wraps that update properly — this warning is
// React describing a race the test has already accounted for, and left
// unsuppressed it buried every real failure in ~40 lines of stack.
const originalError = console.error;
console.error = (...args: unknown[]) => {
  if (typeof args[0] === 'string' && args[0].includes('not wrapped in act')) return;
  originalError(...args);
};

// --- React Query timers must not keep the worker alive ----------------------
//
// Every query/mutation schedules a gc timer through `timeoutManager` when its
// last observer leaves (`Removable.scheduleGc`). Those timers are background
// bookkeeping — garbage collection after 5min (queries), up to 7 days
// (catalog), or 60s (a suite's custom client) — and a *ref'd* Node timer
// keeps the jest worker's event loop alive until it fires or the worker is
// force-killed ("A worker process has failed to exit gracefully").
//
// Clearing alone does not cover it, for two reasons verified against the
// installed `@tanstack/query-core`:
//   1. `MutationCache.clear()` does **not** destroy mutations — it empties
//      the cache map and leaves each mutation's gc timer armed. (Queries are
//      fine: `QueryCache.clear()` routes through `remove()` → `destroy()`.)
//      The harness teardown below therefore destroys mutations explicitly —
//      but that only reaches harness clients, and only if unmount happened
//      first.
//   2. A `clear()` while observers are still mounted is undone by the later
//      unmount, whose `removeObserver` reschedules a gc timer on the orphaned
//      entry no subsequent `clear()` can reach. Several suites clear their
//      own clients exactly that way (direct `client.clear()` at test end).
//
// So the provider `unref`s every timer it creates: a gc/retry timer then
// never keeps a process alive on its own, while still firing normally for as
// long as anything else (the runner, another handle) keeps the worker
// running. The delegation resolves `globalThis.setTimeout` *at call time* —
// never a captured reference — so suites under jest fake timers still get
// fake timers (`advanceTimersByTime` fires unref'd fake timers too; the
// fake-timer clock ignores the ref flag). An earlier draft of this fix that
// captured the real `setTimeout` here was rejected for precisely that reason;
// lazy delegation is the difference.
const unrefTimer = (id: unknown): void => {
  const timer = id as { unref?: unknown } | null;
  if (timer && typeof timer.unref === 'function') {
    (timer.unref as () => void).call(timer);
  }
};

const unrefTimeoutProvider: TimeoutProvider = {
  setTimeout: (callback, delay) => {
    const id = globalThis.setTimeout(callback, delay);
    unrefTimer(id);
    return id as unknown as number;
  },
  clearTimeout: (id) => {
    if (id !== undefined) {
      globalThis.clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
    }
  },
  setInterval: (callback, delay) => {
    const id = globalThis.setInterval(callback, delay);
    unrefTimer(id);
    return id as unknown as number;
  },
  clearInterval: (id) => {
    if (id !== undefined) {
      globalThis.clearInterval(id as unknown as ReturnType<typeof setInterval>);
    }
  },
};
timeoutManager.setTimeoutProvider(unrefTimeoutProvider);

// --- React Native Testing Library cleanup ----------------------------------
//
// RNTL registers its own `afterEach(cleanup)` when its index module is
// imported — but only files that import it get the hook, and the hook's
// position relative to the file's own tests is not something a test author
// controls.
//
// The observable failure is a render from one test still mounted during the
// next, so `screen.queryBy*` matches nodes belonging to a screen that is gone.
// Which assertion then fails depends on the order the tests happen to finish
// in, which is how a suite that "usually" passes ends up intermittently red.
// Registering cleanup here — once, before any test file loads — makes
// isolation a property of the setup rather than of import order.
afterEach(async () => {
  await cleanup();
  // Destroy every screen-harness QueryClient the suite created, *after*
  // cleanup has unmounted its observers. A client left alive keeps a gc
  // timer pending per removed query (5min default, far longer for catalog
  // queries), and a worker that ran screen suites then stayed alive on
  // those timers until jest-worker force-killed it — the baseline "worker
  // process has failed to exit gracefully" warning that
  // `--detectOpenHandles` could not attribute (silent in band mode, a hang
  // on a single screen suite).
  //
  // `clear()` alone is only half of that teardown: it destroys queries
  // (→ their gc timers are cleared) but merely empties the mutation cache,
  // leaving every mutation's gc timer armed — bisected to a single suite
  // hanging for its full 60s mutation `gcTime` after printing its results,
  // with the warning appearing only when a following suite shared the
  // worker. So each mutation is destroyed explicitly first (`destroy()`
  // clears its gc timer), then `clear()` takes the queries. The clients
  // are reached through the registry `src/testing/screen.tsx` owns, so this
  // file need not import the harness (and its `beforeEach`) into suites
  // that never render a screen. Clients a suite created itself are covered
  // by the unref'd provider above: their timers cannot hold the worker
  // open even when a suite's own `clear()` leaves one armed.
  const clients = (
    globalThis as unknown as {
      __openrouterHarnessQueryClients?: {
        clear(): void;
        getMutationCache(): { getAll(): { destroy(): void }[] };
      }[];
    }
  ).__openrouterHarnessQueryClients;
  if (clients) {
    for (const client of clients.splice(0)) {
      for (const mutation of client.getMutationCache().getAll()) {
        mutation.destroy();
      }
      client.clear();
    }
  }
  // The clipboard-secret registry is the other module-singleton timer
  // source: every copy/paste a screen test exercises arms a 60s
  // auto-clear timer (`armTimer` in clipboardSecret.ts), and a suite that
  // ends with a registration live leaves that timer ref'd — the worker
  // then hangs until jest force-exits it ("A worker process has failed
  // to exit gracefully"), and in band mode the orphaned timer fires
  // during a later suite and touches a torn-down environment. Resetting
  // detaches the entries and clears their timers, so no registration
  // (or its timer) leaks across tests or past the suite's last test.
  //
  // Required lazily, inside the hook, rather than imported at the top:
  // an eager import would evaluate clipboardSecret (and its
  // expo-clipboard binding) before the test file's own
  // `jest.mock('expo-clipboard')` registers, and the registry would then
  // hand the suite the wrong clipboard. A runtime require returns the
  // instance the suite itself loaded; for a suite that never loaded it,
  // requiring merely loads and resets an empty registry. The guard is
  // for suites whose environment cannot load the module at all — there
  // no registration can exist, so there is nothing to reset.
  try {
    const clipboardSecret =
      require('./src/lib/storage/clipboardSecret') as typeof import('./src/lib/storage/clipboardSecret');
    clipboardSecret.resetClipboardSecretRegistry();
  } catch {
    // No live registry in this suite; nothing to tear down.
  }
});

// --- Secure storage ---------------------------------------------------------
jest.mock('expo-secure-store', () => {
  const store = new Map<string, string>();
  return {
    __store: store,
    isAvailableAsync: jest.fn(async () => true),
    getItemAsync: jest.fn(async (k: string) => store.get(k) ?? null),
    setItemAsync: jest.fn(async (k: string, v: string) => {
      store.set(k, v);
    }),
    deleteItemAsync: jest.fn(async (k: string) => {
      store.delete(k);
    }),
  };
});

// --- Haptics ----------------------------------------------------------------
jest.mock('expo-haptics', () => ({
  impactAsync: jest.fn(async () => {}),
  notificationAsync: jest.fn(async () => {}),
  selectionAsync: jest.fn(async () => {}),
  ImpactFeedbackStyle: { Light: 'light', Medium: 'medium', Heavy: 'heavy' },
  NotificationFeedbackType: { Success: 'success', Warning: 'warning', Error: 'error' },
}));

// --- Worklets + Reanimated (test env only) ---------------------------------
//
// Hand-written rather than `react-native-reanimated/mock`. That mock `require`s
// the real reanimated source, which in turn `require`s the worklets native
// entrypoint — and that calls `loadUnpackers` against a module which does not
// exist under Jest, so *importing* any component with an animation threw
// before a single assertion ran. Adding exports to a worklets mock just moves
// the failure one module deeper.
//
// What is mocked is the animation *runtime*, not the components: shared values
// hold their value, `withTiming` resolves immediately, and an animated
// component renders as the plain view it wraps. That is the only behaviour a
// screen test can observe anyway — a UI-thread animation has no assertion.
jest.mock('react-native-worklets', () => ({
  __esModule: true,
  default: {},
  RuntimeKind: { UI: 0, JS: 1 },
  createSerializable: (value: unknown) => value,
  createWorkletRuntime: jest.fn(),
  isWorkletFunction: () => false,
  makeShareable: (value: unknown) => value,
  runOnJS: (fn: unknown) => fn,
  runOnUI: (fn: unknown) => fn,
  runOnRuntime: () => undefined,
  // Real shape: the chart scrubber calls this to hand a bucket index back to
  // JS, so it has to actually invoke the callback rather than swallow it.
  scheduleOnRN: (fn: (...a: unknown[]) => unknown, ...args: unknown[]) => fn(...args),
  scheduleOnUI: (fn: unknown) => fn,
  Worklets: {},
  WorkletsModule: {},
}));

// Required lazily through these helpers rather than as top-level imports: a
// top-level `import 'react-native'` in this file runs before Jest installs the
// preset's module registry, and the React Native entry point fails to
// initialise outside a test environment.
const rn = () => require('react-native') as typeof import('react-native');
const reactModule = () => require('react') as typeof import('react');

jest.mock('react-native-reanimated', () => {
  const { View, Text, Image, ScrollView, FlatList, Pressable, TextInput } = rn();
  const React = reactModule();
  // Untyped by design: the alternative is a generic that fights React's
  // `ComponentType` variance, and this file is a test double whose whole job
  // is to be structurally identical to `Animated.*` without the runtime.
  const passthrough = (Component: unknown) => {
    const component = React.forwardRef(
      (
        { children, ...props }: { children?: React.ReactNode } & Record<string, unknown>,
        ref: unknown
      ) =>
        React.createElement(
          Component as React.ComponentType<Record<string, unknown>>,
          {
            ...props,
            ref,
          },
          children
        )
    );
    // Named so `react/display-name` stays satisfied for the double.
    component.displayName = 'PassthroughAnimatedComponent';
    return component;
  };

  const useSharedValue = (initial: number) => {
    const ref = React.useRef({ value: initial });
    // A stable object whose `.value` reads and writes like the real one, so a
    // component that animates to a number still reflects it on the next read.
    return ref.current;
  };
  const noop = () => undefined;

  return {
    __esModule: true,
    // The named exports below re-export React Native's own components rather
    // than wrapping them. Wrapping `View` in a `forwardRef` broke the host
    // hierarchy that `Switch` and `TextInput` hang their touch responders off,
    // so a switch in a test could not be toggled at all. `createAnimatedComponent`
    // is the only thing that genuinely needs replacing.
    default: {
      View,
      Text,
      Image,
      ScrollView,
      createAnimatedComponent: passthrough,
      call: noop,
    },
    View,
    Text,
    ScrollView,
    FlatList,
    Pressable,
    TextInput,
    createAnimatedComponent: passthrough,
    Easing: { out: (fn: unknown) => fn, in: (fn: unknown) => fn, inOut: (fn: unknown) => fn },
    FadeIn: { duration: () => ({}) },
    FadeOut: { duration: () => ({}) },
    useSharedValue,
    // `States.tsx`'s module-level shared skeleton pulse is created outside a
    // component (one refcounted mutable for every outermost pulse), so the
    // mock needs the same factory the real runtime exports.
    makeMutable: (initial: unknown) => ({ value: initial }),
    useAnimatedProps: (factory: () => Record<string, unknown>) => factory(),
    useAnimatedStyle: (factory: () => Record<string, unknown>) => factory(),
    useAnimatedRef: () => React.createRef(),
    useDerivedValue: (factory: () => unknown) => ({ value: factory() }),
    useAnimatedReaction: noop,
    // `GestureDetector` — the charts' scrubber and the swipe rows — binds its
    // JS-side handler through this. Omitted, gesture-handler's module-level
    // `Reanimated` wrapper fails its own capability check, and a chart-bearing
    // screen throws on mount with "Reanimated.useEvent is not a function": no
    // screen test could render a chart at all, which is why the tab suites only
    // ever asserted which queries were sent.
    useEvent: () => ({}),
    withDelay: (_delay: number, value: unknown) => value,
    withRepeat: (value: unknown) => value,
    withSequence: (...values: unknown[]) => values[values.length - 1],
    withSpring: (value: unknown) => value,
    withTiming: (value: unknown) => value,
    cancelAnimation: noop,
    interpolate: (value: number) => value,
    ReduceMotion: { System: 0, Always: 1, Never: 2 },
    runOnJS: (fn: unknown) => fn,
    runOnUI: (fn: unknown) => fn,
    Layout: { LinearTransition: {}, Transition: () => ({}) },
  };
});

// --- expo-router -----------------------------------------------------------
//
// One shared navigation stub for every screen test. Screens reach for
// `useRouter`, `Stack.Screen` and the link component; stubbing it here rather
// than per file is what stops a third hand-rolled variant appearing, and keeps
// "where did this press navigate" answerable through one object.
jest.mock('expo-router', () => {
  const React = require('react');
  const router = {
    push: jest.fn(),
    back: jest.fn(),
    replace: jest.fn(),
    dismiss: jest.fn(),
    canGoBack: jest.fn(() => true),
  };
  /**
   * Route params, settable per test through `setSearchParams` in
   * `src/testing/screen.tsx`.
   *
   * A plain `() => ({})` served every suite until one needed to render a route
   * that reads its own params (`key/[hash]`): its hash is the whole screen, and
   * a stub that cannot answer `useLocalSearchParams()` makes that screen
   * unreachable from a test. The default is still `{}`, so a suite that does
   * not care is unaffected.
   */
  const { getSearchParams } = require('./src/testing/routerParams');
  const { getIsFocused, useIsFocused } = require('./src/testing/routerFocus');
  return {
    router,
    useRouter: () => router,
    useLocalSearchParams: <T>() => getSearchParams() as T,
    // Focus is flippable per test through `setIsFocused` in
    // `src/testing/screen.tsx`; the default is focused (every screen under
    // test is the one on screen), so a suite that does not care is
    // unaffected. The subscribing hook re-renders a mounted screen on a
    // focus flip by itself (no paired poke through an unrelated store).
    useIsFocused,
    // `ManagementGate` calls this on every render, so its absence crashed
    // every suite rendering the gate with "useFocusEffect is not a
    // function". The effect runs only while focused — and re-runs on
    // refocus — rather than being a plain `useEffect(effect, [effect])`:
    // the gate passes a stable `useCallback`, so an identity-only effect
    // would never re-run when the screen regains focus, and the Paste
    // guard's reset (the whole point of the hook there) would be
    // untestable. While blurred the previous run's cleanup fires, as on a
    // real navigation stack.
    useFocusEffect: (effect: () => void | (() => void)) => {
      const focused = getIsFocused();
      React.useEffect(() => (focused ? effect() : undefined), [effect, focused]);
    },
    Link: ({ children }: { children: unknown }) =>
      React.createElement(React.Fragment, null, children),
    Stack: { Screen: () => null },
  };
});

// --- The API module, for screen tests ----------------------------------------
//
// An automock registered here rather than in `src/testing/screen.tsx` because
// `jest.mock` is only reliably hoisted above imports in a **setup** file. In a
// helper module it was hoisted for the helper's own imports but not for the
// test file's, so the screen bound to the real module while the harness's spies
// wrapped the mocked one — the mock was "never called" with no error anywhere.
//
// This is unconditional, so the unit suites that test the real client and
// schemas opt back in with `jest.unmock('@/lib/api/openrouter')` at the top of
// their file, which is why those files carry it explicitly.
//
// The automock is what makes a screen test a screen test: every boundary
// function (`fetchKeyInfo`, `queryAnalytics`, …) becomes a mock that the harness
// drives. It also swallows the module's *pure* helpers, and one of them —
// `analyticsRows`, which unwraps the response envelope — is called by
// `useAnalytics` rather than by a screen. Automocked it returned `undefined`, so
// a screen test rendered a chart with **no rows** however real its fixture was:
// `summarizeRows` totalled nothing, `buildTimeSeries` zero-filled the whole
// window, and an assertion like "the chart shows this total" could never pass.
// The screens' row plumbing was therefore never exercised by the screen tests at
// all, and a screen that read no data looked exactly like a screen that did. The
// pure helpers are restored by reference, which is the rule for anything a
// caller *uses* rather than stubs.
jest.mock('@/lib/api/openrouter', () => {
  const actual = jest.requireActual<typeof import('@/lib/api/openrouter')>('@/lib/api/openrouter');
  const mocked =
    jest.createMockFromModule<typeof import('@/lib/api/openrouter')>('@/lib/api/openrouter');
  mocked.analyticsRows = actual.analyticsRows;
  // Likewise the pure id-validity helpers: the model screen imports
  // `isSafeIdentifier` (and `encodeModelId` is its sibling encoder) rather
  // than stubbing the network boundary, so both are restored by reference.
  mocked.isSafeIdentifier = actual.isSafeIdentifier;
  mocked.encodeModelId = actual.encodeModelId;
  return mocked;
});

// --- Async storage ----------------------------------------------------------
jest.mock('@react-native-async-storage/async-storage', () => {
  const store = new Map<string, string>();
  return {
    __store: store,
    getItem: jest.fn(async (k: string) => store.get(k) ?? null),
    setItem: jest.fn(async (k: string, v: string) => {
      store.set(k, v);
    }),
    removeItem: jest.fn(async (k: string) => {
      store.delete(k);
    }),
    getAllKeys: jest.fn(async () => Array.from(store.keys())),
    multiRemove: jest.fn(async (keys: string[]) => {
      keys.forEach((k) => store.delete(k));
    }),
    clear: jest.fn(async () => {
      store.clear();
    }),
  };
});
