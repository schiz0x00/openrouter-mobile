/**
 * When a tab's queries may start. Native tabs mount all screens at launch,
 * so without this gate every tab's queries fire in the first frame. A tab is
 * *warm* once focused, or once launch settles (`WARM_AFTER_MS`), whichever is
 * first; warmth is never lost. Always `true` outside native tabs (and in
 * tests, where the router mock reports every screen focused).
 *
 * This module also holds the shared `useTabFocused` / `useIsAppActive` /
 * `useIsOnline` external stores: one native subscription per navigation /
 * app, however many consumers (screen roots, query hooks, chart and logo
 * leaves) read them.
 */

import { onlineManager } from '@tanstack/react-query';
import { useIsFocused, useNavigation } from 'expo-router';
import { AppState, InteractionManager, Platform } from 'react-native';
import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';

/** Long enough for the focused tab's first burst of requests to be answered. */
export const WARM_AFTER_MS = 4_000;

/** Maximum deferral of a settled warm-up while interactions are running. */
export const WARM_MAX_DEFERRAL_MS = 3_000;

/** Shared server snapshot for every `useSyncExternalStore` below. */
const getServerSnapshot = (): boolean => true;

/** Iterate a copy: a listener may unsubscribe (unmount) inside its callback. */
function notifyAll(listeners: Set<() => void>): void {
  for (const listener of [...listeners]) listener();
}

/** The slice of a navigation object the shared focus store needs. */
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

/** One focus entry per navigation object, shared by every consumer under it
 * and keyed weakly so it follows the navigation's lifetime. */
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

/** Attach the single focus/blur pair for an entry (first consumer wins) and
 * re-sync against `isFocused()` in case a transition raced the attach. */
function attachTabFocusPair(entry: TabFocusEntry, navigation: TabFocusNavigationLike): void {
  if (entry.unsubscribeFocus || entry.unsubscribeBlur) return;
  const setFocused = (focused: boolean) => () => {
    if (entry.focused === focused) return;
    entry.focused = focused;
    notifyAll(entry.listeners);
  };
  entry.unsubscribeFocus = navigation.addListener?.('focus', setFocused(true));
  entry.unsubscribeBlur = navigation.addListener?.('blur', setFocused(false));
  const nowFocused = navigation.isFocused?.();
  if (nowFocused !== undefined && nowFocused !== entry.focused) {
    entry.focused = nowFocused;
    notifyAll(entry.listeners);
  }
}

function detachTabFocusPair(entry: TabFocusEntry): void {
  entry.unsubscribeFocus?.();
  entry.unsubscribeBlur?.();
  entry.unsubscribeFocus = undefined;
  entry.unsubscribeBlur = undefined;
}

/**
 * Focus fallback when there is no navigation to share (a router stub, or a
 * consumer outside any navigator): read `useIsFocused` directly, defaulting
 * unknown (`null`) to focused. The branch is decided by the module shape,
 * which never changes within a session, so hook order stays constant.
 */
function useFallbackFocused(navigation: TabFocusNavigationLike | null | undefined): boolean {
  let fallbackFocused: boolean | null | undefined;
  if (!navigation) {
    // eslint-disable-next-line react-hooks/rules-of-hooks -- environment-stable branch (see above)
    fallbackFocused = useIsFocused();
  }
  return fallbackFocused ?? true;
}

/**
 * Whether the calling screen's tab is on screen right now (`NativeTabs`
 * keeps every tab mounted, so mounted ≠ visible). Polling hooks gate their
 * interval on this; the warm latch below governs only the first fetch.
 * One shared pair per navigation instead of a pair per call site.
 */
export function useTabFocused(): boolean {
  const navigation = useNavigation?.() as unknown as TabFocusNavigationLike | null | undefined;
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (!navigation?.addListener) return () => undefined;
      const entry = getTabFocusEntry(navigation);
      entry.listeners.add(onChange);
      attachTabFocusPair(entry, navigation);
      return () => {
        entry.listeners.delete(onChange);
        if (entry.listeners.size > 0) return;
        detachTabFocusPair(entry);
      };
    },
    [navigation]
  );
  const getSnapshot = useCallback(
    () => (navigation ? getTabFocusEntry(navigation).focused : true),
    [navigation]
  );
  const sharedFocused = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  const fallbackFocused = useFallbackFocused(navigation);
  return navigation ? sharedFocused : fallbackFocused;
}

/**
 * Whether the app is in the foreground. Navigation focus is unchanged by
 * backgrounding, so callers AND the two gates together. Unknown native state
 * (`null`) counts as active. One native subscription (AppState, or
 * `visibilitychange` on web) behind every consumer, created by the first
 * subscriber and torn down by the last; stable module-level identities so
 * React subscribes once per mount.
 */
const appActiveListeners = new Set<() => void>();
let appActiveNativeSub: { remove: () => void } | undefined;
let appActiveWebListening = false;

const notifyAppActiveListeners = (): void => notifyAll(appActiveListeners);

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
    // Both arms regardless of platform at teardown: a test (or HMR swap)
    // can flip `Platform.OS` between subscribe and cleanup.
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

export function useIsAppActive(): boolean {
  return useSyncExternalStore(subscribeAppActive, getAppActiveSnapshot, getServerSnapshot);
}

/** Online signal from React Query's onlineManager (NetInfo-wired in _layout).
 * Stable module identities, so consumers subscribe once per mount. */
function subscribeOnline(onChange: () => void): () => void {
  return onlineManager.subscribe(onChange);
}

function getOnlineSnapshot(): boolean {
  return onlineManager.isOnline();
}

export function useIsOnline(): boolean {
  return useSyncExternalStore(subscribeOnline, getOnlineSnapshot, getServerSnapshot);
}

/** One tab's warm latch per `useTabWarm` instance: `warm` only flips
 * false → true; `started` guards the one-time attach of both warm paths. */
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
  detachTabFocusPair(entry);
}

/** Flip the latch and notify — only on the false → true transition, after
 * which the settled timer and focus registration are released. */
function latchTabWarm(store: TabWarmStore): void {
  if (store.warm) return;
  store.warm = true;
  store.cleanupSettled?.();
  detachTabWarmFocus(store);
  notifyAll(store.listeners);
}

/** Start the two warm paths once: first focus under this navigation, and the
 * settled deadline with its AppState/InteractionManager deferral. */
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
    attachTabFocusPair(entry, navigation);
    // Already focused (at attach, or flipped by the re-sync): latch now and
    // never arm the settled path.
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
    // flush on the next 'active' transition.
    const appState = AppState.currentState as string | null | undefined;
    if (appState !== 'background' && appState !== 'inactive') scheduleDeliver();
    else pending = true;
  }, delayMs);
  const sub = AppState.addEventListener('change', (state) => {
    if (state === 'active' && pending && !delivered) scheduleDeliver();
  });
  // One idempotent teardown shared by `deliver`, the latch, and the final
  // unsubscribe, so delivery releases the AppState subscription at once.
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
  // Born warm when the tab is already focused; the snapshot never goes back.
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
  // eslint-disable-next-line react-hooks/refs -- lazy-init: created once, never reassigned
  const store = storeRef.current;

  const subscribe = useCallback(
    (onChange: () => void) => {
      store.listeners.add(onChange);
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
  const warm = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  const fallbackFocused = useFallbackFocused(navigation);

  // Persist the fallback latch after commit, so a later blur cannot un-warm.
  // (`useFallbackFocused` defaults unknown to `true`, matching `!== false`.)
  useEffect(() => {
    if (!navigation && fallbackFocused) latchTabWarm(store);
  }, [navigation, fallbackFocused, store]);

  return navigation ? warm : warm || fallbackFocused;
}
