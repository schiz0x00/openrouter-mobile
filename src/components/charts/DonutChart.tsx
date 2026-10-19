/**
 * Donut / ring chart for cost share.
 *
 * A donut rather than a pie for three reasons: the hole carries the total (so
 * the number the reader actually wants needs no separate heading), segments
 * are comparable by arc length which is a more honest encoding than wedge
 * *area* for a part-to-whole, and small slices stay visible as thin arcs
 * instead of vanishing.
 *
 * A donut is the wrong form past about six slices, so the caller passes
 * `maxSlices` and the remainder is folded into a neutral "Other" — the chart
 * never silently drops spend.
 */

import React, { useMemo } from 'react';
import { StyleSheet, View } from 'react-native';
import Animated, {
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import Svg, { Circle, Path } from 'react-native-svg';

import type { RankedItem } from '../../lib/analytics/series';
import { useReduceMotion, useTheme } from '../../theme/ThemeProvider';
import { Text } from '../ui/Text';
import { arcPath } from './geometry';

// react-native-svg elements do not accept an animated `style` prop, so the
// entrance animates a plain View wrapper instead — same UI-thread animation,
// and it type-checks.
const AnimatedView = Animated.createAnimatedComponent(View);

export interface DonutChartProps {
  items: readonly RankedItem[];
  size?: number;
  thickness?: number;
  colors?: readonly string[];
  /** Centre headline, usually the total. */
  centerValue?: string;
  centerLabel?: string;
  formatValue: (value: number) => string;
  maxSlices?: number;
}

export function DonutChart({
  items,
  size = 168,
  thickness = 22,
  colors,
  centerValue,
  centerLabel,
  formatValue,
  maxSlices = 6,
}: DonutChartProps) {
  const theme = useTheme();
  const reduceMotion = useReduceMotion();

  const slices = useMemo(
    () => prepareSlices(items, maxSlices, theme.colors.textTertiary),
    [items, maxSlices, theme.colors.textTertiary]
  );
  const cx = size / 2;
  const cy = size / 2;
  const outer = size / 2 - 2;
  const inner = outer - thickness;

  const total = slices.reduce((sum, s) => sum + s.value, 0);

  const progress = useSharedValue(reduceMotion ? 1 : 0);
  React.useEffect(() => {
    progress.value = reduceMotion
      ? 1
      : withTiming(1, { duration: 560, easing: Easing.out(Easing.cubic) });
  }, [progress, reduceMotion, total]);

  const entranceStyle = useAnimatedStyle(() => {
    // A scale-in, not a rotation.
    //
    // This used to be `rotate(progress * 360deg)` under a comment claiming it
    // scaled the arc group. Nothing scaled: at progress 0 the ring was already
    // fully drawn, so the animation was a full revolution that revealed
    // nothing and, mid-spin, parked every coloured segment at an angular
    // position that misattributes its share — the largest model sweeping past
    // the 12 o'clock start of the ring. A scale about the centre is a real
    // entrance, and unlike a per-slice `strokeDashoffset` reveal it needs no
    // geometry rewrite and still works for the single-slice full-ring case.
    return { transform: [{ scale: progress.value }] };
  });

  const centreText = centerValue ?? (total > 0 ? formatValue(total) : undefined);

  const a11y = useMemo(() => {
    if (slices.length === 0) return 'No spending to break down';
    const parts = slices.map((s) => `${s.label} ${Math.round(s.share * 100)}%`).join(', ');
    return `Spend by ${slices.length} ${slices.length === 1 ? 'category' : 'categories'}: ${parts}`;
  }, [slices]);

  // `slices` is already filtered to positive values, so a non-empty list with
  // a zero total would mean a rounding artefact rather than spend. Refusing to
  // draw keeps a fully-occluded ring off the screen instead of showing a
  // coloured band for nothing.
  if (slices.length === 0 || total <= 0) {
    return (
      <View style={[styles.center, { width: size, height: size }]}>
        <Text variant="caption" tone="tertiary" center>
          No spend
        </Text>
      </View>
    );
  }

  // A single non-zero slice is a full ring: drawing a 2π arc degenerates.
  const single = slices.length === 1;

  return (
    <View
      style={{ width: size, height: size }}
      accessible
      accessibilityRole="image"
      accessibilityLabel={a11y}
    >
      <Svg width={size} height={size}>
        {/* Track, so a partially-spending month still reads as a ring. It is
            the chart's gridline role — a rule drawn on the plot ground — not
            the UI meter's track, which exists for a different surface. */}
        <Circle
          cx={cx}
          cy={cy}
          r={(outer + inner) / 2}
          stroke={theme.chart.gridline}
          strokeWidth={thickness}
          fill="none"
        />
        <AnimatedView style={[StyleSheet.absoluteFill, entranceStyle]} pointerEvents="none">
          <Svg width={size} height={size}>
            {single ? (
              <Circle
                cx={cx}
                cy={cy}
                r={(outer + inner) / 2}
                stroke={slices[0]?.color ?? colors?.[0] ?? theme.colors.accent}
                strokeWidth={thickness}
                strokeLinecap="round"
                fill="none"
              />
            ) : (
              slices.map((slice, i) => (
                <Path
                  key={slice.key}
                  d={arcPath(cx, cy, outer, inner, slice.startAngle, slice.endAngle)}
                  // `slice.color` first: the folded "Other" row carries a
                  // neutral, and a categorical array would otherwise hand it
                  // the next hue in the fixed order.
                  fill={slice.color ?? colors?.[i % (colors?.length || 1)] ?? theme.colors.accent}
                />
              ))
            )}
          </Svg>
        </AnimatedView>
      </Svg>

      {centreText ? (
        <View style={styles.overlay} pointerEvents="none">
          <Text variant="title2" tone="primary" numberOfLines={1} adjustsFontSizeToFit>
            {centreText}
          </Text>
          {centerLabel ? (
            <Text variant="micro" tone="tertiary" numberOfLines={1}>
              {centerLabel}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

interface Slice extends RankedItem {
  startAngle: number;
  endAngle: number;
  /** Set only on the folded row, which is not a categorical series. */
  color?: string;
}

/** The key the folded tail is identified by, in the accessibility summary too. */
const OTHER_KEY = '__rest__';

/**
 * Collapses a long tail into one neutral slice so nothing is dropped.
 *
 * §6.4: "a 9th series folds into an explicit **'Other'** row in
 * `text-tertiary`, not a generated 9th hue". Two things follow from that and
 * both used to be wrong here. The row was labelled `"4 more"`, which names a
 * count rather than the category the reader is looking for — you cannot ask
 * "how much is Other?" of a row called "4 more". And it took `colors[i]` off
 * the end of the categorical array, so the eighth real series and the
 * aggregate shared a hue, which is the same "colour follows the entity"
 * failure as striping a ranked list.
 *
 * The fold still carries the tail's own value, so no spend is dropped — it is
 * moved from N unlabelled arcs into one honestly-labelled row.
 */
function prepareSlices(
  items: readonly RankedItem[],
  maxSlices: number,
  otherColor: string
): Slice[] {
  const withValue = items.filter((i) => i.value > 0);
  if (withValue.length === 0) return [];

  const head = withValue.slice(0, maxSlices);
  const tail = withValue.slice(maxSlices);
  const total = withValue.reduce((s, i) => s + i.value, 0);

  const finalItems: RankedItem[] =
    tail.length > 0
      ? [
          ...head,
          {
            key: OTHER_KEY,
            label: 'Other',
            value: tail.reduce((s, i) => s + i.value, 0),
            share: tail.reduce((s, i) => s + i.share, 0),
            requestCount: 0,
            tokens: 0,
          },
        ]
      : head;

  let angle = 0;
  return finalItems.map((item) => {
    const sweep = total > 0 ? (item.value / total) * Math.PI * 2 : 0;
    const slice: Slice = { ...item, startAngle: angle, endAngle: angle + sweep };
    if (item.key === OTHER_KEY) slice.color = otherColor;
    angle += sweep;
    return slice;
  });
}

const styles = StyleSheet.create({
  center: { alignItems: 'center', justifyContent: 'center' },
  overlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 28,
  },
});
