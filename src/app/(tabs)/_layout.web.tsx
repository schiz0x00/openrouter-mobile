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
 * pill the shim drew — 24px from the top, 40px tall, 25px radius, the active
 * tab in `accentSubtle` with an `accent` label, the rest in `textTertiary`.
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
import { forwardRef, useEffect, type ForwardRefExoticComponent, type RefAttributes } from 'react';
import {
  Pressable,
  StyleSheet,
  Text,
  type GestureResponderEvent,
  type PressableProps,
  type View,
  type ViewProps,
  type ViewStyle,
} from 'react-native';

import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { ScreenChromeProvider, type ScreenChrome } from '../../components/ui';
import { useTheme } from '../../theme/ThemeProvider';
import { Spacing } from '../../theme/tokens';

/**
 * The bar's geometry, in one place. `position: fixed` means it reserves no
 * space, so the screens inside have to clear it: `Screen` reads `barClearance`
 * from the chrome below and pads that much (plus the top safe-area inset,
 * which the bar also sits below) above its content.
 */
const BAR_TOP = 24;
const BAR_HEIGHT = 40;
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
}

const TabPill = forwardRef<View, TabPillProps>(function TabPill(
  { isFocused = false, href, onPress, label, style, ...rest },
  ref
) {
  const theme = useTheme();

  return (
    <LinkPressable
      ref={ref}
      href={href}
      onPress={onPress}
      role="link"
      aria-current={isFocused ? 'page' : undefined}
      style={[
        style,
        styles.trigger,
        // The browser paints its focus ring with this colour; keeping it on
        // the element means keyboard focus stays visible on both themes.
        { outlineColor: theme.colors.accent },
        isFocused ? { backgroundColor: theme.colors.accentSubtle } : null,
      ]}
      {...rest}
    >
      <Text
        numberOfLines={1}
        style={[
          styles.label,
          {
            color: isFocused ? theme.colors.accent : theme.colors.textTertiary,
            fontWeight: isFocused ? '600' : '500',
            fontSize: theme.type.micro.fontSize,
            lineHeight: theme.type.micro.lineHeight,
            letterSpacing: theme.type.micro.letterSpacing,
          },
        ]}
      >
        {label}
      </Text>
    </LinkPressable>
  );
});

export default function WebTabsLayout() {
  const theme = useTheme();
  const pathname = usePathname();
  const insets = useSafeAreaInsets();

  /**
   * The pill scrolls horizontally on narrow screens, and the active tab is
   * not necessarily in view on a direct load (`/settings` is the last one).
   * Reveal it once the bar exists: scrolling the bar, not the window, so a
   * deep link does not move the page.
   *
   * This runs after hydration, so it cannot affect the static markup or the
   * hydration comparison.
   */
  useEffect(() => {
    if (typeof document === 'undefined') return;

    const bar = document.querySelector<HTMLElement>('[role="navigation"][aria-label="Main"]');
    const active = bar?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!bar || !active) return;

    const barRect = bar.getBoundingClientRect();
    const activeRect = active.getBoundingClientRect();
    if (activeRect.left < barRect.left || activeRect.right > barRect.right) {
      bar.scrollLeft += activeRect.left - barRect.left - (barRect.width - activeRect.width) / 2;
    }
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
            { top: BAR_TOP + insets.top, backgroundColor: theme.colors.background },
          ]}
        >
          {TABS.map((tab) => (
            <TabTrigger key={tab.name} name={tab.name} href={tab.href} asChild>
              <TabPill label={tab.label} />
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
    borderRadius: 25,
    padding: 5,
    flexDirection: 'row',
    alignItems: 'center',
    zIndex: 10,
  },
  trigger: {
    height: 30,
    borderRadius: 20,
    paddingHorizontal: 20,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    cursor: 'pointer',
  },
  label: {
    // Colours, size and weight come from the active theme at the usage site.
  },
});
