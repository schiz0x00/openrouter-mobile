/**
 * The data-display primitives' contracts that are invisible in a screenshot:
 *
 *   - a null `ProgressMeter` renders **no track at all** — an empty grey
 *     track beside a dash reads as a broken meter, and its `progressbar`
 *     role announced a confident nothing — and it does so without touching
 *     Reanimated at all: the static branch is a separate hook-free
 *     component, so uncapped rows in a list pay no animation cost;
 *   - an over-cap ratio renders the ticked overflow segment past the cap,
 *     with the true percentage in the caption;
 *   - `Stat` never shrinks a value to fit (two lines at one size), and asks
 *     for tabular figures only when a column needs them;
 *   - `Delta` in neutral tone carries no red/green verdict for volume;
 *   - an interactive `Chip` keeps its small visual but a 44pt touch target;
 *   - `SectionHeader` is a heading-navigation stop with one scope token.
 */

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { SymbolView } from 'expo-symbols';
import React from 'react';
import { AccessibilityInfo, Dimensions, I18nManager, Platform, StyleSheet } from 'react-native';

import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';

import {
  Chip,
  Delta,
  PressableCard,
  ProgressMeter,
  SectionHeader,
  Stat,
  consumptionTone,
  MoneyDisplay,
  CLIPBOARD_AUTO_CLEAR_CLAIM,
} from '@/components/ui';
import { Text } from '@/components/ui/Text';
import { ThemeProvider, useTheme } from '@/theme/ThemeProvider';
import { formatPercent } from '@/lib/format/numbers';
import { clearCopiedSecretNow, resetClipboardSecretRegistry } from '@/lib/storage/clipboardSecret';
import { useCredentialStore } from '@/state/credential';
import type { Theme } from '@/theme/tokens';
import { expectDeclaredMinTouchTargetWidth } from '@/testing/screen';

let capturedTheme: Theme | null = null;

/** Records the palette the tree actually rendered with, for colour pins. */
function ThemeProbe() {
  const theme = useTheme();
  React.useEffect(() => {
    capturedTheme = theme;
  }, [theme]);
  return null;
}

function renderInTheme(element: React.ReactElement) {
  capturedTheme = null;
  return render(
    <ThemeProvider>
      <ThemeProbe />
      {element}
    </ThemeProvider>
  );
}

function flatStyleOf(node: { props: { style?: unknown } }): Record<string, unknown> {
  return (StyleSheet.flatten(node.props.style as never) ?? {}) as Record<string, unknown>;
}

/**
 * A token line height at the test env's font scale — the same scaling the
 * reserved slots apply via `useWindowDimensions` (the env's `fontScale`
 * is 2, not 1, so raw token heights would assert the wrong reserve).
 */
function scaled(lineHeight: number): number {
  const fontScale = Dimensions.get('window').fontScale;
  const scale = Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
  return lineHeight * scale;
}

/**
 * Counts Reanimated hook calls made while a tree renders.
 *
 * Mutating the mock module's exports is how this codebase's chart tests
 * observe `withTiming` — the imported bindings resolve through the module
 * object at call time under Jest's CommonJS interop. Each spy delegates to
 * the original mock implementation, so hook behaviour (the shared value's
 * `useRef`) is unchanged; only the calls are counted. Restored by the
 * caller in a `finally`, so a failed assertion cannot leak spies into the
 * next test.
 */
function countReanimatedHooks() {
  const reanimated = jest.requireMock('react-native-reanimated') as Record<string, unknown>;
  const mock = reanimated as {
    useSharedValue: (initial: number) => { value: number };
    useAnimatedStyle: (factory: () => Record<string, unknown>) => Record<string, unknown>;
    withTiming: (...args: unknown[]) => unknown;
  };
  const originalShared = mock.useSharedValue;
  const originalAnimatedStyle = mock.useAnimatedStyle;
  const originalTiming = mock.withTiming;
  const sharedSpy = jest.fn((initial: number) => originalShared(initial));
  const animatedStyleSpy = jest.fn((factory: () => Record<string, unknown>) =>
    originalAnimatedStyle(factory)
  );
  const timingSpy = jest.fn((...args: unknown[]) => originalTiming(...args));
  mock.useSharedValue = sharedSpy;
  mock.useAnimatedStyle = animatedStyleSpy;
  mock.withTiming = timingSpy;
  return {
    sharedSpy,
    animatedStyleSpy,
    timingSpy,
    restore() {
      mock.useSharedValue = originalShared;
      mock.useAnimatedStyle = originalAnimatedStyle;
      mock.withTiming = originalTiming;
    },
  };
}

/**
 * The extra transform entry `installMeterFillMocks` appends to every
 * `useAnimatedStyle` result so the animated/plain fill distinction survives
 * RN `View`'s own style flattening (which drops unknown keys — and even a
 * stamped `opacity` — before the host node; a bespoke marker key worked in
 * the RankedBars suite only because its passthrough composite node keeps
 * the raw style array). The mock's `Animated.View` is RN's own `View`, so
 * this stamp is the only observable distinction between the two fills.
 */
const ANIMATED_FILL_MARKER = { perspective: 9999 };

/**
 * Wraps the Reanimated mock so the animated/plain fill distinction is
 * observable and `withTiming` completion is controllable (`RankedBars`
 * settled-fill precedent): `finish` fires the completion callback with
 * `true`, `cancel` with `false`, `never` leaves the animation in flight.
 * Restored by assignment, never `mockRestore` (see `countReanimatedHooks`).
 */
function installMeterFillMocks(mode: 'finish' | 'cancel' | 'never') {
  const reanimated = jest.requireMock('react-native-reanimated') as {
    withTiming: (...args: unknown[]) => unknown;
    useAnimatedStyle: (factory: () => Record<string, unknown>) => Record<string, unknown>;
  };
  const originalWithTiming = reanimated.withTiming;
  const originalUseAnimatedStyle = reanimated.useAnimatedStyle;
  reanimated.useAnimatedStyle = (factory) => {
    const base = originalUseAnimatedStyle(factory) as { transform?: unknown[] };
    return { ...base, transform: [...(base.transform ?? []), ANIMATED_FILL_MARKER] };
  };
  reanimated.withTiming = (...args: unknown[]) => {
    if (mode !== 'never') {
      const callback = args[2] as ((finished?: boolean) => void) | undefined;
      callback?.(mode === 'finish');
    }
    return args[0];
  };
  return () => {
    reanimated.withTiming = originalWithTiming;
    reanimated.useAnimatedStyle = originalUseAnimatedStyle;
  };
}

describe('ProgressMeter', () => {
  it('renders no track and a dash when null is unmeasured (never "No limit")', async () => {
    await renderInTheme(<ProgressMeter value={null} caption="Spend cap" />);
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.queryByTestId('progress-track')).toBeNull();
    expect(screen.getByText('Spend cap')).toBeTruthy();
    expect(screen.queryByText('No limit')).toBeNull();
    expect(screen.queryByText('No spend cap')).toBeNull();
    expect(screen.getByText('—')).toBeTruthy();
  });

  it('renders the shared "No spend cap" only with noLimit', async () => {
    await renderInTheme(<ProgressMeter value={null} caption="Spend cap" noLimit />);
    expect(screen.queryByTestId('progress-track')).toBeNull();
    expect(screen.getByText('No spend cap')).toBeTruthy();
    expect(screen.queryByText('No limit')).toBeNull();
    expect(screen.queryByText('—')).toBeNull();
  });

  it('renders a past-the-cap overflow segment with the true percentage', async () => {
    await renderInTheme(
      <ProgressMeter value={null} unclampedRatio={1.024} caption="Credits used" tone="danger" />
    );
    expect(screen.getByTestId('progress-overflow')).toBeTruthy();
    expect(screen.getByText('102%', { includeHiddenElements: true })).toBeTruthy();
    // The progressbar value itself stays capped at 100 — the exact excess is
    // carried by the label, not by an impossible `now > max`.
    const track = screen.getByRole('progressbar');
    expect(track.props.accessibilityValue).toEqual({
      min: 0,
      max: 100,
      now: 100,
      text: 'Credits used: 102% used, over the limit',
    });
    expect(track.props.accessibilityLabel).toContain('102%');
  });

  it('also reads the overflow straight from a value above 1', async () => {
    await renderInTheme(<ProgressMeter value={1.5} caption="Credits used" />);
    expect(screen.getByTestId('progress-overflow')).toBeTruthy();
    expect(screen.getByText('150%', { includeHiddenElements: true })).toBeTruthy();
  });

  it('renders no overflow segment at or below the cap', async () => {
    await renderInTheme(<ProgressMeter value={0.38} caption="Credits used" />);
    expect(screen.queryByTestId('progress-overflow')).toBeNull();
    expect(screen.getByText('38%', { includeHiddenElements: true })).toBeTruthy();
  });

  it('seeds the fill at its true fraction on mount via scaleX, never a width', async () => {
    await renderInTheme(<ProgressMeter value={0.38} caption="Credits used" />);
    const fill = flatStyleOf(screen.getByTestId('progress-fill'));
    // Static full-width box; the fraction is a compositor transform from
    // the start edge, so a poll relayouts nothing.
    expect(fill.width).toBe('100%');
    expect(fill.transform).toEqual([{ scaleX: 0.38 }]);
    expect(fill.transformOrigin).toBe('left center');
  });

  it('animates the fill scaleX to the new fraction on refresh instead of jumping', async () => {
    const { rerender } = await renderInTheme(<ProgressMeter value={0.38} caption="Credits used" />);
    const next = (
      <ThemeProvider>
        <ProgressMeter value={0.75} caption="Credits used" />
      </ThemeProvider>
    );
    await rerender(next);
    // The Reanimated test double resolves `withTiming` immediately but its
    // animated style is a render-time snapshot, so one more render observes
    // the settled shared value (the real runtime updates on the UI thread).
    await rerender(next);
    expect(flatStyleOf(screen.getByTestId('progress-fill')).transform).toEqual([{ scaleX: 0.75 }]);
    expect(screen.getByText('75%', { includeHiddenElements: true })).toBeTruthy();
  });

  it('renders a plain-View static fill with no Reanimated allocation when animate={false}, updating instantly', async () => {
    const hooks = countReanimatedHooks();
    try {
      const { rerender } = await renderInTheme(
        <ProgressMeter value={0.38} caption="Credits used" animate={false} />
      );
      // The mock's `Animated.View` is RN's own `View`, so the observable
      // distinction is hook allocation: the static branch mounts no
      // animated component at all (no shared value, animated style or
      // timing), exactly like the no-cap branch above.
      expect(hooks.sharedSpy).not.toHaveBeenCalled();
      expect(hooks.animatedStyleSpy).not.toHaveBeenCalled();
      expect(hooks.timingSpy).not.toHaveBeenCalled();
      expect(screen.getByTestId('progress-track')).toBeTruthy();
      expect(screen.getByRole('progressbar').props.accessibilityValue).toEqual({
        min: 0,
        max: 100,
        now: 38,
        text: 'Credits used, 38%',
      });
      expect(flatStyleOf(screen.getByTestId('progress-fill'))).toMatchObject({
        width: '100%',
        transform: [{ scaleX: 0.38 }],
        transformOrigin: 'left center',
      });

      // Instant update: the new fraction is on the very next render, with
      // no animation frame in between and still no Reanimated hooks.
      await rerender(
        <ThemeProvider>
          <ProgressMeter value={0.75} caption="Credits used" animate={false} />
        </ThemeProvider>
      );
      expect(flatStyleOf(screen.getByTestId('progress-fill')).transform).toEqual([
        { scaleX: 0.75 },
      ]);
      expect(screen.getByText('75%', { includeHiddenElements: true })).toBeTruthy();
      expect(hooks.sharedSpy).not.toHaveBeenCalled();
      expect(hooks.animatedStyleSpy).not.toHaveBeenCalled();
      expect(hooks.timingSpy).not.toHaveBeenCalled();

      // Identical overflow geometry to the animated meter past the cap.
      await rerender(
        <ThemeProvider>
          <ProgressMeter value={2} caption="Credits used" animate={false} />
        </ThemeProvider>
      );
      expect(flatStyleOf(screen.getByTestId('progress-fill')).transform).toEqual([
        { scaleX: 0.65 },
      ]);
      expect(flatStyleOf(screen.getByTestId('progress-overflow')).width).toBe('35%');
      expect(screen.getByRole('progressbar').props.accessibilityValue).toEqual({
        min: 0,
        max: 100,
        now: 100,
        text: 'Credits used: 200% used, over the limit',
      });
    } finally {
      hooks.restore();
    }
  });

  it('settles into a plain static fill on mount and once the timing finishes', async () => {
    const restore = installMeterFillMocks('finish');
    try {
      // Rerenders keep the `renderInTheme` structure (probe included):
      // swapping the probe for the meter at child index 0 would remount
      // the meter and re-seed it, never exercising the timing path.
      const meter = (fraction: number) => (
        <ThemeProvider>
          <ThemeProbe />
          <ProgressMeter value={fraction} caption="Credits used" />
        </ThemeProvider>
      );
      const { rerender } = await renderInTheme(
        <ProgressMeter value={0.38} caption="Credits used" />
      );
      // Let ThemeProvider's async Reduce Motion read settle to false, or
      // the refresh below takes the snap branch instead of the timing (the
      // Reduce Motion test's loop).
      for (let i = 0; i < 5; i++) await act(async () => {});
      // First mount seeds at its fraction with no sweep and no animation
      // in flight, so it is settled from the first frame: plain fill (no
      // animated-style stamp).
      const mountedFill = screen.getByTestId('progress-fill');
      expect(flatStyleOf(mountedFill).transform).toEqual([{ scaleX: 0.38 }]);

      // A refresh reopens the animated fill, the finished timing settles
      // it back to a plain View at the new fraction — no `Animated.View`
      // (native node + GPU layer) retained for the tab's life.
      await rerender(meter(0.75));
      await rerender(meter(0.75));
      const settledFill = screen.getByTestId('progress-fill');
      expect(flatStyleOf(settledFill).transform).toEqual([{ scaleX: 0.75 }]);
      expect(screen.getByText('75%', { includeHiddenElements: true })).toBeTruthy();
    } finally {
      restore();
    }
  });

  it.each(['never', 'cancel'] as const)(
    'keeps the Animated.View fill while the timing is in flight (%s finish)',
    async (mode) => {
      const restore = installMeterFillMocks(mode);
      try {
        const meter = (fraction: number) => (
          <ThemeProvider>
            <ThemeProbe />
            <ProgressMeter value={fraction} caption="Credits used" />
          </ThemeProvider>
        );
        const { rerender, unmount } = await renderInTheme(
          <ProgressMeter value={0.38} caption="Credits used" />
        );
        // Let Reduce Motion settle false first (see the settles test), or
        // the refresh snaps settled instead of timing in flight.
        for (let i = 0; i < 5; i++) await act(async () => {});
        await rerender(meter(0.75));
        // Second render observes the animated style snapshot at the new
        // shared value (the real runtime updates on the UI thread).
        await rerender(meter(0.75));
        const fill = screen.getByTestId('progress-fill');
        // In flight (`never`) or cancelled (`cancel` — a superseded
        // timing must not settle the new target behind its back): the
        // animated fill stays mounted driving toward 0.75 (its transform
        // carries the animated stamp).
        expect(flatStyleOf(fill).transform).toEqual([{ scaleX: 0.75 }, ANIMATED_FILL_MARKER]);
        unmount();
      } finally {
        restore();
      }
    }
  );

  it('keeps the animated fill by default (animate defaults true)', async () => {
    const hooks = countReanimatedHooks();
    try {
      await renderInTheme(<ProgressMeter value={0.38} caption="Credits used" />);
      expect(hooks.sharedSpy).toHaveBeenCalled();
      expect(hooks.animatedStyleSpy).toHaveBeenCalled();
      expect(flatStyleOf(screen.getByTestId('progress-fill')).transform).toEqual([
        { scaleX: 0.38 },
      ]);
    } finally {
      hooks.restore();
    }
  });

  it('keeps the fill/overflow geometry when animated past the cap', async () => {
    await renderInTheme(<ProgressMeter value={2} caption="Credits used" />);
    // Fill reserves the usual share minus the capped overflow segment:
    // 1 × (1 − 0.35) = 65% fill beside a 35% ticked overflow.
    expect(flatStyleOf(screen.getByTestId('progress-fill')).transform).toEqual([{ scaleX: 0.65 }]);
    expect(flatStyleOf(screen.getByTestId('progress-overflow')).width).toBe('35%');
  });

  it('anchors the overflow at the logical end and grows the fill from the start in RTL', async () => {
    const original = I18nManager.isRTL;
    I18nManager.isRTL = true;
    try {
      await renderInTheme(<ProgressMeter value={1.5} caption="Credits used" />);
      const overflow = flatStyleOf(screen.getByTestId('progress-overflow'));
      // RTL: the fill starts at the right, so the past-the-cap segment
      // belongs at the left — a physical `right: 0` would overlap the fill.
      expect(overflow.left).toBe(0);
      expect(overflow.right).toBeUndefined();
      const fill = flatStyleOf(screen.getByTestId('progress-fill'));
      expect(fill.transformOrigin).toBe('right center');
    } finally {
      I18nManager.isRTL = original;
    }
  });

  it('anchors the overflow at the right in LTR', async () => {
    await renderInTheme(<ProgressMeter value={1.5} caption="Credits used" />);
    const overflow = flatStyleOf(screen.getByTestId('progress-overflow'));
    expect(overflow.right).toBe(0);
    expect(overflow.left).toBeUndefined();
  });

  it('never touches Reanimated hooks for the unmeasured/no-limit statement', async () => {
    const hooks = countReanimatedHooks();
    try {
      const { rerender } = await renderInTheme(<ProgressMeter value={null} caption="Spend cap" />);
      expect(screen.queryByTestId('progress-track')).toBeNull();
      expect(screen.queryByTestId('progress-fill')).toBeNull();
      expect(screen.getByLabelText('Spend cap: unavailable')).toBeTruthy();

      // Every unmeasured spelling stays on the static branch, including
      // across rerenders — switching between them must not mount the
      // animated component even for one commit.
      for (const unmeasured of [
        <ProgressMeter key="nan" value={Number.NaN} caption="Spend cap" />,
        <ProgressMeter key="inf" value={Number.POSITIVE_INFINITY} caption="Spend cap" />,
        <ProgressMeter key="nolimit" value={null} caption="Spend cap" noLimit />,
      ]) {
        await rerender(<ThemeProvider>{unmeasured}</ThemeProvider>);
        expect(screen.queryByTestId('progress-track')).toBeNull();
        expect(screen.queryByTestId('progress-fill')).toBeNull();
      }
      expect(screen.getByText('No spend cap')).toBeTruthy();
      expect(screen.getByLabelText('Spend cap: No spend cap')).toBeTruthy();
      expect(hooks.sharedSpy).not.toHaveBeenCalled();
      expect(hooks.animatedStyleSpy).not.toHaveBeenCalled();
      expect(hooks.timingSpy).not.toHaveBeenCalled();
    } finally {
      hooks.restore();
    }
  });

  it('only pays the animation hooks once a real fraction exists, seeded at it', async () => {
    const hooks = countReanimatedHooks();
    try {
      await renderInTheme(<ProgressMeter value={0.38} caption="Credits used" />);
      expect(hooks.sharedSpy).toHaveBeenCalled();
      expect(hooks.animatedStyleSpy).toHaveBeenCalled();
      expect(flatStyleOf(screen.getByTestId('progress-fill')).transform).toEqual([
        { scaleX: 0.38 },
      ]);
      expect(screen.getByRole('progressbar').props.accessibilityValue).toEqual({
        min: 0,
        max: 100,
        now: 38,
        text: 'Credits used, 38%',
      });
    } finally {
      hooks.restore();
    }
  });

  it('treats 0 as a real fraction: a track with an empty fill', async () => {
    await renderInTheme(<ProgressMeter value={0} caption="Credits used" />);
    expect(screen.getByTestId('progress-track')).toBeTruthy();
    expect(flatStyleOf(screen.getByTestId('progress-fill')).transform).toEqual([{ scaleX: 0 }]);
    expect(screen.getByRole('progressbar').props.accessibilityValue).toEqual({
      min: 0,
      max: 100,
      now: 0,
      text: 'Credits used, 0%',
    });
    expect(screen.getByText('0%', { includeHiddenElements: true })).toBeTruthy();
  });

  it('clamps a negative value to 0% in the caption as well as the fill and value', async () => {
    await renderInTheme(<ProgressMeter value={-0.05} caption="Used" />);
    // Visible percent, fill and spoken value must agree on the clamped
    // domain: an empty track beside "-5%" (progressbar 0) is a contradiction.
    expect(screen.queryByText('-5%', { includeHiddenElements: true })).toBeNull();
    expect(screen.getByText('0%', { includeHiddenElements: true })).toBeTruthy();
    expect(screen.getByRole('progressbar').props.accessibilityValue).toEqual({
      min: 0,
      max: 100,
      now: 0,
      text: 'Used, 0%',
    });
  });

  it('is a single AT stop: the caption row is hidden and the progressbar carries both', async () => {
    await renderInTheme(<ProgressMeter value={0.38} caption="Credits used" />);
    // Default queries model AT traversal: neither caption nor percent is a
    // stop of their own any more (they repeated the progressbar's label+value).
    expect(screen.queryByText('Credits used')).toBeNull();
    expect(screen.queryByText('38%')).toBeNull();
    const captionRow = screen.getByText('Credits used', { includeHiddenElements: true })
      .parent as unknown as { props: Record<string, unknown> };
    expect(captionRow.props.accessibilityElementsHidden).toBe(true);
    expect(captionRow.props.importantForAccessibility).toBe('no-hide-descendants');
    const track = screen.getByRole('progressbar');
    expect(track.props.accessibilityLabel).toBe('Credits used');
    expect(track.props.accessibilityValue.text).toBe('Credits used, 38%');
  });

  it('never repeats the no-cap statement when the name already is it', async () => {
    await renderInTheme(<ProgressMeter value={null} accessibilityLabel="No spend cap" noLimit />);
    expect(screen.getByLabelText('No spend cap')).toBeTruthy();
    expect(screen.queryByLabelText('No spend cap: No spend cap')).toBeNull();
    expect(screen.getByText('No spend cap')).toBeTruthy();
  });

  it('crosses between the static statement and a measured meter, seeding each mount', async () => {
    const { rerender } = await renderInTheme(<ProgressMeter value={null} caption="Spend cap" />);
    expect(screen.queryByTestId('progress-track')).toBeNull();

    const measured = (fraction: number) => (
      <ThemeProvider>
        <ProgressMeter value={fraction} caption="Spend cap" />
      </ThemeProvider>
    );

    await rerender(measured(0.5));
    // A remounted animated component seeds at its true fraction — no sweep
    // from empty, and no stale shared value carried over from a prior life.
    expect(flatStyleOf(screen.getByTestId('progress-fill')).transform).toEqual([{ scaleX: 0.5 }]);
    expect(screen.getByRole('progressbar').props.accessibilityValue).toEqual({
      min: 0,
      max: 100,
      now: 50,
      text: 'Spend cap, 50%',
    });

    await rerender(
      <ThemeProvider>
        <ProgressMeter value={null} caption="Spend cap" />
      </ThemeProvider>
    );
    expect(screen.queryByTestId('progress-track')).toBeNull();
    expect(screen.queryByTestId('progress-fill')).toBeNull();
    expect(screen.getByText('—')).toBeTruthy();
    expect(screen.getByLabelText('Spend cap: unavailable')).toBeTruthy();

    await rerender(measured(0.75));
    expect(flatStyleOf(screen.getByTestId('progress-fill')).transform).toEqual([{ scaleX: 0.75 }]);
    expect(screen.getByText('75%', { includeHiddenElements: true })).toBeTruthy();
  });

  it('settles instantly to a new fraction under Reduce Motion instead of timing', async () => {
    // Capture the preset mock before spying: `mockRestore()` on a spy over
    // an existing jest mock clears its implementation (every later
    // ThemeProvider mount then reads `undefined.then`), so restore by
    // assignment instead, as the router-mock tests in this repo do.
    const originalIsReduceMotionEnabled = AccessibilityInfo.isReduceMotionEnabled;
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
    const hooks = countReanimatedHooks();
    try {
      const { rerender } = await renderInTheme(
        <ProgressMeter value={0.38} caption="Credits used" />
      );
      // Let ThemeProvider's async AccessibilityInfo read flip Reduce
      // Motion on (its child-flip effect re-runs the fill effect, which
      // must settle instantly) before counting timing calls.
      for (let i = 0; i < 5; i++) {
        await act(async () => {});
      }
      hooks.timingSpy.mockClear();

      const next = (
        <ThemeProvider>
          <ProgressMeter value={0.75} caption="Credits used" />
        </ThemeProvider>
      );
      await rerender(next);
      await rerender(next);
      expect(hooks.timingSpy).not.toHaveBeenCalled();
      expect(flatStyleOf(screen.getByTestId('progress-fill')).transform).toEqual([
        { scaleX: 0.75 },
      ]);
      expect(screen.getByText('75%', { includeHiddenElements: true })).toBeTruthy();
    } finally {
      hooks.restore();
      AccessibilityInfo.isReduceMotionEnabled = originalIsReduceMotionEnabled;
    }
  });
});

describe('consumptionTone', () => {
  it.each([
    [null, 'accent'],
    [0, 'accent'],
    [0.5, 'accent'],
    [0.75, 'warning'],
    [0.94, 'warning'],
    [0.95, 'danger'],
    [1, 'danger'],
    [1.024, 'danger'],
  ] as const)('maps %s to %s', (used, tone) => {
    expect(consumptionTone(used)).toBe(tone);
  });
});

describe('Stat', () => {
  it('lets the value wrap to two lines instead of shrinking it', async () => {
    await renderInTheme(<Stat label="Requests" value="34,288" />);
    const value = screen.getByText('34,288');
    expect(value.props.numberOfLines).toBe(2);
    expect(value.props.adjustsFontSizeToFit).toBeUndefined();
    expect(flatStyleOf(value).fontVariant).toBeUndefined();
  });

  it('opts into tabular figures per instance', async () => {
    await renderInTheme(<Stat label="Requests" value="34,288" tabular />);
    expect(flatStyleOf(screen.getByText('34,288')).fontVariant).toEqual(['tabular-nums']);
  });

  it('reserves a hidden caption-height delta slot only when asked', async () => {
    const { rerender } = await renderInTheme(
      <Stat label="Reasoning share" value="12%" detail="of 1K output" />
    );
    // Non-grid default: no slot, the detail sits under the value.
    expect(screen.queryByText(' ', { includeHiddenElements: true })).toBeNull();

    await rerender(
      <ThemeProvider>
        <Stat label="Reasoning share" value="12%" detail="of 1K output" reserveDeltaSlot />
      </ThemeProvider>
    );
    const slot = screen.getByText(' ', { includeHiddenElements: true });
    expect(slot.props.accessibilityElementsHidden).toBe(true);
    // Same variant/margin as `Delta`, so the detail offset matches tiles
    // that do render a delta.
    expect(flatStyleOf(slot).marginTop).toBe(2);

    // With a real delta the slot is replaced, not doubled.
    await rerender(
      <ThemeProvider>
        <Stat label="Requests" value="100" detail="vs prior" delta={0.2} reserveDeltaSlot />
      </ThemeProvider>
    );
    expect(screen.queryByText(' ', { includeHiddenElements: true })).toBeNull();
    expect(screen.getByText(/20\.0%/)).toBeTruthy();
  });

  it('reserves the two-line label height only when asked (grid alignment)', async () => {
    const { rerender } = await renderInTheme(<Stat label="Cost per request" value="$0.42" />);
    // Standalone default: no reserve, no dead height at 1x.
    expect(flatStyleOf(screen.getByText('Cost per request')).minHeight).toBeUndefined();

    await rerender(
      <ThemeProvider>
        <Stat label="Cost per request" value="$0.42" reserveLabelLines />
      </ThemeProvider>
    );
    // Two overline lines at the env font scale, so a wrapping label and
    // a one-line label hold their values on the same row.
    expect(flatStyleOf(screen.getByText('Cost per request')).minHeight).toBe(
      scaled(capturedTheme?.type.overline.lineHeight ?? 0) * 2
    );
  });

  it('reserves the two-line value height only when asked (grid alignment)', async () => {
    const { rerender } = await renderInTheme(
      <Stat label="Today" value="$1,234.56" detail="UTC day" />
    );
    // Standalone default: no reserve — a one-line value ends the tile here.
    expect(flatStyleOf(screen.getByText('$1,234.56')).minHeight).toBeUndefined();

    await rerender(
      <ThemeProvider>
        <Stat label="Today" value="$1,234.56" detail="UTC day" reserveValueLines />
      </ThemeProvider>
    );
    // Two `title2` lines at the env font scale, so a money value wrapping
    // to a second line cannot push its detail below its siblings' details.
    expect(flatStyleOf(screen.getByText('$1,234.56')).minHeight).toBe(
      scaled(capturedTheme?.type.title2.lineHeight ?? 0) * 2
    );
  });

  it('reserves an invisible detail block when detail-less, and holds real details to it', async () => {
    const { rerender } = await renderInTheme(<Stat label="Requests" value="100" />);
    // Default: no detail, no placeholder — the tile simply ends.
    expect(screen.queryByText(' ', { includeHiddenElements: true })).toBeNull();

    // Grid context: a detail-less tile reserves the full detail block
    // (caption lineHeight × detailLines), hidden from AT like the
    // delta slot, so the card bottom does not ragged by one line.
    await rerender(
      <ThemeProvider>
        <Stat label="Requests" value="100" reserveDetailSlot />
      </ThemeProvider>
    );
    const slot = screen.getByText(' ', { includeHiddenElements: true });
    expect(slot.props.accessibilityElementsHidden).toBe(true);
    expect(flatStyleOf(slot).minHeight).toBe(
      scaled(capturedTheme?.type.caption.lineHeight ?? 0) * 2
    );
    expect(flatStyleOf(slot).marginTop).toBe(2);

    // A real detail in the same grid context is held to the identical
    // reserved height, so one-line and detail-less tiles share a bottom.
    await rerender(
      <ThemeProvider>
        <Stat label="Reasoning share" value="12%" detail="of 1K output" reserveDetailSlot />
      </ThemeProvider>
    );
    expect(flatStyleOf(screen.getByText('of 1K output')).minHeight).toBe(
      scaled(capturedTheme?.type.caption.lineHeight ?? 0) * 2
    );
    expect(screen.queryByText(' ', { includeHiddenElements: true })).toBeNull();
  });

  it('scales the reserved detail block by detailLines', async () => {
    await renderInTheme(<Stat label="Today" value="$1.00" reserveDetailSlot detailLines={1} />);
    expect(flatStyleOf(screen.getByText(' ', { includeHiddenElements: true })).minHeight).toBe(
      scaled(capturedTheme?.type.caption.lineHeight ?? 0)
    );
  });
});

describe('Delta', () => {
  it('colours a bad semantic rise danger (compat path)', async () => {
    await renderInTheme(<Delta ratio={0.2} higherIsBetter={false} />);
    const style = flatStyleOf(screen.getByText(/20\.0%/));
    expect(style.color).toBe(capturedTheme?.colors.danger);
  });

  it('renders neutral volume deltas in the tertiary tone, never red/green', async () => {
    await renderInTheme(<Delta ratio={0.2} higherIsBetter={false} tone="neutral" />);
    const style = flatStyleOf(screen.getByText(/20\.0%/));
    expect(style.color).toBe(capturedTheme?.colors.textTertiary);
    expect(style.color).not.toBe(capturedTheme?.colors.danger);
    expect(style.color).not.toBe(capturedTheme?.colors.success);
  });

  // The falling/flat branches: a sign error in `rising === higherIsBetter`
  // or a flat arrow rendering "0.1%" for a <0.1% change shipped silently
  // while only rising ratios were pinned. Each row pins glyph, colour and
  // the spoken label together (the formatter itself is pinned in
  // lib/format tests; here it only supplies the expected figure string).
  it.each([
    // ratio, higherIsBetter, tone, arrow, expected colour key
    [0.2, true, 'semantic', '↑', 'success'],
    [-0.2, true, 'semantic', '↓', 'danger'],
    [-0.2, false, 'semantic', '↓', 'success'],
    [0.2, false, 'semantic', '↑', 'danger'],
    [-0.2, true, 'neutral', '↓', 'textTertiary'],
    [0, true, 'semantic', '→', 'textTertiary'],
    [0.0005, true, 'semantic', '→', 'textTertiary'],
    [-0.0005, false, 'semantic', '→', 'textTertiary'],
    [0.0005, false, 'neutral', '→', 'textTertiary'],
  ] as const)(
    'ratio %s higherIsBetter=%s tone=%s renders %s in %s with matching label',
    async (ratio, higherIsBetter, tone, arrow, colorKey) => {
      await renderInTheme(<Delta ratio={ratio} higherIsBetter={higherIsBetter} tone={tone} />);
      const node = screen.getByText(new RegExp(`^${arrow} `));
      // A flat arrow beside a precise nonzero percent ("→ 0.09%") would
      // contradict itself; the sub-0.1% nonzero band names itself
      // "<0.1%" in both the visible text and the spoken label, while
      // exact zero keeps the formatter's true "0%".
      const expectedPercent =
        arrow === '→' && ratio !== 0 ? '<0.1%' : formatPercent(Math.abs(ratio));
      expect(flatStyleOf(node).color).toBe(capturedTheme?.colors[colorKey]);
      expect(node.props.accessibilityLabel).toBe(
        `${arrow} ${expectedPercent} versus the previous period`
      );
      expect(screen.getByText(`${arrow} ${expectedPercent}`)).toBeTruthy();
    }
  );

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    'renders a non-finite ratio %s as a tertiary dash named as an unavailable comparison',
    async (ratio) => {
      await renderInTheme(<Delta ratio={ratio} />);
      const dash = screen.getByText('—');
      expect(flatStyleOf(dash).color).toBe(capturedTheme?.colors.textTertiary);
      // The branch with no comparison to state is the one that must say so
      // in words: a bare dash announces nothing (or "dash") to AT.
      expect(dash.props.accessibilityLabel).toBe('Comparison unavailable');
    }
  );
});

describe('Chip', () => {
  it('gives an interactive chip a 44pt effective target via vertical hitSlop only', async () => {
    const onPress = jest.fn();
    await renderInTheme(<Chip label="ZDR" tone="accent" onPress={onPress} />);
    const chip = screen.getByRole('button', { name: 'ZDR' });
    const hitSlop = chip.props.hitSlop as Record<string, number>;
    // Visual height is micro lineHeight (14) + 2x4 padding = 22; the
    // vertical slop must cover the remaining 22pt to reach the 44pt floor.
    expect((hitSlop.top ?? 0) * 2 + 22).toBeGreaterThanOrEqual(44);
    // No horizontal slop: sideways overlap would steal taps from the
    // neighbouring chip in a dense wrap row.
    expect(hitSlop.left).toBe(0);
    expect(hitSlop.right).toBe(0);
    await fireEvent.press(chip);
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it('declares a 44pt width floor for the shortest unselected label (US)', async () => {
    await renderInTheme(<Chip label="US" tone="accent" selected={false} onPress={() => {}} />);
    const chip = screen.getByLabelText('US');
    expectDeclaredMinTouchTargetWidth(chip, 44);
    const hitSlop = chip.props.hitSlop as Record<string, number>;
    expect(hitSlop.left).toBe(0);
    expect(hitSlop.right).toBe(0);
  });

  it('announces the selected state of a pressable chip to assistive technology', async () => {
    await renderInTheme(<Chip label="US" tone="accent" selected onPress={() => {}} />);
    const chip = screen.getByLabelText('US');
    expect(chip.props.accessibilityState).toMatchObject({ selected: true });
  });

  it('announces a custom accessibilityLabel while the visible label stays short', async () => {
    await renderInTheme(
      <Chip label="US" accessibilityLabel="Data region US" selected={false} onPress={jest.fn()} />
    );
    // The guardrails region toggle: spoken name carries the context the
    // two-letter pill cannot, and Voice Control matches the spoken name.
    const chip = screen.getByRole('checkbox', { name: 'Data region US' });
    expect(chip.props.accessibilityLabel).toBe('Data region US');
    expect(screen.getByText('US')).toBeTruthy();
    expect(screen.queryByLabelText('US')).toBeNull();
  });

  it('caps the pill at its card width and wraps a long label instead of truncating its tail', async () => {
    const longLabel = 'A very long region label that must not overflow its card';
    await renderInTheme(<Chip label={longLabel} />);
    const labelNode = screen.getByText(longLabel);
    // No one-line cap and no tail ellipsis: at large Dynamic Type the label
    // wraps and the pill grows taller rather than losing its tail value.
    // (The `numberOfLines` default in this harness is also undefined, so
    // pin the rendered style/interaction contract via the wrap-friendly
    // shrink styles below plus the absence of both truncation props.)
    expect(labelNode.props.numberOfLines).toBeUndefined();
    expect(labelNode.props.ellipsizeMode).toBeUndefined();
    const flat = flatStyleOf(labelNode);
    expect(flat.flexShrink).toBe(1);
    expect(flat.minWidth).toBe(0);
    const pill = flatStyleOf(labelNode.parent as unknown as { props: { style?: unknown } });
    expect(pill.maxWidth).toBe('100%');
  });

  /** Whether the rendered instance tree carries a SymbolView check glyph. */
  function hasCheckGlyph(root: unknown): boolean {
    let found = false;
    const walk = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      const current = node as {
        type?: unknown;
        props?: Record<string, unknown>;
        children?: unknown[];
      };
      const spec = current.props?.name as string | { android?: string } | undefined;
      const specAndroid = typeof spec === 'object' ? spec?.android : undefined;
      // The selected check is the shared static-SVG `RowCheck` stroke now
      // (an `RNSVGPath` carrying the check `d`), not a per-instance
      // `SymbolView` font load — accept either host shape for the path.
      const pathD =
        (current.props?.d as string | undefined) ??
        ((current as { d?: string }).d as string | undefined);
      if (
        current.type === SymbolView ||
        spec === 'checkmark' ||
        specAndroid === 'check' ||
        pathD === 'M4.5 12.5l5 5L19.5 6.5'
      ) {
        found = true;
      }
      (Array.isArray(current.children) ? current.children : []).forEach(walk);
    };
    walk(root);
    return found;
  }

  /** Whether the rendered instance tree carries any `SymbolView` at all. */
  function treeHasSymbolView(root: unknown): boolean {
    let found = false;
    const walk = (node: unknown): void => {
      if (found || !node || typeof node !== 'object') return;
      const current = node as { type?: unknown; children?: unknown[] };
      if (current.type === SymbolView) {
        found = true;
        return;
      }
      (Array.isArray(current.children) ? current.children : []).forEach(walk);
    };
    walk(root);
    return found;
  }

  it('exposes selection as a checkbox with a check, never tone alone', async () => {
    const { root } = await renderInTheme(
      <Chip label="US" tone="accent" selected onPress={jest.fn()} />
    );
    const chip = screen.getByRole('checkbox', { name: 'US' });
    expect(chip.props.accessibilityState).toEqual(
      expect.objectContaining({ selected: true, checked: true, disabled: false })
    );
    // Non-colour cue: a check glyph. The label weight is the constant
    // `micro` variant weight (600) in both states — bolding only the
    // selected label widened the pill and pushed its neighbours.
    expect(hasCheckGlyph(root)).toBe(true);
    // The static `RowCheck` stroke, never a `SymbolView`: a selected chip
    // in a dense row must not pay a per-instance Android font load.
    expect(treeHasSymbolView(root)).toBe(false);
    expect(flatStyleOf(screen.getByText('US')).fontWeight).toBe('600');
    // Selected: the real glyph occupies the slot, no placeholder remains.
    expect(screen.queryByTestId('chip-check-placeholder')).toBeNull();
  });

  it('an unselected toggle chip reserves an 11pt transparent check slot and announces unchecked', async () => {
    const { root } = await renderInTheme(
      <Chip label="EU" tone="neutral" selected={false} onPress={jest.fn()} />
    );
    const chip = screen.getByRole('checkbox', { name: 'EU' });
    expect(chip.props.accessibilityState).toEqual(
      expect.objectContaining({ selected: false, checked: false })
    );
    expect(hasCheckGlyph(root)).toBe(false);
    // The reserved slot is exactly the check's 11pt box, and the label
    // weight matches the selected state, so toggling neither grows the
    // pill nor pushes/wraps neighbouring region chips.
    const slot = screen.getByTestId('chip-check-placeholder', { includeHiddenElements: true });
    expect(flatStyleOf(slot).width).toBe(11);
    expect(flatStyleOf(slot).height).toBe(11);
    expect(flatStyleOf(screen.getByText('EU')).fontWeight).toBe('600');
    const pill = flatStyleOf(
      screen.getByText('EU').parent as unknown as { props: { style?: unknown } }
    );
    expect(pill.borderColor).toBe('transparent');
  });

  it('gives a static badge (and a plain button chip) no check slot — they must not grow', async () => {
    const { rerender } = await renderInTheme(<Chip label="Active" tone="success" />);
    expect(screen.queryByTestId('chip-check-placeholder')).toBeNull();
    const pill = flatStyleOf(
      screen.getByText('Active').parent as unknown as { props: { style?: unknown } }
    );
    expect(pill.borderWidth).toBeUndefined();

    await rerender(
      <ThemeProvider>
        <Chip label="ZDR" tone="accent" onPress={() => {}} />
      </ThemeProvider>
    );
    expect(screen.queryByTestId('chip-check-placeholder')).toBeNull();
  });

  it('announces a toggle chip as a checked checkbox', async () => {
    const { rerender } = await renderInTheme(<Chip label="All" selected onPress={jest.fn()} />);
    const chip = screen.getByRole('checkbox', { name: 'All' });
    // `checked` mirrors `selected`: TalkBack reads isChecked for the
    // checkbox class, so `selected` alone announces no chip as checked
    // on Android.
    expect(chip.props.accessibilityState).toEqual(
      expect.objectContaining({ selected: true, checked: true })
    );

    await rerender(
      <ThemeProvider>
        <Chip label="All" selected={false} onPress={jest.fn()} />
      </ThemeProvider>
    );
    expect(screen.getByRole('checkbox', { name: 'All' }).props.accessibilityState).toEqual(
      expect.objectContaining({ selected: false, checked: false })
    );
  });

  it('disabled pressable chips announce disabled, ink disabled and do not fire', async () => {
    const onPress = jest.fn();
    await renderInTheme(<Chip label="US" selected disabled onPress={onPress} />);
    const chip = screen.getByRole('checkbox', { name: 'US' });
    expect(chip.props.accessibilityState).toEqual(expect.objectContaining({ disabled: true }));
    expect(flatStyleOf(screen.getByText('US')).color).toBe(capturedTheme?.colors.textDisabled);
    await fireEvent.press(chip);
    expect(onPress).not.toHaveBeenCalled();
  });

  it('activates on Space on web, guarded against key-repeat and Enter double-fire', async () => {
    const originalOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    try {
      const onPress = jest.fn();
      await renderInTheme(<Chip label="US" tone="accent" selected={false} onPress={onPress} />);
      const chip = screen.getByRole('checkbox', { name: 'US' });
      // RNW renders the toggle chip as a div: Enter activates natively, but
      // Space only scrolls unless wired by hand (finding #52) — the same
      // handler `ToggleRow` carries for its switch.
      expect(typeof chip.props.onKeyDown).toBe('function');
      const preventDefault = jest.fn();
      await fireEvent(chip as never, 'onKeyDown', { key: ' ', repeat: false, preventDefault });
      expect(onPress).toHaveBeenCalledTimes(1);
      expect(preventDefault).toHaveBeenCalledTimes(1);

      await fireEvent(chip as never, 'onKeyDown', {
        key: ' ',
        repeat: true,
        preventDefault: jest.fn(),
      });
      expect(onPress).toHaveBeenCalledTimes(1);

      // Enter already activates via the PressResponder; handling it here
      // too would double-toggle.
      await fireEvent(chip as never, 'onKeyDown', {
        key: 'Enter',
        repeat: false,
        preventDefault: jest.fn(),
      });
      expect(onPress).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    }
  });

  it('does not activate on Space when disabled on web', async () => {
    const originalOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    try {
      const onPress = jest.fn();
      await renderInTheme(<Chip label="EU" selected={false} disabled onPress={onPress} />);
      const chip = screen.getByRole('checkbox', { name: 'EU' });
      await fireEvent(chip as never, 'onKeyDown', {
        key: ' ',
        repeat: false,
        preventDefault: jest.fn(),
      });
      expect(onPress).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    }
  });

  it('the management tone is neutral, never warning amber', async () => {
    await renderInTheme(<Chip label="MANAGEMENT" tone="management" />);
    const chipLabel = screen.getByText('MANAGEMENT');
    expect(flatStyleOf(chipLabel).color).toBe(capturedTheme?.colors.textSecondary);
    expect(flatStyleOf(chipLabel).color).not.toBe(capturedTheme?.colors.warning);
    // Neutral wash too — not the info tone's blue fill under grey text,
    // which read as an info chip with the wrong label colour.
    const pill = flatStyleOf(chipLabel.parent as unknown as { props: { style?: unknown } });
    expect(pill.backgroundColor).toBe(capturedTheme?.colors.surfacePressed);
    expect(pill.backgroundColor).not.toBe(capturedTheme?.colors.infoSubtle);
  });

  /**
   * The pressed pill fill per tone, read off the rendered pill `View`.
   * The expected tokens are the per-tone fills whose contrast against the
   * unchanged label colour is ≥4.5:1 in both themes (light binding:
   * accent/selectedSubtle 4.62, success/surfacePressed 4.68, warning
   * 5.12, danger 4.91, info 4.94, neutral·management/track 6.09) — the
   * values the old 0.72 opacity wash destroyed (2.8–3.5:1).
   */
  const pressedPillBg = (label: string) =>
    flatStyleOf(screen.getByText(label).parent as unknown as { props: { style?: unknown } })
      .backgroundColor;

  function pillStyle(label: string) {
    return flatStyleOf(screen.getByText(label).parent as unknown as { props: { style?: unknown } });
  }

  it.each([
    ['accent', 'selectedSubtle'],
    ['success', 'surfacePressed'],
    ['warning', 'surfacePressed'],
    ['danger', 'surfacePressed'],
    ['info', 'surfacePressed'],
    ['neutral', 'track'],
    ['management', 'track'],
  ] as const)(
    'pressing a %s chip swaps the pill fill (never opacity) to its verified pressed token',
    async (tone, pressedKey) => {
      const onPress = jest.fn();
      await renderInTheme(<Chip label="X" tone={tone} onPress={onPress} />);
      const chip = screen.getByRole('button', { name: 'X' });
      const baseBg = pressedPillBg('X');
      // No opacity on the outer control in any state (house rule): the
      // rendered (resolved) style carries no opacity key before or during
      // the press.
      expect(flatStyleOf(chip).opacity).toBeUndefined();
      expect(pillStyle('X').opacity).toBeUndefined();

      // Drive the press through the responder system (`Button`/`Controls`
      // precedent): the pill wash now arrives via the `Pressable`
      // children-as-function, whose `{pressed}` argument only the internal
      // Pressability state can flip in this env — a bare `pressIn` event
      // no longer reaches any Chip-owned handler, because there are none.
      const touch = {
        identifier: 1,
        timestamp: 1,
        locationX: 10,
        locationY: 10,
        pageX: 10,
        pageY: 10,
        target: 1,
      };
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
          touches: [touch],
          changedTouches: [touch],
        },
      };
      await fireEvent(chip, 'responderGrant', touchEvent);
      await waitFor(() => expect(pressedPillBg('X')).toBe(capturedTheme?.colors[pressedKey]));
      expect(pressedPillBg('X')).not.toBe(baseBg);
      expect(flatStyleOf(screen.getByRole('button', { name: 'X' })).opacity).toBeUndefined();
      expect(pillStyle('X').opacity).toBeUndefined();

      // Release back to the resting fill is the same children-function
      // branch with `pressed: false` pinned directly: a live responder
      // release after the pressed re-render no longer reaches Pressability
      // in this env (the `Button` suite's documented limitation), and the
      // grant above already pinned the pressed branch end-to-end. Drive
      // the `Pressable` children function from its fiber (the hover test
      // below uses the same extraction).
      type Fiber = {
        type?: unknown;
        memoizedProps?: Record<string, unknown>;
        return?: Fiber | null;
      };
      let fiber = (
        screen.getByRole('button', { name: 'X' }) as unknown as { unstable_fiber?: Fiber }
      ).unstable_fiber;
      let childrenFn:
        ((state: { pressed: boolean; hovered?: boolean }) => React.ReactElement) | null = null;
      while (fiber) {
        if (
          typeof fiber.type === 'function' &&
          (fiber.type as { name?: string }).name === 'Pressable' &&
          typeof fiber.memoizedProps?.children === 'function'
        ) {
          childrenFn = fiber.memoizedProps.children as unknown as NonNullable<typeof childrenFn>;
          break;
        }
        fiber = fiber.return ?? undefined;
      }
      expect(childrenFn).not.toBeNull();
      const bgFor = (state: { pressed: boolean; hovered?: boolean }) =>
        flatStyleOf(childrenFn!(state) as unknown as { props: { style?: unknown } })
          .backgroundColor;
      expect(bgFor({ pressed: true })).toBe(capturedTheme?.colors[pressedKey]);
      expect(bgFor({ pressed: false })).toBe(baseBg);
    }
  );

  it('hovering a chip on web takes the same verified pressed fill', async () => {
    await renderInTheme(<Chip label="US" tone="accent" selected={false} onPress={() => {}} />);
    // Web hover is unreachable through Pressability in this env (the host
    // tree only ever carries the resolved style), so drive the contract
    // directly: the `Pressable` children function maps `{hovered: true}` —
    // what RNW supplies on web hover — to the same pressed fill the press
    // path takes, and `{hovered: false}` back to the resting tone fill.
    type Fiber = {
      type?: unknown;
      memoizedProps?: Record<string, unknown>;
      return?: Fiber | null;
    };
    let fiber = (
      screen.getByRole('checkbox', { name: 'US' }) as unknown as { unstable_fiber?: Fiber }
    ).unstable_fiber;
    let childrenFn:
      ((state: { pressed: boolean; hovered?: boolean }) => React.ReactElement) | null = null;
    while (fiber) {
      if (
        typeof fiber.type === 'function' &&
        (fiber.type as { name?: string }).name === 'Pressable' &&
        typeof fiber.memoizedProps?.children === 'function'
      ) {
        childrenFn = fiber.memoizedProps.children as unknown as NonNullable<typeof childrenFn>;
        break;
      }
      fiber = fiber.return ?? undefined;
    }
    expect(childrenFn).not.toBeNull();
    const pillBgFor = (state: { pressed: boolean; hovered?: boolean }) => {
      const pill = childrenFn!(state) as unknown as { props: { style?: unknown } };
      return flatStyleOf(pill).backgroundColor;
    };
    expect(pillBgFor({ pressed: false, hovered: true })).toBe(capturedTheme?.colors.selectedSubtle);
    expect(pillBgFor({ pressed: true, hovered: false })).toBe(capturedTheme?.colors.selectedSubtle);
    expect(pillBgFor({ pressed: false, hovered: false })).toBe(capturedTheme?.colors.accentSubtle);
    expect(pressedPillBg('US')).toBe(capturedTheme?.colors.accentSubtle);
  });

  it('gives a pressable chip a real 44pt box on web (RNW ignores hitSlop)', async () => {
    const originalOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    try {
      await renderInTheme(<Chip label="US" tone="neutral" selected={false} onPress={() => {}} />);
      const chip = screen.getByRole('checkbox', { name: 'US' });
      // hitSlop alone was a real ~22px target on web; the Pressable now
      // carries minHeight 44 itself and drops the slop.
      expect(chip.props.hitSlop).toBe(0);
      const flat = flatStyleOf(chip);
      expect(flat.minHeight).toBe(44);
      expect(flat.justifyContent).toBe('center');
      expect(flat.minWidth).toBe(44);
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    }
  });

  it('owns its selection haptic on tap, on web Space, and never while disabled', async () => {
    const originalOS = Platform.OS;
    const selection = Haptics.selectionAsync as jest.Mock;
    const onPress = jest.fn();
    await renderInTheme(<Chip label="US" tone="accent" selected={false} onPress={onPress} />);
    selection.mockClear();
    await fireEvent.press(screen.getByRole('checkbox', { name: 'US' }));
    expect(onPress).toHaveBeenCalledTimes(1);
    expect(selection).toHaveBeenCalledTimes(1);

    // The hand-wired web Space path routes through the same handler.
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    try {
      const webPress = jest.fn();
      await renderInTheme(<Chip label="EU" tone="accent" selected={false} onPress={webPress} />);
      selection.mockClear();
      const chip = screen.getByRole('checkbox', { name: 'EU' });
      await fireEvent(chip as never, 'onKeyDown', {
        key: ' ',
        repeat: false,
        preventDefault: jest.fn(),
      });
      expect(webPress).toHaveBeenCalledTimes(1);
      // The haptics wrapper itself no-ops on web by design, so the Space
      // path routes through handlePress (proven by the call above) without
      // reaching the native module.
      expect(selection).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    }

    const disabledPress = jest.fn();
    await renderInTheme(<Chip label="CA" selected={false} disabled onPress={disabledPress} />);
    selection.mockClear();
    await fireEvent.press(screen.getByRole('checkbox', { name: 'CA' }));
    expect(disabledPress).not.toHaveBeenCalled();
    expect(selection).not.toHaveBeenCalled();
  });
});

describe('SectionHeader', () => {
  it('is a heading stop carrying the scope in its label, scope hidden as a stop', async () => {
    await renderInTheme(<SectionHeader title="Spend by model" scope="30D" />);
    const header = screen.getByRole('header');
    expect(header.props.accessibilityLabel).toBe('Spend by model, 30D');
    // The visual scope token is still rendered, but heading navigation
    // hears it once (in the label), not as a detached orphan stop.
    expect(screen.queryByText('30D')).toBeNull();
    const scope = screen.getByText('30D', { includeHiddenElements: true });
    expect(scope.props.accessibilityElementsHidden).toBe(true);
    expect(scope.props.importantForAccessibility).toBe('no-hide-descendants');
    // The bottom margin stays owned here: several call sites render the
    // header in an ungapped View/Surface where it is the only space before
    // the content, so dropping it centrally would collapse those headers.
    expect(
      flatStyleOf(header.parent as unknown as { props: { style?: unknown } }).marginBottom
    ).toBe(capturedTheme?.spacing.sm);
  });

  it('forwards titleRef to the header title Text so focus can target it', async () => {
    const titleRef = React.createRef<React.ComponentRef<typeof Text>>();
    await renderInTheme(<SectionHeader title="Spend by model" scope="30D" titleRef={titleRef} />);
    expect(titleRef.current).not.toBeNull();
    // The ref lands on the header-role title node itself, not a sibling:
    // a screen moving AT focus to its heading after e.g. a refresh must
    // land on the element heading navigation stops at.
    expect(screen.getByRole('header')).toBeTruthy();
    expect(
      (titleRef.current as unknown as { props: { accessibilityLabel?: string } }).props
        .accessibilityLabel
    ).toBe('Spend by model, 30D');
  });

  it('announces spokenScope words while the visible token stays short', async () => {
    await renderInTheme(
      <SectionHeader title="Spend by model" scope="30D" spokenScope="Last 30 days" />
    );
    // Heading navigation hears words, not the "thirty dee" code; the
    // sighted token is unchanged (and still hidden as its own stop).
    expect(screen.getByRole('header').props.accessibilityLabel).toBe(
      'Spend by model, Last 30 days'
    );
    expect(screen.getByText('30D', { includeHiddenElements: true })).toBeTruthy();
    expect(screen.queryByLabelText('Spend by model, 30D')).toBeNull();
  });

  it('renders without a titleRef (the ref is purely additive)', async () => {
    await renderInTheme(<SectionHeader title="Spend by model" />);
    expect(screen.getByRole('header').props.accessibilityLabel).toBe('Spend by model');
  });
});

describe('PressableCard', () => {
  it('fires onPress and stays silent while disabled', async () => {
    const onPress = jest.fn();
    await renderInTheme(
      <>
        <PressableCard onPress={onPress} accessibilityLabel="Open">
          <Text>Open</Text>
        </PressableCard>
        <PressableCard onPress={onPress} accessibilityLabel="Closed" disabled>
          <Text>Closed</Text>
        </PressableCard>
      </>
    );
    await fireEvent.press(screen.getByLabelText('Open'));
    expect(onPress).toHaveBeenCalledTimes(1);
    await fireEvent.press(screen.getByLabelText('Closed'));
    expect(onPress).toHaveBeenCalledTimes(1);
  });
});

describe('MoneyDisplay exact copy', () => {
  it('registers the exact figure for the clipboard auto-clear on long press', async () => {
    resetClipboardSecretRegistry();
    const setString = jest.spyOn(Clipboard, 'setStringAsync').mockResolvedValue(true);
    const getString = jest.spyOn(Clipboard, 'getStringAsync').mockResolvedValue('$1,234.50');
    try {
      await renderInTheme(<MoneyDisplay amount={1234.5} />);
      const target = screen.getByLabelText('$1.23K');
      fireEvent(target, 'longPress');
      await waitFor(() => expect(setString).toHaveBeenCalledWith('$1,234.50'));
      // Registered: a wipe-style clear removes it while the clipboard still holds it.
      await clearCopiedSecretNow();
      expect(setString).toHaveBeenCalledWith('');
    } finally {
      setString.mockRestore();
      getString.mockRestore();
      resetClipboardSecretRegistry();
    }
  });

  it('announces and shows the one honest clipboard claim, caveats included', async () => {
    resetClipboardSecretRegistry();
    const setString = jest.spyOn(Clipboard, 'setStringAsync').mockResolvedValue(true);
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      await renderInTheme(<MoneyDisplay amount={1234.5} />);
      fireEvent(screen.getByLabelText('$1.23K'), 'longPress');
      await waitFor(() => expect(setString).toHaveBeenCalledWith('$1,234.50'));

      // The shared claim carries both caveats: the clear only happens while
      // the app stays open to run its timer, and keyboard history may
      // still retain a copy.
      expect(CLIPBOARD_AUTO_CLEAR_CLAIM).toContain('if the app stays open');
      expect(CLIPBOARD_AUTO_CLEAR_CLAIM).toContain('keyboard history may retain it');
      const expected = `Copied exact amount — ${CLIPBOARD_AUTO_CLEAR_CLAIM}`;
      // Visible text and the assistive announcement are the same string, so
      // neither can quietly drop a caveat the other kept.
      expect(screen.getByText(expected)).toBeTruthy();
      expect(announceSpy).toHaveBeenCalledWith(expected);
    } finally {
      setString.mockRestore();
      announceSpy.mockRestore();
      resetClipboardSecretRegistry();
    }
  });

  it('copies the exact amount via the custom accessibility action, not only long-press', async () => {
    resetClipboardSecretRegistry();
    const setString = jest.spyOn(Clipboard, 'setStringAsync').mockResolvedValue(true);
    try {
      await renderInTheme(<MoneyDisplay amount={12.4} />);
      const target = screen.getByLabelText('$12.40');
      expect(target.props.accessibilityActions).toEqual([
        { name: 'copyExact', label: 'Copy exact amount' },
      ]);
      await act(async () => {
        await fireEvent(target, 'accessibilityAction', {
          nativeEvent: { actionName: 'copyExact' },
        });
      });
      // Flush the clipboard promise so its copied-state update lands in act.
      await act(async () => {
        await Promise.resolve();
      });
      await waitFor(() => expect(setString).toHaveBeenCalledWith('$12.40'));
    } finally {
      setString.mockRestore();
      resetClipboardSecretRegistry();
    }
  });

  it('makes no toggle promise when compact and exact render identically', async () => {
    await renderInTheme(<MoneyDisplay amount={12.4} />);
    const target = screen.getByLabelText('$12.40');
    // Name is the displayed string (label-in-name), and the hint carries
    // only the long-press copy instruction — no "activate to show exact"
    // for a switch that would change nothing in this band.
    expect(target.props.accessibilityHint).toBe('Long press to copy exact amount');
    await fireEvent.press(target);
    expect(screen.getByLabelText('$12.40')).toBeTruthy();
    expect(screen.queryByLabelText('$12.4K')).toBeNull();
  });

  it('names itself by the displayed compact string and toggles when formats differ', async () => {
    await renderInTheme(<MoneyDisplay amount={1234.5} />);
    const target = screen.getByLabelText('$1.23K');
    expect(target.props.accessibilityHint).toBe(
      'Activate to show exact amount. Long press to copy exact amount'
    );
    await fireEvent.press(target);
    expect(screen.getByLabelText('$1,234.50')).toBeTruthy();
    expect(screen.getByText('$1,234.50')).toBeTruthy();
  });

  it('reserves only the caption height in the slot (capped at two lines) and shows the full copied message on copy', async () => {
    resetClipboardSecretRegistry();
    const setString = jest.spyOn(Clipboard, 'setStringAsync').mockResolvedValue(true);
    try {
      await renderInTheme(<MoneyDisplay amount={1234.5} caption="Credits balance" />);
      const slot = screen.getByTestId('money-display-caption-slot');
      const lineHeight = scaled(capturedTheme?.type.caption.lineHeight ?? 0);
      // Before measurement: one reserved line.
      expect(flatStyleOf(slot).minHeight).toBe(lineHeight);

      // The hidden caption measurer reports three wrapped lines; the
      // reserve caps at two so a long caption cannot balloon the hero.
      const captionMeasurer = screen.getAllByText('Credits balance', {
        includeHiddenElements: true,
      });
      await fireEvent(captionMeasurer[captionMeasurer.length - 1] as never, 'onTextLayout', {
        nativeEvent: { lines: [{}, {}, {}] },
      });
      await waitFor(() => expect(flatStyleOf(slot).minHeight).toBe(lineHeight * 2));

      // No copied-message measurer exists to reserve for: the ~129-char
      // confirmation must not be held as a permanent void under the hero.
      const expected = `Copied exact amount — ${CLIPBOARD_AUTO_CLEAR_CLAIM}`;
      expect(screen.queryByText(expected, { includeHiddenElements: true })).toBeNull();

      // Copying shows the full message (caveats intact); the slot grows
      // once for this rare action instead — the reserve stays caption-only.
      fireEvent(screen.getByLabelText('$1.23K'), 'longPress');
      await waitFor(() => expect(setString).toHaveBeenCalledWith('$1,234.50'));
      expect(screen.getByText(expected)).toBeTruthy();
      expect(flatStyleOf(slot).minHeight).toBe(lineHeight * 2);
    } finally {
      setString.mockRestore();
      resetClipboardSecretRegistry();
    }
  });

  it('renders no caption slot at all without a caption or a transient copy state', async () => {
    resetClipboardSecretRegistry();
    const setString = jest.spyOn(Clipboard, 'setStringAsync').mockResolvedValue(true);
    try {
      // No caption, nothing copied yet: no empty reserved band.
      const { unmount } = await renderInTheme(<MoneyDisplay amount={1234.5} />);
      expect(screen.queryByTestId('money-display-caption-slot')).toBeNull();
      // The slot appears with the copied confirmation on copy.
      fireEvent(screen.getByLabelText('$1.23K'), 'longPress');
      await waitFor(() => expect(screen.getByTestId('money-display-caption-slot')).toBeTruthy());
      unmount();
    } finally {
      setString.mockRestore();
      resetClipboardSecretRegistry();
    }
  });

  it('renders no caption slot for a non-inspectable figure with no caption', async () => {
    // `amount=null` can never copy, so no slot and no measurer are mounted
    // for a copy that can never happen.
    await renderInTheme(<MoneyDisplay amount={null} />);
    expect(screen.queryByTestId('money-display-caption-slot')).toBeNull();
  });

  it('shows the refusal in the caption slot when the clipboard rejects the copy', async () => {
    resetClipboardSecretRegistry();
    const setString = jest
      .spyOn(Clipboard, 'setStringAsync')
      .mockRejectedValue(new Error('denied'));
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    const warning = Haptics.notificationAsync as jest.Mock;
    try {
      await renderInTheme(<MoneyDisplay amount={1234.5} caption="Credits balance" />);
      warning.mockClear();
      fireEvent(screen.getByLabelText('$1.23K'), 'longPress');
      // Sighted users see the failure where the caption was — an
      // announce-only failure reads as a successful copy.
      await waitFor(() =>
        expect(screen.getByText('Copy failed — the clipboard refused the copy')).toBeTruthy()
      );
      expect(announceSpy).toHaveBeenCalledWith('Copy failed — the clipboard refused the copy');
      expect(warning).toHaveBeenCalledWith('warning');
      expect(screen.queryByText(/Copied exact amount/)).toBeNull();
    } finally {
      setString.mockRestore();
      announceSpy.mockRestore();
      resetClipboardSecretRegistry();
    }
  });

  it('fires a success haptic when the copy completes, and none on the figure toggle', async () => {
    resetClipboardSecretRegistry();
    const setString = jest.spyOn(Clipboard, 'setStringAsync').mockResolvedValue(true);
    const success = Haptics.notificationAsync as jest.Mock;
    try {
      await renderInTheme(<MoneyDisplay amount={1234.5} />);
      success.mockClear();
      // Toggle press: silent — no completion to celebrate.
      await fireEvent.press(screen.getByLabelText('$1.23K'));
      expect(success).not.toHaveBeenCalled();

      fireEvent(screen.getByLabelText('$1,234.50'), 'longPress');
      await waitFor(() => expect(setString).toHaveBeenCalledWith('$1,234.50'));
      await waitFor(() => expect(success).toHaveBeenCalledWith('success'));
    } finally {
      setString.mockRestore();
      resetClipboardSecretRegistry();
    }
  });

  it('renders no visible copy button on native (long-press + action carry it)', async () => {
    await renderInTheme(<MoneyDisplay amount={12.4} />);
    expect(screen.queryByTestId('money-display-copy-exact')).toBeNull();
  });

  it('on web, offers a visible copy button that copies the exact amount', async () => {
    const originalOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    resetClipboardSecretRegistry();
    const setString = jest.spyOn(Clipboard, 'setStringAsync').mockResolvedValue(true);
    try {
      await renderInTheme(<MoneyDisplay amount={1234.5} caption="Credits balance" />);
      const copyButton = screen.getByTestId('money-display-copy-exact');
      expect(screen.getByLabelText('Copy exact amount')).toBeTruthy();
      await fireEvent.press(copyButton);
      await waitFor(() => expect(setString).toHaveBeenCalledWith('$1,234.50'));
      // The identical full confirmation text/announcement as native.
      expect(screen.getByText(`Copied exact amount — ${CLIPBOARD_AUTO_CLEAR_CLAIM}`)).toBeTruthy();
    } finally {
      setString.mockRestore();
      resetClipboardSecretRegistry();
      Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    }
  });

  it('on web, activation copies when formats match and toggles when they differ (Enter + Space via onPress only)', async () => {
    const originalOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    resetClipboardSecretRegistry();
    const setString = jest.spyOn(Clipboard, 'setStringAsync').mockResolvedValue(true);
    try {
      // No toggle available (compact === exact): the figure's own
      // activation is the copy. RNW's PressResponder activates a
      // button-role element on Space keyup as well as Enter, so both keys
      // arrive through `onPress` exactly once — the figure must carry NO
      // hand-wired `onKeyDown`, which would double-fire (keydown copy +
      // keyup copy; toggle + toggle-back). The label says so; the hint
      // RNW would drop is not set.
      const { rerender } = await renderInTheme(<MoneyDisplay amount={12.4} />);
      const figure = screen.getByLabelText('$12.40, copy exact amount');
      expect(figure.props.accessibilityHint).toBeUndefined();
      expect((figure.props as Record<string, unknown>).onKeyDown).toBeUndefined();
      await fireEvent.press(figure);
      await waitFor(() => expect(setString).toHaveBeenCalledTimes(1));
      expect(setString).toHaveBeenCalledWith('$12.40');

      // Formats differ: activation toggles, and never copies. RNW drops
      // the hint, so the label itself carries the toggle's purpose (the
      // figure stays its prefix), and the toggle announces the figure it
      // lands on instead of swapping silently. On web `announce()` writes
      // to its singleton DOM live region (the RNW stub never speaks), so
      // observe that node with the fake-document pattern `States` pins.
      const announceNode = {
        textContent: '',
        style: { cssText: '' },
        setAttribute: jest.fn(),
      };
      const originalDocument = globalThis.document;
      Object.defineProperty(globalThis, 'document', {
        value: {
          createElement: () => announceNode,
          body: {
            appendChild: jest.fn(),
            contains: (candidate: unknown) => candidate === announceNode,
          },
          documentElement: { appendChild: jest.fn() },
        },
        configurable: true,
      });
      try {
        await rerender(
          <ThemeProvider>
            <MoneyDisplay amount={1234.5} />
          </ThemeProvider>
        );
        const togglingFigure = screen.getByLabelText('$1.23K, show exact amount');
        expect((togglingFigure.props as Record<string, unknown>).onKeyDown).toBeUndefined();
        expect(togglingFigure.props.accessibilityHint).toBeUndefined();
        setString.mockClear();
        await fireEvent.press(togglingFigure);
        expect(announceNode.textContent).toContain('$1,234.50');
        expect(screen.getByLabelText('$1,234.50, show compact amount')).toBeTruthy();
        expect(setString).not.toHaveBeenCalled();

        // Toggling back announces the compact figure, symmetrically.
        await fireEvent.press(screen.getByLabelText('$1,234.50, show compact amount'));
        expect(announceNode.textContent).toContain('$1.23K');
        expect(screen.getByLabelText('$1.23K, show exact amount')).toBeTruthy();
      } finally {
        Object.defineProperty(globalThis, 'document', {
          value: originalDocument,
          configurable: true,
        });
      }
    } finally {
      setString.mockRestore();
      resetClipboardSecretRegistry();
      Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    }
  });

  it('re-reserves caption slots on a real fontScale change, not on width-only resizes', async () => {
    // The single shared Dimensions subscription is refcounted, so a mock
    // installed before mount captures it; each change event carries a full
    // window frame, exactly as RN delivers them.
    const changeHandlers: ((event: {
      window: { width: number; height: number; scale: number; fontScale: number };
      screen: { width: number; height: number; scale: number; fontScale: number };
    }) => void)[] = [];
    const dimensionsSpy = jest.spyOn(Dimensions, 'addEventListener').mockImplementation(((
      type: string,
      handler: never
    ) => {
      if (type === 'change') changeHandlers.push(handler);
      return { remove: jest.fn() };
    }) as never);
    try {
      await renderInTheme(<MoneyDisplay amount={12.4} caption="Credits balance" />);
      const slot = screen.getByTestId('money-display-caption-slot');
      const lineHeight = capturedTheme?.type.caption.lineHeight ?? 0;
      expect(changeHandlers.length).toBeGreaterThan(0);
      // Seeded from the environment's window fontScale (2 in jest).
      expect(flatStyleOf(slot).minHeight).toBe(lineHeight * 2);

      const frame = { width: 360, height: 740, scale: 2, fontScale: 3 };
      await act(async () => {
        for (const handler of changeHandlers) handler({ window: frame, screen: frame });
      });
      await waitFor(() => expect(flatStyleOf(slot).minHeight).toBe(lineHeight * 3));

      // A width-only change (rotation/split-screen with the same scale)
      // must not re-render the subtree into a new reserve.
      await act(async () => {
        for (const handler of changeHandlers)
          handler({ window: { ...frame, width: 720 }, screen: { ...frame, width: 720 } });
      });
      expect(flatStyleOf(slot).minHeight).toBe(lineHeight * 3);
    } finally {
      dimensionsSpy.mockRestore();
    }
  });

  /**
   * The composite `Pressable`'s style callback for the pressable wrapping
   * `host`: RNTL's tree is host-only, so walk the fiber chain above the
   * host node (the same `unstable_fiber` fallback RNTL's own `fireEvent`
   * uses to reach composite handlers) to the nearest `Pressable` fiber
   * carrying a function style. Needed because RN's native `Pressable`
   * passes only `{pressed}` to its style callback — `hovered`/`focused`
   * are supplied by react-native-web at runtime, so the callback itself
   * is the contract under test here.
   */
  function pressableStyleOf(host: unknown) {
    type Fiber = {
      type?: unknown;
      memoizedProps?: Record<string, unknown>;
      return?: Fiber | null;
    };
    let fiber = (host as { unstable_fiber?: Fiber }).unstable_fiber;
    while (fiber) {
      if (
        typeof fiber.type === 'function' &&
        (fiber.type as { name?: string }).name === 'Pressable' &&
        typeof fiber.memoizedProps?.style === 'function'
      ) {
        return fiber.memoizedProps.style as (state: {
          pressed: boolean;
          hovered?: boolean;
          focused?: boolean;
        }) => unknown;
      }
      fiber = fiber.return ?? undefined;
    }
    return null;
  }

  it('takes the surfacePressed wash on hover as well as press, and neither at idle', async () => {
    await renderInTheme(<MoneyDisplay amount={12.4} />);
    const styleFn = pressableStyleOf(screen.getByLabelText('$12.40'));
    expect(styleFn).not.toBeNull();
    const flatFor = (state: { pressed: boolean; hovered?: boolean }) =>
      (StyleSheet.flatten(styleFn!(state) as never) ?? {}) as Record<string, unknown>;

    const hovered = flatFor({ pressed: false, hovered: true });
    expect(hovered.backgroundColor).toBe(capturedTheme?.colors.surfacePressed);
    expect(hovered.borderRadius).toBe(capturedTheme?.radius.sm);

    const pressed = flatFor({ pressed: true, hovered: false });
    expect(pressed.backgroundColor).toBe(capturedTheme?.colors.surfacePressed);

    const idle = flatFor({ pressed: false, hovered: false });
    expect(idle.backgroundColor).toBeUndefined();
  });

  it('never washes a non-inspectable (null) figure on hover or press', async () => {
    await renderInTheme(<MoneyDisplay amount={null} />);
    const styleFn = pressableStyleOf(screen.getByText('—'));
    expect(styleFn).not.toBeNull();
    const flat = (StyleSheet.flatten(styleFn!({ pressed: true, hovered: true }) as never) ??
      {}) as Record<string, unknown>;
    expect(flat.backgroundColor).toBeUndefined();
  });
  it('guards a copy landing after an epoch change or unmount: registers for coverage, clears on epoch change, announces nothing', async () => {
    // Both scenarios share one test at the end of this suite, with a
    // clipboard write that settles on a real macrotask — the order a
    // bridge round-trip gives (the write cannot land before the commit
    // that unmounts or re-epochs this figure). Resolving a deferred write
    // by hand inside `act` left this library's screen binding pointing at
    // the dead tree for the *next* test, so there is no next test.
    resetClipboardSecretRegistry();
    const epochBefore = useCredentialStore.getState().epoch;
    const delayedWrite = () =>
      new Promise<boolean>((resolve) => {
        setTimeout(() => resolve(true), 0);
      });
    const setString = jest.spyOn(Clipboard, 'setStringAsync').mockImplementation(delayedWrite);
    const getString = jest.spyOn(Clipboard, 'getStringAsync').mockResolvedValue('$1,234.50');
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    const success = Haptics.notificationAsync as jest.Mock;
    try {
      const { rerender } = await renderInTheme(<MoneyDisplay amount={1234.5} />);

      // Epoch change mid-flight: the figure is registered, then cleared
      // immediately — never announced, never left pasteable under the new
      // account.
      fireEvent(screen.getByLabelText('$1.23K'), 'longPress');
      useCredentialStore.setState({ epoch: epochBefore + 1 });
      announceSpy.mockClear();
      success.mockClear();
      await waitFor(() => expect(setString).toHaveBeenCalledWith(''));
      expect(announceSpy).not.toHaveBeenCalledWith(expect.stringContaining('Copied exact amount'));
      expect(success).not.toHaveBeenCalledWith('success');
      useCredentialStore.setState({ epoch: epochBefore });
      resetClipboardSecretRegistry();
      setString.mockClear();
      announceSpy.mockClear();
      success.mockClear();

      // Unmount mid-flight: still registered for auto-clear coverage, but
      // no announcement or haptic over whatever replaced this screen.
      fireEvent(screen.getByLabelText('$1.23K'), 'longPress');
      await rerender(
        <ThemeProvider>
          <ThemeProbe />
        </ThemeProvider>
      );
      await waitFor(() => expect(screen.queryByLabelText('$1.23K')).toBeNull());
      // Let the delayed write land after the unmount commit.
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });
      expect(announceSpy).not.toHaveBeenCalledWith(expect.stringContaining('Copied exact amount'));
      expect(success).not.toHaveBeenCalledWith('success');
      // Registered: a wipe-style clear still removes the written figure.
      await clearCopiedSecretNow();
      expect(setString).toHaveBeenCalledWith('');
    } finally {
      useCredentialStore.setState({ epoch: epochBefore });
      setString.mockRestore();
      getString.mockRestore();
      announceSpy.mockRestore();
      resetClipboardSecretRegistry();
    }
  });
});
