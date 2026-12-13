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

import { act } from '@testing-library/react-native';
import React from 'react';
import { Platform, StyleSheet } from 'react-native';

import { Screen, ScreenChromeProvider, ScreenTitle } from '@/components/ui';
import { useCredentialStore } from '@/state/credential';
import { renderScreen } from '@/testing/screen';

function flatStyleOf(node: { props: Record<string, unknown> }): Record<string, unknown> {
  return (StyleSheet.flatten(node.props.style as never) ?? {}) as Record<string, unknown>;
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
      <Screen onRefresh={() => {}} refreshing={false}>
        <ScreenTitle title="Overview" />
      </Screen>
    );
    expect(result.queryByTestId('screen-web-refresh')).toBeNull();
  });

  it('shows a 44pt ghost Refresh on web when onRefresh is given', async () => {
    setPlatformOS('web');
    const onRefresh = jest.fn();
    const result = await renderScreen(
      <Screen onRefresh={onRefresh} refreshing={false}>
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
      <Screen testID="the-screen" onRefresh={() => {}} refreshing={false}>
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
        <Screen onRefresh={() => {}} refreshing={false}>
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
      <Screen testID="the-screen" onRefresh={() => {}} refreshing>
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
        <Screen testID="the-screen" onRefresh={() => {}} refreshing>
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
      <Screen testID="the-screen" onRefresh={() => {}} refreshing={false}>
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
        <Screen testID="the-screen" onRefresh={() => {}} refreshing>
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
      <Screen scroll={false} onRefresh={() => {}} refreshing>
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
        <Screen scroll={false} onRefresh={() => {}} refreshing>
          <ScreenTitle title="Overview" />
        </Screen>
      </ScreenChromeProvider>
    );
    expect(flatStyleOf(result.getByTestId('refresh-line')).top).toBe(47);
  });

  it('renders no refresh line in the scroll={false} branch when idle', async () => {
    const result = await renderScreen(
      <Screen scroll={false} onRefresh={() => {}} refreshing={false}>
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
    // blurred tabs — the wipe deliberately does not navigate away.
    const router = jest.requireMock('expo-router') as { useIsFocused: () => boolean };
    const originalUseIsFocused = router.useIsFocused;
    router.useIsFocused = () => false;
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
    } finally {
      router.useIsFocused = originalUseIsFocused;
    }
  });
});
