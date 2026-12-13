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
import { useIsFocused } from 'expo-router';
import { AppState, InteractionManager, Platform } from 'react-native';
import { useEffect, useState, useSyncExternalStore } from 'react';

/** Long enough for the focused tab's first burst of requests to be answered. */
export const WARM_AFTER_MS = 4_000;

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
 * Defaults to `true` outside native tabs and where the router reports no
 * focus state (a stack route is mounted only while on screen), matching
 * `useTabWarm`'s contract.
 */
export function useTabFocused(): boolean {
  const focused = useIsFocused();
  return focused ?? true;
}

/** Maximum deferral of a settled warm-up while interactions are running. */
export const WARM_MAX_DEFERRAL_MS = 3_000;

/**
 * Whether the app itself is in the foreground.
 *
 * Navigation focus (`useTabFocused`) is unchanged by backgrounding the app,
 * so a focused-but-backgrounded screen would keep ticking its clocks and
 * pulsing its skeletons for nobody. Callers AND the two gates together.
 * An unknown native state (`null`) is treated as active: pausing on a
 * transient unknown would freeze a clock that was never actually hidden.
 * Lives here, beside `useIsOnline`, because it is the same class of signal —
 * an external store read through `useSyncExternalStore` — not a freshness
 * concern of any one component.
 */
export function useIsAppActive(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      if (Platform.OS === 'web') {
        if (typeof document === 'undefined') return () => {};
        document.addEventListener('visibilitychange', onChange);
        return () => document.removeEventListener('visibilitychange', onChange);
      }
      const sub = AppState.addEventListener('change', onChange);
      return () => sub.remove();
    },
    () =>
      Platform.OS === 'web'
        ? typeof document === 'undefined' || !document.hidden
        : AppState.currentState !== 'background' && AppState.currentState !== 'inactive',
    () => true
  );
}

/** Online signal from React Query's onlineManager (NetInfo-wired in _layout). */
export function useIsOnline(): boolean {
  return useSyncExternalStore(
    (onChange) => onlineManager.subscribe(onChange),
    () => onlineManager.isOnline(),
    () => true
  );
}

export function useTabWarm(delayMs: number = WARM_AFTER_MS): boolean {
  const focused = useIsFocused();
  // Latched during render: once focused, always warm. A render-phase state
  // update is what React prescribes for state derived from a prop change, and
  // it is applied before the commit, so no frame renders the tab cold.
  const [everFocused, setEverFocused] = useState(focused);
  if (focused && !everFocused) setEverFocused(true);

  const [settled, setSettled] = useState(false);
  useEffect(() => {
    if (everFocused) return;
    let delivered = false;
    let pending = false;
    let maxTimer: ReturnType<typeof setTimeout> | undefined;
    let handle: { cancel: () => void } | undefined;
    const deliver = () => {
      if (delivered) return;
      delivered = true;
      if (maxTimer) clearTimeout(maxTimer);
      setSettled(true);
    };
    const scheduleDeliver = () => {
      handle = InteractionManager.runAfterInteractions(deliver);
      maxTimer = setTimeout(deliver, WARM_MAX_DEFERRAL_MS);
    };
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
    return () => {
      clearTimeout(timer);
      if (maxTimer) clearTimeout(maxTimer);
      handle?.cancel();
      sub?.remove?.();
    };
  }, [everFocused, delayMs]);

  return focused || everFocused || settled;
}
