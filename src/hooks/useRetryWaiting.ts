/**
 * Whether a server Retry-After deadline is still running, ticking only
 * while the calling screen is focused and the app is active (the
 * `ErrorState` countdown gate), and snapping to the deadline on regaining
 * view instead of waiting for the next scheduled wake.
 *
 * One module-level ticker per `retryUntil` deadline, refcounted by its
 * subscribers: the first focused+active subscriber starts the adaptive
 * chain (minute boundaries above a minute, per-second in the final
 * minute), every subscriber reads the shared `now` through
 * `useSyncExternalStore`, and the last unsubscribe clears the timer (and
 * the ticker). A screen mounting several Retry-After consumers over one
 * deadline (Settings' account card + refresh leaves, Connect's button +
 * hint) therefore wakes once per deadline-tick instead of once per
 * consumer, and never while backgrounded or invisible: the chain only
 * runs while at least one focused+active subscriber exists, and regaining
 * view snaps the shared `now` onto the deadline in the subscribe pass
 * instead of waiting for the next scheduled wake (up to a minute away at
 * minute cadence). Seeded with the mount visibility/deadline, so a mount
 * already focused with this deadline never snaps (the initial snapshot is
 * exact).
 */

import { useCallback, useSyncExternalStore } from 'react';

import type { ApiError } from '../lib/api/errors';
import { useIsAppActive, useTabFocused } from './useTabWarm';

/* ------------------------------------------------------- shared ticker -- */

/**
 * The one wake chain for a single `retryAfterUntil` deadline. `now` is the
 * shared snapshot every subscriber reads; it only moves when the chain
 * wakes (or when an active subscriber (re)joins and snaps it — see
 * `subscribeToRetryTicker`), so `getSnapshot` returns a stable primitive
 * between ticks. `activeListeners` are the focused+active subscribers:
 * the chain runs only while at least one exists. The ticker is deleted
 * from the map when its last listener leaves, so elapsed deadlines never
 * accumulate.
 */
interface RetryTicker {
  deadline: number;
  now: number;
  listeners: Set<() => void>;
  activeListeners: Set<() => void>;
  timer: ReturnType<typeof setTimeout> | undefined;
}

const retryTickers = new Map<number, RetryTicker>();

function getOrCreateRetryTicker(deadline: number): RetryTicker {
  let ticker = retryTickers.get(deadline);
  if (!ticker) {
    ticker = {
      deadline,
      now: Date.now(),
      listeners: new Set(),
      activeListeners: new Set(),
      timer: undefined,
    };
    retryTickers.set(deadline, ticker);
  }
  return ticker;
}

function notifyRetryTicker(ticker: RetryTicker): void {
  // Iterate a copy: a listener may unsubscribe (unmount) inside its callback.
  for (const listener of [...ticker.listeners]) listener();
}

function scheduleRetryTicker(ticker: RetryTicker): void {
  if (ticker.timer !== undefined || ticker.activeListeners.size === 0) return;
  const remaining = ticker.deadline - Date.now();
  if (remaining <= 0) return;
  // Adaptive cadence matching the label's precision: minute boundaries
  // above a minute, then per-second to the deadline.
  const delay =
    remaining > 60_000 ? remaining - (Math.ceil(remaining / 60_000) - 1) * 60_000 : 1000;
  ticker.timer = setTimeout(() => {
    ticker.timer = undefined;
    ticker.now = Date.now();
    notifyRetryTicker(ticker);
    scheduleRetryTicker(ticker);
  }, delay);
}

function subscribeToRetryTicker(
  deadline: number | undefined,
  active: boolean,
  listener: () => void
): () => void {
  if (deadline === undefined) return () => undefined;
  const ticker = getOrCreateRetryTicker(deadline);
  ticker.listeners.add(listener);
  if (active) {
    ticker.activeListeners.add(listener);
    // Snap to the deadline on (re)joining active: while no focused+active
    // subscriber existed no timer ran, so `now` is stale by however long
    // the screen was away — recomputing it here (and notifying, the
    // `useTabWarm` attach re-sync precedent) beats waiting for the next
    // scheduled wake. React also re-reads the snapshot right after
    // subscribing, so the joining subscriber itself lands on the snapped
    // value either way.
    const snapped = Date.now();
    if (snapped !== ticker.now) {
      ticker.now = snapped;
      notifyRetryTicker(ticker);
    }
    scheduleRetryTicker(ticker);
  }
  return () => {
    ticker.listeners.delete(listener);
    ticker.activeListeners.delete(listener);
    if (ticker.activeListeners.size === 0 && ticker.timer !== undefined) {
      clearTimeout(ticker.timer);
      ticker.timer = undefined;
    }
    if (ticker.listeners.size === 0 && retryTickers.get(deadline) === ticker) {
      retryTickers.delete(deadline);
    }
  };
}

function getServerRetryDeadlineSnapshot(): number {
  return 0;
}

/**
 * The shared ticking `now` for a `retryAfterUntil` deadline (epoch ms):
 * `0` when there is no deadline. Ticks only while the calling screen is
 * focused and the app is active (per subscriber — see the ticker above),
 * snapping to the deadline on regaining view. `ErrorState` derives its
 * countdown seconds from this instead of running a private timer chain
 * per mounted state.
 */
export function useRetryDeadlineNow(retryUntil: number | undefined): number {
  const tabFocused = useTabFocused();
  const appActive = useIsAppActive();
  const countdownActive = tabFocused && appActive;
  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      subscribeToRetryTicker(retryUntil, countdownActive, onStoreChange),
    [retryUntil, countdownActive]
  );
  const getSnapshot = useCallback(
    () => (retryUntil === undefined ? 0 : getOrCreateRetryTicker(retryUntil).now),
    [retryUntil]
  );
  return useSyncExternalStore(subscribe, getSnapshot, getServerRetryDeadlineSnapshot);
}

export function useRetryWaiting(error: ApiError | null | undefined): {
  waiting: boolean;
  remainingMs: number;
} {
  const retryUntil = error?.retryAfterUntil;
  const now = useRetryDeadlineNow(retryUntil);
  const remainingMs = retryUntil ? Math.max(0, retryUntil - now) : 0;
  return { waiting: remainingMs > 0, remainingMs };
}
