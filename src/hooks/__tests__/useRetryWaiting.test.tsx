/**
 * The `{ waiting, remainingMs }` contract every Retry-After consumer spells
 * into its disabled hint.
 *
 * Connect's button explains a server-imposed wait ("Try again in …") from
 * `remainingMs`; the Settings consumers (account-card Re-verify, the
 * data-&-privacy Refresh button) must be able to do the same instead of
 * leaving a screen-reader user on a dimmed button with a static hint that
 * never mentions the wait. That spelling lives in those screens (pinned by
 * their suites); this suite pins the hook underneath them: a live wait
 * reports a positive, ticking `remainingMs`, an elapsed or absent wait
 * reports exactly zero (so the template is only ever reached while
 * `waiting`), and regaining focus snaps to the real deadline instead of
 * resurrecting the stale pre-blur remainder.
 */

import { act, renderHook } from '@testing-library/react-native';

import { ApiError } from '../../lib/api/errors';
import { formatWaitDuration } from '../../lib/format/dates';
import { useRetryWaiting } from '../useRetryWaiting';

// Focus/activity are mocked behind mutable flags (the
// `appVisibility.test.ts` pattern): the hook's ticking and snap behaviour
// are gated on both, and these tests flip them directly.
let mockTabFocused = true;
let mockAppActive = true;
jest.mock('../useTabWarm', () => ({
  useIsAppActive: () => mockAppActive,
  useTabFocused: () => mockTabFocused,
}));

function retryAfterError(retryAfterUntil: number): ApiError {
  return new ApiError({
    kind: 'unknown',
    message: 'The probe could not finish.',
    remedy: 'Pull to refresh and try again.',
    retryable: true,
    retryAfterUntil,
  });
}

beforeEach(() => {
  jest.useFakeTimers();
  mockTabFocused = true;
  mockAppActive = true;
});

afterEach(() => {
  jest.useRealTimers();
});

describe('useRetryWaiting', () => {
  it('reports no wait for a missing error or an error without a Retry-After deadline', async () => {
    const noDeadline = new ApiError({
      kind: 'unknown',
      message: 'The probe could not finish.',
      remedy: 'Pull to refresh and try again.',
      retryable: true,
    });
    const { result, rerender } = await renderHook(
      ({ error }: { error: ApiError | null }) => useRetryWaiting(error),
      { initialProps: { error: null as ApiError | null } }
    );
    expect(result.current).toEqual({ waiting: false, remainingMs: 0 });

    await act(async () => {
      rerender({ error: noDeadline });
    });
    expect(result.current).toEqual({ waiting: false, remainingMs: 0 });
  });

  it('reports a positive remainingMs a hint can spell while the wait is live', async () => {
    const error = retryAfterError(Date.now() + 90_000);
    const { result } = await renderHook(() => useRetryWaiting(error));

    expect(result.current.waiting).toBe(true);
    expect(result.current.remainingMs).toBeGreaterThan(89_000);
    expect(result.current.remainingMs).toBeLessThanOrEqual(90_000);
    // The exact template the Settings/Connect hints use, fed only by this
    // pair: while `waiting` is true the spelled wait is never empty or "0".
    expect(`Try again in ${formatWaitDuration(result.current.remainingMs)}`).toMatch(
      /^Try again in \S/
    );
  });

  it('reports no wait once the deadline has elapsed', async () => {
    const error = retryAfterError(Date.now() - 1_000);
    const { result } = await renderHook(() => useRetryWaiting(error));

    expect(result.current).toEqual({ waiting: false, remainingMs: 0 });
  });

  it('ticks remainingMs down to zero at the deadline while focused', async () => {
    const error = retryAfterError(Date.now() + 5_000);
    const { result } = await renderHook(() => useRetryWaiting(error));
    expect(result.current.waiting).toBe(true);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(3_000);
    });
    expect(result.current.waiting).toBe(true);
    expect(result.current.remainingMs).toBeGreaterThan(1_000);
    expect(result.current.remainingMs).toBeLessThanOrEqual(2_000);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(3_000);
    });
    expect(result.current).toEqual({ waiting: false, remainingMs: 0 });
  });

  it('does not tick while blurred, and snaps to the real deadline on refocus', async () => {
    mockTabFocused = false;
    const error = retryAfterError(Date.now() + 60_000);
    const { result, rerender } = await renderHook(() => useRetryWaiting(error));
    const seededRemainingMs = result.current.remainingMs;
    expect(seededRemainingMs).toBeGreaterThan(59_000);

    // No timer runs while blurred: 20s pass and the remainder is stale,
    // not silently decremented.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(20_000);
    });
    await act(async () => {
      rerender({});
    });
    expect(result.current.remainingMs).toBe(seededRemainingMs);

    // Refocus snaps recomputed-from-the-deadline in the same render,
    // instead of waiting for the next scheduled wake (up to another
    // minute away at minute cadence) — a hint spelled from the stale
    // value would overstate the wait by the whole blur. The 0ms advance
    // only flushes the render-phase latch update; no timer fires and the
    // fake clock does not move, so landing on ~40s here cannot be a tick.
    mockTabFocused = true;
    await act(async () => {
      rerender({});
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(result.current.waiting).toBe(true);
    expect(result.current.remainingMs).toBeLessThanOrEqual(41_000);
    expect(result.current.remainingMs).toBeGreaterThan(39_000);
  });
});
