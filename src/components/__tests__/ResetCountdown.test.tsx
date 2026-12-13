/**
 * `ResetCountdown` pauses its minute tick while its tab is blurred and
 * snaps to the wall clock on refocus — the same contract as
 * `FreshnessNote`, for the same reason: NativeTabs keeps blurred tabs
 * mounted, and a countdown nobody can see should not wake the JS thread.
 */

import { act, render, screen } from '@testing-library/react-native';
import React from 'react';
import { AppState } from 'react-native';

import { ResetCountdown } from '../ResetCountdown';
import { ThemeProvider } from '../../theme/ThemeProvider';

jest.mock('expo-router', () => ({
  useIsFocused: jest.fn(),
}));

// eslint-disable-next-line import/first -- the mock above must register first
import { useIsFocused } from 'expo-router';

const mockUseIsFocused = useIsFocused as jest.MockedFunction<() => boolean>;

/** Noon UTC, so a `daily` reset is exactly twelve hours away. */
const T0 = Date.UTC(2026, 8, 28, 12, 0, 0);
const TWO_HOURS_MS = 2 * 60 * 60 * 1000;

function tree() {
  return (
    <ThemeProvider>
      <ResetCountdown reset="daily" />
    </ThemeProvider>
  );
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(T0);
  mockUseIsFocused.mockReturnValue(true);
});

afterEach(() => {
  jest.useRealTimers();
});

describe('ResetCountdown focus pausing', () => {
  it('does not tick while blurred, and snaps on refocus', async () => {
    const result = await render(tree());
    expect(screen.getByText('Resets in 12h')).toBeTruthy();

    mockUseIsFocused.mockReturnValue(false);
    await result.rerender(tree());
    await act(async () => {
      jest.advanceTimersByTime(TWO_HOURS_MS);
    });
    // Two hours of wall clock passed, but the paused leaf never re-read it.
    expect(screen.getByText('Resets in 12h')).toBeTruthy();

    mockUseIsFocused.mockReturnValue(true);
    await result.rerender(tree());
    // Refocus snaps `now` forward: ten hours remain, not twelve.
    expect(screen.getByText('Resets in 10h')).toBeTruthy();
  });

  it('keeps counting while focused', async () => {
    await render(tree());
    await act(async () => {
      jest.advanceTimersByTime(TWO_HOURS_MS);
    });
    expect(screen.getByText('Resets in 10h')).toBeTruthy();
  });

  it('does not tick while the app is backgrounded, even when focused, and snaps on foreground', async () => {
    // Navigation focus is unchanged by backgrounding, so the app-active gate
    // is the half of the pause contract this pins: a focused countdown must
    // still go quiet when the app itself is not on screen. Kept last in the
    // suite because it replaces `AppState.addEventListener` wholesale.
    const listeners: ((state: string) => void)[] = [];
    const spy = jest.spyOn(AppState, 'addEventListener').mockImplementation(((
      _type: string,
      cb: (s: string) => void
    ) => {
      listeners.push(cb);
      return { remove: jest.fn() };
    }) as never);
    const originalState = AppState.currentState;
    (AppState as { currentState: string | null }).currentState = 'background';
    try {
      await render(tree());
      expect(screen.getByText('Resets in 12h')).toBeTruthy();

      await act(async () => {
        jest.advanceTimersByTime(TWO_HOURS_MS);
      });
      expect(screen.getByText('Resets in 12h')).toBeTruthy();

      (AppState as { currentState: string | null }).currentState = 'active';
      await act(async () => {
        for (const listener of listeners) listener('active');
      });
      expect(screen.getByText('Resets in 10h')).toBeTruthy();
    } finally {
      (AppState as { currentState: string | null }).currentState = originalState as string | null;
      spy.mockRestore();
    }
  });
});
