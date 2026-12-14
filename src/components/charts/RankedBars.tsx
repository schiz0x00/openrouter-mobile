/**
 * Ranked horizontal bars.
 *
 * The right form for "top N by X": the category label is longer than any sane
 * x-axis, so putting it beside the bar and letting the bar encode only the
 * *magnitude* reads faster than a vertical chart with rotated labels. Bars are
 * sorted descending and normalised to the largest magnitude, not to the
 * total, so the largest-|value| bar is always full width and the comparison
 * is between items (a negative refund/credit row fills its magnitude in
 * the series colour at reduced opacity against the same scale — flat
 * tertiary ink is reserved for the folded/unknown rows, so the two
 * meanings never share a fill).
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

import React, { memo, useCallback, useMemo, useRef, useState, type ReactNode } from 'react';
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
   * Reserve the leading slot on every row even when no row renders one.
   * The probe (`hasLeading`) already reserves whenever *any* row has a
   * leading node; this forces the reservation unconditionally so a caller
   * whose leading slot is per-row (some rows with a logo, some without —
   * or none at all on this render) can keep label truncation identical
   * across rows and across renders without a spacer `leading` callback
   * (spill #6). Compared in `rankedBarsPropsEqual` like every other prop.
   */
  reserveLeading?: boolean;
  /**
   * Caps how many rows render. Items beyond the cap are **dropped, not folded
   * into an "N more" bucket** — this component has no knowledge of the
   * producer's `limit`, so it cannot tell a pre-collapsed tail from an
   * accidental overflow, and re-wrapping a collapsed `__other__` item would
   * produce a second bucket labelled "1 more" carrying the same value.
   *
   * A caller using `buildRanked({ limit, collapseRest: true })` must therefore
   * pass `limit + 1`, so the trailing `__other__` row survives.
   *
   * Sanitised with the same semantics as `buildRanked`'s limit
   * (`sanitizeLimit` in `lib/analytics/series`): `undefined` means the
   * default of 8, `NaN`/`+Infinity` mean unbounded, negatives behave as
   * `0`, and fractions truncate toward zero — see
   * {@link effectiveRankedMaxRows}. Raw `Array.slice` semantics are never
   * exposed: `slice(0, -1)` would silently drop the tail row instead of
   * showing none, and `slice(0, NaN)` would empty the list while items
   * exist.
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
   * A single colour for every bar. Falls back to series slot 1.
   *
   * Kept as an explicit prop because the single-series case is the default and
   * a caller overriding it should not have to know that.
   */
  color?: string;
  /**
   * What the rows are ranked by, for the generated summary. Most callers
   * rank by spend (the default), but a caller that re-values an all-zero
   * spend ranking to tokens/requests must pass that metric here: the
   * summary is built from the rendered values alone and cannot tell a
   * tokens figure from a spend figure, so it would otherwise announce
   * "by spend" (previously: the metric-free "by value") over rows the
   * visible caption correctly calls token-ranked.
   */
  rankedBy?: RankedByMetric;
  /**
   * Visible caption rendered when there are no rows to show, in both the
   * interactive and grouped branches. Defaults to `'No data to rank'`
   * (the same words the grouped summary speaks), so a sighted reader gets
   * the placeholder a screen-reader user already had instead of a
   * zero-height blank that collapses the section.
   */
  emptyLabel?: string;
}

/** The metric a ranking can be ordered by, as named in the spoken summary. */
export type RankedByMetric = 'spend' | 'tokens' | 'requests';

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

/** The donut's folded-tail sentinel; the same aggregate under its other name. */
const REST_KEY = '__rest__';

/**
 * Folded-tail keys, excluded from the summary's entry count: an aggregate
 * is not an entry (the donut stopped counting its fold in "Spend by N
 * categories" for the same reason). Exact matches only — a renamed real
 * group (`__other__#name`) counts as the entry it is, and `'unknown'`
 * keeps its place in the count like the donut's neutral slices do.
 */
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
 * The row cap after sanitising `maxRows`, mirroring `sanitizeLimit` in
 * `lib/analytics/series` with this component's default basis: `undefined`
 * means the default of 8, `NaN` and `+Infinity` mean unbounded, negatives
 * (including `-Infinity`) behave as `0`, and fractions truncate toward
 * zero. The result is what `items.slice(0, …)` receives, so no caller
 * value can slice backwards (dropping the tail row) or empty the list
 * while items exist.
 */
export function effectiveRankedMaxRows(maxRows: number | undefined): number {
  if (maxRows === undefined) return 8;
  if (Number.isNaN(maxRows) || maxRows === Number.POSITIVE_INFINITY) {
    return Number.POSITIVE_INFINITY;
  }
  return Math.max(0, Math.trunc(maxRows));
}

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
    Object.is(a.tokens, b.tokens) &&
    Object.is(a.hasTokens, b.hasTokens) &&
    // `totalTokens` decides whether a token total may be shown at all
    // (`null` = no total, `0` = a measured zero) — a poll that flips only
    // this field (tokens still 0, hasTokens still false) must re-render
    // any `formatDetail` gating on it, exactly like `hasTokens` above.
    Object.is(a.totalTokens, b.totalTokens)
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
 * a memoised component.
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
    prev.reserveLeading === next.reserveLeading &&
    // Sanitised comparison: equivalent raw caps (`undefined`/`8`, `NaN`/
    // `+Infinity`, `-1`/`0`, `2.9`/`2`) render identically, so they must
    // not bust the memo chasing a difference nobody can see.
    effectiveRankedMaxRows(prev.maxRows) === effectiveRankedMaxRows(next.maxRows) &&
    prev.accessibilityLabel === next.accessibilityLabel &&
    prev.accessibilityHint === next.accessibilityHint &&
    prev.color === next.color &&
    prev.rankedBy === next.rankedBy &&
    prev.emptyLabel === next.emptyLabel
  );
}

export const RankedBars = memo(function RankedBars({
  items,
  formatValue,
  formatDetail,
  onPressItem,
  isItemPressable,
  leading,
  reserveLeading,
  maxRows,
  accessibilityLabel,
  accessibilityHint,
  color,
  rankedBy = 'spend',
  emptyLabel,
}: RankedBarsProps) {
  const theme = useTheme();
  const reduceMotion = useReduceMotion();
  const focused = useTabFocused();
  // The one font-scale subscription for the whole list (see
  // `useChartFontScale`): a Dynamic Type change re-renders this cheap
  // parent shell and passes the new clamped primitive to the rows, whose
  // memo equality keys on it; a width-only dimension change never reaches
  // here at all.
  const fontScale = useChartFontScale();
  // The entrance gate reaches rows as a boolean prop that
  // `rankedBarPropsEqual` deliberately ignores: every tab switch flips
  // it, and comparing it would bust each row's memo and re-execute row
  // bodies (leading logos included) to change nothing visual once
  // entrances have settled. Excluded from the equality, a focus flip
  // re-renders only this cheap parent shell and the memoised rows bail
  // out; a row reads the gate only when it next renders for a real
  // reason (a ratio change) — in its mount seed and in the effect that
  // runs for that change — which is the only moment it can matter. (An
  // earlier form passed the gate through a ref written during render;
  // the prop-plus-ignored-equality form carries identical semantics
  // without ref access during render.)
  const animate = !reduceMotion && focused;

  const rowCap = effectiveRankedMaxRows(maxRows);
  const rows = useMemo(() => items.slice(0, rowCap), [items, rowCap]);
  // Normalisation scale is the largest *magnitude*, not the largest
  // value: a negative (refund/credit-adjustment) row encodes |value|
  // against the same scale as every positive row, so an all-negative
  // window keeps its tracks and relative magnitudes instead of
  // collapsing to trackless rows, and a -$50 row can never draw
  // pixel-identical to a true $0.
  const scale = useMemo(
    () =>
      rows.reduce((m, item) => {
        if (!Number.isFinite(item.value)) return m;
        const magnitude = Math.abs(item.value);
        return magnitude > m ? magnitude : m;
      }, 0),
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
  // Each row's formatted value likewise computed exactly once here and
  // shared by the summary and the row itself — the row used to format
  // again for its visible text and a third time for its accessibility
  // label (~45 rows × 2–3 Intl formats per landing on a low-end phone).
  const formattedValues = useMemo(
    () => rows.map((item) => formatValue(item.value)),
    [rows, formatValue]
  );
  const emptyCaptionText = emptyLabel ?? 'No data to rank';
  const summary = useMemo(() => {
    if (onPressItem) return '';
    if (rows.length === 0) {
      if (!accessibilityLabel) return emptyCaptionText;
      const lowered = `${emptyCaptionText.charAt(0).toLowerCase()}${emptyCaptionText.slice(1)}`;
      return `${accessibilityLabel}: ${lowered}`;
    }
    const head = rows.map((item, index) => {
      const detail = details[index];
      return `${item.label} ${formattedValues[index]}${detail ? ` (${detail})` : ''}`;
    });
    // The folded aggregate is not an entry (mirroring the donut): count
    // only named rows and name the fold separately, so six models plus an
    // "Other · 6 more" announces six entries plus the fold — neither five
    // nor twelve. The fold's own row still appears in `head` above with
    // its value, so no spend is dropped from the announcement.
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
  }, [accessibilityLabel, rows, details, formattedValues, onPressItem, rankedBy, emptyCaptionText]);

  /**
   * One colour for the whole list, not one per row. §6.4 forbids categorical
   * hues by rank: hues mean "this is a different entity", and a rank is not
   * an entity — every row *is* the same measure, and giving the top bar a
   * different hue from the second bar claims a categorical identity the
   * data does not have. Per-rank hues would also be unstable: they re-flow
   * on every re-sort, so "orange is Anthropic" for thirty seconds and
   * "orange is Meta" the moment the user changes the range. A single-series
   * ranking is slot 1 for every row. The folded `__other__` tail — and the
   * `'unknown'` sentinel for missing data — is muted to the tertiary ink,
   * since neither is an entity.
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
      {rows.length === 0 && emptyCaptionText ? (
        // Visible empty caption in both branches (like the donut's "No
        // spend"): the grouped summary already speaks these words, and a
        // sighted reader previously got a zero-height blank with a layout
        // jump instead. Inside the grouped accessible container the text
        // stays presentational, so it is still announced only once.
        <Text variant="caption" tone="tertiary" style={styles.emptyCaption}>
          {emptyCaptionText}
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
            reserveLeading={reserveLeading || hasLeading}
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
  /** Largest finite magnitude across the rendered rows (see `scale` above). */
  scale: number;
  /**
   * The clamped `[1, 2]` Dynamic Type scale, subscribed once by the parent
   * (`useChartFontScale`) and passed down as a primitive — never read
   * per-row from `useWindowDimensions`, so a width-only dimension change
   * cannot re-render rows whose geometry does not depend on width.
   */
  fontScale: number;
  index: number;
  color: string;
  /**
   * Precomputed by the parent (shared with the a11y summary) so the row
   * formats its value zero times: the visible text and both accessibility
   * labels reuse this one string instead of re-running the Intl formatter.
   */
  formattedValue: string;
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
  /**
   * The entrance gate at the parent's *current* render
   * (`!reduceMotion && focused`). Deliberately excluded from the memo
   * equality: a focus flip alone must not re-render rows. But it is
   * read on any render the row does take (a ratio change): while the
   * gate is closed no animation runs for the new target, so the fill
   * is settled by definition and renders static immediately instead of
   * mounting an `Animated.View` nobody will ever animate; while it is
   * open the row's effect animates and its completion callback settles
   * the fill. The mount-time shared-value seed is the one other read.
   */
  animate: boolean;
  interactive?: boolean;
  accessibilityHint?: string;
  pressable: boolean;
  /** The parent's single stable, press-locked handler — no per-row closure. */
  onPressItem?: (item: RankedItem) => void;
}

/**
 * Leaf equality on primitives (see `rankedBarsPropsEqual`): the `item`
 * object and everything derived from it may be re-created by a poll, so
 * rows compare field-by-field and the leading slot by its renderer's
 * identity. A `true` here means the visible row — label, value, detail,
 * bar ratio inputs, leading logo — is identical, so skipping the render
 * cannot stale anything. Font scale is a compared primitive: the parent's
 * single shared-store subscription re-renders the list shell on a Dynamic
 * Type change (and only then — width-only changes notify nobody), and the
 * new value reaches the row through this equality, which is exactly how
 * the value column and the label reserve refresh mid-session.
 */
function rankedBarPropsEqual(prev: RankedBarOwnProps, next: RankedBarOwnProps): boolean {
  // `animate` is deliberately absent: the entrance gate flips on every
  // tab switch, and comparing it would bust every row's memo to change
  // nothing visual once entrances have settled. A row reads the gate
  // only on renders it takes for other reasons (see the prop doc).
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
  // A zero scale means every item is zero. There is no magnitude to encode, so
  // the row collapses to a compact label/value line with **no track at all** —
  // the old full-width empty pill read as a 100% bar encoding nothing, twelve
  // times over (visual#2/#18/#35). The detail (tokens/requests) is the
  // surviving signal and stays.
  const showTrack = scale > 0;
  // Magnitude ratio against the largest |value| in the list: a negative
  // (refund/credit-adjustment) row fills |value|/scale of its track —
  // never clamped to the empty track a true zero draws — and an
  // all-negative window keeps every track.
  const magnitudeRatio =
    showTrack && Number.isFinite(item.value) && Number.isFinite(scale)
      ? Math.min(1, Math.abs(item.value) / scale)
      : 0;
  // Negatives keep the series colour at a contrast-floored reduced
  // opacity (the sign is in the formatted value); flat tertiary is the
  // folded/unknown rows' `color` from the parent, so a refund can no
  // longer read as the aggregate. An `isOther` negative keeps its flat
  // tertiary fill. The reduction is computed per colour/track pair by
  // `negativeFillOpacityForTrack` (`rankedNegativeFill`): a flat 0.45 in
  // light blended the chartreuse slot to 1.71:1 against the track —
  // indistinguishable from an empty track on a cheap panel in daylight —
  // voiding the palette's pinned >= 3:1 series-fill floor for exactly the
  // refund rows. The helper steps up from the 0.45 design floor only as
  // far as that floor requires (dark slot 1 stays at 0.45; light ~0.86).
  const fillOpacity =
    !isOther && Number.isFinite(item.value) && item.value < 0
      ? negativeFillOpacityForTrack(color, theme.colors.track)
      : undefined;
  const fillColor = color;
  const progress = useSharedValue(animate ? 0 : magnitudeRatio);
  // Settled = the entrance/ratio animation has finished for this exact
  // target (`settledRatio`, set only from the animation completion
  // callback below), or no animation is running at all (`!animate`:
  // Reduce Motion / blurred tab — the effect then snaps straight to the
  // ratio). A settled row renders a plain `View` fill with the static
  // scaleX and keeps no `Animated.View` mounted for its whole life —
  // every row sits in an always-mounted tab, so the animated fill's
  // native node and full-width GPU layer would otherwise be retained
  // ~9 rows per list for an animation that can only ever run again if
  // the ratio changes (a new target ≠ `settledRatio` reopens the
  // animated fill). The shared value and hooks stay in the row: both
  // fills are `View`s, only the style/animation differs, and hook order
  // is preserved across the swap.
  const [settledRatio, setSettledRatio] = useState<number | null>(null);
  const fillSettled = !animate || settledRatio === magnitudeRatio;
  // The index stagger is a first-mount entrance only: replaying it on every
  // ratio change (range/metric switch) made in-memory switches wipe in for
  // half a second precisely while the user was comparing shapes
  // (overview-usage#14). Later changes animate straight to the new ratio.
  const hasAnimatedRef = useRef(false);

  React.useEffect(() => {
    if (!animate) {
      // No animation will ever run for this target, and the derived
      // `fillSettled` already reads true on this render (`!animate`):
      // the row renders the plain static fill, not a permanent
      // `Animated.View` parked at its final value.
      progress.value = magnitudeRatio;
      hasAnimatedRef.current = true;
      return;
    }
    if (progress.value === magnitudeRatio) {
      // The bar already sits at its ratio — but a delayed entrance armed at
      // mount may still be pending behind `progress.value` (it reads the
      // pre-delay value, which is exactly why this branch was taken).
      // Assigning the current ratio cancels that pending/delayed animation;
      // returning without it let the stale mount-ratio timing fire anyway,
      // painting the old magnitude beside the new label until the next
      // ratio change.
      progress.value = magnitudeRatio;
      hasAnimatedRef.current = true;
      // The pending animation this assignment just cancelled was the
      // only thing that could have settled this target, and none will
      // run now — settle it (scheduled, like the completion callback,
      // so no state write lands synchronously in the effect).
      scheduleOnRN(setSettledRatio, magnitudeRatio);
      return;
    }
    // Completion settles the row into its static plain-`View` fill (see
    // `settledRatio` above). A cancelled/superseded timing reports
    // `finished: false` and must not settle the *new* target behind its
    // back, so the flag flips only on a genuine finish, scheduled back
    // onto the JS thread like the Donut/TimeSeries entrances.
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

  // The value column scales with Dynamic Type only up to ~1.3 (the same cap
  // the chart axes use). Scaling it the full 2x grew it to 168pt and starved
  // the label to a few characters on a 360pt phone. The label instead always
  // gets two lines (middle-ellipsised only after that), so a long slug such
  // as `anthropic/claude-…` shows its author and its tail at any Dynamic
  // Type size instead of being permanently ellipsised into the single line
  // a 360dp row and the scaled value column left it. Short labels still
  // occupy one line — `numberOfLines` is a cap, not a height — but the
  // two-line height is *reserved* on every row (see `labelMinHeight`
  // below), so a row whose label wraps cannot push its bar track below
  // the shared rhythm grid the other rows sit on. `fontScale` is the
  // parent's single shared-store read (`useChartFontScale`), already
  // clamped to `[1, 2]`; no per-row dimension subscription lives here.
  const valueColumnWidth = VALUE_COLUMN_WIDTH * Math.min(1.3, fontScale);
  // Two caption lines at the label's effective (1.3-capped, matching its
  // `maxFontSizeMultiplier` below) scale — reserving at the uncapped
  // scale would over-reserve past the glyph cap, reserving one line
  // staggers tracks by label length (a wrapped `meta-llama/…` slug sat
  // its track a full line below an unwrapped `openai/gpt-5`).
  const labelMinHeight = Math.round(2 * theme.type.caption.lineHeight * Math.min(1.3, fontScale));
  // The chevron slot is centred on the label's *first* line, so its height
  // is that line at the same capped (1.3x) scale — the donut legend's
  // `legendFirstLineHeight` fix, mirrored here. The old hard-coded 18pt
  // slot never grew, so at larger Dynamic Type the chevron centre stayed
  // at 9pt while the first label line's centre moved to ~11–12pt and
  // every pressable row's chevron sat visibly high. Inline because the
  // static StyleSheet cannot read the font scale; at 1x this is exactly
  // 18, so the row pitch / 44pt-floor arithmetic below is unchanged.
  const chevronSlotHeight = Math.round(theme.type.caption.lineHeight * Math.min(1.3, fontScale));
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
              // Reserve one detail line (value 18pt + detail 14pt at 1x,
              // scaled with Dynamic Type up to the same 1.3 glyph cap as
              // the column width and `labelMinHeight` — uncapped, this
              // reserved 64pt at 2.0x for ~41.6pt of capped glyphs, a
              // phantom blank under every detail row) on every row when
              // any row shows a detail, so bar tracks share one vertical
              // rhythm grid instead of staggering by whichever rows happen
              // to carry a detail. A value that wraps to two lines still
              // grows the column past this floor naturally.
              minHeight: reserveDetail ? Math.round(32 * Math.min(1.3, fontScale)) : undefined,
            },
          ]}
        >
          {/* The value may wrap to two lines (the reserved `minHeight`
              above already scales to hold value+detail at the capped
              Dynamic Type, and a wrapped value grows the column past that floor):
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
            {formattedValue}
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
          <View style={[styles.chevronSlot, { height: chevronSlotHeight }]}>
            <RowChevron size={16} tone="tertiary" />
          </View>
        ) : reserveChevron ? (
          <View style={[styles.chevronSlot, { height: chevronSlotHeight }]} />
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
              // Settled: a plain `View` at the final magnitude — no
              // animated node or GPU layer retained for the row's life.
              <View
                style={[
                  styles.fill,
                  {
                    backgroundColor: fillColor,
                    opacity: fillOpacity,
                    borderRadius: BAR_HEIGHT / 2,
                    transformOrigin: I18nManager.isRTL ? 'right center' : 'left center',
                    transform: [{ scaleX: magnitudeRatio }],
                  },
                ]}
              />
            ) : (
              <AnimatedView
                style={[
                  styles.fill,
                  {
                    backgroundColor: fillColor,
                    opacity: fillOpacity,
                    borderRadius: BAR_HEIGHT / 2,
                    transformOrigin: I18nManager.isRTL ? 'right center' : 'left center',
                  },
                  fillStyle,
                ]}
              />
            )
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
          accessibilityLabel={`${item.label}, ${formattedValue}${detail ? `, ${detail}` : ''}`}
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
      accessibilityLabel={`${item.label}, ${formattedValue}${detail ? `, ${detail}` : ''}`}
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
  // The visible empty caption: row-content rhythm (6pt above/below) so the
  // placeholder takes a row's place instead of collapsing the list to 0.
  emptyCaption: { paddingVertical: 6 },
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
  // Height is an inline override (`chevronSlotHeight` in RankedBar): the
  // slot centres on the label's first line at the capped Dynamic Type
  // scale, which a static stylesheet cannot read.
  chevronSlot: { marginStart: 4, justifyContent: 'center', flexShrink: 0 },
  track: { height: BAR_HEIGHT, width: '100%', overflow: 'hidden' },
  fill: { height: BAR_HEIGHT, width: '100%' },
  // Shared by pressable and inert rows alike: 32pt of content (18pt caption
  // line + 6pt margin + 8pt bar) plus 6pt above and below is exactly the 44pt
  // floor, and row pitch no longer depends on whether a row is navigable.
  rowContent: { paddingVertical: 6 },
  leadingSpacer: { width: 20, marginEnd: 8 },
  tappable: { justifyContent: 'center', minHeight: 44 },
});
