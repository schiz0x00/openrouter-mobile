/**
 * Ranked horizontal bars: label beside the bar, value direct-labelled, so
 * no axis or legend is needed. Bars scale to the largest |value|.
 *
 * Tappable rows stay individually focusable buttons; non-interactive rows
 * group into one accessible node with a generated summary, since a bare
 * stack of Views announces as ungrouped fragments.
 */

import React, {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { I18nManager, Pressable, StyleSheet, View } from 'react-native';
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withTiming,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';

import type { RankedItem } from '../../lib/analytics/series';
import { easeOut } from '../../theme/motion';
import { haptics, useReduceMotion, useTheme } from '../../theme/ThemeProvider';
import { useTabFocused } from '../../hooks/useTabWarm';
import { Text } from '../ui/Text';
import { RowChevron } from '../ui/Icon';
import { negativeFillOpacityForTrack } from './rankedNegativeFill';
import { useChartFontScale } from './useChartFontScale';

const AnimatedView = Animated.createAnimatedComponent(View);

export interface RankedBarsProps {
  items: readonly RankedItem[];
  /** Formats the direct-labelled value. */
  formatValue: (value: number) => string;
  /** Formats the secondary line under the value, e.g. the share. */
  formatDetail?: (item: RankedItem) => string | undefined;
  onPressItem?: (item: RankedItem) => void;
  /**
   * Whether a row is a press target when `onPressItem` is supplied.
   * Defaults to excluding `__other__` and `'unknown'`, which are not
   * navigable entities. Non-pressable rows in an interactive list render
   * as one grouped accessible node, never a pseudo-button.
   */
  isItemPressable?: (item: RankedItem) => boolean;
  /**
   * Leading slot inside the row (e.g. a vendor logo), sized by the caller.
   * Keep the callback identity stable (`useCallback`): it is part of the
   * rows' memo equality.
   */
  leading?: (item: RankedItem) => ReactNode;
  /**
   * Caps rendered rows; excess items are dropped. Sanitised like
   * `sanitizeLimit` (see {@link effectiveRankedMaxRows}).
   */
  maxRows?: number;
  /** Prefixes the generated summary on the non-interactive path. */
  accessibilityLabel?: string;
  /** Hint announced on pressable rows. */
  accessibilityHint?: string;
  /** Metric named in the generated summary. Defaults to `'spend'`. */
  rankedBy?: RankedByMetric;
}

export type RankedByMetric = 'spend' | 'tokens' | 'requests';

const BAR_HEIGHT = 8;
// Fixed right-aligned value column, so label truncation is identical on
// every screen. Width scales with Dynamic Type (capped) at render.
const VALUE_COLUMN_WIDTH = 84;
const OTHER_KEY = '__other__';
// The donut's folded-tail sentinel; the same aggregate under its other name.
const REST_KEY = '__rest__';
const EMPTY_LABEL = 'No data to rank';

/** Folded-tail keys are aggregates, not entries, so the summary excludes them. */
function isFoldedKey(key: string): boolean {
  return key === OTHER_KEY || key === REST_KEY;
}

/** The `N` in a producer fold label (`"4 more"`, `"Other · 4 more"`), or null. */
function foldedCountFromLabel(label: string): number | null {
  const match = /(\d+)\s+more\b/.exec(label);
  if (!match?.[1]) return null;
  const count = Number.parseInt(match[1], 10);
  return Number.isFinite(count) && count > 0 ? count : null;
}

/** A detail segment that is nothing but a formatted percent, e.g. `0%`, `12%`. */
const PERCENT_SEGMENT = /^-?<?[\d][\d,]*(\.\d+)?%$/;

/**
 * Row cap after sanitising `maxRows`, mirroring `sanitizeLimit`:
 * `undefined` → 8, `NaN`/`+Infinity` → unbounded, negatives → `0`,
 * fractions truncate. Never exposed to `slice` raw.
 */
export function effectiveRankedMaxRows(maxRows: number | undefined): number {
  if (maxRows === undefined) return 8;
  if (Number.isNaN(maxRows) || maxRows === Number.POSITIVE_INFINITY) {
    return Number.POSITIVE_INFINITY;
  }
  return Math.max(0, Math.trunc(maxRows));
}

/**
 * The detail a row may show. When `hasShare === false` (zero grand total)
 * `share` is a `0` shim meaning "undefined", so a bare `0%` detail drops
 * entirely and a compound detail keeps its still-meaningful segments.
 */
function visibleDetail(
  item: RankedItem,
  formatDetail?: (item: RankedItem) => string | undefined
): string | undefined {
  const detail = formatDetail?.(item);
  if (!detail || item.hasShare !== false) return detail;
  const kept = detail
    .split(' · ')
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0 && !PERCENT_SEGMENT.test(segment));
  return kept.length > 0 ? kept.join(' · ') : undefined;
}

/** Every `RankedItem` field is a primitive, so rows compare by value. */
function rankedItemEqual(a: RankedItem, b: RankedItem): boolean {
  return (
    Object.is(a.key, b.key) &&
    Object.is(a.label, b.label) &&
    Object.is(a.value, b.value) &&
    Object.is(a.share, b.share) &&
    Object.is(a.hasShare, b.hasShare) &&
    Object.is(a.requestCount, b.requestCount) &&
    Object.is(a.tokens, b.tokens) &&
    Object.is(a.hasTokens, b.hasTokens) &&
    // `totalTokens` (`null` = no total, `0` = measured zero) gates whether a
    // token total may be shown, so it participates like `hasTokens`.
    Object.is(a.totalTokens, b.totalTokens)
  );
}

/**
 * Memo equality on primitives, not container identities: a poll returns
 * fresh arrays/objects with the same numbers, and comparing by value lets
 * an unchanged poll bail out of the whole list. Callbacks compare by
 * identity (callers keep them stable with `useCallback`). Context reads
 * (theme, reduced motion, tab focus) still re-render a memoised component.
 */
function rankedBarsPropsEqual(prev: RankedBarsProps, next: RankedBarsProps): boolean {
  if (prev.items !== next.items) {
    if (prev.items.length !== next.items.length) return false;
    for (let index = 0; index < prev.items.length; index += 1) {
      const a = prev.items[index];
      const b = next.items[index];
      if (!a || !b || !rankedItemEqual(a, b)) return false;
    }
  }
  return (
    prev.formatValue === next.formatValue &&
    prev.formatDetail === next.formatDetail &&
    prev.onPressItem === next.onPressItem &&
    prev.isItemPressable === next.isItemPressable &&
    prev.leading === next.leading &&
    // Sanitised: equivalent raw caps (`undefined`/`8`, `NaN`/`+Infinity`,
    // `-1`/`0`, `2.9`/`2`) render identically and must not bust the memo.
    effectiveRankedMaxRows(prev.maxRows) === effectiveRankedMaxRows(next.maxRows) &&
    prev.accessibilityLabel === next.accessibilityLabel &&
    prev.accessibilityHint === next.accessibilityHint &&
    prev.rankedBy === next.rankedBy
  );
}

export const RankedBars = memo(function RankedBars({
  items,
  formatValue,
  formatDetail,
  onPressItem,
  isItemPressable,
  leading,
  maxRows,
  accessibilityLabel,
  accessibilityHint,
  rankedBy = 'spend',
}: RankedBarsProps) {
  const theme = useTheme();
  const reduceMotion = useReduceMotion();
  const focused = useTabFocused();
  // One font-scale subscription for the whole list; rows take the clamped
  // primitive as a prop, so width-only dimension changes never reach them.
  const fontScale = useChartFontScale();
  // Passed to rows but deliberately ignored by their memo equality: every
  // tab switch flips it, and a row only reads it when it next renders for
  // a real reason (a ratio change), the only moment it can matter.
  const animate = !reduceMotion && focused;

  const rowCap = effectiveRankedMaxRows(maxRows);
  const rows = useMemo(() => items.slice(0, rowCap), [items, rowCap]);
  // Scale is the largest magnitude: a negative row fills |value|/scale of
  // its track, so an all-negative window keeps its bars and a -$50 row
  // never draws pixel-identical to a true $0.
  const scale = useMemo(
    () =>
      rows.reduce((m, item) => {
        if (!Number.isFinite(item.value)) return m;
        const magnitude = Math.abs(item.value);
        return magnitude > m ? magnitude : m;
      }, 0),
    [rows]
  );

  // Press lock: a repeat tap within 600ms is swallowed (and ticks no haptic).
  const lastPressRef = useRef(0);
  const handlePressItem = useCallback(
    (item: RankedItem) => {
      const now = Date.now();
      if (now - lastPressRef.current < 600) return;
      lastPressRef.current = now;
      void haptics.selection();
      onPressItem?.(item);
    },
    [onPressItem]
  );
  // Detail and formatted value are computed once here and shared by the
  // summary and each row, instead of being re-formatted per row per render.
  const details = useMemo(
    () => rows.map((item) => visibleDetail(item, formatDetail)),
    [rows, formatDetail]
  );
  const formattedValues = useMemo(
    () => rows.map((item) => formatValue(item.value)),
    [rows, formatValue]
  );
  // Built from the rendered rows and the caller's formatters; the caller's
  // `accessibilityLabel` is a prefix, never a substitute for the data.
  const summary = useMemo(() => {
    if (onPressItem) return '';
    if (rows.length === 0) {
      return accessibilityLabel ? `${accessibilityLabel}: no data to rank` : EMPTY_LABEL;
    }
    const head = rows.map((item, index) => {
      const detail = details[index];
      return `${item.label} ${formattedValues[index]}${detail ? ` (${detail})` : ''}`;
    });
    // The folded aggregate is not an entry: count only named rows and name
    // the fold separately. Its row still appears in `head` with its value.
    const folded = rows.filter((item) => isFoldedKey(item.key));
    const namedCount = rows.length - folded.length;
    const foldText = folded
      .map((item) => {
        const count = foldedCountFromLabel(item.label);
        return `Other${count != null ? ` (${count} more)` : ''}`;
      })
      .join(' plus ');
    const byMetric = `by ${rankedBy}`;
    const headline =
      folded.length === 0
        ? `Ranked chart, ${namedCount} ${namedCount === 1 ? 'entry' : 'entries'} ${byMetric}`
        : namedCount > 0
          ? `Ranked chart, ${namedCount} ${namedCount === 1 ? 'entry' : 'entries'} ${byMetric} plus ${foldText}`
          : `Ranked chart, ${foldText} ${byMetric}`;
    const data = `${headline}: ${head.join(', ')}`;
    return accessibilityLabel ? `${accessibilityLabel}. ${data}` : data;
  }, [accessibilityLabel, rows, details, formattedValues, onPressItem, rankedBy]);

  // One colour for every bar: a rank is not an entity, so per-variant hues
  // would claim a categorical identity the data does not have. Folded and
  // unknown rows are muted to tertiary ink (applied per row below).
  const seriesColor = theme.series[0] ?? theme.colors.accent;
  const pressablePredicate =
    isItemPressable ?? ((item: RankedItem) => item.key !== OTHER_KEY && item.key !== 'unknown');

  // Probe only: whether any row renders a leading slot decides the spacer
  // rows without one. The element itself is created inside the row.
  const hasLeading = useMemo(
    () =>
      leading !== undefined &&
      rows.some((item) => {
        const node = leading(item);
        return node !== null && node !== undefined;
      }),
    [rows, leading]
  );
  const reserveDetail = details.some((detail) => detail !== undefined);
  const body = (
    <>
      {rows.length === 0 ? (
        // Visible placeholder in both branches; inside the grouped
        // accessible container it stays presentational (announced once).
        <Text variant="caption" tone="tertiary" style={styles.emptyCaption}>
          {EMPTY_LABEL}
        </Text>
      ) : null}
      {rows.map((item, index) => {
        const isOther = item.key === OTHER_KEY || item.key === 'unknown';
        return (
          <RankedBar
            key={item.key}
            item={item}
            scale={scale}
            fontScale={fontScale}
            index={index}
            color={isOther ? theme.colors.textTertiary : seriesColor}
            formattedValue={formattedValues[index] ?? ''}
            detail={details[index]}
            renderLeading={leading}
            reserveLeading={hasLeading}
            reserveChevron={onPressItem !== undefined}
            reserveDetail={reserveDetail}
            animate={animate}
            interactive={onPressItem !== undefined}
            accessibilityHint={accessibilityHint}
            pressable={onPressItem !== undefined && pressablePredicate(item)}
            onPressItem={handlePressItem}
          />
        );
      })}
    </>
  );

  if (onPressItem) {
    return <View style={styles.list}>{body}</View>;
  }

  return (
    <View accessible accessibilityRole="image" accessibilityLabel={summary} style={styles.list}>
      {body}
    </View>
  );
}, rankedBarsPropsEqual);

interface RankedBarOwnProps {
  item: RankedItem;
  /** Largest finite magnitude across the rendered rows. */
  scale: number;
  /** Clamped `[1, 2]` Dynamic Type scale from the parent's one subscription. */
  fontScale: number;
  index: number;
  color: string;
  /** Precomputed by the parent, shared with the a11y summary. */
  formattedValue: string;
  /** Precomputed by the parent (see `details` there). */
  detail?: string;
  /**
   * The caller's leading renderer, invoked inside this memoised row so a
   * parent-created element can't defeat the memo on every render.
   */
  renderLeading?: (item: RankedItem) => ReactNode;
  reserveLeading?: boolean;
  reserveChevron?: boolean;
  reserveDetail?: boolean;
  /**
   * Entrance gate at the parent's current render. Deliberately excluded
   * from memo equality (see `rankedBarPropsEqual`); read only on renders
   * the row takes for other reasons, and for the mount seed.
   */
  animate: boolean;
  interactive?: boolean;
  accessibilityHint?: string;
  pressable: boolean;
  /** The parent's single stable, press-locked handler. */
  onPressItem?: (item: RankedItem) => void;
}

/** Leaf equality on primitives (see `rankedBarsPropsEqual`). */
function rankedBarPropsEqual(prev: RankedBarOwnProps, next: RankedBarOwnProps): boolean {
  // `animate` is deliberately absent: it flips on every tab switch, and
  // comparing it would bust every row's memo to no visual effect.
  return (
    rankedItemEqual(prev.item, next.item) &&
    Object.is(prev.scale, next.scale) &&
    Object.is(prev.fontScale, next.fontScale) &&
    prev.index === next.index &&
    prev.color === next.color &&
    prev.formattedValue === next.formattedValue &&
    prev.detail === next.detail &&
    prev.renderLeading === next.renderLeading &&
    prev.reserveLeading === next.reserveLeading &&
    prev.reserveChevron === next.reserveChevron &&
    prev.reserveDetail === next.reserveDetail &&
    prev.interactive === next.interactive &&
    prev.accessibilityHint === next.accessibilityHint &&
    prev.pressable === next.pressable &&
    prev.onPressItem === next.onPressItem
  );
}

const RankedBar = memo(function RankedBar({
  item,
  scale,
  fontScale,
  index,
  color,
  formattedValue,
  detail,
  renderLeading,
  reserveLeading,
  reserveChevron,
  reserveDetail,
  animate,
  interactive,
  accessibilityHint,
  pressable,
  onPressItem,
}: RankedBarOwnProps) {
  const theme = useTheme();
  const isOther = item.key === OTHER_KEY || item.key === 'unknown';
  // No magnitude to encode when every value is zero: compact label/value
  // rows with no track at all.
  const showTrack = scale > 0;
  // A negative row fills |value|/scale of its track, never the empty track
  // a true zero draws.
  const magnitudeRatio =
    showTrack && Number.isFinite(item.value) && Number.isFinite(scale)
      ? Math.min(1, Math.abs(item.value) / scale)
      : 0;
  // Negatives keep the series colour at a contrast-floored reduced opacity
  // (the sign is in the formatted value); tertiary is reserved for
  // folded/unknown rows.
  const fillOpacity =
    !isOther && Number.isFinite(item.value) && item.value < 0
      ? negativeFillOpacityForTrack(color, theme.colors.track)
      : undefined;
  const progress = useSharedValue(animate ? 0 : magnitudeRatio);
  // Settled rows render a plain `View` fill and keep no `Animated.View`
  // mounted for their whole life. A new target (≠ `settledRatio`) reopens
  // the animated fill.
  const [settledRatio, setSettledRatio] = useState<number | null>(null);
  const fillSettled = !animate || settledRatio === magnitudeRatio;
  // The index stagger is a first-mount entrance only: replaying it on every
  // ratio change made in-memory switches wipe in while being compared.
  const hasAnimatedRef = useRef(false);

  useEffect(() => {
    if (!animate) {
      progress.value = magnitudeRatio;
      hasAnimatedRef.current = true;
      return;
    }
    if (progress.value === magnitudeRatio) {
      // Assigning the current ratio cancels a delayed entrance armed at
      // mount that hasn't painted yet; returning without it let the stale
      // mount-ratio timing fire beside the new label. Settling is
      // scheduled since no animation will run for this target now.
      progress.value = magnitudeRatio;
      hasAnimatedRef.current = true;
      scheduleOnRN(setSettledRatio, magnitudeRatio);
      return;
    }
    // Completion settles the row into its static fill. A cancelled timing
    // reports `finished: false` and must not settle the new target.
    const onAnimationFinished = (finished?: boolean) => {
      if (finished) scheduleOnRN(setSettledRatio, magnitudeRatio);
    };
    if (!hasAnimatedRef.current) {
      hasAnimatedRef.current = true;
      progress.value = withDelay(
        index * 45,
        withTiming(magnitudeRatio, { duration: 420, easing: easeOut(theme) }, onAnimationFinished)
      );
      return;
    }
    progress.value = withTiming(
      magnitudeRatio,
      { duration: 420, easing: easeOut(theme) },
      onAnimationFinished
    );
  }, [magnitudeRatio, index, animate, progress, theme]);

  const fillStyle = useAnimatedStyle(() => ({
    transform: [{ scaleX: progress.value }],
  }));

  // Dynamic Type capped at 1.3 for glyphs and the value column alike:
  // scaling the full 2x would starve the label on a narrow phone. The
  // label always reserves two lines so tracks share one rhythm grid.
  const cappedScale = Math.min(1.3, fontScale);
  const valueColumnWidth = VALUE_COLUMN_WIDTH * cappedScale;
  const labelMinHeight = Math.round(2 * theme.type.caption.lineHeight * cappedScale);
  // Chevron slot centres on the label's first line at the capped scale.
  const chevronSlotHeight = Math.round(theme.type.caption.lineHeight * cappedScale);
  const leadingNode = renderLeading?.(item);
  const rowAccessibilityLabel = `${item.label}, ${formattedValue}${detail ? `, ${detail}` : ''}`;

  const fillBaseStyle = [
    styles.fill,
    {
      backgroundColor: color,
      opacity: fillOpacity,
      borderRadius: BAR_HEIGHT / 2,
      transformOrigin: I18nManager.isRTL ? 'right center' : 'left center',
    },
  ];

  const content = (
    <View style={styles.rowContent}>
      <View style={styles.header}>
        {leadingNode ? (
          <View style={styles.leading}>{leadingNode}</View>
        ) : reserveLeading ? (
          <View style={styles.leadingSpacer} />
        ) : null}
        <Text
          variant="caption"
          tone={isOther ? 'tertiary' : 'secondary'}
          numberOfLines={2}
          ellipsizeMode="middle"
          maxFontSizeMultiplier={1.3}
          style={[styles.label, { minHeight: labelMinHeight }]}
        >
          {item.label}
        </Text>
        <View
          style={[
            styles.values,
            {
              width: valueColumnWidth,
              flexShrink: 1,
              // One reserved detail line on every row when any row shows a
              // detail, so tracks share one vertical rhythm grid.
              minHeight: reserveDetail ? Math.round(32 * cappedScale) : undefined,
            },
          ]}
        >
          {/* Two lines, never tail-ellipsised: a clipped primary figure
              would read as a wrong number. */}
          <Text
            variant="captionStrong"
            tone={isOther ? 'tertiary' : 'primary'}
            tabular
            numberOfLines={2}
            maxFontSizeMultiplier={1.3}
            style={styles.valueText}
          >
            {formattedValue}
          </Text>
          {detail ? (
            <Text
              variant="micro"
              tone="tertiary"
              tabular
              numberOfLines={1}
              // Shrink rather than clip: a middle ellipsis cut figures like
              // "1.9M tok" into "1…9M tok", which reads as a different number.
              adjustsFontSizeToFit
              minimumFontScale={0.7}
              maxFontSizeMultiplier={1.3}
              style={styles.detail}
            >
              {detail}
            </Text>
          ) : null}
        </View>
        {pressable || reserveChevron ? (
          <View style={[styles.chevronSlot, { height: chevronSlotHeight }]}>
            {pressable ? <RowChevron size={16} tone="tertiary" /> : null}
          </View>
        ) : null}
      </View>
      {showTrack ? (
        <View
          style={[
            styles.track,
            { backgroundColor: theme.colors.track, borderRadius: BAR_HEIGHT / 2 },
          ]}
        >
          {magnitudeRatio > 0 ? (
            fillSettled ? (
              // Settled: plain `View` at the final magnitude, no animated
              // node or GPU layer retained for the row's life.
              <View style={[...fillBaseStyle, { transform: [{ scaleX: magnitudeRatio }] }]} />
            ) : (
              <AnimatedView style={[fillBaseStyle, fillStyle]} />
            )
          ) : null}
        </View>
      ) : null}
    </View>
  );

  if (!pressable || !onPressItem) {
    if (interactive) {
      // One grouped stop with the same label a pressable row uses — never
      // a hinted pseudo-button: this row activates nothing.
      return (
        <View accessible accessibilityLabel={rowAccessibilityLabel}>
          {content}
        </View>
      );
    }
    return content;
  }

  return (
    <Pressable
      onPress={() => onPressItem(item)}
      accessibilityRole="button"
      accessibilityHint={accessibilityHint ?? 'Opens details'}
      accessibilityLabel={rowAccessibilityLabel}
      // `minHeight: 44` backstops the touch floor for the trackless
      // all-zero case; content padding already gives 44pt with a track.
      style={({
        pressed,
        hovered,
        focused,
      }: {
        pressed: boolean;
        hovered?: boolean;
        focused?: boolean;
      }) => [
        styles.tappable,
        // Press/hover fill rather than whole-row opacity, which washed
        // secondary text below AA contrast during the press.
        pressed || hovered
          ? { backgroundColor: theme.colors.surfacePressed, borderRadius: theme.radius.sm }
          : null,
        focused
          ? { outlineColor: theme.colors.accent, outlineWidth: 2, outlineStyle: 'solid' as const }
          : null,
      ]}
    >
      {content}
    </Pressable>
  );
}, rankedBarPropsEqual);

const styles = StyleSheet.create({
  list: { gap: 8 },
  // Row-content rhythm (6pt above/below) so the placeholder holds a row's
  // place instead of collapsing the list to zero height.
  emptyCaption: { paddingVertical: 6 },
  header: { flexDirection: 'row', alignItems: 'flex-start', marginBottom: 6 },
  leading: { marginEnd: 8, justifyContent: 'center' },
  label: { flex: 1, marginEnd: 12 },
  // Fixed right column (width overridden inline at the capped font scale):
  // value first line, detail under it.
  values: { width: VALUE_COLUMN_WIDTH, flexShrink: 0, alignItems: 'flex-end' },
  valueText: { textAlign: 'right' },
  detail: { textAlign: 'right' },
  // Height is an inline override: the slot centres on the label's first
  // line at the capped scale, which a static stylesheet cannot read.
  chevronSlot: { marginStart: 4, justifyContent: 'center', flexShrink: 0 },
  track: { height: BAR_HEIGHT, width: '100%', overflow: 'hidden' },
  fill: { height: BAR_HEIGHT, width: '100%' },
  // 32pt content + 6pt above/below is exactly the 44pt floor, shared by
  // pressable and inert rows alike.
  rowContent: { paddingVertical: 6 },
  leadingSpacer: { width: 20, marginEnd: 8 },
  tappable: { justifyContent: 'center', minHeight: 44 },
});
