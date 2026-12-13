/**
 * The tab shell contract (W2-7).
 *
 * Native: all five labels present with Android's label visibility pinned to
 * `labeled` (the SDK 57 name for Material's all-labels mode — `auto` shows
 * only the selected label at five tabs, so mixed presence shipped by
 * default) — except above the charts' 1.3x font-scale cap, where Android
 * falls back to `selected` so enlarged labels fit their widened active slot
 * instead of ellipsizing (iOS stays `labeled` at every scale). The indicator
 * sits on the dedicated `tabIndicatorActive` token, the inactive tint on
 * `tabIconInactive`, and the Models cube is verified on both platforms
 * (`cube.fill` SF / `box` Material).
 *
 * Web: all five pill labels render, every pill meets the 44pt touch minimum
 * in its rendered style, and the active pill rests on `accentSubtle`. The
 * pressed branch is simulated with the responder grant `Button.test.tsx`
 * uses; hover shares the same wash variable on web (react-native-web
 * supplies `hovered`, the native renderer never does), so pinning the
 * pressed wash pins the hover wash choice too. Focus remains typecheck-only.
 *
 * Both native modules (`unstable-native-tabs`, `expo-router/ui`) are mocked
 * as passthroughs that capture the props the layouts hand them — the real
 * tab hosts need a native/web runtime this suite does not have, and the
 * contract under test is exactly those props plus the pill styles.
 */

import { fireEvent, screen } from '@testing-library/react-native';
import React from 'react';
import { PixelRatio, Platform, StyleSheet } from 'react-native';

/* eslint-disable import/no-duplicates -- native and web are platform variants of one route file */
import TabsLayout from '../_layout';
import WebTabsLayout from '../_layout.web';
/* eslint-enable import/no-duplicates */
import { useTheme } from '@/theme/ThemeProvider';
import type { Theme } from '@/theme/tokens';
import { renderScreen } from '@/testing/screen';

interface CapturedNativeTabsProps {
  labelVisibilityMode?: string;
  indicatorColor?: string;
  tintColor?: string;
  iconColor?: { default?: string; selected?: string } | string;
}

interface CapturedIconProps {
  sf?: string;
  md?: string;
}

const capture = (): {
  nativeTabsProps?: CapturedNativeTabsProps;
  nativeIcons: CapturedIconProps[];
} => {
  const store = globalThis as unknown as {
    __tabsLayoutCapture?: {
      nativeTabsProps?: CapturedNativeTabsProps;
      nativeIcons: CapturedIconProps[];
    };
  };
  store.__tabsLayoutCapture ??= { nativeIcons: [] };
  return store.__tabsLayoutCapture;
};

jest.mock('expo-router/unstable-native-tabs', () => {
  const ReactMock = require('react') as typeof React;
  const { Text: RNText } = require('react-native') as typeof import('react-native');

  function NativeTabs(props: CapturedNativeTabsProps & { children?: React.ReactNode }) {
    const store = globalThis as unknown as {
      __tabsLayoutCapture?: {
        nativeTabsProps?: CapturedNativeTabsProps;
        nativeIcons: CapturedIconProps[];
      };
    };
    store.__tabsLayoutCapture ??= { nativeIcons: [] };
    store.__tabsLayoutCapture.nativeTabsProps = props;
    return ReactMock.createElement(ReactMock.Fragment, null, props.children);
  }
  NativeTabs.Trigger = Object.assign(
    (props: { children?: React.ReactNode }) =>
      ReactMock.createElement(ReactMock.Fragment, null, props.children),
    {
      Label: (props: { children?: React.ReactNode }) =>
        ReactMock.createElement(RNText, null, props.children),
      Icon: (props: CapturedIconProps) => {
        const store = globalThis as unknown as {
          __tabsLayoutCapture?: {
            nativeTabsProps?: CapturedNativeTabsProps;
            nativeIcons: CapturedIconProps[];
          };
        };
        store.__tabsLayoutCapture ??= { nativeIcons: [] };
        store.__tabsLayoutCapture.nativeIcons.push(props);
        return null;
      },
    }
  );
  return { NativeTabs };
});

jest.mock('expo-router/ui', () => {
  const ReactMock = require('react') as typeof React;
  const { View } = require('react-native') as typeof import('react-native');

  return {
    Tabs: (props: { children?: React.ReactNode; style?: unknown }) =>
      ReactMock.createElement(
        View,
        { style: props.style as React.ComponentProps<typeof View>['style'] },
        props.children
      ),
    TabList: (props: { children?: React.ReactNode; style?: unknown }) =>
      ReactMock.createElement(
        View,
        { style: props.style as React.ComponentProps<typeof View>['style'] },
        props.children
      ),
    TabSlot: () => null,
    TabTrigger: (props: { children?: React.ReactNode; name?: string; href?: string }) => {
      const child = ReactMock.Children.only(props.children) as React.ReactElement;
      return ReactMock.cloneElement(child, {
        isFocused: props.name === 'index',
        href: props.href,
      } as Record<string, unknown>);
    },
  };
});

let capturedTheme: Theme | null = null;

function ThemeProbe() {
  const theme = useTheme();
  React.useEffect(() => {
    capturedTheme = theme;
  }, [theme]);
  return null;
}

function flatStyleOf(style: unknown): Record<string, unknown> {
  return (StyleSheet.flatten(style as never) ?? {}) as Record<string, unknown>;
}

/**
 * The responder events a real touch drives through Pressability, as in
 * `Button.test.tsx`: granting the responder flips the pill into its pressed
 * state, so the host style re-resolves with the pressed wash applied.
 */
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

const TAB_LABELS = ['Overview', 'Usage', 'Models', 'Keys', 'Settings'] as const;

const originalOS = Platform.OS;

function setPlatformOS(os: string) {
  Object.defineProperty(Platform, 'OS', { value: os, configurable: true });
}

/** Pins the system font scale the layout reads, as DonutChart.test.tsx does. */
function mockFontScale(scale: number) {
  return jest.spyOn(PixelRatio, 'getFontScale').mockReturnValue(scale);
}

describe('native tab layout', () => {
  beforeEach(() => {
    capture().nativeIcons.length = 0;
    capturedTheme = null;
  });

  afterEach(() => {
    setPlatformOS(originalOS);
  });

  it('shows all five labels, pins Android visibility to labeled, and tints from the tab tokens', async () => {
    // At a normal font scale Android keeps every label on screen.
    setPlatformOS('android');
    const spy = mockFontScale(1);
    try {
      await renderScreen(
        <>
          <ThemeProbe />
          <TabsLayout />
        </>
      );
    } finally {
      spy.mockRestore();
    }

    for (const label of TAB_LABELS) {
      expect(screen.getByText(label)).toBeTruthy();
    }

    const props = capture().nativeTabsProps;
    const theme = capturedTheme;
    if (!theme || !props) throw new Error('tab layout did not render under a theme');
    expect(props.labelVisibilityMode).toBe('labeled');
    expect(props.indicatorColor).toBe(theme.colors.tabIndicatorActive);
    expect(props.tintColor).toBe(theme.colors.accent);
    expect(props.iconColor).toEqual({
      default: theme.colors.tabIconInactive,
      selected: theme.colors.accent,
    });
  });

  it('falls back to selected-only labels on Android above a 1.3x font scale', async () => {
    setPlatformOS('android');
    const spy = mockFontScale(2);
    try {
      await renderScreen(<TabsLayout />);
    } finally {
      spy.mockRestore();
    }

    expect(capture().nativeTabsProps?.labelVisibilityMode).toBe('selected');
    // The labels stay in the tree for TalkBack; only Material's sighted
    // rendering narrows to the selected tab.
    for (const label of TAB_LABELS) {
      expect(screen.getByText(label)).toBeTruthy();
    }
  });

  it('keeps Android labels labeled at exactly the 1.3x cap', async () => {
    setPlatformOS('android');
    const spy = mockFontScale(1.3);
    try {
      await renderScreen(<TabsLayout />);
    } finally {
      spy.mockRestore();
    }

    expect(capture().nativeTabsProps?.labelVisibilityMode).toBe('labeled');
  });

  it('keeps labels labeled on iOS even above a 1.3x font scale', async () => {
    // The visibility gate is Android-only: iOS labels are fixed-size, so a
    // large font scale cannot ellipsize them and the mode stays pinned.
    setPlatformOS('ios');
    const spy = mockFontScale(2);
    try {
      await renderScreen(<TabsLayout />);
    } finally {
      spy.mockRestore();
    }

    expect(capture().nativeTabsProps?.labelVisibilityMode).toBe('labeled');
  });

  it('uses a verified cube glyph for Models on both platforms', async () => {
    await renderScreen(<TabsLayout />);

    // The theme gate renders children twice while it settles, so the same
    // five icons can be captured twice; the contract is the set, in order.
    const icons = capture().nativeIcons;
    const distinct = icons.filter(
      (icon, index) => icons.findIndex((candidate) => candidate.sf === icon.sf) === index
    );
    expect(distinct).toHaveLength(5);
    // SF `cube.fill` is in sf-symbols-typescript; Material `box` is a key of
    // expo-symbols' shipped Android symbol table (which has no `cube` key).
    // Both are type-checked AndroidSymbol/SFSymbol names, so a rename that
    // leaves the tables fails pnpm typecheck rather than shipping blank.
    expect(distinct[2]).toEqual({ sf: 'cube.fill', md: 'box' });
  });
});

describe('web tab layout', () => {
  beforeEach(() => {
    capturedTheme = null;
    // The shared expo-router stub has no usePathname; this layout is its only
    // reader here, so answer the current route directly.
    const routerModule = jest.requireMock('expo-router') as Record<string, unknown>;
    routerModule.usePathname = () => '/';
  });

  it('renders all five pill labels', async () => {
    await renderScreen(
      <>
        <ThemeProbe />
        <WebTabsLayout />
      </>
    );

    for (const label of TAB_LABELS) {
      expect(screen.getByText(label)).toBeTruthy();
    }
    expect(screen.getAllByRole('link')).toHaveLength(5);
  });

  it('gives every pill the 44pt touch minimum in its rendered style', async () => {
    await renderScreen(<WebTabsLayout />);

    // Pills render in tab order (Overview first); the resting host style is
    // the trigger style with the style-callback branches resolved idle.
    for (const pill of screen.getAllByRole('link')) {
      const flat = flatStyleOf(pill.props.style);
      expect(typeof flat.minHeight).toBe('number');
      expect(flat.minHeight as number).toBeGreaterThanOrEqual(44);
    }
  });

  it('rests the active pill on accentSubtle and leaves the others unfilled', async () => {
    await renderScreen(
      <>
        <ThemeProbe />
        <WebTabsLayout />
      </>
    );
    const theme = capturedTheme;
    if (!theme) throw new Error('web layout did not render under a theme');

    const pills = screen.getAllByRole('link');
    const activePill = pills[0];
    if (!activePill) throw new Error('no web pills rendered');
    expect(flatStyleOf(activePill.props.style).backgroundColor).toBe(theme.colors.accentSubtle);
    for (const pill of pills.slice(1)) {
      expect(flatStyleOf(pill.props.style).backgroundColor).toBeUndefined();
    }
  });

  it('washes the pressed active pill with selectedSubtle, never accentMuted', async () => {
    await renderScreen(
      <>
        <ThemeProbe />
        <WebTabsLayout />
      </>
    );
    const theme = capturedTheme;
    if (!theme) throw new Error('web layout did not render under a theme');

    const pills = screen.getAllByRole('link');
    const activePill = pills[0];
    if (!activePill) throw new Error('no web pills rendered');
    await fireEvent(activePill, 'responderGrant', touchEvent);

    // The focused label is `accent` on this wash in both themes, so the
    // pressed/hover wash must be a ground `accent` clears 4.5:1 on.
    // `accentMuted` fails that in light (4.24:1 — pinned in tokens.test.ts),
    // while `selectedSubtle` is one step stronger than the resting
    // `accentSubtle` and clears it in both themes. Hover uses the same
    // `activeWash` variable on web, so this pins the hover wash as well.
    const pressedWash = flatStyleOf(activePill.props.style).backgroundColor;
    expect(pressedWash).toBe(theme.colors.selectedSubtle);
    expect(pressedWash).not.toBe(theme.colors.accentMuted);
  });

  it('washes a pressed inactive pill with surfacePressed', async () => {
    await renderScreen(
      <>
        <ThemeProbe />
        <WebTabsLayout />
      </>
    );
    const theme = capturedTheme;
    if (!theme) throw new Error('web layout did not render under a theme');

    const pills = screen.getAllByRole('link');
    const inactivePill = pills[1];
    if (!inactivePill) throw new Error('no inactive web pill rendered');
    await fireEvent(inactivePill, 'responderGrant', touchEvent);

    expect(flatStyleOf(inactivePill.props.style).backgroundColor).toBe(theme.colors.surfacePressed);
  });
});
