/** FreshnessNote: the tick pauses while blurred, and tapping toggles relative ↔ absolute. */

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

function noteTree({
  timestamp = TWO_MINUTES_AGO,
  suffix = ' · Last 7 days',
  error = null,
  style,
}: {
  timestamp?: number | null;
  suffix?: string;
  error?: ApiError | null;
  style?: React.ComponentProps<typeof FreshnessNote>['style'];
} = {}) {
  return (
    <ThemeProvider>
      <FreshnessNote timestamp={timestamp} suffix={suffix} error={error} style={style} />
    </ThemeProvider>
  );
}

function tree(error: ApiError | null = null) {
  return noteTree({ error });
}

/** Runs `fn` with `Platform.OS === 'web'`, restoring the real OS afterwards. */
async function withWeb(fn: () => Promise<void>): Promise<void> {
  const originalOS = Platform.OS;
  (Platform as { OS: string }).OS = 'web';
  try {
    await fn();
  } finally {
    (Platform as { OS: string }).OS = originalOS;
  }
}

// A `Pressable` style may still be a function or already resolved — flatten either.
function flattenStyle(
  style: unknown,
  state: Record<string, unknown> = { pressed: false, focused: false }
): Record<string, unknown> {
  if (Array.isArray(style)) {
    return style.reduce<Record<string, unknown>>(
      (acc, part) => ({ ...acc, ...flattenStyle(part, state) }),
      {}
    );
  }
  if (typeof style === 'function') {
    return flattenStyle((style as (s: Record<string, unknown>) => unknown)(state), state);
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

    // Blurred: no interval, so three minutes of wall clock change nothing.
    mockUseIsFocused.mockReturnValue(false);
    await result.rerender(tree());
    await act(async () => {
      jest.advanceTimersByTime(180_000);
    });
    expect(screen.getByText(/Updated .*ago · Last 7 days/).props.children).toBe(beforeText);

    // Refocus snaps `now` to the wall clock: five minutes ago, not two.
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
    // Label-in-name: the accessible name is the visible string; the action rides in the hint.
    expect(screen.getByRole('button').props.accessibilityLabel).toBe(relative);
    // Plain-words hint, not relative/absolute jargon.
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
    // Without the announcement a double-tap hears no change on VoiceOver/TalkBack.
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
    await withWeb(async () => {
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
    });
  });

  it('does not dim with press opacity (the tertiary footnote would drop below contrast)', async () => {
    await render(tree());
    const flatten = (style: unknown) => flattenStyle(style, { pressed: true, focused: false });
    expect(flatten(screen.getByRole('button').props.style).opacity).toBeUndefined();

    // A responder grant drives a real press through Pressability.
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
    await withWeb(async () => {
      await render(tree());
      const button = screen.getByRole('button');
      expect(button.props.hitSlop).toBe(0);
      const flattened = flattenStyle(button.props.style);
      expect(flattened.minHeight).toBe(44);
      expect(flattened.justifyContent).toBe('center');
    });
  });

  it('merges a caller `style` onto the Pressable, after the web 44pt box', async () => {
    // The detail screens pass `alignSelf: 'flex-start'` from inside a
    // centered chip row: the caller style must land on the toggle's own
    // box (last, so it can override the web minHeight/justifyContent) and
    // must accept the full StyleProp forms structural styles arrive in.
    await withWeb(async () => {
      await render(
        noteTree({ suffix: '', style: [{ alignSelf: 'flex-start' }, { marginTop: 4 }] })
      );
      const flattened = flattenStyle(screen.getByRole('button').props.style);
      expect(flattened.alignSelf).toBe('flex-start');
      expect(flattened.marginTop).toBe(4);
      // The web hit box is still there underneath the caller's override.
      expect(flattened.minHeight).toBe(44);
      expect(flattened.justifyContent).toBe('center');
    });
  });

  it('applies a caller `style` to the not-loaded-yet line too', async () => {
    await render(noteTree({ timestamp: null, suffix: '', style: { alignSelf: 'flex-start' } }));
    expect(flattenStyle(screen.getByText('Not loaded yet').props.style).alignSelf).toBe(
      'flex-start'
    );
  });

  it('renders no toggle before anything has loaded', async () => {
    await render(noteTree({ timestamp: null, suffix: '' }));
    expect(screen.getByText('Not loaded yet')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('FreshnessNote embedded alert role', () => {
  // Inside the toggle button the line must not carry a standalone `alert`
  // role (a separate dead stop on Android, swallowed on iOS); FreshnessNote
  // announces transitions itself and the button label speaks the full line.
  it('does not nest an alert-role Text in the toggle when refresh failed', async () => {
    await render(tree(refreshFailedError));
    expect(screen.getByRole('button')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('does not nest an alert-role Text in the toggle when stale past 15 min', async () => {
    await render(noteTree({ timestamp: T0 - 16 * 60_000, suffix: '' }));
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
    // Mounting straight into offline is not a flip — recorded silently.
    const result = await render(tree(offlineError));
    expect(announceSpy).not.toHaveBeenCalled();

    //
    await result.rerender(tree());
    expect(announceSpy).not.toHaveBeenCalled();

    //
    await result.rerender(tree(offlineError));
    expect(announceSpy).toHaveBeenCalledTimes(1);
    expect(announceSpy).toHaveBeenCalledWith(
      expect.stringContaining('Offline · showing data from 2 minutes ago · Last 7 days')
    );

    // Persisting in the same kind must not repeat the announcement.
    await result.rerender(tree(offlineError));
    await act(async () => {
      jest.advanceTimersByTime(60_000);
    });
    expect(announceSpy).toHaveBeenCalledTimes(1);
  });

  it('clamps a future timestamp to "just now" in the announcement, never a future age', async () => {
    // A future timestamp (clock skew) clamps to "just now", as on screen.
    const futureTree = (error: ApiError | null) => noteTree({ timestamp: T0 + 120_000, error });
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
    // A flip while blurred is neither recorded nor announced into an unseen
    // tab — it fires once, on regaining focus.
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
    const staleTree = noteTree({ timestamp: T0 - 14 * 60_000 });
    await render(staleTree);
    expect(announceSpy).not.toHaveBeenCalled();

    // Crossing 15 minutes announces exactly once.
    await act(async () => {
      jest.advanceTimersByTime(90_000);
    });
    expect(announceSpy).toHaveBeenCalledTimes(1);
    expect(announceSpy).toHaveBeenCalledWith(expect.stringContaining('Updated'));
    expect(announceSpy).toHaveBeenCalledWith(expect.stringContaining('· Last 7 days'));

    //
    await act(async () => {
      jest.advanceTimersByTime(120_000);
    });
    expect(announceSpy).toHaveBeenCalledTimes(1);
  });

  it('does not announce the stale→warning escalation on mount when already past 15 minutes', async () => {
    // Mounting already past the threshold only records, never announces.
    await render(noteTree({ timestamp: T0 - 16 * 60_000, suffix: '' }));
    expect(announceSpy).not.toHaveBeenCalled();
    await act(async () => {
      jest.advanceTimersByTime(60_000);
    });
    expect(announceSpy).not.toHaveBeenCalled();
  });

  it('announces the stale→warning escalation once on refocus when it was crossed while blurred', async () => {
    const makeStaleTree = () => noteTree({ timestamp: T0 - 14 * 60_000 });
    const result = await render(makeStaleTree());
    mockUseIsFocused.mockReturnValue(false);
    await result.rerender(makeStaleTree());
    await act(async () => {
      jest.advanceTimersByTime(5 * 60_000);
    });
    expect(announceSpy).not.toHaveBeenCalled();

    // Refocus snaps `now` (age ~19 min, past threshold); the flip announces once.
    mockUseIsFocused.mockReturnValue(true);
    await result.rerender(makeStaleTree());
    expect(announceSpy).toHaveBeenCalledTimes(1);
    expect(announceSpy).toHaveBeenCalledWith(expect.stringContaining('Updated'));
  });
});
