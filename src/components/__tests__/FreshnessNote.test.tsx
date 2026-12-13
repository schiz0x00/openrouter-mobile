/**
 * `FreshnessNote`'s two production-pass behaviours:
 *
 *   - the 30s tick **pauses while the tab is blurred** (NativeTabs keeps
 *     every tab mounted, so an unconditional interval re-rendered a leaf
 *     nobody could see, on the same boundary as the analytics poll burst),
 *     and snaps to the wall clock on refocus;
 *   - tapping the line toggles relative ↔ absolute time, suffix included.
 *
 * Focus is controllable here because this file mocks `expo-router`'s
 * `useIsFocused` — the component's only router dependency.
 */

import { act, fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';

import { FreshnessNote } from '../FreshnessNote';
import { ThemeProvider } from '../../theme/ThemeProvider';

jest.mock('expo-router', () => ({
  useIsFocused: jest.fn(),
}));

// eslint-disable-next-line import/first -- the mock above must register first
import { useIsFocused } from 'expo-router';

const mockUseIsFocused = useIsFocused as jest.MockedFunction<() => boolean>;

const T0 = 1_790_000_000_000;
const TWO_MINUTES_AGO = T0 - 120_000;

function tree() {
  return (
    <ThemeProvider>
      <FreshnessNote timestamp={TWO_MINUTES_AGO} suffix=" · Last 7 days" />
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

describe('FreshnessNote focus pausing', () => {
  it('does not tick while blurred, and snaps to now on refocus', async () => {
    const result = await render(tree());
    const before = screen.getByText(/Updated .*ago · Last 7 days/);
    const beforeText = before.props.children as string;

    // Blur the tab: the interval must be gone, so three minutes (six ticks)
    // of wall-clock time change nothing on screen.
    mockUseIsFocused.mockReturnValue(false);
    await result.rerender(tree());
    await act(async () => {
      jest.advanceTimersByTime(180_000);
    });
    expect(screen.getByText(/Updated .*ago · Last 7 days/).props.children).toBe(beforeText);

    // Refocus: the effect snaps `now` to the wall clock immediately — the
    // line now reads five minutes ago, not the two it showed when blurred.
    mockUseIsFocused.mockReturnValue(true);
    await result.rerender(tree());
    const after = screen.getByText(/Updated .*ago · Last 7 days/).props.children as string;
    expect(after).not.toBe(beforeText);
    expect(after).toContain('5 minutes ago');
  });

  it('keeps ticking while focused', async () => {
    await render(tree());
    const before = screen.getByText(/Updated .*ago · Last 7 days/).props.children as string;
    await act(async () => {
      jest.advanceTimersByTime(30_000);
    });
    // One tick may or may not cross a minute boundary; advancing past two
    // more ticks must move the line.
    await act(async () => {
      jest.advanceTimersByTime(60_000);
    });
    const after = screen.getByText(/Updated .*ago · Last 7 days/).props.children as string;
    expect(after).not.toBe(before);
  });
});

describe('FreshnessNote absolute toggle', () => {
  it('toggles between relative and absolute time, keeping the suffix', async () => {
    await render(tree());
    const relative = screen.getByText(/Updated .*ago · Last 7 days/).props.children as string;
    expect(relative).toContain('ago');

    await fireEvent.press(screen.getByRole('button'));
    const absolute = screen.queryByText(/ago · Last 7 days/);
    expect(absolute).toBeNull();
    const absoluteText = screen.getByText(/Updated .*Last 7 days/).props.children as string;
    expect(absoluteText).not.toBe(relative);
    expect(absoluteText).toContain('Last 7 days');
    // The toggle control announces the way back.
    expect(screen.getByRole('button').props.accessibilityLabel).toContain('Show relative time');

    await fireEvent.press(screen.getByRole('button'));
    expect(screen.getByText(/Updated .*ago · Last 7 days/).props.children).toBe(relative);
  });

  it('renders no toggle before anything has loaded', async () => {
    await render(
      <ThemeProvider>
        <FreshnessNote timestamp={null} suffix="" />
      </ThemeProvider>
    );
    expect(screen.getByText('Not loaded yet')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });
});
