/**
 * Donut / ring chart for cost share: the hole carries the total, and slices
 * compare by arc length. Past `maxSlices` the remainder folds into a neutral
 * "Other" — spend is never silently dropped.
 */

import React, { memo, useCallback, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import Svg, { Circle, Path } from 'react-native-svg';

import type { RankedItem } from '../../lib/analytics/series';
import { isSafeIdentifier } from '../../lib/api/openrouter';
import { formatExact, formatPercent } from '../../lib/format/numbers';
import { easeOut } from '../../theme/motion';
import { haptics, useReduceMotion, useTheme } from '../../theme/ThemeProvider';
import { useTabFocused } from '../../hooks/useTabWarm';
import { Text } from '../ui/Text';
import { RowChevron } from '../ui/Icon';
import { arcPath } from './geometry';
import { useChartFontScale } from './useChartFontScale';

// react-native-svg elements reject an animated `style`, so the entrance
// animates a plain View wrapper. It is temporary — only while the entrance
// plays; a settled donut keeps one Svg surface.
const AnimatedView = Animated.createAnimatedComponent(View);

// Separator inset per slice boundary (converted to an angle in `arcPath`):
// shared exact boundaries leak the track through the anti-aliased seam.
const SLICE_INSET_POINTS = 1;

/**
 * Cap on how far system font scaling grows the centre. RN multiplies the
 * source size by the system scale and `adjustsFontSizeToFit` shrinks it back
 * to the hole, so an uncapped source renders ~1x at Dynamic Type 2.0 while a
 * long total could shrink without bound. Capping the source at 1.3x lets a
 * typical total genuinely grow; shrink-to-fit (floor
 * `CENTRE_MIN_FONT_SCALE`, on one line) guards long values, and the exact
 * total is always in the accessibility label.
 */
export const MAX_CENTRE_FONT_SCALE = 1.3;

/** Shrink-to-fit floor for the centre value (see `MAX_CENTRE_FONT_SCALE`). */
export const CENTRE_MIN_FONT_SCALE = 0.45;

/** `systemScale` capped at `MAX_CENTRE_FONT_SCALE`; unusable input reads as 1. */
export function cappedCentreFontScale(systemScale: number): number {
  if (!Number.isFinite(systemScale) || systemScale <= 0) return 1;
  return Math.min(systemScale, MAX_CENTRE_FONT_SCALE);
}

/** The diameter the ring thickness and centre type scale from (phone size). */
const BASE_DONUT_SIZE = 168;
/** Ring weight as a share of diameter: 13% of 168pt is the long-standing 22pt phone ring. */
const RING_THICKNESS_RATIO = 0.13;
const MIN_RING_THICKNESS = 18;
const MAX_RING_THICKNESS = 34;
/** Legacy phone thickness, used only when `size` itself is unusable. */
const FALLBACK_RING_THICKNESS = 22;

/**
 * Ring thickness: a caller-supplied `thickness` wins verbatim; otherwise
 * `clamp(size * 0.13, 18, 34)` rounded, so the ring scales with the diameter
 * (and 168pt keeps its exact 22pt ring).
 */
export function effectiveDonutThickness(size: number, thickness?: number): number {
  if (thickness != null && Number.isFinite(thickness)) return thickness;
  if (!Number.isFinite(size) || size <= 0) return FALLBACK_RING_THICKNESS;
  const derived = Math.round(size * RING_THICKNESS_RATIO);
  return Math.min(MAX_RING_THICKNESS, Math.max(MIN_RING_THICKNESS, derived));
}

// Centre growth with diameter: `clamp(size / 168, 1, 1.3)`; unusable input
// reads as 1 and smaller donuts never shrink below the token size.
export function donutCentreSizeScale(size: number): number {
  if (!Number.isFinite(size) || size <= 0) return 1;
  return Math.min(MAX_CENTRE_FONT_SCALE, Math.max(1, size / BASE_DONUT_SIZE));
}

// Centre overlay padding: `size/2 - innerRadius` = thickness + 2pt (the
// ring's outer inset), so the shrink-to-fit line can use the full hole.
export function donutCentrePaddingHorizontal(size: number, thickness?: number): number {
  return effectiveDonutThickness(size, thickness) + 2;
}

/**
 * One legend slice as handed to `isItemPressable`: the (already filtered and
 * folded) ranked item the row stands for. The internal slice shape extends
 * this with its ring angles/colour, so a predicate written against
 * `DonutItem` is always called with at least the key/label/value it needs.
 */
export type DonutItem = RankedItem;

/**
 * Whether a key may route to a model detail page. Stricter than a slash
 * check: folded sentinels and `unknown` are not model ids, and
 * `isSafeIdentifier` rejects ids (`%`, `?`, lone surrogates, …) whose
 * percent-encoding throws `URIError` in the router on tap. Exported so
 * callers pass this stable predicate as `isItemPressable` instead of
 * re-deriving a heuristic that drifts from the handler's guard.
 * Usage passes isPressableModelItem itself as isItemPressable, so the row state can never drift from its openModelByKey guard.
 */
export function isPressableModelKey(key: string): boolean {
  return (
    key !== '__other__' &&
    key !== '__rest__' &&
    key !== 'unknown' &&
    key.includes('/') &&
    isSafeIdentifier(key)
  );
}

/** The slice-shaped form of {@link isPressableModelKey}, for `isItemPressable`. */
export function isPressableModelItem(item: DonutItem): boolean {
  return isPressableModelKey(item.key);
}

export interface DonutChartProps {
  items: readonly RankedItem[];
  size?: number;
  /** Ring weight in points. Omitted: scales with `size` (see `effectiveDonutThickness`). */
  thickness?: number;
  colors?: readonly string[];
  /** Centre headline, usually the total. */
  centerValue?: string;
  centerLabel?: string;
  formatValue: (value: number) => string;
  maxSlices?: number;
  /** Legend under the ring: one row per slice (dot, label, share, exact
   * money); the folded row is tertiary and inert. */
  legend?: boolean;
  /** Row press handler, called with the slice's key. Without it no row is
   * pressable: every legend row is one grouped accessible stop. */
  onPressItem?: (key: string) => void;
  /**
   * Whether a legend row is pressable; replaces the default strict rule
   * ({@link isPressableModelItem}) when provided. Neutral rows stay inert
   * regardless. Keep the identity stable (`useCallback`): it keys the
   * legend rows' memo.
   */
  isItemPressable?: (item: DonutItem) => boolean;
  accessibilityHint?: string;
}

interface DonutChartInnerProps extends DonutChartProps {
  /** Tab focus at mount — stable for the inner's whole life (see wrapper). */
  focusedAtMount: boolean;
}

const DonutChartInner = memo(function DonutChartInner({
  items,
  size = 168,
  // No fixed default: an unspecified ring scales with `size`.
  thickness,
  colors,
  centerValue,
  centerLabel,
  formatValue,
  maxSlices = 6,
  legend = false,
  onPressItem,
  isItemPressable,
  accessibilityHint,
  focusedAtMount,
}: DonutChartInnerProps) {
  const theme = useTheme();
  const reduceMotion = useReduceMotion();
  // Font scale via the shared store, not a one-shot read: this memoised
  // component would bail out on a mid-session Dynamic Type change (no prop
  // changes); a hook subscription re-renders it directly.
  const windowFontScale = useChartFontScale();

  // Colour follows the entity, not the rank: slots are dealt over the
  // displayed keys sorted alphabetically (see `prepareSlices`).
  const palette = colors ?? theme.series;
  const slices = useMemo(
    () => prepareSlices(items, maxSlices, theme.colors.textTertiary, palette),
    [items, maxSlices, theme.colors.textTertiary, palette]
  );
  const ringThickness = effectiveDonutThickness(size, thickness);
  const cx = size / 2;
  const cy = size / 2;
  const outer = size / 2 - 2;
  const inner = outer - ringThickness;

  // Centre total: the sum of the filtered positives the ring is drawn from
  // (also backs the spoken label when `centerValue` is supplied). Summed
  // scaled-then-clamped so two 1e308 slices never hand Infinity to a formatter.
  const total = scaledClampedSum(slices.map((slice) => slice.value));
  // Excluded negatives' sum, for the all-negative empty state: the credits
  // are real and must not read as "No spend" beside ranked -$X rows.
  const { hasNegatives, negativeTotal } = useMemo(() => {
    const negatives = items.filter((item) => Number.isFinite(item.value) && item.value < 0);
    return {
      hasNegatives: negatives.length > 0,
      negativeTotal:
        negatives.length === 0
          ? 0
          : -scaledClampedSum(negatives.map((item) => Math.abs(item.value))),
    };
  }, [items]);

  const progress = useSharedValue(reduceMotion ? 1 : 0);
  // Entrance on first mount only — keying it on `total` replayed it on every
  // data change.
  const entrancePlayedRef = useRef(false);
  /** Latched once the entrance settles: the overlay unmounts and the base
   * track `Svg` draws the slices, so a mounted donut has one Svg surface. */
  const [entranceDone, setEntranceDone] = useState<boolean>(reduceMotion);
  // Blurred mount / Reduce Motion: the entrance never plays, so settle during
  // render — no unseen animation, and the overlay is never mounted.
  if ((reduceMotion || !focusedAtMount) && !entranceDone) {
    setEntranceDone(true);
  }
  React.useEffect(() => {
    if (entranceDone) {
      progress.value = 1;
      entrancePlayedRef.current = true;
      return;
    }
    if (entrancePlayedRef.current) {
      // Entrance already finished/cancelled: snap to settled (the callback
      // still unmounts the overlay) without replaying the fade.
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
    // Opacity only, not scale: the track and centre sit outside this layer,
    // so scaling showed a smaller ring inside a full-size static track.
    return { opacity: progress.value };
  });

  const centreText = centerValue ?? (total > 0 ? formatValue(total) : undefined);

  // Centre source size: capped system scale × ring-size growth (1 at/below
  // 168pt). The `Text` sets `allowFontScaling={false}` so RN does not scale
  // this already-scaled size a second time.
  const centreScale = cappedCentreFontScale(windowFontScale) * donutCentreSizeScale(size);
  const lastPressRef = useRef(0);
  const handleLegendPress = useCallback(
    (item: DonutItem) => {
      const key = item.key;
      // Refuse exactly the rows rendered inert: neutral keys always, else
      // the caller predicate or the strict default. Checked *before* the
      // latch, so a no-op press never arms it against a real press.
      if (isNeutralKey(key)) return;
      const allowed = isItemPressable ? isItemPressable(item) : isPressableModelKey(key);
      if (!allowed) return;
      const now = Date.now();
      if (now - lastPressRef.current < 600) return;
      lastPressRef.current = now;
      // Selection haptic on the accepted press only (after the 600ms latch).
      void haptics.selection();
      onPressItem?.(key);
    },
    [onPressItem, isItemPressable]
  );
  const centreFontSize = theme.type.title2.fontSize * centreScale;
  const centreLineHeight = theme.type.title2.lineHeight * centreScale;

  // One formatted share/exact pair per slice, shared by the spoken summary
  // and the legend rows so the two surfaces cannot disagree.
  const formattedSlices = useMemo(
    () =>
      slices.map((slice) => ({
        shareText: slice.hasShare === false ? undefined : formatPercent(slice.share),
        exact: formatExact(slice.value),
      })),
    [slices]
  );

  const a11y = useMemo(() => {
    if (slices.length === 0) {
      // Spoken form of the empty branch: all-negative names the credits via
      // the caller's `formatValue`; otherwise plain "No spend".
      return hasNegatives
        ? `No positive spend to split. Negative total ${formatValue(negativeTotal)} (negative values excluded)`
        : 'No spend';
    }
    const parts = slices
      .map((s, index) => {
        const formatted = formattedSlices[index];
        const share = formatted?.shareText ? ` ${formatted.shareText}` : '';
        return `${s.label}${share} ${formatted?.exact ?? formatExact(s.value)}`;
      })
      .join(', ');
    const exclusion = hasNegatives ? ' (negative values excluded)' : '';
    // Spoken total noun follows the visible centre label ("partial total"
    // when truncated) rather than contradicting it.
    const totalNoun =
      centerLabel != null && /partial/i.test(centerLabel) ? 'Partial total' : 'Total';
    const totalText = `${totalNoun} ${formatExact(total)}${exclusion}`;
    // The folded "Other" is an aggregate, not a category: count only real
    // slices and name the fold (with its label's entity count) separately.
    const folded = slices.find((s) => isFoldedKey(s.key));
    const categoryCount = slices.length - (folded ? 1 : 0);
    const foldedCount = folded ? foldedCountFromLabel(folded.label) : null;
    const foldedText = folded ? `Other${foldedCount != null ? ` (${foldedCount} more)` : ''}` : '';
    const headline = !folded
      ? `Spend by ${categoryCount} ${categoryCount === 1 ? 'category' : 'categories'}`
      : categoryCount > 0
        ? `Spend by ${categoryCount} ${categoryCount === 1 ? 'category' : 'categories'} plus ${foldedText}`
        : `Spend by ${foldedText}`;
    return `${headline}: ${parts}. ${totalText}`;
  }, [slices, formattedSlices, total, hasNegatives, centerLabel, formatValue, negativeTotal]);

  // A single non-zero slice is a full ring: drawing a 2π arc degenerates.
  const single = slices.length === 1;

  // Slice elements live in the entrance overlay while it plays, then in the
  // base track `Svg` once settled. Memoised on geometry/colour inputs so an
  // unrelated re-render never redoes the per-slice arc trig.
  const sliceElements = useMemo(
    () =>
      single ? (
        <Circle
          cx={cx}
          cy={cy}
          r={(outer + inner) / 2}
          stroke={slices[0]?.color ?? colors?.[0] ?? theme.colors.accent}
          strokeWidth={ringThickness}
          // Butt cap: a round cap draws a knob at the seam point.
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
      ),
    [single, slices, cx, cy, outer, inner, ringThickness, colors, theme.colors.accent]
  );

  // Dot/chevron slots are one first caption line tall (at the legend's
  // capped 1.3x scale), so a two-line label does not drag them mid-row.
  const legendFirstLineHeight = Math.round(
    theme.type.caption.lineHeight * Math.min(1.3, windowFontScale)
  );

  // Computed unconditionally so hook order stays stable; mounted only when
  // the legend is asked for.
  const legendRows = useMemo(
    () =>
      slices.map((slice, index) => {
        const isRest = isNeutralKey(slice.key);
        // Only routable keys become buttons: neutral rows stay inert even
        // if a caller predicate would admit them, and without
        // `onPressItem` no row is a button at all.
        const isPressable =
          onPressItem != null &&
          !isRest &&
          (isItemPressable ? isItemPressable(slice) : isPressableModelKey(slice.key));
        const formatted = formattedSlices[index];
        const shareText = formatted?.shareText;
        const exact = formatted?.exact ?? formatExact(slice.value);
        const row = (
          <>
            <View style={[styles.legendDotSlot, { height: legendFirstLineHeight }]}>
              <View
                style={[
                  styles.legendDot,
                  { backgroundColor: slice.color ?? theme.colors.textTertiary },
                ]}
              />
            </View>
            <Text
              variant="caption"
              tone={isRest ? 'tertiary' : 'secondary'}
              numberOfLines={2}
              ellipsizeMode="middle"
              maxFontSizeMultiplier={1.3}
              style={styles.legendLabel}
            >
              {slice.label}
            </Text>
            {shareText ? (
              <Text
                variant="caption"
                tone="tertiary"
                tabular
                numberOfLines={1}
                maxFontSizeMultiplier={1.3}
              >
                {shareText}
              </Text>
            ) : null}
            {/* Exact money wraps rather than ellipsising. */}
            <Text
              variant="captionStrong"
              tone={isRest ? 'tertiary' : 'primary'}
              tabular
              numberOfLines={2}
              maxFontSizeMultiplier={1.3}
              style={styles.legendValue}
            >
              {exact}
            </Text>
            {onPressItem ? (
              <View style={[styles.legendChevronSlot, { height: legendFirstLineHeight }]}>
                {isPressable ? <RowChevron size={16} tone="tertiary" /> : null}
              </View>
            ) : null}
          </>
        );
        if (!isPressable) {
          // One grouped stop with the composed label; this row activates
          // nothing, so it is never a hinted pseudo-button.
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
          <Pressable
            key={slice.key}
            onPress={() => handleLegendPress(slice)}
            accessibilityRole="button"
            accessibilityHint={accessibilityHint ?? 'Opens details'}
            accessibilityLabel={`${slice.label}${shareText ? `, ${shareText}` : ''}, ${exact}`}
            style={({
              pressed,
              hovered,
              focused,
            }: {
              pressed: boolean;
              hovered?: boolean;
              focused?: boolean;
            }) => [
              styles.legendRow,
              styles.legendRowPressable,
              pressed || hovered
                ? {
                    backgroundColor: theme.colors.surfacePressed,
                    borderRadius: theme.radius.sm,
                  }
                : null,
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
      }),
    [
      slices,
      formattedSlices,
      theme,
      onPressItem,
      isItemPressable,
      accessibilityHint,
      handleLegendPress,
      legendFirstLineHeight,
    ]
  );

  // No positives: draw nothing. All-negative names the credits (via the
  // caller's `formatValue`) instead of a bare "No spend".
  if (slices.length === 0 || total <= 0) {
    return (
      <View
        style={[styles.center, { width: size, height: size }]}
        accessible
        accessibilityRole="image"
        accessibilityLabel={a11y}
      >
        <Text variant="caption" tone="tertiary" center>
          {hasNegatives ? 'No positive spend to split' : 'No spend'}
        </Text>
        {hasNegatives ? (
          <Text variant="captionStrong" tone="primary" center tabular>
            {formatValue(negativeTotal)}
          </Text>
        ) : null}
      </View>
    );
  }

  return (
    <>
      <View
        style={{ width: size, height: size }}
        accessible
        accessibilityRole="image"
        accessibilityLabel={a11y}
      >
        {/* Base Svg: track always, slices once settled. While the entrance
            plays, slices live in a sibling overlay — an RN View nested in
            an <Svg> is unsupported and can degrade to a plain track ring.
            The overlay only fades in, so the hand-off at opacity 1 is
            invisible. */}
        <Svg width={size} height={size}>
          {/* Track, so a partial month still reads as a ring. Uses the
              chart baseline ink (pinned at the 3:1 non-text floor). */}
          <Circle
            cx={cx}
            cy={cy}
            r={(outer + inner) / 2}
            stroke={theme.chart.baseline}
            strokeWidth={ringThickness}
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
          <View
            style={[
              styles.overlay,
              { paddingHorizontal: donutCentrePaddingHorizontal(size, thickness) },
            ]}
            pointerEvents="none"
          >
            <Text
              variant="title2"
              tone="primary"
              numberOfLines={1}
              adjustsFontSizeToFit
              minimumFontScale={CENTRE_MIN_FONT_SCALE}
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

      {legend ? <View style={styles.legend}>{legendRows}</View> : null}
    </>
  );
});

/**
 * Thin wrapper owning the tab-focus subscription, so a focus flip re-renders
 * only this shell; mount-time focus is captured once and handed to the
 * memoised inner as a stable boolean.
 */
export const DonutChart = memo(function DonutChart(props: DonutChartProps) {
  const focused = useTabFocused();
  const [focusedAtMount] = useState(() => focused);
  return <DonutChartInner {...props} focusedAtMount={focusedAtMount} />;
});

/** Sum of non-negative values, scaled by the maximum before summing and
 * clamped to `Number.MAX_VALUE` on the way back, so finite inputs can never
 * overflow to Infinity (shares and formatters stay finite). */
function scaledClampedSum(values: readonly number[]): number {
  const max = values.reduce((m, v) => Math.max(m, v), 0);
  if (!(max > 0)) return 0;
  return Math.min(values.reduce((sum, v) => sum + v / max, 0) * max, Number.MAX_VALUE);
}

interface Slice extends RankedItem {
  startAngle: number;
  endAngle: number;
  /** Palette colour assigned by key; the folded row carries the neutral. */
  color?: string;
}

/** The key the folded tail is identified by, in the accessibility summary too. */
const OTHER_KEY = '__rest__';

// Both folded-tail sentinels: this chart's `__rest__` and the producers'
// `__other__`. Neither may take a categorical colour or route on press.
function isFoldedKey(key: string): boolean {
  return key === OTHER_KEY || key === '__other__';
}

// Neutral for colour/tone: folded sentinels plus `'unknown'`. Narrower
// than folding — `'unknown'` keeps its slice, label and category count,
// and consumes no palette slot.
function isNeutralKey(key: string): boolean {
  return isFoldedKey(key) || key === 'unknown';
}

/**
 * Collapses a long tail into one neutral "Other · N more" slice carrying the
 * tail's value, so no spend is dropped. Negatives are filtered here, and
 * every derived share/total comes from this filtered set, so the centre and
 * the ring always describe the same total.
 */
/** The `N` in a producer fold label (`"4 more"`, `"Other · 4 more"`), or null. */
function foldedCountFromLabel(label: string): number | null {
  const match = /(\d+)\s+more\b/.exec(label);
  if (!match?.[1]) return null;
  const count = Number.parseInt(match[1], 10);
  return Number.isFinite(count) && count > 0 ? count : null;
}

/** The one fold label: category name plus how many entities it aggregates. */
function foldedLabel(count: number | null): string {
  return count != null && count > 0 ? `Other · ${count} more` : 'Other';
}

/**
 * How many entities a tail row stands for: one for a real row, the parsed
 * count for a producer's already-folded row (falling back to 1 — the row
 * itself — when its label carries no count).
 */
function entityCountOf(item: RankedItem): number {
  return isFoldedKey(item.key) ? (foldedCountFromLabel(item.label) ?? 1) : 1;
}

/**
 * Slice cap: sanitise `maxSlices` (`NaN`/`+Infinity` = no cap, negatives = 0,
 * fractions truncate), then bound by palette length — slots never wrap, so
 * overflow folds into Other instead of reusing a hue. An empty palette
 * imposes no bound.
 */
export function effectiveDonutMaxSlices(maxSlices: number, paletteLength: number): number {
  const cap =
    Number.isNaN(maxSlices) || maxSlices === Number.POSITIVE_INFINITY
      ? Number.POSITIVE_INFINITY
      : Math.max(0, Math.trunc(maxSlices));
  return paletteLength > 0 ? Math.min(cap, paletteLength) : cap;
}

export function prepareSlices(
  items: readonly RankedItem[],
  maxSlices: number,
  otherColor: string,
  palette: readonly string[]
): Slice[] {
  const withValue = items.filter((i) => Number.isFinite(i.value) && i.value > 0);
  if (withValue.length === 0) return [];

  // Scale by the maximum before summing: raw sums overflow (two 1e308
  // slices), zeroing every share. Scaled units cannot overflow the fold or
  // merger below; display values are restored (clamped) on return.
  const maxValue = withValue.reduce((m, i) => Math.max(m, i.value), 0);
  const scaledTotal = withValue.reduce((s, i) => s + i.value / maxValue, 0);
  const scaledItems = withValue.map((i) => ({ ...i, value: i.value / maxValue }));

  const cap = effectiveDonutMaxSlices(maxSlices, palette.length);
  const head = scaledItems.slice(0, cap);
  const tail = scaledItems.slice(cap);

  const rawFinal: RankedItem[] =
    tail.length > 0
      ? [
          ...head,
          {
            key: OTHER_KEY,
            label: foldedLabel(tail.reduce((s, i) => s + entityCountOf(i), 0)),
            value: tail.reduce((s, i) => s + i.value, 0),
            share: 0,
            hasShare: false,
            requestCount: 0,
            tokens: 0,
          },
        ]
      : head;

  // Merge folded sentinels into the one neutral "Other", and recompute
  // every share against the filtered-positive total: producer shares were
  // computed against a grand total including negatives, so keeping them
  // would mix denominators (summing past 100%) or suppress shares entirely.
  const merged: RankedItem[] = [];
  let folded: RankedItem | null = null;
  // Fold entity count from constituent labels; an unparseable constituent
  // makes the total unknowable — fall back to plain "Other".
  let foldedCount: number | null = null;
  // Any constituent with `hasTokens: false` makes the fold's token figure
  // unavailable (`0` + `hasTokens: false`), never a partial sum.
  let foldedHasTokens = true;
  for (const item of rawFinal) {
    if (isFoldedKey(item.key)) {
      const count = foldedCountFromLabel(item.label);
      if (!folded) {
        foldedCount = count;
        foldedHasTokens = item.hasTokens ?? true;
        folded = { ...item, key: OTHER_KEY, label: foldedLabel(count) };
        if (!foldedHasTokens) {
          folded.tokens = 0;
          folded.hasTokens = false;
        }
        merged.push(folded);
      } else {
        folded.value += item.value;
        folded.requestCount += item.requestCount;
        foldedHasTokens = foldedHasTokens && (item.hasTokens ?? true);
        if (foldedHasTokens) {
          folded.tokens += item.tokens;
        } else {
          folded.tokens = 0;
          folded.hasTokens = false;
        }
        foldedCount = foldedCount != null && count != null ? foldedCount + count : null;
        folded.label = foldedLabel(foldedCount);
      }
    } else {
      merged.push(item);
    }
  }
  // Values are still scaled; share against the scaled total.
  const finalItems: RankedItem[] = merged.map((item) => ({
    ...item,
    share: scaledTotal > 0 ? item.value / scaledTotal : 0,
    hasShare: scaledTotal > 0,
  }));

  // Stable entity colours: deal palette slots over displayed keys sorted
  // alphabetically, so re-ranking moves angles but not hues.
  const sortedKeys = finalItems
    .filter((item) => !isNeutralKey(item.key))
    .map((item) => item.key)
    .sort();
  const slotByKey = new Map<string, number>();
  sortedKeys.forEach((key, index) => slotByKey.set(key, index));

  let angle = 0;
  return finalItems.map((item) => {
    const sweep = scaledTotal > 0 ? (item.value / scaledTotal) * Math.PI * 2 : 0;
    // Restore the display value, clamped to a finite number.
    const slice: Slice = {
      ...item,
      value: Math.min(item.value * maxValue, Number.MAX_VALUE),
      startAngle: angle,
      endAngle: angle + sweep,
    };
    if (isNeutralKey(item.key)) {
      slice.color = otherColor;
    } else {
      const slot = slotByKey.get(item.key);
      // No modulo: the cap already bounded the head to the palette length;
      // wrapping would give two entities one hue.
      if (slot !== undefined && slot < palette.length) {
        slice.color = palette[slot];
      }
    }
    angle += sweep;
    return slice;
  });
}

const styles = StyleSheet.create({
  center: { alignItems: 'center', justifyContent: 'center' },
  // Inset derived from ring geometry per size, applied inline.
  overlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  // Capped at 480pt and centred so the legend keeps a readable measure.
  legend: { gap: 6, marginTop: 12, alignSelf: 'center', width: '100%', maxWidth: 480 },
  // Column edges shared with the ranked bars: label 28pt in (20pt dot slot
  // + 8pt gap), value 20pt from the trailing edge (the -8 margin cancels
  // the gap, leaving the 20pt chevron slot). Slots are one first-line tall.
  legendChevronSlot: {
    width: 20,
    marginStart: -8,
    alignItems: 'flex-end',
    justifyContent: 'center',
    flexShrink: 0,
  },
  legendRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 8, minHeight: 24 },
  legendRowPressable: { minHeight: 44 },
  legendDotSlot: { width: 20, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  legendDot: { width: 10, height: 10, borderRadius: 5, flexShrink: 0 },
  legendLabel: { flex: 1 },
  legendValue: { flexShrink: 0, textAlign: 'right' },
});
