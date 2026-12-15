/**
 * Time-series chart: area + line, gridlines, x labels, and a scrubber.
 *
 * The static plot, reveal overlay and tick axis are memoised leaves keyed on
 * geometry/theme primitives, so a scrub re-renders only the readout. The
 * crosshair and handle read shared values on the UI thread via
 * `useAnimatedProps`; only the readout text bridges back to JS, as a bucket
 * index. The draw-on reveal is a temporary sibling Svg clipped by an
 * animated `ClipPath` rect — it unmounts at settle so the base Svg never
 * stacks two full-size surfaces. SVG ids are scoped per instance via
 * `useId` because `url(#…)` resolution is document-global on web.
 * Accessibility: a static summary node (`image` role) plus the plot itself
 * as an `adjustable` control stepping bucket by bucket.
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
/** Stroke inset below the baseline inside the Svg (the tick row sits below the Svg). */
export const CHART_BOTTOM_INSET_PT = 3;
/** How long the crosshair takes to fade after a touch scrub releases. */
export const SCRUB_FADE_MS = 180;
/** How long a touch/tap inspection holds before fading; AT selections persist instead. */
export const SCRUB_HOLD_MS = 1800;
const TICK_LABEL_WIDTH = 48;
/** Minimum y-axis gutter; widened from the longest tick label when needed. */
const MIN_AXIS_WIDTH = 40;
/** Hard ceiling on the y-axis gutter so a long formatter cannot eat the plot. */
const MAX_AXIS_WIDTH = 120;
/** Approximate advance width of one 11pt axis character, in points. */
const AXIS_CHAR_WIDTH = 6.5;
/** Bold Text (700-weight) glyphs are wider; scale every axis-width estimate by this. */
const BOLD_AXIS_CHAR_WIDTH_SCALE = 1.12;
/** Dynamic Type multiplier for axis text, capped so the gutter stays sane. */
const MAX_FONT_SCALE = 1.3;
/** Handle opacity at rest: parked on the peak, visible but subordinate. */
const HANDLE_REST_OPACITY = 0.45;
/** Minimum gesture updates between scrub-boundary haptic ticks. */
const HAPTIC_MIN_UPDATES = 3;

/** Web-only: RNW ignores `accessibilityElementsHidden`, so decorative subtrees need aria-hidden. */
const webAriaHiddenProps = () =>
  Platform.OS === 'web' ? ({ 'aria-hidden': true } as Record<string, unknown>) : null;

export interface TimeSeriesChartProps {
  /** X values as epoch ms, ascending. */
  timestamps: readonly number[];
  /**
   * Y values, paired with `timestamps` up to the shorter length. `null` (or a
   * non-finite number) is an unmeasured bucket: the line breaks there and
   * restarts after it. A measured `0` is a real point on the baseline.
   * Negative buckets extend the domain below zero.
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
  /** Overrides the y-axis tick formatter (e.g. a duration axis). */
  formatTick?: (value: number) => string;
  /** Overrides the bucket label formatter; receives the bucket start as a `Date`. */
  formatBucket?: (date: Date) => string;
  /** Overrides the generated screen-reader summary. */
  accessibilityLabel?: string;
  /** Metric noun for the adjustable plot name, e.g. 'Latency'. */
  metricLabel?: string;
}

/* --------------------------------------------------- pure chart helpers -- */

/** Visible-window identity for scrub resets: bucket count plus first/last timestamps. */
export function scrubTupleKey(
  n: number,
  first: number | undefined,
  last: number | undefined
): string {
  return `${n}:${first ?? ''}:${last ?? ''}`;
}

/** Scrub index displayable this render, or `null` after a window-tuple change. */
export function resolveScrubIndex(
  scrubIndex: number | null,
  n: number,
  tupleChanged: boolean
): number | null {
  if (tupleChanged || scrubIndex == null || n === 0) return null;
  return Math.max(0, Math.min(n - 1, scrubIndex));
}

/**
 * Domain ceiling: zero stays the top for an all-negative window (the fallback
 * 1 would invent a labelled ceiling above zero and squash the data).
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

/** Default line colour: series slot 1 (the brand hue shared with bars/donut). */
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

/** Minimum readout height: one caption line, capped at the same 1.3x as the readout text. */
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
 * Whether a plot release is a stationary tap: rejects pan-owned, multi-touch,
 * moved >8pt, and >500ms releases (vertical scrolls must not flash a
 * crosshair). A missing start sample is accepted.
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
  // `numberOfTouches` rides the runtime event but is absent from RN's types.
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

/** First tick left-aligned at its bucket, last right-aligned ending at it, middles centred. */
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

/** Whether `date` is the first selected hour tick of a new local calendar day. */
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

/** Hour tick label, date-stamped (`Sep 28, 12:00 AM`) on the first tick of a new local day. */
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
 * Per-candidate-set hour-tick labels with set-independent pieces formatted once
 * per index. Set-dependent parts (repeated-hour collisions, day starts) are
 * derived per surviving set, so a dropped tick can un-collide a label and a
 * dropped day-boundary tick migrates its stamp to the next surviving tick.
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

    // A label collides when more than one distinct timestamp in the set carries it.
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

    // A tick is a day start when the previous distinct timestamp in the set
    // falls on an earlier local day; equal timestamps share a predecessor.
    const dayStartIndices = new Set<number>();
    const validByTime = entries
      .filter((entry) => entry.valid)
      .sort((a, b) => a.timestamp - b.timestamp);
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
 * Thin a tick set so neighbouring labels' ink boxes do not collide (8pt gutter),
 * preferring to drop unprotected non-endpoints. With `width`, boxes are the real
 * edge-aligned boxes `tickLabelBox` renders; without it, the centred estimate.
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
    // dropped day-stamp migrates, overlapping labels never resolve.
    else if (collision + 1 < result.length - 1) dropPos = collision + 1;
    else if (collision > 0) dropPos = collision;
    else break;
    result.splice(dropPos, 1);
  }
  return result;
}

/**
 * Contiguous measured runs: a `null` ends the current run. Single-point runs
 * are kept — they draw as dots even though a moveto-only path draws nothing.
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

/** Area fill for a gapped series: one closed sub-path per run of at least two points. */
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

/** Measured points with no measured neighbour — marked with dots by the plot. */
export function isolatedPoints(points: readonly (Point | null)[]): Point[] {
  return contiguousSegments(points)
    .filter((segment) => segment.length === 1)
    .map((segment) => segment[0])
    .filter((point): point is Point => point !== undefined);
}

/* ------------------------------------------- memoised chart sub-trees -- */

/** Shared area-fill gradient stops; defined per Svg because `url(#…)` resolves within one document. */
function FillGradient({ id, accent }: { id: string; accent: string }) {
  return (
    <LinearGradient id={id} x1="0" y1="0" x2="0" y2="1">
      <Stop offset="0" stopColor={accent} stopOpacity={0.28} />
      <Stop offset="1" stopColor={accent} stopOpacity={0.02} />
    </LinearGradient>
  );
}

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
  /** Y tick label weight: 700 under iOS Bold Text, else 600. */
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
  /** Per-instance SVG gradient id. */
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
  // Both affordances snap to the nearest data point, not the finger. Before
  // the first scrub `scrubX` is 0 (left of every bucket), the sentinel for
  // parking the handle on the peak. The snapping logic stays inline in each
  // worklet: a shared helper would be captured as a plain JS closure, which
  // the UI runtime cannot call.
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

  // A path with no `L` segment (all runs are single buckets) has no wipe, so
  // its dots and handle draw immediately instead of waiting for the reveal.
  const settledSeries = revealDone || !line.includes('L');

  return (
    // Decorative to assistive tech: the summary sentence and adjustable value carry the data.
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      {...webAriaHiddenProps()}
    >
      <Svg width={width} height={height}>
        <Defs>
          <FillGradient id={fillGradientId} accent={accent} />
        </Defs>

        {/* Layering: baseline, area fill, gridlines, line stroke last — the
            fill's top stop is 28% opaque, so gridlines under it vanish where
            the data is. Zero gets the baseline rule, never a gridline label. */}
        <Line
          x1={paddingLeft}
          x2={paddingLeft + plotWidth}
          y1={baseline}
          y2={baseline}
          stroke={baselineColor}
          strokeWidth={1}
        />

        {revealDone && hasData && area ? <Path d={area} fill={`url(#${fillGradientId})`} /> : null}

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

        {hasData && settledSeries
          ? isolated.map((point, i) => (
              <Circle key={i} cx={point.x} cy={point.y} r={3.5} fill={accent} />
            ))
          : null}

        {interactive && settledSeries ? (
          <>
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
  /** Per-instance SVG gradient/clip ids. */
  fillGradientId: string;
  revealClipId: string;
}

/** The draw-on reveal only; unmounts at settle when the base plot draws the series itself. */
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
  const revealClipProps = useAnimatedProps(() => ({ width: drawProgress.value * width }));

  return (
    <View
      style={[StyleSheet.absoluteFill, styles.revealClip]}
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <Svg width={width} height={height}>
        <Defs>
          <FillGradient id={fillGradientId} accent={accent} />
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

/** X tick labels, hidden from assistive tech as one container (dates live in the summary/value). */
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
      {...webAriaHiddenProps()}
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
            // Absolute placement against the container width keeps each label under its bucket.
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
  /** Root's clamped font-scale primitive, so this leaf needs no subscription of its own. */
  fontScale: number;
}

/** The one leaf that re-renders on a scrub boundary cross; receives finished strings. */
const ChartReadout = React.memo(function ChartReadout({
  activeValueText,
  activeLabelText,
  hasData,
  n,
  unitWord,
  showDragHint,
  fontScale,
}: ChartReadoutProps) {
  // One line at every Dynamic Type size: the value never shrinks, the label
  // ellipsizes. On web the plot is a keyboard slider, so the hint names the keys.
  const dragHintText =
    Platform.OS === 'web' ? 'Drag or use arrow keys to inspect' : 'Drag to inspect';
  // Above the 1.3x cap the long web hint would ellipsize beside the period
  // label, so the period sibling (still in the summary sentence) drops instead.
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
            >
              {`${n} ${unitWord}`}
            </Text>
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
  /** Tab focus captured once, at mount, by the wrapper; stable for the inner's whole life. */
  focusedAtMount: boolean;
  /** Live tab focus mirrored by the wrapper into a stable ref, read at announce time. */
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
  // SVG y labels are not `ui/Text`, so Bold Text resolves here as a primitive prop.
  const boldText = useBoldText();
  const axisFontWeight = boldText ? 700 : 600;
  const svgIdPrefix = useId().replace(/:/g, '');
  const fillGradientId = `${svgIdPrefix}-fill`;
  const revealClipId = `${svgIdPrefix}-reveal`;
  const [width, setWidth] = useState(0);
  const accent = chartLineColor(color, theme.series, theme.colors.accent);

  const onLayout = useCallback(
    (e: LayoutChangeEvent) => {
      const nextWidth = e.nativeEvent.layout.width;
      // Guarded: `onLayout` also fires on pure y-shifts at an unchanged width.
      if (nextWidth > 0 && nextWidth !== width) setWidth(nextWidth);
    },
    [width]
  );
  const chartHeight = height ?? Math.round(Math.min(260, Math.max(190, width * 0.55)));

  /* ------------------------------------------------------ effective data -- */

  // One length for everything, so a mismatched caller plots no phantom point.
  const n = Math.min(timestamps.length, values.length);
  const effTimestamps = useMemo(() => timestamps.slice(0, n), [timestamps, n]);
  const effValues = useMemo(() => values.slice(0, n), [values, n]);

  // Single pass: clamped max (domain), true min/max (domain/captions), data flags.
  const stats = useMemo(() => {
    let maxValue = 0;
    let minValue = 0;
    let displayPeak = 0;
    let seenFinite = false;
    let hasData = false;
    for (const v of effValues) {
      if (v === null || !Number.isFinite(v)) continue;
      if (v > maxValue) maxValue = v;
      if (!seenFinite || v < minValue) minValue = v;
      if (!seenFinite || v > displayPeak) displayPeak = v;
      seenFinite = true;
      if (v !== 0) hasData = true;
    }
    return {
      maxValue,
      minValue: seenFinite ? minValue : 0,
      displayPeak: seenFinite ? displayPeak : 0,
      hasData,
      hasFiniteValue: seenFinite,
    };
  }, [effValues]);
  const { maxValue, minValue, displayPeak, hasData, hasFiniteValue } = stats;
  // Scrubbing requires data: an all-zero/all-unmeasured series exposes no slider.
  const adjustable = scrubbable && n > 1 && hasData;
  const peakIndex = useMemo(() => {
    if (n === 0) return 0;
    const idx = effValues.indexOf(displayPeak);
    return idx >= 0 ? idx : 0;
  }, [effValues, displayPeak, n]);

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

  // Shared font-scale store (not a one-shot read): re-renders past the memo on
  // a mid-session Dynamic Type change, and ignores width-only dimension changes.
  const windowFontScale = useChartFontScale();
  const fontScale = Math.min(windowFontScale, MAX_FONT_SCALE);
  const axisFontSize = 11 * fontScale;
  const axisCharWidth = AXIS_CHAR_WIDTH * fontScale * (boldText ? BOLD_AXIS_CHAR_WIDTH_SCALE : 1);
  const tickLabelWidthBase = TICK_LABEL_WIDTH * fontScale;

  // Gutter derived from the longest tick label in this scale, so labels never clip.
  const axisWidth = useMemo(() => {
    if (!hasData) return MIN_AXIS_WIDTH;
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
  const plotHeight = Math.max(0, chartHeight - PADDING_TOP - CHART_BOTTOM_INSET_PT);
  const baselineY = PADDING_TOP + plotHeight;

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
    // `null`/non-finite stays a gap (`null` point); `ys` still carries its
    // bucket (baseline) so the scrubber snaps to it and the handle parks there.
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
  // Bucket index most recently handed to JS; `onUpdate` de-dups on it so a
  // frame that crosses no boundary never schedules a byte-identical readout.
  const bridgedIndex = useSharedValue(-1);
  // 1 while a pan owns the touch (through its hold + fade), so its release is
  // never read as a tap. The tap path itself never sets it.
  const panActive = useSharedValue(0);
  const tapStartRef = useRef<TapSample | null>(null);
  const [scrubIndex, setScrubIndex] = useState<number | null>(null);

  // Window-tuple change (range/metric switch, bucket roll, or a `hasData`
  // edge on the same timestamps) drops the selection during render, so a
  // stale index never commits against the new series; shared values reset
  // in the effect below. A same-window refetch keeps the tuple.
  const scrubTuple = `${scrubTupleKey(n, effTimestamps[0], effTimestamps[n - 1])}:${hasData ? 1 : 0}`;
  const [prevScrubTuple, setPrevScrubTuple] = useState(scrubTuple);
  if (prevScrubTuple !== scrubTuple) {
    setPrevScrubTuple(scrubTuple);
    setScrubIndex(null);
  }

  const xsRef = geometry.xs;

  const updateCount = useSharedValue(0);
  const lastTickUpdate = useSharedValue(-HAPTIC_MIN_UPDATES);

  const pan = useMemo(
    () =>
      Gesture.Pan()
        .enabled(adjustable)
        .minDistance(0)
        // Horizontal drags scrub; vertical ones fail through to the ScrollView.
        .activeOffsetX([-8, 8])
        .failOffsetY([-8, 8])
        .onBegin((e) => {
          panActive.value = 1;
          scrubActive.value = withTiming(1, { duration: reduceMotion ? 0 : 120 });
          scrubX.value = e.x;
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
          scheduleOnRN(setScrubIndex, idx >= 0 ? idx : null);
          // Tick only on single-bucket steps; a multi-bucket flick is noise.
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
          // fading immediately would destroy it just as the reader looked up.
          // The next pan/tap/AT step cancels this delayed animation (its
          // callback gets `finished=false`), so a stale hold never clears a
          // newer inspection.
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
    // Shared values are stable for the component's life and deliberately absent
    // from deps; naming them would trip the immutability rule on this gesture.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [adjustable, xsRef, reduceMotion]
  );

  /* ------------------------------------------------- adjustable (AT/key) -- */

  const valueFormatter = formatValue ?? (valueKind === 'money' ? formatMoney : formatTokens);

  // Plain handlers, not `useCallback`: they write the shared values the pan
  // gesture writes, and routing those writes through a memo hook trips the
  // compiler's ref tracking on this file (the touch handlers are plain too).
  const selectBucket = (idx: number) => {
    if (n === 0 || !hasData) return;
    const clamped = Math.max(0, Math.min(n - 1, idx));
    bridgedIndex.value = clamped;
    const x = geometry.xs[clamped] ?? geometry.xs[peakIndex];
    if (x !== undefined) scrubX.value = x;
    // No fade: an AT/keyboard selection persists until the next step or window
    // change (assigning here also cancels any pending touch hold/fade).
    scrubActive.value = withTiming(1, { duration: reduceMotion ? 0 : 120 });

    setScrubIndex(clamped);
    const ts = effTimestamps[clamped];
    const v = effValues[clamped];
    // Android only: iOS VoiceOver speaks `accessibilityValue.text`, web speaks
    // `aria-valuetext`; TalkBack does not reliably speak a custom adjustable's value.
    if (Platform.OS === 'android' && ts !== undefined && v !== undefined) {
      AccessibilityInfo.announceForAccessibility(
        `${readoutLabel(ts)}: ${v === null ? '—' : valueFormatter(v)}`
      );
    }
  };

  const handlePlotTouchStart = (event: GestureResponderEvent) => {
    tapStartRef.current = tapSampleFromEvent(event);
    // A new press supersedes a lingering pan hold; a pan `onBegin` for the
    // same touch re-sets `panActive` when the pan actually activates.
    panActive.value = 0;
  };

  const handlePlotTouchEnd = (event: GestureResponderEvent) => {
    if (!scrubbable || n <= 1 || !hasData || geometry.xs.length === 0) return;
    const end = tapSampleFromEvent(event);
    const start = tapStartRef.current;
    tapStartRef.current = null;
    if (!acceptTapInspection({ start, end, panActive: panActive.value === 1 })) return;
    const idx = nearestIndex(geometry.xs, end.x);
    if (idx < 0) return;
    const x = geometry.xs[idx];
    if (x === undefined) return;

    bridgedIndex.value = idx;
    scrubX.value = x;
    scrubActive.value = withTiming(1, { duration: reduceMotion ? 0 : 120 }, (finished) => {
      if (!finished) return;
      // Same hold-then-fade lifetime as the pan's finalize, so a tap and a
      // drag leave a readable inspection for the same beat.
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
  const nowIndex = Math.max(0, Math.min(Math.max(0, n - 1), clampedScrubIndex ?? peakIndex));

  // The inspected bucket's strings, formatted once per index change and shared
  // by the readout leaf, native `accessibilityValue.text` and web `aria-valuetext`.
  const scrubTexts = useMemo(() => {
    const makeText = (idx: number) => {
      const ts = effTimestamps[idx];
      const v = effValues[idx];
      if (ts === undefined || v === undefined) return undefined;
      const label = readoutLabel(ts);
      const value = v === null ? '—' : valueFormatter(v);
      return { label, value, text: `${label}: ${value}` };
    };
    const activeText = clampedScrubIndex !== null ? makeText(clampedScrubIndex) : undefined;
    const nowText = clampedScrubIndex === nowIndex ? activeText : makeText(nowIndex);
    return { activeText, nowText };
  }, [clampedScrubIndex, nowIndex, effTimestamps, effValues, readoutLabel, valueFormatter]);

  // Shared-value half of the tuple reset. The mirror effect is declared after
  // this one, so the clearing commit still sees the previous selection here.
  const prevScrubTupleRef = useRef(scrubTuple);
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

    // Announce the clear so a focused AT user is not silently reset to the
    // peak; gated on live tab focus so a blurred tab never speaks over the
    // foreground screen. `announce()` routes web through its aria-live region.
    if (hadSelection && tabFocusedRef.current) {
      announce('Selection cleared, new window loaded');
    }

    // eslint-disable-next-line react-hooks/exhaustive-deps -- shared values are stable (see the pan gesture)
  }, [scrubTuple]);

  useEffect(() => {
    scrubIndexMirrorRef.current = scrubIndex;
  }, [scrubIndex]);

  // Geometry-only change (e.g. rotation): re-snap a parked `scrubX` to the
  // selected bucket's new x so handle and readout stay on the same bucket.
  const prevXsRef = useRef(geometry.xs);
  useEffect(() => {
    const prevXs = prevXsRef.current;
    prevXsRef.current = geometry.xs;
    if (prevXs === geometry.xs || clampedScrubIndex == null) return;
    const x = geometry.xs[clampedScrubIndex];
    // eslint-disable-next-line react-hooks/immutability -- scrubX is a shared value written from handlers/effects by design
    if (x !== undefined) scrubX.value = x;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- scrubX is stable (see the pan gesture)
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
    // The axis is not mirrored in RTL (bucket x positions are LTR), so neither are the keys.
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

  // Web keyboard support: RNW forwards `onKeyDown` and the aria value props to the DOM node.
  const [plotFocused, setPlotFocused] = useState(false);
  const webPlotProps: ViewProps | undefined =
    Platform.OS === 'web' && adjustable
      ? ({
          tabIndex: 0,
          focusable: true,
          onFocus: () => setPlotFocused(true),
          onBlur: () => setPlotFocused(false),
          onKeyDown: onPlotKeyDown,
          'aria-valuemin': 0,
          'aria-valuemax': Math.max(0, n - 1),
          'aria-valuenow': nowIndex,
          'aria-valuetext': scrubTexts.nowText?.text,
        } as unknown as ViewProps)
      : undefined;

  /* ---------------------------------------------------------- animation -- */

  const drawProgress = useSharedValue(reduceMotion ? 1 : 0);
  const [revealDone, setRevealDone] = useState<boolean>(reduceMotion);
  // The 520ms reveal plays on the first non-empty geometry only, never on
  // every line change (metric/range switches would blank the right edge).
  const revealPlayedRef = useRef(false);

  // Blurred-tab mount or Reduce Motion: settle during render, never animate.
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
      drawProgress.value = withTiming(1, { duration: 0 }, (finished) => {
        if (finished) scheduleOnRN(setRevealDone, true);
      });
      return;
    }
    if (!geometry.line) return;
    revealPlayedRef.current = true;
    drawProgress.value = 0;
    drawProgress.value = withTiming(1, { duration: 520, easing: easeOut(theme) }, (finished) => {
      if (finished) scheduleOnRN(setRevealDone, true);
    });
  }, [geometry.line, revealDone, drawProgress, theme]);

  /* ------------------------------------------------------------- render -- */

  const tickCandidates = useMemo(
    () => selectTickIndices(n, Math.max(2, Math.floor(plotWidth / (tickLabelWidthBase + 16)))),
    [n, plotWidth, tickLabelWidthBase]
  );

  const hourPrecompute = useMemo(
    () =>
      granularity === 'hour' && !formatBucket ? createHourTickPrecompute(effTimestamps) : null,
    [granularity, formatBucket, effTimestamps]
  );

  const tickIndices = useMemo(() => {
    if (tickCandidates.length < 2 || width === 0) return tickCandidates;
    // Thin by real ink boxes against the formatted labels (hour labels come
    // from the precompute, with day-start protection; all else prices its strings).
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

  const hourTickLabels = useMemo(
    () => (hourPrecompute ? hourPrecompute.labelsForSet(tickIndices) : null),
    [hourPrecompute, tickIndices]
  );

  const hourTickDates = useMemo(
    () => tickIndices.map((i) => new Date(effTimestamps[i] ?? 0)),
    [tickIndices, effTimestamps]
  );

  // The uniform tick box fits the widest surviving label (stamped/offset hour
  // labels and custom formatters can far exceed the 48pt base box).
  const tickLabelWidth = useMemo(() => {
    const base = tickLabelWidthBase;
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

  // Zero is its own baseline rule in `chart.baseline` ink, not a gridline.
  const gridTicks = useMemo(() => geometry.ticks.filter((t) => t !== 0), [geometry.ticks]);

  const a11y = useMemo(() => {
    if (accessibilityLabel) return accessibilityLabel;
    if (n === 0) return 'No data in this period';
    // "No activity" is a measured claim (every bucket measured, all zero);
    // a window with no finite value was never measured at all.
    if (!hasData)
      return hasFiniteValue
        ? 'No activity recorded in this period'
        : 'No measured data in this period';
    const total = effValues.reduce<number>(
      (s, v) => saturatedAdd(s, v !== null && Number.isFinite(v) ? v : 0),
      0
    );
    const peakTs = effTimestamps[peakIndex];
    // A peak tied at the formatted value names no single date, so the date clause drops.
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
      {/* Static summary sibling; the readout leaf inside it is the only part that re-renders on a scrub. */}
      <View accessible accessibilityRole="image" accessibilityLabel={a11y}>
        <ChartReadout
          activeValueText={scrubTexts.activeText?.value}
          activeLabelText={scrubTexts.activeText?.label}
          hasData={hasData}
          n={n}
          unitWord={unitWord}
          showDragHint={adjustable}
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
          // Short name only: the full total/peak sentence is the summary sibling's label.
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
              ? { min: 0, max: Math.max(0, n - 1), now: nowIndex, text: scrubTexts.nowText?.text }
              : undefined
          }
          onAccessibilityAction={adjustable ? onAccessibilityAction : undefined}
          onTouchStart={handlePlotTouchStart}
          onTouchEnd={handlePlotTouchEnd}
        >
          {/* Reveal overlay as a sibling before the base Svg (bottom layer);
              it unmounts at settle and the base Svg draws the series itself. */}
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
              interactive={adjustable}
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
 * Exported chart: a thin wrapper owning the tab-focus subscription so a focus
 * flip re-renders only this shell. Mount-time focus is captured once; the
 * memoised inner's reveal latch reads only that mount value.
 */
export const TimeSeriesChart = React.memo(function TimeSeriesChart(props: TimeSeriesChartProps) {
  const focusedTab = useTabFocused();
  const [focusedAtMount] = useState(() => focusedTab);
  // Live-focus mirror for the inner's announce gate, updated on every wrapper render.
  const tabFocusedRef = useRef(focusedTab);
  // eslint-disable-next-line react-hooks/refs -- deliberate live mirror: the wrapper re-renders on every focus flip, the inner only reads it in an effect
  tabFocusedRef.current = focusedTab;
  return (
    <TimeSeriesChartInner
      {...props}
      focusedAtMount={focusedAtMount}
      tabFocusedRef={tabFocusedRef}
    />
  );
});
