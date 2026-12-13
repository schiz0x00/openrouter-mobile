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
 *
 * Accessibility has two paths, and the split is not cosmetic:
 *   - **Tappable** rows stay individually focusable, each a real button. They
 *     must not be wrapped in an `accessible` container, or the whole list
 *     collapses into one node and none of the rows can be reached.
 *   - **Non-interactive** rows are grouped into a single chart node with a
 *     generated summary, because a bare stack of Views is announced as an
 *     ungrouped stream of fragments with nothing saying what is being compared.
 */

import React, { useMemo, useRef, type ReactNode } from 'react';
import { I18nManager, PixelRatio, Pressable, StyleSheet, View } from 'react-native';
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withTiming,
} from 'react-native-reanimated';

import type { RankedItem } from '../../lib/analytics/series';
import { easeOut } from '../../theme/motion';
import { useReduceMotion, useTheme } from '../../theme/ThemeProvider';
import { useTabFocused } from '../../hooks/useTabWarm';
import { Text } from '../ui/Text';
import { Icon } from '../ui/Icon';

const AnimatedView = Animated.createAnimatedComponent(View);

export interface RankedBarsProps {
  items: readonly RankedItem[];
  /** Formats the direct-labelled value. */
  formatValue: (value: number) => string;
  /** Formats the secondary line under the value, e.g. the share. */
  formatDetail?: (item: RankedItem) => string | undefined;
  onPressItem?: (item: RankedItem) => void;
  /**
   * Whether a row is a press target, when `onPressItem` is supplied.
   * Defaults to `key !== '__other__'`: the synthetic folded tail is not an
   * entity a caller can navigate to, so it must never render as a button
   * with a press state and no effect (charts#7). A caller with stricter
   * rules (model rows only, say) passes its own predicate; non-pressable
   * rows render as plain, individually readable content.
   */
  isItemPressable?: (item: RankedItem) => boolean;
  /**
   * A leading slot rendered inside the row (inside the `Pressable` when the
   * row is pressable), e.g. a 20–24px `VendorLogo`. Sized by the caller;
   * this component only reserves the slot so label truncation is identical
   * with and without it.
   */
  leading?: (item: RankedItem) => ReactNode;
  /**
   * Caps how many rows render. Items beyond the cap are **dropped, not folded
   * into an "N more" bucket** — this component has no knowledge of the
   * producer's `limit`, so it cannot tell a pre-collapsed tail from an
   * accidental overflow, and re-wrapping a collapsed `__other__` item would
   * produce a second bucket labelled "1 more" carrying the same value.
   *
   * A caller using `buildRanked({ limit, collapseRest: true })` must therefore
   * pass `limit + 1`, so the trailing `__other__` row survives.
   */
  maxRows?: number;
  /**
   * Nouns the generated summary should be framed with, e.g. "Spend by
   * provider". **Prefixes** the summary; it never replaces it.
   *
   * It used to be returned verbatim, so a caller passing a title on the
   * non-interactive path collapsed the whole list to a single accessibility
   * node announced as "Spend by provider" — with no value, no share and no
   * ranking, i.e. a chart that carries a label and none of its data. A title
   * that can only ever be the entire label is a title that will eventually be
   * the entire label.
   */
  accessibilityLabel?: string;
  /**
   * Compat shim, deliberately **ignored**: categorical colour by rank is the
   * failure §6.4 forbids ("colour follows the entity, not its rank"), and
   * every bar in a ranked list encodes the same measure. Accepted so
   * existing callsites that pass `colors={theme.series}` keep compiling
   * until they are migrated; removal is deferred.
   */
  colors?: readonly string[];
  /**
   * A single colour for every bar. Falls back to series slot 1.
   *
   * Kept as an explicit prop because the single-series case is the default and
   * a caller overriding it should not have to know that.
   */
  color?: string;
}

const BAR_HEIGHT = 8;

/**
 * Fixed width of the right-hand value column. A fixed, tabular, right-aligned
 * column (value on the first line, its detail under it) means the label's
 * flex width — and therefore where a long model id truncates — is identical
 * on every screen, which the old inline `value + detail` header was not:
 * Overview showed the full id while Usage cut it mid-date because the detail
 * stole the label's width there (visual#8, visual#14).
 */
const VALUE_COLUMN_WIDTH = 84;

/** The synthetic folded-tail key `buildRanked` emits for the collapsed rest. */
const OTHER_KEY = '__other__';

/** A detail segment that is nothing but a formatted percent, e.g. `0%`, `12%`. */
const PERCENT_SEGMENT = /^-?<?[\d][\d,]*(\.\d+)?%$/;

/**
 * The detail a row may show, with the share suppressed when the item has
 * none. `hasShare === false` (zero grand total) means `share` is the compat
 * shim `0` meaning "undefined", never a measured 0% — so a bare `0%` detail
 * disappears entirely and a compound `0% · 12M tok` detail keeps the part
 * that still carries signal (tokens/requests), which is exactly the figure
 * an all-zero ranking is ranked by.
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

export function RankedBars({
  items,
  formatValue,
  formatDetail,
  onPressItem,
  isItemPressable,
  leading,
  maxRows = 8,
  accessibilityLabel,
  // `colors` is intentionally not destructured: accepted for compat and
  // ignored (see the prop comment). Destructuring it only to drop it would
  // leave a dead binding behind.
  color,
}: RankedBarsProps) {
  const theme = useTheme();
  const reduceMotion = useReduceMotion();
  const focused = useTabFocused();

  const rows = useMemo(() => items.slice(0, maxRows), [items, maxRows]);
  const max = useMemo(() => rows.reduce((m, item) => (item.value > m ? item.value : m), 0), [rows]);

  /**
   * Built from the *rendered* rows and the caller's own formatters, so the
   * announced text can never disagree with the visible text or bypass
   * `src/lib/format`.
   *
   * The caller's `accessibilityLabel` is a prefix, not a substitute: whatever
   * it says, the summary below is appended so the node still announces what is
   * being compared and by how much.
   */
  const summary = useMemo(() => {
    if (rows.length === 0) {
      return accessibilityLabel ? `${accessibilityLabel}: no data to rank` : 'No data to rank';
    }
    const head = rows.map((item) => {
      const detail = visibleDetail(item, formatDetail);
      return `${item.label} ${formatValue(item.value)}${detail ? ` (${detail})` : ''}`;
    });
    const data = `Ranked chart, ${rows.length} ${
      rows.length === 1 ? 'entry' : 'entries'
    } by value: ${head.join(', ')}`;
    return accessibilityLabel ? `${accessibilityLabel}. ${data}` : data;
  }, [accessibilityLabel, rows, formatValue, formatDetail]);

  /**
   * One colour for the whole list, not one per row.
   *
   * This used to walk `colors[index % colors.length]` by default, so a ranked
   * list came out striped. §6.4 forbids it: categorical hues mean "this is a
   * different entity", and a rank is not an entity — every row *is* the same
   * measure, and giving the top bar a different hue from the second bar claims
   * a categorical identity the data does not have. It is also unstable: the
   * colours re-flow on every re-sort, so "orange is Anthropic" for thirty
   * seconds and "orange is Meta" the moment the user changes the range. A
   * single-series ranking is slot 1 for every row. The folded `__other__`
   * tail is muted to the tertiary ink, since it is an aggregate, not an
   * entity either.
   */
  const seriesColor = color ?? theme.series[0] ?? theme.colors.accent;
  const pressablePredicate = isItemPressable ?? ((item: RankedItem) => item.key !== OTHER_KEY);

  const body = (
    <>
      {rows.map((item, index) => {
        const isOther = item.key === OTHER_KEY;
        return (
          <RankedBar
            key={item.key}
            item={item}
            max={max}
            index={index}
            color={isOther ? theme.colors.textTertiary : seriesColor}
            formatValue={formatValue}
            formatDetail={formatDetail}
            leading={leading?.(item)}
            pressable={onPressItem !== undefined && pressablePredicate(item)}
            onPress={onPressItem ? () => onPressItem(item) : undefined}
            animate={!reduceMotion && focused}
          />
        );
      })}
    </>
  );

  // Interactive rows stay individually focusable — one node each. Rows the
  // predicate excludes render as plain content inside the same list, which
  // keeps them readable without a button role they do nothing behind.
  if (onPressItem) {
    return <View style={styles.list}>{body}</View>;
  }

  return (
    <View accessible accessibilityRole="image" accessibilityLabel={summary} style={styles.list}>
      {body}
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
  leading,
  pressable,
  onPress,
  animate,
}: {
  item: RankedItem;
  max: number;
  index: number;
  color: string;
  formatValue: (value: number) => string;
  formatDetail?: (item: RankedItem) => string | undefined;
  leading?: ReactNode;
  /** This row is an actual press target (predicate + handler both present). */
  pressable: boolean;
  onPress?: () => void;
  animate: boolean;
}) {
  const theme = useTheme();
  const isOther = item.key === OTHER_KEY;
  // A zero max means every item is zero. There is no magnitude to encode, so
  // the row collapses to a compact label/value line with **no track at all** —
  // the old full-width empty pill read as a 100% bar encoding nothing, twelve
  // times over (visual#2/#18/#35). The detail (tokens/requests) is the
  // surviving signal and stays.
  const showTrack = max > 0;
  const ratio = showTrack ? Math.max(0, Math.min(1, item.value / max)) : 0;
  const progress = useSharedValue(animate ? 0 : ratio);
  // The index stagger is a first-mount entrance only: replaying it on every
  // ratio change (range/metric switch) made in-memory switches wipe in for
  // half a second precisely while the user was comparing shapes
  // (overview-usage#14). Later changes animate straight to the new ratio.
  const hasAnimatedRef = useRef(false);

  React.useEffect(() => {
    if (!animate) {
      progress.value = ratio;
      hasAnimatedRef.current = true;
      return;
    }
    if (progress.value === ratio) {
      // Animate flip (e.g. reduceMotion resolved) after the bar already sits
      // at its ratio: do not schedule a redundant withTiming.
      hasAnimatedRef.current = true;
      return;
    }
    if (!hasAnimatedRef.current) {
      hasAnimatedRef.current = true;
      progress.value = withDelay(
        index * 45,
        withTiming(ratio, { duration: 420, easing: easeOut(theme) })
      );
      return;
    }
    progress.value = withTiming(ratio, { duration: 420, easing: easeOut(theme) });
  }, [ratio, index, animate, progress, theme]);

  const fillStyle = useAnimatedStyle(() => ({
    transform: [{ scaleX: progress.value }],
  }));

  const detail = visibleDetail(item, formatDetail);
  // Column scales with Dynamic Type (clamped 1..2) so values never ellipsize.
  const fontScaleRaw = PixelRatio.getFontScale();
  const fontScale = Number.isFinite(fontScaleRaw) ? Math.min(2, Math.max(1, fontScaleRaw)) : 1;
  const valueColumnWidth = VALUE_COLUMN_WIDTH * fontScale;

  const content = (
    <>
      <View style={styles.header}>
        {leading ? <View style={styles.leading}>{leading}</View> : null}
        <Text
          variant="caption"
          tone={isOther ? 'tertiary' : 'secondary'}
          numberOfLines={1}
          style={styles.label}
        >
          {item.label}
        </Text>
        <View style={[styles.values, { width: valueColumnWidth, flexShrink: 1 }]}>
          <Text
            variant="captionStrong"
            tone={isOther ? 'tertiary' : 'primary'}
            tabular
            numberOfLines={1}
            style={styles.valueText}
          >
            {formatValue(item.value)}
          </Text>
          {detail ? (
            <Text variant="micro" tone="tertiary" tabular numberOfLines={2} style={styles.detail}>
              {detail}
            </Text>
          ) : null}
        </View>
        {pressable ? (
          <View style={styles.chevronSlot}>
            <Icon name="chevron" size={16} tone="tertiary" />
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
          {ratio > 0 ? (
            <AnimatedView
              style={[
                styles.fill,
                {
                  backgroundColor: color,
                  borderRadius: BAR_HEIGHT / 2,
                  transformOrigin: I18nManager.isRTL ? 'right center' : 'left center',
                },
                fillStyle,
              ]}
            />
          ) : null}
        </View>
      ) : null}
    </>
  );

  if (!pressable || !onPress) return content;

  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      // The share is part of the row's meaning, so it belongs in the label —
      // otherwise a screen-reader user hears the value with no context for
      // what it is a share of.
      accessibilityLabel={`${item.label}, ${formatValue(item.value)}${detail ? `, ${detail}` : ''}`}
      // 32pt of content padded to the 44pt touch/accessibility minimum the
      // house rules set. Padding rather than `hitSlop` because hitSlop enlarges
      // the touch area but not the frame a screen reader announces.
      style={({ pressed, focused }: { pressed: boolean; focused?: boolean }) => [
        styles.tappable,
        pressed ? styles.pressed : null,
        focused
          ? { outlineColor: theme.colors.accent, outlineWidth: 2, outlineStyle: 'solid' as const }
          : null,
      ]}
    >
      {content}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  list: { gap: 8 },
  header: { flexDirection: 'row', alignItems: 'flex-start', marginBottom: 6 },
  leading: { marginEnd: 8, justifyContent: 'center' },
  label: { flex: 1, marginEnd: 12 },
  // The fixed right column: value right-aligned on the first line, detail
  // under it. Width scales with the system font scale at render (see
  // RankedBar) so the label truncates against a width that never moves
  // between screens or between values at the same Dynamic Type size.
  values: { width: VALUE_COLUMN_WIDTH, flexShrink: 0, alignItems: 'flex-end' },
  valueText: { textAlign: 'right' },
  detail: { textAlign: 'right' },
  chevronSlot: { marginStart: 4, height: 18, justifyContent: 'center', flexShrink: 0 },
  track: { height: BAR_HEIGHT, width: '100%', overflow: 'hidden' },
  fill: { height: BAR_HEIGHT, width: '100%' },
  // 32pt of content (18pt caption line + 6pt margin + 8pt bar) plus 6pt above
  // and below is exactly the 44pt floor.
  tappable: { paddingVertical: 6, justifyContent: 'center' },
  pressed: { opacity: 0.6 },
});
