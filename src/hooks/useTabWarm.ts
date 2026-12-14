/**
 * When a tab's queries may start.
 *
 * Native tabs mount all five screens at launch, so every tab's queries used
 * to fire in the first frame: thirteen requests on a cold start, including
 * the megabyte model catalog, all contending on one radio with the six the
 * Overview actually needs to put a balance on screen. A tab the user is not
 * looking at does not need its data yet.
 *
 * A tab is *warm* once it has been focused, or once the launch has had a
 * moment to settle (`WARM_AFTER_MS`), whichever comes first — so a blurred
 * tab still pre-reads its data a few seconds in, and opening it later finds
 * rows rather than a skeleton. Warmth is never lost: a query that has started
 * keeps its cache and its cadence when the tab is blurred again.
 *
 * Returns `true` outside native tabs (a stack route is only mounted while it
 * is on screen, so it is always warm), and in tests, where the router mock
 * reports every screen focused.
 */

import { onlineManager } from '@tanstack/react-query';
import { useIsFocused, useNavigation } from 'expo-router';
import { AppState, InteractionManager, Platform } from 'react-native';
import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';

/** Long enough for the focused tab's first burst of requests to be answered. */
export const WARM_AFTER_MS = 4_000;

/**
 * The slice of a navigation object the shared focus store below needs.
 * `useNavigation?.()` is the connect-screen precedent: the cast keeps the
 * store tolerant of partial fakes (and of the absent hook in router stubs).
 */
interface TabFocusNavigationLike {
  isFocused?: () => boolean;
  addListener?: (event: 'focus' | 'blur', handler: () => void) => () => void;
}

interface TabFocusEntry {
  focused: boolean;
  listeners: Set<() => void>;
  unsubscribeFocus: (() => void) | undefined;
  unsubscribeBlur: (() => void) | undefined;
}

/**
 * One focus entry per navigation object, shared by every `useTabFocused`
 * consumer under that navigation: the screen roots and query hooks, the
 * chart leaves, and every `VendorLogo` on the screen. Keyed weakly so an
 * entry follows its navigation's lifetime.
 */
const tabFocusEntries = new WeakMap<object, TabFocusEntry>();

function getTabFocusEntry(navigation: TabFocusNavigationLike): TabFocusEntry {
  let entry = tabFocusEntries.get(navigation);
  if (!entry) {
    entry = {
      focused: navigation.isFocused?.() ?? true,
      listeners: new Set(),
      unsubscribeFocus: undefined,
      unsubscribeBlur: undefined,
    };
    tabFocusEntries.set(navigation, entry);
  }
  return entry;
}

function notifyTabFocusEntry(entry: TabFocusEntry): void {
  // Iterate a copy: a listener may unsubscribe (unmount) inside its callback.
  for (const listener of [...entry.listeners]) listener();
}

function getServerTabFocusSnapshot(): boolean {
  return true;
}

/**
 * Whether the calling screen's tab is the one on screen right now.
 *
 * `NativeTabs` keeps every tab mounted for the whole session, so "mounted"
 * says nothing about "visible": without this gate each blurred tab's
 * `refetchInterval` polls forever (~19 requests/min across five tabs on a
 * management session) and re-parses payloads on the JS thread while the user
 * scrolls another tab. Polling hooks gate their interval on this; the warm
 * latch below still governs only the *first* fetch.
 *
 * Backed by one shared external store per navigation (the `useIsOnline` /
 * `useIsAppActive` pattern above), not a per-instance `useIsFocused`: each
 * old call registered its own focus/blur listener pair on the screen's
 * navigation, so a list's worth of `VendorLogo` leaves (and chart leaves)
 * fanned dozens of subscriptions out on every tab switch. Now the first
 * consumer under a navigation attaches the single pair and the rest join
 * its listener set; semantics are unchanged (the nearest screen's focus),
 * which is why the store is keyed by navigation rather than one global
 * boolean — a blurred tab must still read `false` while a sibling reads
 * `true`.
 *
 * Defaults to `true` outside native tabs and where the router reports no
 * focus state (a stack route is mounted only while on screen), matching
 * `useTabWarm`'s contract.
 */
export function useTabFocused(): boolean {
  const navigation = useNavigation?.() as unknown as TabFocusNavigationLike | null | undefined;
  // Stable per navigation identity, so React subscribes once per mount
  // instead of re-subscribing on every render (the `useIsOnline` rule). The
  // first consumer under a navigation attaches the single focus/blur pair;
  // later consumers only join the entry's listener set, and the pair comes
  // off when the last consumer leaves.
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (!navigation?.addListener) return () => undefined;
      const entry = getTabFocusEntry(navigation);
      entry.listeners.add(onChange);
      if (!entry.unsubscribeFocus && !entry.unsubscribeBlur) {
        const setFocused = (focused: boolean) => () => {
          if (entry.focused === focused) return;
          entry.focused = focused;
          notifyTabFocusEntry(entry);
        };
        entry.unsubscribeFocus = navigation.addListener('focus', setFocused(true));
        entry.unsubscribeBlur = navigation.addListener('blur', setFocused(false));
        // Re-sync on attach: a transition between the first render and this
        // subscription would otherwise be missed until the next one.
        const nowFocused = navigation.isFocused?.();
        if (nowFocused !== undefined && nowFocused !== entry.focused) {
          entry.focused = nowFocused;
          notifyTabFocusEntry(entry);
        }
      }
      return () => {
        entry.listeners.delete(onChange);
        if (entry.listeners.size > 0) return;
        entry.unsubscribeFocus?.();
        entry.unsubscribeBlur?.();
        entry.unsubscribeFocus = undefined;
        entry.unsubscribeBlur = undefined;
      };
    },
    [navigation]
  );
  const getSnapshot = useCallback(
    () => (navigation ? getTabFocusEntry(navigation).focused : true),
    [navigation]
  );
  const sharedFocused = useSyncExternalStore(subscribe, getSnapshot, getServerTabFocusSnapshot);
  let fallbackFocused: boolean | null | undefined;
  if (!navigation) {
    // No navigation to share (a router stub, or a consumer outside any
    // navigator): read the per-instance hook directly, as before. The
    // branch is decided by the module shape, which never changes within a
    // session, so hook order is constant per session even though it
    // differs between the app and the stubs.
    // eslint-disable-next-line react-hooks/rules-of-hooks -- environment-stable branch (see above)
    fallbackFocused = useIsFocused();
  }
  return navigation ? sharedFocused : (fallbackFocused ?? true);
}

/** Maximum deferral of a settled warm-up while interactions are running. */
export const WARM_MAX_DEFERRAL_MS = 3_000;

/**
 * Whether the app itself is in the foreground (`useIsAppActive`, below).
 *
 * Navigation focus (`useTabFocused`) is unchanged by backgrounding the app,
 * so a focused-but-backgrounded screen would keep ticking its clocks and
 * pulsing its skeletons for nobody. Callers AND the two gates together.
 * An unknown native state (`null`) is treated as active: pausing on a
 * transient unknown would freeze a clock that was never actually hidden.
 * Lives here, beside `useIsOnline`, because it is the same class of signal —
 * an external store read through `useSyncExternalStore` — not a freshness
 * concern of any one component.
 *
 * One native subscription behind every `useIsAppActive` consumer:
 *
 * The per-instance form registered a fresh `AppState` listener for every
 * mounted `SkeletonPulse`, `RefreshLine`, `FreshnessNote` and per-key-row
 * `ResetCountdown` — dozens of JS listeners for one native event, fanned out
 * precisely during the foreground verify+refetch burst. This module-level
 * store mirrors `onlineManager.subscribe`: a single underlying listener
 * (AppState on native, `visibilitychange` on web) created by the first
 * subscriber, torn down when the last one leaves, notifying a listener set.
 * The subscribe/getSnapshot functions are stable module identities, so React
 * subscribes once per mount instead of re-subscribing on every render.
 */
const appActiveListeners = new Set<() => void>();
let appActiveNativeSub: { remove: () => void } | undefined;
let appActiveWebListening = false;

function notifyAppActiveListeners(): void {
  // Iterate a copy: a listener may unsubscribe (unmount) inside its callback.
  for (const listener of [...appActiveListeners]) listener();
}

function subscribeAppActive(onChange: () => void): () => void {
  appActiveListeners.add(onChange);
  if (Platform.OS === 'web') {
    if (!appActiveWebListening && typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', notifyAppActiveListeners);
      appActiveWebListening = true;
    }
  } else if (!appActiveNativeSub) {
    appActiveNativeSub = AppState.addEventListener('change', notifyAppActiveListeners);
  }
  return () => {
    appActiveListeners.delete(onChange);
    if (appActiveListeners.size > 0) return;
    // Handle both arms regardless of the platform at teardown time: a test
    // (or an HMR swap) can flip `Platform.OS` between subscribe and cleanup.
    if (appActiveWebListening && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', notifyAppActiveListeners);
    }
    appActiveWebListening = false;
    appActiveNativeSub?.remove();
    appActiveNativeSub = undefined;
  };
}

function getAppActiveSnapshot(): boolean {
  return Platform.OS === 'web'
    ? typeof document === 'undefined' || !document.hidden
    : AppState.currentState !== 'background' && AppState.currentState !== 'inactive';
}

function getServerAppActiveSnapshot(): boolean {
  return true;
}

export function useIsAppActive(): boolean {
  return useSyncExternalStore(subscribeAppActive, getAppActiveSnapshot, getServerAppActiveSnapshot);
}

/**
 * Online signal from React Query's onlineManager (NetInfo-wired in _layout).
 *
 * Same stable-identity rule as the app-active store above: module-level
 * subscribe/getSnapshot functions, so React subscribes once per mount.
 * Inline closures here re-subscribed *every* consumer — both screen roots,
 * both FreshnessNotes, every VendorLogo — on every render, tearing down and
 * re-adding the onlineManager listener each poll/focus flip.
 */
function subscribeOnline(onChange: () => void): () => void {
  return onlineManager.subscribe(onChange);
}

function getOnlineSnapshot(): boolean {
  return onlineManager.isOnline();
}

function getServerOnlineSnapshot(): boolean {
  return true;
}

export function useIsOnline(): boolean {
  return useSyncExternalStore(subscribeOnline, getOnlineSnapshot, getServerOnlineSnapshot);
}

/**
 * One tab's warm latch, held per `useTabWarm` instance. `warm` only ever
 * flips false → true; `started` guards the one-time attach of the focus and
 * settled paths, and the teardown fields let the latch (and the final
 * unsubscribe) release both exactly once.
 */
interface TabWarmStore {
  warm: boolean;
  listeners: Set<() => void>;
  started: boolean;
  focusEntry: TabFocusEntry | undefined;
  focusCheck: (() => void) | undefined;
  cleanupSettled: (() => void) | undefined;
}

function detachTabWarmFocus(store: TabWarmStore): void {
  const entry = store.focusEntry;
  const focusCheck = store.focusCheck;
  store.focusEntry = undefined;
  store.focusCheck = undefined;
  if (!entry || !focusCheck) return;
  entry.listeners.delete(focusCheck);
  if (entry.listeners.size > 0) return;
  entry.unsubscribeFocus?.();
  entry.unsubscribeBlur?.();
  entry.unsubscribeFocus = undefined;
  entry.unsubscribeBlur = undefined;
}

/**
 * Flip the latch and notify — only on the false → true transition. After
 * that the snapshot never changes again, so React bails consumers out via
 * `Object.is` and later focus flips cost no render. Warmth is terminal, so
 * the settled timer and the focus registration are released here (the old
 * effect cleanup on `everFocused`, now immediate); both teardowns are
 * idempotent, so the final unsubscribe remains a no-op for them.
 */
function latchTabWarm(store: TabWarmStore): void {
  if (store.warm) return;
  store.warm = true;
  store.cleanupSettled?.();
  detachTabWarmFocus(store);
  // Iterate a copy: a listener may unsubscribe (unmount) inside its callback.
  for (const listener of [...store.listeners]) listener();
}

/**
 * Start the two warm paths once: the first focus under this navigation, and
 * the settled deadline with its AppState/InteractionManager deferral. The
 * focus path joins the shared per-navigation entry above rather than
 * registering its own listener pair — one pair per navigation however many
 * warm (and focused) consumers it carries.
 */
function startTabWarm(
  store: TabWarmStore,
  navigation: TabFocusNavigationLike | null | undefined,
  delayMs: number
): void {
  if (navigation?.addListener) {
    const entry = getTabFocusEntry(navigation);
    const focusCheck = () => {
      if (entry.focused) latchTabWarm(store);
    };
    store.focusEntry = entry;
    store.focusCheck = focusCheck;
    entry.listeners.add(focusCheck);
    if (!entry.unsubscribeFocus && !entry.unsubscribeBlur) {
      const setFocused = (focused: boolean) => () => {
        if (entry.focused === focused) return;
        entry.focused = focused;
        notifyTabFocusEntry(entry);
      };
      entry.unsubscribeFocus = navigation.addListener('focus', setFocused(true));
      entry.unsubscribeBlur = navigation.addListener('blur', setFocused(false));
      // Re-sync on attach: a transition between the first render and this
      // subscription would otherwise be missed until the next one.
      const nowFocused = navigation.isFocused?.();
      if (nowFocused !== undefined && nowFocused !== entry.focused) {
        entry.focused = nowFocused;
        notifyTabFocusEntry(entry);
      }
    }
    // Already focused (at attach, or flipped by the re-sync just above):
    // latch now and never arm the settled path. The latch releases the
    // focus registration again, so this costs no lingering listener.
    if (entry.focused) {
      latchTabWarm(store);
      return;
    }
  }

  let delivered = false;
  let pending = false;
  let cleanedUp = false;
  let maxTimer: ReturnType<typeof setTimeout> | undefined;
  let handle: { cancel: () => void } | undefined;
  const timer = setTimeout(() => {
    // Defer-not-drop: if backgrounded at the deadline, hold pending and
    // flush on the next 'active' transition (a plain return would
    // permanently un-warm this tab).
    const appState = AppState.currentState as string | null | undefined;
    if (appState !== 'background' && appState !== 'inactive') scheduleDeliver();
    else pending = true;
  }, delayMs);
  const sub = AppState.addEventListener('change', (state) => {
    if (state === 'active' && pending && !delivered) scheduleDeliver();
  });
  // One idempotent teardown shared by `deliver`, the latch, and the final
  // unsubscribe. Settling a never-focused tab used to leave its AppState
  // subscription registered for the whole session (the effect deps never
  // changed, so cleanup never ran), checking dead flags on every
  // transition; delivery now tears down immediately, and the later
  // unsubscribe is a no-op. Function declarations so the timer/subscription
  // above can reference `scheduleDeliver`/`deliver` before their definitions.
  function cleanup() {
    if (cleanedUp) return;
    cleanedUp = true;
    clearTimeout(timer);
    if (maxTimer) clearTimeout(maxTimer);
    handle?.cancel();
    sub.remove();
  }
  function deliver() {
    if (delivered) return;
    delivered = true;
    cleanup();
    latchTabWarm(store);
  }
  function scheduleDeliver() {
    handle = InteractionManager.runAfterInteractions(deliver);
    maxTimer = setTimeout(deliver, WARM_MAX_DEFERRAL_MS);
  }
  store.cleanupSettled = cleanup;
}

function teardownTabWarmStore(store: TabWarmStore): void {
  store.cleanupSettled?.();
  store.cleanupSettled = undefined;
  detachTabWarmFocus(store);
  store.started = false;
}

export function useTabWarm(delayMs: number = WARM_AFTER_MS): boolean {
  const navigation = useNavigation?.() as unknown as TabFocusNavigationLike | null | undefined;
  // The per-instance latched store. Born warm when the tab is already
  // focused — the `focused || everFocused` semantics at mount, with no
  // render-phase latch: the snapshot below simply never goes back.
  const storeRef = useRef<TabWarmStore | null>(null);
  if (storeRef.current === null) {
    storeRef.current = {
      warm: navigation ? getTabFocusEntry(navigation).focused : false,
      listeners: new Set(),
      started: false,
      focusEntry: undefined,
      focusCheck: undefined,
      cleanupSettled: undefined,
    };
  }
  // eslint-disable-next-line react-hooks/refs -- the lazy-init pattern above: the store is created once and never reassigned, so reading it back here always yields that same identity (it only ever reads the latch's own fields, never drives render output beyond the boolean snapshot)
  const store = storeRef.current;

  const subscribe = useCallback(
    (onChange: () => void) => {
      store.listeners.add(onChange);
      // Attach once (and never once warm): subscribe starts the focus and
      // settled paths; either flips the latch and notifies only then.
      if (!store.started && !store.warm) {
        store.started = true;
        startTabWarm(store, navigation, delayMs);
      }
      return () => {
        store.listeners.delete(onChange);
        if (store.listeners.size > 0) return;
        teardownTabWarmStore(store);
      };
    },
    [navigation, delayMs, store]
  );
  const getSnapshot = useCallback(() => store.warm, [store]);
  const warm = useSyncExternalStore(subscribe, getSnapshot, getServerTabFocusSnapshot);

  let fallbackFocused: boolean | null | undefined;
  if (!navigation) {
    // No navigation to share (a router stub, or a consumer outside any
    // navigator): read the per-instance hook directly, as `useTabFocused`
    // above does. The branch is decided by the module shape, which never
    // changes within a session, so hook order is constant per session even
    // though it differs between the app and the stubs. Production always
    // has a navigation, so this path never calls `useIsFocused`.
    // eslint-disable-next-line react-hooks/rules-of-hooks -- environment-stable branch (see above)
    fallbackFocused = useIsFocused();
  }
  // Persist the fallback latch after commit: a focused first frame reads
  // warm via the return below, and this flips the store so a later blur
  // cannot un-warm it.
  useEffect(() => {
    if (!navigation && fallbackFocused !== false) latchTabWarm(store);
  }, [navigation, fallbackFocused, store]);

  return navigation ? warm : warm || (fallbackFocused ?? true);
}
