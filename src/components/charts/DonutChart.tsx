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
 *
 * That guard is real on the centre `Text` below — `numberOfLines={1}` with
 * `adjustsFontSizeToFit` and `minimumFontScale={CENTRE_MIN_FONT_SCALE}` — so
 * an ordinary 7-glyph total at Dynamic Type 1.3x shrinks *on one line*
 * inside the hole instead of wrapping mid-figure (`$512.3` / `4`) with its
 * first line painted across the ring's coloured slices (the chord near the
 * hole's edge is far narrower than the diameter). Native measurement does
 * the fitting — no per-glyph width estimate to drift — and the 0.45 floor
 * keeps an exceptionally long value legible-but-contained rather than
 * shrinking it towards zero; the exact total is always in the spoken label.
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
 * The ring thickness to draw. A caller-supplied `thickness` always wins
 * verbatim; otherwise the ring scales with the diameter —
 * `clamp(size * 0.13, 18, 34)`, rounded to a whole point so the 168pt phone
 * size keeps its exact 22pt ring — instead of staying a fixed 22pt while the
 * caller grows the donut to 248pt on tablet/web (where a fixed ring thins
 * from 13% to 9% of the diameter and floats around a ~200pt hole).
 */
export function effectiveDonutThickness(size: number, thickness?: number): number {
  if (thickness != null && Number.isFinite(thickness)) return thickness;
  if (!Number.isFinite(size) || size <= 0) return FALLBACK_RING_THICKNESS;
  const derived = Math.round(size * RING_THICKNESS_RATIO);
  return Math.min(MAX_RING_THICKNESS, Math.max(MIN_RING_THICKNESS, derived));
}

/**
 * How far the centre type grows with the diameter: `clamp(size / 168, 1, 1.3)`,
 * so a 248pt donut's centre grows by the same capped 1.3x the font-scale cap
 * allows instead of staying phone-sized inside a much larger hole. Smaller
 * donuts never shrink the centre below its token size, and unusable input
 * reads as 1.
 */
export function donutCentreSizeScale(size: number): number {
  if (!Number.isFinite(size) || size <= 0) return 1;
  return Math.min(MAX_CENTRE_FONT_SCALE, Math.max(1, size / BASE_DONUT_SIZE));
}

/**
 * Horizontal padding for the centre overlay, derived from the ring geometry
 * instead of a fixed inset: `size / 2 - innerRadius`. The ring's outer edge
 * sits 2pt inside the box (`outer = size / 2 - 2`), so this is exactly
 * `ringThickness + 2` — 24pt at the 168pt phone size (22pt ring), reaching
 * the hole's edge all round, so the single shrink-to-fit line can use the
 * full hole diameter at its widest chord. The previous fixed 28pt left a
 * smaller box than the hole it centred in; a fixed inset also stops tracking
 * the hole when a caller grows the ring to 248pt on tablet/web.
 */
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
 * Whether a key may route to a model detail page — the one strict rule the
 * donut's default pressability and the Usage/Activity screens share.
 *
 * Deliberately stricter than "contains a slash" and stricter than
 * `isSafeIdentifier` alone: the folded sentinels (`__other__`, this chart's
 * `__rest__`) and the producers' `unknown` fallback are not model ids
 * (`isSafeIdentifier('unknown')` is true, and `unknown` has no slash), and
 * `isSafeIdentifier` rejects the whitespace, `%`, `?`, `#`, empty/dot
 * segments and ill-formed UTF-16 (lone surrogates) whose percent-encoding
 * throws `URIError: URI malformed` synchronously in the router on tap — a
 * crash on every press, behind a chevron that promised a detail page.
 * Exported so production callers pass this stable predicate as
 * `isItemPressable` (via `useCallback`) instead of re-deriving a slash-only
 * heuristic that drifts from the handler's own guard. Usage threads its own
 * `isModelPressable` — the same sentinel + slash + `isSafeIdentifier` checks,
 * built inline and stabilised with `useCallback` — through `DonutChartBox` as
 * `isItemPressable` rather than passing `isSafeIdentifier` directly, so the
 * row state can never drift from its `openModelByKey` guard. Overview's bars use
 * a looser predicate (it admits `unknown`/slash-less safe ids) — that is
 * Overview's own routing decision, not this chart's.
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
  /**
   * Render a legend under the ring: one row per slice in slice order — colour
   * dot, one-line label, share (only when the item has one), exact money.
   * Without it the slices are identifiable only by fragile position-matching
   * against the bars below (overview-usage#3). The folded row (`__rest__`, or
   * a producer's `__other__`) is tertiary and inert.
   */
  legend?: boolean;
  /**
   * Makes legend rows pressable. Only routable model ids route — by
   * default exactly {@link isPressableModelKey} (safe `author/slug` ids):
   * the folded row, slash-less keys such as `unknown`, and unsafe ids stay
   * inert, mirroring Usage's `openModelByKey` guard. Receives the slice's
   * `key`, so a model row can route to its detail the same way the ranked
   * bars below it do. Without a handler no row is pressable at all: every
   * legend row is one grouped accessible stop, never a dead button.
   */
  onPressItem?: (key: string) => void;
  /**
   * Whether a legend row is pressable, asked of the slice itself. When
   * provided it replaces the default strict model-id rule
   * ({@link isPressableModelItem}) — a caller whose routing guard differs
   * (e.g. provider-dimension rows keyed by a slash-less vendor id) gets
   * its rule honoured by the row's pressable state, chevron and button
   * role alike. The folded/unknown neutral rows stay inert regardless of
   * the predicate. Keep the callback identity stable (`useCallback`): it
   * keys the legend rows' memo. Production model callers should pass
   * {@link isPressableModelItem} itself so the row state can never drift
   * from the handler's guard — the default already applies it, but passing
   * it from the screen that owns the handler keeps that contract visible
   * (and pinned) at the call site.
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
  // No fixed default: an unspecified ring scales with `size` (see
  // `effectiveDonutThickness`) so a caller growing the diameter past the
  // 168pt phone size does not get a proportionally spindlier ring.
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
  // Font scale via the shared store (`useChartFontScale`, clamped [1, 2]),
  // not a one-shot `PixelRatio.getFontScale()` read: this component is
  // memoised with stable props, so a mid-session Dynamic Type change (which
  // alters no prop) would bail out and leave the centre/legend geometry
  // stale. A hook subscription inside the memo component re-renders it
  // directly, past the bail-out — and the shared single native subscription
  // means a width-only dimension change never reaches here at all.
  const windowFontScale = useChartFontScale();

  // Colour follows the entity, not the rank (charts#6): slots are assigned
  // over the displayed keys sorted alphabetically, so a slice keeps its hue
  // when a range change re-sorts the ranking. The palette is the caller's
  // `colors` when given, else the theme series; `__rest__` is neutral.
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

  // The centre total is the sum of the *filtered positives* — the same items
  // the ring is drawn from. A caller-supplied `centerValue` should be that
  // sum too; the default computed here always is (charts#11).
  //
  // Summed scaled-then-clamped, like `prepareSlices`: every slice value is
  // finite, but their raw sum need not be (two 1e308 slices sum to
  // Infinity), and the centre/spoken formatters must never be handed
  // Infinity — `formatValue(total)` would render its dash and
  // `formatExact(total)` likewise, for a ring that plainly has spend.
  // Scaling by the largest slice keeps the scaled sum <= the slice count;
  // scaling back and clamping at `Number.MAX_VALUE` keeps the result
  // finite while preserving proportions. When a caller supplies
  // `centerValue` this total still backs the spoken label and the
  // empty-ring gate, so it is computed the same way either way.
  const totalMax = slices.reduce((m, s) => Math.max(m, s.value), 0);
  const total =
    totalMax > 0
      ? Math.min(
          slices.reduce((sum, s) => sum + s.value / totalMax, 0) * totalMax,
          Number.MAX_VALUE
        )
      : 0;
  const hasNegatives = useMemo(
    () => items.some((item) => Number.isFinite(item.value) && item.value < 0),
    [items]
  );
  // The excluded negatives' own sum, for the all-negative empty state: the
  // ring has nothing positive to draw, but the credits are real and must not
  // be reported as "No spend" beside ranked -$X rows below. Summed
  // scaled-then-clamped exactly like the positive total above: two finite
  // -1e308 credits sum to -Infinity raw, which the caller's formatter would
  // render as its dash — scaling by the largest absolute credit keeps the
  // scaled sum <= the credit count, and clamping at `Number.MAX_VALUE`
  // keeps the result a finite (if saturated) -MAX_VALUE.
  const negativeTotal = useMemo(() => {
    const negatives = items.filter((item) => Number.isFinite(item.value) && item.value < 0);
    if (negatives.length === 0) return 0;
    const negMaxAbs = negatives.reduce((m, item) => Math.max(m, Math.abs(item.value)), 0);
    if (!(negMaxAbs > 0)) return 0;
    return -Math.min(
      negatives.reduce((sum, item) => sum + Math.abs(item.value) / negMaxAbs, 0) * negMaxAbs,
      Number.MAX_VALUE
    );
  }, [items]);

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
  // The size term grows the centre with a larger ring (capped at the same
  // 1.3x bound); it is 1 at/below the 168pt phone size, so phone type is
  // unchanged.
  const centreScale = cappedCentreFontScale(windowFontScale) * donutCentreSizeScale(size);
  const lastPressRef = useRef(0);
  const handleLegendPress = useCallback(
    (item: DonutItem) => {
      const key = item.key;
      // Mirror Usage's `openModelByKey` guard: folded sentinels and
      // slash-less keys (`unknown` is not a model id) never route.
      // Validated *before* the latch, so a no-op press never arms it
      // against a real model press landing within the same 600ms. A
      // caller-supplied `isItemPressable` replaces the default strict
      // model-id rule here too — the handler must refuse exactly the rows
      // it rendered inert, never a different set. The default is
      // `isPressableModelKey`, not a slash check, so a caller that passes
      // `onPressItem` without a predicate still cannot route an unsafe id
      // (lone surrogate, `%`, `..`, …) into the router.
      if (isNeutralKey(key)) return;
      const allowed = isItemPressable ? isItemPressable(item) : isPressableModelKey(key);
      if (!allowed) return;
      const now = Date.now();
      if (now - lastPressRef.current < 600) return;
      lastPressRef.current = now;
      // House press language (`ListRow`/`Button`, RankedBars): a selection
      // haptic on the accepted press — after the double-tap lock, so a
      // swallowed repeat tap ticks nothing.
      void haptics.selection();
      onPressItem?.(key);
    },
    [onPressItem, isItemPressable]
  );
  const centreFontSize = theme.type.title2.fontSize * centreScale;
  const centreLineHeight = theme.type.title2.lineHeight * centreScale;

  // One formatted share/exact pair per slice, shared by the spoken summary
  // and the legend rows below: formatting per slice in each of the two
  // memos duplicated the `formatPercent`/`formatExact` work (and risked the
  // two surfaces disagreeing), so it is derived once here and consumed by
  // index from both.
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
      // Spoken form of the empty branch below, which labels its container
      // with this string: an all-negative window has real (negative) spend
      // to name — formatted with the caller's `formatValue`, never the
      // money-hardcoded `formatExact` — while a merely empty/all-zero one
      // is plain "No spend".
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
    // The spoken total noun follows the visible centre label: Usage passes
    // 'partial total' when the breakdown is truncated, and an unqualified
    // "Total $X" would contradict that centre directly above it. Special-case
    // the partial wording rather than blindly capitalising the label (which
    // would also speak the lowercase 'total' variant as-is).
    const totalNoun =
      centerLabel != null && /partial/i.test(centerLabel) ? 'Partial total' : 'Total';
    const totalText = `${totalNoun} ${formatExact(total)}${exclusion}`;
    // The folded "Other" slice is an aggregate, not a category: counting it
    // in the headline announced e.g. "Spend by 7 categories" for six named
    // models plus an Other folding six more — a number that is neither the
    // named count (6) nor the entity count (12). Count only real slices and
    // name the fold separately; its entity count comes from its label
    // ("Other · 6 more"), and a fold whose label carries no parseable count
    // is named without inventing one.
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

  // One slice description, two homes over the component's life (charts#12):
  // while the entrance plays it lives in the temporary AnimatedView overlay
  // below; once the entrance settles (`entranceDone`) the overlay unmounts
  // and these same elements render directly in the base track Svg, so a
  // mounted donut retains one Svg surface, not two. The slices are solid
  // fills/strokes (no gradient to relocate into the base Svg's `Defs`).
  // Memoised on its geometry/colour inputs only, so a tab-focus flip (which
  // re-renders just the cheap outer wrapper — see `DonutChart` below) or an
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
      ),
    [single, slices, cx, cy, outer, inner, ringThickness, colors, theme.colors.accent]
  );

  // Legend rows anchor to the label's *first* line, mirroring RankedBars'
  // header (`flex-start` + a fixed-height chevron slot centred on line
  // one): when a label wraps to two lines the dot and chevron stay beside
  // line one instead of floating midway down the row, so the same
  // affordances do not jump ~11pt between the donut legend and the ranked
  // bars stacked under it. The slot height is the first caption line at
  // the legend's capped (1.3x, matching `maxFontSizeMultiplier` below)
  // scale — the same first-line height RankedBars' chevron slot now uses,
  // so neither surface mis-centres at larger Dynamic Type.
  const legendFirstLineHeight = Math.round(
    theme.type.caption.lineHeight * Math.min(1.3, windowFontScale)
  );

  // Legend rows memoised on the same terms: a tab-focus flip rebuilds
  // neither the arcs above nor these rows. Computed unconditionally (even
  // when `legend` is off) so hook order stays stable; mounted only when
  // the legend is asked for.
  const legendRows = useMemo(
    () =>
      slices.map((slice, index) => {
        const isRest = isNeutralKey(slice.key);
        // Only routable keys become buttons (mirroring Usage's
        // `openModelByKey`): folded sentinels and slash-less keys such as
        // `unknown` stay inert rows — visible and announced, but neither
        // pressable nor chevroned. A caller-supplied `isItemPressable`
        // replaces the default strict rule (`isPressableModelKey`) with
        // its own; the neutral rows stay inert either way, so a predicate
        // that would admit `__rest__`/`unknown` cannot mint a button
        // routing a meaningless key. A handler must also exist:
        // without `onPressItem` no row is a button at all — a handler-less
        // "Opens details" Pressable that fired a haptic and then
        // `onPressItem?.()` no-op was a fake button (RankedBars gates on
        // the handler the same way).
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
            {/* Exact money wraps to two lines rather than
                tail-ellipsising: the label pays for the width,
                never the number itself. */}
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
          // One grouped stop with the same composed label a pressable row
          // uses — never fragmented loose texts, and never a hinted
          // pseudo-button: this row activates nothing, whether the reason
          // is a folded/slash-less key or that no handler was passed at all
          // (RankedBars' inert branch does the same).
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

  // `slices` is already filtered to positive values, so a non-empty list with
  // a zero total would mean a rounding artefact rather than spend. Refusing to
  // draw keeps a fully-occluded ring off the screen instead of showing a
  // coloured band for nothing. An all-negative window is not "No spend",
  // though: the credits are real, so it names them (via the caller's
  // `formatValue`) instead of hiding them beside ranked -$X rows.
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
 * The exported donut: a thin wrapper that owns the tab-focus subscription,
 * so a focus flip re-renders only this shell. Mount-time focus is captured
 * once (`focusedAtMount`) and handed to the memoised inner as a stable
 * boolean — the inner's entrance latch reads only that mount value, so
 * flipping tabs never rebuilds the slices or legend rows under a mounted
 * donut, and a blurred mount still settles without animating.
 */
export const DonutChart = memo(function DonutChart(props: DonutChartProps) {
  const focused = useTabFocused();
  const [focusedAtMount] = useState(() => focused);
  return <DonutChartInner {...props} focusedAtMount={focusedAtMount} />;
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
 * Keys rendered neutral for colour/legend tone only: the folded sentinels
 * plus the producers' `'unknown'` sentinel for missing data (mirroring
 * `RankedBars`, which demotes `'unknown'` to the tertiary ink). Deliberately
 * narrower than folding: `'unknown'` keeps its own slice, its own
 * "… not reported" label and its place in the spoken category count — only
 * its hue and legend tone are neutral, and it consumes no palette slot.
 */
function isNeutralKey(key: string): boolean {
  return isFoldedKey(key) || key === 'unknown';
}

/**
 * Collapses a long tail into one neutral slice so nothing is dropped.
 *
 * §6.4: "a 9th series folds into an explicit **'Other'** row in
 * `text-tertiary`, not a generated 9th hue". Two things follow from that and
 * both used to be wrong here. The row was labelled `"4 more"`, which names a
 * count rather than the category the reader is looking for — you cannot ask
 * "how much is Other?" of a row called "4 more". It is now labelled
 * `"Other · 4 more"`: the same name the ranked-bars fold carries (its
 * producers label their tail identically), with the count appended so the
 * donut's fold (beyond 6) and the bars' fold (beyond 8) read as the same
 * category at different thresholds rather than two contradictory tails. And
 * it took `colors[i]` off the end of the categorical array, so the eighth
 * real series and the aggregate shared a hue, which is the same "colour
 * follows the entity" failure as striping a ranked list.
 *
 * The fold still carries the tail's own value, so no spend is dropped — it is
 * moved from N unlabelled arcs into one honestly-labelled row.
 *
 * Negative values are filtered here (a refund bucket has no arc), and every
 * share/total the component derives comes from this filtered set, so the
 * centre figure and the ring can never describe different totals
 * (charts#11).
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
 * The slice cap after sanitising `maxSlices` and bounding it by the palette.
 *
 * Sanitising mirrors `sanitizeLimit` in `lib/analytics/series`: `NaN` and
 * `+Infinity` mean "no cap", negatives behave as `0`, fractions truncate.
 * The palette bound is the never-cycle invariant (§6.4, `theme/tokens`):
 * slots are assigned in fixed order and never wrapped, so a `maxSlices`
 * past the palette length folds the overflow into the neutral Other instead
 * of reusing a hue for a distinct entity. An empty palette assigns no
 * colours at all, so it imposes no bound.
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

  // Scale every value by the maximum before any summing. Proportions are
  // scale-invariant, but raw sums are not overflow-invariant: two finite
  // 1e308 slices sum to Infinity, and `value / total` then zeroed every
  // share and sweep — a blank ring for real spend (and a saturating total
  // alone would corrupt the proportions it was meant to save). In scaled
  // units each value is <= 1 and the total <= the slice count, so the
  // tail fold and the folded-merger accumulation below cannot overflow
  // either; the display value is restored — clamped — only on the
  // returned slices.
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
  // Entity count behind the fold, recovered from each constituent's label
  // (`"Other · 4 more"` on our own fold, the producer's `"4 more"` /
  // `"Other · 4 more"` on theirs). A constituent with no parseable count
  // makes the total unknowable, and the label falls back to plain "Other"
  // rather than inventing one.
  let foldedCount: number | null = null;
  // Token completeness across every merged constituent, mirroring
  // `collapseRanked`: a legacy item with no `hasTokens` flag is assumed
  // reported, but any flagged-half constituent (`hasTokens: false`) makes
  // the fold's token figure unavailable (`0` + `hasTokens: false`), never a
  // partial sum presented as the tail's total.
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
  // `item.value` here is still in scaled units (the fold above accumulated
  // scaled copies), so the share is against the scaled total — the same
  // proportion the raw total would have given, without the overflow.
  const finalItems: RankedItem[] = merged.map((item) => ({
    ...item,
    share: scaledTotal > 0 ? item.value / scaledTotal : 0,
    hasShare: scaledTotal > 0,
  }));

  // Stable entity colours: sort the displayed (non-folded) keys alphabetically
  // and deal palette slots in that order. Re-sorting the ranking by value —
  // a range switch — moves angles but not hues, and every displayed key gets
  // a distinct slot while the set fits the palette (charts#6).
  const sortedKeys = finalItems
    .filter((item) => !isNeutralKey(item.key))
    .map((item) => item.key)
    .sort();
  const slotByKey = new Map<string, number>();
  sortedKeys.forEach((key, index) => slotByKey.set(key, index));

  let angle = 0;
  return finalItems.map((item) => {
    const sweep = scaledTotal > 0 ? (item.value / scaledTotal) * Math.PI * 2 : 0;
    // Restore the display value from scaled units, clamped so a folded
    // tail of huge slices (scaled back past `Number.MAX_VALUE`) still
    // hands every formatter a finite number.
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
      // No modulo: `effectiveDonutMaxSlices` already bounded the head to the
      // palette length, so a slot past the end cannot occur — and wrapping
      // would silently give two distinct entities one hue.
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
  // No fixed `paddingHorizontal`: the overlay's inset is derived from the
  // ring geometry per size (`donutCentrePaddingHorizontal` — 24pt at the
  // 168pt phone size) and applied inline where `size` is known.
  overlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  // Capped centrally at 480pt and centred: on tablet/web the legend keeps a
  // readable measure instead of stretching label-to-value across the column.
  legend: { gap: 6, marginTop: 12, alignSelf: 'center', width: '100%', maxWidth: 480 },
  // Column edges shared with the ranked bars below on Usage: the label
  // starts 28pt in (20pt dot slot + the row's 8pt gap, matching the bars'
  // 20pt leading slot + 8pt margin) and the value column ends 20pt from the
  // trailing edge (the chevron slot's -8 start margin cancels the row gap
  // before it, leaving the slot's 20pt — the bars' 4pt margin + 16pt icon).
  // Anchored to the label's first line like RankedBars' header: the row
  // aligns flex-start and each slot is one first-line tall (height set
  // inline from the capped font scale) with its glyph centred inside it,
  // so a two-line label does not drag the dot/chevron to mid-row.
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
