/**
 * Tab layout.
 *
 * Uses `NativeTabs`, so the tab bar is a real `UITabBarController` on iOS and
 * Material BottomNavigationView on Android rather than a JS reimplementation.
 * Three iOS-26-native behaviours are enabled and each was chosen for a reason:
 *
 *   minimizeBehavior: 'onScrollDown' — the bar shrinks while the user is
 *     reading down a chart and returns on the way up. This is the single
 *     behaviour that makes a dense data app feel native rather than web-ish,
 *     and it gives back the vertical space the content actually wants.
 *
 *   blurEffect — the bar picks up the content scrolling beneath it, which is
 *     what makes the material read as *floating chrome* rather than a solid
 *     strip glued to the bottom. It is confined to this one element; the rest
 *     of the app uses solid surfaces, so the glass means something.
 *
 *   indicatorColor — the Android active indicator. It uses the dedicated
 *     `tabIndicatorActive` token rather than `accentSubtle`: the subtle wash
 *     measured as a smudge on the near-black bar, so selected state was
 *     carried almost entirely by tint. The token sits a full step further
 *     from the bar ground in both themes.
 *
 *   labelVisibilityMode — Android's Material bar shows only the selected
 *     label by default (`auto` flips to `selected` at five tabs), which left
 *     the other four icon-only: mixed label presence reads as a bug. SDK 57's
 *     types name the all-labels mode `labeled` (there is no `all`); iOS UITabBar
 *     always shows every title, so `labeled` makes the platforms agree — with
 *     one exception. Past a 1.3x system font scale (the same cap the charts
 *     use) five always-on labels no longer fit a ~72dp slot on a 360dp phone
 *     and ellipsize, for exactly the users who enlarged text. There Android
 *     falls back to `selected`: Material widens the active item, so the
 *     selected name is legible and the rest go icon-only rather than truncated.
 *     iOS keeps `labeled` (the prop is Android-only there and its fixed 11pt
 *     labels do not scale, so nothing truncates). The scale is subscribed
 *     (`Dimensions` change, whose payload carries `fontScale`, seeded with a
 *     render-time `PixelRatio` read) rather than read once at mount: iOS
 *     users change Dynamic Type in Settings while backgrounded and return
 *     without a relaunch, and the fallback must apply to exactly those users
 *     mid-session, not only after a theme change or restart.
 *
 * Icons are SF Symbols on iOS and Material Symbols on Android, so each platform
 * reads as itself. Every glyph name below was verified against the shipped
 * symbol tables; an unknown name is a silent blank at runtime, not a type
 * error, so the check has to happen when the list is written. Models is a cube
 * on both platforms: SF `cube.fill` (verified in `sf-symbols-typescript`) and
 * Material `box` (verified as a key of `expo-symbols`' shipped Android symbol
 * table — the table has no literal `cube` key, and `box` is its cube glyph;
 * the previous `inventory_2` read as an archive tray at tab size).
 *
 * Web does not use this file: `_layout.web.tsx` owns the floating pill bar
 * there. Keep the five tab names in sync when adding or renaming a route.
 */

import { NativeTabs } from 'expo-router/unstable-native-tabs';
import React from 'react';
import { Dimensions, PixelRatio, Platform } from 'react-native';

import { ScreenChromeProvider, type ScreenChrome } from '../../components/ui';
import { useTheme } from '../../theme/ThemeProvider';

/**
 * Declares to every tab screen that it is inside native tabs, so `Screen`
 * applies the one inset the host leaves to it (the Android status bar) and
 * nothing else. See `components/ui/Screen.tsx` for the full ownership table.
 */
const CHROME: ScreenChrome = { kind: 'native-tabs' };

export default function TabsLayout() {
  const theme = useTheme();
  const isDark = theme.name === 'dark';
  const [fontScale, setFontScale] = React.useState(() => PixelRatio.getFontScale());
  React.useEffect(() => {
    const sub = Dimensions.addEventListener('change', ({ window }) => {
      setFontScale(window.fontScale);
    });
    return () => sub.remove();
  }, []);

  return (
    <ScreenChromeProvider chrome={CHROME}>
      <NativeTabs
        backgroundColor={theme.colors.surface}
        tintColor={theme.colors.accent}
        // All five labels on Android (see the header note); iOS shows every
        // title regardless, so this only pins the platform that defaults to
        // selected-only. Above the charts' 1.3x font-scale cap, Android drops
        // to selected-only so the enlarged labels fit instead of ellipsizing.
        labelVisibilityMode={Platform.OS === 'android' && fontScale > 1.3 ? 'selected' : 'labeled'}
        // Inactive icon and label share the `tabIconInactive` step (the
        // `textSecondary` value, named for the tab bar) so the pair reads as
        // one quieter neighbour to the accent-tinted selected tab, instead of
        // a faint tertiary icon beside a brighter label.
        iconColor={{ default: theme.colors.tabIconInactive, selected: theme.colors.accent }}
        labelStyle={{
          // Tab labels are set from the type scale rather than a literal, so a
          // change to `micro` moves them with everything else.
          default: {
            color: theme.colors.tabIconInactive,
            fontSize: theme.type.micro.fontSize,
            fontWeight: '500',
          },
          selected: {
            color: theme.colors.accent,
            fontSize: theme.type.micro.fontSize,
            fontWeight: '600',
          },
        }}
        indicatorColor={theme.colors.tabIndicatorActive}
        rippleColor={theme.colors.accentSubtle}
        // iOS 26: shrink on scroll-down, restore on scroll-up.
        minimizeBehavior={Platform.OS === 'ios' ? 'onScrollDown' : 'never'}
        blurEffect={isDark ? 'systemChromeMaterialDark' : 'systemChromeMaterial'}
        shadowColor="transparent"
      >
        <NativeTabs.Trigger name="index">
          <NativeTabs.Trigger.Label>Overview</NativeTabs.Trigger.Label>
          <NativeTabs.Trigger.Icon sf="house.fill" md="home" />
        </NativeTabs.Trigger>

        <NativeTabs.Trigger name="usage">
          <NativeTabs.Trigger.Label>Usage</NativeTabs.Trigger.Label>
          <NativeTabs.Trigger.Icon sf="chart.bar.fill" md="bar_chart" />
        </NativeTabs.Trigger>

        <NativeTabs.Trigger name="models">
          <NativeTabs.Trigger.Label>Models</NativeTabs.Trigger.Label>
          <NativeTabs.Trigger.Icon sf="cube.fill" md="box" />
        </NativeTabs.Trigger>

        <NativeTabs.Trigger name="keys">
          <NativeTabs.Trigger.Label>Keys</NativeTabs.Trigger.Label>
          <NativeTabs.Trigger.Icon sf="key.fill" md="key" />
        </NativeTabs.Trigger>

        <NativeTabs.Trigger name="settings">
          <NativeTabs.Trigger.Label>Settings</NativeTabs.Trigger.Label>
          <NativeTabs.Trigger.Icon sf="gearshape.fill" md="settings" />
        </NativeTabs.Trigger>
      </NativeTabs>
    </ScreenChromeProvider>
  );
}
