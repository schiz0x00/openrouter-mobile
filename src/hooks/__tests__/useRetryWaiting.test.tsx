/** Pins the `{ waiting, remainingMs }` contract Retry-After hints are spelled from. */

import { act, renderHook } from '@testing-library/react-native';

import { ApiError } from '../../lib/api/errors';
import { formatWaitDuration } from '../../lib/format/dates';
import { useRetryWaiting } from '../useRetryWaiting';

// Focus/activity behind mutable flags so tests can flip them directly.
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
    // While `waiting` is true the spelled wait is never empty or "0".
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

    // No timer runs while blurred: 20s pass and the remainder stays stale.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(20_000);
    });
    await act(async () => {
      rerender({});
    });
    expect(result.current.remainingMs).toBe(seededRemainingMs);

    // Refocus snaps to the deadline in the same render; the 0ms advance
    // only flushes the render, so landing on ~40s cannot be a tick.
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
