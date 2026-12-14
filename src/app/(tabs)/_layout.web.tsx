/**
 * Web tab layout.
 *
 * Expo Router's `NativeTabs` has no native tab bar on web: its shim renders
 * Radix Tabs, and Radix derives every trigger and panel id from React
 * Navigation's route key. Those keys are generated as `${name}-${nanoid()}`
 * on every mount, so the static export can never hydrate the ids it shipped —
 * React reports an attribute mismatch on every load in development, and the
 * only way to silence it from inside the app is to own the web tab bar.
 *
 * This is that bar: the headless `expo-router/ui` tabs with the same floating
 * pill the shim drew, grown to the house geometry — `Spacing.xxl` from the
 * top, pill triggers with a 44pt minimum height inside a bar they pad by
 * `Spacing.xs` on every side, the active tab in `accentSubtle` with an
 * `accent` label, the rest in `textSecondary` (the `tabIconInactive` step
 * native tabs use, so the platforms' inactive tabs match). The bar itself
 * rests on `surface` with a `borderElevated` hairline and, in light, the
 * `raised` elevation: floating over the page ground on the ground colour
 * alone left its edge invisible. Below ~480px the pills tighten to
 * `Spacing.md` horizontal padding — at `Spacing.xl` five labelled pills
 * overflow a 360px phone viewport and the last tabs sat cut off mid-pill.
 * The old 30pt trigger inside a
 * 40pt bar was the one navigation control exempt from the app's 44pt touch
 * minimum; the bar height is now derived from the trigger minimum plus its
 * padding, so raising either moves the bar (and `barClearance`) with it.
 * The triggers render as real links on web, so the static export still
 * navigates with JavaScript disabled. The bar is a navigation landmark of
 * links rather than an ARIA tab widget: each trigger has a URL and changes the
 * page, which is exactly the `navigation` + `aria-current` pattern. There are
 * no generated ids.
 *
 * Native keeps `NativeTabs` in `_layout.tsx` (real UITabBarController /
 * BottomNavigationView). Keep the five tab names in sync between the two.
 */

import { usePathname } from 'expo-router';
import { TabList, TabSlot, TabTrigger, Tabs } from 'expo-router/ui';
import {
  forwardRef,
  useEffect,
  useRef,
  useSyncExternalStore,
  type ForwardRefExoticComponent,
  type RefAttributes,
} from 'react';
import {
  Dimensions,
  Pressable,
  StyleSheet,
  type GestureResponderEvent,
  type PressableProps,
  type PressableStateCallbackType,
  type View,
  type ViewProps,
  type ViewStyle,
} from 'react-native';

import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { ScreenChromeProvider, Text, announce, type ScreenChrome } from '../../components/ui';
import { useTheme } from '../../theme/ThemeProvider';
import { Radius, Spacing } from '../../theme/tokens';
import { scrollActivePillIntoView, type TabBarDocumentLike } from './webTabBarScroll';
import { ensureWebTabBarScrollbarStyle, type TabBarStyleDocumentLike } from './webTabBarScrollbar';

/**
 * The bar's geometry, in one place. `position: fixed` means it reserves no
 * space, so the screens inside have to clear it: `Screen` reads `barClearance`
 * from the chrome below and pads that much (plus the top safe-area inset,
 * which the bar also sits below) above its content.
 */
/** The house touch minimum, applied to the pill trigger. */
const TRIGGER_MIN_HEIGHT = 44;
const BAR_PADDING = Spacing.xs;
const BAR_TOP = Spacing.xxl;
const BAR_HEIGHT = TRIGGER_MIN_HEIGHT + BAR_PADDING * 2;
const CHROME: ScreenChrome = {
  kind: 'web-tabs',
  barClearance: BAR_TOP + BAR_HEIGHT + Spacing.lg,
};

/**
 * The order is the visual order of the bar and matches `_layout.tsx`. The
 * `href` is the path a static host serves, not the group-qualified file name.
 */
const TABS = [
  { name: 'index', href: '/', label: 'Overview' },
  { name: 'usage', href: '/usage', label: 'Usage' },
  { name: 'models', href: '/models', label: 'Models' },
  { name: 'keys', href: '/keys', label: 'Keys' },
  { name: 'settings', href: '/settings', label: 'Settings' },
] as const;

/**
 * `react-native-web`'s Pressable accepts `href` and renders an anchor, which
 * is what makes the bar work in the static HTML. The native Pressable type
 * does not include it, so the web-only prop is added here.
 */
const LinkPressable = Pressable as unknown as ForwardRefExoticComponent<
  PressableProps & { href?: string; 'aria-current'?: 'page' } & RefAttributes<View>
>;

interface TabPillProps extends ViewProps {
  /** Injected by `TabTrigger.asChild` from the navigator's focused route. */
  isFocused?: boolean;
  /** Injected by `TabTrigger.asChild`; the resolved static path. */
  href?: string;
  onPress?: (event: GestureResponderEvent) => void;
  label: string;
  /**
   * Below-480px tight padding, decided once by the layout (its one
   * primitive-boolean `useSyncExternalStore` subscription, below) and
   * passed down, so five pills do not each subscribe to window resizes —
   * mobile browsers fire resize continuously while scrolling, which
   * re-rendered every pill on every scroll tick.
   */
  dense?: boolean;
}

/**
 * RN's Pressable state type only declares `pressed` upstream; the web build
 * also supplies `hovered`/`focused` at runtime. Widened here, optional, so
 * the callback stays assignable while web gets hover/focus parity (the same
 * widening `ui/Button` uses).
 */
type WebPressState = PressableStateCallbackType & {
  hovered?: boolean;
  focused?: boolean;
};

const TabPill = forwardRef<View, TabPillProps>(function TabPill(
  { isFocused = false, href, onPress, label, dense = false, style, ...rest },
  ref
) {
  const theme = useTheme();
  // Hover and press read as the next step of the same wash the selected pill
  // uses, so affordance never introduces a colour the bar does not own. The
  // focused step is `selectedSubtle`, not `accentMuted`: the label stays
  // `accent`-coloured, and `accent` on `accentMuted` measures 4.24:1 in
  // light — below the 4.5:1 floor for the micro label — while on
  // `selectedSubtle` it clears it in both themes (pinned in tokens.test.ts).
  const activeWash = isFocused ? theme.colors.selectedSubtle : theme.colors.surfacePressed;

  return (
    <LinkPressable
      ref={ref}
      href={href}
      onPress={onPress}
      role="link"
      aria-current={isFocused ? 'page' : undefined}
      style={({ pressed, hovered, focused }: WebPressState) => [
        style,
        styles.trigger,
        { paddingHorizontal: dense ? Spacing.md : Spacing.xl },
        isFocused ? { backgroundColor: theme.colors.accentSubtle } : null,
        hovered && !pressed ? { backgroundColor: activeWash } : null,
        pressed ? { backgroundColor: activeWash } : null,
        // A visible keyboard-focus outline in the accent (outline does not
        // consume layout, unlike a border). This replaces leaning on the
        // browser's default ring, whose colour neither theme owns.
        focused
          ? {
              outlineColor: theme.colors.accent,
              outlineWidth: 2,
              outlineStyle: 'solid',
            }
          : null,
      ]}
      {...rest}
    >
      <Text
        variant="micro"
        tone={isFocused ? 'accent' : 'secondary'}
        numberOfLines={1}
        style={{ fontWeight: isFocused ? '600' : '500' }}
      >
        {label}
      </Text>
    </LinkPressable>
  );
});

/**
 * The dense-padding bit as a primitive-boolean external store (the
 * `useDisplayFontScale` pattern): one refcounted module-level `Dimensions`
 * `change` listener feeds whatever subscribes, and the snapshot is the
 * boolean itself, so React bails via `Object.is` whenever a resize does
 * not cross the 480px boundary. `useWindowDimensions` handed back a fresh
 * `{width, height, scale, fontScale}` object on *every* change, so the
 * continuous resize ticks a mobile browser fires while scrolling
 * re-rendered the whole bar (and every pill) per tick even though the
 * padding decision had not moved. The snapshot computes from
 * `Dimensions.get('window')` directly rather than caching the width; the
 * cached boolean exists only so the shared listener notifies subscribers
 * when the boundary is actually crossed.
 */
const DENSE_BREAKPOINT_PX = 480;

const denseWindowListeners = new Set<() => void>();
let lastNotifiedDense: boolean | null = null;
let denseWindowSubscription: { remove: () => void } | null = null;

function subscribeDenseWindow(onChange: () => void): () => void {
  denseWindowListeners.add(onChange);
  if (denseWindowListeners.size === 1) {
    // Re-sync on (re)subscribe: the width may have crossed the boundary
    // while no consumer was mounted, and the cached boolean is what the
    // next change is compared against.
    lastNotifiedDense = getDenseWindowSnapshot();
    denseWindowSubscription = Dimensions.addEventListener('change', () => {
      const next = getDenseWindowSnapshot();
      if (lastNotifiedDense === next) return;
      lastNotifiedDense = next;
      for (const listener of [...denseWindowListeners]) listener();
    });
  }
  return () => {
    denseWindowListeners.delete(onChange);
    if (denseWindowListeners.size === 0) {
      denseWindowSubscription?.remove();
      denseWindowSubscription = null;
      lastNotifiedDense = null;
    }
  };
}

function getDenseWindowSnapshot(): boolean {
  return Dimensions.get('window').width < DENSE_BREAKPOINT_PX;
}

function getServerDenseWindowSnapshot(): boolean {
  return false;
}

export default function WebTabsLayout() {
  const theme = useTheme();
  const pathname = usePathname();
  const insets = useSafeAreaInsets();
  // The one window-dimensions subscription for the whole bar: its only use
  // is the pills' dense-padding bit, passed down as `dense` below. The
  // primitive boolean snapshot means a resize that stays on the same side
  // of 480px never re-renders the bar.
  const dense = useSyncExternalStore(
    subscribeDenseWindow,
    getDenseWindowSnapshot,
    getServerDenseWindowSnapshot
  );

  /**
   * The pill scrolls horizontally on narrow screens, and the active tab is
   * not necessarily in view on a direct load (`/settings` is the last one).
   * Reveal it once the bar exists: scrolling the bar, not the window, so a
   * deep link does not move the page.
   *
   * This runs after hydration, so it cannot affect the static markup or the
   * hydration comparison.
   */
  // Hide the bar's classic scrollbar (see `webTabBarScrollbar`): the pill is
  // this app's only horizontally scrolling chrome, its 52px box has no room
  // for a ~17px desktop scrollbar, and RNW cannot express the WebKit
  // pseudo-element rule through `StyleSheet.create`. Mount-only and
  // idempotent; no-ops under test where there is no `document`.
  useEffect(() => {
    ensureWebTabBarScrollbarStyle(
      typeof document === 'undefined' ? undefined : (document as unknown as TabBarStyleDocumentLike)
    );
  }, []);

  useEffect(() => {
    // The DOM lookup lives in `webTabBarScroll` behind a document-like
    // interface so it is unit-tested with a fake DOM (the RNTL environment
    // has no `document`, which is why this effect always no-ops under test).
    scrollActivePillIntoView(
      typeof document === 'undefined' ? undefined : (document as unknown as TabBarDocumentLike)
    );
  }, [pathname]);

  /**
   * Announce the tab change. The pills are real links swapped client-side:
   * a screen-reader user who presses Enter on "Usage" keeps focus on the
   * pill and hears nothing — `aria-current` moved, but nothing said so, and
   * discovering the replacement page meant traversing every pill again.
   * Naming the new tab through the house `announce()` singleton (the same
   * context-free landing announcement sheets get on web) closes that gap;
   * DOM focus deliberately stays on the pill. The ref is seeded with the
   * initial pathname so a direct load / deep link does not announce the
   * landing tab unprompted — only an actual change does.
   */
  const previousPathnameRef = useRef(pathname);
  useEffect(() => {
    const previousPathname = previousPathnameRef.current;
    previousPathnameRef.current = pathname;
    if (previousPathname === pathname) return;
    const tab = TABS.find((t) => t.href === pathname);
    if (tab) announce(`${tab.label} tab`);
  }, [pathname]);

  return (
    <ScreenChromeProvider chrome={CHROME}>
      <Tabs style={styles.root}>
        {/* Before the slot in DOM order so keyboard users reach the navigation
            first; the bar is fixed, so this does not change the layout. */}
        <TabList
          role="navigation"
          accessibilityLabel="Main"
          style={[
            styles.bar,
            // Below the browser's own safe area (zero on a desktop, the status
            // bar on a phone with the page installed to the home screen).
            {
              top: BAR_TOP + insets.top,
              backgroundColor: theme.colors.surface,
              borderWidth: theme.hairline,
              borderColor: theme.colors.borderElevated,
              // Light lifts the floating bar with a real shadow; dark's
              // elevation is a deliberate no-op (the border + lifted surface
              // carry the separation there).
              ...(theme.name === 'light' ? theme.elevation.raised : null),
            },
          ]}
        >
          {TABS.map((tab) => (
            <TabTrigger key={tab.name} name={tab.name} href={tab.href} asChild>
              <TabPill label={tab.label} dense={dense} />
            </TabTrigger>
          ))}
        </TabList>
        <TabSlot />
      </Tabs>
    </ScreenChromeProvider>
  );
}

/**
 * `position: fixed` and `overflow-x: auto` are CSS values that
 * `react-native-web` supports but react-native's `ViewStyle` type does not
 * model. This file is only bundled for web, so they are cast in one place.
 */
const webBar = {
  position: 'fixed',
  overflowX: 'auto',
  // Belt-and-braces for engines whose RNW build forwards `scrollbarWidth`
  // (not a `ViewStyle` property, hence the cast above): the production
  // suppression is the injected stylesheet in `webTabBarScrollbar`, which
  // also carries the `::-webkit-scrollbar` rule this object cannot express.
  scrollbarWidth: 'none',
} as unknown as ViewStyle;

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  bar: {
    ...webBar,
    left: '50%',
    // The shim used the same CSS centring; percentages are supported for
    // translateX by both react-native and react-native-web.
    transform: [{ translateX: '-50%' }],
    height: BAR_HEIGHT,
    maxWidth: '90%',
    borderRadius: Radius.pill,
    padding: BAR_PADDING,
    flexDirection: 'row',
    alignItems: 'center',
    zIndex: 10,
  },
  trigger: {
    // `minHeight`, never `height`: the 44pt floor holds the touch target
    // while a wrapped or scaled label can still grow the pill.
    minHeight: TRIGGER_MIN_HEIGHT,
    borderRadius: Radius.pill,
    paddingHorizontal: Spacing.xl,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    cursor: 'pointer',
  },
});
