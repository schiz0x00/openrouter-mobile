/**
 * The tab shell contract. Native: all five labels present, Android label
 * visibility pinned to `labeled` except above the 1.3x font-scale cap where
 * it falls back to `selected` (iOS stays `labeled`); indicator/tint tokens
 * and the Models cube glyph on both platforms. Web: all five pills render
 * at the 44pt minimum, the active pill rests on `accentSubtle`, pressed
 * pills wash (hover shares the wash variable, so pressed pins hover too),
 * and below 480px the pills tighten so all five fit a phone.
 *
 * The native modules are mocked as passthroughs capturing the props the
 * layouts hand them; the web mock captures `TabList`'s landmark props (the
 * scroll effect selects `[role="navigation"][aria-label="Main"]`) and
 * tracks focus from the per-test pathname, so deep links render truly.
 */

import { act, fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, Platform, StyleSheet } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

/* eslint-disable import/no-duplicates -- native and web are platform variants of one route file */
import TabsLayout from '../_layout';
import WebTabsLayout from '../_layout.web';
/* eslint-enable import/no-duplicates */
import { ThemeProvider, useTheme } from '@/theme/ThemeProvider';
import { Spacing, darkTheme, lightTheme, type Theme } from '@/theme/tokens';
import { contrastRatio, renderScreen } from '@/testing/screen';

interface CapturedNativeTabsProps {
  labelVisibilityMode?: string;
  backgroundColor?: string;
  indicatorColor?: string;
  tintColor?: string;
  iconColor?: { default?: string; selected?: string } | string;
  labelStyle?: {
    default?: { color?: string };
    selected?: { color?: string };
  };
}

interface CapturedTabListProps {
  role?: string;
  accessibilityLabel?: string;
}

interface CapturedIconProps {
  sf?: string;
  md?: string;
}

const capture = (): {
  nativeTabsProps?: CapturedNativeTabsProps;
  nativeIcons: CapturedIconProps[];
  tabListProps?: CapturedTabListProps;
} => {
  const store = globalThis as unknown as {
    __tabsLayoutCapture?: {
      nativeTabsProps?: CapturedNativeTabsProps;
      nativeIcons: CapturedIconProps[];
      tabListProps?: CapturedTabListProps;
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

  // Focus follows the per-test pathname (see `setWebPathname`), deep links included.
  const PATHNAME_TO_TAB_NAME: Record<string, string> = {
    '/': 'index',
    '/usage': 'usage',
    '/models': 'models',
    '/keys': 'keys',
    '/settings': 'settings',
  };

  return {
    Tabs: (props: { children?: React.ReactNode; style?: unknown }) =>
      ReactMock.createElement(
        View,
        { style: props.style as React.ComponentProps<typeof View>['style'] },
        props.children
      ),
    TabList: (props: {
      children?: React.ReactNode;
      style?: unknown;
      role?: string;
      accessibilityLabel?: string;
    }) => {
      // Capture the landmark props, and forward the label for `getByLabelText`.
      const store = globalThis as unknown as {
        __tabsLayoutCapture?: {
          nativeIcons: unknown[];
          tabListProps?: { role?: string; accessibilityLabel?: string };
        };
      };
      store.__tabsLayoutCapture ??= { nativeIcons: [] };
      store.__tabsLayoutCapture.tabListProps = {
        role: props.role,
        accessibilityLabel: props.accessibilityLabel,
      };
      return ReactMock.createElement(
        View,
        {
          style: props.style as React.ComponentProps<typeof View>['style'],
          accessibilityLabel: props.accessibilityLabel,
        },
        props.children
      );
    },
    TabSlot: () => null,
    TabTrigger: (props: { children?: React.ReactNode; name?: string; href?: string }) => {
      const store = globalThis as unknown as {
        __tabsLayoutPathname?: string;
      };
      const focusedName = PATHNAME_TO_TAB_NAME[store.__tabsLayoutPathname ?? '/'];
      const child = ReactMock.Children.only(props.children) as React.ReactElement;
      return ReactMock.cloneElement(child, {
        isFocused: props.name === focusedName,
        href: props.href,
      } as Record<string, unknown>);
    },
  };
});

/** Captures the house `announce()` so route-change announcements can be pinned without a DOM. */
jest.mock('../../../components/ui', () => {
  const actual = jest.requireActual('../../../components/ui') as Record<string, unknown>;
  return {
    ...actual,
    announce: (message: string) => {
      const store = globalThis as unknown as { __webTabAnnounces?: string[] };
      store.__webTabAnnounces ??= [];
      store.__webTabAnnounces.push(message);
    },
  };
});

const tabAnnounces = (): string[] => {
  const store = globalThis as unknown as { __webTabAnnounces?: string[] };
  store.__webTabAnnounces ??= [];
  return store.__webTabAnnounces;
};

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

/** Responder grant that flips a pill into its pressed state (as in `Button.test.tsx`). */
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

/**
 * Pins the font scale via `Dimensions.get` (the shared store re-syncs from
 * it on first subscribe; a `PixelRatio` spy no longer reaches the layout).
 */
function mockFontScale(scale: number) {
  return jest
    .spyOn(Dimensions, 'get')
    .mockImplementation(() => ({ width: 360, height: 800, scale: 2, fontScale: scale }) as never);
}

/** Pins the route for both `usePathname` and the mock `TabTrigger` focus. */
function setWebPathname(pathname: string) {
  const routerModule = jest.requireMock('expo-router') as Record<string, unknown>;
  routerModule.usePathname = () => pathname;
  const store = globalThis as unknown as { __tabsLayoutPathname?: string };
  store.__tabsLayoutPathname = pathname;
}

function requireTheme(): Theme {
  if (!capturedTheme) throw new Error('tab layout did not render under a theme');
  return capturedTheme;
}

async function renderNativeLayout(os: string, fontScale: number, withProbe = false) {
  setPlatformOS(os);
  const spy = mockFontScale(fontScale);
  try {
    await renderScreen(
      withProbe ? (
        <>
          <ThemeProbe />
          <TabsLayout />
        </>
      ) : (
        <TabsLayout />
      )
    );
  } finally {
    spy.mockRestore();
  }
}

async function renderWebLayout(withProbe = false) {
  await renderScreen(
    withProbe ? (
      <>
        <ThemeProbe />
        <WebTabsLayout />
      </>
    ) : (
      <WebTabsLayout />
    )
  );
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
    await renderNativeLayout('android', 1, true);

    for (const label of TAB_LABELS) {
      expect(screen.getByText(label)).toBeTruthy();
    }

    const props = capture().nativeTabsProps;
    const theme = requireTheme();
    if (!props) throw new Error('tab layout did not render under a theme');
    expect(props.labelVisibilityMode).toBe('labeled');
    // Bar ground is `surface`: lifted from the page ground so the edge
    // stays visible on Android (no blur) against flush-scrolling content.
    expect(props.backgroundColor).toBe(theme.colors.surface);
    expect(props.indicatorColor).toBe(theme.colors.tabIndicatorActive);
    expect(props.tintColor).toBe(theme.colors.accent);
    expect(props.iconColor).toEqual({
      default: theme.colors.tabIconInactive,
      selected: theme.colors.accent,
    });
    // Selected label sits on the indicator: light needs `accentPressed`
    // (`accent` fails AA there); dark keeps `accent`.
    expect(props.labelStyle?.selected?.color).toBe(
      theme.name === 'light' ? theme.colors.accentPressed : theme.colors.accent
    );
    expect(props.labelStyle?.default?.color).toBe(theme.colors.tabIconInactive);
  });

  it('sets the selected label at text contrast on the indicator in both themes', async () => {
    // The Android-light label colour must clear AA on the indicator fill:
    // `accent` fails there (4.24:1); `accentPressed` passes (6.08:1).
    expect(
      contrastRatio(lightTheme.colors.accentPressed, lightTheme.colors.tabIndicatorActive)
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(darkTheme.colors.accentPressed, darkTheme.colors.tabIndicatorActive)
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(lightTheme.colors.accent, lightTheme.colors.tabIndicatorActive)
    ).toBeLessThan(4.5);

    // iOS has no indicator pill and `accent` clears AA on the bar surface.
    await renderNativeLayout('ios', 1, true);
    const theme = requireTheme();
    const props = capture().nativeTabsProps;
    if (!props) throw new Error('tab layout did not render under a theme');
    expect(props.labelStyle?.selected?.color).toBe(theme.colors.accent);
  });

  it('falls back to selected-only labels on Android above a 1.3x font scale', async () => {
    await renderNativeLayout('android', 2);

    expect(capture().nativeTabsProps?.labelVisibilityMode).toBe('selected');
    // Labels stay in the tree for TalkBack; only sighted rendering narrows.
    for (const label of TAB_LABELS) {
      expect(screen.getByText(label)).toBeTruthy();
    }
  });

  it('keeps Android labels labeled at exactly the 1.3x cap', async () => {
    await renderNativeLayout('android', 1.3);

    expect(capture().nativeTabsProps?.labelVisibilityMode).toBe('labeled');
  });

  it('keeps labels labeled on iOS even above a 1.3x font scale', async () => {
    // The visibility gate is Android-only; iOS labels stay pinned.
    await renderNativeLayout('ios', 2);

    expect(capture().nativeTabsProps?.labelVisibilityMode).toBe('labeled');
  });

  it('applies a mid-session font-scale change without a relaunch', async () => {
    // Scale enlarged in Settings while backgrounded: the live subscription
    // (not a cold-start read) must engage the selected-only fallback.
    setPlatformOS('android');
    const scaleSpy = mockFontScale(1);
    const changeHandlers: ((event: {
      window: { width: number; height: number; scale: number; fontScale: number };
      screen: { width: number; height: number; scale: number; fontScale: number };
    }) => void)[] = [];
    const remove = jest.fn();
    const dimensionsSpy = jest.spyOn(Dimensions, 'addEventListener').mockImplementation(((
      type: string,
      handler: never
    ) => {
      if (type === 'change') changeHandlers.push(handler);
      return { remove };
    }) as never);
    try {
      await renderScreen(<TabsLayout />);
      expect(capture().nativeTabsProps?.labelVisibilityMode).toBe('labeled');
      expect(changeHandlers.length).toBeGreaterThan(0);

      const frame = { width: 360, height: 740, scale: 2, fontScale: 2 };
      await act(async () => {
        for (const handler of changeHandlers) handler({ window: frame, screen: frame });
      });
      expect(capture().nativeTabsProps?.labelVisibilityMode).toBe('selected');

      // And back down: the subscription is live for the whole mount.
      await act(async () => {
        for (const handler of changeHandlers)
          handler({ window: { ...frame, fontScale: 1 }, screen: { ...frame, fontScale: 1 } });
      });
      expect(capture().nativeTabsProps?.labelVisibilityMode).toBe('labeled');
    } finally {
      scaleSpy.mockRestore();
      dimensionsSpy.mockRestore();
    }
  });

  it('uses a verified cube glyph for Models on both platforms', async () => {
    await renderScreen(<TabsLayout />);

    // The theme gate may render twice while settling; the contract is the set.
    const icons = capture().nativeIcons;
    const distinct = icons.filter(
      (icon, index) => icons.findIndex((candidate) => candidate.sf === icon.sf) === index
    );
    expect(distinct).toHaveLength(5);
    // `cube.fill` (SF) / `box` (Material) are type-checked symbol names, so
    // a rename leaving the tables fails typecheck rather than shipping blank.
    expect(distinct[2]).toEqual({ sf: 'cube.fill', md: 'box' });
  });
});

describe('web tab layout', () => {
  beforeEach(() => {
    capturedTheme = null;
    tabAnnounces().length = 0;
    capture().tabListProps = undefined;
    // The shared expo-router stub has no usePathname; this layout is its only
    // reader here, so answer the current route directly.
    setWebPathname('/');
  });

  it('renders all five pill labels', async () => {
    await renderWebLayout(true);

    for (const label of TAB_LABELS) {
      expect(screen.getByText(label)).toBeTruthy();
    }
    expect(screen.getAllByRole('link')).toHaveLength(5);
  });

  it('gives every pill the 44pt touch minimum in its rendered style', async () => {
    await renderScreen(<WebTabsLayout />);

    // Pills render in tab order with style-callback branches resolved idle.
    for (const pill of screen.getAllByRole('link')) {
      const flat = flatStyleOf(pill.props.style);
      expect(typeof flat.minHeight).toBe('number');
      expect(flat.minHeight as number).toBeGreaterThanOrEqual(44);
    }
  });

  it('rests the active pill on accentSubtle and leaves the others unfilled', async () => {
    await renderWebLayout(true);
    const theme = requireTheme();

    const pills = screen.getAllByRole('link');
    const activePill = pills[0];
    if (!activePill) throw new Error('no web pills rendered');
    expect(flatStyleOf(activePill.props.style).backgroundColor).toBe(theme.colors.accentSubtle);
    for (const pill of pills.slice(1)) {
      expect(flatStyleOf(pill.props.style).backgroundColor).toBeUndefined();
    }
  });

  it('washes the pressed active pill with selectedSubtle, never accentMuted', async () => {
    await renderWebLayout(true);
    const theme = requireTheme();

    const pills = screen.getAllByRole('link');
    const activePill = pills[0];
    if (!activePill) throw new Error('no web pills rendered');
    await fireEvent(activePill, 'responderGrant', touchEvent);

    // Pressed/hover wash must be a ground `accent` clears 4.5:1 on:
    // `selectedSubtle` does in both themes; `accentMuted` fails in light.
    const pressedWash = flatStyleOf(activePill.props.style).backgroundColor;
    expect(pressedWash).toBe(theme.colors.selectedSubtle);
    expect(pressedWash).not.toBe(theme.colors.accentMuted);
  });

  it('washes a pressed inactive pill with surfacePressed', async () => {
    await renderWebLayout(true);
    const theme = requireTheme();

    const pills = screen.getAllByRole('link');
    const inactivePill = pills[1];
    if (!inactivePill) throw new Error('no inactive web pill rendered');
    await fireEvent(inactivePill, 'responderGrant', touchEvent);

    expect(flatStyleOf(inactivePill.props.style).backgroundColor).toBe(theme.colors.surfacePressed);
  });

  it('renders the navigation landmark the scroll-active-pill effect selects on', async () => {
    await renderScreen(<WebTabsLayout />);

    // The scroll effect selects this landmark by role + label.
    expect(capture().tabListProps).toEqual({
      role: 'navigation',
      accessibilityLabel: 'Main',
    });
    expect(screen.getByLabelText('Main')).toBeTruthy();
  });

  it('grounds the floating bar on surface with a borderElevated hairline', async () => {
    await renderWebLayout(true);
    const theme = requireTheme();

    // Lifted surface + elevated hairline separates the bar from content under it.
    const barStyle = flatStyleOf(screen.getByLabelText('Main').props.style);
    expect(barStyle.backgroundColor).toBe(theme.colors.surface);
    expect(barStyle.borderColor).toBe(theme.colors.borderElevated);
    expect(barStyle.borderWidth).toBe(theme.hairline);
  });

  it('suppresses the classic scrollbar on the overflowing pill bar', async () => {
    // `scrollbarWidth: 'none'` here; the full injected stylesheet (incl.
    // `::-webkit-scrollbar`) is pinned in `webTabBarScrollbar.test.ts`.
    await renderScreen(<WebTabsLayout />);

    const barStyle = flatStyleOf(screen.getByLabelText('Main').props.style);
    expect(barStyle.scrollbarWidth).toBe('none');
    expect(barStyle.overflowX).toBe('auto');
  });

  it('marks the Settings pill current on a /settings deep link', async () => {
    // A direct load on the last tab: focus must follow the pathname.
    setWebPathname('/settings');
    await renderWebLayout(true);
    const theme = requireTheme();

    const pills = screen.getAllByRole('link');
    expect(pills).toHaveLength(5);
    const settingsPill = pills[4];
    const overviewPill = pills[0];
    if (!settingsPill || !overviewPill) throw new Error('web pills did not render');
    expect(settingsPill.props['aria-current']).toBe('page');
    expect(overviewPill.props['aria-current']).toBeUndefined();
    expect(flatStyleOf(settingsPill.props.style).backgroundColor).toBe(theme.colors.accentSubtle);
    expect(flatStyleOf(overviewPill.props.style).backgroundColor).toBeUndefined();
  });

  it('announces the new tab when the pathname changes, and not on mount', async () => {
    // Client-side pill swaps move `aria-current` silently, so the layout
    // announces the new tab — but a direct load must not announce on mount.
    setWebPathname('/');
    const makeUi = () => (
      <SafeAreaProvider
        initialMetrics={{
          frame: { x: 0, y: 0, width: 390, height: 844 },
          insets: { top: 47, left: 0, right: 0, bottom: 34 },
        }}
      >
        <ThemeProvider>
          <WebTabsLayout />
        </ThemeProvider>
      </SafeAreaProvider>
    );
    const result = await render(makeUi());
    expect(tabAnnounces()).toEqual([]);

    setWebPathname('/usage');
    await result.rerender(makeUi());
    expect(tabAnnounces()).toEqual(['Usage tab']);

    // A re-render that does not change the route does not re-announce.
    await result.rerender(makeUi());
    expect(tabAnnounces()).toEqual(['Usage tab']);
  });

  it('tightens pill padding below a 480px viewport so all five tabs fit a phone', async () => {
    const dimensionsSpy = jest.spyOn(Dimensions, 'get').mockReturnValue({
      width: 360,
      height: 740,
      scale: 2,
      fontScale: 1,
    });
    try {
      await renderScreen(<WebTabsLayout />);
      for (const pill of screen.getAllByRole('link')) {
        expect(flatStyleOf(pill.props.style).paddingHorizontal).toBe(Spacing.md);
      }
    } finally {
      dimensionsSpy.mockRestore();
    }
  });

  it('subscribes to window dimensions once for the whole bar, not once per pill', async () => {
    // The layout owns one subscription and passes `dense` down per pill.
    const changeHandlers: unknown[] = [];
    const dimensionsSpy = jest.spyOn(Dimensions, 'addEventListener').mockImplementation(((
      type: string,
      handler: unknown
    ) => {
      if (type === 'change') changeHandlers.push(handler);
      return { remove: jest.fn() };
    }) as never);
    try {
      await renderScreen(<WebTabsLayout />);
      expect(changeHandlers).toHaveLength(1);
    } finally {
      dimensionsSpy.mockRestore();
    }
  });

  it('keeps the wider pill padding on a wide viewport', async () => {
    const dimensionsSpy = jest.spyOn(Dimensions, 'get').mockReturnValue({
      width: 1024,
      height: 768,
      scale: 1,
      fontScale: 1,
    });
    try {
      await renderScreen(<WebTabsLayout />);
      for (const pill of screen.getAllByRole('link')) {
        expect(flatStyleOf(pill.props.style).paddingHorizontal).toBe(Spacing.xl);
      }
    } finally {
      dimensionsSpy.mockRestore();
    }
  });

  it('only tightens the pills when a resize crosses the 480px boundary, not on every tick', async () => {
    // A resize staying wide must not re-render; crossing tightens all pills.
    let windowWidth = 1024;
    const getSpy = jest
      .spyOn(Dimensions, 'get')
      .mockImplementation(() => ({ width: windowWidth, height: 768, scale: 1, fontScale: 1 }));
    const changeHandlers: (() => void)[] = [];
    const addSpy = jest.spyOn(Dimensions, 'addEventListener').mockImplementation(((
      type: string,
      handler: unknown
    ) => {
      if (type === 'change') changeHandlers.push(handler as () => void);
      return { remove: jest.fn() };
    }) as never);
    const paddings = () =>
      screen.getAllByRole('link').map((pill) => flatStyleOf(pill.props.style).paddingHorizontal);
    try {
      await renderScreen(<WebTabsLayout />);
      expect(paddings().every((padding) => padding === Spacing.xl)).toBe(true);

      windowWidth = 900;
      await act(async () => {
        changeHandlers.forEach((handler) => handler());
      });
      expect(paddings().every((padding) => padding === Spacing.xl)).toBe(true);

      windowWidth = 360;
      await act(async () => {
        changeHandlers.forEach((handler) => handler());
      });
      expect(paddings().every((padding) => padding === Spacing.md)).toBe(true);
    } finally {
      getSpy.mockRestore();
      addSpy.mockRestore();
    }
  });
});
