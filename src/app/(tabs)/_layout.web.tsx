/**
 * Web tab layout. Expo Router's `NativeTabs` shim derives trigger/panel ids
 * from per-mount route keys, so the static export can never hydrate them;
 * this owns the web tab bar instead. The triggers render as real links, so
 * the static export navigates with JavaScript disabled, and the bar reports
 * `aria-current` rather than generated ids. Native keeps `NativeTabs` in
 * `_layout.tsx`; keep the five tab names in sync between the two.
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

// Bar geometry in one place. `position: fixed` reserves no space, so screens
// clear the bar via `barClearance` in the chrome below.
const TRIGGER_MIN_HEIGHT = 44;
const BAR_PADDING = Spacing.xs;
const BAR_TOP = Spacing.xxl;
const BAR_HEIGHT = TRIGGER_MIN_HEIGHT + BAR_PADDING * 2;
const CHROME: ScreenChrome = {
  kind: 'web-tabs',
  barClearance: BAR_TOP + BAR_HEIGHT + Spacing.lg,
};

// Visual order, matching `_layout.tsx`. `href` is the static-host path.
const TABS = [
  { name: 'index', href: '/', label: 'Overview' },
  { name: 'usage', href: '/usage', label: 'Usage' },
  { name: 'models', href: '/models', label: 'Models' },
  { name: 'keys', href: '/keys', label: 'Keys' },
  { name: 'settings', href: '/settings', label: 'Settings' },
] as const;

// RNW's Pressable renders an anchor for `href`; the native type does not
// include it, so the web-only prop is added here.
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
  /** Below-480px tight padding, decided once by the layout and passed down. */
  dense?: boolean;
}

// RN's Pressable state type only declares `pressed`; web also supplies
// `hovered`/`focused` at runtime.
type WebPressState = PressableStateCallbackType & {
  hovered?: boolean;
  focused?: boolean;
};

const TabPill = forwardRef<View, TabPillProps>(function TabPill(
  { isFocused = false, href, onPress, label, dense = false, style, ...rest },
  ref
) {
  const theme = useTheme();
  // Hover/press wash: the selected step for the active pill, one step out
  // for the rest. `selectedSubtle` (not `accentMuted`) keeps the accent
  // label above 4.5:1 in light theme.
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

// Dense-padding bit as a primitive-boolean external store: one refcounted
// `Dimensions` listener, and the boolean snapshot means resizes that do not
// cross 480px never re-render the bar.
const DENSE_BREAKPOINT_PX = 480;

const denseWindowListeners = new Set<() => void>();
let lastNotifiedDense: boolean | null = null;
let denseWindowSubscription: { remove: () => void } | null = null;

function subscribeDenseWindow(onChange: () => void): () => void {
  denseWindowListeners.add(onChange);
  if (denseWindowListeners.size === 1) {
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
  const dense = useSyncExternalStore(
    subscribeDenseWindow,
    getDenseWindowSnapshot,
    getServerDenseWindowSnapshot
  );

  // Hide the bar's classic scrollbar (see `webTabBarScrollbar`); mount-only
  // and idempotent, no-ops under test where there is no `document`.
  useEffect(() => {
    ensureWebTabBarScrollbarStyle(
      typeof document === 'undefined' ? undefined : (document as unknown as TabBarStyleDocumentLike)
    );
  }, []);

  // Reveal the active pill by scrolling the bar (not the window), so a deep
  // link does not move the page. Runs after hydration.
  useEffect(() => {
    scrollActivePillIntoView(
      typeof document === 'undefined' ? undefined : (document as unknown as TabBarDocumentLike)
    );
  }, [pathname]);

  // Announce tab changes: the pills are client-swapped links, so nothing
  // else tells a screen-reader user the page changed. Seeded with the
  // initial pathname so a direct load does not announce unprompted.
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
        {/* Before the slot in DOM order so keyboard users reach navigation first. */}
        <TabList
          role="navigation"
          accessibilityLabel="Main"
          style={[
            styles.bar,
            {
              top: BAR_TOP + insets.top,
              backgroundColor: theme.colors.surface,
              borderWidth: theme.hairline,
              borderColor: theme.colors.borderElevated,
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

// `position: fixed` / `overflow-x: auto` are supported by RNW but not in
// RN's `ViewStyle`; this file is web-only, so they are cast in one place.
const webBar = {
  position: 'fixed',
  overflowX: 'auto',
  scrollbarWidth: 'none',
} as unknown as ViewStyle;

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  bar: {
    ...webBar,
    left: '50%',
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
    // `minHeight`, never `height`, so a scaled label can still grow the pill.
    minHeight: TRIGGER_MIN_HEIGHT,
    borderRadius: Radius.pill,
    paddingHorizontal: Spacing.xl,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    cursor: 'pointer',
  },
});
