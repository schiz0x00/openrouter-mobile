/**
 * The grouped-list signature: one bordered surface, hairline dividers between
 * rows, no trailing rule.
 *
 * This is the pattern key detail already proved with its private
 * RowGroup/RowDivider copies, promoted so settings, model detail and future
 * grouped screens stop rebuilding separators by hand. The divider insets to
 * the text column (`spacing.lg`, the ListRow horizontal padding) in the
 * comfortable density and one step tighter (`spacing.md`) in compact rows.
 *
 * `density` flows to descendant `ListRow`s through context: a row inside a
 * compact group renders compact unless it sets its own `density`. Controls
 * imports this context one-way; this file imports nothing from Controls, so
 * there is no cycle.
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

// Memoized: `RowGroup` creates a fresh `<RowDivider/>` per row pair in its
// `.map` (no props), and the React Compiler cannot cache elements built
// there — so without `memo` every divider re-ran its theme/density hooks and
// style allocation on every parent re-render despite identical inputs.
// RowGroup passes no props, so the shallow compare hits; theme and density
// arrive via context, which bypasses the memo bailout and still propagates.
// Explicit callers passing a fresh inline `style` object simply miss the
// memo, same as `ListRow` today.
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
          // Logical start, not physical left: in RTL the text column insets
          // from the right, and a physical margin would inset the wrong side.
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
  /**
   * Which border token outlines the group. Defaults to the plain `border`
   * — the global default, deliberately unchanged. A group contained in a
   * `Sheet` passes `'borderStrong'`: on the Sheet's elevated ground the
   * plain border is ~1.03:1 in dark (Sheet.tsx documents it as
   * "effectively no outline"), so sheet-contained groups need the stronger
   * outline, like the sibling picker Surfaces already use.
   */
  borderTone?: 'border' | 'borderStrong';
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

/**
 * Stacks rows in one surface with hairline separation and **no trailing
 * rule**: dividers go strictly between children. `overflow: 'hidden'` clips
 * a row's pressed fill to the card radius instead of painting over the
 * border corners.
 *
 * The card elevation lives on an outer wrapper, not on the clipping
 * surface: a shadow spread on the same view as `overflow: 'hidden'` is
 * clipped by that view's own bounds, so the light-theme card shadow would
 * never paint. The outer view carries the caller's `style`,
 * `theme.elevation.card` and the card radius (before the caller's style, so
 * a caller radius still wins): elevation is cast from the outer view's
 * bounds, so without the radius the light-theme shadow would be
 * square-cornered and peek into the inner surface's rounded corner cut-outs
 * as a faint square halo. The inner view keeps the surface/border/radius/
 * clipping and the rows.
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
            // Key by the child's own assigned key (preserved by
            // `Children.toArray`), never the position: keying by index would
            // re-associate stateful rows (Disclosure open state, ToggleRow
            // shared values, TextField focus) with the wrong row on insert,
            // remove or reorder.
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
