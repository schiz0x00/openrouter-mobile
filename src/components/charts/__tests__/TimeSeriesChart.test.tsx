/**
 * The chart's y-axis, asserted on the SVG host tree.
 *
 * Two things make this file unusual, and both are the point of it:
 *
 *   - The labels are `RNSVGText`, and React Native Testing Library's text
 *     queries only match RN's own `Text`/`RCTText` hosts. So the assertions
 *     walk the host tree by name instead of using `getByText`.
 *   - The chart draws nothing until it has been measured, and no layout pass
 *     runs in a test. Without firing `layout` by hand every assertion below
 *     would pass against *any* chart, including one that prints a scale over no
 *     data — which is exactly the defect these tests exist to hold down.
 */

import { AccessibilityInfo, Dimensions, I18nManager, Platform, StyleSheet } from 'react-native';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { RenderResult } from '@testing-library/react-native';
import { act, fireEvent, waitFor } from '@testing-library/react-native';
import React from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { formatDurationAxis } from '../../../lib/format/numbers';
import { darkTheme, lightTheme } from '../../../theme/tokens';
import { resetAccessibilityPreferencesForTests, ThemeProvider } from '../../../theme/ThemeProvider';
import { renderScreen, setIsFocused } from '../../../testing/screen';
import { linearPathWithGaps } from '../geometry';
import {
  acceptTapInspection,
  areaPathWithGaps,
  CHART_BOTTOM_INSET_PT,
  chartDomainMax,
  chartLineColor,
  contiguousSegments,
  createHourTickPrecompute,
  hourAxisTickLabel,
  isFirstTickOfNewLocalDay,
  isolatedPoints,
  readoutMinHeight,
  resolveScrubIndex,
  SCRUB_FADE_MS,
  SCRUB_HOLD_MS,
  scrubTupleKey,
  thinCollidingTickIndices,
  tickLabelBox,
  timeUnitWord,
  TimeSeriesChart,
  type TimeSeriesChartProps,
} from '../TimeSeriesChart';

const DAY = 24 * 60 * 60 * 1000;
/** A fixed Monday, so the bucket labels are stable across runs. */
const START = Date.UTC(2026, 0, 5);

/** Epoch-ms timestamps, one per value. */
function timestamps(count: number): number[] {
  return Array.from({ length: count }, (_, i) => START + i * DAY);
}

/** Renders a measured chart: the axis only exists after a layout pass. */
async function renderChart(
  values: readonly (number | null)[],
  props: Partial<TimeSeriesChartProps> = {}
): Promise<RenderResult> {
  const result = await renderScreen(
    <TimeSeriesChart
      timestamps={timestamps(values.length)}
      values={values}
      granularity="day"
      {...props}
    />
  );
  // The layout handler lives on the outer (non-accessible) wrapper: the
  // summary node is a sibling `image`, the plot an `adjustable`.
  const frame = result.getByTestId('time-series-chart');
  await act(async () => {
    await fireEvent(frame, 'layout', {
      nativeEvent: { layout: { x: 0, y: 0, width: 320, height: 180 } },
    });
  });
  return result;
}

/**
 * Re-render a chart with new data under the same provider nesting
 * `renderScreen` mounts (a bare element would remount and drop chart state,
 * making reset assertions pass vacuously).
 */
async function rerenderChart(
  result: RenderResult,
  timestamps: readonly number[],
  values: readonly (number | null)[],
  props: Partial<TimeSeriesChartProps> = {}
): Promise<void> {
  await act(async () => {
    result.rerender(
      <SafeAreaProvider
        initialMetrics={{
          frame: { x: 0, y: 0, width: 390, height: 844 },
          insets: { top: 47, left: 0, right: 0, bottom: 34 },
        }}
      >
        <QueryClientProvider client={new QueryClient()}>
          <ThemeProvider>
            <TimeSeriesChart timestamps={timestamps} values={values} granularity="day" {...props} />
          </ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>
    );
  });
}

/** Pin `Platform.OS` for one test (restored by the caller). */
function setPlatformOS(os: Platform['OS']) {
  Object.defineProperty(Platform, 'OS', { value: os, configurable: true });
}

/** Every host element of one react-native-svg type, in tree order. */
function hosts(result: RenderResult, type: string) {
  const root = result.root;
  if (root === null) throw new Error('The chart did not commit a tree');
  // `queryAll`, not `findAll`: RNTL 14 renders through `test-renderer`, whose
  // `TestInstance` is DOM-like (`queryAll(predicate)`) rather than
  // react-test-renderer's `root.findAll`.
  return root.queryAll((node) => node.type === type);
}

/**
 * The text of one host element. react-native-svg turns an `SvgText`'s string
 * child into a nested `RNSVGTSpan` host carrying the string as its `content`
 * prop — so the walk recurses and collects `content` at every level (the
 * direct-children-only version silently read every tick as `''`).
 */
function textOf(node: { children: unknown[]; props?: { content?: unknown } }): string {
  const own = typeof node.props?.content === 'string' ? node.props.content : '';
  return (
    own +
    node.children
      .map((child) => {
        if (typeof child === 'string') return child;
        if (child && typeof child === 'object' && 'children' in child) {
          return textOf(child as { children: unknown[]; props?: { content?: unknown } });
        }
        return '';
      })
      .join('')
  );
}

/**
 * The chart reads its font scale from the shared `useChartFontScale` store
 * (RankedBars), whose single `Dimensions` listener `Dimensions.set` drives
 * — the same lever the RankedBars/DonutChart suites use. (The old one-shot
 * `PixelRatio.getFontScale()` spy no longer reaches the chart, and neither
 * does a per-instance `useWindowDimensions` subscription.)
 */
function setWindowFontScale(fontScale: number) {
  const win = { width: 360, height: 800, scale: 2, fontScale };
  Dimensions.set({ window: win, screen: win } as never);
}

/**
 * The x tick labels with their box widths. The tick axis is hidden from
 * assistive tech as one container, so text queries skip it — walk the host
 * tree under that container instead (same approach as the `Jan 5` check in
 * the a11y-hidden test above).
 */
function tickLabels(
  result: RenderResult,
  axisPattern: RegExp = /AM|PM/
): { text: string; width: number }[] {
  const hidden = result.root?.queryAll((n) => n.props?.accessibilityElementsHidden === true) ?? [];
  const axis = hidden.find((node) => axisPattern.test(textOf(node)));
  if (!axis) return [];
  const out: { text: string; width: number }[] = [];
  const walk = (node: {
    children: unknown[];
    props?: Record<string, unknown>;
    type?: unknown;
  }): void => {
    for (const child of node.children) {
      if (!child || typeof child !== 'object') continue;
      const c = child as typeof node;
      if (typeof c.type === 'string') {
        const text = textOf(c);
        if (text) {
          out.push({
            text,
            width: Number(
              (StyleSheet.flatten(c.props?.style as never) as { width?: number } | undefined)?.width
            ),
          });
          // Nested text hosts repeat the same string; the outer host (the
          // one carrying the tick-box style) is the label.
          continue;
        }
      }
      walk(c);
    }
  };
  walk(axis);
  return out;
}

describe('the y-axis', () => {
  it('does not invent a scale for a series that is all zeros', async () => {
    const result = await renderChart([0, 0, 0, 0, 0, 0, 0]);

    // No labelled gridline at all. The domain here is `[0, maxValue || 1]`, so
    // the axis used to print "$0.50" and "$1.00" — a range fabricated by the
    // formatter, on a plot with nothing in it.
    expect(hosts(result, 'RNSVGText')).toHaveLength(0);
    // The baseline rule survives: without data it is the only thing in the
    // plot, and it is what tells the reader the floor is zero.
    expect(hosts(result, 'RNSVGLine')).toHaveLength(1);

    // And the chart says so in words rather than reporting a peak of $0.00.
    expect(result.getByLabelText('No activity recorded in this period')).toBeTruthy();
    expect(result.queryByText(/peak/)).toBeNull();
  });

  it('labels a readable scale once there is something to read', async () => {
    const result = await renderChart([0.4, 0, 1.2, 0.6, 0, 0, 0.9]);

    const labels = hosts(result, 'RNSVGText').map(textOf);
    expect(labels.length).toBeGreaterThan(0);
    // Zero is the baseline rule, never a gridline label, so no label is "$0".
    expect(labels).not.toContain('$0');
    // Every gridline is drawn *and* labelled: an unlabelled rule advertises a
    // scale nobody can read a value off.
    expect(hosts(result, 'RNSVGLine')).toHaveLength(labels.length + 1);
    // Peak lives in the a11y summary, not duplicated in the visible readout (#19).
    expect(result.getByLabelText(/peak \$1\.20/)).toBeTruthy();
    expect(result.queryByText('peak $1.20')).toBeNull();
  });

  it('draws the zero line in the baseline ink, never the gridline ink', async () => {
    const result = await renderChart([0.4, 0, 1.2, 0.6, 0, 0, 0.9]);

    const lines = hosts(result, 'RNSVGLine');
    expect(lines.length).toBeGreaterThan(1);
    // First line is the baseline rule (painted under the area fill); every
    // later line is a labelled gridline (painted over it). The two inks must
    // differ — the baseline is pinned at the 3:1 non-text floor in
    // `tokens.test.ts`, the gridline deliberately is not.
    const baselineStroke = lines[0]?.props.stroke;
    const gridlineStroke = lines[1]?.props.stroke;
    expect(baselineStroke).toBeTruthy();
    expect(baselineStroke).not.toEqual(gridlineStroke);
    for (const line of lines.slice(1)) {
      expect(line.props.stroke).toEqual(gridlineStroke);
    }
  });

  it('labels a sub-cent domain with distinct ticks, never repeated `<$0.01` (charts#2)', async () => {
    const result = await renderChart([0.001, 0.004, 0.002, 0.003]);

    const labels = hosts(result, 'RNSVGText').map(textOf);
    expect(labels.length).toBeGreaterThan(1);
    expect(new Set(labels).size).toBe(labels.length);
    expect(labels).not.toContain('<$0.01');
    expect(labels).toContain('$0.004');
  });

  it('routes axis ticks through `formatTick` when a caller supplies one (overview-usage#5)', async () => {
    // The latency case: duration ticks are `2s`, never the compact count
    // formatter's `2K`.
    const result = await renderChart([500, 2000, 3000, 1200], {
      valueKind: 'count',
      formatTick: formatDurationAxis,
    });

    const labels = hosts(result, 'RNSVGText').map(textOf);
    expect(labels).toContain('2s');
    expect(labels).not.toContain('2K');
  });

  it('uses integral ticks for a count axis: a max of 1 shows no `0.5` tick', async () => {
    const result = await renderChart([0, 1, 0, 1], { valueKind: 'count' });

    const labels = hosts(result, 'RNSVGText').map(textOf);
    expect(labels.length).toBeGreaterThan(0);
    // `niceTicks(0, 1)` steps by 0.5 — half a request on the axis of a
    // day-one account. Count axes take `countTicksFor`, so every label is a
    // whole number and the top gridline is the `1` itself.
    expect(labels).not.toContain('0.5');
    expect(labels.some((label) => label.includes('0.5'))).toBe(false);
    expect(labels).toContain('1');
  });

  it('paints gridlines over the area fill, with the line stroke last', async () => {
    // Blurred mount: settled series in the base Svg alone (no reveal overlay
    // sibling), so host order is the settled paint order.
    setIsFocused(false);
    const result = await renderChart([0.4, 0, 1.2, 0.6]);
    const nodes =
      result.root?.queryAll((n) => n.type === 'RNSVGLine' || n.type === 'RNSVGPath') ?? [];
    const baselineIdx = nodes.findIndex((n) => n.type === 'RNSVGLine');
    const areaIdx = nodes.findIndex(
      (n) => n.type === 'RNSVGPath' && String(n.props.d).includes('Z')
    );
    const gridlineIdx = nodes.findIndex((n, i) => n.type === 'RNSVGLine' && i > baselineIdx);
    const strokeIdx = nodes.findIndex((n) => n.type === 'RNSVGPath' && n.props.strokeWidth === 2);
    expect(baselineIdx).toBeGreaterThanOrEqual(0);
    expect(areaIdx).toBeGreaterThan(baselineIdx);
    expect(gridlineIdx).toBeGreaterThan(areaIdx);
    expect(strokeIdx).toBeGreaterThan(gridlineIdx);
  });

  it('keeps only a stroke inset below the baseline inside the Svg (no dead strip)', async () => {
    setIsFocused(false);
    const result = await renderChart([0.4, 0, 1.2, 0.6]);
    const lines = hosts(result, 'RNSVGLine');
    // Chart height at 320pt wide is the 190pt floor; the baseline (first
    // line, under the fill) sits a couple of points above the Svg's bottom
    // edge — not a full 22pt tick-row higher, which stranded the labels a
    // dead strip below the axis.
    expect(Number(lines[0]?.props.y1)).toBe(190 - CHART_BOTTOM_INSET_PT);
    expect(CHART_BOTTOM_INSET_PT).toBeLessThanOrEqual(4);
  });

  it('reaches the top gridline: the peak domain extends past the data max (charts#3)', async () => {
    const result = await renderChart([0.4, 0, 1.2, 0.6]);

    // Max 1.2 → domain ceiling 1.5, so `$1.5` (trailing zeros trimmed by the
    // axis formatter) is the top labelled gridline and the peak reads below
    // it rather than above the last line.
    const labels = hosts(result, 'RNSVGText').map(textOf);
    expect(labels).toContain('$1.5');
  });
});

describe('layout measurement', () => {
  it('ignores same-width y-shift layouts but honours a real width change', async () => {
    // Blurred mount: settled series in the base Svg alone, so the line path
    // asserted below is the only one drawn.
    setIsFocused(false);
    const result = await renderChart([0.4, 0, 1.2, 0.6]);
    const lineD = () =>
      String(hosts(result, 'RNSVGPath').find((p) => p.props.strokeWidth === 2)?.props.d ?? '');
    const frame = result.getByTestId('time-series-chart');
    const initial = lineD();
    expect(initial).toBeTruthy();

    // A pure y-shift at the same width (320, as fired by renderChart) must
    // not perturb the geometry — the guarded handler drops it instead of
    // re-rendering the chart root to the same width.
    await act(async () => {
      await fireEvent(frame, 'layout', {
        nativeEvent: { layout: { x: 0, y: 48, width: 320, height: 180 } },
      });
    });
    expect(lineD()).toBe(initial);

    // A real width change still lands: the narrower plot redraws the line.
    await act(async () => {
      await fireEvent(frame, 'layout', {
        nativeEvent: { layout: { x: 0, y: 48, width: 200, height: 180 } },
      });
    });
    expect(lineD()).toBeTruthy();
    expect(lineD()).not.toBe(initial);
  });
});

describe('the adjustable plot (a11y-platform#0)', () => {
  it('parks `now` on the peak bucket before any interaction', async () => {
    const result = await renderChart([0.4, 0, 1.2, 0.6]);

    const plot = result.getByRole('adjustable');
    expect(plot.props.accessibilityValue).toMatchObject({ min: 0, max: 3, now: 2 });
  });

  it('increment/decrement step the bucket, sync the readout and announce it (Android)', async () => {
    // The manual announce is Android-only now: iOS VoiceOver speaks
    // `accessibilityValue.text` itself (pinned separately below), and
    // announcing the identical string there spoke every step twice.
    const originalOS = Platform.OS;
    setPlatformOS('android');
    const announce = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    try {
      const result = await renderChart([0.4, 0, 1.2, 0.6]);
      const plot = result.getByRole('adjustable');

      // Peak is index 2 (Jan 7, $1.20). Increment steps to index 3.
      await act(async () => {
        await fireEvent(plot, 'accessibilityAction', {
          nativeEvent: { actionName: 'increment' },
        });
      });
      expect(announce).toHaveBeenCalledWith('Jan 8: $0.6000');
      expect(result.getByText('$0.6000')).toBeTruthy();
      expect(result.getByRole('adjustable').props.accessibilityValue).toMatchObject({
        now: 3,
      });

      // Decrement twice lands on index 1 (Jan 6, $0.00).
      await act(async () => {
        await fireEvent(plot, 'accessibilityAction', {
          nativeEvent: { actionName: 'decrement' },
        });
      });
      await act(async () => {
        await fireEvent(plot, 'accessibilityAction', {
          nativeEvent: { actionName: 'decrement' },
        });
      });
      expect(announce).toHaveBeenLastCalledWith('Jan 6: $0.00');
      expect(result.getByRole('adjustable').props.accessibilityValue).toMatchObject({
        now: 1,
      });
    } finally {
      announce.mockRestore();
      setPlatformOS(originalOS);
    }
  });

  it('does not manually announce on iOS, where the adjustable value text is spoken', async () => {
    const originalOS = Platform.OS;
    setPlatformOS('ios');
    const announce = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    try {
      const result = await renderChart([0.4, 0, 1.2, 0.6]);
      await act(async () => {
        await fireEvent(result.getByRole('adjustable'), 'accessibilityAction', {
          nativeEvent: { actionName: 'increment' },
        });
      });
      expect(announce).not.toHaveBeenCalled();
      // …but the value VoiceOver reads is updated to the stepped bucket.
      expect(result.getByRole('adjustable').props.accessibilityValue).toMatchObject({
        now: 3,
        text: 'Jan 8: $0.6000',
      });
      expect(result.getByText('$0.6000')).toBeTruthy();
    } finally {
      announce.mockRestore();
      setPlatformOS(originalOS);
    }
  });

  it('steps ArrowRight to the next bucket on web even when RTL is on', async () => {
    // The axis itself is never mirrored (bucket x positions are LTR), so
    // the keyboard must not flip either: flipping by `isRTL` moved the
    // visible handle left on ArrowRight while the AT increment action in
    // the same component stepped right — two paths, opposite directions.
    const originalOS = Platform.OS;
    const originalIsRTL = I18nManager.isRTL;
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    I18nManager.isRTL = true;
    const announce = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    try {
      const result = await renderChart([0.4, 0, 1.2, 0.6]);
      const plot = result.getByRole('adjustable');
      // Web speaks the bucket from `aria-valuetext` (RNW maps the slider
      // value to it and drops the `accessibilityValue` object): parked on
      // the peak it already reads `Jan 7: $1.20`, never a bare index.
      expect(plot.props['aria-valuetext']).toBe('Jan 7: $1.20');
      expect(plot.props['aria-valuenow']).toBe(2);
      // Peak is index 2 (Jan 7): ArrowRight increments to index 3, RTL or not.
      await act(async () => {
        await fireEvent(plot, 'onKeyDown', { key: 'ArrowRight', preventDefault: jest.fn() });
      });
      // The manual announce is a react-native-web no-op and must not fire on
      // web at all — `aria-valuetext` carries the bucket instead.
      expect(announce).not.toHaveBeenCalled();
      expect(result.getByRole('adjustable').props['aria-valuetext']).toBe('Jan 8: $0.6000');
      expect(result.getByRole('adjustable').props.accessibilityValue).toMatchObject({ now: 3 });
      // ArrowLeft decrements back to the peak.
      await act(async () => {
        await fireEvent(result.getByRole('adjustable'), 'onKeyDown', {
          key: 'ArrowLeft',
          preventDefault: jest.fn(),
        });
      });
      expect(result.getByRole('adjustable').props['aria-valuetext']).toBe('Jan 7: $1.20');
      expect(result.getByRole('adjustable').props.accessibilityValue).toMatchObject({ now: 2 });
    } finally {
      announce.mockRestore();
      Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
      I18nManager.isRTL = originalIsRTL;
    }
  });

  it('clamps stepping at both ends instead of walking off the axis', async () => {
    const result = await renderChart([0.4, 0.6]);
    const plot = result.getByRole('adjustable');

    // Peak is index 1 (the last bucket): increment is a no-op stay.
    await act(async () => {
      await fireEvent(plot, 'accessibilityAction', {
        nativeEvent: { actionName: 'increment' },
      });
    });
    expect(result.getByRole('adjustable').props.accessibilityValue).toMatchObject({ now: 1 });
  });
});

describe('series hardening', () => {
  it('reads a negative sub-cent bucket as a signed bound in the readout', async () => {
    // A -$0.0042 credit bucket rendered through the unsigned `<$0.01` bound
    // read as a tiny positive spend — in the readout exactly as in lists.
    const originalOS = Platform.OS;
    setPlatformOS('android');
    const announce = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    try {
      const result = await renderChart([0.5, -0.0042, 0.25]);
      // Peak is index 0: increment steps onto the negative sub-cent bucket.
      await act(async () => {
        await fireEvent(result.getByRole('adjustable'), 'accessibilityAction', {
          nativeEvent: { actionName: 'increment' },
        });
      });
      expect(announce).toHaveBeenCalledWith('Jan 6: -<$0.01');
      expect(result.getByText('-<$0.01')).toBeTruthy();
    } finally {
      announce.mockRestore();
      setPlatformOS(originalOS);
    }
  });

  it('renders an accent dot for a single-bucket series (charts#8)', async () => {
    const result = await renderChart([0.75]);

    const circles = hosts(result, 'RNSVGCircle');
    expect(circles.some((c) => c.props.r === 3.5)).toBe(true);
  });

  it('slices mismatched timestamps/values to the shorter length (charts#13)', async () => {
    const result = await renderScreen(
      <TimeSeriesChart timestamps={timestamps(7)} values={[0.5, 1.0, 0.25]} granularity="day" />
    );
    await act(async () => {
      await fireEvent(result.getByTestId('time-series-chart'), 'layout', {
        nativeEvent: { layout: { x: 0, y: 0, width: 320, height: 180 } },
      });
    });

    // The summary and readout describe three buckets, not seven.
    expect(result.getByLabelText(/over 3 periods/)).toBeTruthy();
    expect(result.getByText('3 days')).toBeTruthy();
  });

  it('plots a negative bucket below the zero line in an extended domain, keeping its raw readout (charts#12)', async () => {
    const result = await renderChart([1, -2, 0.5]);

    // The domain extends below zero: the negative bucket plots under the
    // zero rule (the last line) but stays inside the plot area.
    const lines = hosts(result, 'RNSVGLine');
    // The baseline (zero) rule is the first line now — painted under the fill.
    const baseline = lines[0];
    const zeroY = Number(baseline?.props.y1);
    const paths = hosts(result, 'RNSVGPath');
    const allYs = paths.flatMap((path) => {
      const coords = String(path.props.d).match(/-?[\d.]+/g) ?? [];
      return coords.filter((_, i) => i % 2 === 1).map(Number);
    });
    expect(Math.max(...allYs)).toBeGreaterThan(zeroY + 0.01);
    // Inside the 190pt-tall Svg (the dead bottom strip is gone, so the
    // extended domain now reaches the small Svg-edge inset).
    expect(Math.max(...allYs)).toBeLessThanOrEqual(190);

    // Step onto the negative bucket: the readout still reports the raw
    // value the server sent.
    const announce = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    const originalOS = Platform.OS;
    setPlatformOS('android');
    try {
      await act(async () => {
        await fireEvent(result.getByRole('adjustable'), 'accessibilityAction', {
          nativeEvent: { actionName: 'increment' },
        });
      });
      expect(announce).toHaveBeenCalledWith('Jan 6: -$2.00');
    } finally {
      announce.mockRestore();
      setPlatformOS(originalOS);
    }
  });
});

describe('pure scrub/domain helpers (charts#5/#8/#13/#16/#17)', () => {
  it('singularises the unit and the period at n=1', () => {
    expect(timeUnitWord('day', 1)).toBe('day');
    expect(timeUnitWord('day', 3)).toBe('days');
    expect(timeUnitWord('hour', 1)).toBe('hour');
    expect(timeUnitWord('week', 2)).toBe('weeks');
  });

  it('keys the scrub reset on the (n, first, last) tuple only', () => {
    const a = scrubTupleKey(4, 100, 400);
    // Same-window refetch: identical tuple, scrub survives.
    expect(scrubTupleKey(4, 100, 400)).toBe(a);
    // Range switch / bucket roll: new tuple, scrub clears.
    expect(scrubTupleKey(7, 100, 700)).not.toBe(a);
    expect(scrubTupleKey(4, 200, 500)).not.toBe(a);
    expect(resolveScrubIndex(3, 4, false)).toBe(3);
    expect(resolveScrubIndex(3, 4, true)).toBeNull();
    expect(resolveScrubIndex(29, 7, false)).toBe(6);
    expect(resolveScrubIndex(null, 4, false)).toBeNull();
  });

  it('keeps zero as the domain top for an all-negative window', () => {
    expect(
      chartDomainMax({ maxValue: 0, minValue: -3, valueKind: 'money', hasFormatTick: false })
    ).toBe(0);
    // Positive windows keep the nice-tick ceiling behaviour.
    expect(
      chartDomainMax({ maxValue: 1.2, minValue: 0, valueKind: 'money', hasFormatTick: false })
    ).toBe(1.5);
  });

  it('anchors edge tick labels at their bucket, middles centred', () => {
    const tickIndices = [0, 5, 9];
    const xs = [52, 80, 108, 136, 164, 192, 220, 248, 280, 312];
    // First: left-aligned at its bucket.
    expect(
      tickLabelBox({ index: 0, tickIndices, x: xs[0] ?? 0, width: 320, labelWidth: 48 })
    ).toEqual({
      left: 52,
      align: 'left',
    });
    // Last: right-aligned ending exactly at its bucket (width-8) — not the
    // old clamped centre 16pt to its left.
    expect(
      tickLabelBox({ index: 9, tickIndices, x: xs[9] ?? 0, width: 320, labelWidth: 48 })
    ).toEqual({
      left: 264,
      align: 'right',
    });
    // Middle centred on its bucket.
    expect(
      tickLabelBox({ index: 5, tickIndices, x: xs[5] ?? 0, width: 320, labelWidth: 48 })
    ).toEqual({
      left: 168,
      align: 'center',
    });
    // Font-scaled label width (1.3x) moves the last box with the scale.
    expect(
      tickLabelBox({ index: 9, tickIndices, x: 312, width: 320, labelWidth: 48 * 1.3 })
    ).toEqual({ left: 312 - 48 * 1.3, align: 'right' });
  });

  it('date-stamps only the first hour tick of a new local day', () => {
    // Local-component construction: independent of the runner's timezone.
    const ticks = [
      new Date(2026, 8, 27, 22),
      new Date(2026, 8, 27, 23),
      new Date(2026, 8, 28, 0),
      new Date(2026, 8, 28, 2),
    ];
    expect(isFirstTickOfNewLocalDay(ticks[0] as Date, ticks)).toBe(false);
    expect(isFirstTickOfNewLocalDay(ticks[2] as Date, ticks)).toBe(true);
    expect(isFirstTickOfNewLocalDay(ticks[3] as Date, ticks)).toBe(false);
    expect(hourAxisTickLabel(ticks[2] as Date, ticks)).toMatch(/^Sep 28, 12:00 AM$/);
    expect(hourAxisTickLabel(ticks[0] as Date, ticks)).not.toMatch(/Sep 28/);
    expect(hourAxisTickLabel(ticks[3] as Date, ticks)).not.toMatch(/Sep 28/);
    // Same-day set: no stamps anywhere.
    const sameDay = [new Date(2026, 8, 28, 0), new Date(2026, 8, 28, 6)];
    expect(hourAxisTickLabel(sameDay[0] as Date, sameDay)).not.toMatch(/Sep/);
  });

  it('thins colliding hour ticks, preserving endpoints and day stamps', () => {
    const xs = [0, 70, 140, 210, 280];
    // Tick 2 is a wide date-stamped label and protected (the day marker).
    const result = thinCollidingTickIndices({
      indices: [0, 1, 2, 3, 4],
      xs,
      labelWidthFor: (idx) => (idx === 2 ? 95 : 50),
      isProtected: (idx) => idx === 2,
    });
    expect(result).toEqual([0, 2, 4]);
    // No collisions: untouched.
    expect(
      thinCollidingTickIndices({
        indices: [0, 2, 4],
        xs,
        labelWidthFor: () => 40,
        isProtected: () => false,
      })
    ).toEqual([0, 2, 4]);
  });

  it('thins edge-aligned pairs by their real ink boxes, not the centred estimate', () => {
    // iPhone XR geometry: 414pt container, ~298pt plot, 30 daily buckets.
    // The tick budget at 1.15x selects stride-8 ticks 0,8,16,24,29 — the
    // appended last pair is only 5 buckets (~51pt) apart, while day labels
    // ink ~49pt ('Sep 28' at 1.15x). The last pair's true need is
    // wA/2 + wB + 8 ≈ 82pt (right-aligned last label), not the centred
    // (49+49)/2+8 = 57pt the old formula priced — which is why the dates
    // used to overstrike by ~7pt. Box thinning drops 24, keeps endpoints.
    const step = 298 / 29;
    const xs = Array.from({ length: 30 }, (_, i) => 48 + i * step);
    expect(
      thinCollidingTickIndices({
        indices: [0, 8, 16, 24, 29],
        xs,
        width: 414,
        labelWidthFor: () => 49,
        isProtected: () => false,
      })
    ).toEqual([0, 8, 16, 29]);
    // First pair is edge-aligned too: the left-aligned first label extends
    // its full width rightward, so a neighbour 7 buckets (~72pt) on still
    // collides (true need 49 + 49/2 + 8 ≈ 82pt) where the centred estimate
    // (57pt) passed.
    expect(
      thinCollidingTickIndices({
        indices: [0, 7, 29],
        xs,
        width: 414,
        labelWidthFor: () => 49,
        isProtected: () => false,
      })
    ).toEqual([0, 29]);
    // Endpoints only: nothing left to drop, the loop breaks instead of
    // spinning or dropping an endpoint.
    expect(
      thinCollidingTickIndices({
        indices: [0, 29],
        xs,
        width: 414,
        labelWidthFor: () => 200,
        isProtected: () => false,
      })
    ).toEqual([0, 29]);
  });

  it('keeps offset hour labels under box thinning when their ink boxes fit', () => {
    // The rendered fall-back scenario at 320pt cannot keep its 95–140pt
    // offset/stamped labels next to the edge-aligned endpoints (see the
    // hour-axis suite below) — but on a wide plot the same candidate set
    // survives whole, offsets intact. Pins the precompute↔thinning wiring
    // at the width where survival is the correct outcome.
    const hourMs = 60 * 60 * 1000;
    const first = new Date(2026, 0, 5, 13).getTime();
    const timestamps = Array.from({ length: 48 }, (_, i) => first + i * hourMs);
    const precompute = createHourTickPrecompute(timestamps);
    const xs = timestamps.map((_, i) => i * 40);
    const result = thinCollidingTickIndices({
      indices: [0, 12, 24, 36, 47],
      xs,
      width: 48 * 40,
      labelWidthFor: (idx, indices) =>
        Math.ceil((precompute.labelsForSet(indices).labels.get(idx) ?? '').length * 6.5) + 4,
      isProtected: (idx, indices) => precompute.labelsForSet(indices).dayStartIndices.has(idx),
    });
    expect(result).toEqual([0, 12, 24, 36, 47]);
    const labels = [...precompute.labelsForSet(result).labels.values()];
    expect(labels.some((l) => /GMT[+-]\d+$/.test(l))).toBe(true);
  });

  it('precomputes hour labels per surviving set: collisions and day stamps follow the set', () => {
    // Local-component construction: independent of the runner's timezone.
    // Same clock time 24h apart collides (distinct timestamps, one label);
    // the second is also the first tick of the new local day once both
    // survive — but neither property is a per-timestamp constant.
    const day = 24 * 60 * 60 * 1000;
    const first = new Date(2026, 0, 5, 13).getTime();
    const precompute = createHourTickPrecompute([first, first + day]);

    const both = precompute.labelsForSet([0, 1]);
    expect(both.labels.get(0)).toMatch(/GMT[+-]\d+$/);
    expect(both.labels.get(1)).toMatch(/^\w{3} \d{1,2}, .*GMT[+-]\d+$/);
    expect(both.dayStartIndices.has(1)).toBe(true);
    expect(both.dayStartIndices.has(0)).toBe(false);

    // Alone, each tick is plain: no collision partner, no predecessor.
    expect(precompute.labelsForSet([0]).labels.get(0)).not.toMatch(/GMT/);
    expect(precompute.labelsForSet([1]).labels.get(1)).not.toMatch(/GMT|^\w{3} \d/);

    // Same set twice returns the cached object — thinning asks per pair
    // and per iteration, and may compute each set only once.
    expect(precompute.labelsForSet([0, 1])).toBe(both);
  });

  it('migrates the day stamp to the next surviving tick when thinning drops the boundary tick', () => {
    const ticks = [
      new Date(2026, 8, 27, 22),
      new Date(2026, 8, 28, 0),
      new Date(2026, 8, 28, 2),
    ].map((d) => d.getTime());
    const precompute = createHourTickPrecompute(ticks);
    expect(precompute.labelsForSet([0, 1, 2]).dayStartIndices.has(1)).toBe(true);
    // Tick 1 dropped: tick 2 becomes the first surviving tick of Sep 28 and
    // inherits the stamp, exactly as the old per-set re-derivation did.
    const thinned = precompute.labelsForSet([0, 2]);
    expect(thinned.dayStartIndices.has(2)).toBe(true);
    expect(thinned.labels.get(2)).toMatch(/^Sep 28, /);
    expect(thinned.labels.get(2)).not.toMatch(/GMT/);
  });

  it('defaults the line to series slot 1, the brand hue — not the drifted light accent', () => {
    // Light drift: accent #5C7500 vs slot 1 #617d00 — the line must match
    // the ranked bars / donut slice beside it, which use slot 1.
    expect(chartLineColor(undefined, lightTheme.series, lightTheme.colors.accent)).toBe(
      lightTheme.series[0]
    );
    expect(chartLineColor(undefined, lightTheme.series, lightTheme.colors.accent)).toBe('#617d00');
    // Dark proves slot 1 and accent are one brand hue there.
    expect(darkTheme.series[0]).toBe(darkTheme.colors.accent);
    // Explicit caller colour wins; an empty palette falls back to the accent.
    expect(chartLineColor('#123456', lightTheme.series, lightTheme.colors.accent)).toBe('#123456');
    expect(chartLineColor(undefined, [], lightTheme.colors.accent)).toBe(lightTheme.colors.accent);
  });

  it('reserves a scaled one-line readout height, floored at the original reserve', () => {
    expect(readoutMinHeight(1)).toBe(22);
    // The reserve caps at the same 1.3x as the readout texts'
    // `maxFontSizeMultiplier` (18 * 1.3, ceil) — reserving the uncapped
    // scale left a phantom band at 2x while the text stopped growing.
    expect(readoutMinHeight(1.3)).toBe(24);
    expect(readoutMinHeight(2)).toBe(24);
    expect(readoutMinHeight(3)).toBe(24);
    // Below 1x the floor keeps the pre-existing reserve.
    expect(readoutMinHeight(0.85)).toBe(22);
  });

  it('accepts only stationary, single-touch, non-pan-adjacent releases as taps', () => {
    const base = { panActive: false };
    const start = { x: 100, y: 50, timestamp: 100, numberOfTouches: 1 };
    // Stationary (<=8pt either axis) and quick: a tap.
    expect(acceptTapInspection({ ...base, start, end: { x: 108, y: 50, timestamp: 200 } })).toBe(
      true
    );
    expect(acceptTapInspection({ ...base, start, end: { x: 100, y: 58, timestamp: 200 } })).toBe(
      true
    );
    // Moved past 8pt — the vertical scroll that failed through to the
    // ScrollView, or a pan drag ending back on the plot.
    expect(acceptTapInspection({ ...base, start, end: { x: 109, y: 50, timestamp: 200 } })).toBe(
      false
    );
    expect(acceptTapInspection({ ...base, start, end: { x: 100, y: 120, timestamp: 200 } })).toBe(
      false
    );
    // Held past the tap duration.
    expect(acceptTapInspection({ ...base, start, end: { x: 100, y: 50, timestamp: 601 } })).toBe(
      false
    );
    // Multi-touch at either end.
    expect(
      acceptTapInspection({
        ...base,
        start: { ...start, numberOfTouches: 2 },
        end: { x: 100, y: 50, timestamp: 200 },
      })
    ).toBe(false);
    expect(
      acceptTapInspection({
        ...base,
        start,
        end: { x: 100, y: 50, timestamp: 200, numberOfTouches: 2 },
      })
    ).toBe(false);
    // A pan owning the plot (active, through its fade-out) owns the release.
    expect(
      acceptTapInspection({
        ...base,
        panActive: true,
        start,
        end: { x: 100, y: 50, timestamp: 200 },
      })
    ).toBe(false);
    // No start sample (synthetic end): accepted when no pan is in flight.
    expect(acceptTapInspection({ ...base, start: null, end: { x: 300, y: 50 } })).toBe(true);
  });
});

describe('scrub state contract (charts#1/#4/#6/#7/#9/#13/#14/#15/#16/#17)', () => {
  it('renders one bucket in the singular and exposes no adjustable trap', async () => {
    const result = await renderChart([0.75]);
    expect(result.getByText('1 day')).toBeTruthy();
    expect(result.getByLabelText(/over 1 period/)).toBeTruthy();
    expect(result.queryByText('1 days')).toBeNull();
    // min=max adjustable would be a focusable control that cannot move.
    expect(result.queryByRole('adjustable')).toBeNull();
  });

  it('exposes no adjustable plot when scrubbing is off or the series is empty', async () => {
    const off = await renderChart([0.4, 1.2, 0.6], { scrubbable: false });
    expect(off.queryByRole('adjustable')).toBeNull();
    const empty = await renderChart([]);
    expect(empty.queryByRole('adjustable')).toBeNull();
  });

  it('exposes no adjustable plot or parked handle over an all-zero or all-unmeasured series', async () => {
    // Settled mount, so a handle *would* draw if `interactive` allowed it:
    // there is nothing to inspect in either series, and a slider announcing
    // only `—`/`$0` over a parked handle is a trap, not a control.
    setIsFocused(false);
    const zeros = await renderChart([0, 0, 0]);
    expect(zeros.queryByRole('adjustable')).toBeNull();
    expect(hosts(zeros, 'RNSVGCircle').some((c) => c.props.r === 5)).toBe(false);
    expect(zeros.getByLabelText('No activity recorded in this period')).toBeTruthy();

    const unmeasured = await renderChart([null, null, null]);
    expect(unmeasured.queryByRole('adjustable')).toBeNull();
    expect(hosts(unmeasured, 'RNSVGCircle').some((c) => c.props.r === 5)).toBe(false);
    // Never measured is not "measured, all zero": the summary must not
    // claim no activity was recorded when nothing was recorded at all.
    expect(unmeasured.getByLabelText('No measured data in this period')).toBeTruthy();
  });

  it('names the adjustable plot from metricLabel and matches the y-axis type style', async () => {
    const result = await renderChart([0.4, 0, 1.2, 0.6], {
      valueKind: 'count',
      metricLabel: 'Latency',
      formatValue: (v) => `${v}s`,
    });
    const plot = result.getByRole('adjustable');
    expect(plot.props.accessibilityLabel).toBe('Latency chart');
    expect(result.getByLabelText(/Latency over 4 periods/)).toBeTruthy();
    // Native hint names the actions; the web hint names the keys (below).
    expect(plot.props.accessibilityHint).toMatch(/actions/);

    const yLabels = hosts(result, 'RNSVGText');
    expect(yLabels.length).toBeGreaterThan(0);
    // Same visual weight as the micro x labels. react-native-svg folds the
    // presentation attributes into the host's `font` object, so assert there.
    for (const label of yLabels) {
      expect(label.props.font?.fontWeight).toBe(600);
      expect(label.props.font?.letterSpacing).toBeCloseTo(0.3);
      expect(Number(label.props.font?.fontSize)).toBeGreaterThan(0);
    }
  });

  it('bumps the y-axis label weight under OS Bold Text, like every ui/Text', async () => {
    // The ui/Text bold fix (600→700 for the micro x labels) never reached
    // the SVG y labels, which hard-coded 600 — for bold-text users the
    // smaller axis was the only chart text not bolded, and lighter than x.
    // Mirror ui/Text's own suite: mock before the preferences reset, and
    // restore + reset after so the module-level bold cache cannot leak
    // `true` into later tests in this file.
    jest.spyOn(AccessibilityInfo, 'isBoldTextEnabled').mockResolvedValue(true);
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
    resetAccessibilityPreferencesForTests();
    try {
      const result = await renderChart([0.4, 0, 1.2, 0.6]);
      await waitFor(() => {
        const yLabels = hosts(result, 'RNSVGText');
        expect(yLabels.length).toBeGreaterThan(0);
        for (const label of yLabels) {
          expect(label.props.font?.fontWeight).toBe(700);
        }
      });
    } finally {
      jest.restoreAllMocks();
      resetAccessibilityPreferencesForTests();
    }
  });

  it('widens the y-axis gutter for bolder glyphs under OS Bold Text', async () => {
    // 700-weight glyphs advance wider than the 600-weight per-char estimate,
    // so the gutter derived from the longest tick label grows with the weight
    // bump (`axisCharWidth`), or the wider labels clip at the Svg's left
    // edge. Eight-char ticks at 1x: plain gutter ceil(8 × 6.5) + 4 = 56
    // (labels end at x = 52); bold scales the estimate by 1.12 → gutter 63.
    const formatTick = () => '$1234567';
    const originalWindow = Dimensions.get('window');
    const originalScreen = Dimensions.get('screen');
    try {
      await act(async () => {
        setWindowFontScale(1);
      });
      // Bold first: the preceding weight test's preferences reset settles
      // asynchronously, so a plain render raced it and read the stale `true`.
      jest.spyOn(AccessibilityInfo, 'isBoldTextEnabled').mockResolvedValue(true);
      jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
      resetAccessibilityPreferencesForTests();
      const bold = await renderChart([0.4, 0, 1.2, 0.6], { formatTick });
      await waitFor(() => {
        const labels = hosts(bold, 'RNSVGText');
        expect(labels.length).toBeGreaterThan(0);
        expect(labels[0]?.props.x).toEqual([59]);
      });
      await bold.unmount();
      // Explicit `false`, not restore-to-original (the Text suite's pattern):
      // the restored RN mock's answer is suite-order-dependent, a fresh
      // explicit read is not.
      jest.spyOn(AccessibilityInfo, 'isBoldTextEnabled').mockResolvedValue(false);
      jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
      resetAccessibilityPreferencesForTests();
      const plain = await renderChart([0.4, 0, 1.2, 0.6], { formatTick });
      await waitFor(() => {
        const labels = hosts(plain, 'RNSVGText');
        expect(labels.length).toBeGreaterThan(0);
        expect(labels[0]?.props.x).toEqual([52]);
      });
    } finally {
      jest.restoreAllMocks();
      resetAccessibilityPreferencesForTests();
      await act(async () => {
        Dimensions.set({ window: originalWindow, screen: originalScreen } as never);
      });
    }
  });

  it('gives the scrub handle a halo stroke so it separates from the line', async () => {
    // Blurred mount settles the reveal instantly, so the settled handle draws.
    setIsFocused(false);
    const result = await renderChart([0.4, 0, 1.2, 0.6]);
    const handle = hosts(result, 'RNSVGCircle').find((c) => c.props.r === 5);
    expect(handle).toBeTruthy();
    expect(handle?.props.strokeWidth).toBe(1.5);
    expect(handle?.props.stroke).toBeTruthy();
  });

  it('hides the x tick labels from assistive tech as one container', async () => {
    const result = await renderChart([0.4, 0, 1.2, 0.6]);
    const hidden =
      result.root?.queryAll((n) => n.props?.accessibilityElementsHidden === true) ?? [];
    // The tick axis container is hidden and carries the tick dates; the
    // reveal overlay may be the other hidden node.
    expect(hidden.some((node) => textOf(node).includes('Jan 5'))).toBe(true);
  });

  it('hides tick axis and Y labels from web assistive tech with aria-hidden', async () => {
    // RNW ignores `accessibilityElementsHidden`, so on web the same
    // subtrees need the `aria-hidden` spread — SVG `<text>` Y labels are
    // otherwise plain DOM stops beside the summary/adjustable value.
    const originalOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    try {
      const result = await renderChart([0.4, 0, 1.2, 0.6]);
      const webHidden = result.root?.queryAll((n) => n.props?.['aria-hidden'] === true) ?? [];
      expect(webHidden.some((node) => textOf(node).includes('Jan 5'))).toBe(true);
      // The memoised plot's wrapper carries the Y tick labels ($1.5 top rule).
      expect(webHidden.some((node) => textOf(node).includes('$1.5'))).toBe(true);
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    }
  });

  it('draws the series in series slot 1, matching the ranked bars beside it', async () => {
    const result = await renderChart([0.4, 0, 1.2, 0.6]);
    // react-native-svg folds the stroke into a brush payload (ARGB number);
    // the line is the 2pt-stroke path.
    const line = hosts(result, 'RNSVGPath').find((p) => p.props.strokeWidth === 2);
    const payload = line?.props.stroke?.payload;
    expect(typeof payload).toBe('number');
    const hex = `#${(Number(payload) & 0xffffff).toString(16).padStart(6, '0')}`;
    // Whichever resolved theme the harness mounts, slot 1 is the brand hue
    // (the light-drift exact values are pinned on `chartLineColor` above).
    expect([
      (lightTheme.series[0] ?? '').toLowerCase(),
      (darkTheme.series[0] ?? '').toLowerCase(),
    ]).toContain(hex);
  });

  it('scopes SVG gradient and clip ids per chart instance', async () => {
    // Two charts mounted at once (Overview + Usage behind native tabs):
    // hardcoded ids made web's document-global `url(#…)` resolution paint
    // one chart's fill from the other's gradient.
    const result = await renderScreen(
      <>
        <TimeSeriesChart timestamps={timestamps(4)} values={[0.4, 0, 1.2, 0.6]} granularity="day" />
        <TimeSeriesChart timestamps={timestamps(4)} values={[0.6, 1.2, 0.4, 0]} granularity="day" />
      </>
    );
    for (const frame of result.getAllByTestId('time-series-chart')) {
      await act(async () => {
        await fireEvent(frame, 'layout', {
          nativeEvent: { layout: { x: 0, y: 0, width: 320, height: 180 } },
        });
      });
    }
    // react-native-svg carries the element `id` on the host as `name`.
    const fillIds = hosts(result, 'RNSVGLinearGradient').map((n) => n.props.name as string);
    const clipIds = hosts(result, 'RNSVGClipPath').map((n) => n.props.name as string);
    // Base + reveal overlay of one chart share that chart's instance id
    // (identical gradient stops in two separate Svg documents); across
    // charts the ids must differ — one distinct fill id per instance.
    expect(fillIds).toHaveLength(4);
    expect(new Set(fillIds).size).toBe(2);
    for (const id of fillIds) expect(id).toMatch(/-fill$/);
    // Focused mount: each chart's reveal overlay is playing, so each owns
    // exactly one (distinct) clip id.
    expect(clipIds).toHaveLength(2);
    expect(new Set(clipIds).size).toBe(clipIds.length);
    for (const id of clipIds) expect(id).toMatch(/-reveal$/);
  });

  it('keeps the readout one line high at 2x Dynamic Type, ellipsizing the label', async () => {
    const originalWindow = Dimensions.get('window');
    const originalScreen = Dimensions.get('screen');
    try {
      await act(async () => {
        setWindowFontScale(2);
      });
      const result = await renderChart([0.4, 0, 1.2, 0.6]);
      await act(async () => {
        await fireEvent(result.getByRole('adjustable'), 'accessibilityAction', {
          nativeEvent: { actionName: 'increment' },
        });
      });
      const value = result.getByText('$0.6000');
      expect(value.props.numberOfLines).toBe(1);
      // Capped at 1.3x like the tick axis and sibling charts, so neither
      // text ellipsizes/squeezes at 1.6-2x Dynamic Type.
      expect(value.props.maxFontSizeMultiplier).toBe(1.3);
      const label = result.getByText('Jan 8');
      expect(label.props.numberOfLines).toBe(1);
      expect(label.props.maxFontSizeMultiplier).toBe(1.3);
      expect(label.props.ellipsizeMode).toBe('middle');
      // The readout container reserves the caption line capped at 1.3x
      // (18 * 1.3, ceil), so rest and scrub heights are identical and the
      // plot cannot jump.
      const containerStyle = StyleSheet.flatten(value.parent?.props.style);
      expect(containerStyle.minHeight).toBe(24);
      // The y-axis text takes the same subscribed scale, capped at 1.3x.
      const yLabels = hosts(result, 'RNSVGText');
      expect(yLabels.length).toBeGreaterThan(0);
      for (const yLabel of yLabels) {
        expect(Number(yLabel.props.font?.fontSize)).toBeCloseTo(11 * 1.3);
      }

      // Same props, no parent re-render: only the shared font-scale store
      // subscription inside the memoised chart can pick this up (the root
      // re-render then passes the new primitive into the readout leaf) — a
      // one-shot PixelRatio read would leave both stale behind the memo.
      await act(async () => {
        setWindowFontScale(1);
      });
      const refreshed = StyleSheet.flatten(result.getByText('$0.6000').parent?.props.style);
      expect(refreshed.minHeight).toBe(22);
      for (const yLabel of hosts(result, 'RNSVGText')) {
        expect(Number(yLabel.props.font?.fontSize)).toBe(11);
      }
    } finally {
      await act(async () => {
        Dimensions.set({ window: originalWindow, screen: originalScreen } as never);
      });
    }
  });

  it('caps the rest-state period and drag hint at 1.3x too', async () => {
    const originalWindow = Dimensions.get('window');
    const originalScreen = Dimensions.get('screen');
    try {
      await act(async () => {
        setWindowFontScale(2);
      });
      const result = await renderChart([0.4, 0, 1.2, 0.6]);
      // Rest state (nothing scrubbed): both texts cap at 1.3x, so the hint
      // cannot ellipsize mid-word at 1.6-2x Dynamic Type.
      expect(result.getByText('4 days').props.maxFontSizeMultiplier).toBe(1.3);
      expect(result.getByText('Drag to inspect').props.maxFontSizeMultiplier).toBe(1.3);
      const containerStyle = StyleSheet.flatten(result.getByText('4 days').parent?.props.style);
      expect(containerStyle.minHeight).toBe(24);
    } finally {
      await act(async () => {
        Dimensions.set({ window: originalWindow, screen: originalScreen } as never);
      });
    }
  });

  it('drops the period sibling beside the long web hint above 1.3x instead of ellipsizing it', async () => {
    const originalWindow = Dimensions.get('window');
    const originalScreen = Dimensions.get('screen');
    const originalOS = Platform.OS;
    try {
      await act(async () => {
        setWindowFontScale(2);
      });
      setPlatformOS('web');
      const result = await renderChart([0.4, 0, 1.2, 0.6]);
      // The 33-char web hint keeps the whole row at 2x; the period label
      // (still in the summary sentence) gives way rather than wrapping.
      const hint = result.getByText('Drag or use arrow keys to inspect');
      expect(hint.props.maxFontSizeMultiplier).toBe(1.3);
      expect(result.queryByText('4 days')).toBeNull();
      const containerStyle = StyleSheet.flatten(hint.parent?.props.style);
      expect(containerStyle.minHeight).toBe(24);
    } finally {
      setPlatformOS(originalOS);
      await act(async () => {
        Dimensions.set({ window: originalWindow, screen: originalScreen } as never);
      });
    }
  });

  it('prints no fabricated positive tick for an all-refund window', async () => {
    const result = await renderChart([-1, -2, -0.5]);
    const labels = hosts(result, 'RNSVGText').map(textOf);
    expect(labels.length).toBeGreaterThan(0);
    for (const label of labels) {
      expect(label.startsWith('-')).toBe(true);
    }
    expect(labels).not.toContain('$1.00');
    expect(labels).not.toContain('$1');
  });

  it('selects the tapped bucket through the same sync as AT stepping', async () => {
    const result = await renderChart([0.4, 0, 1.2, 0.6]);
    const plot = result.getByRole('adjustable');
    // Tap at the far right: the readout and the adjustable value must both
    // move to the last bucket (previously only the readout moved, with the
    // handle parked on the peak).
    await act(async () => {
      await fireEvent(plot, 'touchEnd', { nativeEvent: { locationX: 319 } });
    });
    expect(result.getByText('$0.6000')).toBeTruthy();
    expect(result.getByRole('adjustable').props.accessibilityValue).toMatchObject({ now: 3 });
    // The handle's scrubX snap is not observable in the Reanimated mock
    // (the memoised plot correctly bails out of the tap re-render; the
    // handle follows scrubX on the UI thread in production).
  });

  it('ignores a release far from its press — a vertical scroll starting on the chart', async () => {
    const result = await renderChart([0.4, 0, 1.2, 0.6]);
    const plot = result.getByRole('adjustable');
    // Press at the far right, drag vertically (the pan fails this through
    // to the ScrollView), release still on the plot: no tap inspection,
    // no flashed crosshair/readout mid-scroll.
    await act(async () => {
      await fireEvent(plot, 'touchStart', {
        nativeEvent: { locationX: 300, locationY: 60, timestamp: 1000, numberOfTouches: 1 },
      });
    });
    await act(async () => {
      await fireEvent(plot, 'touchEnd', {
        nativeEvent: { locationX: 300, locationY: 160, timestamp: 1200, numberOfTouches: 1 },
      });
    });
    expect(result.queryByText('$0.6000')).toBeNull();
    expect(result.getByText('4 days')).toBeTruthy();
    expect(result.getByRole('adjustable').props.accessibilityValue).toMatchObject({ now: 2 });
  });

  it('accepts a near-stationary tap and ignores a multi-touch release', async () => {
    const result = await renderChart([0.4, 0, 1.2, 0.6]);
    const plot = result.getByRole('adjustable');
    await act(async () => {
      await fireEvent(plot, 'touchStart', {
        nativeEvent: { locationX: 298, locationY: 60, timestamp: 1000, numberOfTouches: 1 },
      });
    });
    await act(async () => {
      await fireEvent(plot, 'touchEnd', {
        nativeEvent: { locationX: 302, locationY: 64, timestamp: 1150, numberOfTouches: 1 },
      });
    });
    expect(result.getByText('$0.6000')).toBeTruthy();

    // A second finger coming down voids the tap even at the same point.
    const multi = await renderChart([0.4, 0, 1.2, 0.6]);
    const multiPlot = multi.getByRole('adjustable');
    await act(async () => {
      await fireEvent(multiPlot, 'touchStart', {
        nativeEvent: { locationX: 300, locationY: 60, timestamp: 1000, numberOfTouches: 2 },
      });
    });
    await act(async () => {
      await fireEvent(multiPlot, 'touchEnd', {
        nativeEvent: { locationX: 300, locationY: 60, timestamp: 1100, numberOfTouches: 2 },
      });
    });
    expect(multi.queryByText('$0.6000')).toBeNull();
    expect(multi.getByText('4 days')).toBeTruthy();
  });

  it('clears a stale scrub when the window tuple changes, keeps it on same-window refetch', async () => {
    const result = await renderChart([0.4, 0, 1.2, 0.6]);
    await act(async () => {
      await fireEvent(result.getByRole('adjustable'), 'accessibilityAction', {
        nativeEvent: { actionName: 'increment' },
      });
    });
    expect(result.getByText('$0.6000')).toBeTruthy();

    const announce = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    announce.mockClear();

    const shifted = timestamps(4).map((t) => t + 30 * DAY);
    await act(async () => {
      // Replicate renderScreen's provider nesting exactly: a bare element
      // would unmount the tree (fresh state) and the assertion below would
      // pass against a remount that never held the stale scrub at all.
      result.rerender(
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: 390, height: 844 },
            insets: { top: 47, left: 0, right: 0, bottom: 34 },
          }}
        >
          <QueryClientProvider client={new QueryClient()}>
            <ThemeProvider>
              <TimeSeriesChart timestamps={shifted} values={[0.4, 0, 1.2, 0.6]} granularity="day" />
            </ThemeProvider>
          </QueryClientProvider>
        </SafeAreaProvider>
      );
    });
    // Back to the idle readout parked on the peak (index 2), never the
    // stale -$0.60 bucket clamped into the new series.
    expect(result.queryByText('$0.6000')).toBeNull();
    expect(result.getByText('4 days')).toBeTruthy();
    expect(result.getByRole('adjustable').props.accessibilityValue).toMatchObject({ now: 2 });
    // …and the clear is announced, so a focused AT user is not left to
    // discover their place silently reset to the peak on the next step.
    expect(announce).toHaveBeenCalledWith('Selection cleared, new window loaded');
    announce.mockRestore();
  });

  it('announces a selection clear on web too, through the shared aria-live announcer', async () => {
    // `announce()` (ui/States) speaks web through a visually-hidden
    // aria-live region and never calls `announceForAccessibility` there, so
    // the web clear must land in that region — silently jumping the slider
    // back to the peak was the defect.
    const node = {
      textContent: '',
      style: { cssText: '' },
      setAttribute: jest.fn(),
    };
    const originalDocument = globalThis.document;
    Object.defineProperty(globalThis, 'document', {
      value: {
        createElement: () => node,
        body: { appendChild: jest.fn(), contains: (n: unknown) => n === node },
        documentElement: { appendChild: jest.fn() },
      },
      configurable: true,
    });
    const originalOS = Platform.OS;
    const originalWindow = Dimensions.get('window');
    const originalScreen = Dimensions.get('screen');
    const nativeAnnounce = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    try {
      // Pin 1x: above 1.3x the web readout drops its period sibling by
      // design, and the mock's default scale is above the cap.
      await act(async () => {
        setWindowFontScale(1);
      });
      setPlatformOS('web');
      const result = await renderChart([0.4, 0, 1.2, 0.6]);
      await act(async () => {
        await fireEvent(result.getByRole('adjustable'), 'accessibilityAction', {
          nativeEvent: { actionName: 'increment' },
        });
      });
      expect(result.getByText('$0.6000')).toBeTruthy();
      nativeAnnounce.mockClear();

      const shifted = timestamps(4).map((t) => t + 30 * DAY);
      await rerenderChart(result, shifted, [0.4, 0, 1.2, 0.6]);
      expect(result.queryByText('$0.6000')).toBeNull();
      expect(result.getByText('4 days')).toBeTruthy();
      expect(node.textContent).toContain('Selection cleared, new window loaded');
      // No double-speak: the native stub is never used on web.
      expect(nativeAnnounce).not.toHaveBeenCalled();
    } finally {
      nativeAnnounce.mockRestore();
      setPlatformOS(originalOS);
      await act(async () => {
        Dimensions.set({ window: originalWindow, screen: originalScreen } as never);
      });
      Object.defineProperty(globalThis, 'document', {
        value: originalDocument,
        configurable: true,
      });
    }
  });

  it('does not announce a selection clear when nothing was selected', async () => {
    const announce = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    try {
      const result = await renderChart([0.4, 0, 1.2, 0.6]);
      const shifted = timestamps(4).map((t) => t + 30 * DAY);
      await rerenderChart(result, shifted, [0.4, 0, 1.2, 0.6]);
      expect(announce).not.toHaveBeenCalled();
      expect(result.getByText('4 days')).toBeTruthy();
    } finally {
      announce.mockRestore();
    }
  });

  it('clears a live selection when the same window switches to an all-zero series', async () => {
    // Metric switch on the *same* timestamps grid: the window tuple is
    // unchanged, so only the `hasData` edge can clear. Round-8 gated every
    // creation path on `hasData` but never cleared an existing selection —
    // the readout stayed frozen on the retained bucket (`$0.00`) beside
    // "No activity", with no slider left to change or clear it.
    const announce = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    try {
      const result = await renderChart([0.4, 0, 1.2, 0.6]);
      await act(async () => {
        await fireEvent(result.getByRole('adjustable'), 'accessibilityAction', {
          nativeEvent: { actionName: 'increment' },
        });
      });
      expect(result.getByText('$0.6000')).toBeTruthy();
      expect(result.getByRole('adjustable')).toBeTruthy();
      announce.mockClear();

      await rerenderChart(result, timestamps(4), [0, 0, 0, 0]);
      // Rest state restored: no frozen readout, no slider, summary speaks.
      expect(result.queryByText('$0.6000')).toBeNull();
      expect(result.queryByText('$0.00')).toBeNull();
      expect(result.queryByRole('adjustable')).toBeNull();
      expect(result.getByLabelText('No activity recorded in this period')).toBeTruthy();
      // Treated like a tuple change, focused announcement included.
      expect(announce).toHaveBeenCalledWith('Selection cleared, new window loaded');
      announce.mockClear();

      // Flipping back to data does not resurrect the stale selection or its
      // shared-value crosshair/handle state.
      await rerenderChart(result, timestamps(4), [0.4, 0, 1.2, 0.6]);
      expect(result.getByRole('adjustable')).toBeTruthy();
      expect(result.queryByText('$0.6000')).toBeNull();
      expect(result.getByText('4 days')).toBeTruthy();
    } finally {
      announce.mockRestore();
    }
  });

  it('drops a selection clear silently in a blurred tab', async () => {
    // Native tabs keep charts mounted while blurred and an AT selection
    // lasts the chart's life: the hourly/UTC-midnight bucket roll in a
    // blurred tab must not speak "Selection cleared…" over the foreground
    // screen. The clear itself still happens — silently.
    const announce = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    try {
      const result = await renderChart([0.4, 0, 1.2, 0.6]);
      await act(async () => {
        await fireEvent(result.getByRole('adjustable'), 'accessibilityAction', {
          nativeEvent: { actionName: 'increment' },
        });
      });
      expect(result.getByText('$0.6000')).toBeTruthy();
      announce.mockClear();

      setIsFocused(false);
      const shifted = timestamps(4).map((t) => t + 30 * DAY);
      await rerenderChart(result, shifted, [0.4, 0, 1.2, 0.6]);
      expect(result.queryByText('$0.6000')).toBeNull();
      expect(result.getByText('4 days')).toBeTruthy();
      expect(announce).not.toHaveBeenCalledWith('Selection cleared, new window loaded');
    } finally {
      announce.mockRestore();
      setIsFocused(true);
    }
  });

  it('derives chart height from measured width on large screens (charts#3)', async () => {
    const result = await renderScreen(
      <TimeSeriesChart timestamps={timestamps(4)} values={[0.4, 0, 1.2, 0.6]} granularity="day" />
    );
    await act(async () => {
      await fireEvent(result.getByTestId('time-series-chart'), 'layout', {
        nativeEvent: { layout: { x: 0, y: 0, width: 600, height: 180 } },
      });
    });
    const plot = result.getByRole('adjustable');
    const style = plot.props.style as [{ height: number }?, unknown?];
    // clamp(600 * 0.55, 190, 260) = 260 — not a flat 190pt ribbon.
    expect(style[0]?.height).toBe(260);
  });

  it('shows a platform-aware visible hint (keyboard wording on web)', async () => {
    const native = await renderChart([0.4, 0, 1.2, 0.6]);
    expect(native.getByText('Drag to inspect')).toBeTruthy();

    const originalOS = Platform.OS;
    setPlatformOS('web');
    try {
      const web = await renderChart([0.4, 0, 1.2, 0.6]);
      expect(web.getByText('Drag or use arrow keys to inspect')).toBeTruthy();
      expect(web.queryByText('Drag to inspect')).toBeNull();
    } finally {
      setPlatformOS(originalOS);
    }
  });

  it('formats the inspected bucket once per step for readout + AT value', async () => {
    const formatValue = jest.fn((v: number) => `$${v.toFixed(2)}`);
    const formatBucket = jest.fn((d: Date) => `D${d.getUTCDate()}`);
    const result = await renderChart([0.4, 0, 1.2, 0.6], { formatValue, formatBucket });
    formatValue.mockClear();
    formatBucket.mockClear();
    await act(async () => {
      await fireEvent(result.getByRole('adjustable'), 'accessibilityAction', {
        nativeEvent: { actionName: 'increment' },
      });
    });
    // One formatting pass feeds the visible readout, `accessibilityValue`
    // and (on web) `aria-valuetext`. (A double render pass in dev may run
    // the memo twice; the old per-surface formatting ran it at least
    // twice per pass.)
    expect(formatBucket.mock.calls.length).toBeLessThanOrEqual(2);
    expect(formatValue.mock.calls.length).toBeLessThanOrEqual(2);
    expect(result.getByRole('adjustable').props.accessibilityValue.text).toBe('D8: $0.60');
    expect(result.getByText('$0.60')).toBeTruthy();
    expect(result.getByText('D8')).toBeTruthy();
  });

  it('holds a tap inspection before fading (no ~300ms self-destruct)', async () => {
    // Blurred mount: no reveal animation competes for the timing mocks.
    setIsFocused(false);
    const reanimated = jest.requireMock('react-native-reanimated') as Record<string, unknown>;
    const rm = reanimated as {
      withTiming: (...args: unknown[]) => unknown;
      withDelay: (...args: unknown[]) => unknown;
    };
    const originalTiming = rm.withTiming;
    const originalDelay = rm.withDelay;
    let fadeCallback: ((finished: boolean) => void) | undefined;
    // Fade-in (120ms) completes immediately; the fade-out (SCRUB_FADE_MS)
    // callback is withheld behind the hold, exactly as on the UI thread.
    const timingSpy = jest.fn((...args: unknown[]) => {
      const config = args[1] as { duration?: number } | undefined;
      const cb = args[2] as ((finished: boolean) => void) | undefined;
      if (config?.duration === SCRUB_FADE_MS) {
        fadeCallback = cb;
        return args[0];
      }
      if (config?.duration === 120) {
        cb?.(true);
        return args[0];
      }
      return originalTiming(...args);
    });
    const delaySpy = jest.fn((...args: unknown[]) => args[1]);
    rm.withTiming = timingSpy;
    rm.withDelay = delaySpy;
    try {
      const result = await renderChart([0.4, 0, 1.2, 0.6]);
      const plot = result.getByRole('adjustable');
      await act(async () => {
        await fireEvent(plot, 'touchStart', {
          nativeEvent: { locationX: 319, locationY: 60, timestamp: 1000, numberOfTouches: 1 },
        });
      });
      await act(async () => {
        await fireEvent(plot, 'touchEnd', {
          nativeEvent: { locationX: 319, locationY: 60, timestamp: 1150, numberOfTouches: 1 },
        });
      });
      // The fade-out is delayed by the hold, not scheduled immediately.
      expect(SCRUB_HOLD_MS).toBeGreaterThanOrEqual(1500);
      expect(delaySpy).toHaveBeenCalledWith(SCRUB_HOLD_MS, expect.anything());
      // Hold pending: the tapped bucket is still readable.
      expect(result.getByText('$0.6000')).toBeTruthy();
      expect(fadeCallback).toBeTruthy();
      // Only when the delayed fade finally completes does it clear.
      await act(async () => {
        fadeCallback?.(true);
      });
      expect(result.queryByText('$0.6000')).toBeNull();
      expect(result.getByText('4 days')).toBeTruthy();
    } finally {
      rm.withTiming = originalTiming;
      rm.withDelay = originalDelay;
    }
  });

  it('mentions arrow keys in the web hint', async () => {
    const originalOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    try {
      const result = await renderChart([0.4, 0, 1.2, 0.6]);
      expect(result.getByRole('adjustable').props.accessibilityHint).toMatch(/arrow keys/i);
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    }
  });
});

describe('unmeasured buckets (null gaps)', () => {
  it('splits points into contiguous measured runs for the gap path helpers', () => {
    const points = [
      { x: 0, y: 10 },
      { x: 10, y: 5 },
      null,
      { x: 30, y: 0 },
      null,
      null,
      { x: 60, y: 8 },
    ];
    expect(contiguousSegments(points)).toEqual([
      [
        { x: 0, y: 10 },
        { x: 10, y: 5 },
      ],
      [{ x: 30, y: 0 }],
      [{ x: 60, y: 8 }],
    ]);
    // The line breaks and restarts at each gap — never bridging across it.
    expect(linearPathWithGaps(points)).toBe('M 0 10 L 10 5 M 30 0 M 60 8');
    // Area fills only the run that can hold an area (>= 2 points).
    expect(areaPathWithGaps(points, 20)).toBe('M 0 10 L 10 5 L 10 20 L 0 20 Z');
    // Runs of one are the dots.
    expect(isolatedPoints(points)).toEqual([
      { x: 30, y: 0 },
      { x: 60, y: 8 },
    ]);
    // No gaps: the plain polyline, unchanged.
    expect(
      linearPathWithGaps([
        { x: 0, y: 1 },
        { x: 5, y: 2 },
      ])
    ).toBe('M 0 1 L 5 2');
    expect(linearPathWithGaps([null, null])).toBe('');
    expect(areaPathWithGaps([null, { x: 1, y: 2 }], 9)).toBe('');
  });

  it('breaks the line at gaps, fills only contiguous runs, and dots isolated buckets', async () => {
    // Blurred mount settles the reveal instantly, so the base Svg alone draws.
    setIsFocused(false);
    const result = await renderChart([0.4, null, 1.2, 0.6, null, 0.9]);

    const paths = hosts(result, 'RNSVGPath');
    const line = paths.find((p) => p.props.strokeWidth === 2);
    expect(line).toBeTruthy();
    // Three measured runs: [0.4], [1.2, 0.6], [0.9] — three sub-paths.
    expect(String(line?.props.d).match(/\bM\b/g)).toHaveLength(3);
    // The area is the only closed (`Z`) path — its gradient fill arrives as
    // a brush payload, not the literal `url(#tsFill)` string.
    const area = paths.find((p) => String(p.props.d).includes('Z'));
    expect(area).toBeTruthy();
    // Only the two-point run holds an area.
    expect(String(area?.props.d).match(/\bM\b/g)).toHaveLength(1);
    expect(String(area?.props.d)).toContain('Z');
    // The two marooned buckets are dots, not invisible movetos.
    const dots = hosts(result, 'RNSVGCircle').filter((c) => c.props.r === 3.5);
    expect(dots).toHaveLength(2);
  });

  it('dots a lone measured bucket between unmeasured ones, with no area', async () => {
    setIsFocused(false);
    const result = await renderChart([null, 0.75, null]);

    const dots = hosts(result, 'RNSVGCircle').filter((c) => c.props.r === 3.5);
    expect(dots).toHaveLength(1);
    // No run of two, so no closed gradient area is drawn across the gaps.
    expect(hosts(result, 'RNSVGPath').some((p) => String(p.props.d).includes('Z'))).toBe(false);
    expect(result.getByLabelText(/peak \$0\.7500 on Jan 6/)).toBeTruthy();
  });

  it('withholds the resting handle and isolated dots until the reveal settles', async () => {
    // Focused mount: the 520ms wipe is playing (revealDone false). The
    // series has a drawable segment plus one isolated bucket (index 0).
    const result = await renderChart([0.4, null, 1.2, 0.6]);
    expect(hosts(result, 'RNSVGClipPath')).toHaveLength(1);
    // No handle parked ahead of the wipe, and no dot ahead of it either.
    expect(hosts(result, 'RNSVGCircle').some((c) => c.props.r === 5)).toBe(false);
    expect(hosts(result, 'RNSVGCircle').filter((c) => c.props.r === 3.5)).toHaveLength(0);

    // Settled (blurred mount): both draw.
    setIsFocused(false);
    const settled = await renderChart([0.4, null, 1.2, 0.6]);
    expect(hosts(settled, 'RNSVGCircle').some((c) => c.props.r === 5)).toBe(true);
    expect(hosts(settled, 'RNSVGCircle').filter((c) => c.props.r === 3.5)).toHaveLength(1);
  });

  it('draws handle and dots immediately for a segment-less (all-isolated) series', async () => {
    // Focused mount, but every run is one bucket: the path is bare movetos
    // with no segment to wipe, so gating on revealDone alone would hide
    // the only marks this series has.
    const result = await renderChart([null, 0.75, null]);
    expect(hosts(result, 'RNSVGCircle').filter((c) => c.props.r === 3.5)).toHaveLength(1);
    expect(hosts(result, 'RNSVGCircle').some((c) => c.props.r === 5)).toBe(true);
  });

  it('treats an all-unmeasured series as no data, not as zeros', async () => {
    setIsFocused(false);
    const result = await renderChart([null, null, null]);

    expect(hosts(result, 'RNSVGText')).toHaveLength(0);
    expect(hosts(result, 'RNSVGCircle').filter((c) => c.props.r === 3.5)).toHaveLength(0);
    expect(hosts(result, 'RNSVGPath').some((p) => p.props.strokeWidth === 2)).toBe(false);
    expect(result.queryByRole('adjustable')).toBeNull();
    expect(result.getByLabelText('No measured data in this period')).toBeTruthy();
  });

  it('breaks the line at a non-finite bucket instead of plotting it as a measured zero', async () => {
    setIsFocused(false);
    const result = await renderChart([5, Number.NaN, 3]);

    const line = hosts(result, 'RNSVGPath').find((p) => p.props.strokeWidth === 2);
    expect(line).toBeTruthy();
    // Two isolated runs (bare movetos, no `L` segment bridging the NaN):
    // the baseline dip a fabricated zero would draw is gone.
    expect(String(line?.props.d).match(/\bM\b/g)).toHaveLength(2);
    expect(String(line?.props.d)).not.toContain('L');
    // And no gradient area is closed across the gap.
    expect(hosts(result, 'RNSVGPath').some((p) => String(p.props.d).includes('Z'))).toBe(false);
    // The two sides of the gap are isolated measured buckets: dots.
    expect(hosts(result, 'RNSVGCircle').filter((c) => c.props.r === 3.5)).toHaveLength(2);
  });

  it('reads an unmeasured bucket as an em dash everywhere a value is spoken', async () => {
    const formatValue = jest.fn((v: number) => `$${v.toFixed(2)}`);
    const originalOS = Platform.OS;
    setPlatformOS('android');
    const announce = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    try {
      const result = await renderChart([0.4, null, 1.2, 0.6], { formatValue });
      // Peak is index 2 (Jan 7): decrement steps onto the unmeasured bucket.
      await act(async () => {
        await fireEvent(result.getByRole('adjustable'), 'accessibilityAction', {
          nativeEvent: { actionName: 'decrement' },
        });
      });
      expect(announce).toHaveBeenLastCalledWith('Jan 6: —');
      expect(result.getByText('—')).toBeTruthy();
      expect(result.getByRole('adjustable').props.accessibilityValue.text).toBe('Jan 6: —');
      // The gap is never passed through the value formatter as a number.
      expect(formatValue.mock.calls.some(([v]) => (v as unknown) === null)).toBe(false);
    } finally {
      announce.mockRestore();
      setPlatformOS(originalOS);
    }
  });
});

describe('peak clause in the screen-reader summary', () => {
  it('names the peak date for a unique day peak, in the readout form', async () => {
    const result = await renderChart([0.4, 0, 1.2, 0.6]);
    expect(
      result.getByLabelText('Spend over 4 periods, total $2.20, peak $1.20 on Jan 7')
    ).toBeTruthy();
  });

  it('omits the date when the displayed peak ties across buckets', async () => {
    const result = await renderChart([1.2, 0.5, 1.2]);
    // Two buckets display $1.20: "on Jan 5" would arbitrarily crown the first.
    expect(result.getByLabelText('Spend over 3 periods, total $2.90, peak $1.20')).toBeTruthy();
    expect(result.queryByLabelText(/peak \$1\.20 on/)).toBeNull();
  });

  it('omits the date when sub-cent buckets tie at the formatted bound', async () => {
    const result = await renderChart([0.0012, 0.0013, 0]);
    // Both leading buckets format as `<$0.01` — a displayed tie, so no date.
    expect(result.queryByLabelText(/peak <\$0\.01 on/)).toBeNull();
    expect(result.getByLabelText(/peak <\$0\.01/)).toBeTruthy();
  });

  it('says "in week of …" for a weekly peak', async () => {
    const result = await renderChart([0.4, 0, 1.2, 0.6], { granularity: 'week' });
    expect(result.getByLabelText(/peak \$1\.20 in week of Jan 7/)).toBeTruthy();
  });

  it('carries the UTC offset for an hourly peak, so a repeated hour is distinct', async () => {
    const hour = 60 * 60 * 1000;
    const result = await renderScreen(
      <TimeSeriesChart
        timestamps={timestamps(4).map((t, i) => START + i * hour)}
        values={[0.4, 0, 1.2, 0.6]}
        granularity="hour"
      />
    );
    expect(result.getByLabelText(/peak \$1\.20 on .*GMT[+-]\d+/)).toBeTruthy();
  });
});

describe('hour axis ticks at the fall-back repeat', () => {
  const HOUR = 60 * 60 * 1000;

  async function renderHourChart(buckets: number): Promise<RenderResult> {
    // Count kind keeps the y gutter at its 40pt floor, so the tick budget at
    // 320pt wide is deterministic: maxLabels = floor(268 / (48 + 16)) = 4.
    const result = await renderScreen(
      <TimeSeriesChart
        timestamps={Array.from({ length: buckets }, (_, i) => START + i * HOUR)}
        values={Array.from({ length: buckets }, (_, i) => (i === 2 ? 2 : 1))}
        granularity="hour"
        valueKind="count"
      />
    );
    await act(async () => {
      await fireEvent(result.getByTestId('time-series-chart'), 'layout', {
        nativeEvent: { layout: { x: 0, y: 0, width: 320, height: 180 } },
      });
    });
    return result;
  }

  it('offsets colliding tick labels and widens their box to fit', async () => {
    const originalWindow = Dimensions.get('window');
    const originalScreen = Dimensions.get('screen');
    try {
      // Pin 1x: the tick budget (and therefore which buckets are labelled)
      // is a function of the subscribed font scale.
      await act(async () => {
        setWindowFontScale(1);
      });
      // 48 hourly buckets at a 4-label budget: stride 12 selects buckets
      // 0, 12, 24, 36 (+47) — buckets 24/36 repeat the local clock times of
      // 0/12 one day later, the hermetic stand-in for a fall-back repeated
      // hour (see dates.test), so in the candidate set the repeated labels
      // gain the UTC offset and the day-start ticks gain a date stamp.
      // Those labels ink 95–140pt, and at this 320pt width they cannot
      // survive next to the edge-aligned endpoints under their *real* ink
      // boxes: the left-aligned first label overstrikes the stamped tick
      // 12h later, and each wide stamped tick overstrikes the next. Box
      // thinning drops the interior ticks (the stamp migrates to the last
      // tick) rather than letting them overstrike as the old centred
      // estimate did; offset labels surviving at a fitting width are
      // pinned in the pure thinning suite above.
      const result = await renderHourChart(48);
      const labels = tickLabels(result);
      expect(labels).toHaveLength(2);
      // Endpoints preserved; with its collision partner thinned away, the
      // first label is plain again.
      expect(labels[0]?.text).toMatch(/^\d{1,2}:\d{2} [AP]M$/);
      // The last tick carries the migrated day stamp. (START is Jan 5
      // 00:00 UTC = Jan 4 13:00 in the suite's Pacific/Midway timezone, so
      // the +47h endpoint is Jan 6 local.)
      expect(labels[1]?.text).toMatch(/^Jan 6, \d{1,2}:\d{2} [AP]M$/);
      // The uniform tick box is widened to the longest *surviving* label
      // (the stamped endpoint), far past the 48pt base, or it would clip.
      for (const tick of labels) {
        expect(tick.width).toBeGreaterThan(48);
      }
    } finally {
      await act(async () => {
        Dimensions.set({ window: originalWindow, screen: originalScreen } as never);
      });
    }
  });

  it('keeps plain short hour ticks when no label collides', async () => {
    const originalWindow = Dimensions.get('window');
    const originalScreen = Dimensions.get('screen');
    try {
      await act(async () => {
        setWindowFontScale(1);
      });
      // Pin Bold Text ON, explicitly: the bold-scaled char width decides
      // the tick budget/box widths, so the surviving set must not depend
      // on a neighbouring test's leaked store value. waitFor below lets
      // the pinned read settle.
      jest.spyOn(AccessibilityInfo, 'isBoldTextEnabled').mockResolvedValue(true);
      jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
      resetAccessibilityPreferencesForTests();
      const result = await renderHourChart(24);
      await waitFor(() => {
        expect(tickLabels(result)).toHaveLength(3);
      });
      const labels = tickLabels(result);
      expect(labels.length).toBeGreaterThan(0);
      // No collision in the selected set: no offset suffix is spent.
      expect(labels.some((l) => /GMT[+-]\d+/.test(l.text))).toBe(false);
      // A 24h window always crosses local midnight: exactly one tick — the
      // first of the new day — is date-stamped. START is Jan 5 00:00 UTC =
      // Jan 4 13:00 Pacific/Midway, so the new-day tick in the candidate
      // set is the centred second label; real-ink-box thinning keeps it
      // and both endpoints (their boxes do not overstrike at this width).
      const stamped = labels.filter((l) => /^\w{3} \d{1,2}, /.test(l.text));
      expect(stamped).toHaveLength(1);
      expect(stamped[0]?.text).toMatch(/^Jan 5, \d{1,2}:00 AM$/);
      expect(labels[0]?.text).toMatch(/^\d{1,2}:\d{2} [AP]M$/);
      expect(labels[labels.length - 1]?.text).toMatch(/^\d{1,2}:\d{2} [AP]M$/);
      // The (uniform) box is widened to fit the stamped label.
      for (const tick of labels) {
        expect(tick.width).toBeGreaterThanOrEqual(90);
      }
    } finally {
      jest.restoreAllMocks();
      resetAccessibilityPreferencesForTests();
      await act(async () => {
        Dimensions.set({ window: originalWindow, screen: originalScreen } as never);
      });
    }
  });

  it('thins the appended last-pair on a 30-day range at narrow widths', async () => {
    const originalWindow = Dimensions.get('window');
    const originalScreen = Dimensions.get('screen');
    try {
      await act(async () => {
        setWindowFontScale(1);
      });
      const values = Array.from({ length: 30 }, (_, i) => (i % 5) + 1);
      const result = await renderChart(values);
      const labels = tickLabels(result, /Jan|Feb/);
      // Stride-8 candidates 0,8,16,24,29: the appended last pair sits only
      // 5 buckets (~46pt at this width) apart while the day labels ink
      // ~43pt — the right-aligned last label needs wA/2 + wB + 8 ≈ 73pt of
      // runway. Day/week ranges thin by their real ink boxes now, not just
      // the hour path, so bucket 24 drops and the endpoints stay.
      expect(labels.map((l) => l.text)).toEqual(['Jan 5', 'Jan 13', 'Jan 21', 'Feb 3']);
    } finally {
      await act(async () => {
        Dimensions.set({ window: originalWindow, screen: originalScreen } as never);
      });
    }
  });

  it('thins by the formatted strings a custom formatBucket renders', async () => {
    const originalWindow = Dimensions.get('window');
    const originalScreen = Dimensions.get('screen');
    try {
      await act(async () => {
        setWindowFontScale(1);
      });
      const values = Array.from({ length: 30 }, (_, i) => (i % 5) + 1);
      const result = await renderChart(values, { formatBucket: () => 'September 28' });
      const labels = tickLabels(result, /September/);
      // The candidates are still budgeted on the 48pt base box (stride 8:
      // 0,8,16,24,29 at this width), but a 13-char custom label inks ~89pt —
      // past every neighbour's real edge-aligned/colliding box — so box
      // thinning priced off the *formatted strings* drops every interior
      // tick. The hour-precompute path is bypassed for a custom formatter;
      // this pins the fallback branch, endpoints preserved. The uniform
      // tick box widens past the 48pt base to fit the surviving labels.
      expect(labels).toHaveLength(2);
      for (const label of labels) {
        expect(label.width).toBeGreaterThan(48);
      }
    } finally {
      await act(async () => {
        Dimensions.set({ window: originalWindow, screen: originalScreen } as never);
      });
    }
  });
});

describe('focusedAtMount reveal latch (wrapper-owned focus subscription)', () => {
  it('settles instantly, with no reveal animation, on a blurred mount', async () => {
    const reanimated = jest.requireMock('react-native-reanimated') as Record<string, unknown>;
    const reanimatedMock = reanimated as { withTiming: (...args: unknown[]) => unknown };
    const originalWithTiming = reanimatedMock.withTiming;
    const timingSpy = jest.fn((...args: unknown[]) => originalWithTiming(...args));
    reanimatedMock.withTiming = timingSpy;
    setIsFocused(false);
    try {
      const result = await renderChart([0.4, 0, 1.2, 0.6]);
      // No 520ms wipe was ever started, and no overlay is mounted: the base
      // Svg drew the settled series itself.
      expect(timingSpy).not.toHaveBeenCalled();
      expect(hosts(result, 'RNSVGClipPath')).toHaveLength(0);
      expect(hosts(result, 'RNSVGPath').some((p) => p.props.strokeWidth === 2)).toBe(true);
    } finally {
      reanimatedMock.withTiming = originalWithTiming;
    }
  });

  it('does not settle an in-flight reveal when the tab blurs after mount', async () => {
    const result = await renderChart([0.4, 0, 1.2, 0.6]);
    // Focused mount: the reveal overlay is playing.
    expect(hosts(result, 'RNSVGClipPath')).toHaveLength(1);

    setIsFocused(false);
    await act(async () => {
      result.rerender(
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: 390, height: 844 },
            insets: { top: 47, left: 0, right: 0, bottom: 34 },
          }}
        >
          <QueryClientProvider client={new QueryClient()}>
            <ThemeProvider>
              <TimeSeriesChart
                timestamps={timestamps(4)}
                values={[0.4, 0, 1.2, 0.6]}
                granularity="day"
              />
            </ThemeProvider>
          </QueryClientProvider>
        </SafeAreaProvider>
      );
    });
    // The latch reads only the mount-time focus: the blur does not settle
    // the reveal mid-flight (and the memoised inner never re-rendered —
    // only the wrapper shell saw the flip).
    expect(hosts(result, 'RNSVGClipPath')).toHaveLength(1);
  });
});
