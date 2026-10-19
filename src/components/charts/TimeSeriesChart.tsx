/**
 * Time-series chart: area + line, gridlines, x labels, and a scrubber.
 *
 * Performance contract, because this is the one chart that redraws on every
 * pull-to-refresh and animates on every pan:
 *
 *   - The path, its gradient fill and the gridlines are static per data
 *     change, so they are plain `Path`/`Line` elements, never animated ones.
 *   - The draw-on reveal clips a *sibling* view rather than animating
 *     `strokeDashoffset` along a 90-point path, which is not reliably
 *     UI-thread drivable on Fabric and visibly stutters. The clip has to be a
 *     plain `View` around a second `Svg`: React Native does not clip a
 *     `View` nested inside an `<Svg>` (react-native-svg has no such
 *     structure), and it does not clip an animated node unless `overflow:
 *     'hidden'` is set on something above it. The `tsFill` gradient is defined
 *     inside the overlay's own `Svg` because a `fill="url(#id)"` reference
 *     resolves within one SVG document.
 *   - The scrubber runs entirely on the UI thread. The pan gesture writes a
 *     shared value; the crosshair and handle read it through
 *     `useAnimatedProps` (SVG attributes, not `style`, which react-native-svg
 *     does not accept animated). Only the *text* readout — which cannot live
 *     on the UI thread — bridges back, and it bridges the nearest bucket
 *     *index* rather than a coordinate, so the JS side does one lookup.
 *   - When Reduce Motion is on there is no draw-on and no handle pulse; the
 *     chart simply appears, fully drawn.
 */

import React, { useCallback, useMemo, useState } from 'react';
import { StyleSheet, View, type LayoutChangeEvent } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  Easing,
  useAnimatedProps,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import Svg, {
  Circle,
  Defs,
  Line,
  LinearGradient,
  Path,
  Rect,
  Stop,
  Text as SvgText,
} from 'react-native-svg';
import { scheduleOnRN } from 'react-native-worklets';

import { formatBucketLabel } from '../../lib/format/dates';
import { formatMoney, formatTickValue, formatTokens } from '../../lib/format/numbers';
import { useReduceMotion, useTheme } from '../../theme/ThemeProvider';
import { Text } from '../ui/Text';
import { linearPath, linearScale, nearestIndex, selectTickIndices, timeScale } from './geometry';

const AnimatedRect = Animated.createAnimatedComponent(Rect);
const AnimatedCircle = Animated.createAnimatedComponent(Circle);
const AnimatedView = Animated.createAnimatedComponent(View);

const PADDING_TOP = 12;
const PADDING_BOTTOM = 22;
/** Gutter for the y-axis labels, so the gridlines advertise a readable scale. */
const AXIS_WIDTH = 40;
const PADDING_LEFT = AXIS_WIDTH + 4;
const PADDING_RIGHT = 8;
const TICK_LABEL_WIDTH = 48;

export interface TimeSeriesChartProps {
  /** X values as epoch ms, ascending. */
  timestamps: readonly number[];
  /** Y values, same length. */
  values: readonly number[];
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
  /** Overrides the generated screen-reader summary. */
  accessibilityLabel?: string;
}

export function TimeSeriesChart({
  timestamps,
  values,
  granularity,
  valueKind = 'money',
  height = 200,
  color,
  showAxis = true,
  scrubbable = true,
  formatValue,
  accessibilityLabel,
}: TimeSeriesChartProps) {
  const theme = useTheme();
  const reduceMotion = useReduceMotion();
  const [width, setWidth] = useState(0);
  const accent = color ?? theme.colors.accent;

  const onLayout = useCallback((e: LayoutChangeEvent) => {
    setWidth(e.nativeEvent.layout.width);
  }, []);

  const plotWidth = Math.max(0, width - PADDING_LEFT - PADDING_RIGHT);
  const plotHeight = Math.max(0, height - PADDING_TOP - (showAxis ? PADDING_BOTTOM : 0));

  const maxValue = useMemo(
    () => values.reduce((m, v) => (Number.isFinite(v) && v > m ? v : m), 0),
    [values]
  );
  const hasData = values.length > 0 && maxValue > 0;

  // One scale instance shared by the gridlines and the data path, so the
  // y-axis cannot drift between the two.
  const yScale = useMemo(
    () => linearScale([0, maxValue || 1], [PADDING_TOP + plotHeight, PADDING_TOP]),
    [maxValue, plotHeight]
  );

  const geometry = useMemo(() => {
    const empty = {
      line: '',
      area: '',
      xs: [] as number[],
      ys: [] as number[],
      baseline: PADDING_TOP + plotHeight,
      ticks: [] as number[],
    };
    if (width === 0 || timestamps.length === 0) return empty;

    const xScale = timeScale(
      [timestamps[0] ?? 0, timestamps[timestamps.length - 1] ?? 1],
      [PADDING_LEFT, PADDING_LEFT + plotWidth],
      4
    );
    const xs = timestamps.map((t) => xScale(t));
    const ys = values.map((v) => yScale(Number.isFinite(v) ? v : 0));
    const points = xs.map((x, i) => ({ x, y: ys[i] ?? PADDING_TOP }));
    const line = linearPath(points);

    const baseline = PADDING_TOP + plotHeight;
    const firstX = points[0]?.x ?? 0;
    const lastX = points[points.length - 1]?.x ?? 0;
    const area =
      hasData && points.length > 1
        ? `${line} L ${lastX} ${baseline} L ${firstX} ${baseline} Z`
        : '';

    return { line, area, xs, ys, baseline, ticks: yScale.ticks };
  }, [width, timestamps, values, plotWidth, plotHeight, yScale, hasData]);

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
  const [scrubIndex, setScrubIndex] = useState<number | null>(null);

  const xsRef = geometry.xs;
  const ysRef = geometry.ys;

  const pan = useMemo(
    () =>
      Gesture.Pan()
        .enabled(scrubbable && timestamps.length > 1)
        .minDistance(0)
        .onBegin((e) => {
          scrubActive.value = withTiming(1, { duration: 120 });
          scrubX.value = e.x;
          // Cleared so the first `onUpdate` of this gesture always bridges,
          // even if it lands on the bucket the previous gesture ended on.
          bridgedIndex.value = -1;
        })
        .onUpdate((e) => {
          scrubX.value = e.x;
          const idx = nearestIndex(xsRef, e.x);
          if (idx === bridgedIndex.value) return;
          bridgedIndex.value = idx;
          scheduleOnRN(setScrubIndex, idx >= 0 ? idx : null);
        })
        .onFinalize(() => {
          // The crosshair takes SCRUB_FADE_MS to disappear, so the bridged
          // index is dropped from the *animation's* completion callback rather
          // than synchronously: clearing it here would snap the readout back
          // to the "N days / peak X" summary while the crosshair was still
          // visible, and never clearing it left the readout pinned to one
          // bucket for the rest of the screen's life, crosshair invisible.
          scrubActive.value = withTiming(0, { duration: SCRUB_FADE_MS }, (finished) => {
            if (finished) scheduleOnRN(setScrubIndex, null);
          });
        }),
    // The shared values are deliberately absent from the dependency list. A
    // `useSharedValue` is a stable ref for the life of the component, and
    // naming it as a dependency is what makes `react-hooks/immutability` treat
    // it as frozen — which is exactly the opposite of what a gesture callback
    // is for. Adding them here to satisfy `exhaustive-deps` reintroduces that
    // error, so the rule is suppressed on this one call with this reason.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [scrubbable, timestamps.length, xsRef]
  );

  const crosshairProps = useAnimatedProps(() => ({
    x: scrubX.value - 0.5,
    opacity: scrubActive.value,
  }));

  const handleProps = useAnimatedProps(() => {
    const idx = nearestIndex(xsRef, scrubX.value);
    const y = idx >= 0 ? (ysRef[idx] ?? PADDING_TOP) : PADDING_TOP;
    return {
      cx: scrubX.value,
      cy: y,
      opacity: scrubActive.value,
    };
  });

  /* ---------------------------------------------------------- animation -- */

  const drawProgress = useSharedValue(reduceMotion ? 1 : 0);

  React.useEffect(() => {
    if (reduceMotion) {
      drawProgress.value = 1;
      return;
    }
    drawProgress.value = 0;
    drawProgress.value = withTiming(1, { duration: 520, easing: Easing.out(Easing.cubic) });
  }, [geometry.line, reduceMotion, drawProgress]);

  const revealStyle = useAnimatedStyle(() => ({ width: `${drawProgress.value * 100}%` }));

  /* ------------------------------------------------------------- render -- */

  const valueFormatter = formatValue ?? (valueKind === 'money' ? formatMoney : formatTokens);
  const activeIndex = scrubIndex;
  const activeTimestamp = activeIndex !== null ? timestamps[activeIndex] : undefined;
  const activeValue = activeIndex !== null ? values[activeIndex] : undefined;

  const tickIndices = useMemo(
    () =>
      selectTickIndices(
        timestamps.length,
        Math.max(2, Math.floor(plotWidth / (TICK_LABEL_WIDTH + 16)))
      ),
    [timestamps.length, plotWidth]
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
    if (timestamps.length === 0) return 'No data in this period';
    if (!hasData) return 'No activity recorded in this period';
    const total = values.reduce((s, v) => s + (Number.isFinite(v) ? v : 0), 0);
    const peak = Math.max(...values);
    const peakIdx = values.indexOf(peak);
    const peakTs = peakIdx >= 0 ? timestamps[peakIdx] : undefined;
    return [
      `${valueKind === 'money' ? 'Spend' : 'Activity'} over ${timestamps.length} periods`,
      `total ${valueFormatter(total)}`,
      `peak ${valueFormatter(peak)}${peakTs !== undefined ? ` on ${formatBucketLabel(new Date(peakTs), granularity)}` : ''}`,
    ].join(', ');
  }, [accessibilityLabel, timestamps, values, hasData, valueKind, valueFormatter, granularity]);

  const unitWord = granularity === 'hour' ? 'hours' : granularity === 'week' ? 'weeks' : 'days';

  return (
    <View onLayout={onLayout} accessible accessibilityRole="image" accessibilityLabel={a11y}>
      {/* The readout lives above the plot so the chart never resizes mid-scrub. */}
      <View style={styles.readout}>
        {activeTimestamp !== undefined && activeValue !== undefined ? (
          <>
            <Text variant="captionStrong" tone="primary" tabular>
              {valueFormatter(activeValue)}
            </Text>
            <Text variant="caption" tone="tertiary">
              {formatBucketLabel(new Date(activeTimestamp), granularity)}
            </Text>
          </>
        ) : hasData ? (
          <>
            <Text variant="caption" tone="tertiary">{`${values.length} ${unitWord}`}</Text>
            <Text variant="caption" tone="tertiary" tabular>
              peak {valueFormatter(maxValue)}
            </Text>
          </>
        ) : null}
      </View>

      <GestureDetector gesture={pan}>
        <View
          style={{ height }}
          onTouchEnd={(e) => {
            if (scrubbable && geometry.xs.length > 0) {
              const idx = nearestIndex(geometry.xs, e.nativeEvent.locationX);
              // Kept in step with the pan handler, so the invariant is simply
              // "this is the last bucket JS was told about" no matter which
              // path delivered it.
              bridgedIndex.value = idx;
              setScrubIndex(idx >= 0 ? idx : null);
            }
          }}
        >
          {width > 0 ? (
            <Svg width={width} height={height}>
              <Defs>
                <LinearGradient id="tsFill" x1="0" y1="0" x2="0" y2="1">
                  <Stop offset="0" stopColor={accent} stopOpacity={0.28} />
                  <Stop offset="1" stopColor={accent} stopOpacity={0.02} />
                </LinearGradient>
              </Defs>

              {/* Horizontal gridlines only — vertical ones on a dense time
                  axis are pure noise. Each is labelled: an unlabelled gridline
                  advertises a scale the reader cannot read a single value off,
                  which is the difference between a chart and decoration. Zero
                  is excluded — it gets the baseline rule below.

                  Gated on `hasData`, because the domain is `[0, maxValue || 1]`
                  and the `|| 1` is a divide-by-zero guard, not a scale: an
                  all-zero series drew "$0.50" and "$1.00" gridlines beside an
                  empty plot, inventing a range the account never spent in. */}
              {showAxis && hasData
                ? gridTicks.map((t) => (
                    <React.Fragment key={`grid-${t}`}>
                      <Line
                        x1={PADDING_LEFT}
                        x2={PADDING_LEFT + plotWidth}
                        y1={yScale(t)}
                        y2={yScale(t)}
                        stroke={theme.chart.gridline}
                        strokeWidth={1}
                      />
                      <SvgText
                        x={AXIS_WIDTH - 4}
                        y={yScale(t) + 4}
                        fill={theme.chart.axisLabel}
                        fontSize={11}
                        textAnchor="end"
                      >
                        {formatTickValue(t, valueKind)}
                      </SvgText>
                    </React.Fragment>
                  ))
                : null}

              {/* The zero / baseline rule. Drawn whether or not there is data:
                  with data it is the floor every value is read against, and
                  without data it is the only thing in the plot. */}
              <Line
                x1={PADDING_LEFT}
                x2={PADDING_LEFT + plotWidth}
                y1={geometry.baseline}
                y2={geometry.baseline}
                stroke={theme.chart.baseline}
                strokeWidth={1}
              />

              {scrubbable && timestamps.length > 1 ? (
                <>
                  {/* §6.4's crosshair: the text ink at 40 % (dark) / 24 %
                      (light), not at full strength. At full strength it reads
                      as a data mark and competes with the series it is
                      measuring; the fade on `opacity` is the scrub's own
                      appear/disappear, and it is separate from this alpha. */}
                  <AnimatedRect
                    y={PADDING_TOP}
                    width={1}
                    height={plotHeight}
                    fill={theme.chart.crosshair}
                    fillOpacity={theme.chart.crosshairOpacity}
                    animatedProps={crosshairProps}
                  />
                  <AnimatedCircle r={5} fill={accent} animatedProps={handleProps} />
                </>
              ) : null}
            </Svg>
          ) : null}

          {/* The draw-on reveal, as a *sibling* of the outer Svg rather than a
              child of it. Inside the Svg it was an RN View in a structure
              react-native-svg does not support, and with no `overflow: 'hidden'`
              anywhere above it the inner Svg painted at full width on frame one —
              so the 520ms animation cost a UI-thread frame per tick and changed
              nothing. The clip lives on this static wrapper so the animated node
              grows *inside* a fixed box, and the gradient is redefined here
              because a `url(#tsFill)` reference resolves within one SVG
              document. The overlay is the data layer only: gridlines and the
              crosshair stay un-clipped and fully visible during the reveal. */}
          {width > 0 && hasData && geometry.line ? (
            <View
              style={[StyleSheet.absoluteFill, styles.revealClip]}
              pointerEvents="none"
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
            >
              <AnimatedView style={[StyleSheet.absoluteFill, revealStyle]}>
                <Svg width={width} height={height}>
                  <Defs>
                    <LinearGradient id="tsFill" x1="0" y1="0" x2="0" y2="1">
                      <Stop offset="0" stopColor={accent} stopOpacity={0.28} />
                      <Stop offset="1" stopColor={accent} stopOpacity={0.02} />
                    </LinearGradient>
                  </Defs>
                  {geometry.area ? <Path d={geometry.area} fill="url(#tsFill)" /> : null}
                  <Path
                    d={geometry.line}
                    stroke={accent}
                    strokeWidth={2}
                    fill="none"
                    strokeLinejoin="round"
                    strokeLinecap="round"
                  />
                </Svg>
              </AnimatedView>
            </View>
          ) : null}
        </View>
      </GestureDetector>

      {showAxis && width > 0 ? (
        <View style={[styles.axis, { height: PADDING_BOTTOM }]}>
          {tickIndices.map((i) => {
            const t = timestamps[i];
            if (t === undefined) return null;
            const x = geometry.xs[i] ?? 0;
            return (
              <Text
                key={i}
                variant="micro"
                tone="tertiary"
                numberOfLines={1}
                // Absolute placement keeps each label under its own bucket, so
                // a thinned tick set stays aligned to the data instead of
                // being justified across the full width.
                style={[
                  styles.tick,
                  {
                    left: Math.max(
                      0,
                      Math.min(x - TICK_LABEL_WIDTH / 2, plotWidth - TICK_LABEL_WIDTH)
                    ),
                  },
                ]}
              >
                {formatBucketLabel(new Date(t), granularity)}
              </Text>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}

/** How long the crosshair takes to fade, and so how long the readout holds. */
const SCRUB_FADE_MS = 180;

const styles = StyleSheet.create({
  revealClip: { overflow: 'hidden' },
  readout: { flexDirection: 'row', alignItems: 'baseline', gap: 8, minHeight: 22 },
  axis: { position: 'relative' },
  tick: { position: 'absolute', width: TICK_LABEL_WIDTH, textAlign: 'center' },
});
