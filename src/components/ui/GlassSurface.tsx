/**
 * Surfaces.
 *
 * Three levels, used deliberately rather than decoratively:
 *   `sunken`    — wells behind a control (segmented track, code, chart track)
 *   `base`      — the default card/list row
 *   `elevated`  — sheets and menus that must read as above the page
 *
 * Glass is a *separate* component on purpose. Apple's HIG treats Liquid Glass
 * as chrome that floats over content — tab bars, transient controls, scrubber
 * tooltips — not as a card fill. Putting a blur behind every statistic is the
 * fastest way to make a data-dense screen unreadable on a phone, so `Surface`
 * never blurs and `GlassSurface` is opt-in at a small number of call sites.
 */

import { BlurView } from 'expo-blur';
import { GlassView, isLiquidGlassAvailable } from 'expo-glass-effect';
import React from 'react';
import {
  Platform,
  StyleSheet,
  View,
  type StyleProp,
  type ViewProps,
  type ViewStyle,
} from 'react-native';

import { useTheme } from '../../theme/ThemeProvider';

export type SurfaceLevel = 'sunken' | 'base' | 'elevated' | 'plain';

export interface SurfaceProps extends ViewProps {
  level?: SurfaceLevel;
  /** Adds a hairline border. On by default for `base` and `elevated`. */
  bordered?: boolean;
  padding?: number;
  radius?: number;
  style?: StyleProp<ViewStyle>;
  children?: React.ReactNode;
}

export function Surface({
  level = 'base',
  bordered,
  padding = 0,
  radius,
  style,
  children,
  ...rest
}: SurfaceProps) {
  const theme = useTheme();
  const background =
    level === 'sunken'
      ? theme.colors.surfaceSunken
      : level === 'elevated'
        ? theme.colors.surfaceElevated
        : level === 'plain'
          ? 'transparent'
          : theme.colors.surface;

  const shouldBorder = bordered ?? (level === 'base' || level === 'elevated');
  const borderRadius = radius ?? theme.radius.md;

  return (
    <View
      {...rest}
      style={[
        {
          backgroundColor: background,
          borderRadius,
          padding,
        },
        shouldBorder ? { borderWidth: theme.hairline, borderColor: theme.colors.border } : null,
        style,
      ]}
    >
      {children}
    </View>
  );
}

export interface GlassSurfaceProps extends ViewProps {
  /** Visual weight of the material. */
  variant?: 'regular' | 'clear';
  /** Tint applied over the blur. Defaults to the theme ground. */
  tint?: string;
  radius?: number;
  padding?: number;
  style?: StyleProp<ViewStyle>;
  children?: React.ReactNode;
}

/**
 * A floating material surface.
 *
 * Uses the real iOS 26 `UIGlassEffect` where the OS provides it, and a
 * `BlurView` elsewhere. On Android the blur is a real (if subtler) effect but
 * costs a native view per instance, so this stays off the list rows and lives
 * only on the handful of floating elements that should feel transient.
 */
export function GlassSurface({
  variant = 'regular',
  tint,
  radius,
  padding = 0,
  style,
  children,
  ...rest
}: GlassSurfaceProps) {
  const theme = useTheme();
  const borderRadius = radius ?? theme.radius.lg;
  /**
   * `base` deliberately carries no `padding`.
   *
   * Both branches inset their content exactly once: the glass branch through
   * the style it hands `GlassView`, the fallback through the wrapper its
   * children sit in. It used to be on `base` *and* on the fallback's wrapper,
   * so a `padding={16}` card inset its content by 32 on every platform that
   * took the fallback and by 16 on iOS.
   */
  const base = [
    { borderRadius, overflow: 'hidden' as const },
    { borderWidth: theme.hairline, borderColor: theme.colors.border },
    style,
  ];

  if (Platform.OS === 'ios' && isLiquidGlassAvailable()) {
    return (
      <GlassView
        {...rest}
        glassEffectStyle={variant === 'clear' ? 'clear' : 'regular'}
        isInteractive={false}
        tintColor={tint}
        style={[base, { padding }]}
      >
        {children}
      </GlassView>
    );
  }

  // Fallback: an opaque-tinted blur. Android's BlurView is not a true
  // backdrop filter, so it needs a solid base to read correctly over content.
  return (
    <View {...rest} style={[base, { backgroundColor: theme.colors.background }]}>
      <BlurView
        intensity={variant === 'clear' ? 20 : 40}
        tint={theme.name === 'dark' ? 'dark' : 'light'}
        style={StyleSheet.absoluteFill}
      />
      {/* Absolute, or it is invisible: an empty view with a background colour
          and no children measures 0×0, so the fallback's tint used to reach no
          pixel while the iOS branch tinted its glass. `pointerEvents: none`
          because this is decoration painted over the blur, not a target. */}
      <View
        pointerEvents="none"
        style={[StyleSheet.absoluteFill, { backgroundColor: tint ?? 'transparent' }]}
      />
      <View style={{ padding }}>{children}</View>
    </View>
  );
}
