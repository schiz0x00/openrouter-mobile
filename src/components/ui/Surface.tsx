/**
 * Card surfaces: `sunken` wells behind a control, `base` cards/rows,
 * `elevated` sheets/menus, `plain` transparent. `base`/`elevated` are
 * bordered by default.
 */

import React, { createContext } from 'react';
import { View, type StyleProp, type ViewProps, type ViewStyle } from 'react-native';

import { useTheme } from '../../theme/ThemeProvider';

export type SurfaceLevel = 'sunken' | 'base' | 'elevated' | 'plain';

/**
 * The enclosing surface's level, so primitives inside (e.g. `ListRow` press
 * fills) can adapt without a threaded prop. Every `Surface` provides its
 * own level, so nesting resets it; `null` outside any surface is the base case.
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
  const background: Record<SurfaceLevel, string> = {
    sunken: theme.colors.surfaceSunken,
    base: theme.colors.surface,
    elevated: theme.colors.surfaceElevated,
    plain: 'transparent',
  };
  const borderColor: Record<SurfaceLevel, string> = {
    sunken: theme.colors.borderStrong,
    base: theme.colors.border,
    elevated: theme.colors.borderElevated,
    plain: theme.colors.border,
  };
  const shouldBorder = bordered ?? (level === 'base' || level === 'elevated');

  return (
    <SurfaceLevelContext.Provider value={level}>
      <View
        {...rest}
        style={[
          { backgroundColor: background[level], borderRadius: radius ?? theme.radius.md, padding },
          // A bordered sunken well pairs `borderStrong` with its fill (the
          // sunken fill alone is near the page ground's contrast).
          shouldBorder ? { borderWidth: theme.hairline, borderColor: borderColor[level] } : null,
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
