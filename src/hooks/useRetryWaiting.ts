/**
 * Whether a server Retry-After deadline is still running, ticking only
 * while the calling screen is focused and the app is active (the
 * `ErrorState` countdown gate), and snapping to the deadline on regaining
 * view instead of waiting for the next scheduled wake.
 *
 * Shared by the Connect button leaf and the Settings screen's leaf
 * consumers (account card, data-&-privacy refresh, pull-to-refresh shell):
 * each caller owns its own tick inside its own subtree, so the per-second
 * final-minute wakes never re-render a whole screen root — and never fire
 * while backgrounded or invisible. The snap latches below are the
 * render-phase `ErrorState` pattern: while hidden no timer runs, so `now`
 * is stale by however long the screen was away — recomputing from the
 * deadline in the same render beats waiting for the next scheduled wake
 * (up to a minute away at minute cadence). Seeded with the mount
 * visibility/deadline, so a mount already focused with this deadline
 * never snaps (the initial state is exact).
 */

import { useEffect, useState } from 'react';

import { retryAfterRemainingMs, type ApiError } from '../lib/api/errors';
import { useIsAppActive, useTabFocused } from './useTabWarm';

export function useRetryWaiting(error: ApiError | null | undefined): {
  waiting: boolean;
  remainingMs: number;
} {
  const tabFocused = useTabFocused();
  const appActive = useIsAppActive();
  const countdownActive = tabFocused && appActive;
  const retryUntil = error?.retryAfterUntil;
  const [now, setNow] = useState(() => Date.now());
  const [prevCountdownActive, setPrevCountdownActive] = useState(countdownActive);
  if (countdownActive !== prevCountdownActive) {
    setPrevCountdownActive(countdownActive);
    if (countdownActive && retryUntil && error) {
      setNow(retryUntil - retryAfterRemainingMs(error));
    }
  }
  const [prevRetryUntil, setPrevRetryUntil] = useState(retryUntil);
  if (retryUntil !== prevRetryUntil) {
    setPrevRetryUntil(retryUntil);
    if (retryUntil && error) setNow(retryUntil - retryAfterRemainingMs(error));
  }
  useEffect(() => {
    if (!error || !retryUntil || !countdownActive) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = (): void => {
      const remaining = retryAfterRemainingMs(error);
      if (remaining <= 0) {
        setNow(Date.now());
        return;
      }
      // Adaptive cadence matching the label's precision: minute boundaries
      // above a minute, then per-second to the deadline.
      const delay =
        remaining > 60_000 ? remaining - (Math.ceil(remaining / 60_000) - 1) * 60_000 : 1000;
      timer = setTimeout(() => {
        setNow(Date.now());
        schedule();
      }, delay);
    };
    schedule();
    return () => {
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [error, retryUntil, countdownActive]);
  const remainingMs = retryUntil ? Math.max(0, retryUntil - now) : 0;
  return { waiting: remainingMs > 0, remainingMs };
}
