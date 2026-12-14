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
import { AccessibilityInfo, Platform } from 'react-native';

import { FreshnessNote } from '../FreshnessNote';
import { ApiError } from '../../lib/api/errors';
import { ThemeProvider } from '../../theme/ThemeProvider';

jest.mock('expo-router', () => ({
  useIsFocused: jest.fn(),
}));

// eslint-disable-next-line import/first -- the mock above must register first
import { useIsFocused } from 'expo-router';

const mockUseIsFocused = useIsFocused as jest.MockedFunction<() => boolean>;

const T0 = 1_790_000_000_000;
const TWO_MINUTES_AGO = T0 - 120_000;

function tree(error: ApiError | null = null) {
  return (
    <ThemeProvider>
      <FreshnessNote timestamp={TWO_MINUTES_AGO} suffix=" · Last 7 days" error={error} />
    </ThemeProvider>
  );
}

// `Pressable`'s style reaches the test renderer either still a function or
// already resolved to an array/object, depending on the platform build —
// flatten any of those shapes into one mutable record.
function flattenStyle(style: unknown): Record<string, unknown> {
  if (Array.isArray(style)) {
    return style.reduce<Record<string, unknown>>(
      (acc, part) => ({ ...acc, ...flattenStyle(part) }),
      {}
    );
  }
  if (typeof style === 'function') {
    return flattenStyle(
      (style as (s: Record<string, unknown>) => unknown)({ pressed: false, focused: false })
    );
  }
  return style && typeof style === 'object' ? (style as Record<string, unknown>) : {};
}

const offlineError = new ApiError({ kind: 'offline', message: 'You are offline.' });
const refreshFailedError = new ApiError({ kind: 'server', message: 'The server failed.' });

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
    // Label-in-name: the accessible name is the visible string in both
    // forms; the action rides in the hint, never the hidden opposite form.
    expect(screen.getByRole('button').props.accessibilityLabel).toBe(relative);
    // Plain-words hint: "Show the exact time", never the relative/absolute
    // jargon a screen-reader user has to decode on every data-age screen.
    expect(screen.getByRole('button').props.accessibilityHint).toBe('Show the exact time');

    await fireEvent.press(screen.getByRole('button'));
    const absolute = screen.queryByText(/ago · Last 7 days/);
    expect(absolute).toBeNull();
    const absoluteText = screen.getByText(/Updated .*Last 7 days/).props.children as string;
    expect(absoluteText).not.toBe(relative);
    expect(absoluteText).toContain('Last 7 days');
    expect(screen.getByRole('button').props.accessibilityLabel).toBe(absoluteText);
    expect(screen.getByRole('button').props.accessibilityHint).toBe('Show how long ago');

    await fireEvent.press(screen.getByRole('button'));
    expect(screen.getByText(/Updated .*ago · Last 7 days/).props.children).toBe(relative);
    expect(screen.getByRole('button').props.accessibilityLabel).toBe(relative);
  });

  it('announces the newly-shown form on toggle, instead of swapping silently', async () => {
    // The label swap alone fires nothing on VoiceOver/TalkBack: without the
    // announcement a screen-reader user double-taps, hears no change, and
    // must swipe away and back to discover the new form was spoken nowhere.
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    // The preset's announce mock keeps file-wide history (the toggle test
    // above presses without a spy installed); start this assertion clean.
    announceSpy.mockClear();
    try {
      await render(tree());
      const relative = screen.getByText(/Updated .*ago · Last 7 days/).props.children as string;
      expect(announceSpy).not.toHaveBeenCalled();

      await fireEvent.press(screen.getByRole('button'));
      const absoluteText = screen.getByText(/Updated .*Last 7 days/).props.children as string;
      expect(announceSpy).toHaveBeenCalledTimes(1);
      expect(announceSpy).toHaveBeenLastCalledWith(absoluteText);

      await fireEvent.press(screen.getByRole('button'));
      expect(screen.getByText(/Updated .*ago · Last 7 days/).props.children).toBe(relative);
      expect(announceSpy).toHaveBeenCalledTimes(2);
      expect(announceSpy).toHaveBeenLastCalledWith(relative);
    } finally {
      announceSpy.mockRestore();
    }
  });

  it('folds the toggle action into the web label, where RNW drops the hint', async () => {
    const originalOS = Platform.OS;
    (Platform as { OS: string }).OS = 'web';
    try {
      await render(tree());
      const relative = screen.getByText(/Updated .*ago · Last 7 days/).props.children as string;
      const button = screen.getByRole('button');
      // The visible text stays the label's prefix (label-in-name); the
      // action is appended because the hint never reaches web AT.
      expect(button.props.accessibilityLabel).toBe(`${relative}, show exact time`);
      expect(button.props.accessibilityHint).toBeUndefined();

      await fireEvent.press(button);
      const absoluteText = screen.getByText(/Updated .*Last 7 days/).props.children as string;
      expect(screen.getByRole('button').props.accessibilityLabel).toBe(
        `${absoluteText}, show how long ago`
      );
      expect(screen.getByRole('button').props.accessibilityHint).toBeUndefined();
    } finally {
      (Platform as { OS: string }).OS = originalOS;
    }
  });

  it('does not dim with press opacity (the tertiary footnote would drop below contrast)', async () => {
    await render(tree());
    const flatten = (style: unknown): Record<string, unknown> => {
      if (Array.isArray(style)) {
        return style.reduce<Record<string, unknown>>(
          (acc, part) => ({ ...acc, ...flatten(part) }),
          {}
        );
      }
      if (typeof style === 'function') {
        return flatten(
          (style as (s: Record<string, unknown>) => unknown)({ pressed: true, focused: false })
        );
      }
      return style && typeof style === 'object' ? (style as Record<string, unknown>) : {};
    };
    expect(flatten(screen.getByRole('button').props.style).opacity).toBeUndefined();

    // The responder events a real touch drives through Pressability, which
    // flips the Pressable into its pressed state (same pattern as Button).
    const touchEvent = {
      persist: () => {},
      stopPropagation: () => {},
      preventDefault: () => {},
      nativeEvent: {
        timestamp: 1,
        locationX: 10,
        locationY: 10,
        pageX: 10,
        pageY: 10,
        target: 1,
        touches: [],
        changedTouches: [],
      },
    };
    await fireEvent(screen.getByRole('button'), 'responderGrant', touchEvent);
    expect(flatten(screen.getByRole('button').props.style).opacity).toBeUndefined();
  });

  it('gives the toggle a 44pt target via hitSlop on native', async () => {
    await render(tree());
    const button = screen.getByRole('button');
    // Native: the 13pt hitSlop lifts the 18pt line box to 44pt, and no real
    // `minHeight` is added to the line's rhythm.
    expect(button.props.hitSlop).toBe(13);
    expect(flattenStyle(button.props.style).minHeight).toBeUndefined();
  });

  it('gives the toggle a real 44pt box on web, where hitSlop does not expand the DOM hit area', async () => {
    const originalOS = Platform.OS;
    (Platform as { OS: string }).OS = 'web';
    try {
      await render(tree());
      const button = screen.getByRole('button');
      expect(button.props.hitSlop).toBe(0);
      const flattened = flattenStyle(button.props.style);
      expect(flattened.minHeight).toBe(44);
      expect(flattened.justifyContent).toBe('center');
    } finally {
      (Platform as { OS: string }).OS = originalOS;
    }
  });

  it('merges a caller `style` onto the Pressable, after the web 44pt box', async () => {
    // The detail screens pass `alignSelf: 'flex-start'` from inside a
    // centered chip row: the caller style must land on the toggle's own
    // box (last, so it can override the web minHeight/justifyContent) and
    // must accept the full StyleProp forms structural styles arrive in.
    const originalOS = Platform.OS;
    (Platform as { OS: string }).OS = 'web';
    try {
      await render(
        <ThemeProvider>
          <FreshnessNote
            timestamp={TWO_MINUTES_AGO}
            suffix=""
            style={[{ alignSelf: 'flex-start' }, { marginTop: 4 }]}
          />
        </ThemeProvider>
      );
      const flattened = flattenStyle(screen.getByRole('button').props.style);
      expect(flattened.alignSelf).toBe('flex-start');
      expect(flattened.marginTop).toBe(4);
      // The web hit box is still there underneath the caller's override.
      expect(flattened.minHeight).toBe(44);
      expect(flattened.justifyContent).toBe('center');
    } finally {
      (Platform as { OS: string }).OS = originalOS;
    }
  });

  it('applies a caller `style` to the not-loaded-yet line too', async () => {
    await render(
      <ThemeProvider>
        <FreshnessNote timestamp={null} suffix="" style={{ alignSelf: 'flex-start' }} />
      </ThemeProvider>
    );
    expect(flattenStyle(screen.getByText('Not loaded yet').props.style).alignSelf).toBe(
      'flex-start'
    );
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

describe('FreshnessNote embedded alert role', () => {
  // The line sits inside the toggle button, so it must never carry the
  // standalone `alert` role: nested in a button it is a separate
  // unactivatable stop on Android and is swallowed into the button label
  // on iOS. FreshnessNote announces transitions itself (below), and the
  // button label speaks the full line, so nothing is lost.
  it('does not nest an alert-role Text in the toggle when refresh failed', async () => {
    await render(tree(refreshFailedError));
    expect(screen.getByRole('button')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('does not nest an alert-role Text in the toggle when stale past 15 min', async () => {
    await render(
      <ThemeProvider>
        <FreshnessNote timestamp={T0 - 16 * 60_000} suffix="" />
      </ThemeProvider>
    );
    expect(screen.getByRole('button')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('FreshnessNote failure announcements', () => {
  let announceSpy: jest.SpyInstance;

  beforeEach(() => {
    announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
  });

  afterEach(() => {
    announceSpy.mockRestore();
  });

  it('announces only on the transition into offline, not on mount or while it persists', async () => {
    // Mounting straight into the offline state is not a flip — the opening
    // kind is recorded silently.
    const result = await render(tree(offlineError));
    expect(announceSpy).not.toHaveBeenCalled();

    // Recovery is not announced either; the line simply goes back to neutral.
    await result.rerender(tree());
    expect(announceSpy).not.toHaveBeenCalled();

    // The flip into offline is announced, once, in the line's own words.
    await result.rerender(tree(offlineError));
    expect(announceSpy).toHaveBeenCalledTimes(1);
    expect(announceSpy).toHaveBeenCalledWith(
      expect.stringContaining('Offline · showing data from 2 minutes ago · Last 7 days')
    );

    // Persisting in the same kind — re-renders and the 30s tick alike — must
    // not repeat the announcement.
    await result.rerender(tree(offlineError));
    await act(async () => {
      jest.advanceTimersByTime(60_000);
    });
    expect(announceSpy).toHaveBeenCalledTimes(1);
  });

  it('clamps a future timestamp to "just now" in the announcement, never a future age', async () => {
    // A fetch timestamp ahead of the device clock (server skew): the rendered
    // relative text already clamps via `shownAt`, so the flip announcement
    // must not say "in 2 minutes" while the line on screen says otherwise.
    const futureTree = (error: ApiError | null) => (
      <ThemeProvider>
        <FreshnessNote timestamp={T0 + 120_000} suffix=" · Last 7 days" error={error} />
      </ThemeProvider>
    );
    const result = await render(futureTree(null));
    await result.rerender(futureTree(offlineError));
    expect(announceSpy).toHaveBeenCalledTimes(1);
    expect(announceSpy).toHaveBeenCalledWith(
      expect.stringContaining('Offline · showing data from just now · Last 7 days')
    );
  });

  it('announces a flip between failure kinds as a new transition', async () => {
    const result = await render(tree());
    await result.rerender(tree(offlineError));
    expect(announceSpy).toHaveBeenCalledTimes(1);

    await result.rerender(tree(refreshFailedError));
    expect(announceSpy).toHaveBeenCalledTimes(2);
    expect(announceSpy).toHaveBeenLastCalledWith(
      expect.stringContaining("Couldn't refresh · showing data from")
    );
  });

  it('does not announce a flip while blurred, then announces it once on refocus', async () => {
    // The active gate: a flip that happens while the tab is blurred must
    // not be silently recorded (which would swallow it forever) nor
    // announced into a tab nobody is looking at — it fires once, on
    // regaining focus.
    const result = await render(tree());
    mockUseIsFocused.mockReturnValue(false);
    await result.rerender(tree());
    await result.rerender(tree(offlineError));
    expect(announceSpy).not.toHaveBeenCalled();

    mockUseIsFocused.mockReturnValue(true);
    await result.rerender(tree(offlineError));
    expect(announceSpy).toHaveBeenCalledTimes(1);
    expect(announceSpy).toHaveBeenCalledWith(
      expect.stringContaining('Offline · showing data from 2 minutes ago · Last 7 days')
    );

    // And it does not repeat once recorded.
    await result.rerender(tree(offlineError));
    expect(announceSpy).toHaveBeenCalledTimes(1);
  });

  it('announces the stale→warning escalation once, when the 15-minute threshold is crossed', async () => {
    const staleTree = (
      <ThemeProvider>
        <FreshnessNote timestamp={T0 - 14 * 60_000} suffix=" · Last 7 days" />
      </ThemeProvider>
    );
    await render(staleTree);
    expect(announceSpy).not.toHaveBeenCalled();

    // 90s of ticks carries the age past 15 minutes: exactly one
    // announcement, in the relative line's own words.
    await act(async () => {
      jest.advanceTimersByTime(90_000);
    });
    expect(announceSpy).toHaveBeenCalledTimes(1);
    expect(announceSpy).toHaveBeenCalledWith(expect.stringContaining('Updated'));
    expect(announceSpy).toHaveBeenCalledWith(expect.stringContaining('· Last 7 days'));

    // Persisting past the threshold must not repeat it.
    await act(async () => {
      jest.advanceTimersByTime(120_000);
    });
    expect(announceSpy).toHaveBeenCalledTimes(1);
  });

  it('does not announce the stale→warning escalation on mount when already past 15 minutes', async () => {
    // Mount-seed silence, matching the kind announcer: the first active
    // run only records the already-warning state.
    await render(
      <ThemeProvider>
        <FreshnessNote timestamp={T0 - 16 * 60_000} suffix="" />
      </ThemeProvider>
    );
    expect(announceSpy).not.toHaveBeenCalled();
    await act(async () => {
      jest.advanceTimersByTime(60_000);
    });
    expect(announceSpy).not.toHaveBeenCalled();
  });

  it('announces the stale→warning escalation once on refocus when it was crossed while blurred', async () => {
    const makeStaleTree = () => (
      <ThemeProvider>
        <FreshnessNote timestamp={T0 - 14 * 60_000} suffix=" · Last 7 days" />
      </ThemeProvider>
    );
    const result = await render(makeStaleTree());
    mockUseIsFocused.mockReturnValue(false);
    await result.rerender(makeStaleTree());
    await act(async () => {
      jest.advanceTimersByTime(5 * 60_000);
    });
    expect(announceSpy).not.toHaveBeenCalled();

    // Refocus snaps `now` to the wall clock (age now ~19 min, past the
    // threshold) and the recorded false→true flip announces once.
    mockUseIsFocused.mockReturnValue(true);
    await result.rerender(makeStaleTree());
    expect(announceSpy).toHaveBeenCalledTimes(1);
    expect(announceSpy).toHaveBeenCalledWith(expect.stringContaining('Updated'));
  });
});
