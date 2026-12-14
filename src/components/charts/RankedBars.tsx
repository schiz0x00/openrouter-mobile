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

import React, { memo, useCallback, useMemo, useRef, type ReactNode } from 'react';
import { I18nManager, Pressable, StyleSheet, useWindowDimensions, View } from 'react-native';
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withTiming,
} from 'react-native-reanimated';

import type { RankedItem } from '../../lib/analytics/series';
import { easeOut } from '../../theme/motion';
import { haptics, useReduceMotion, useTheme } from '../../theme/ThemeProvider';
import { useTabFocused } from '../../hooks/useTabWarm';
import { Text } from '../ui/Text';
import { RowChevron } from '../ui/Icon';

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
   * Defaults to `key !== '__other__' && key !== 'unknown'`: the synthetic
   * folded tail and the `unknown` sentinel (missing data, e.g. an unreported
   * model or provider) are not entities a caller can navigate to, so neither
   * must ever render as a button with a press state and no effect
   * (charts#7). A renamed real group (`__other__#name`) matches neither
   * check and stays pressable. A caller with stricter
   * rules (model rows only, say) passes its own predicate; non-pressable
   * rows inside an interactive list render as one grouped accessible node
   * (never a hinted pseudo-button), so they are a single screen-reader stop
   * like every pressable sibling.
   */
  isItemPressable?: (item: RankedItem) => boolean;
  /**
   * A leading slot rendered inside the row (inside the `Pressable` when the
   * row is pressable), e.g. a 20–24px `VendorLogo`. Sized by the caller;
   * this component only reserves the slot so label truncation is identical
   * with and without it. Keep the callback identity stable (`useCallback`):
   * it is part of the rows' memo equality, so a fresh arrow per render
   * reconciles every logo on every poll.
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
  /** Hint announced on pressable rows. */
  accessibilityHint?: string;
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

/**
 * Synthetic keys demoted like the folded tail: `__other__`, the key
 * `buildRanked` emits for the collapsed rest, and the producers' `'unknown'`
 * sentinel for missing data. A real group literally named `__other__` is
 * renamed upstream to `__other__#name`, which deliberately matches neither
 * check and keeps full-strength tone and pressability.
 */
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

/** Every `RankedItem` field is a string/number/boolean, so rows compare by value. */
function rankedItemEqual(a: RankedItem, b: RankedItem): boolean {
  return (
    Object.is(a.key, b.key) &&
    Object.is(a.label, b.label) &&
    Object.is(a.value, b.value) &&
    Object.is(a.share, b.share) &&
    Object.is(a.hasShare, b.hasShare) &&
    Object.is(a.requestCount, b.requestCount) &&
    Object.is(a.tokens, b.tokens)
  );
}

/**
 * Memo equality keyed on primitives, not container identities.
 *
 * A poll hands back a fresh `items` array of fresh item objects carrying the
 * same numbers; the default shallow compare would reconcile every row (and
 * every `VendorLogo`) to discover nothing changed. Comparing item fields by
 * value — and the formatter/leading/handler callbacks by identity, which
 * callers keep stable with `useCallback` keyed on the metric they format —
 * lets an unchanged poll (or a re-render for an unrelated sibling) bail out
 * of the whole list. Context reads inside the component (theme, reduced
 * motion, tab focus) are unaffected: a changed subscription still re-renders
 * a memoised component. `colors` is deliberately absent — it is accepted
 * and ignored (see the prop doc), so it must not force renders either.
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
    (prev.maxRows ?? 8) === (next.maxRows ?? 8) &&
    prev.accessibilityLabel === next.accessibilityLabel &&
    prev.accessibilityHint === next.accessibilityHint &&
    prev.color === next.color
  );
}

export const RankedBars = memo(function RankedBars({
  items,
  formatValue,
  formatDetail,
  onPressItem,
  isItemPressable,
  leading,
  maxRows = 8,
  accessibilityLabel,
  accessibilityHint,
  // `colors` is intentionally not destructured: accepted for compat and
  // ignored (see the prop comment). Destructuring it only to drop it would
  // leave a dead binding behind.
  color,
}: RankedBarsProps) {
  const theme = useTheme();
  const reduceMotion = useReduceMotion();
  const focused = useTabFocused();
  // The entrance gate reaches rows through one stable ref object, written
  // during render (the `VendorLogo`/`ToggleRow` precedent) so a row effect
  // reading it in the same commit sees the current value. Passing the gate
  // as a boolean prop instead put it in `rankedBarPropsEqual`: every tab
  // switch flipped `animate` on every row, busting each row's memo and
  // re-executing row bodies (leading logos included) to change nothing
  // visual once entrances have settled. The ref identity never changes, so
  // a focus flip re-renders only this cheap parent shell and the memoised
  // rows bail out; a row reads the gate only when its effect next runs (a
  // ratio change), which is the only moment it can matter.
  const animateRef = useRef(!reduceMotion && focused);
  animateRef.current = !reduceMotion && focused;

  const rows = useMemo(() => items.slice(0, maxRows), [items, maxRows]);
  const max = useMemo(
    () =>
      rows.reduce((m, item) => (Number.isFinite(item.value) && item.value > m ? item.value : m), 0),
    [rows]
  );

  /**
   * Built from the *rendered* rows and the caller's own formatters, so the
   * announced text can never disagree with the visible text or bypass
   * `src/lib/format`.
   *
   * The caller's `accessibilityLabel` is a prefix, not a substitute: whatever
   * it says, the summary below is appended so the node still announces what is
   * being compared and by how much.
   */
  const lastPressRef = useRef(0);
  const handlePressItem = useCallback(
    (item: RankedItem) => {
      const now = Date.now();
      if (now - lastPressRef.current < 600) return;
      lastPressRef.current = now;
      // House press language (`ListRow`/`Button`): a selection haptic on the
      // accepted press — after the double-tap lock, so a swallowed repeat
      // tap ticks nothing.
      void haptics.selection();
      onPressItem?.(item);
    },
    [onPressItem]
  );
  // Each row's visible detail is computed exactly once here and shared by
  // the summary, the reserve-detail flag and the row itself — it used to be
  // recomputed (split + regex) up to three times per row per render.
  const details = useMemo(
    () => rows.map((item) => visibleDetail(item, formatDetail)),
    [rows, formatDetail]
  );
  const summary = useMemo(() => {
    if (onPressItem) return '';
    if (rows.length === 0) {
      return accessibilityLabel ? `${accessibilityLabel}: no data to rank` : 'No data to rank';
    }
    const head = rows.map((item, index) => {
      const detail = details[index];
      return `${item.label} ${formatValue(item.value)}${detail ? ` (${detail})` : ''}`;
    });
    const data = `Ranked chart, ${rows.length} ${
      rows.length === 1 ? 'entry' : 'entries'
    } by value: ${head.join(', ')}`;
    return accessibilityLabel ? `${accessibilityLabel}. ${data}` : data;
  }, [accessibilityLabel, rows, details, formatValue, onPressItem]);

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
   * tail — and the `'unknown'` sentinel for missing data — is muted to the
   * tertiary ink, since neither is an entity.
   */
  const seriesColor = color ?? theme.series[0] ?? theme.colors.accent;
  const pressablePredicate =
    isItemPressable ?? ((item: RankedItem) => item.key !== OTHER_KEY && item.key !== 'unknown');

  // Probe only: whether *any* row renders a leading slot decides the spacer
  // rows without one reserve. The element itself is created inside the row
  // (via `renderLeading`), so a memo-bailed row never recreates — let alone
  // reconciles — a logo; only this throwaway null-check touches it here.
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
      {rows.map((item, index) => {
        const isOther = item.key === OTHER_KEY || item.key === 'unknown';
        return (
          <RankedBar
            key={item.key}
            item={item}
            max={max}
            index={index}
            color={isOther ? theme.colors.textTertiary : seriesColor}
            formatValue={formatValue}
            detail={details[index]}
            renderLeading={leading}
            reserveLeading={hasLeading}
            reserveChevron={onPressItem !== undefined}
            reserveDetail={reserveDetail}
            interactive={onPressItem !== undefined}
            accessibilityHint={accessibilityHint}
            pressable={onPressItem !== undefined && pressablePredicate(item)}
            onPressItem={handlePressItem}
            animateRef={animateRef}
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
}, rankedBarsPropsEqual);

interface RankedBarOwnProps {
  item: RankedItem;
  max: number;
  index: number;
  color: string;
  formatValue: (value: number) => string;
  /** Precomputed by the parent (shared with the a11y summary) — see `details`. */
  detail?: string;
  /**
   * The caller's leading renderer, by identity. Invoked here, inside the
   * memoised row, rather than in the parent: a parent-created element is a
   * fresh object on every render and would defeat this leaf's memo (and
   * reconcile every logo) even when nothing it depends on changed.
   */
  renderLeading?: (item: RankedItem) => ReactNode;
  reserveLeading?: boolean;
  reserveChevron?: boolean;
  reserveDetail?: boolean;
  interactive?: boolean;
  accessibilityHint?: string;
  pressable: boolean;
  /** The parent's single stable, press-locked handler — no per-row closure. */
  onPressItem?: (item: RankedItem) => void;
  /**
   * The parent's stable entrance-gate ref (`!reduceMotion && focused`),
   * read inside the row effect — never compared in the memo equality and
   * never a render input, so a focus flip cannot bust the row memo. The
   * single exception is the mount-time shared-value seed, which reads it
   * once, before the row's first commit exists.
   */
  animateRef: { readonly current: boolean };
}

/**
 * Leaf equality on primitives (see `rankedBarsPropsEqual`): the `item`
 * object and everything derived from it may be re-created by a poll, so
 * rows compare field-by-field and the leading slot by its renderer's
 * identity. A `true` here means the visible row — label, value, detail,
 * bar ratio inputs, leading logo — is identical, so skipping the render
 * cannot stale anything. Font scale is deliberately absent: the leaf's
 * `useWindowDimensions` subscription re-renders it on a Dynamic Type
 * change past this equality, which is exactly how the value column
 * refreshes mid-session.
 */
function rankedBarPropsEqual(prev: RankedBarOwnProps, next: RankedBarOwnProps): boolean {
  // `animateRef` is deliberately absent: it is one stable object for the
  // list's whole life, so comparing it could only ever say "equal" — and
  // the boolean gate it replaced flipped on every tab switch, which is
  // exactly what busting announced. An equality that cannot vary is not
  // an equality.
  return (
    rankedItemEqual(prev.item, next.item) &&
    Object.is(prev.max, next.max) &&
    prev.index === next.index &&
    prev.color === next.color &&
    prev.formatValue === next.formatValue &&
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
  max,
  index,
  color,
  formatValue,
  detail,
  renderLeading,
  reserveLeading,
  reserveChevron,
  reserveDetail,
  interactive,
  accessibilityHint,
  pressable,
  onPressItem,
  animateRef,
}: RankedBarOwnProps) {
  const theme = useTheme();
  const isOther = item.key === OTHER_KEY || item.key === 'unknown';
  // A zero max means every item is zero. There is no magnitude to encode, so
  // the row collapses to a compact label/value line with **no track at all** —
  // the old full-width empty pill read as a 100% bar encoding nothing, twelve
  // times over (visual#2/#18/#35). The detail (tokens/requests) is the
  // surviving signal and stays.
  const showTrack = max > 0;
  const ratio =
    showTrack && Number.isFinite(item.value) && Number.isFinite(max) && max > 0
      ? Math.max(0, Math.min(1, item.value / max))
      : 0;
  const progress = useSharedValue(animateRef.current ? 0 : ratio);
  // The index stagger is a first-mount entrance only: replaying it on every
  // ratio change (range/metric switch) made in-memory switches wipe in for
  // half a second precisely while the user was comparing shapes
  // (overview-usage#14). Later changes animate straight to the new ratio.
  const hasAnimatedRef = useRef(false);

  React.useEffect(() => {
    const animate = animateRef.current;
    if (!animate) {
      progress.value = ratio;
      hasAnimatedRef.current = true;
      return;
    }
    if (progress.value === ratio) {
      // The bar already sits at its ratio — but a delayed entrance armed at
      // mount may still be pending behind `progress.value` (it reads the
      // pre-delay value, which is exactly why this branch was taken).
      // Assigning the current ratio cancels that pending/delayed animation;
      // returning without it let the stale mount-ratio timing fire anyway,
      // painting the old magnitude beside the new label until the next
      // ratio change.
      progress.value = ratio;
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
  }, [ratio, index, animateRef, progress, theme]);

  const fillStyle = useAnimatedStyle(() => ({
    transform: [{ scaleX: progress.value }],
  }));

  // The value column scales with Dynamic Type only up to ~1.3 (the same cap
  // the chart axes use). Scaling it the full 2x grew it to 168pt and starved
  // the label to a few characters on a 360pt phone. The label instead always
  // gets two lines (middle-ellipsised only after that), so a long slug such
  // as `anthropic/claude-…` shows its author and its tail at any Dynamic
  // Type size instead of being permanently ellipsised into the single line
  // a 360dp row and the scaled value column left it. Short labels still
  // occupy one line — `numberOfLines` is a cap, not a height. The scale is
  // read through `useWindowDimensions`, not a one-shot `PixelRatio` read:
  // the hook subscription inside this memoised leaf forces its own
  // re-render on a Dynamic Type change, past `rankedBarPropsEqual`.
  const { fontScale: fontScaleRaw } = useWindowDimensions();
  const fontScale = Number.isFinite(fontScaleRaw) ? Math.min(2, Math.max(1, fontScaleRaw)) : 1;
  const valueColumnWidth = VALUE_COLUMN_WIDTH * Math.min(1.3, fontScale);
  const leadingNode = renderLeading?.(item);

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
          style={styles.label}
        >
          {item.label}
        </Text>
        <View
          style={[
            styles.values,
            {
              width: valueColumnWidth,
              flexShrink: 1,
              // Reserve one detail line (value 18pt + detail 14pt at 1x,
              // scaled with Dynamic Type) on every row when any row shows a
              // detail, so bar tracks share one vertical rhythm grid instead
              // of staggering by whichever rows happen to carry a detail.
              minHeight: reserveDetail ? Math.round(32 * fontScale) : undefined,
            },
          ]}
        >
          {/* The value may wrap to two lines (the reserved `minHeight`
              above already scales to hold value+detail at full Dynamic
              Type, and a wrapped value grows the column past that floor):
              a long figure — a revalued request count, a large exact
              amount — must never tail-ellipsise into a wrong primary
              number. The 1.3 glyph cap matches the column-width cap, so
              the pair grows together instead of glyphs outrunning width. */}
          <Text
            variant="captionStrong"
            tone={isOther ? 'tertiary' : 'primary'}
            tabular
            numberOfLines={2}
            maxFontSizeMultiplier={1.3}
            style={styles.valueText}
          >
            {formatValue(item.value)}
          </Text>
          {detail ? (
            <Text
              variant="micro"
              tone="tertiary"
              tabular
              numberOfLines={1}
              ellipsizeMode="middle"
              maxFontSizeMultiplier={1.3}
              style={styles.detail}
            >
              {detail}
            </Text>
          ) : null}
        </View>
        {pressable ? (
          <View style={styles.chevronSlot}>
            <RowChevron size={16} tone="tertiary" />
          </View>
        ) : reserveChevron ? (
          <View style={styles.chevronSlot} />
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
    </View>
  );

  if (!pressable || !onPressItem) {
    if (interactive) {
      // One grouped stop with the same composed label a pressable row uses —
      // never a hinted pseudo-button: this row activates nothing.
      return (
        <View
          accessible
          accessibilityLabel={`${item.label}, ${formatValue(item.value)}${detail ? `, ${detail}` : ''}`}
        >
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
      // The share is part of the row's meaning, so it belongs in the label —
      // otherwise a screen-reader user hears the value with no context for
      // what it is a share of.
      accessibilityLabel={`${item.label}, ${formatValue(item.value)}${detail ? `, ${detail}` : ''}`}
      // The shared row content carries the vertical padding (so pressable
      // and inert rows keep one rhythm); `minHeight: 44` backstops the house
      // touch floor for the trackless all-zero case where the content alone
      // is only ~36pt. Min-height rather than `hitSlop`, because hitSlop
      // enlarges the touch area but not the frame a screen reader announces.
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
        // House press language (`ListRow`/`Button`): pressed and web-hover
        // fill `surfacePressed` rather than dimming the whole row to 0.6
        // opacity — opacity washed the secondary label to ~2.9:1 during
        // the press, under AA. A fill communicates press without touching
        // any text colour.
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
  // Shared by pressable and inert rows alike: 32pt of content (18pt caption
  // line + 6pt margin + 8pt bar) plus 6pt above and below is exactly the 44pt
  // floor, and row pitch no longer depends on whether a row is navigable.
  rowContent: { paddingVertical: 6 },
  leadingSpacer: { width: 20, marginEnd: 8 },
  tappable: { justifyContent: 'center', minHeight: 44 },
});
