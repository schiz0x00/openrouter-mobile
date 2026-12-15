/**
 * Tab layout: `NativeTabs` (real `UITabBarController` / Material bar).
 * iOS 26: `minimizeBehavior: 'onScrollDown'` shrinks the bar while reading,
 * `blurEffect` makes it float over content. Android: `indicatorColor` is the
 * dedicated `tabIndicatorActive` token; the selected label uses
 * `accentPressed` in light mode because `accent` on the indicator fill is
 * below AA at 11pt. `labelVisibilityMode: 'labeled'` shows all five labels
 * (Android would otherwise show only the selected one), dropping to
 * `'selected'` on Android past a 1.3x font scale, where five labels would
 * ellipsize — see `AndroidNativeTabsBar`.
 *
 * Icons are SF Symbols / Material Symbols, each name verified against the
 * shipped symbol tables (an unknown name is a silent blank): Models is
 * `cube.fill` / `box`. Web uses `_layout.web.tsx` instead.
 */

import { NativeTabs } from 'expo-router/unstable-native-tabs';
import React from 'react';
import { Platform } from 'react-native';

import { ScreenChromeProvider, type ScreenChrome } from '../../components/ui';
import { useDisplayFontScale } from '../../components/ui/useDisplayFontScale';
import { useTheme } from '../../theme/ThemeProvider';

/** Declares to every tab screen that it is inside native tabs (see `Screen.tsx`). */
const CHROME: ScreenChrome = { kind: 'native-tabs' };

function NativeTabsBar({ labelVisibilityMode }: { labelVisibilityMode: 'selected' | 'labeled' }) {
  const theme = useTheme();
  const isDark = theme.name === 'dark';
  // Android-light only: the indicator pill sits behind the selected label,
  // and `accentPressed` on it clears AA where `accent` does not.
  const selectedLabelColor =
    !isDark && Platform.OS === 'android' ? theme.colors.accentPressed : theme.colors.accent;

  return (
    <NativeTabs
      backgroundColor={theme.colors.surface}
      tintColor={theme.colors.accent}
      labelVisibilityMode={labelVisibilityMode}
      iconColor={{ default: theme.colors.tabIconInactive, selected: theme.colors.accent }}
      labelStyle={{
        default: {
          color: theme.colors.tabIconInactive,
          fontSize: theme.type.micro.fontSize,
          fontWeight: '500',
        },
        selected: {
          color: selectedLabelColor,
          fontSize: theme.type.micro.fontSize,
          fontWeight: '600',
        },
      }}
      indicatorColor={theme.colors.tabIndicatorActive}
      rippleColor={theme.colors.accentSubtle}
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
  );
}

/**
 * Android-only: past a 1.3x font scale, fall back to selected-only labels so
 * enlarged labels fit instead of truncating. iOS never subscribes (its fixed
 * 11pt labels cannot ellipsize).
 */
function AndroidNativeTabsBar() {
  const fontScale = useDisplayFontScale();
  return <NativeTabsBar labelVisibilityMode={fontScale > 1.3 ? 'selected' : 'labeled'} />;
}

export default function TabsLayout() {
  return (
    <ScreenChromeProvider chrome={CHROME}>
      {Platform.OS === 'android' ? (
        <AndroidNativeTabsBar />
      ) : (
        <NativeTabsBar labelVisibilityMode="labeled" />
      )}
    </ScreenChromeProvider>
  );
}
