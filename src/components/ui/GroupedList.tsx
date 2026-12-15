/**
 * One bordered surface with hairline dividers strictly between rows.
 * `density` reaches descendant `ListRow`s via context; this file imports
 * nothing from Controls, so there is no cycle.
 */

import React, { createContext, memo } from 'react';
import { View, type StyleProp, type ViewStyle } from 'react-native';

import { useTheme } from '../../theme/ThemeProvider';

export type GroupedDensity = 'comfortable' | 'compact';

export const GroupedDensityContext = createContext<GroupedDensity | null>(null);

export interface RowDividerProps {
  /** Override the text-column inset. Defaults by density (lg / md). */
  inset?: number;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

// Memoized: RowGroup mints a fresh `<RowDivider/>` per row pair and the
// compiler cannot cache elements built in `.map`. Theme/density arrive via
// context, which bypasses the memo bailout and still propagates.
export const RowDivider = memo(function RowDivider({ inset, style, testID }: RowDividerProps) {
  const theme = useTheme();
  const density = React.useContext(GroupedDensityContext);
  const resolvedInset = inset ?? (density === 'compact' ? theme.spacing.md : theme.spacing.lg);

  return (
    <View
      testID={testID}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[
        {
          height: theme.hairline,
          backgroundColor: theme.colors.separator,
          // Logical start, not physical left, so RTL insets the right side.
          marginStart: resolvedInset,
        },
        style,
      ]}
    />
  );
});

export interface RowGroupProps {
  children: React.ReactNode;
  density?: GroupedDensity;
  /** Sheet-contained groups pass `'borderStrong'`: the plain border is
   *  effectively invisible on the Sheet's elevated ground. */
  borderTone?: 'border' | 'borderStrong';
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

/**
 * Rows in one surface, no trailing rule. Elevation and the card radius sit
 * on the outer wrapper (before the caller's style, so a caller radius
 * wins); the inner view carries surface/border/radius/`overflow:'hidden'`
 * so the shadow is not clipped by its own view's bounds.
 */
export function RowGroup({
  children,
  density = 'comfortable',
  borderTone = 'border',
  style,
  testID,
}: RowGroupProps) {
  const theme = useTheme();
  const rows = React.Children.toArray(children);

  return (
    <GroupedDensityContext.Provider value={density}>
      <View
        testID={testID}
        style={[theme.elevation.card, { borderRadius: theme.radius.md }, style]}
      >
        <View
          style={{
            backgroundColor: theme.colors.surface,
            borderColor: theme.colors[borderTone],
            borderWidth: theme.hairline,
            borderRadius: theme.radius.md,
            overflow: 'hidden',
          }}
        >
          {rows.map((child, index) => (
            // Key by the child's own key, never position: index keys would
            // move row state (disclosure, toggles, focus) on reorder.
            <React.Fragment key={React.isValidElement(child) ? (child.key ?? index) : index}>
              {child}
              {index < rows.length - 1 ? <RowDivider /> : null}
            </React.Fragment>
          ))}
        </View>
      </View>
    </GroupedDensityContext.Provider>
  );
}
