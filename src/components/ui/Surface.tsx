/**
 * Surfaces.
 *
 * Three levels, used deliberately rather than decoratively:
 *   `sunken`    — wells behind a control (segmented track, code, chart track)
 *   `base`      — the default card/list row
 *   `elevated`  — sheets and menus that must read as above the page
 *
 * Extracted verbatim from its former home, which also carried the
 * liquid-glass material. That component was removed (Wave 1): a blur
 * behind data-dense content is the fastest way to make a screen unreadable
 * on a low-end phone, and nothing in the app rendered it. The level,
 * bordered, padding and radius API below is unchanged, so every existing
 * `Surface` call site reads exactly as it did.
 */

import React, { createContext } from 'react';
import { View, type StyleProp, type ViewProps, type ViewStyle } from 'react-native';

import { useTheme } from '../../theme/ThemeProvider';

export type SurfaceLevel = 'sunken' | 'base' | 'elevated' | 'plain';

/**
 * The enclosing `Surface` level, mirroring `GroupedDensityContext`
 * (`GroupedList.tsx`): primitives inside a surface read it instead of
 * threading a level prop through every screen. `ListRow` is the reader —
 * a row resting on a `sunken` well presses to `surfacePressedSunken`
 * (one step further from that ground) where a row on `surface` presses to
 * `surfacePressed`; without the level, `surfacePressed` on `surfaceSunken`
 * is ~1.04:1 (light) and the press is invisible. Every `Surface` provides
 * its own level (never a passthrough), so a `base` card nested inside a
 * sunken well correctly resets its rows to the base press fill. `null`
 * outside any `Surface` reads as the base case.
 */
export const SurfaceLevelContext = createContext<SurfaceLevel | null>(null);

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
    <SurfaceLevelContext.Provider value={level}>
      <View
        {...rest}
        style={[
          {
            backgroundColor: background,
            borderRadius,
            padding,
          },
          // Elevated separates with the elevated outline plus the elevated
          // shadow; base separates with the plain border plus the card shadow
          // (in light, where white cards on the near-white ground would
          // otherwise read as a hairline alone). Dark elevation is all zeros,
          // so spreading it costs nothing there. A bordered sunken well pairs
          // `borderStrong` with its fill: the sunken fill itself is only
          // ~1.02:1 (dark) / ~1.07:1 (light) against the page ground, so the
          // plain `border` hairline (~1.17:1 / ~1.24:1) leaves the well
          // reading as loose text on a low-end screen — the same pairing
          // `States.tsx`'s sunken discs and BYOK's bordered sunken wells use.
          shouldBorder
            ? {
                borderWidth: theme.hairline,
                borderColor:
                  level === 'elevated'
                    ? theme.colors.borderElevated
                    : level === 'sunken'
                      ? theme.colors.borderStrong
                      : theme.colors.border,
              }
            : null,
          level === 'elevated'
            ? theme.elevation.elevated
            : level === 'base'
              ? theme.elevation.card
              : null,
          style,
        ]}
      >
        {children}
      </View>
    </SurfaceLevelContext.Provider>
  );
}
