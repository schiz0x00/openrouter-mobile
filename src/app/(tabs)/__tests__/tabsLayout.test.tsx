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
 * pressed wash pins the hover wash choice too. Below a 480px viewport the
 * pills tighten to `Spacing.md` padding so all five fit a 360px phone.
 *
 * The web mock below is deliberately faithful where the layout's DOM
 * contract lives: `TabList`'s `role`/`accessibilityLabel` are captured (the
 * scroll-active-pill effect finds the bar by `[role="navigation"]
 * [aria-label="Main"]`), and `TabTrigger`'s focused tab follows the
 * per-test pathname (a `/settings` deep link is the effect's stated case —
 * a mock that always focuses Overview cannot catch a broken active pill
 * anywhere else). The reveal arithmetic itself is pinned against a fake DOM
 * in `webTabBarScroll.test.ts`; the effect that calls it no-ops here
 * because RNTL has no `document`.
 *
 * Both native modules (`unstable-native-tabs`, `expo-router/ui`) are mocked
 * as passthroughs that capture the props the layouts hand them — the real
 * tab hosts need a native/web runtime this suite does not have, and the
 * contract under test is exactly those props plus the pill styles.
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

  // The focused tab follows the pathname the test pins (see
  // `setWebPathname`), exactly as the real `TabTrigger` knows the navigator's
  // focused route — including deep links like `/settings`, which the
  // scroll-active-pill effect exists to reveal. A mock that always focuses
  // Overview would make a broken active pill on every other route invisible.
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
      // Capture the landmark contract the production effect selects on
      // (`[role="navigation"][aria-label="Main"]` in `webTabBarScroll`), and
      // forward the label to the host so `getByLabelText('Main')` resolves.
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

/**
 * The house `announce()` singleton, captured at the `components/ui` boundary
 * (the real barrel re-exported untouched otherwise) so the web layout's
 * route-change announcement can be pinned without a DOM live region — the
 * RNTL environment has no `document`, where the real web announce no-ops.
 */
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

/**
 * Pins the system font scale the layout reads. The Android wrapper reads
 * the shared `useDisplayFontScale` store, which re-syncs from
 * `Dimensions.get('window')` when its first subscriber mounts (the
 * Controls.test.tsx precedent) — a `PixelRatio.getFontScale` spy no longer
 * reaches the layout.
 */
function mockFontScale(scale: number) {
  return jest
    .spyOn(Dimensions, 'get')
    .mockImplementation(() => ({ width: 360, height: 800, scale: 2, fontScale: scale }) as never);
}

/**
 * Pins the route the web layout believes it is on: both the `usePathname`
 * the layout itself reads and the pathname the `expo-router/ui` mock's
 * `TabTrigger` derives focus from, so the two halves of the production
 * contract cannot drift apart inside one test.
 */
function setWebPathname(pathname: string) {
  const routerModule = jest.requireMock('expo-router') as Record<string, unknown>;
  routerModule.usePathname = () => pathname;
  const store = globalThis as unknown as { __tabsLayoutPathname?: string };
  store.__tabsLayoutPathname = pathname;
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
    // The bar ground is `surface`, one step lifted from the page background
    // both themes share with the screen ground: on Android (no blur, a
    // transparent shadow) a background-coloured bar has no visible top edge
    // against content scrolling flush into it.
    expect(props.backgroundColor).toBe(theme.colors.surface);
    expect(props.indicatorColor).toBe(theme.colors.tabIndicatorActive);
    expect(props.tintColor).toBe(theme.colors.accent);
    expect(props.iconColor).toEqual({
      default: theme.colors.tabIconInactive,
      selected: theme.colors.accent,
    });
    // The selected label sits on the indicator pill on Android, so in
    // light it is `accentPressed`, not `accent` (4.24:1 on the fill, under
    // AA for the 11pt micro label). Dark keeps `accent` (11.97:1 there).
    expect(props.labelStyle?.selected?.color).toBe(
      theme.name === 'light' ? theme.colors.accentPressed : theme.colors.accent
    );
    expect(props.labelStyle?.default?.color).toBe(theme.colors.tabIconInactive);
  });

  it('sets the selected label at text contrast on the indicator in both themes', async () => {
    // Token-level pin for the pairing the Android indicator creates: the
    // label colour the layout chooses must clear AA (4.5:1) on
    // `tabIndicatorActive` — not merely the 3:1 graphical floor the
    // selected *icon* is held to. `accent` fails that in light (4.24:1,
    // the `accentMuted` trap the same fill duplicates), which is exactly
    // why the Android-light label uses `accentPressed` (6.08:1).
    expect(
      contrastRatio(lightTheme.colors.accentPressed, lightTheme.colors.tabIndicatorActive)
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(darkTheme.colors.accentPressed, darkTheme.colors.tabIndicatorActive)
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(lightTheme.colors.accent, lightTheme.colors.tabIndicatorActive)
    ).toBeLessThan(4.5);

    // iOS has no indicator pill — its selected label sits on the bar
    // surface, where `accent` already clears AA — so iOS keeps `accent`
    // in either theme; only Android-light switches.
    setPlatformOS('ios');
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
    const theme = capturedTheme;
    const props = capture().nativeTabsProps;
    if (!theme || !props) throw new Error('tab layout did not render under a theme');
    expect(props.labelStyle?.selected?.color).toBe(theme.colors.accent);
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

  it('applies a mid-session font-scale change without a relaunch', async () => {
    // The font scale is enlarged in system Settings while the app is
    // backgrounded; the user returns to the same mount. The Android
    // wrapper subscribes through the shared `useDisplayFontScale` store
    // (seeded from `Dimensions.get` on first subscribe, then driven by
    // Dimensions `change`), so the selected-only fallback engages then,
    // not only on the next cold start.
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

      // And back down again: the subscription is live for the whole mount,
      // not a one-shot re-read.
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
    tabAnnounces().length = 0;
    capture().tabListProps = undefined;
    // The shared expo-router stub has no usePathname; this layout is its only
    // reader here, so answer the current route directly.
    setWebPathname('/');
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

  it('renders the navigation landmark the scroll-active-pill effect selects on', async () => {
    await renderScreen(<WebTabsLayout />);

    // `webTabBarScroll` finds the bar via
    // `[role="navigation"][aria-label="Main"]` and the active pill via
    // `[aria-current="page"]`. The mock captures the TabList props and the
    // trigger clones below carry the attribute, so a rename on either side
    // of that contract fails here instead of stranding a deep link.
    expect(capture().tabListProps).toEqual({
      role: 'navigation',
      accessibilityLabel: 'Main',
    });
    expect(screen.getByLabelText('Main')).toBeTruthy();
  });

  it('grounds the floating bar on surface with a borderElevated hairline', async () => {
    await renderScreen(
      <>
        <ThemeProbe />
        <WebTabsLayout />
      </>
    );
    const theme = capturedTheme;
    if (!theme) throw new Error('web layout did not render under a theme');

    // On the page-ground colour with no border the pill bar's edge was
    // invisible in light; the lifted surface plus the elevated hairline is
    // what separates the floating chrome from content scrolling under it.
    const barStyle = flatStyleOf(screen.getByLabelText('Main').props.style);
    expect(barStyle.backgroundColor).toBe(theme.colors.surface);
    expect(barStyle.borderColor).toBe(theme.colors.borderElevated);
    expect(barStyle.borderWidth).toBe(theme.hairline);
  });

  it('suppresses the classic scrollbar on the overflowing pill bar', async () => {
    // The bar is the app's only horizontally scrolling chrome, fixed at
    // 52px: a desktop browser's classic scrollbar inside it clips the pills
    // at high zoom. The RNW style carries `scrollbarWidth: 'none'` as
    // belt-and-braces; the production rule (incl. `::-webkit-scrollbar`,
    // which a style object cannot express) is the injected stylesheet
    // pinned in `webTabBarScrollbar.test.ts`.
    await renderScreen(<WebTabsLayout />);

    const barStyle = flatStyleOf(screen.getByLabelText('Main').props.style);
    expect(barStyle.scrollbarWidth).toBe('none');
    expect(barStyle.overflowX).toBe('auto');
  });

  it('marks the Settings pill current on a /settings deep link', async () => {
    // The effect's stated case: a direct load on the last tab, whose pill
    // starts scrolled out of view. Focus must follow the pathname — the
    // previous mock hardcoded Overview, so this route never rendered its
    // active state under test at all.
    setWebPathname('/settings');
    await renderScreen(
      <>
        <ThemeProbe />
        <WebTabsLayout />
      </>
    );
    const theme = capturedTheme;
    if (!theme) throw new Error('web layout did not render under a theme');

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
    // The pills are real links swapped client-side: pressing Enter on a pill
    // keeps focus there and `aria-current` moves silently, so the layout
    // names the new tab through `announce()` — but a direct load (the ref
    // seeds with the initial pathname) must not announce the landing tab.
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
    // Five pills each calling `useWindowDimensions` meant five `change`
    // subscriptions re-rendering the bar on every mobile scroll-resize. The
    // layout now owns the one subscription and passes `dense` down.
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
    // The primitive-boolean snapshot: a resize staying wide must not
    // re-render the bar (mobile browsers fire resize continuously while
    // scrolling); crossing into dense tightens every pill at once.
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
