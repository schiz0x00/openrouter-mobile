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
   * Categorical override, for a caller that genuinely has a series *identity*
   * per row — a per-provider donut fed by the same rows, say. Cycles by
   * position, so it is only correct when the caller has already decided the
   * order is fixed.
   *
   * The default is deliberately **not** this: see the colour note below.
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

/** Enough rows to name the shape of the chart without reciting a paragraph. */
const SUMMARY_ROWS = 3;

export function RankedBars({
  items,
  formatValue,
  formatDetail,
  onPressItem,
  maxRows = 8,
  accessibilityLabel,
  colors,
  color,
}: RankedBarsProps) {
  const theme = useTheme();
  const reduceMotion = useReduceMotion();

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
    const head = rows.slice(0, SUMMARY_ROWS).map((item) => {
      const detail = formatDetail?.(item);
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
   * single-series ranking is slot 1 for every row, and a caller that does have
   * real categorical identity passes `colors` explicitly.
   */
  const seriesColor = color ?? theme.series[0] ?? theme.colors.accent;
  // Cycled only when a caller explicitly asked for a categorical palette, and
  // guarded because `colors` may be shorter than `rows` — a six-row list with a
  // three-colour palette falls back to the single-series colour rather than
  // rendering `undefined` into a `backgroundColor`.
  const categorical = (index: number) => colors?.[index % colors.length] ?? seriesColor;

  const body = (
    <>
      {rows.map((item, index) => (
        <RankedBar
          key={item.key}
          item={item}
          max={max}
          index={index}
          color={colors ? categorical(index) : seriesColor}
          formatValue={formatValue}
          formatDetail={formatDetail}
          onPress={onPressItem ? () => onPressItem(item) : undefined}
          animate={!reduceMotion}
        />
      ))}
    </>
  );

  // Interactive rows stay individually focusable — one node each.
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
            <Text variant="micro" tone="tertiary" tabular style={styles.detail}>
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
      // The share is part of the row's meaning, so it belongs in the label —
      // otherwise a screen-reader user hears the value with no context for
      // what it is a share of.
      accessibilityLabel={`${item.label}, ${formatValue(item.value)}${detail ? `, ${detail}` : ''}`}
      // 32pt of content padded to the 44pt touch/accessibility minimum the
      // house rules set. Padding rather than `hitSlop` because hitSlop enlarges
      // the touch area but not the frame a screen reader announces.
      style={({ pressed }) => [styles.tappable, pressed ? styles.pressed : null]}
    >
      {content}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  list: { gap: 8 },
  header: { flexDirection: 'row', alignItems: 'baseline', marginBottom: 6 },
  label: { flex: 1, marginRight: 12 },
  values: { flexDirection: 'row', alignItems: 'baseline' },
  detail: { marginLeft: 6 },
  track: { height: BAR_HEIGHT, width: '100%', overflow: 'hidden' },
  fill: { height: BAR_HEIGHT },
  // 32pt of content (18pt caption line + 6pt margin + 8pt bar) plus 6pt above
  // and below is exactly the 44pt floor.
  tappable: { paddingVertical: 6, justifyContent: 'center' },
  pressed: { opacity: 0.6 },
});
