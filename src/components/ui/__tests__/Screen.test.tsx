/**
 * `ScreenTitle` and the `Screen` chrome contracts:
 *
 *   - the title is a heading stop with an optional caption, identical at
 *     the top of every tab that adopts it;
 *   - scroll content is capped at 640pt and centred, pixel-identical at
 *     phone widths;
 *   - the web-only ghost Refresh exists only on web — native keeps its
 *     pull gesture;
 *   - the RefreshLine precedes the scroll content in tree order (the order
 *     a screen reader traverses) while `zIndex` keeps it painted above the
 *     ScrollView it now precedes.
 */

import { act, fireEvent } from '@testing-library/react-native';
import React from 'react';
import { Platform, RefreshControl, StyleSheet, Text as RNText, View } from 'react-native';

import { ScreenRefreshControl, useScreenRefreshDisabled, useScreenRefreshWait } from '../Screen';

import { Screen, ScreenChromeProvider, ScreenTitle } from '@/components/ui';
import { useCredentialStore } from '@/state/credential';
import { useTheme } from '@/theme/ThemeProvider';
import type { Theme } from '@/theme/tokens';
import { renderScreen } from '@/testing/screen';

function flatStyleOf(node: { props: Record<string, unknown> }): Record<string, unknown> {
  return (StyleSheet.flatten(node.props.style as never) ?? {}) as Record<string, unknown>;
}

let capturedTheme: Theme | null = null;

function ThemeProbe() {
  const theme = useTheme();
  React.useEffect(() => {
    capturedTheme = theme;
  }, [theme]);
  return null;
}

/**
 * The composite Pressable's props above a host element (the
 * `Display.test.tsx` precedent): RNTL's tree is host-only, and the host
 * never carries the Pressable's raw `style` callback (it arrives
 * pre-resolved at rest) or its `disabled` — both live on the composite, so
 * hover and the disabled wiring are asserted there.
 */
function pressablePropsOf(node: unknown): Record<string, unknown> | null {
  type Fiber = {
    type?: unknown;
    memoizedProps?: Record<string, unknown>;
    return?: Fiber | null;
  };
  let fiber = (node as { unstable_fiber?: Fiber }).unstable_fiber;
  while (fiber) {
    if (
      typeof fiber.type === 'function' &&
      (fiber.type as { name?: string }).name === 'Pressable' &&
      typeof fiber.memoizedProps?.style === 'function'
    ) {
      return fiber.memoizedProps;
    }
    fiber = fiber.return ?? undefined;
  }
  return null;
}

const originalOS = Platform.OS;

function setPlatformOS(os: string) {
  Object.defineProperty(Platform, 'OS', { value: os, configurable: true });
}

afterEach(() => {
  setPlatformOS(originalOS);
});

describe('ScreenTitle', () => {
  it('is a heading with an optional caption', async () => {
    const result = await renderScreen(<ScreenTitle title="Usage" caption="Last 30 days" />);
    const heading = result.getByRole('header');
    expect(heading).toBeTruthy();
    expect(result.getByText('Usage')).toBeTruthy();
    expect(result.getByText('Last 30 days')).toBeTruthy();
  });

  it('renders without a caption', async () => {
    const result = await renderScreen(<ScreenTitle title="Settings" />);
    expect(result.getByRole('header')).toBeTruthy();
    expect(result.getByText('Settings')).toBeTruthy();
  });
});

describe('Screen scroll chrome', () => {
  it('caps scroll content at 640, full-width and centred', async () => {
    const result = await renderScreen(
      <Screen testID="the-screen">
        <ScreenTitle title="Overview" />
      </Screen>
    );
    const scroller = result.getByTestId('the-screen');
    const container = StyleSheet.flatten(scroller.props.contentContainerStyle as never) as Record<
      string,
      unknown
    >;
    expect(container.maxWidth).toBe(640);
    expect(container.width).toBe('100%');
    expect(container.alignSelf).toBe('center');
    // Consistent bottom inset: harness insets.bottom (34) + the huge token (48).
    expect(container.paddingBottom).toBe(82);
  });

  it('shows no web refresh button on native', async () => {
    setPlatformOS('android');
    const result = await renderScreen(
      <Screen onRefresh={() => {}} refreshing={false} refreshTitle={undefined}>
        <ScreenTitle title="Overview" />
      </Screen>
    );
    expect(result.queryByTestId('screen-web-refresh')).toBeNull();
  });

  it('shows a 44pt ghost Refresh on web when onRefresh is given', async () => {
    setPlatformOS('web');
    const onRefresh = jest.fn();
    const result = await renderScreen(
      <Screen onRefresh={onRefresh} refreshing={false} refreshTitle={undefined}>
        <ScreenTitle title="Overview" />
      </Screen>
    );
    const button = result.getByTestId('screen-web-refresh');
    expect(button).toBeTruthy();
    expect(flatStyleOf(button).minHeight).toBe(44);
    expect(button.props.accessibilityRole).toBe('button');
    await result.getByRole('button', { name: 'Refresh' });
  });

  it('reserves in-flow space for the web Refresh, aligned to the 640 column at the trailing edge', async () => {
    setPlatformOS('web');
    const result = await renderScreen(
      <Screen testID="the-screen" onRefresh={() => {}} refreshing={false} refreshTitle={undefined}>
        <ScreenTitle title="Overview" />
      </Screen>
    );
    const button = result.getByTestId('screen-web-refresh');
    // In flow, not absolutely positioned over the first content row.
    const buttonStyle = flatStyleOf(button);
    expect(buttonStyle.position).toBeUndefined();
    expect(buttonStyle.top).toBeUndefined();
    expect(buttonStyle.right).toBeUndefined();

    // The row wrapping it is capped/centred with the content column and
    // pins the pill to the trailing edge (flex-end follows direction, so
    // RTL trailing is handled by layout, never a physical right inset).
    const row = flatStyleOf(result.getByTestId('screen-web-refresh-row'));
    expect(row.maxWidth).toBe(640);
    expect(row.alignSelf).toBe('center');
    expect(row.justifyContent).toBe('flex-end');
    expect(row.flexDirection).toBe('row');

    // The scroll content no longer spends the top clearance itself (the
    // row above already did): it starts one standard step below the pill.
    const scroller = result.getByTestId('the-screen');
    const container = StyleSheet.flatten(scroller.props.contentContainerStyle as never) as Record<
      string,
      unknown
    >;
    expect(container.paddingTop).toBe(8);
  });

  it('clears the floating web tab pill before the Refresh row on web-tabs', async () => {
    setPlatformOS('web');
    // `barClearance` is the fixed pill bar's band (BAR_TOP + BAR_HEIGHT +
    // spacing.lg in `_layout.web.tsx`). `edgeTop` for web-tabs is only the
    // safe-area inset, so a Refresh positioned by `edgeTop` sat *inside*
    // the pill's band — over its last tab trigger on narrow widths —
    // instead of below it beside the title. The row must spend the full
    // content clearance: safe-area top (47 in this harness) + barClearance
    // + the standard breathing step (spacing.sm, 8).
    const barClearance = 92;
    const result = await renderScreen(
      <ScreenChromeProvider chrome={{ kind: 'web-tabs', barClearance }}>
        <Screen onRefresh={() => {}} refreshing={false} refreshTitle={undefined}>
          <ScreenTitle title="Overview" />
        </Screen>
      </ScreenChromeProvider>
    );
    const row = flatStyleOf(result.getByTestId('screen-web-refresh-row'));
    expect(row.marginTop).toBe(47 + barClearance + 8);
  });

  it('shows no web refresh button when the screen has nothing to refresh', async () => {
    setPlatformOS('web');
    const result = await renderScreen(
      <Screen>
        <ScreenTitle title="Overview" />
      </Screen>
    );
    expect(result.queryByTestId('screen-web-refresh')).toBeNull();
  });

  it('reserves the 44pt web refresh row even without onRefresh, so the title never jumps', async () => {
    // Screens pass `onRefresh` only in their data branches; a conditional
    // row pushed the title down ~52pt the moment data warmed. The row is
    // now always reserved on web (empty when there is no pill).
    setPlatformOS('web');
    const result = await renderScreen(
      <Screen testID="the-screen">
        <ScreenTitle title="Overview" />
      </Screen>
    );
    expect(result.queryByTestId('screen-web-refresh')).toBeNull();
    const row = flatStyleOf(result.getByTestId('screen-web-refresh-row'));
    expect(row.minHeight).toBe(44);
    // And the scroll content spends the same single breathing step as it
    // does when the pill is present — the reserve above already paid the
    // top clearance.
    const scroller = result.getByTestId('the-screen');
    const container = StyleSheet.flatten(scroller.props.contentContainerStyle as never) as Record<
      string,
      unknown
    >;
    expect(container.paddingTop).toBe(8);
  });

  it('reserves the web refresh row in the scroll={false} branch too', async () => {
    setPlatformOS('web');
    const result = await renderScreen(
      <Screen scroll={false}>
        <ScreenTitle title="Overview" />
      </Screen>
    );
    expect(result.queryByTestId('screen-web-refresh')).toBeNull();
    expect(flatStyleOf(result.getByTestId('screen-web-refresh-row')).minHeight).toBe(44);
    expect(result.getByText('Overview')).toBeTruthy();
  });

  it('shows the busy state and the data age on the web Refresh while refreshing', async () => {
    setPlatformOS('web');
    const result = await renderScreen(
      <Screen onRefresh={() => {}} refreshing refreshTitle="Updated 3m ago">
        <ScreenTitle title="Overview" />
      </Screen>
    );
    const button = result.getByTestId('screen-web-refresh');
    expect(button.props.accessibilityLabel).toBe('Refreshing, Updated 3m ago');
    expect(button.props.accessibilityState).toEqual({ disabled: true, busy: true });
    expect(result.getByText('Refreshing…')).toBeTruthy();
    expect(result.queryByText('Refresh', { exact: true })).toBeNull();
  });

  it('folds the data age into the web Refresh label when idle', async () => {
    setPlatformOS('web');
    const result = await renderScreen(
      <Screen onRefresh={() => {}} refreshing={false} refreshTitle="Updated 3m ago">
        <ScreenTitle title="Overview" />
      </Screen>
    );
    const button = result.getByTestId('screen-web-refresh');
    expect(button.props.accessibilityLabel).toBe('Refresh, Updated 3m ago');
    expect(result.getByText('Refresh')).toBeTruthy();
  });

  it('disables the web Refresh pill while refreshDisabled (Retry-After wait) is in force', async () => {
    // The caller's handler gate stays the correctness layer; this prop only
    // stops the pill inviting a pull that would be refused — disabled, and
    // not busy (nothing is refreshing, the *wait* is what is shown).
    setPlatformOS('web');
    const onRefresh = jest.fn();
    const result = await renderScreen(
      <Screen
        onRefresh={onRefresh}
        refreshing={false}
        refreshDisabled
        refreshTitle="Updated 3m ago"
      >
        <ScreenTitle title="Overview" />
      </Screen>
    );
    const button = result.getByTestId('screen-web-refresh');
    expect(pressablePropsOf(button)?.disabled).toBe(true);
    expect(button.props.accessibilityState).toEqual({ disabled: true, busy: false });
    // The boolean form knows no duration, so the pill names the wait
    // without inventing one — a bare "Refresh" accessible name over a
    // disabled control, with the data age as its only suffix, never said
    // why the pull would be refused. The visible caption stays "Refresh"
    // (there is no honest countdown to show for a duration-less hold).
    expect(button.props.accessibilityLabel).toBe('Refresh unavailable, Updated 3m ago');
    expect(result.getByText('Refresh', { exact: true })).toBeTruthy();
    await fireEvent.press(button);
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it('disables pull-to-refresh while refreshDisabled is in force', async () => {
    const result = await renderScreen(
      <Screen
        testID="the-screen"
        onRefresh={() => {}}
        refreshing={false}
        refreshDisabled
        refreshTitle={undefined}
      >
        <ScreenTitle title="Overview" />
      </Screen>
    );
    const control = (
      result.getByTestId('the-screen').props.refreshControl as
        { props: { enabled?: boolean } } | undefined
    )?.props;
    expect(control?.enabled).toBe(false);
  });

  it('leaves pull-to-refresh enabled by default', async () => {
    const result = await renderScreen(
      <Screen testID="the-screen" onRefresh={() => {}} refreshing={false} refreshTitle={undefined}>
        <ScreenTitle title="Overview" />
      </Screen>
    );
    const control = (
      result.getByTestId('the-screen').props.refreshControl as
        { props: { enabled?: boolean } } | undefined
    )?.props;
    expect(control?.enabled).toBe(true);
  });

  it('retires refreshDisabledUntil at its deadline without a parent re-render', async () => {
    // The deadline form exists because a caller-computed boolean stays
    // `true` until the parent happens to re-render; Screen must hold the
    // one wake itself and re-enable the pill when the wait ends.
    jest.useFakeTimers();
    try {
      setPlatformOS('web');
      const onRefresh = jest.fn();
      const result = await renderScreen(
        <Screen
          onRefresh={onRefresh}
          refreshing={false}
          refreshDisabledUntil={Date.now() + 30_000}
          refreshTitle={undefined}
        >
          <ScreenTitle title="Overview" />
        </Screen>
      );
      const pill = result.getByTestId('screen-web-refresh');
      expect(pressablePropsOf(pill)?.disabled).toBe(true);
      expect(pill.props.accessibilityState).toEqual({ disabled: true, busy: false });
      await fireEvent.press(pill);
      expect(onRefresh).not.toHaveBeenCalled();

      await act(async () => {
        jest.advanceTimersByTime(30_000);
      });
      const enabled = result.getByTestId('screen-web-refresh');
      expect(pressablePropsOf(enabled)?.disabled).toBe(false);
      await fireEvent.press(enabled);
      expect(onRefresh).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('disables pull-to-refresh until refreshDisabledUntil, and not once it has passed', async () => {
    const future = await renderScreen(
      <Screen
        testID="the-screen"
        onRefresh={() => {}}
        refreshing={false}
        refreshDisabledUntil={Date.now() + 60_000}
        refreshTitle={undefined}
      >
        <ScreenTitle title="Overview" />
      </Screen>
    );
    const controlOf = (testID: string) =>
      (
        future.getByTestId(testID).props.refreshControl as
          { props: { enabled?: boolean } } | undefined
      )?.props;
    expect(controlOf('the-screen')?.enabled).toBe(false);

    const past = await renderScreen(
      <Screen
        testID="the-screen"
        onRefresh={() => {}}
        refreshing={false}
        refreshDisabledUntil={Date.now() - 1_000}
        refreshTitle={undefined}
      >
        <ScreenTitle title="Overview" />
      </Screen>
    );
    const pastControl = (
      past.getByTestId('the-screen').props.refreshControl as
        { props: { enabled?: boolean } } | undefined
    )?.props;
    expect(pastControl?.enabled).toBe(true);
  });

  it('names the wait on the web pill while deadline-disabled (visible and accessible)', async () => {
    // A disabled pill whose name is still just "Refresh, Updated …" and
    // whose caption invites a tap it would refuse is a silent dead end:
    // sighted users see the countdown caption, screen-reader users hear
    // the spelled wait in the accessible name.
    setPlatformOS('web');
    const result = await renderScreen(
      <Screen
        onRefresh={() => {}}
        refreshing={false}
        refreshDisabledUntil={Date.now() + 90_000}
        refreshTitle="Updated 3m ago"
      >
        <ScreenTitle title="Overview" />
      </Screen>
    );
    const pill = result.getByTestId('screen-web-refresh');
    expect(pressablePropsOf(pill)?.disabled).toBe(true);
    expect(pill.props.accessibilityLabel).toBe(
      'Refresh unavailable, try again in 2 minutes, Updated 3m ago'
    );
    expect(result.getByText('Refresh in 2m')).toBeTruthy();
  });

  it('keeps the named wait current at minute boundaries, then retires it at the deadline', async () => {
    // The wake must follow the label's cadence (minute boundaries above a
    // minute), not sleep straight to the deadline: otherwise the pill
    // still says "3 minutes" when 2 remain, and "30 seconds" when 3 are
    // left — and says it until an unrelated render fixes it.
    jest.useFakeTimers();
    try {
      setPlatformOS('web');
      const onRefresh = jest.fn();
      const result = await renderScreen(
        <Screen
          onRefresh={onRefresh}
          refreshing={false}
          refreshDisabledUntil={Date.now() + 150_000}
          refreshTitle="Updated 3m ago"
        >
          <ScreenTitle title="Overview" />
        </Screen>
      );
      const labelOfPill = () =>
        result.getByTestId('screen-web-refresh').props.accessibilityLabel as string;
      expect(labelOfPill()).toBe('Refresh unavailable, try again in 3 minutes, Updated 3m ago');
      expect(result.getByText('Refresh in 3m')).toBeTruthy();

      await act(async () => {
        jest.advanceTimersByTime(30_000);
      });
      expect(labelOfPill()).toBe('Refresh unavailable, try again in 2 minutes, Updated 3m ago');
      expect(result.getByText('Refresh in 2m')).toBeTruthy();
      expect(pressablePropsOf(result.getByTestId('screen-web-refresh'))?.disabled).toBe(true);

      await act(async () => {
        jest.advanceTimersByTime(120_000);
      });
      const pill = result.getByTestId('screen-web-refresh');
      expect(pressablePropsOf(pill)?.disabled).toBe(false);
      expect(pill.props.accessibilityLabel).toBe('Refresh, Updated 3m ago');
      await fireEvent.press(pill);
      expect(onRefresh).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('names the wait in the native pull title while deadline-disabled', async () => {
    const result = await renderScreen(
      <Screen
        testID="the-screen"
        onRefresh={() => {}}
        refreshing={false}
        refreshDisabledUntil={Date.now() + 90_000}
        refreshTitle="Updated 3m ago"
      >
        <ScreenTitle title="Overview" />
      </Screen>
    );
    const control = (
      result.getByTestId('the-screen').props.refreshControl as
        { props: { title?: string; enabled?: boolean } } | undefined
    )?.props;
    expect(control?.enabled).toBe(false);
    expect(control?.title).toBe('Try again in 2m');

    const booleanOnly = await renderScreen(
      <Screen
        testID="the-screen"
        onRefresh={() => {}}
        refreshing={false}
        refreshDisabled
        refreshTitle="Updated 3m ago"
      >
        <ScreenTitle title="Overview" />
      </Screen>
    );
    const booleanControl = (
      booleanOnly.getByTestId('the-screen').props.refreshControl as
        { props: { title?: string; enabled?: boolean } } | undefined
    )?.props;
    expect(booleanControl?.enabled).toBe(false);
    expect(booleanControl?.title).toBe('Refresh unavailable');
  });

  it('colours the pull spinner textTertiary on Android too, never the accent', async () => {
    // `colors` is Android-only while `tintColor` is iOS-only: pinning only
    // `tintColor` left the Android spinner brand-bright accent, against the
    // §6.9 rule the comment above the control states.
    capturedTheme = null;
    const result = await renderScreen(
      <>
        <ThemeProbe />
        <Screen
          testID="the-screen"
          onRefresh={() => {}}
          refreshing={false}
          refreshTitle={undefined}
        >
          <ScreenTitle title="Overview" />
        </Screen>
      </>
    );
    const control = (
      result.getByTestId('the-screen').props.refreshControl as
        { props: { tintColor?: string; colors?: string[] } } | undefined
    )?.props;
    const theme = () => capturedTheme;
    expect(control?.tintColor).toBe(theme()?.colors.textTertiary);
    expect(control?.colors).toEqual([theme()?.colors.textTertiary]);
    expect(control?.colors).not.toContain(theme()?.colors.accent);
  });

  function RefreshDisabledProbe() {
    const disabled = useScreenRefreshDisabled();
    return <RNText testID="refresh-disabled-probe">{disabled ? 'disabled' : 'enabled'}</RNText>;
  }

  it('publishes the deadline-retired disabled state to scroll={false} descendants', async () => {
    // A list-owning screen renders its own RefreshControl inside Screen;
    // the hook is how that control learns the wait is still running — and,
    // critically, that it has retired at the deadline via Screen's own
    // wake, with no parent re-render to recompute a local boolean.
    jest.useFakeTimers();
    try {
      const result = await renderScreen(
        <Screen
          scroll={false}
          onRefresh={() => {}}
          refreshing={false}
          refreshDisabledUntil={Date.now() + 30_000}
          refreshTitle={undefined}
        >
          <RefreshDisabledProbe />
        </Screen>
      );
      expect(result.getByTestId('refresh-disabled-probe').props.children).toBe('disabled');

      await act(async () => {
        jest.advanceTimersByTime(30_000);
      });
      expect(result.getByTestId('refresh-disabled-probe').props.children).toBe('enabled');
    } finally {
      jest.useRealTimers();
    }
  });

  it('publishes refreshDisabled (boolean form) and defaults to enabled outside Screen', async () => {
    const inside = await renderScreen(
      <Screen scroll={false} refreshDisabled>
        <RefreshDisabledProbe />
      </Screen>
    );
    expect(inside.getByTestId('refresh-disabled-probe').props.children).toBe('disabled');

    const outside = await renderScreen(<RefreshDisabledProbe />);
    expect(outside.getByTestId('refresh-disabled-probe').props.children).toBe('enabled');
  });

  function RefreshWaitProbe() {
    const wait = useScreenRefreshWait();
    return (
      <RNText testID="refresh-wait-probe">
        {wait.disabled ? `disabled:${Math.round(wait.remainingMs / 1000)}` : 'enabled'}
      </RNText>
    );
  }

  it('publishes the remaining wait to descendants and retires it at the deadline', async () => {
    jest.useFakeTimers();
    try {
      const result = await renderScreen(
        <Screen
          scroll={false}
          onRefresh={() => {}}
          refreshing={false}
          refreshDisabledUntil={Date.now() + 90_000}
          refreshTitle={undefined}
        >
          <RefreshWaitProbe />
        </Screen>
      );
      expect(result.getByTestId('refresh-wait-probe').props.children).toBe('disabled:90');

      await act(async () => {
        jest.advanceTimersByTime(30_000);
      });
      expect(result.getByTestId('refresh-wait-probe').props.children).toBe('disabled:60');

      await act(async () => {
        jest.advanceTimersByTime(60_000);
      });
      expect(result.getByTestId('refresh-wait-probe').props.children).toBe('enabled');
    } finally {
      jest.useRealTimers();
    }
  });

  it('ScreenRefreshControl gates and names the wait as a Screen descendant', async () => {
    // The shared descendant wrapper the list-owning screens adopt: it
    // reads the wait *inside* Screen (its parent cannot), disables the
    // native control while held, and titles the pull with the wait
    // instead of the data age; enabled, it shows the age and is enabled.
    const propsOfControl = (result: Awaited<ReturnType<typeof renderScreen>>) => {
      type FiberLike = {
        type?: unknown;
        child?: FiberLike | null;
        sibling?: FiberLike | null;
        memoizedProps?: Record<string, unknown> | null;
      };
      const stack: FiberLike[] = [
        result.getByTestId('refresh-control-wrap').unstable_fiber as unknown as FiberLike,
      ];
      while (stack.length > 0) {
        const fiber = stack.pop() as FiberLike;
        if (fiber.type === RefreshControl) return fiber.memoizedProps ?? undefined;
        if (fiber.sibling) stack.push(fiber.sibling);
        if (fiber.child) stack.push(fiber.child);
      }
      return undefined;
    };

    const held = await renderScreen(
      <Screen
        scroll={false}
        onRefresh={() => {}}
        refreshing={false}
        refreshDisabledUntil={Date.now() + 90_000}
        refreshTitle={undefined}
      >
        <View testID="refresh-control-wrap">
          <ScreenRefreshControl refreshing={false} onRefresh={() => {}} title="Updated 3m ago">
            <RNText>list</RNText>
          </ScreenRefreshControl>
        </View>
      </Screen>
    );
    expect(propsOfControl(held)?.enabled).toBe(false);
    expect(propsOfControl(held)?.title).toBe('Try again in 2m');

    const free = await renderScreen(
      <Screen scroll={false} onRefresh={() => {}} refreshing={false} refreshTitle={undefined}>
        <View testID="refresh-control-wrap">
          <ScreenRefreshControl refreshing={false} onRefresh={() => {}} title="Updated 3m ago">
            <RNText>list</RNText>
          </ScreenRefreshControl>
        </View>
      </Screen>
    );
    expect(propsOfControl(free)?.enabled).toBe(true);
    expect(propsOfControl(free)?.title).toBe('Updated 3m ago');
  });

  // react-native-web supplies `hovered` to the style callback at runtime;
  // the host element's style arrives pre-resolved at rest, so drive the
  // composite Pressable's own callback directly (the `Display.test`
  // precedent). Hover takes the pressed wash and a stronger border.
  async function flatPillStyleFor(
    flags: { refreshing: boolean; refreshDisabled?: boolean },
    state: { pressed: boolean; hovered?: boolean; focused?: boolean }
  ): Promise<Record<string, unknown>> {
    setPlatformOS('web');
    capturedTheme = null;
    const result = await renderScreen(
      <>
        <ThemeProbe />
        <Screen
          onRefresh={() => {}}
          refreshing={flags.refreshing}
          refreshDisabled={flags.refreshDisabled}
          refreshTitle={undefined}
        >
          <ScreenTitle title="Overview" />
        </Screen>
      </>
    );
    const styleFn = pressablePropsOf(result.getByTestId('screen-web-refresh'))?.style as (
      s: typeof state
    ) => unknown;
    expect(styleFn).toBeDefined();
    return (StyleSheet.flatten(styleFn(state) as never) ?? {}) as Record<string, unknown>;
  }

  it('washes the web Refresh pill on hover and press, with a stronger border on hover', async () => {
    const rest = await flatPillStyleFor({ refreshing: false }, { pressed: false, hovered: false });
    expect(rest.backgroundColor).toBe(capturedTheme?.colors.surfaceElevated);
    expect(rest.borderColor).toBe(capturedTheme?.colors.border);
  });

  it('takes surfacePressed and borderStrong on hover', async () => {
    const hovered = await flatPillStyleFor(
      { refreshing: false },
      { pressed: false, hovered: true }
    );
    expect(hovered.backgroundColor).toBe(capturedTheme?.colors.surfacePressed);
    expect(hovered.borderColor).toBe(capturedTheme?.colors.borderStrong);
  });

  it('takes surfacePressed on press, with no pressed opacity over the wash', async () => {
    const pressed = await flatPillStyleFor({ refreshing: false }, { pressed: true });
    expect(pressed.backgroundColor).toBe(capturedTheme?.colors.surfacePressed);
    // Compositing press opacity over the wash washes the accent caption
    // below the house contrast rule; the fill change alone is the feedback.
    expect(pressed.opacity).toBeUndefined();
  });

  it('does not wash on hover while refreshing', async () => {
    const hovered = await flatPillStyleFor({ refreshing: true }, { pressed: false, hovered: true });
    expect(hovered.backgroundColor).toBe(capturedTheme?.colors.surfaceElevated);
    expect(hovered.borderColor).toBe(capturedTheme?.colors.border);
  });

  it('does not wash on hover while refreshDisabled', async () => {
    const hovered = await flatPillStyleFor(
      { refreshing: false, refreshDisabled: true },
      { pressed: false, hovered: true }
    );
    expect(hovered.backgroundColor).toBe(capturedTheme?.colors.surfaceElevated);
    expect(hovered.borderColor).toBe(capturedTheme?.colors.border);
  });
});

describe('Screen RefreshLine order', () => {
  /** Instance (tree / traversal) order, by identity — the walk `a11y.test` uses. */
  function instancesInOrder(root: unknown): unknown[] {
    const order: unknown[] = [];
    const walk = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      order.push(node);
      const children = (node as { children?: unknown[] }).children;
      if (Array.isArray(children)) children.forEach(walk);
    };
    walk(root);
    return order;
  }

  it('reaches a screen reader before the scroll content it sits above', async () => {
    const result = await renderScreen(
      <Screen testID="the-screen" onRefresh={() => {}} refreshing refreshTitle={undefined}>
        <ScreenTitle title="Overview" />
      </Screen>
    );
    const line = result.getByTestId('refresh-line');
    expect(line.props.accessibilityRole).toBe('progressbar');
    expect(line.props.accessibilityLabel).toBe('Refreshing');

    // Tree order is traversal order: with the line after the ScrollView a
    // screen reader heard every line of content first and "Refreshing" only
    // after the last element, though the rule is pinned to the top edge.
    const order = instancesInOrder(result.root);
    const scroller = result.getByTestId('the-screen');
    const heading = result.getByRole('header');
    expect(order.indexOf(line)).toBeGreaterThan(-1);
    expect(order.indexOf(line)).toBeLessThan(order.indexOf(scroller));
    expect(order.indexOf(line)).toBeLessThan(order.indexOf(heading));
  });

  it('paints above the ScrollView ground where its top overlaps it', async () => {
    // iOS native tabs: the screen adds no top padding (the host scrolls
    // content under the status bar), so the line's top is the full status-bar
    // inset (47 in this harness) and the line overlaps the ScrollView's
    // bounds. As the earlier sibling it would be buried under the
    // ScrollView's opaque ground without the elevation `zIndex` gives it
    // (Android elevation, CSS z-index on web) — later siblings paint on top.
    setPlatformOS('ios');
    const result = await renderScreen(
      <ScreenChromeProvider chrome={{ kind: 'native-tabs' }}>
        <Screen testID="the-screen" onRefresh={() => {}} refreshing refreshTitle={undefined}>
          <ScreenTitle title="Overview" />
        </Screen>
      </ScreenChromeProvider>
    );
    const style = flatStyleOf(result.getByTestId('refresh-line'));
    expect(style.position).toBe('absolute');
    expect(style.top).toBe(47);
    expect(style.zIndex).toBe(1);
  });

  it('renders no refresh line when not refreshing', async () => {
    const result = await renderScreen(
      <Screen testID="the-screen" onRefresh={() => {}} refreshing={false} refreshTitle={undefined}>
        <ScreenTitle title="Overview" />
      </Screen>
    );
    expect(result.queryByTestId('refresh-line')).toBeNull();
  });

  it('sits below the opaque status-bar band on Android native tabs, not under the clock', async () => {
    // Regression: the line's top was `edgeTop - opaqueTop`, which is 0 on
    // Android native tabs (both are the status-bar inset) — the accent
    // rule crossed the clock/icons. It must sit at the band's bottom edge.
    setPlatformOS('android');
    const result = await renderScreen(
      <ScreenChromeProvider chrome={{ kind: 'native-tabs' }}>
        <Screen testID="the-screen" onRefresh={() => {}} refreshing refreshTitle={undefined}>
          <ScreenTitle title="Overview" />
        </Screen>
      </ScreenChromeProvider>
    );
    const style = flatStyleOf(result.getByTestId('refresh-line'));
    expect(style.top).toBe(47);
    expect(style.zIndex).toBe(1);
  });

  it('renders the refresh line in the scroll={false} branch, before its content', async () => {
    // List-owning screens (Members/Models/Keys/…) pass `refreshing` with
    // `scroll={false}`; without the line they had no progressbar stop and
    // no busy styling at all while their lists refreshed underneath.
    const result = await renderScreen(
      <Screen scroll={false} onRefresh={() => {}} refreshing refreshTitle={undefined}>
        <ScreenTitle title="Overview" />
      </Screen>
    );
    const line = result.getByTestId('refresh-line');
    expect(line.props.accessibilityRole).toBe('progressbar');
    expect(line.props.accessibilityLabel).toBe('Refreshing');
    const order = instancesInOrder(result.root);
    expect(order.indexOf(line)).toBeLessThan(order.indexOf(result.getByRole('header')));
  });

  it('pins the scroll={false} refresh line below the Android status-bar band', async () => {
    setPlatformOS('android');
    const result = await renderScreen(
      <ScreenChromeProvider chrome={{ kind: 'native-tabs' }}>
        <Screen scroll={false} onRefresh={() => {}} refreshing refreshTitle={undefined}>
          <ScreenTitle title="Overview" />
        </Screen>
      </ScreenChromeProvider>
    );
    expect(flatStyleOf(result.getByTestId('refresh-line')).top).toBe(47);
  });

  it('renders no refresh line in the scroll={false} branch when idle', async () => {
    const result = await renderScreen(
      <Screen scroll={false} onRefresh={() => {}} refreshing={false} refreshTitle={undefined}>
        <ScreenTitle title="Overview" />
      </Screen>
    );
    expect(result.queryByTestId('refresh-line')).toBeNull();
  });
});

describe('Screen blurred-tab epoch gate', () => {
  it('holds a blurred tab on an ordinary update, then releases it on a credential-epoch change', async () => {
    // The gate's contract, with the epoch bypass: while blurred the held
    // element tree wins (theme-only freeze), but a wipe/disconnect bumps
    // the credential epoch and must release pre-wipe account data held in
    // blurred tabs — the wipe deliberately does not navigate away. After
    // that single release the freeze must RE-ENGAGE: `epochAtFocus` advances
    // in an effect after the release commit, so later same-epoch blurred
    // updates are held again until focus (the bypass previously left
    // `focused={true}` on the gate forever, and the next theme flip
    // repainted the blurred tree immediately).
    const router = jest.requireMock('expo-router') as { useIsFocused: () => boolean };
    const originalUseIsFocused = router.useIsFocused;
    let focusedNow = false;
    router.useIsFocused = () => focusedNow;
    const labelSetter: { current: (label: string) => void } = { current: () => {} };
    function EpochProbe() {
      const [label, setLabel] = React.useState('before wipe');
      React.useEffect(() => {
        labelSetter.current = setLabel;
      }, []);
      return (
        <Screen>
          <ScreenTitle title={label} />
        </Screen>
      );
    }
    try {
      const result = await renderScreen(
        <ScreenChromeProvider chrome={{ kind: 'native-tabs' }}>
          <EpochProbe />
        </ScreenChromeProvider>
      );
      expect(result.getByText('before wipe')).toBeTruthy();

      // An ordinary (non-epoch) update while blurred stays held.
      await act(async () => {
        labelSetter.current('after wipe');
      });
      expect(result.getByText('before wipe')).toBeTruthy();
      expect(result.queryByText('after wipe')).toBeNull();

      // The credential epoch moving (wipe / disconnect / auth-invalid)
      // releases the held tree onto the current children.
      await act(async () => {
        useCredentialStore.setState({ epoch: 99 });
      });
      expect(result.getByText('after wipe')).toBeTruthy();
      expect(result.queryByText('before wipe')).toBeNull();

      // The freeze re-engages after that one release: an ordinary update
      // in the SAME epoch, still blurred, is held again — the bypass must
      // not leave the gate open for the tab's remaining blurred life.
      await act(async () => {
        labelSetter.current('later same-epoch update');
      });
      expect(result.getByText('after wipe')).toBeTruthy();
      expect(result.queryByText('later same-epoch update')).toBeNull();

      // Focus catches the tab up to the current children.
      focusedNow = true;
      await act(async () => {
        labelSetter.current('caught up at focus');
      });
      expect(result.getByText('caught up at focus')).toBeTruthy();
      expect(result.queryByText('after wipe')).toBeNull();
    } finally {
      router.useIsFocused = originalUseIsFocused;
    }
  });
});

// Type pin (checked by `pnpm typecheck`, not Jest): wiring `onRefresh`
// without an explicit `refreshTitle` must not compile — that omission is
// what left most screens with a silently blank §6.9 refresh title. If the
// discriminated union is ever loosened, the unused `@ts-expect-error`
// becomes a typecheck error.
const screenWithoutRefreshTitle = (
  // @ts-expect-error refreshTitle is required whenever onRefresh is wired
  <Screen onRefresh={() => {}}>
    <ScreenTitle title="Overview" />
  </Screen>
);
void screenWithoutRefreshTitle;
