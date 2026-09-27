/**
 * Ranked horizontal bars.
 *
 * The right form for "top N by X": the category label is longer than any sane
 * x-axis, so putting it beside the bar and letting the bar encode only the
 * *magnitude* reads faster than a vertical chart with rotated labels. Bars are
 * sorted descending and normalised to the largest item, not to the total, so
 * the top bar is always full width and the comparison is between items.
 *
 * Labels sit outside the bar and values are direct-labelled at the end, so no
 * legend and no axis are needed at all.
 */

import React, { useMemo } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import Animated, {
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withTiming,
} from 'react-native-reanimated';

import type { RankedItem } from '../../lib/analytics/series';
import { useReduceMotion, useTheme } from '../../theme/ThemeProvider';
import { Text } from '../ui/Text';

const AnimatedView = Animated.createAnimatedComponent(View);

export interface RankedBarsProps {
  items: readonly RankedItem[];
  /** Formats the direct-labelled value. */
  formatValue: (value: number) => string;
  /** Formats the secondary line under the value, e.g. the share. */
  formatDetail?: (item: RankedItem) => string | undefined;
  onPressItem?: (item: RankedItem) => void;
  /** Caps how many rows render; the rest are the "N more" bucket. */
  maxRows?: number;
  colors?: readonly string[];
  /** Colour for a single-series list. Falls back to `series[0]`. */
  color?: string;
}

const BAR_HEIGHT = 8;

export function RankedBars({
  items,
  formatValue,
  formatDetail,
  onPressItem,
  maxRows = 8,
  colors,
  color,
}: RankedBarsProps) {
  const theme = useTheme();
  const reduceMotion = useReduceMotion();

  const rows = useMemo(() => items.slice(0, maxRows), [items, maxRows]);
  const max = useMemo(() => rows.reduce((m, item) => (item.value > m ? item.value : m), 0), [rows]);

  return (
    <View style={{ gap: 14 }}>
      {rows.map((item, index) => (
        <RankedBar
          key={item.key}
          item={item}
          max={max}
          index={index}
          color={color ?? colors?.[index % (colors?.length || 1)] ?? theme.colors.accent}
          formatValue={formatValue}
          formatDetail={formatDetail}
          onPress={onPressItem ? () => onPressItem(item) : undefined}
          animate={!reduceMotion}
        />
      ))}
    </View>
  );
}

function RankedBar({
  item,
  max,
  index,
  color,
  formatValue,
  formatDetail,
  onPress,
  animate,
}: {
  item: RankedItem;
  max: number;
  index: number;
  color: string;
  formatValue: (value: number) => string;
  formatDetail?: (item: RankedItem) => string | undefined;
  onPress?: () => void;
  animate: boolean;
}) {
  const theme = useTheme();
  // A zero max means every item is zero; render the track at full width but
  // fill nothing, so the row still occupies its space and the list does not
  // jump when real data arrives.
  const ratio = max > 0 ? Math.max(0, Math.min(1, item.value / max)) : 0;
  const progress = useSharedValue(animate ? 0 : ratio);

  React.useEffect(() => {
    if (!animate) {
      progress.value = ratio;
      return;
    }
    progress.value = withDelay(
      index * 45,
      withTiming(ratio, { duration: 420, easing: Easing.out(Easing.cubic) })
    );
  }, [ratio, index, animate, progress]);

  const fillStyle = useAnimatedStyle(() => ({ width: `${progress.value * 100}%` }));

  const detail = formatDetail?.(item);

  const content = (
    <>
      <View style={styles.header}>
        <Text variant="caption" tone="secondary" numberOfLines={1} style={styles.label}>
          {item.label}
        </Text>
        <View style={styles.values}>
          <Text variant="captionStrong" tone="primary" tabular>
            {formatValue(item.value)}
          </Text>
          {detail ? (
            <Text variant="micro" tone="tertiary" tabular style={{ marginLeft: 6 }}>
              {detail}
            </Text>
          ) : null}
        </View>
      </View>
      <View
        style={[
          styles.track,
          { backgroundColor: theme.colors.track, borderRadius: BAR_HEIGHT / 2 },
        ]}
      >
        {ratio > 0 ? (
          <AnimatedView
            style={[
              styles.fill,
              { backgroundColor: color, borderRadius: BAR_HEIGHT / 2 },
              fillStyle,
            ]}
          />
        ) : null}
      </View>
    </>
  );

  if (!onPress) return content;

  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={`${item.label}, ${formatValue(item.value)}`}
      style={({ pressed }) => (pressed ? { opacity: 0.6 } : null)}
    >
      {content}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'baseline', marginBottom: 6 },
  label: { flex: 1, marginRight: 12 },
  values: { flexDirection: 'row', alignItems: 'baseline' },
  track: { height: BAR_HEIGHT, width: '100%', overflow: 'hidden' },
  fill: { height: BAR_HEIGHT },
});
