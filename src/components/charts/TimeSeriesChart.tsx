/**
 * Time-series chart: area + line, gridlines, x labels, and a scrubber.
 *
 * Performance contract, because this is the one chart that redraws on every
 * pull-to-refresh and animates on every pan:
 *
 *   - The path, its gradient fill and the gridlines are static per data
 *     change, so they are plain `Path`/`Line` elements, never animated ones.
 *   - The draw-on reveal clips a *sibling* `Svg` through a native
 *     `ClipPath` whose rect width is driven by `useAnimatedProps` — a
 *     stationary left-to-right wipe on the UI thread. (Animating the overlay
 *     container's width would force Yoga layout of the chart subtree per
 *     frame; a translateX would slide the tail in first.) The fill
 *     gradient is defined inside the overlay's own `Svg` because a
 *     `fill="url(#id)"` reference resolves within one SVG document — and
 *     its id (like the reveal clip's) is scoped per chart instance from
 *     `useId`, because on web that resolution is document-global and two
 *     simultaneously mounted charts (Overview + Usage behind native tabs)
 *     would otherwise paint from whichever `tsFill` registered first. The
 *     overlay is the *bottom* layer: the base `Svg` (gridlines, crosshair,
 *     handle) renders after it, so the scrub affordances are never painted
 *     under the reveal's gradient. The overlay is *temporary*: when the
 *     reveal settles it unmounts and the base Svg draws area+line itself, so
 *     a mounted chart never stacks two full-size Svg surfaces (charts#12).
 *   - Scrub re-renders only the readout: the static plot, reveal overlay and
 *     tick axis are `React.memo` leaves keyed on geometry/theme primitives,
 *     and the crosshair/handle animated props live inside the memoised plot
 *     reading shared values on the UI thread (charts#0/#11).
 *   - The scrubber runs entirely on the UI thread. The pan gesture writes a
 *     shared value; the crosshair and handle read it through
 *     `useAnimatedProps` (SVG attributes, not `style`, which react-native-svg
 *     does not accept animated), snapped to the nearest data point. Only the
 *     *text* readout — which cannot live on the UI thread — bridges back, and
 *     it bridges the nearest bucket *index* rather than a coordinate, so the
 *     JS side does one lookup.
 *   - When Reduce Motion is on there is no draw-on and no handle pulse; the
 *     chart simply appears, fully drawn.
 *
 * Accessibility is split, deliberately: a static summary node (`image` role,
 * the chart's total/peak sentence) sits beside the plot, and the plot itself
 * is an `adjustable` control stepping bucket by bucket — the scrubber must
 * not be gesture-only (a11y-platform#0).
 */

import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  Platform,
  StyleSheet,
  View,
  type GestureResponderEvent,
  type LayoutChangeEvent,
  type ViewProps,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  useAnimatedProps,
  useSharedValue,
  withDelay,
  withTiming,
} from 'react-native-reanimated';
import Svg, {
  Circle,
  ClipPath,
  Defs,
  G,
  Line,
  LinearGradient,
  Path,
  Rect,
  Stop,
  Text as SvgText,
} from 'react-native-svg';
import { scheduleOnRN } from 'react-native-worklets';

import {
  formatBucketLabel,
  formatBucketReadout,
  formatHourAxisLabel,
} from '../../lib/format/dates';
import {
  formatMoney,
  formatMoneyAxis,
  formatTickValue,
  formatTokens,
  saturatedAdd,
} from '../../lib/format/numbers';
import { easeOut } from '../../theme/motion';
import { useTabFocused } from '../../hooks/useTabWarm';
import { haptics, useBoldText, useReduceMotion, useTheme } from '../../theme/ThemeProvider';
import { announce } from '../ui/States';
import { Text } from '../ui/Text';
import {
  countDomainMaxFor,
  countTicksFor,
  domainMaxFor,
  linearPath,
  linearPathWithGaps,
  linearScale,
  nearestIndex,
  niceTicks,
  selectTickIndices,
  timeScale,
  type Point,
  type Scale,
} from './geometry';
import { useChartFontScale } from './useChartFontScale';

const AnimatedRect = Animated.createAnimatedComponent(Rect);
const AnimatedCircle = Animated.createAnimatedComponent(Circle);

const PADDING_TOP = 12;
const PADDING_BOTTOM = 22;
const PADDING_RIGHT = 8;
/**
 * Inset kept below the baseline inside the Svg so its 1pt stroke is never
 * clipped at the Svg edge. This is the *only* bottom reserve inside the Svg:
 * the 22pt `PADDING_BOTTOM` row below it (the x tick labels) is the axis
 * reserve, and subtracting it here too painted a 22pt dead strip between the
 * baseline and the labels.
 */
export const CHART_BOTTOM_INSET_PT = 3;
/** How long the crosshair takes to fade after a touch scrub releases. */
export const SCRUB_FADE_MS = 180;
/**
 * How long a touch/tap inspection *holds* — readout, crosshair and handle
 * fully visible — before the fade above runs. The readout is read at finger
 * lift, not during the drag, so fading immediately on release destroyed it
 * just as the reader looked up (~180ms after a pan, ~300ms after a tap).
 * The hold is a UI-thread `withDelay` on the fade animation, so the next
 * pan/tap/AT step cancels it by replacing `scrubActive`. AT/keyboard
 * selection is deliberately exempt: it is a slider value, not a transient
 * inspection, and persists until the next step or a window change.
 */
export const SCRUB_HOLD_MS = 1800;
const TICK_LABEL_WIDTH = 48;
/** Minimum y-axis gutter; widened from the longest tick label when needed. */
const MIN_AXIS_WIDTH = 40;
/** Hard ceiling on the y-axis gutter so a long formatter cannot eat the plot. */
const MAX_AXIS_WIDTH = 120;
/** Approximate advance width of one 11pt axis character, in points. */
const AXIS_CHAR_WIDTH = 6.5;
/**
 * Bold-text widening for that estimate: the 700-weight axis glyphs (iOS Bold
 * Text bumps the x labels via `ui/Text`, and the y labels via `useBoldText`
 * below) advance wider than the 600-weight estimate assumes, so every
 * length-derived axis width scales by this factor while bold is on.
 */
const BOLD_AXIS_CHAR_WIDTH_SCALE = 1.12;
/** Dynamic Type multiplier for axis text, capped so the gutter stays sane. */
const MAX_FONT_SCALE = 1.3;
/** Handle opacity at rest: parked on the peak, visible but subordinate. */
const HANDLE_REST_OPACITY = 0.45;
/**
 * Minimum gesture updates between scrub-boundary haptic ticks (~50ms at
 * 60 updates/s). Counted in updates, not wall-clock: gesture events carry
 * no timestamp, and `Date.now()` does not belong in a worklet.
 */
const HAPTIC_MIN_UPDATES = 3;

export interface TimeSeriesChartProps {
  /** X values as epoch ms, ascending. */
  timestamps: readonly number[];
  /**
   * Y values. Paired with `timestamps` up to the shorter of the two lengths —
   * a longer array's tail is ignored rather than plotted as phantom points
   * (charts#13). Negative buckets extend the domain below zero (the zero
   * rule moves to `yScale(0)`); the raw value is what readout/summary report.
   *
   * `null` is an *unmeasured* bucket (the timestamp is retained, so the axis
   * does not compress): the line breaks at the gap and restarts after it,
   * never bridging across unreported data with a fabricated segment — and
   * never plotting it as a zero. A non-finite number (`NaN`/`±Infinity`) is
   * the same gap, never a plotted zero. An isolated measured bucket between
   * gaps draws as a dot. A measured `0` is a real point on the baseline.
   */
  values: readonly (number | null)[];
  granularity: 'hour' | 'day' | 'week';
  /** `money` for spend, `count` for requests or tokens. */
  valueKind?: 'money' | 'count';
  height?: number;
  color?: string;
  showAxis?: boolean;
  /** Off for dense list rows and inline summaries. */
  scrubbable?: boolean;
  /** Overrides the scrubber readout formatter. */
  formatValue?: (value: number) => string;
  /**
   * Overrides the y-axis tick formatter. The default is scale-aware money
   * (`formatMoneyAxis` against the domain max, so sub-cent domains label
   * `$0.001/$0.002/...` instead of repeating `<$0.01`); a duration caller
   * passes `formatDurationAxis`, so a latency axis never prints `1K`
   * (overview-usage#5). Counts keep the compact tick formatter.
   */
  formatTick?: (value: number) => string;
  /**
   * Overrides the bucket (x-axis / readout) label formatter. Receives the
   * bucket start as a `Date`; the default is `formatBucketLabel` at this
   * chart's granularity.
   */
  formatBucket?: (date: Date) => string;
  /** Overrides the generated screen-reader summary. */
  accessibilityLabel?: string;
  /** Metric noun for the adjustable plot name, e.g. 'Latency'. */
  metricLabel?: string;
}

/* --------------------------------------------------- pure chart helpers -- */

/**
 * Identity of the visible window for scrub purposes: bucket count plus the
 * first/last timestamps. A same-window refetch keeps the tuple (a legitimate
 * scrub survives it); a range/metric switch or bucket roll changes it (the
 * scrub must not). Exported for tests.
 */
export function scrubTupleKey(
  n: number,
  first: number | undefined,
  last: number | undefined
): string {
  return `${n}:${first ?? ''}:${last ?? ''}`;
}

/**
 * The scrub index that may be *displayed* this render: clamped into the
 * current series, or `null` when the window tuple changed (the state clear
 * is scheduled during render, but the stale index must not commit even for
 * that one frame) or nothing is selected. Exported for tests.
 */
export function resolveScrubIndex(
  scrubIndex: number | null,
  n: number,
  tupleChanged: boolean
): number | null {
  if (tupleChanged || scrubIndex == null || n === 0) return null;
  return Math.max(0, Math.min(n - 1, scrubIndex));
}

/**
 * Domain ceiling for this chart only. An all-negative (all-refund) window has
 * `maxValue` seeded at 0, so `domainMaxFor`'s fallback of 1 would invent a
 * labelled $1 ceiling above zero and squash the data under it — zero is the
 * top rule there, and the span stays positive via the negative domainMin.
 * `domainMaxFor` itself is unchanged for its other callers. Exported for tests.
 */
export function chartDomainMax(args: {
  maxValue: number;
  minValue: number;
  valueKind: 'money' | 'count';
  hasFormatTick: boolean;
}): number {
  const { maxValue, minValue, valueKind, hasFormatTick } = args;
  if (maxValue > 0) {
    return valueKind === 'count' && !hasFormatTick
      ? countDomainMaxFor(maxValue)
      : domainMaxFor(maxValue);
  }
  return minValue < 0 ? 0 : domainMaxFor(maxValue);
}

/** `1 day` / `3 days` — the idle readout singularises with the a11y summary. */
export function timeUnitWord(granularity: 'hour' | 'day' | 'week', n: number): string {
  const base = granularity === 'hour' ? 'hour' : granularity === 'week' ? 'week' : 'day';
  return n === 1 ? base : `${base}s`;
}

/**
 * The line's default colour: series slot 1, the brand hue — the same default
 * `RankedBars` and the donut use, so the brand line, bars and slice are one
 * colour on the same screen. In dark theme slot 1 and the UI accent are the
 * identical `#C8FF00`; in light they drifted apart (`series[0]` `#617d00`
 * vs accent `#5C7500`), and preferring the slot here leaves the light UI
 * accent untouched for buttons/focus everywhere else. Exported for tests.
 */
export function chartLineColor(
  color: string | undefined,
  series: readonly string[],
  accent: string
): string {
  return color ?? series[0] ?? accent;
}

/** Line height (pt, unscaled) shared by the readout's caption tokens. */
export const READOUT_LINE_HEIGHT_PT = 18;
/** Readout floor at 1x Dynamic Type — the pre-existing reserve. */
export const READOUT_MIN_HEIGHT_PT = 22;

/**
 * Minimum readout height for a font scale: one scaled caption line, floored
 * at the original reserve. The readout texts are capped to a single line
 * (the label ellipsizes) — and, like the tick axis and the sibling charts,
 * capped at 1.3x Dynamic Type (`maxFontSizeMultiplier` on every readout
 * Text) — so the reserve must cap at the same 1.3x: reserving the uncapped
 * scale grew a phantom second-line band at 1.6-2x while the text itself
 * stopped growing, and (uncapped) the rest-state hint ellipsized mid-word
 * at large scales. Rest and scrub states therefore have the same one-line
 * height at every scale and the plot never jumps mid-scrub when a long
 * hourly timestamp would otherwise wrap. Exported for tests.
 */
export function readoutMinHeight(fontScale: number): number {
  return Math.max(
    READOUT_MIN_HEIGHT_PT,
    Math.ceil(READOUT_LINE_HEIGHT_PT * Math.min(MAX_FONT_SCALE, fontScale))
  );
}

/** A touch sample on the plot, for the stationary-tap guard below. */
export interface TapSample {
  x: number;
  y: number;
  timestamp?: number;
  numberOfTouches?: number;
}

/** Movement (pt) a release may stray from its press and still count as a tap. */
export const TAP_MAX_MOVE_PT = 8;
/** Press duration (ms) past which a release is a hold/scroll ending, not a tap. */
export const TAP_MAX_DURATION_MS = 500;

/**
 * Whether a plot release is a stationary tap fit to inspect its bucket.
 * Rejects releases while a pan scrub owns the plot (active through its
 * hold + fade-out, until a *new* press supersedes the lingering pan — see
 * `handlePlotTouchStart`), multi-touch releases, and
 * releases that moved >8pt, lasted >500ms, or started multi-touch — the
 * vertical scrolls the pan deliberately fails (`failOffsetY`) through to
 * the enclosing ScrollView end on the plot and must not flash a
 * crosshair mid-scroll. A missing start sample (synthetic/AT-delivered
 * ends) is accepted: the responder system always delivers a start before
 * a real release, and the pan guard still applies. Exported for tests.
 */
export function acceptTapInspection(args: {
  start: TapSample | null;
  end: TapSample;
  panActive: boolean;
}): boolean {
  if (args.panActive) return false;
  if ((args.end.numberOfTouches ?? 1) > 1) return false;
  const { start, end } = args;
  if (start === null) return true;
  if ((start.numberOfTouches ?? 1) > 1) return false;
  if (Math.hypot(end.x - start.x, end.y - start.y) > TAP_MAX_MOVE_PT) return false;
  if (
    start.timestamp !== undefined &&
    end.timestamp !== undefined &&
    end.timestamp - start.timestamp > TAP_MAX_DURATION_MS
  ) {
    return false;
  }
  return true;
}

/** The tap-relevant slice of a touch event on the plot. */
function tapSampleFromEvent(event: GestureResponderEvent): TapSample {
  const n = event.nativeEvent;
  // `numberOfTouches` rides the runtime event but is absent from RN's
  // `NativeTouchEvent` types; the touches array is the typed fallback.
  const numberOfTouches = (n as unknown as { numberOfTouches?: number }).numberOfTouches;
  return {
    x: n.locationX,
    y: n.locationY,
    timestamp: n.timestamp,
    numberOfTouches: numberOfTouches ?? n.touches?.length ?? 1,
  };
}

export interface TickLabelBox {
  left: number;
  align: 'left' | 'center' | 'right';
}

/**
 * Placement of one x tick label: first tick left-aligned at its bucket, last
 * tick right-aligned ending at its bucket, middles centred (clamped inside
 * the container). Centring every label clamped the last bucket's label a
 * fixed 16pt left of its point (last bucket at width−8, box clamped to
 * width−48, centre width−24). Exported for tests.
 */
export function tickLabelBox(args: {
  index: number;
  tickIndices: readonly number[];
  x: number;
  width: number;
  labelWidth: number;
}): TickLabelBox {
  const { index, tickIndices, x, width, labelWidth } = args;
  if (index === tickIndices[0]) return { left: x, align: 'left' };
  if (index === tickIndices[tickIndices.length - 1]) {
    return { left: Math.max(0, x - labelWidth), align: 'right' };
  }
  return {
    left: Math.max(0, Math.min(x - labelWidth / 2, Math.max(0, width - labelWidth))),
    align: 'center',
  };
}

let hourAxisDayFmt: Intl.DateTimeFormat | undefined;
const hourAxisDayFormat = (): Intl.DateTimeFormat =>
  (hourAxisDayFmt ??= new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }));

function sameLocalDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

/**
 * Whether `date` is the first selected hour tick of a new local calendar day
 * (its predecessor in the selected set falls on an earlier local day). A 24h
 * window always spans local midnight, so without a marker on this tick a
 * reader cannot tell yesterday's ticks from today's, or where today begins.
 * Exported for tests.
 */
export function isFirstTickOfNewLocalDay(date: Date, tickDates: readonly Date[]): boolean {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return false;
  let prev: Date | undefined;
  for (const other of tickDates) {
    if (!(other instanceof Date) || Number.isNaN(other.getTime())) continue;
    if (other.getTime() < date.getTime() && (!prev || other.getTime() > prev.getTime())) {
      prev = other;
    }
  }
  return prev !== undefined && !sameLocalDay(prev, date);
}

/**
 * X-axis label for an hour tick: the plain (collision-offset) time label,
 * date-stamped (`Sep 28, 12:00 AM`) on the first tick of a new local day.
 * Threading this through `formatHourAxisLabel` keeps the fall-back offset
 * behaviour; the stamp is spent only where the day changes, so the common
 * no-crossing axis stays short. Exported for tests.
 */
export function hourAxisTickLabel(date: Date, tickDates: readonly Date[]): string {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '—';
  const label = formatHourAxisLabel(date, tickDates);
  if (!isFirstTickOfNewLocalDay(date, tickDates)) return label;
  return `${hourAxisDayFormat().format(date)}, ${label}`;
}

/** Final hour-tick labels for one surviving tick set, plus its day starts. */
export interface HourTickLabelsForSet {
  labels: ReadonlyMap<number, string>;
  dayStartIndices: ReadonlySet<number>;
}

export interface HourTickPrecompute {
  labelsForSet: (indices: readonly number[]) => HourTickLabelsForSet;
}

/**
 * Per-candidate-set hour-tick precomputation. Thinning, the tick-box width
 * and the rendered `TickAxis` labels all used to re-derive every label —
 * fresh `Date`s, an `.some()` scan formatting every other tick per pair —
 * for each candidate pair and iteration on every geometry change
 * (rotation/resize) of a 24H chart.
 *
 * Instead, per candidate index the *set-independent* pieces are formatted
 * exactly once for the candidate set this factory was built from: its
 * `Date`, its plain time label (`formatBucketLabel` at hour granularity is
 * the same Intl format `formatHourAxisLabel` starts from), and lazily its
 * day-stamp prefix and colliding-hour offset label. What depends on the
 * surviving set — repeated-hour collisions and first-tick-of-day flags —
 * is then derived per set from those cached strings/timestamps alone:
 * collisions by counting base labels per distinct timestamp, day starts by
 * scanning the set's timestamps in time order. A plain
 * timestamp→final-label map cannot do this, because thinning drops ticks:
 * a dropped tick can un-collide a label (the offset suffix goes away) and a
 * dropped day-boundary tick migrates the date stamp to the next surviving
 * tick of the new day. Results are cached per index set, so the repeated
 * `labelsForSet` calls thinning makes for the same set cost one map build.
 * Exported for tests.
 */
export function createHourTickPrecompute(timestamps: readonly number[]): HourTickPrecompute {
  const dateByIndex = new Map<number, Date>();
  const baseLabelByIndex = new Map<number, string>();
  const dayPrefixByIndex = new Map<number, string>();
  const offsetLabelByIndex = new Map<number, string>();
  const setCache = new Map<string, HourTickLabelsForSet>();

  interface Entry {
    index: number;
    timestamp: number;
    date: Date;
    baseLabel: string;
    valid: boolean;
  }

  const entryFor = (index: number): Entry => {
    let date = dateByIndex.get(index);
    if (date === undefined) {
      date = new Date(timestamps[index] ?? 0);
      dateByIndex.set(index, date);
    }
    let baseLabel = baseLabelByIndex.get(index);
    if (baseLabel === undefined) {
      baseLabel = formatBucketLabel(date, 'hour');
      baseLabelByIndex.set(index, baseLabel);
    }
    return {
      index,
      timestamp: date.getTime(),
      date,
      baseLabel,
      valid: !Number.isNaN(date.getTime()),
    };
  };

  const offsetLabelFor = (entry: Entry, partner: Entry): string => {
    let label = offsetLabelByIndex.get(entry.index);
    if (label === undefined) {
      // A two-entry set whose second tick collides with the first makes
      // `formatHourAxisLabel` return this tick's offset label, at the cost
      // of one Intl pass over the pair rather than a scan over the set —
      // and it is computed at most once per candidate index.
      label = formatHourAxisLabel(entry.date, [entry.date, partner.date]);
      offsetLabelByIndex.set(entry.index, label);
    }
    return label;
  };

  const dayPrefixFor = (entry: Entry): string => {
    let prefix = dayPrefixByIndex.get(entry.index);
    if (prefix === undefined) {
      prefix = hourAxisDayFormat().format(entry.date);
      dayPrefixByIndex.set(entry.index, prefix);
    }
    return prefix;
  };

  const labelsForSet = (indices: readonly number[]): HourTickLabelsForSet => {
    const key = indices.join(',');
    const cached = setCache.get(key);
    if (cached) return cached;

    const entries = indices.map(entryFor);

    // Repeated-hour detection by counting the precomputed base labels:
    // a label is colliding when more than one *distinct* timestamp in the
    // set carries it (the same definition `formatHourAxisLabel` scans for).
    const timestampsByLabel = new Map<string, Set<number>>();
    for (const entry of entries) {
      if (!entry.valid) continue;
      let seen = timestampsByLabel.get(entry.baseLabel);
      if (seen === undefined) {
        seen = new Set<number>();
        timestampsByLabel.set(entry.baseLabel, seen);
      }
      seen.add(entry.timestamp);
    }
    const repeatedLabels = new Set<string>();
    for (const [label, seen] of timestampsByLabel) {
      if (seen.size > 1) repeatedLabels.add(label);
    }

    // Day starts from timestamps alone: a tick is a day start when the
    // previous *distinct* timestamp in the set falls on an earlier local
    // day — the same predecessor `isFirstTickOfNewLocalDay` searches for.
    const dayStartIndices = new Set<number>();
    const validByTime = entries
      .filter((entry) => entry.valid)
      .sort((a, b) => a.timestamp - b.timestamp);
    // Group equal timestamps: every index sharing the group's timestamp
    // shares its predecessor, so the whole group is (or is not) a day start.
    const timeGroups: Entry[][] = [];
    for (const entry of validByTime) {
      const group = timeGroups[timeGroups.length - 1];
      if (group && group[0]?.timestamp === entry.timestamp) group.push(entry);
      else timeGroups.push([entry]);
    }
    for (let g = 1; g < timeGroups.length; g++) {
      const prev = timeGroups[g - 1]?.[0];
      const first = timeGroups[g]?.[0];
      if (prev && first && !sameLocalDay(prev.date, first.date)) {
        for (const entry of timeGroups[g] ?? []) dayStartIndices.add(entry.index);
      }
    }

    const labels = new Map<number, string>();
    for (const entry of entries) {
      if (!entry.valid) {
        labels.set(entry.index, '—');
        continue;
      }
      let core = entry.baseLabel;
      if (repeatedLabels.has(entry.baseLabel)) {
        const partner = entries.find(
          (other) =>
            other.valid &&
            other.timestamp !== entry.timestamp &&
            other.baseLabel === entry.baseLabel
        );
        if (partner) core = offsetLabelFor(entry, partner);
      }
      labels.set(
        entry.index,
        dayStartIndices.has(entry.index) ? `${dayPrefixFor(entry)}, ${core}` : core
      );
    }

    const result: HourTickLabelsForSet = { labels, dayStartIndices };
    setCache.set(key, result);
    return result;
  };

  return { labelsForSet };
}

/**
 * Thin a candidate tick set so no two neighbouring labels' estimated ink
 * boxes collide: while an adjacent pair's boxes overlap (plus an 8pt
 * gutter), drop one tick — preferring an unprotected (not date-stamped),
 * non-endpoint tick, and preserving the first/last ticks and day-boundary
 * markers where possible. Labels are re-derived after each drop (via the
 * callbacks, which close over the *current* set), so a stamp migrates to
 * the next surviving tick of the new day rather than vanishing.
 *
 * When `width` (the container width) is given, the boxes are the *actual*
 * ink boxes `tickLabelBox` renders: the first tick left-aligned
 * `[x, x+w]`, middles centred `[x−w/2, x+w/2]` clamped into the container,
 * the last right-aligned ending at its bucket `[x−w, x]`. Pricing every
 * pair as centred — `(wA+wB)/2 + 8` — understates the edge pairs by half a
 * label (`wA+wB/2+8` first, `wA/2+wB+8` last), so thinning stopped while
 * the first/last glyphs still overstrike their neighbour. Without
 * `width` (the abstract unit tests) the centred estimate is kept.
 * Exported for tests.
 */
export function thinCollidingTickIndices(args: {
  indices: readonly number[];
  xs: readonly number[];
  labelWidthFor: (index: number, indices: readonly number[]) => number;
  isProtected: (index: number, indices: readonly number[]) => boolean;
  /** Container width; enables real edge-aligned ink-box collision. */
  width?: number;
}): number[] {
  const result = [...args.indices];
  for (let iter = 0; iter < args.indices.length; iter++) {
    let collision = -1;
    for (let i = 0; i + 1 < result.length; i++) {
      const a = result[i];
      const b = result[i + 1];
      if (a === undefined || b === undefined) continue;
      const wA = args.labelWidthFor(a, result);
      const wB = args.labelWidthFor(b, result);
      if (args.width !== undefined) {
        const boxA = tickLabelBox({
          index: a,
          tickIndices: result,
          x: args.xs[a] ?? 0,
          width: args.width,
          labelWidth: wA,
        });
        const boxB = tickLabelBox({
          index: b,
          tickIndices: result,
          x: args.xs[b] ?? 0,
          width: args.width,
          labelWidth: wB,
        });
        if (boxB.left < boxA.left + wA + 8) {
          collision = i;
          break;
        }
      } else {
        const needed = (wA + wB) / 2 + 8;
        if (needed > (args.xs[b] ?? 0) - (args.xs[a] ?? 0)) {
          collision = i;
          break;
        }
      }
    }
    if (collision < 0) break;
    const a = result[collision];
    const b = result[collision + 1];
    if (a === undefined || b === undefined) break;
    const canDropB = collision + 1 < result.length - 1 && !args.isProtected(b, result);
    const canDropA = collision > 0 && !args.isProtected(a, result);
    let dropPos = -1;
    if (canDropB) dropPos = collision + 1;
    else if (canDropA) dropPos = collision;
    // Both protected (or endpoint-bound): drop a non-endpoint anyway — a
    // dropped day-stamp migrates to the next tick of that day, while two
    // overlapping labels stay unreadable forever.
    else if (collision + 1 < result.length - 1) dropPos = collision + 1;
    else if (collision > 0) dropPos = collision;
    else break;
    result.splice(dropPos, 1);
  }
  return result;
}

/**
 * Contiguous measured runs of a point series: a `null` (unmeasured bucket)
 * ends the current run, and the next measured point starts a new one. A
 * single-point run is kept — it is a measured bucket, drawn as a dot by the
 * plot, even though a moveto-only path draws nothing. Exported for tests.
 */
export function contiguousSegments(points: readonly (Point | null)[]): Point[][] {
  const segments: Point[][] = [];
  let current: Point[] = [];
  for (const point of points) {
    if (point === null) {
      if (current.length > 0) segments.push(current);
      current = [];
    } else {
      current.push(point);
    }
  }
  if (current.length > 0) segments.push(current);
  return segments;
}

/**
 * Area fill for a gapped series: one closed sub-path per run of at least two
 * measured points (a lone point has no area to fill — it is a dot). Exported
 * for tests.
 */
export function areaPathWithGaps(points: readonly (Point | null)[], zeroY: number): string {
  return contiguousSegments(points)
    .filter((segment) => segment.length > 1)
    .map((segment) => {
      const first = segment[0];
      const last = segment[segment.length - 1];
      if (!first || !last) return '';
      return `${linearPath(segment)} L ${last.x} ${zeroY} L ${first.x} ${zeroY} Z`;
    })
    .filter(Boolean)
    .join(' ');
}

/**
 * Measured points with no measured neighbour — the ones a polyline cannot
 * draw (a moveto draws nothing) and the area cannot fill, so the plot marks
 * each with a dot. This generalises the old single-bucket dot: a one-bucket
 * series is just a run of length one, exactly like a measured bucket marooned
 * between two unmeasured ones. Exported for tests.
 */
export function isolatedPoints(points: readonly (Point | null)[]): Point[] {
  return contiguousSegments(points)
    .filter((segment) => segment.length === 1)
    .map((segment) => segment[0])
    .filter((point): point is Point => point !== undefined);
}

/* ------------------------------------------- memoised chart sub-trees -- */

/*
 * Scrub performance contract (charts#0/#11): `scrubIndex` is state of the
 * chart root, so every bucket-boundary crossing re-renders the root. The
 * expensive subtrees therefore live in `React.memo` leaves whose props are
 * all geometry/theme primitives that do NOT change on a scrub — the memo
 * comparison bails before any Svg/Text node is touched. The crosshair and
 * handle still move every frame: they read shared values through
 * `useAnimatedProps` inside the memoised plot, entirely on the UI thread.
 * A `React.memo` on the chart alone could never do this, because the state
 * change happens *inside* the chart.
 */

interface StaticPlotProps {
  width: number;
  height: number;
  accent: string;
  gridlineColor: string;
  baselineColor: string;
  axisLabelColor: string;
  crosshairColor: string;
  crosshairOpacity: number;
  handleStroke: string;
  showAxis: boolean;
  hasData: boolean;
  gridTicks: readonly number[];
  yScale: Scale;
  paddingLeft: number;
  plotWidth: number;
  axisWidth: number;
  axisFontSize: number;
  /** Y tick label weight: 700 under iOS Bold Text, else 600 (see the root). */
  axisFontWeight: number;
  formatTickLabel: (value: number) => string;
  line: string;
  area: string;
  baseline: number;
  /** Measured buckets with no measured neighbour (incl. a 1-bucket series). */
  isolatedPoints: readonly Point[];
  interactive: boolean;
  scrubX: { readonly value: number };
  scrubActive: { readonly value: number };
  xs: readonly number[];
  ys: readonly number[];
  peakIndex: number;
  handleBaselineY: number;
  plotHeight: number;
  revealDone: boolean;
  /** Per-instance SVG gradient id (see `useId` in the chart root). */
  fillGradientId: string;
}

const StaticPlot = React.memo(function StaticPlot({
  width,
  height,
  accent,
  gridlineColor,
  baselineColor,
  axisLabelColor,
  crosshairColor,
  crosshairOpacity,
  handleStroke,
  showAxis,
  hasData,
  gridTicks,
  yScale,
  paddingLeft,
  plotWidth,
  axisWidth,
  axisFontSize,
  axisFontWeight,
  formatTickLabel,
  line,
  area,
  baseline,
  isolatedPoints: isolated,
  interactive,
  scrubX,
  scrubActive,
  xs,
  ys,
  peakIndex,
  handleBaselineY,
  plotHeight,
  revealDone,
  fillGradientId,
}: StaticPlotProps) {
  // Both affordances snap to the data point, not the finger: at daily
  // granularity the raw finger x sat visibly off the bucket it inspected
  // (charts#4). The handle rests at HANDLE_REST_OPACITY parked on the peak
  // and reaches full strength only while scrubbing — never invisible, which
  // is what hid the feature from first-time users (overview-usage#6).
  // Parked-at-rest position: `scrubX` starts at 0 (left of every bucket,
  // whose x is always past the axis gutter), which is the sentinel for
  // "never scrubbed". Before the first scrub the handle sits on the peak —
  // the one bucket a reader can already name — instead of needing an effect
  // to move a shared value the gesture also owns.
  const crosshairProps = useAnimatedProps(() => {
    const target = scrubX.value === 0 ? (xs[peakIndex] ?? scrubX.value) : scrubX.value;
    const idx = nearestIndex(xs, target);
    const snappedX = idx >= 0 ? (xs[idx] ?? target) : target;
    return {
      x: snappedX - 0.5,
      opacity: scrubActive.value,
    };
  });

  const handleProps = useAnimatedProps(() => {
    const target = scrubX.value === 0 ? (xs[peakIndex] ?? scrubX.value) : scrubX.value;
    const idx = nearestIndex(xs, target);
    const snappedX = idx >= 0 ? (xs[idx] ?? target) : target;
    const y = idx >= 0 ? (ys[idx] ?? handleBaselineY) : handleBaselineY;
    return {
      cx: snappedX,
      cy: y,
      opacity: HANDLE_REST_OPACITY + (1 - HANDLE_REST_OPACITY) * scrubActive.value,
    };
  });

  // The settled series is drawn in this Svg; before that the reveal overlay
  // wipes it. A path with no `L` segment (every measured run is one bucket,
  // so the path is bare movetos that draw nothing) has no wipe at all — its
  // dots and handle must not wait for a reveal that may never settle.
  const settledSeries = revealDone || !line.includes('L');

  return (
    // The whole plot — Y tick labels included — is decorative to assistive
    // tech: the summary sentence and the adjustable value carry the data.
    // Hidden as one subtree on every platform (the web half needs the
    // `aria-hidden` spread: RNW ignores `accessibilityElementsHidden`, and
    // SVG `<text>` nodes are plain DOM text a browse-mode reader stops on).
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      {...(Platform.OS === 'web' ? ({ 'aria-hidden': true } as Record<string, unknown>) : null)}
    >
      <Svg width={width} height={height}>
        <Defs>
          <LinearGradient id={fillGradientId} x1="0" y1="0" x2="0" y2="1">
            <Stop offset="0" stopColor={accent} stopOpacity={0.28} />
            <Stop offset="1" stopColor={accent} stopOpacity={0.02} />
          </LinearGradient>
        </Defs>

        {/* Layering, settled and during the reveal alike: baseline first,
          then the area fill, then the gridlines, then the line stroke last.
          The fill's top stop is 28% opaque, so gridlines drawn under it
          vanished exactly where the data is — where a reader compares the
          peak against the labelled rule — and, in light theme, a pale rule
          under a darkening fill dropped to near-invisible. Drawing the
          rules over the fill keeps every labelled line readable inside the
          filled region; the gutter labels sit left of the plot area, which
          the fill never reaches. During the reveal the overlay Svg is the
          bottom sibling, so the base gridlines above paint over its wipe —
          the same relative order, with no layering swap at settle. */}
        {/* The zero / baseline rule. Drawn whether or not there is data: with
          data it is the floor every value is read against, and without data
          it is the only thing in the plot. Under the area fill by design
          (see above) — the fill's bottom stop is near-transparent. */}
        <Line
          x1={paddingLeft}
          x2={paddingLeft + plotWidth}
          y1={baseline}
          y2={baseline}
          stroke={baselineColor}
          strokeWidth={1}
        />

        {/* The settled series draws in this (base) Svg once the reveal overlay
          has unmounted (charts#12) — its per-instance gradient above is the
          one the area fill references. Area first, stroke last (after the
          gridlines below), so the line always sits on top of its own fill. */}
        {revealDone && hasData && area ? <Path d={area} fill={`url(#${fillGradientId})`} /> : null}

        {/* Horizontal gridlines only — vertical ones on a dense time axis are
          pure noise. Each is drawn *and* labelled: an unlabelled gridline
          advertises a scale the reader cannot read a single value off,
          which is the difference between a chart and decoration. Zero is
          excluded — it gets the baseline rule above.
          Gated on `hasData`, because the domain fallback is a
          divide-by-zero guard, not a scale: an all-zero series must not
          draw gridlines beside an empty plot, inventing a range the
          account never spent in. */}
        {showAxis && hasData
          ? gridTicks.map((t) => (
              <React.Fragment key={`grid-${t}`}>
                <Line
                  x1={paddingLeft}
                  x2={paddingLeft + plotWidth}
                  y1={yScale(t)}
                  y2={yScale(t)}
                  stroke={gridlineColor}
                  strokeWidth={1}
                />
                <SvgText
                  x={axisWidth - 4}
                  y={yScale(t) + axisFontSize * 0.36}
                  fill={axisLabelColor}
                  fontSize={axisFontSize}
                  fontWeight={axisFontWeight}
                  letterSpacing={0.3}
                  textAnchor="end"
                >
                  {formatTickLabel(t)}
                </SvgText>
              </React.Fragment>
            ))
          : null}

        {revealDone && hasData && line ? (
          <Path
            d={line}
            stroke={accent}
            strokeWidth={2}
            fill="none"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        ) : null}

        {/* Isolated measured buckets: a lone moveto path draws nothing, so
          the point itself is the mark (charts#8, generalised to gaps). When
          the series has a drawable line segment, these dots wait for the
          reveal to settle like the handle below — drawn immediately they
          hover ahead of the wipe as stray data points. When there is no
          segment at all (every run is a single bucket) there is no wipe to
          reveal them, so they draw at once. */}
        {hasData && settledSeries
          ? isolated.map((point, i) => (
              <Circle key={i} cx={point.x} cy={point.y} r={3.5} fill={accent} />
            ))
          : null}

        {/* The resting handle marks the peak of the *drawn* series, so it is
          gated with the dots: during the 520ms wipe a handle parked on the
          peak sat alone on an empty gridded plot (worst when the peak is
          the last bucket — a lone dot at the right edge reading as stray
          data) until the line arrived underneath it. Segment-less series
          exempt, as above. */}
        {interactive && settledSeries ? (
          <>
            {/* §6.4's crosshair: the text ink at 40 % (dark) / 24 % (light),
                not at full strength. At full strength it reads as a data mark
                and competes with the series it is measuring; the fade on
                `opacity` is the scrub's own appear/disappear, and it is
                separate from this alpha. */}
            <AnimatedRect
              y={PADDING_TOP}
              width={1}
              height={plotHeight}
              fill={crosshairColor}
              fillOpacity={crosshairOpacity}
              animatedProps={crosshairProps}
            />
            <AnimatedCircle
              r={5}
              fill={accent}
              stroke={handleStroke}
              strokeWidth={1.5}
              animatedProps={handleProps}
            />
          </>
        ) : null}
      </Svg>
    </View>
  );
});

interface RevealOverlayProps {
  width: number;
  height: number;
  accent: string;
  line: string;
  area: string;
  drawProgress: { readonly value: number };
  /** Per-instance SVG gradient/clip ids (see `useId` in the chart root). */
  fillGradientId: string;
  revealClipId: string;
}

/**
 * The draw-on reveal only. Mounted for the 520ms entrance; unmounted the
 * moment the reveal settles, when the base `StaticPlot` draws the series
 * itself — the chart never permanently stacks two full-size Svg surfaces
 * (charts#12).
 */
const RevealOverlay = React.memo(function RevealOverlay({
  width,
  height,
  accent,
  line,
  area,
  drawProgress,
  fillGradientId,
  revealClipId,
}: RevealOverlayProps) {
  const revealClipProps = useAnimatedProps(() => ({
    width: drawProgress.value * width,
  }));

  return (
    <View
      style={[StyleSheet.absoluteFill, styles.revealClip]}
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <Svg width={width} height={height}>
        <Defs>
          <LinearGradient id={fillGradientId} x1="0" y1="0" x2="0" y2="1">
            <Stop offset="0" stopColor={accent} stopOpacity={0.28} />
            <Stop offset="1" stopColor={accent} stopOpacity={0.02} />
          </LinearGradient>
          <ClipPath id={revealClipId}>
            <AnimatedRect x={0} y={0} height={height} {...revealClipProps} />
          </ClipPath>
        </Defs>
        <G clipPath={`url(#${revealClipId})`}>
          {area ? <Path d={area} fill={`url(#${fillGradientId})`} /> : null}
          <Path
            d={line}
            stroke={accent}
            strokeWidth={2}
            fill="none"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        </G>
      </Svg>
    </View>
  );
});

interface TickAxisProps {
  width: number;
  tickIndices: readonly number[];
  timestamps: readonly number[];
  xs: readonly number[];
  labelWidth: number;
  bucketLabel: (ts: number) => string;
}

/**
 * X tick labels, hidden from assistive tech as a container: every date is
 * already carried by the summary sibling and the adjustable value, so
 * per-tick stops would only make screen-reader users swipe through ~7
 * contextless duplicates per chart (charts#15).
 */
const TickAxis = React.memo(function TickAxis({
  width,
  tickIndices,
  timestamps,
  xs,
  labelWidth,
  bucketLabel,
}: TickAxisProps) {
  return (
    <View
      style={[styles.axis, { height: PADDING_BOTTOM }]}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      {...(Platform.OS === 'web' ? ({ 'aria-hidden': true } as Record<string, unknown>) : null)}
    >
      {tickIndices.map((i) => {
        const t = timestamps[i];
        if (t === undefined) return null;
        const x = xs[i] ?? 0;
        const box = tickLabelBox({ index: i, tickIndices, x, width, labelWidth });
        return (
          <Text
            key={i}
            variant="micro"
            tone="tertiary"
            numberOfLines={1}
            maxFontSizeMultiplier={1.3}
            // Absolute placement keeps each label under its own bucket, so a
            // thinned tick set stays aligned to the data instead of being
            // justified across the full width. `x` includes the axis gutter,
            // so placement is against the *container* width — the old
            // plot-width clamp parked the last tick (~44pt) left of its
            // bucket (overview-usage#5).
            style={[styles.tick, { left: box.left, width: labelWidth, textAlign: box.align }]}
          >
            {bucketLabel(t)}
          </Text>
        );
      })}
    </View>
  );
});

interface ChartReadoutProps {
  /** Pre-formatted inspected-bucket value (`—` for an unmeasured bucket). */
  activeValueText?: string;
  /** Pre-formatted inspected-bucket label. */
  activeLabelText?: string;
  hasData: boolean;
  n: number;
  unitWord: string;
  showDragHint: boolean;
  /**
   * The chart root's single shared-store Dynamic Type read
   * (`useChartFontScale`, clamped `[1, 2]`), passed down as a primitive so
   * this leaf needs no subscription of its own: the memo's shallow compare
   * includes it, so a real scale change re-renders the leaf through the
   * root while a width-only dimension change notifies nobody.
   */
  fontScale: number;
}

/**
 * The visible readout leaf — the one node that *should* re-render on a scrub
 * boundary cross, and the only chart subtree that does. The peak stays in
 * the screen-reader summary, not duplicated here beside the caller caption
 * that also names it (charts#1). It receives finished strings (formatted
 * once per inspected bucket in the chart root) rather than formatter
 * callbacks, so a boundary cross never formats the same bucket twice — once
 * here and again for the plot's accessibility value.
 */
const ChartReadout = React.memo(function ChartReadout({
  activeValueText,
  activeLabelText,
  hasData,
  n,
  unitWord,
  showDragHint,
  fontScale,
}: ChartReadoutProps) {
  // One line at every Dynamic Type size, in rest and scrub states alike:
  // the value never shrinks, the label ellipsizes (middle, so an hourly
  // timestamp keeps both its date and its time), and the reserve scales
  // with the caption line height — a wrapping readout grew a second line
  // bucket-to-bucket and shoved the plot while scrubbing. The scale arrives
  // as a prop from the root's single `useChartFontScale` read (see
  // ChartReadoutProps), so the memo compares it like every other prop: a
  // mid-session Dynamic Type change re-renders the root past its own memo,
  // which passes the new primitive here and defeats this leaf's memo —
  // no per-leaf `useWindowDimensions` subscription needed.
  // The visible hint must name the control that actually exists on this
  // platform: on web the plot is primarily a keyboard slider, so a
  // drag-only hint gave sighted keyboard-only users no visible path to it.
  const dragHintText =
    Platform.OS === 'web' ? 'Drag or use arrow keys to inspect' : 'Drag to inspect';
  // At >1.3x on web the 33-char keyboard hint beside the period label no
  // longer fits a 360dp row and tail-ellipsized mid-word. All readout text
  // is capped at 1.3x (like the tick axis and sibling charts), and above the
  // cap the period sibling is dropped instead of letting either text wrap
  // or ellipsize — the one-line reserve (`readoutMinHeight`, capped to match)
  // is preserved, and the period count still lives in the summary sentence.
  const hidePeriodForWebHint = Platform.OS === 'web' && fontScale > MAX_FONT_SCALE && showDragHint;
  return (
    <View style={[styles.readout, { minHeight: readoutMinHeight(fontScale) }]}>
      {activeValueText !== undefined && activeLabelText !== undefined ? (
        <>
          <Text
            variant="captionStrong"
            tone="primary"
            tabular
            numberOfLines={1}
            maxFontSizeMultiplier={MAX_FONT_SCALE}
            style={styles.readoutValue}
          >
            {activeValueText}
          </Text>
          <Text
            variant="caption"
            tone="tertiary"
            numberOfLines={1}
            maxFontSizeMultiplier={MAX_FONT_SCALE}
            ellipsizeMode="middle"
            style={styles.readoutLabel}
          >
            {activeLabelText}
          </Text>
        </>
      ) : hasData ? (
        <>
          {hidePeriodForWebHint ? null : (
            <Text
              variant="caption"
              tone="tertiary"
              numberOfLines={1}
              maxFontSizeMultiplier={MAX_FONT_SCALE}
              style={styles.readoutLabel}
            >{`${n} ${unitWord}`}</Text>
          )}
          {showDragHint ? (
            <Text
              variant="caption"
              tone="tertiary"
              numberOfLines={1}
              maxFontSizeMultiplier={MAX_FONT_SCALE}
              style={styles.readoutLabel}
            >
              {dragHintText}
            </Text>
          ) : null}
        </>
      ) : null}
    </View>
  );
});

interface TimeSeriesChartInnerProps extends TimeSeriesChartProps {
  /**
   * Tab focus captured once, at mount, by the wrapper (see the export at the
   * bottom of this file). Stable for the inner's whole life, so a tab flip
   * re-renders only the wrapper — never the chart root — and the reveal
   * latch below reads only this mount-time value.
   */
  focusedAtMount: boolean;
  /**
   * Live tab focus, mirrored by the wrapper into this stable ref object on
   * every wrapper render (the wrapper already subscribes to `useTabFocused`,
   * so a flip re-renders only the shell). The tuple-reset effect reads
   * `.current` at announce time, so a selection clear in a blurred,
   * always-mounted tab drops silently instead of speaking over the
   * foreground screen — without the ref, gating on focus would mean passing
   * the boolean as a prop and re-rendering this memoised inner on each flip.
   */
  tabFocusedRef: { current: boolean };
}

const TimeSeriesChartInner = React.memo(function TimeSeriesChartInner({
  timestamps,
  values,
  granularity,
  valueKind = 'money',
  height,
  color,
  showAxis = true,
  scrubbable = true,
  formatValue,
  formatTick,
  formatBucket,
  accessibilityLabel,
  metricLabel,
  focusedAtMount,
  tabFocusedRef,
}: TimeSeriesChartInnerProps) {
  const theme = useTheme();
  const reduceMotion = useReduceMotion();
  // iOS Bold Text: `ui/Text` bumps its weights (600→700) while the OS setting
  // is on, x tick labels included. The SVG y labels are not `ui/Text`, so
  // they read the same setting here and resolve their weight once, as a
  // primitive prop into the memoised plot — a setting flip re-renders this
  // root (the hook subscribes it past the memo) and the shallow compare on
  // `axisFontWeight` re-renders the leaf, nothing else.
  const boldText = useBoldText();
  const axisFontWeight = boldText ? 700 : 600;
  // Per-instance SVG ids: on web `url(#…)` resolution is document-global, so
  // two mounted charts must never share a gradient/clip id (see the header).
  // `useId`'s colons are stripped like `TextField`'s description id.
  const svgIdPrefix = useId().replace(/:/g, '');
  const fillGradientId = `${svgIdPrefix}-fill`;
  const revealClipId = `${svgIdPrefix}-reveal`;
  const [width, setWidth] = useState(0);
  const accent = chartLineColor(color, theme.series, theme.colors.accent);

  const onLayout = useCallback(
    (e: LayoutChangeEvent) => {
      const nextWidth = e.nativeEvent.layout.width;
      // Guarded (mirrors the Usage donut): `onLayout` also fires on pure
      // y-shifts with an unchanged width, and each unguarded call
      // re-rendered the whole chart root to learn nothing had changed.
      if (nextWidth > 0 && nextWidth !== width) setWidth(nextWidth);
    },
    [width]
  );
  const chartHeight = height ?? Math.round(Math.min(260, Math.max(190, width * 0.55)));

  /* ------------------------------------------------------ effective data -- */

  // One length for everything: geometry, scrub, readout and summary all read
  // the same sliced pair, so a mismatched caller can never plot a phantom
  // point at the top of the chart (charts#13).
  const n = Math.min(timestamps.length, values.length);
  const effTimestamps = useMemo(() => timestamps.slice(0, n), [timestamps, n]);
  const effValues = useMemo(() => values.slice(0, n), [values, n]);

  const maxValue = useMemo(
    () =>
      effValues.reduce<number>((m, v) => (v !== null && Number.isFinite(v) && v > m ? v : m), 0),
    [effValues]
  );
  const minValue = useMemo(() => {
    let m = 0;
    let seen = false;
    for (const v of effValues) {
      if (v === null || !Number.isFinite(v)) continue;
      if (!seen || v < m) m = v;
      seen = true;
    }
    return seen ? m : 0;
  }, [effValues]);
  // True maximum (may be negative for an all-refund window) for captions.
  const displayPeak = useMemo(() => {
    let m = 0;
    let seen = false;
    for (const v of effValues) {
      if (v === null || !Number.isFinite(v)) continue;
      if (!seen || v > m) m = v;
      seen = true;
    }
    return seen ? m : 0;
  }, [effValues]);
  const hasData = n > 0 && effValues.some((v) => Number.isFinite(v) && v !== 0);
  // Any finite measurement at all (zeros included): separates "measured,
  // but nothing happened" (all-zero) from "nothing was measured" (every
  // bucket unmeasured/non-finite) for the summary sentence below.
  const hasFiniteValue = effValues.some((v) => Number.isFinite(v));
  const peakIndex = useMemo(() => {
    if (n === 0) return 0;
    const idx = effValues.indexOf(displayPeak);
    return idx >= 0 ? idx : 0;
  }, [effValues, displayPeak, n]);

  // The domain ceiling is the top nice tick, not the raw max, so the peak
  // sits below the highest labelled gridline (charts#3).
  const domainMax = chartDomainMax({
    maxValue,
    minValue,
    valueKind,
    hasFormatTick: formatTick !== undefined,
  });
  const domainMin = minValue < 0 ? -domainMaxFor(-minValue) : 0;

  const formatTickLabel = useCallback(
    (v: number): string => {
      if (formatTick) return formatTick(v);
      if (valueKind === 'money') return formatMoneyAxis(v, domainMax);
      return formatTickValue(v, valueKind, domainMax);
    },
    [formatTick, valueKind, domainMax]
  );

  const bucketLabel = useCallback(
    (ts: number): string =>
      formatBucket ? formatBucket(new Date(ts)) : formatBucketLabel(new Date(ts), granularity),
    [formatBucket, granularity]
  );
  const readoutLabel = useCallback(
    (ts: number): string =>
      formatBucket ? formatBucket(new Date(ts)) : formatBucketReadout(new Date(ts), granularity),
    [formatBucket, granularity]
  );

  /* ------------------------------------------------------------ axis size -- */

  // The shared font-scale store (`useChartFontScale`), not a
  // one-shot `PixelRatio.getFontScale()` read or a per-instance
  // `useWindowDimensions` subscription: the exported chart is memoised with
  // stable props, so a mid-session Dynamic Type change (which alters no
  // prop) would bail out of the memo and leave the axis geometry stale. The
  // store hook re-renders this chart directly, past the memo — and, unlike
  // `useWindowDimensions`, a width-only dimension change notifies nobody.
  // The readout leaf receives this same clamped `[1, 2]` primitive as a
  // prop (see ChartReadoutProps) instead of subscribing itself; the axis
  // cap below still applies downstream for chart geometry.
  const windowFontScale = useChartFontScale();
  const fontScale = Math.min(windowFontScale, MAX_FONT_SCALE);
  const axisFontSize = 11 * fontScale;
  // Per-character advance for every length-derived axis estimate (y gutter,
  // x thinning widths, tick-box widening), widened while Bold Text is on:
  // 700-weight glyphs are wider than the 600-weight estimate assumes.
  const axisCharWidth = AXIS_CHAR_WIDTH * fontScale * (boldText ? BOLD_AXIS_CHAR_WIDTH_SCALE : 1);
  // Base tick-box width; widened below for offset-bearing hour labels.
  const tickLabelWidthBase = TICK_LABEL_WIDTH * fontScale;

  // The gutter is derived from the longest tick label actually in this
  // scale, so a label can never start left of the Svg viewport and clip
  // (charts#10). Ticks come from the domain, not the width, so this is not
  // circular.
  const axisWidth = useMemo(() => {
    if (!hasData) return MIN_AXIS_WIDTH;
    // Count axes without a custom formatter take integral ticks (a max of 1
    // must not label `0.5`); money/duration/custom-format axes keep the
    // fractional `niceTicks` steps. Counts are non-negative, so
    // `domainMin === 0` covers the real count axes.
    const ticks =
      valueKind === 'count' && !formatTick && domainMin === 0
        ? countTicksFor(maxValue)
        : niceTicks(domainMin, domainMax);
    const longest = ticks.reduce((m, t) => Math.max(m, formatTickLabel(t).length), 0);
    const needed = Math.ceil(longest * axisCharWidth) + 4;
    return Math.min(MAX_AXIS_WIDTH, Math.max(MIN_AXIS_WIDTH, needed));
  }, [
    hasData,
    domainMin,
    domainMax,
    formatTickLabel,
    axisCharWidth,
    valueKind,
    formatTick,
    maxValue,
  ]);

  const paddingLeft = axisWidth + 4;
  const plotWidth = Math.max(0, width - paddingLeft - PADDING_RIGHT);
  // Only the small Svg-edge inset is reserved below the baseline here; the
  // `PADDING_BOTTOM` tick row renders *below* this Svg (see TickAxis), so
  // subtracting it again here left a dead strip inside the Svg.
  const plotHeight = Math.max(0, chartHeight - PADDING_TOP - CHART_BOTTOM_INSET_PT);
  const baselineY = PADDING_TOP + plotHeight;

  // One scale instance shared by the gridlines and the data path, so the
  // y-axis cannot drift between the two.
  const yScale = useMemo(
    () => linearScale([domainMin, domainMax], [baselineY, PADDING_TOP]),
    [domainMin, domainMax, baselineY]
  );
  const zeroY = yScale(0);

  const geometry = useMemo(() => {
    const empty = {
      line: '',
      area: '',
      xs: [] as number[],
      ys: [] as number[],
      isolatedPoints: [] as Point[],
      baseline: baselineY,
      ticks: [] as number[],
    };
    if (width === 0 || n === 0) return empty;

    const xScale = timeScale(
      [effTimestamps[0] ?? 0, effTimestamps[n - 1] ?? 1],
      [paddingLeft, paddingLeft + plotWidth],
      4
    );
    const xs = effTimestamps.map((t) => xScale(t));
    // With negatives in the window the domain extends below zero and raw
    // values plot through it; otherwise the exact [0, max] behaviour (with
    // the max(0,·) clamp) is preserved. A `null` value is not a point at
    // all: it stays a gap (`null` in `points`) that the line and area break
    // at, while `xs`/`ys` still carry its bucket so the scrubber snaps to
    // it and the handle parks on the baseline there. A non-finite value
    // (`NaN`/`±Infinity`) is the same kind of gap — it must never plot at
    // the baseline as a measured zero bridging the line, when every
    // formatter reads it back as `—`; `ys` still falls back to the baseline
    // for handle parking (`p?.y ?? zeroY` below).
    const points: (Point | null)[] = xs.map((x, i) => {
      const v = effValues[i];
      if (v === null || v === undefined || !Number.isFinite(v)) return null;
      return { x, y: yScale(minValue < 0 ? v : Math.max(0, v)) };
    });
    const ys = points.map((p) => p?.y ?? zeroY);
    const line = linearPathWithGaps(points);
    const area = hasData ? areaPathWithGaps(points, zeroY) : '';

    return {
      line,
      area,
      xs,
      ys,
      isolatedPoints: isolatedPoints(points),
      baseline: zeroY,
      // Integral ticks for count axes without a custom formatter (see the
      // axisWidth memo); fractional `niceTicks` otherwise.
      ticks:
        valueKind === 'count' && !formatTick && domainMin === 0
          ? countTicksFor(maxValue)
          : yScale.ticks,
    };
  }, [
    width,
    n,
    effTimestamps,
    effValues,
    paddingLeft,
    plotWidth,
    yScale,
    hasData,
    baselineY,
    minValue,
    zeroY,
    valueKind,
    formatTick,
    domainMin,
    maxValue,
  ]);

  /* -------------------------------------------------------------- scrub -- */

  const scrubX = useSharedValue(0);
  const scrubActive = useSharedValue(0);
  /**
   * The bucket index most recently handed to JS. Lives on the UI thread so
   * `onUpdate` can read and write it without a round trip.
   *
   * The gesture fires at display rate — 60 to 120 times a second — but the
   * readout only changes when the finger crosses a bucket boundary. Over the
   * default 30-day range that is ~30 distinct values across ~340pt of plot, so
   * roughly nine of every ten pan frames were scheduling a `setState` that
   * produced a byte-identical readout: a bridge hop, a React render pass, and a
   * reconciliation of the chart's SVG subtree, to write the same two strings.
   * At hourly granularity (168 buckets) the buckets are ~2pt wide and the
   * de-dup helps much less — which is correct, because there the index really
   * is changing nearly every frame.
   */
  const bridgedIndex = useSharedValue(-1);
  /**
   * 1 while a pan scrub owns the touch (set on begin, cleared when its fade
   * completes), so a release landing on the plot during/just after a pan is
   * the pan's ending, never a tap. Read synchronously from JS in the tap
   * handler; the tap path itself never sets it.
   */
  const panActive = useSharedValue(0);
  /** Where the current press on the plot began, for the stationary-tap guard. */
  const tapStartRef = useRef<TapSample | null>(null);
  const [scrubIndex, setScrubIndex] = useState<number | null>(null);

  // Scrub reset contract (charts#13): when the visible window changes — a
  // range/metric switch or a bucket roll, i.e. the (n, first, last) tuple —
  // the selection is dropped. The state clear happens *during render* (the
  // adjust-state pattern) so a stale index never commits against the new
  // series, not even for one frame; the shared values are external state
  // and are reset from the effect below. A same-window refetch keeps the
  // tuple, so a legitimate scrub survives it.
  //
  // The `hasData` bit rides the same tuple: switching metric on the *same*
  // timestamps grid to an all-zero/unmeasured series leaves the timestamp
  // tuple unchanged, and every creation path is gated on `hasData` — so
  // without this bit a live selection would survive as a frozen readout
  // (`$0.00` beside "No activity") that no gesture, AT step or key can
  // change or clear for the window's life. A `hasData` edge is therefore a
  // tuple change: render-clear, `resolveScrubIndex` gate, and the effect's
  // shared-value reset (so flipping back to data cannot resurrect the
  // stale crosshair/handle) all ride the one mechanism.
  const scrubTuple = `${scrubTupleKey(n, effTimestamps[0], effTimestamps[n - 1])}:${hasData ? 1 : 0}`;
  const [prevScrubTuple, setPrevScrubTuple] = useState(scrubTuple);
  if (prevScrubTuple !== scrubTuple) {
    setPrevScrubTuple(scrubTuple);
    setScrubIndex(null);
  }

  const xsRef = geometry.xs;

  // Boundary-crossing haptics (charts#16): a light selection tick as the
  // inspected bucket changes, throttled on the UI thread (a shared
  // timestamp, so a fast flick across hourly buckets does not buzz
  // continuously) and silent under Reduce Motion. The tick itself is the
  // module-level `haptics.selection` scheduled directly — a component-local
  // callback closing over refs is what the gesture builder cannot accept.
  const updateCount = useSharedValue(0);
  const lastTickUpdate = useSharedValue(-HAPTIC_MIN_UPDATES);

  const pan = useMemo(
    () =>
      Gesture.Pan()
        .enabled(scrubbable && n > 1 && hasData)
        .minDistance(0)
        // Direction intent (charts#0): a horizontal drag scrubs, a vertical
        // one fails through to the enclosing Screen ScrollView instead of
        // being hijacked by a 200pt-tall chart.
        .activeOffsetX([-8, 8])
        .failOffsetY([-8, 8])
        .onBegin((e) => {
          panActive.value = 1;
          scrubActive.value = withTiming(1, { duration: reduceMotion ? 0 : 120 });
          scrubX.value = e.x;
          // Bridge the nearest bucket *now*, so a stationary press-and-hold
          // (or tap) inspects its bucket while touching, not only after
          // release (charts#4). The tick marks the same boundary cross.
          const idx = nearestIndex(xsRef, e.x);
          bridgedIndex.value = idx;
          scheduleOnRN(setScrubIndex, idx >= 0 ? idx : null);
          if (
            !reduceMotion &&
            idx >= 0 &&
            updateCount.value - lastTickUpdate.value >= HAPTIC_MIN_UPDATES
          ) {
            lastTickUpdate.value = updateCount.value;
            scheduleOnRN(haptics.selection);
          }
        })
        .onUpdate((e) => {
          updateCount.value += 1;
          scrubX.value = e.x;
          const idx = nearestIndex(xsRef, e.x);
          if (idx === bridgedIndex.value) return;
          const prev = bridgedIndex.value;
          bridgedIndex.value = idx;
          // Tick only on single-bucket steps; a multi-bucket jump in one
          // frame is a flick, and a tick per frame is noise (charts#16).
          scheduleOnRN(setScrubIndex, idx >= 0 ? idx : null);
          if (
            !reduceMotion &&
            Math.abs(idx - prev) <= 1 &&
            updateCount.value - lastTickUpdate.value >= HAPTIC_MIN_UPDATES
          ) {
            lastTickUpdate.value = updateCount.value;
            scheduleOnRN(haptics.selection);
          }
        })
        .onFinalize(() => {
          // Hold, then fade: the readout is read when the finger lifts, so
          // clearing it with the fade alone (~180ms) destroyed it just as
          // the reader looked up. `withDelay(SCRUB_HOLD_MS, …)` keeps the
          // crosshair, handle and readout fully visible for a readable
          // beat before the SCRUB_FADE_MS fade runs; the bridged index is
          // dropped from the fade's completion callback rather than
          // synchronously (snapping it back to the "N days" summary while
          // the crosshair was still visible — and never clearing it left
          // the readout pinned for the screen's life). The delay is
          // cancellable by construction: the next pan begins by assigning
          // a fresh `withTiming(1, …)` to `scrubActive`, which cancels this
          // delayed animation and fires its callback with `finished=false`,
          // so a stale hold can never clear a newer inspection.
          scrubActive.value = withDelay(
            reduceMotion ? 0 : SCRUB_HOLD_MS,
            withTiming(0, { duration: reduceMotion ? 0 : SCRUB_FADE_MS }, (finished) => {
              if (finished) {
                panActive.value = 0;
                scrubX.value = 0;
                bridgedIndex.value = -1;
                scheduleOnRN(setScrubIndex, null);
              }
            })
          );
        }),
    // The shared values are deliberately absent from the dependency list. A
    // `useSharedValue` is a stable ref for the life of the component, and
    // naming it as a dependency is what makes `react-hooks/immutability` treat
    // it as frozen — which is exactly the opposite of what a gesture callback
    // is for. Adding them here to satisfy `exhaustive-deps` reintroduces that
    // error, so the rule is suppressed on this one call with this reason.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [scrubbable, n, hasData, xsRef, reduceMotion]
  );

  // The crosshair/handle animated props live in `StaticPlot` (below): the
  // memoised leaf owns them so a scrub re-render bails out of the whole Svg
  // subtree while the UI thread keeps driving the affordances (charts#0).

  /* ------------------------------------------------- adjustable (AT/key) -- */

  const valueFormatter = formatValue ?? (valueKind === 'money' ? formatMoney : formatTokens);

  /**
   * Select a bucket by index from assistive technology / keyboard: sync the
   * gesture state (so the handle and crosshair land on the same point the
   * readout describes), bridge the index to the readout, and announce
   * `bucket: value` so the change is spoken, not just shown.
   */
  // Plain handlers, not `useCallback`: they write the same shared values the
  // pan gesture writes, and routing those writes through a memo hook is what
  // trips the compiler's ref tracking on this file (the touch handlers in
  // the JSX below are plain for the same reason and lint clean).
  const selectBucket = (idx: number) => {
    // No measured non-zero bucket, no scrubbing: an all-zero/all-unmeasured
    // series has nothing to inspect, and exposing the slider there would
    // announce only `—`/`$0` over a parked handle (see `adjustable`).
    if (n === 0 || !hasData) return;
    const clamped = Math.max(0, Math.min(n - 1, idx));
    bridgedIndex.value = clamped;
    const x = geometry.xs[clamped] ?? geometry.xs[peakIndex];
    // Shared values are mutable by design — the animated handle/crosshair
    // read them on the UI thread. These writes run only from the AT/key
    // handlers below.

    if (x !== undefined) scrubX.value = x;
    // No fade is scheduled here, deliberately: an AT/keyboard selection is
    // a slider value, not a transient touch inspection, so it persists
    // until the next step or a window change (and assigning `scrubActive`
    // here cancels any pending touch hold/fade). Auto-clearing it after a
    // touch-style hold would silently drop a screen-reader user back on
    // the peak mid-exploration.
    scrubActive.value = withTiming(1, { duration: reduceMotion ? 0 : 120 });

    setScrubIndex(clamped);
    const ts = effTimestamps[clamped];
    const v = effValues[clamped];
    // Android only: `announceForAccessibility` is a no-op in
    // react-native-web (web speaks the bucket from `aria-valuetext` below),
    // and on iOS VoiceOver speaks the adjustable's `accessibilityValue.text`
    // as it changes — manually announcing the identical string there spoke
    // every AT step twice. TalkBack does not reliably speak a custom
    // adjustable's value text on increment, so Android keeps the manual
    // announce until that is verified on a real device.
    if (Platform.OS === 'android' && ts !== undefined && v !== undefined) {
      AccessibilityInfo.announceForAccessibility(
        `${readoutLabel(ts)}: ${v === null ? '—' : valueFormatter(v)}`
      );
    }
  };

  /**
   * Tap path (charts#1/#13): a stationary tap never activates the pan (it
   * needs an 8pt horizontal move), so the tap runs the same sync as
   * `selectBucket` — snap `scrubX`, activate, bridge the index — and then
   * the same fade-out as the pan's finalize: crosshair fades, `scrubX`
   * resets to the 0 sentinel (handle returns to the peak), index clears.
   * Readout, handle and value therefore always agree, whichever path
   * delivered the selection. Like the pan, the tap inspection holds for
   * SCRUB_HOLD_MS before fading, so the tapped bucket stays readable after
   * the finger lifts; the next pan/tap/AT step cancels the pending fade.
   *
   * Stationarity is enforced, not assumed: a plain release handler used to
   * fire on every touch-up, including the vertical drags the pan fails
   * (`failOffsetY`) through to the ScrollView and pan releases themselves
   * — snapping the readout mid-scroll. The press point/duration are
   * recorded on touch-start and `acceptTapInspection` rejects moved,
   * long, multi-touch, or pan-adjacent releases.
   */
  const handlePlotTouchStart = (event: GestureResponderEvent) => {
    tapStartRef.current = tapSampleFromEvent(event);
    // A new press supersedes a lingering pan hold: `panActive` stays set
    // through that hold so the pan's *own* release is never read as a tap,
    // but a fresh press is a new interaction and may itself end as a tap.
    // (This press precedes any pan `onBegin` for the same touch, which
    // re-sets `panActive` when the pan actually activates.)
    panActive.value = 0;
  };

  const handlePlotTouchEnd = (event: GestureResponderEvent) => {
    if (!scrubbable || n <= 1 || !hasData || geometry.xs.length === 0) return;
    const end = tapSampleFromEvent(event);
    const start = tapStartRef.current;
    tapStartRef.current = null;
    if (!acceptTapInspection({ start, end, panActive: panActive.value === 1 })) {
      return;
    }
    const idx = nearestIndex(geometry.xs, end.x);
    if (idx < 0) return;
    const x = geometry.xs[idx];
    if (x === undefined) return;

    bridgedIndex.value = idx;
    scrubX.value = x;
    scrubActive.value = withTiming(1, { duration: reduceMotion ? 0 : 120 }, (finished) => {
      if (!finished) return;
      // Same hold-then-fade lifetime as the pan's finalize (above), so a
      // tap and a drag leave a readable inspection for the same beat.
      scrubActive.value = withDelay(
        reduceMotion ? 0 : SCRUB_HOLD_MS,
        withTiming(0, { duration: reduceMotion ? 0 : SCRUB_FADE_MS }, (fadeFinished) => {
          if (fadeFinished) {
            scrubX.value = 0;
            bridgedIndex.value = -1;
            scheduleOnRN(setScrubIndex, null);
          }
        })
      );
    });

    setScrubIndex(idx);
  };

  const clampedScrubIndex = resolveScrubIndex(scrubIndex, n, prevScrubTuple !== scrubTuple);
  const activeIndex = clampedScrubIndex;
  const nowIndex = Math.max(0, Math.min(Math.max(0, n - 1), activeIndex ?? peakIndex));

  // The inspected bucket's strings, formatted ONCE per index change and
  // shared by every surface that speaks it: the visible readout leaf, the
  // native `accessibilityValue.text`, and the web `aria-valuetext`. Each
  // used to format independently on every scrub-boundary cross (the hourly
  // readout allocates a fresh `Date` per call just to read the current
  // year), so a fast flick paid the same Intl work two or three times per
  // bucket on the JS thread, mid-gesture. When nothing is selected the AT
  // surfaces speak for the peak (`nowIndex`) while the visible leaf stays
  // at rest — hence two texts, sharing one computation when they coincide.
  const scrubTexts = useMemo(() => {
    const makeText = (idx: number) => {
      const ts = effTimestamps[idx];
      const v = effValues[idx];
      if (ts === undefined || v === undefined) return undefined;
      const label = readoutLabel(ts);
      const value = v === null ? '—' : valueFormatter(v);
      return { label, value, text: `${label}: ${value}` };
    };
    const activeText = activeIndex !== null ? makeText(activeIndex) : undefined;
    const nowText = activeIndex === nowIndex ? activeText : makeText(nowIndex);
    return { activeText, nowText };
  }, [activeIndex, nowIndex, effTimestamps, effValues, readoutLabel, valueFormatter]);

  // Shared-value half of the tuple reset above: the readout state clears
  // during render, the UI-thread values (crosshair/handle position and the
  // pan's de-dup) reset here, in the same commit.
  const prevScrubTupleRef = useRef(scrubTuple);
  // Mirror of the last committed selection, for the tuple effect below:
  // the render-phase clear has already nulled `scrubIndex` by the time that
  // effect runs, so "was anything selected?" must be read from the previous
  // commit. The mirror effect is declared *after* the tuple effect, so in
  // the clearing commit the tuple effect still sees the old value.
  const scrubIndexMirrorRef = useRef<number | null>(null);
  useEffect(() => {
    if (prevScrubTupleRef.current === scrubTuple) return;
    prevScrubTupleRef.current = scrubTuple;

    const hadSelection = scrubIndexMirrorRef.current !== null;
    scrubIndexMirrorRef.current = null;

    bridgedIndex.value = -1;
    panActive.value = 0;
    scrubX.value = 0;
    scrubActive.value = 0;

    // The clear itself is correct (a stale bucket must never be read
    // against the new window), but it must not be silent for a focused
    // assistive-tech user: without a word, their next step starts from
    // the peak instead of the bucket they were inspecting, announced as
    // if it were one step away. This is a passive window change, not a
    // user increment, so no platform speaks it from the value change alone.
    // `announce()` (ui/States) routes native through
    // `announceForAccessibility` and web through its aria-live region —
    // `announceForAccessibility` itself is an empty stub on web — so it is
    // called unconditionally, with no double-speak on any platform.
    //
    // Focus-gated, via the wrapper's live-focus ref mirror: native tabs keep
    // charts mounted while blurred, and an AT selection lasts the chart's
    // life, so an un-gated clear would speak over the foreground
    // screen at the next bucket roll for a chart nobody is looking at. When
    // blurred the clear stays silent — the selection is already dropped,
    // and on return the next AT step speaks the peak bucket through the
    // adjustable value as usual.
    if (hadSelection && tabFocusedRef.current) {
      announce('Selection cleared, new window loaded');
    }

    // eslint-disable-next-line react-hooks/exhaustive-deps -- shared values are stable for the component's life; naming them as deps makes the immutability rule treat them as frozen (see the pan gesture)
  }, [scrubTuple]);

  // Declared after the tuple effect on purpose (see the mirror ref above):
  // effects run in declaration order, so the tuple effect reads the
  // previous commit's selection before this updates it to the cleared one.
  useEffect(() => {
    scrubIndexMirrorRef.current = scrubIndex;
  }, [scrubIndex]);

  // Geometry-only change (e.g. rotation) with the same window: the readout
  // index is still valid, but a parked `scrubX` in old pixels would snap the
  // handle to the nearest *new* point — a different bucket than the readout
  // describes. Re-snap it to the selected bucket's new x (charts#13).
  const prevXsRef = useRef(geometry.xs);
  useEffect(() => {
    const prevXs = prevXsRef.current;
    prevXsRef.current = geometry.xs;
    if (prevXs === geometry.xs || clampedScrubIndex == null) return;
    const x = geometry.xs[clampedScrubIndex];
    if (x !== undefined) {
      scrubX.value = x;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- scrubX is stable for the component's life (see the pan gesture)
  }, [geometry.xs, clampedScrubIndex]);
  const stepBucket = (delta: number) => {
    if (n === 0) return;
    const current = clampedScrubIndex ?? peakIndex;
    selectBucket(current + delta);
  };

  const onAccessibilityAction = (event: { nativeEvent: { actionName: string } }) => {
    if (!scrubbable || n <= 1 || !hasData) return;
    if (event.nativeEvent.actionName === 'increment') stepBucket(1);
    else if (event.nativeEvent.actionName === 'decrement') stepBucket(-1);
  };

  const onPlotKeyDown = (event: { key: string; preventDefault?: () => void }) => {
    if (!scrubbable || n <= 1 || !hasData) return;
    // The axis is *not* mirrored in RTL — bucket x positions are computed
    // LTR with no RTL transform — so the keys are not either: ArrowRight
    // steps to the next bucket, exactly like the AT increment action and
    // Home/End. Flipping by `isRTL` here moved the visible handle left on
    // Right while increment moved it right: two paths, opposite directions.
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowUp':
        event.preventDefault?.();
        stepBucket(1);
        break;
      case 'ArrowLeft':
      case 'ArrowDown':
        event.preventDefault?.();
        stepBucket(-1);
        break;
      case 'Home':
        event.preventDefault?.();
        selectBucket(0);
        break;
      case 'End':
        event.preventDefault?.();
        selectBucket(n - 1);
        break;
      default:
        break;
    }
  };

  // Web keyboard support: RN's View has no typed `onKeyDown`, but
  // react-native-web forwards it (and the aria value props) to the DOM node.
  // Cast through `ViewProps` so the extra handler rides along on web only;
  // native gets the standard adjustable actions above.
  const [plotFocused, setPlotFocused] = useState(false);
  const adjustableEarly = scrubbable && n > 1 && hasData;
  // The bucket the web slider currently speaks for — the same index
  // `accessibilityValue` carries natively: the scrub selection, else the peak.
  const ariaNowIndex = Math.max(0, Math.min(Math.max(0, n - 1), clampedScrubIndex ?? peakIndex));
  const webPlotProps: ViewProps | undefined =
    Platform.OS === 'web' && adjustableEarly
      ? ({
          tabIndex: 0,
          focusable: true,
          onFocus: () => setPlotFocused(true),
          onBlur: () => setPlotFocused(false),
          onKeyDown: onPlotKeyDown,
          'aria-valuemin': 0,
          'aria-valuemax': Math.max(0, n - 1),
          'aria-valuenow': ariaNowIndex,
          // RNW does not translate the `accessibilityValue` object (only this
          // separate prop), so without it a web slider announces a bare
          // percentage/index instead of the bucket — the manual announce in
          // `selectBucket` is a no-op on web, making this the only readout.
          'aria-valuetext': scrubTexts.nowText?.text,
        } as unknown as ViewProps)
      : undefined;

  /* ---------------------------------------------------------- animation -- */

  const drawProgress = useSharedValue(reduceMotion ? 1 : 0);
  const [revealDone, setRevealDone] = useState<boolean>(reduceMotion);
  // The 520ms reveal plays on the first non-empty geometry only. Keying it
  // on every line change replayed the wipe on each in-memory metric/range
  // switch — blanking the chart's right edge for half a second precisely
  // while the user was comparing shapes (overview-usage#14).
  const revealPlayedRef = useRef(false);

  // Blurred-tab mount or Reduce Motion: the reveal never plays (charts#10),
  // so settle during render (the adjust-state pattern) and let the base Svg
  // draw the series — no unseen 520ms UI-thread animation, and the overlay
  // is never mounted. Latched: once settled it never re-opens.
  if ((reduceMotion || !focusedAtMount) && !revealDone) {
    setRevealDone(true);
  }

  useEffect(() => {
    if (revealDone) {
      drawProgress.value = 1;
      revealPlayedRef.current = true;
      return;
    }
    if (revealPlayedRef.current) {
      // Geometry changed under a finished-or-cancelled reveal: snap to
      // settled without replaying the wipe, and settle the state from the
      // animation callback so the overlay still unmounts (charts#12).
      drawProgress.value = withTiming(1, { duration: 0 }, (finished) => {
        if (finished) scheduleOnRN(setRevealDone, true);
      });
      return;
    }
    if (!geometry.line) {
      // Width-0 mount: no line yet, so there is nothing to reveal — and the
      // guard must not be spent on it.
      return;
    }
    revealPlayedRef.current = true;
    drawProgress.value = 0;
    drawProgress.value = withTiming(1, { duration: 520, easing: easeOut(theme) }, (finished) => {
      if (finished) scheduleOnRN(setRevealDone, true);
    });
  }, [geometry.line, revealDone, drawProgress, theme]);

  /* ------------------------------------------------------------- render -- */

  // Scrubbing requires something to scrub: an all-zero or all-unmeasured
  // series (`hasData` false) exposes no slider, no pan and no parked handle —
  // a focusable control announcing only `—`/`$0` over an empty plot is a trap.
  const adjustable = scrubbable && n > 1 && hasData;

  const tickCandidates = useMemo(
    () => selectTickIndices(n, Math.max(2, Math.floor(plotWidth / (tickLabelWidthBase + 16)))),
    [n, plotWidth, tickLabelWidthBase]
  );

  // Hour labels are precomputed once per candidate index (see
  // `createHourTickPrecompute`): thinning, the tick-box width and the
  // rendered tick labels all consume those strings instead of rebuilding
  // `Date`s and re-formatting every other tick per pair/iteration/label.
  const hourPrecompute = useMemo(
    () =>
      granularity === 'hour' && !formatBucket ? createHourTickPrecompute(effTimestamps) : null,
    [granularity, formatBucket, effTimestamps]
  );

  const tickIndices = useMemo(() => {
    if (tickCandidates.length < 2 || width === 0) return tickCandidates;
    // Budget the *actual* label widths against the real ink boxes (see
    // `thinCollidingTickIndices`) and thin only where neighbours would
    // collide, instead of widening the box over a tick set that was selected
    // as if every label were 48pt. Runs at every granularity: the fixed
    // stride otherwise appends the last bucket after a short remainder gap
    // (30D: stride 8 lands on 24, then 29 is appended 5 buckets on), which
    // overstrikes the final pair on narrow plots even though the centred
    // pairs fit. Hour labels additionally widen past the base box — a date
    // stamp on the first tick of a new local day, or a UTC-offset suffix on
    // a colliding (fall-back) hour — so their widths (and day-start
    // protection) come from the set-dependent precompute; every other
    // granularity, custom `formatBucket` hour labels included, prices its
    // labels straight off the formatted strings TickAxis will render.
    if (hourPrecompute) {
      return thinCollidingTickIndices({
        indices: tickCandidates,
        xs: geometry.xs,
        width,
        labelWidthFor: (idx, indices) =>
          Math.ceil(
            (hourPrecompute.labelsForSet(indices).labels.get(idx) ?? '').length * axisCharWidth
          ) + 4,
        isProtected: (idx, indices) =>
          hourPrecompute.labelsForSet(indices).dayStartIndices.has(idx),
      });
    }
    return thinCollidingTickIndices({
      indices: tickCandidates,
      xs: geometry.xs,
      width,
      labelWidthFor: (idx) =>
        Math.ceil(bucketLabel(effTimestamps[idx] ?? 0).length * axisCharWidth) + 4,
      isProtected: () => false,
    });
  }, [
    tickCandidates,
    hourPrecompute,
    geometry.xs,
    width,
    axisCharWidth,
    bucketLabel,
    effTimestamps,
  ]);

  // Final labels for the surviving tick set, from the same precompute the
  // thinning consumed — the width estimate and the axis below read these
  // strings instead of re-deriving `hourAxisTickLabel` per tick.
  const hourTickLabels = useMemo(
    () => (hourPrecompute ? hourPrecompute.labelsForSet(tickIndices) : null),
    [hourPrecompute, tickIndices]
  );

  // The selected ticks' dates, memoised once, kept only as the fallback for
  // a timestamp the precomputed map does not carry (TickAxis asks by
  // timestamp, not index).
  const hourTickDates = useMemo(
    () => tickIndices.map((i) => new Date(effTimestamps[i] ?? 0)),
    [tickIndices, effTimestamps]
  );

  // The uniform tick box must fit the widest label it will render — hour
  // ticks that collide (the fall-back repeated hour) gain a UTC-offset
  // suffix (`1:00 AM GMT-4`), the first tick of a new local day gains a date
  // stamp (`Sep 28, 12:00 AM`), and a custom `formatBucket` can say anything
  // at any granularity. Widen the box to the longest *surviving* label; the
  // tick selection above has already thinned neighbours that would collide
  // at their real ink widths.
  const tickLabelWidth = useMemo(() => {
    const base = tickLabelWidthBase;
    // Longest *surviving* label, from the same strings TickAxis renders:
    // the precompute map for default hour labels, the formatted bucket
    // labels everywhere else (a custom `formatBucket` can produce strings
    // far wider than the 48pt base box, which would clip at one line).
    const longest = hourTickLabels
      ? [...hourTickLabels.labels.values()].reduce((m, label) => Math.max(m, label.length), 0)
      : tickIndices.reduce((m, idx) => Math.max(m, bucketLabel(effTimestamps[idx] ?? 0).length), 0);
    return longest > 0 ? Math.max(base, Math.ceil(longest * axisCharWidth) + 4) : base;
  }, [tickLabelWidthBase, hourTickLabels, tickIndices, bucketLabel, effTimestamps, axisCharWidth]);

  const hourLabelByTimestamp = useMemo(() => {
    const byTimestamp = new Map<number, string>();
    if (hourTickLabels) {
      for (const idx of tickIndices) {
        const label = hourTickLabels.labels.get(idx);
        const ts = effTimestamps[idx] ?? 0;
        if (label !== undefined && !byTimestamp.has(ts)) byTimestamp.set(ts, label);
      }
    }
    return byTimestamp;
  }, [hourTickLabels, tickIndices, effTimestamps]);

  const hourTickBucketLabel = useCallback(
    (ts: number): string =>
      hourLabelByTimestamp.get(ts) ?? hourAxisTickLabel(new Date(ts), hourTickDates),
    [hourLabelByTimestamp, hourTickDates]
  );

  /**
   * The zero line is drawn as its own rule in the `baseline` ink, not as the
   * bottom-most gridline.
   *
   * `niceTicks` over a `[0, max]` domain always starts at 0, so the zero line
   * *was* the first gridline — and a gridline is the quietest ink in the
   * chart. The floor of the plot is the one horizontal rule a reader uses to
   * judge every other value against ("is that bar a lot or a little?"), and
   * §6.4 gives it its own token for exactly that reason.
   */
  const gridTicks = useMemo(() => geometry.ticks.filter((t) => t !== 0), [geometry.ticks]);

  const a11y = useMemo(() => {
    if (accessibilityLabel) return accessibilityLabel;
    if (n === 0) return 'No data in this period';
    // "No activity" is a measured claim (every bucket measured, all zero);
    // a window with no finite value at all was never measured, and saying
    // so must not differ from the all-zero sentence.
    if (!hasData)
      return hasFiniteValue
        ? 'No activity recorded in this period'
        : 'No measured data in this period';
    const total = effValues.reduce<number>(
      (s, v) => saturatedAdd(s, v !== null && Number.isFinite(v) ? v : 0),
      0
    );
    const peakTs = effTimestamps[peakIndex];
    // A displayed peak shared by several buckets names no single date: with
    // a tie at the *formatted* value (sub-cent buckets formatting to the
    // same bound count too), "peak $X on <date>" would arbitrarily crown
    // the first occurrence. The date clause is spent only on a unique peak.
    const peakLabel = valueFormatter(displayPeak);
    const peakTies =
      effValues.filter((v) => v !== null && Number.isFinite(v) && valueFormatter(v) === peakLabel)
        .length > 1;
    return [
      `${metricLabel ?? (valueKind === 'money' ? 'Spend' : 'Activity')} over ${n === 1 ? '1 period' : `${n} periods`}`,
      `total ${valueFormatter(total)}`,
      `peak ${peakLabel}${peakTs !== undefined && !peakTies ? `${granularity === 'week' ? ' in' : ' on'} ${readoutLabel(peakTs)}` : ''}`,
    ].join(', ');
  }, [
    accessibilityLabel,
    n,
    effTimestamps,
    effValues,
    hasData,
    hasFiniteValue,
    valueKind,
    valueFormatter,
    displayPeak,
    peakIndex,
    readoutLabel,
    granularity,
    metricLabel,
  ]);

  const unitWord = timeUnitWord(granularity, n);

  return (
    <View testID="time-series-chart" onLayout={onLayout}>
      {/* Static summary sibling: the chart's one-sentence description, kept
          separate from the adjustable plot so screen-reader users get both
          the summary and per-bucket control (a11y-platform#0). The readout
          leaf lives inside it so the node has a real frame. Only the leaf
          re-renders on a scrub boundary cross (charts#0). */}
      <View accessible accessibilityRole="image" accessibilityLabel={a11y}>
        <ChartReadout
          activeValueText={scrubTexts.activeText?.value}
          activeLabelText={scrubTexts.activeText?.label}
          hasData={hasData}
          n={n}
          unitWord={unitWord}
          showDragHint={scrubbable && n > 1 && hasData}
          fontScale={windowFontScale}
        />
      </View>

      <GestureDetector gesture={pan}>
        <View
          style={[
            { height: chartHeight },
            plotFocused
              ? {
                  outlineColor: theme.colors.accent,
                  outlineWidth: 2,
                  outlineStyle: 'solid' as const,
                  borderRadius: theme.radius.sm,
                }
              : null,
          ]}
          {...webPlotProps}
          accessible={adjustable}
          accessibilityRole={adjustable ? 'adjustable' : undefined}
          // Short name only: the full total/peak sentence is the summary
          // sibling's label, and repeating it here would announce it twice.
          // The adjustable value text below carries the current bucket.
          accessibilityLabel={
            adjustable
              ? `${metricLabel ?? (valueKind === 'money' ? 'Spend' : 'Activity')} chart`
              : undefined
          }
          accessibilityHint={
            adjustable
              ? Platform.OS === 'web'
                ? 'Use arrow keys, Home and End to step through each bucket'
                : 'Use the actions to step through each bucket'
              : undefined
          }
          accessibilityValue={
            adjustable
              ? {
                  min: 0,
                  max: Math.max(0, n - 1),
                  now: nowIndex,
                  text: scrubTexts.nowText?.text,
                }
              : undefined
          }
          onAccessibilityAction={adjustable ? onAccessibilityAction : undefined}
          onTouchStart={handlePlotTouchStart}
          onTouchEnd={handlePlotTouchEnd}
        >
          {/* The draw-on reveal, as a *sibling* of the base Svg rather than a
              child of it. Inside the Svg it was an RN View in a structure
              react-native-svg does not support, and with no `overflow:
              'hidden'` anywhere above it the inner Svg painted at full width
              on frame one — so the 520ms animation cost a UI-thread frame per
              tick and changed nothing. The clip lives on this static wrapper
              so the animated node grows *inside* a fixed box, and the
              gradient is defined in the overlay's own Svg because a
              `url(#…)` reference resolves within one SVG document.
              Rendered *before* the base Svg, so it is the bottom layer:
              gridlines, crosshair and handle all paint above it (charts#5).
              It unmounts when the reveal settles and the base Svg draws the
              series itself from then on (charts#12). */}
          {width > 0 && hasData && geometry.line && !revealDone ? (
            <RevealOverlay
              width={width}
              height={chartHeight}
              accent={accent}
              line={geometry.line}
              area={geometry.area}
              drawProgress={drawProgress}
              fillGradientId={fillGradientId}
              revealClipId={revealClipId}
            />
          ) : null}

          {width > 0 ? (
            <StaticPlot
              width={width}
              height={chartHeight}
              accent={accent}
              gridlineColor={theme.chart.gridline}
              baselineColor={theme.chart.baseline}
              axisLabelColor={theme.chart.axisLabel}
              crosshairColor={theme.chart.crosshair}
              crosshairOpacity={theme.chart.crosshairOpacity}
              handleStroke={theme.colors.background}
              showAxis={showAxis}
              hasData={hasData}
              gridTicks={gridTicks}
              yScale={yScale}
              paddingLeft={paddingLeft}
              plotWidth={plotWidth}
              axisWidth={axisWidth}
              axisFontSize={axisFontSize}
              axisFontWeight={axisFontWeight}
              formatTickLabel={formatTickLabel}
              line={geometry.line}
              area={geometry.area}
              baseline={geometry.baseline}
              isolatedPoints={geometry.isolatedPoints}
              interactive={scrubbable && n > 1 && hasData}
              scrubX={scrubX}
              scrubActive={scrubActive}
              xs={geometry.xs}
              ys={geometry.ys}
              peakIndex={peakIndex}
              handleBaselineY={baselineY}
              plotHeight={plotHeight}
              revealDone={revealDone}
              fillGradientId={fillGradientId}
            />
          ) : null}
        </View>
      </GestureDetector>

      {showAxis && width > 0 ? (
        <TickAxis
          width={width}
          tickIndices={tickIndices}
          timestamps={effTimestamps}
          xs={geometry.xs}
          labelWidth={tickLabelWidth}
          bucketLabel={granularity === 'hour' && !formatBucket ? hourTickBucketLabel : bucketLabel}
        />
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  revealClip: { overflow: 'hidden' },
  readout: { flexDirection: 'row', alignItems: 'baseline', gap: 8 },
  readoutValue: { flexShrink: 0 },
  readoutLabel: { flexShrink: 1 },
  axis: { position: 'relative' },
  tick: { position: 'absolute', textAlign: 'center' },
});

/**
 * The exported chart: a thin wrapper that owns the tab-focus subscription,
 * so a focus flip re-renders only this shell. Mount-time focus is captured
 * once (`focusedAtMount`) and handed to the memoised inner as a stable
 * boolean — the inner's reveal latch reads only that mount value, so
 * flipping tabs never rebuilds the chart root (geometry, gestures, Svg) under
 * a mounted chart, and a blurred mount still settles without animating.
 * (`TimeSeriesChartInner` itself is deliberately not exported: it has no
 * importer, and the memoised wrapper is the public component.)
 */
export const TimeSeriesChart = React.memo(function TimeSeriesChart(props: TimeSeriesChartProps) {
  const focusedTab = useTabFocused();
  const [focusedAtMount] = useState(() => focusedTab);
  // Live-focus mirror for the inner's announce gate (see the tuple effect):
  // updated during this wrapper's render — it already re-renders on every
  // focus flip — into a stable ref object, so the memoised inner reads the
  // current value without re-rendering on flips.
  const tabFocusedRef = useRef(focusedTab);
  tabFocusedRef.current = focusedTab;
  return (
    <TimeSeriesChartInner
      {...props}
      focusedAtMount={focusedAtMount}
      tabFocusedRef={tabFocusedRef}
    />
  );
});
