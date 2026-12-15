/**
 * Shared ticking `now` for Retry-After deadlines. One module-level ticker
 * per deadline, refcounted by its subscribers: the first focused+active
 * subscriber starts an adaptive wake chain (minute boundaries above a
 * minute, per-second in the final minute), and the last unsubscribe clears
 * it. So several consumers over one deadline wake once per tick, never
 * while backgrounded or invisible, and regaining view snaps `now` onto
 * the deadline instead of waiting for the next scheduled wake.
 */

import { useCallback, useSyncExternalStore } from 'react';

import type { ApiError } from '../lib/api/errors';
import { useIsAppActive, useTabFocused } from './useTabWarm';

interface RetryTicker {
  deadline: number;
  now: number;
  listeners: Set<() => void>;
  /** Focused+active subscribers: the chain runs only while one exists. */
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
  // Iterate a copy: a listener may unsubscribe inside its callback.
  for (const listener of [...ticker.listeners]) listener();
}

function scheduleRetryTicker(ticker: RetryTicker): void {
  if (ticker.timer !== undefined || ticker.activeListeners.size === 0) return;
  const remaining = ticker.deadline - Date.now();
  if (remaining <= 0) return;
  // Adaptive cadence matching the label's precision.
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
    // Snap on (re)joining active: while no focused+active subscriber
    // existed no timer ran, so `now` is stale by the time away.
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
 * The shared ticking `now` for a deadline (epoch ms), `0` when there is
 * none. Ticks only while the caller is focused and the app is active.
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
