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

import React, { memo, useCallback, useMemo, useRef, useState } from 'react';
import { PixelRatio, Pressable, StyleSheet, View } from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import Svg, { Circle, Path } from 'react-native-svg';

import type { RankedItem } from '../../lib/analytics/series';
import { formatExact, formatPercent } from '../../lib/format/numbers';
import { easeOut } from '../../theme/motion';
import { useReduceMotion, useTheme } from '../../theme/ThemeProvider';
import { useTabFocused } from '../../hooks/useTabWarm';
import { Text } from '../ui/Text';
import { Icon } from '../ui/Icon';
import { arcPath } from './geometry';

// react-native-svg elements do not accept an animated `style` prop, so the
// entrance animates a plain View wrapper instead — same UI-thread animation,
// and it type-checks. The wrapper is *temporary* (charts#12): it exists only
// while the entrance plays, and the slices settle into the base track `Svg`
// when it unmounts, so a mounted donut never stacks two Svg surfaces.
const AnimatedView = Animated.createAnimatedComponent(View);

/**
 * Separator inset along each slice boundary, in points. Adjacent slices
 * sharing exact boundary points show the track through the anti-aliased seam
 * as a hairline gap that reads as missing data at low densities (charts#9);
 * 1pt per side (converted to an angle in `arcPath`) reads as a deliberate
 * separator instead.
 */
const SLICE_INSET_POINTS = 1;

/**
 * Upper bound on how far system font scaling may grow the donut centre
 * (a11y-platform#3). React Native multiplies a `Text`'s fontSize by the
 * system font scale, and `adjustsFontSizeToFit` then shrinks the result back
 * to the hole width — at 2.0x the centre rendered at roughly 1x, exactly the
 * enlargement Dynamic Type exists to provide, while a long total could
 * shrink almost without bound. Capping the *source* size at 1.3x (the same
 * cap `TimeSeriesChart` applies to its tick labels) lets a typical total
 * genuinely grow inside the hole; shrink-to-fit remains only as the guard
 * for exceptionally long values, and the exact total is always carried by
 * the chart's accessibility label.
 */
export const MAX_CENTRE_FONT_SCALE = 1.3;

/** `systemScale` capped at `MAX_CENTRE_FONT_SCALE`; unusable input reads as 1. */
export function cappedCentreFontScale(systemScale: number): number {
  if (!Number.isFinite(systemScale) || systemScale <= 0) return 1;
  return Math.min(systemScale, MAX_CENTRE_FONT_SCALE);
}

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
  /**
   * Render a legend under the ring: one row per slice in slice order — colour
   * dot, one-line label, share (only when the item has one), exact money.
   * Without it the slices are identifiable only by fragile position-matching
   * against the bars below (overview-usage#3). The folded row (`__rest__`, or
   * a producer's `__other__`) is tertiary and inert.
   */
  legend?: boolean;
  /**
   * Makes legend rows pressable (the folded row stays inert).
   * Receives the slice's `key`, so a model row can route to its detail the
   * same way the ranked bars below it do.
   */
  onPressItem?: (key: string) => void;
  accessibilityHint?: string;
}

export const DonutChart = memo(function DonutChart({
  items,
  size = 168,
  thickness = 22,
  colors,
  centerValue,
  centerLabel,
  formatValue,
  maxSlices = 6,
  legend = false,
  onPressItem,
  accessibilityHint,
}: DonutChartProps) {
  const theme = useTheme();
  const reduceMotion = useReduceMotion();
  const focused = useTabFocused();

  // Colour follows the entity, not the rank (charts#6): slots are assigned
  // over the displayed keys sorted alphabetically, so a slice keeps its hue
  // when a range change re-sorts the ranking. The palette is the caller's
  // `colors` when given, else the theme series; `__rest__` is neutral.
  const palette = colors ?? theme.series;
  const slices = useMemo(
    () => prepareSlices(items, maxSlices, theme.colors.textTertiary, palette),
    [items, maxSlices, theme.colors.textTertiary, palette]
  );
  const cx = size / 2;
  const cy = size / 2;
  const outer = size / 2 - 2;
  const inner = outer - thickness;

  // The centre total is the sum of the *filtered positives* — the same items
  // the ring is drawn from. A caller-supplied `centerValue` should be that
  // sum too; the default computed here always is (charts#11).
  const total = slices.reduce((sum, s) => sum + s.value, 0);
  const hasNegatives = useMemo(
    () => items.some((item) => Number.isFinite(item.value) && item.value < 0),
    [items]
  );

  const progress = useSharedValue(reduceMotion ? 1 : 0);
  // Entrance on first mount only: keying it on `total` replayed the scale-in
  // on every data change, including the instant in-memory ones a range
  // switch makes (overview-usage#14).
  const entrancePlayedRef = useRef(false);
  /**
   * Settled once the entrance completes (charts#12, mirroring
   * `TimeSeriesChart`'s `revealDone`): the temporary slices overlay unmounts
   * and the base track `Svg` draws the slices itself, so a mounted donut
   * retains one Svg surface, not two. Latched — once settled it never
   * re-opens.
   */
  const [entranceDone, setEntranceDone] = useState<boolean>(reduceMotion);
  // Blurred-tab mount or Reduce Motion: the entrance never plays, so settle
  // during render (the adjust-state pattern `TimeSeriesChart` uses) and let
  // the base Svg draw the slices — no unseen 560ms UI-thread animation, and
  // the overlay is never mounted.
  if ((reduceMotion || !focused) && !entranceDone) {
    setEntranceDone(true);
  }
  React.useEffect(() => {
    if (entranceDone) {
      progress.value = 1;
      entrancePlayedRef.current = true;
      return;
    }
    if (entrancePlayedRef.current) {
      // Theme/focus changed under a finished-or-cancelled entrance: snap to
      // settled without replaying the fade, and settle the state from the
      // animation callback so the overlay still unmounts (charts#12).
      progress.value = withTiming(1, { duration: 0 }, (finished) => {
        if (finished) scheduleOnRN(setEntranceDone, true);
      });
      return;
    }
    entrancePlayedRef.current = true;
    progress.value = 0;
    progress.value = withTiming(1, { duration: 560, easing: easeOut(theme) }, (finished) => {
      if (finished) scheduleOnRN(setEntranceDone, true);
    });
  }, [progress, theme, entranceDone]);

  const entranceStyle = useAnimatedStyle(() => {
    // Opacity only — deliberately not a scale-in. The track ring and the
    // centre overlay sit outside this animated layer, so scaling the slices
    // showed a smaller coloured ring floating inside a full-size static
    // track (a concentric double-ring at the wrong radii) while the centre
    // total was already legible at full size. Fading the slices in keeps
    // every radius in agreement for the whole 560ms entrance, needs no
    // geometry rewrite, and still works for the single-slice full-ring case.
    return { opacity: progress.value };
  });

  const centreText = centerValue ?? (total > 0 ? formatValue(total) : undefined);

  // Centre source size, grown by the capped system font scale
  // (a11y-platform#3) — see `MAX_CENTRE_FONT_SCALE`. The Text below sets
  // `allowFontScaling={false}` so RN does not multiply this already-scaled
  // size by the full system scale a second time.
  const centreScale = cappedCentreFontScale(PixelRatio.getFontScale());
  const rawFontScale = PixelRatio.getFontScale();
  const legendFontScale = Number.isFinite(rawFontScale)
    ? Math.min(2, Math.max(1, rawFontScale))
    : 1;
  const lastPressRef = useRef(0);
  const handleLegendPress = useCallback(
    (key: string) => {
      const now = Date.now();
      if (now - lastPressRef.current < 600) return;
      lastPressRef.current = now;
      onPressItem?.(key);
    },
    [onPressItem]
  );
  const centreFontSize = theme.type.title2.fontSize * centreScale;
  const centreLineHeight = theme.type.title2.lineHeight * centreScale;

  const a11y = useMemo(() => {
    if (slices.length === 0) return 'No spending to break down';
    const parts = slices
      .map((s) => {
        const share = s.hasShare === false ? '' : ` ${formatPercent(s.share)}`;
        return `${s.label}${share} ${formatExact(s.value)}`;
      })
      .join(', ');
    const exclusion = hasNegatives ? ' (negative values excluded)' : '';
    const totalText = `Total ${formatExact(total)}${exclusion}`;
    return `Spend by ${slices.length} ${slices.length === 1 ? 'category' : 'categories'}: ${parts}. ${totalText}`;
  }, [slices, total, hasNegatives]);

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

  // One slice description, two homes over the component's life (charts#12):
  // while the entrance plays it lives in the temporary AnimatedView overlay
  // below; once the entrance settles (`entranceDone`) the overlay unmounts
  // and these same elements render directly in the base track Svg, so a
  // mounted donut retains one Svg surface, not two. The slices are solid
  // fills/strokes (no gradient to relocate into the base Svg's `Defs`).
  const sliceElements = single ? (
    <Circle
      cx={cx}
      cy={cy}
      r={(outer + inner) / 2}
      stroke={slices[0]?.color ?? colors?.[0] ?? theme.colors.accent}
      strokeWidth={thickness}
      // Butt, not round: a round cap on a closed ring draws a
      // semicircular knob at the seam point (charts#9).
      strokeLinecap="butt"
      fill="none"
    />
  ) : (
    slices.map((slice) => (
      <Path
        key={slice.key}
        d={arcPath(cx, cy, outer, inner, slice.startAngle, slice.endAngle, SLICE_INSET_POINTS)}
        fill={slice.color ?? theme.colors.accent}
      />
    ))
  );

  return (
    <>
      <View
        style={{ width: size, height: size }}
        accessible
        accessibilityRole="image"
        accessibilityLabel={a11y}
      >
        {/* The base Svg holds the track always, and the slices once the
            entrance has settled. While the entrance plays the slices live
            in a sibling AnimatedView overlay with its own Svg: an RN View
            nested inside an <Svg> is a structure react-native-svg does not
            support, and on Fabric/Android the nested layer could be
            ignored or flattened differently, degrading the chart to a
            plain track ring (charts#1). The overlay only ever fades the
            slices in, so the hand-off at opacity 1 is invisible. */}
        <Svg width={size} height={size}>
          {/* Track, so a partially-spending month still reads as a ring. It
              reuses the chart baseline ink — the one chart rule pinned at the
              3:1 non-text floor — not the gridline, which stays deliberately
              quiet because each of its lines is labelled. The UI meter's
              track is a different surface's job, so it is not reused either. */}
          <Circle
            cx={cx}
            cy={cy}
            r={(outer + inner) / 2}
            stroke={theme.chart.baseline}
            strokeWidth={thickness}
            fill="none"
          />
          {entranceDone ? sliceElements : null}
        </Svg>
        {!entranceDone ? (
          <AnimatedView style={[StyleSheet.absoluteFill, entranceStyle]} pointerEvents="none">
            <Svg width={size} height={size}>
              {sliceElements}
            </Svg>
          </AnimatedView>
        ) : null}

        {centreText ? (
          <View style={styles.overlay} pointerEvents="none">
            <Text
              variant="title2"
              tone="primary"
              numberOfLines={2}
              allowFontScaling={false}
              style={{
                fontSize: centreFontSize,
                lineHeight: centreLineHeight,
                textAlign: 'center',
              }}
            >
              {centreText}
            </Text>
            {centerLabel ? (
              <Text
                variant="micro"
                tone="tertiary"
                numberOfLines={2}
                maxFontSizeMultiplier={1.3}
                style={{ textAlign: 'center' }}
              >
                {centerLabel}
              </Text>
            ) : null}
          </View>
        ) : null}
      </View>

      {legend ? (
        <View style={styles.legend}>
          {slices.map((slice) => {
            const isRest = isFoldedKey(slice.key);
            const shareText = slice.hasShare === false ? undefined : formatPercent(slice.share);
            const exact = formatExact(slice.value);
            const row = (
              <>
                <View
                  style={[
                    styles.legendDot,
                    { backgroundColor: slice.color ?? theme.colors.textTertiary },
                  ]}
                />
                <Text
                  variant="caption"
                  tone={isRest ? 'tertiary' : 'secondary'}
                  numberOfLines={legendFontScale > 1.3 ? 2 : 1}
                  style={styles.legendLabel}
                >
                  {slice.label}
                </Text>
                {shareText ? (
                  <Text variant="caption" tone="tertiary" tabular numberOfLines={1}>
                    {shareText}
                  </Text>
                ) : null}
                <Text
                  variant="captionStrong"
                  tone={isRest ? 'tertiary' : 'primary'}
                  tabular
                  numberOfLines={1}
                  style={[styles.legendValue, { minWidth: 72 * legendFontScale }]}
                >
                  {exact}
                </Text>
                {onPressItem ? (
                  <View style={styles.legendChevronSlot}>
                    {!isRest ? <Icon name="chevron" size={16} tone="tertiary" /> : null}
                  </View>
                ) : null}
              </>
            );
            if (isRest || !onPressItem) {
              if (onPressItem) {
                return (
                  <View
                    key={slice.key}
                    accessible
                    accessibilityLabel={`${slice.label}${shareText ? `, ${shareText}` : ''}, ${exact}`}
                    style={[styles.legendRow, styles.legendRowPressable]}
                  >
                    {row}
                  </View>
                );
              }
              return (
                <View key={slice.key} style={styles.legendRow}>
                  {row}
                </View>
              );
            }
            return (
              <Pressable
                key={slice.key}
                onPress={() => handleLegendPress(slice.key)}
                accessibilityRole="button"
                accessibilityHint={accessibilityHint ?? 'Opens details'}
                accessibilityLabel={`${slice.label}${shareText ? `, ${shareText}` : ''}, ${exact}`}
                style={({ pressed, focused }: { pressed: boolean; focused?: boolean }) => [
                  styles.legendRow,
                  styles.legendRowPressable,
                  pressed ? styles.legendPressed : null,
                  focused
                    ? {
                        outlineColor: theme.colors.accent,
                        outlineWidth: 2,
                        outlineStyle: 'solid' as const,
                      }
                    : null,
                ]}
              >
                {row}
              </Pressable>
            );
          })}
        </View>
      ) : null}
    </>
  );
});

interface Slice extends RankedItem {
  startAngle: number;
  endAngle: number;
  /** Palette colour assigned by key; the folded row carries the neutral. */
  color?: string;
}

/** The key the folded tail is identified by, in the accessibility summary too. */
const OTHER_KEY = '__rest__';

/**
 * Both folded-tail sentinels: this component's own `__rest__`, and the
 * producers' `__other__` (`buildRanked` with `collapseRest`, and
 * `summarizeActivity`'s ranked rows). A caller feeding the natural donut
 * input — the same `buildRanked(..., {collapseRest: true})` items passed to
 * `RankedBars` as model bars — must not see the producer's folded row take a
 * categorical colour or route its meaningless key to a press handler, which
 * is exactly what `RankedBars` already guards against for `__other__`.
 */
function isFoldedKey(key: string): boolean {
  return key === OTHER_KEY || key === '__other__';
}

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
 *
 * Negative values are filtered here (a refund bucket has no arc), and every
 * share/total the component derives comes from this filtered set, so the
 * centre figure and the ring can never describe different totals
 * (charts#11).
 */
function prepareSlices(
  items: readonly RankedItem[],
  maxSlices: number,
  otherColor: string,
  palette: readonly string[]
): Slice[] {
  const withValue = items.filter((i) => Number.isFinite(i.value) && i.value > 0);
  if (withValue.length === 0) return [];

  const head = withValue.slice(0, maxSlices);
  const tail = withValue.slice(maxSlices);
  const total = withValue.reduce((s, i) => s + i.value, 0);

  const rawFinal: RankedItem[] =
    tail.length > 0
      ? [
          ...head,
          {
            key: OTHER_KEY,
            label: 'Other',
            value: tail.reduce((s, i) => s + i.value, 0),
            share: 0,
            hasShare: false,
            requestCount: 0,
            tokens: 0,
          },
        ]
      : head;

  // Normalise every folded-tail sentinel (ours and the producers'
  // `__other__`) into the one neutral "Other" slice — merging if a head
  // somehow carries both — and recompute *every* slice's share against the
  // filtered-positive total the angles use. The producer's `share`/`hasShare`
  // were computed against the grand total *including* negatives, so keeping
  // them labelled a different ring from the one drawn: legend percentages
  // used a different denominator from their angles, the folded slice alone
  // used the filtered base, and the mixed bases could sum well past 100%.
  // A producer grand total <= 0 (negatives dominating) likewise suppressed
  // shares even though the filtered ring is positive and fully shareable.
  const merged: RankedItem[] = [];
  let folded: RankedItem | null = null;
  for (const item of rawFinal) {
    if (isFoldedKey(item.key)) {
      if (!folded) {
        folded = { ...item, key: OTHER_KEY, label: 'Other' };
        merged.push(folded);
      } else {
        folded.value += item.value;
        folded.requestCount += item.requestCount;
        folded.tokens += item.tokens;
      }
    } else {
      merged.push(item);
    }
  }
  const finalItems: RankedItem[] = merged.map((item) => ({
    ...item,
    share: total > 0 ? item.value / total : 0,
    hasShare: total > 0,
  }));

  // Stable entity colours: sort the displayed (non-folded) keys alphabetically
  // and deal palette slots in that order. Re-sorting the ranking by value —
  // a range switch — moves angles but not hues, and every displayed key gets
  // a distinct slot while the set fits the palette (charts#6).
  const sortedKeys = finalItems
    .filter((item) => !isFoldedKey(item.key))
    .map((item) => item.key)
    .sort();
  const slotByKey = new Map<string, number>();
  sortedKeys.forEach((key, index) => slotByKey.set(key, index));

  let angle = 0;
  return finalItems.map((item) => {
    const sweep = total > 0 ? (item.value / total) * Math.PI * 2 : 0;
    const slice: Slice = { ...item, startAngle: angle, endAngle: angle + sweep };
    if (isFoldedKey(item.key)) {
      slice.color = otherColor;
    } else {
      const slot = slotByKey.get(item.key);
      if (slot !== undefined && palette.length > 0) {
        slice.color = palette[slot % palette.length];
      }
    }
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
  legend: { gap: 6, marginTop: 12, alignSelf: 'stretch' },
  legendChevronSlot: { width: 20, alignItems: 'flex-end', flexShrink: 0 },
  legendRow: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 24 },
  legendRowPressable: { minHeight: 44 },
  legendPressed: { opacity: 0.6 },
  legendDot: { width: 10, height: 10, borderRadius: 5, flexShrink: 0 },
  legendLabel: { flex: 1 },
  legendValue: { minWidth: 72, textAlign: 'right' },
});
