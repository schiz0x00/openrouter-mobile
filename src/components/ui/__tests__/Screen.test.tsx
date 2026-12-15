/**
 * `ScreenTitle`/`Screen` contracts: heading title, 640pt centred column,
 * web-only Refresh pill, RefreshLine first in traversal order, epoch gate.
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

/** Props of the ScrollView's RefreshControl element, if rendered. */
function refreshControlPropsOf(result: Awaited<ReturnType<typeof renderScreen>>) {
  type ControlProps = { enabled?: boolean; title?: string; tintColor?: string; colors?: string[] };
  return (
    result.getByTestId('the-screen').props.refreshControl as { props: ControlProps } | undefined
  )?.props;
}
let capturedTheme: Theme | null = null;

function ThemeProbe() {
  const theme = useTheme();
  React.useEffect(() => {
    capturedTheme = theme;
  }, [theme]);
  return null;
}

/** Composite Pressable props above the host element (the style callback / disabled live there). */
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
    // The row must spend the full clearance (safe-area top + barClearance +
    // spacing.sm), not sit inside the floating pill bar's band.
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
    // The boolean form knows no duration: name the wait without inventing
    // one; the visible caption stays "Refresh".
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
    const control = refreshControlPropsOf(result);
    expect(control?.enabled).toBe(false);
  });

  it('leaves pull-to-refresh enabled by default', async () => {
    const result = await renderScreen(
      <Screen testID="the-screen" onRefresh={() => {}} refreshing={false} refreshTitle={undefined}>
        <ScreenTitle title="Overview" />
      </Screen>
    );
    const control = refreshControlPropsOf(result);
    expect(control?.enabled).toBe(true);
  });

  it('retires refreshDisabledUntil at its deadline without a parent re-render', async () => {
    // Screen must hold the wake itself and re-enable the pill at the deadline.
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
    expect(refreshControlPropsOf(future)?.enabled).toBe(false);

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
    expect(refreshControlPropsOf(past)?.enabled).toBe(true);
  });

  it('names the wait on the web pill while deadline-disabled (visible and accessible)', async () => {
    // Sighted users see the countdown caption; screen-reader users hear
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
    // The wake follows the label cadence (minute boundaries, then
    // per-second), so the named wait stays current until the deadline.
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
    const control = refreshControlPropsOf(result);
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
    const booleanControl = refreshControlPropsOf(booleanOnly);
    expect(booleanControl?.enabled).toBe(false);
    expect(booleanControl?.title).toBe('Refresh unavailable');
  });

  it('colours the pull spinner textTertiary on Android too, never the accent', async () => {
    // `colors` is Android-only, `tintColor` iOS-only: pin both to textTertiary.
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
    const control = refreshControlPropsOf(result);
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
    // The hook must report disabled while held and enabled after the
    // deadline — via Screen's own wake, with no parent re-render.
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
    // The shared descendant wrapper: reads the wait inside Screen, disables
    // the control while held, and names the wait instead of the data age.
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

  // react-native-web supplies `hovered` at runtime; drive the composite
  // Pressable's style callback directly (the Display.test precedent).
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

    // Tree order is traversal order: the line must come before the scroller
    // and its heading, even though it paints above the scroller.
    const order = instancesInOrder(result.root);
    const scroller = result.getByTestId('the-screen');
    const heading = result.getByRole('header');
    expect(order.indexOf(line)).toBeGreaterThan(-1);
    expect(order.indexOf(line)).toBeLessThan(order.indexOf(scroller));
    expect(order.indexOf(line)).toBeLessThan(order.indexOf(heading));
  });

  it('paints above the ScrollView ground where its top overlaps it', async () => {
    // iOS native tabs: no top padding, so the line's top is the status-bar
    // inset and it overlaps the ScrollView — `zIndex` keeps it painted above.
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
    // The line sits below the opaque band (its bottom edge), not under the clock.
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
    // List-owning screens (scroll={false}) still need the progressbar stop
    // and busy styling while their lists refresh underneath.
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
    // While blurred the held tree wins, but a credential-epoch change must
    // release it once (stale account data must not outlive a wipe), then the
    // freeze re-engages for later same-epoch updates until focus.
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

// Type pin (typecheck, not Jest): omitting `refreshTitle` with `onRefresh`
// must not compile; if the union loosens, `@ts-expect-error` becomes an error.
const screenWithoutRefreshTitle = (
  // @ts-expect-error refreshTitle is required whenever onRefresh is wired
  <Screen onRefresh={() => {}}>
    <ScreenTitle title="Overview" />
  </Screen>
);
void screenWithoutRefreshTitle;
