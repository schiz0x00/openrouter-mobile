/**
 * Y-axis assertions walk the SVG host tree: RNTL text queries only match RN
 * Text hosts, and the chart draws nothing until a layout pass fires one by hand.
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
import { pinDateMidWeek } from '../../../testing/midWeekDate';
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

// Readouts name the year only outside the current one, so "now" has to sit in
// the fixtures' year for the labels to stay the same after it ends.
beforeEach(pinDateMidWeek);
afterEach(() => jest.useRealTimers());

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
  const frame = result.getByTestId('time-series-chart');
  await act(async () => {
    await fireEvent(frame, 'layout', {
      nativeEvent: { layout: { x: 0, y: 0, width: 320, height: 180 } },
    });
  });
  return result;
}

/** Re-renders under the same provider nesting `renderScreen` mounts, keeping chart state. */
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
  return root.queryAll((node) => node.type === type);
}

/** Text of a host element: svg turns SvgText children into nested spans carrying `content`. */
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

/** Drives the shared `useChartFontScale` store via `Dimensions.set`. */
function setWindowFontScale(fontScale: number) {
  const win = { width: 360, height: 800, scale: 2, fontScale };
  Dimensions.set({ window: win, screen: win } as never);
}

/** X tick labels with box widths, walked under the a11y-hidden axis container. */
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

    expect(hosts(result, 'RNSVGText')).toHaveLength(0);
    // The baseline rule survives: without data it is the only thing in the plot.
    expect(hosts(result, 'RNSVGLine')).toHaveLength(1);

    expect(result.getByLabelText('No activity recorded in this period')).toBeTruthy();
    expect(result.queryByText(/peak/)).toBeNull();
  });

  it('labels a readable scale once there is something to read', async () => {
    const result = await renderChart([0.4, 0, 1.2, 0.6, 0, 0, 0.9]);

    const labels = hosts(result, 'RNSVGText').map(textOf);
    expect(labels.length).toBeGreaterThan(0);
    // Zero is the baseline rule, never a gridline label.
    expect(labels).not.toContain('$0');
    // Every gridline is drawn *and* labelled.
    expect(hosts(result, 'RNSVGLine')).toHaveLength(labels.length + 1);
    // Peak lives in the a11y summary, not duplicated in the visible readout.
    expect(result.getByLabelText(/peak \$1\.20/)).toBeTruthy();
    expect(result.queryByText('peak $1.20')).toBeNull();
  });

  it('draws the zero line in the baseline ink, never the gridline ink', async () => {
    const result = await renderChart([0.4, 0, 1.2, 0.6, 0, 0, 0.9]);

    const lines = hosts(result, 'RNSVGLine');
    expect(lines.length).toBeGreaterThan(1);
    // First line is the baseline; every later line is a labelled gridline. Inks must differ.
    const baselineStroke = lines[0]?.props.stroke;
    const gridlineStroke = lines[1]?.props.stroke;
    expect(baselineStroke).toBeTruthy();
    expect(baselineStroke).not.toEqual(gridlineStroke);
    for (const line of lines.slice(1)) {
      expect(line.props.stroke).toEqual(gridlineStroke);
    }
  });

  it('labels a sub-cent domain with distinct ticks, never repeated `<$0.01`', async () => {
    const result = await renderChart([0.001, 0.004, 0.002, 0.003]);

    const labels = hosts(result, 'RNSVGText').map(textOf);
    expect(labels.length).toBeGreaterThan(1);
    expect(new Set(labels).size).toBe(labels.length);
    expect(labels).not.toContain('<$0.01');
    expect(labels).toContain('$0.004');
  });

  it('routes axis ticks through `formatTick` when a caller supplies one', async () => {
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
    expect(labels).not.toContain('0.5');
    expect(labels.some((label) => label.includes('0.5'))).toBe(false);
    expect(labels).toContain('1');
  });

  it('paints gridlines over the area fill, with the line stroke last', async () => {
    // Blurred mount: settled series in the base Svg alone, so host order is paint order.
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
    // Chart height at 320pt wide is the 190pt floor; baseline sits a couple of points above the edge.
    expect(Number(lines[0]?.props.y1)).toBe(190 - CHART_BOTTOM_INSET_PT);
    expect(CHART_BOTTOM_INSET_PT).toBeLessThanOrEqual(4);
  });

  it('reaches the top gridline: the peak domain extends past the data max', async () => {
    const result = await renderChart([0.4, 0, 1.2, 0.6]);

    const labels = hosts(result, 'RNSVGText').map(textOf);
    expect(labels).toContain('$1.5');
  });
});

describe('layout measurement', () => {
  it('ignores same-width y-shift layouts but honours a real width change', async () => {
    setIsFocused(false);
    const result = await renderChart([0.4, 0, 1.2, 0.6]);
    const lineD = () =>
      String(hosts(result, 'RNSVGPath').find((p) => p.props.strokeWidth === 2)?.props.d ?? '');
    const frame = result.getByTestId('time-series-chart');
    const initial = lineD();
    expect(initial).toBeTruthy();

    await act(async () => {
      await fireEvent(frame, 'layout', {
        nativeEvent: { layout: { x: 0, y: 48, width: 320, height: 180 } },
      });
    });
    expect(lineD()).toBe(initial);

    await act(async () => {
      await fireEvent(frame, 'layout', {
        nativeEvent: { layout: { x: 0, y: 48, width: 200, height: 180 } },
      });
    });
    expect(lineD()).toBeTruthy();
    expect(lineD()).not.toBe(initial);
  });
});

describe('the adjustable plot', () => {
  it('parks `now` on the peak bucket before any interaction', async () => {
    const result = await renderChart([0.4, 0, 1.2, 0.6]);

    const plot = result.getByRole('adjustable');
    expect(plot.props.accessibilityValue).toMatchObject({ min: 0, max: 3, now: 2 });
  });

  it('increment/decrement step the bucket, sync the readout and announce it (Android)', async () => {
    // The manual announce is Android-only: iOS speaks `accessibilityValue.text` itself.
    const originalOS = Platform.OS;
    setPlatformOS('android');
    const announce = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    try {
      const result = await renderChart([0.4, 0, 1.2, 0.6]);
      const plot = result.getByRole('adjustable');

      await act(async () => {
        await fireEvent(plot, 'accessibilityAction', {
          nativeEvent: { actionName: 'increment' },
        });
      });
      expect(announce).toHaveBeenCalledWith('Jan 8: $0.6000');
      expect(result.getByText('$0.6000')).toBeTruthy();
      expect(result.getByRole('adjustable').props.accessibilityValue).toMatchObject({ now: 3 });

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
      expect(result.getByRole('adjustable').props.accessibilityValue).toMatchObject({ now: 1 });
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
      // Web speaks the bucket from `aria-valuetext`: parked on the peak it reads `Jan 7: $1.20`.
      expect(plot.props['aria-valuetext']).toBe('Jan 7: $1.20');
      expect(plot.props['aria-valuenow']).toBe(2);
      await act(async () => {
        await fireEvent(plot, 'onKeyDown', { key: 'ArrowRight', preventDefault: jest.fn() });
      });
      expect(announce).not.toHaveBeenCalled();
      expect(result.getByRole('adjustable').props['aria-valuetext']).toBe('Jan 8: $0.6000');
      expect(result.getByRole('adjustable').props.accessibilityValue).toMatchObject({ now: 3 });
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
    const originalOS = Platform.OS;
    setPlatformOS('android');
    const announce = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    try {
      const result = await renderChart([0.5, -0.0042, 0.25]);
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

  it('renders an accent dot for a single-bucket series', async () => {
    const result = await renderChart([0.75]);

    const circles = hosts(result, 'RNSVGCircle');
    expect(circles.some((c) => c.props.r === 3.5)).toBe(true);
  });

  it('slices mismatched timestamps/values to the shorter length', async () => {
    const result = await renderScreen(
      <TimeSeriesChart timestamps={timestamps(7)} values={[0.5, 1.0, 0.25]} granularity="day" />
    );
    await act(async () => {
      await fireEvent(result.getByTestId('time-series-chart'), 'layout', {
        nativeEvent: { layout: { x: 0, y: 0, width: 320, height: 180 } },
      });
    });

    expect(result.getByLabelText(/over 3 periods/)).toBeTruthy();
    expect(result.getByText('3 days')).toBeTruthy();
  });

  it('plots a negative bucket below the zero line in an extended domain, keeping its raw readout', async () => {
    const result = await renderChart([1, -2, 0.5]);

    const lines = hosts(result, 'RNSVGLine');
    const baseline = lines[0];
    const zeroY = Number(baseline?.props.y1);
    const paths = hosts(result, 'RNSVGPath');
    const allYs = paths.flatMap((path) => {
      const coords = String(path.props.d).match(/-?[\d.]+/g) ?? [];
      return coords.filter((_, i) => i % 2 === 1).map(Number);
    });
    expect(Math.max(...allYs)).toBeGreaterThan(zeroY + 0.01);
    expect(Math.max(...allYs)).toBeLessThanOrEqual(190);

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

describe('pure scrub/domain helpers', () => {
  it('singularises the unit and the period at n=1', () => {
    expect(timeUnitWord('day', 1)).toBe('day');
    expect(timeUnitWord('day', 3)).toBe('days');
    expect(timeUnitWord('hour', 1)).toBe('hour');
    expect(timeUnitWord('week', 2)).toBe('weeks');
  });

  it('keys the scrub reset on the (n, first, last) tuple only', () => {
    const a = scrubTupleKey(4, 100, 400);
    expect(scrubTupleKey(4, 100, 400)).toBe(a);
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
    expect(
      chartDomainMax({ maxValue: 1.2, minValue: 0, valueKind: 'money', hasFormatTick: false })
    ).toBe(1.5);
  });

  it('anchors edge tick labels at their bucket, middles centred', () => {
    const tickIndices = [0, 5, 9];
    const xs = [52, 80, 108, 136, 164, 192, 220, 248, 280, 312];
    expect(
      tickLabelBox({ index: 0, tickIndices, x: xs[0] ?? 0, width: 320, labelWidth: 48 })
    ).toEqual({
      left: 52,
      align: 'left',
    });
    expect(
      tickLabelBox({ index: 9, tickIndices, x: xs[9] ?? 0, width: 320, labelWidth: 48 })
    ).toEqual({
      left: 264,
      align: 'right',
    });
    expect(
      tickLabelBox({ index: 5, tickIndices, x: xs[5] ?? 0, width: 320, labelWidth: 48 })
    ).toEqual({
      left: 168,
      align: 'center',
    });
    expect(
      tickLabelBox({ index: 9, tickIndices, x: 312, width: 320, labelWidth: 48 * 1.3 })
    ).toEqual({ left: 312 - 48 * 1.3, align: 'right' });
  });

  it('date-stamps only the first hour tick of a new local day', () => {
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
    const sameDay = [new Date(2026, 8, 28, 0), new Date(2026, 8, 28, 6)];
    expect(hourAxisTickLabel(sameDay[0] as Date, sameDay)).not.toMatch(/Sep/);
  });

  it('thins colliding hour ticks, preserving endpoints and day stamps', () => {
    const xs = [0, 70, 140, 210, 280];
    const result = thinCollidingTickIndices({
      indices: [0, 1, 2, 3, 4],
      xs,
      labelWidthFor: (idx) => (idx === 2 ? 95 : 50),
      isProtected: (idx) => idx === 2,
    });
    expect(result).toEqual([0, 2, 4]);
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
    // 414pt container, ~298pt plot, 30 daily buckets: the appended last pair
    // (24, 29) needs wA/2 + wB + 8 of runway, far more than the centred estimate.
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
    expect(
      thinCollidingTickIndices({
        indices: [0, 7, 29],
        xs,
        width: 414,
        labelWidthFor: () => 49,
        isProtected: () => false,
      })
    ).toEqual([0, 29]);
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
    const day = 24 * 60 * 60 * 1000;
    const first = new Date(2026, 0, 5, 13).getTime();
    const precompute = createHourTickPrecompute([first, first + day]);

    const both = precompute.labelsForSet([0, 1]);
    expect(both.labels.get(0)).toMatch(/GMT[+-]\d+$/);
    expect(both.labels.get(1)).toMatch(/^\w{3} \d{1,2}, .*GMT[+-]\d+$/);
    expect(both.dayStartIndices.has(1)).toBe(true);
    expect(both.dayStartIndices.has(0)).toBe(false);

    expect(precompute.labelsForSet([0]).labels.get(0)).not.toMatch(/GMT/);
    expect(precompute.labelsForSet([1]).labels.get(1)).not.toMatch(/GMT|^\w{3} \d/);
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
    const thinned = precompute.labelsForSet([0, 2]);
    expect(thinned.dayStartIndices.has(2)).toBe(true);
    expect(thinned.labels.get(2)).toMatch(/^Sep 28, /);
    expect(thinned.labels.get(2)).not.toMatch(/GMT/);
  });

  it('defaults the line to series slot 1, the brand hue — not the drifted light accent', () => {
    expect(chartLineColor(undefined, lightTheme.series, lightTheme.colors.accent)).toBe(
      lightTheme.series[0]
    );
    expect(chartLineColor(undefined, lightTheme.series, lightTheme.colors.accent)).toBe('#617d00');
    expect(darkTheme.series[0]).toBe(darkTheme.colors.accent);
    expect(chartLineColor('#123456', lightTheme.series, lightTheme.colors.accent)).toBe('#123456');
    expect(chartLineColor(undefined, [], lightTheme.colors.accent)).toBe(lightTheme.colors.accent);
  });

  it('reserves a scaled one-line readout height, floored at the original reserve', () => {
    expect(readoutMinHeight(1)).toBe(22);
    expect(readoutMinHeight(1.3)).toBe(24);
    expect(readoutMinHeight(2)).toBe(24);
    expect(readoutMinHeight(3)).toBe(24);
    expect(readoutMinHeight(0.85)).toBe(22);
  });

  it('accepts only stationary, single-touch, non-pan-adjacent releases as taps', () => {
    const base = { panActive: false };
    const start = { x: 100, y: 50, timestamp: 100, numberOfTouches: 1 };
    expect(acceptTapInspection({ ...base, start, end: { x: 108, y: 50, timestamp: 200 } })).toBe(
      true
    );
    expect(acceptTapInspection({ ...base, start, end: { x: 100, y: 58, timestamp: 200 } })).toBe(
      true
    );
    expect(acceptTapInspection({ ...base, start, end: { x: 109, y: 50, timestamp: 200 } })).toBe(
      false
    );
    expect(acceptTapInspection({ ...base, start, end: { x: 100, y: 120, timestamp: 200 } })).toBe(
      false
    );
    expect(acceptTapInspection({ ...base, start, end: { x: 100, y: 50, timestamp: 601 } })).toBe(
      false
    );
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
    expect(
      acceptTapInspection({
        ...base,
        panActive: true,
        start,
        end: { x: 100, y: 50, timestamp: 200 },
      })
    ).toBe(false);
    expect(acceptTapInspection({ ...base, start: null, end: { x: 300, y: 50 } })).toBe(true);
  });
});

describe('scrub state contract', () => {
  it('renders one bucket in the singular and exposes no adjustable trap', async () => {
    const result = await renderChart([0.75]);
    expect(result.getByText('1 day')).toBeTruthy();
    expect(result.getByLabelText(/over 1 period/)).toBeTruthy();
    expect(result.queryByText('1 days')).toBeNull();
    expect(result.queryByRole('adjustable')).toBeNull();
  });

  it('exposes no adjustable plot when scrubbing is off or the series is empty', async () => {
    const off = await renderChart([0.4, 1.2, 0.6], { scrubbable: false });
    expect(off.queryByRole('adjustable')).toBeNull();
    const empty = await renderChart([]);
    expect(empty.queryByRole('adjustable')).toBeNull();
  });

  it('exposes no adjustable plot or parked handle over an all-zero or all-unmeasured series', async () => {
    setIsFocused(false);
    const zeros = await renderChart([0, 0, 0]);
    expect(zeros.queryByRole('adjustable')).toBeNull();
    expect(hosts(zeros, 'RNSVGCircle').some((c) => c.props.r === 5)).toBe(false);
    expect(zeros.getByLabelText('No activity recorded in this period')).toBeTruthy();

    const unmeasured = await renderChart([null, null, null]);
    expect(unmeasured.queryByRole('adjustable')).toBeNull();
    expect(hosts(unmeasured, 'RNSVGCircle').some((c) => c.props.r === 5)).toBe(false);
    // Never measured is not "measured, all zero".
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
    expect(plot.props.accessibilityHint).toMatch(/actions/);

    const yLabels = hosts(result, 'RNSVGText');
    expect(yLabels.length).toBeGreaterThan(0);
    for (const label of yLabels) {
      expect(label.props.font?.fontWeight).toBe(600);
      expect(label.props.font?.letterSpacing).toBeCloseTo(0.3);
      expect(Number(label.props.font?.fontSize)).toBeGreaterThan(0);
    }
  });

  it('bumps the y-axis label weight under OS Bold Text, like every ui/Text', async () => {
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
    // 8-char ticks: plain gutter ceil(8 × 6.5) + 4 = 56 (labels end at 52); bold ×1.12 → 63.
    const formatTick = () => '$1234567';
    const originalWindow = Dimensions.get('window');
    const originalScreen = Dimensions.get('screen');
    try {
      await act(async () => {
        setWindowFontScale(1);
      });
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
    expect(hidden.some((node) => textOf(node).includes('Jan 5'))).toBe(true);
  });

  it('hides tick axis and Y labels from web assistive tech with aria-hidden', async () => {
    const originalOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    try {
      const result = await renderChart([0.4, 0, 1.2, 0.6]);
      const webHidden = result.root?.queryAll((n) => n.props?.['aria-hidden'] === true) ?? [];
      expect(webHidden.some((node) => textOf(node).includes('Jan 5'))).toBe(true);
      expect(webHidden.some((node) => textOf(node).includes('$1.5'))).toBe(true);
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    }
  });

  it('draws the series in series slot 1, matching the ranked bars beside it', async () => {
    const result = await renderChart([0.4, 0, 1.2, 0.6]);
    const line = hosts(result, 'RNSVGPath').find((p) => p.props.strokeWidth === 2);
    const payload = line?.props.stroke?.payload;
    expect(typeof payload).toBe('number');
    const hex = `#${(Number(payload) & 0xffffff).toString(16).padStart(6, '0')}`;
    expect([
      (lightTheme.series[0] ?? '').toLowerCase(),
      (darkTheme.series[0] ?? '').toLowerCase(),
    ]).toContain(hex);
  });

  it('scopes SVG gradient and clip ids per chart instance', async () => {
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
    const fillIds = hosts(result, 'RNSVGLinearGradient').map((n) => n.props.name as string);
    const clipIds = hosts(result, 'RNSVGClipPath').map((n) => n.props.name as string);
    // Base + reveal overlay of one chart share its instance id; across charts they must differ.
    expect(fillIds).toHaveLength(4);
    expect(new Set(fillIds).size).toBe(2);
    for (const id of fillIds) expect(id).toMatch(/-fill$/);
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
      expect(value.props.maxFontSizeMultiplier).toBe(1.3);
      const label = result.getByText('Jan 8');
      expect(label.props.numberOfLines).toBe(1);
      expect(label.props.maxFontSizeMultiplier).toBe(1.3);
      expect(label.props.ellipsizeMode).toBe('middle');
      const containerStyle = StyleSheet.flatten(value.parent?.props.style);
      expect(containerStyle.minHeight).toBe(24);
      const yLabels = hosts(result, 'RNSVGText');
      expect(yLabels.length).toBeGreaterThan(0);
      for (const yLabel of yLabels) {
        expect(Number(yLabel.props.font?.fontSize)).toBeCloseTo(11 * 1.3);
      }

      // Same props, no parent re-render: only the shared store subscription can pick this up.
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
    await act(async () => {
      await fireEvent(plot, 'touchEnd', { nativeEvent: { locationX: 319 } });
    });
    expect(result.getByText('$0.6000')).toBeTruthy();
    expect(result.getByRole('adjustable').props.accessibilityValue).toMatchObject({ now: 3 });
  });

  it('ignores a release far from its press — a vertical scroll starting on the chart', async () => {
    const result = await renderChart([0.4, 0, 1.2, 0.6]);
    const plot = result.getByRole('adjustable');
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
    await rerenderChart(result, shifted, [0.4, 0, 1.2, 0.6]);
    expect(result.queryByText('$0.6000')).toBeNull();
    expect(result.getByText('4 days')).toBeTruthy();
    expect(result.getByRole('adjustable').props.accessibilityValue).toMatchObject({ now: 2 });
    expect(announce).toHaveBeenCalledWith('Selection cleared, new window loaded');
    announce.mockRestore();
  });

  it('announces a selection clear on web too, through the shared aria-live announcer', async () => {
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
    // Same timestamps grid: only the `hasData` edge of the tuple can clear.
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
      expect(result.queryByText('$0.6000')).toBeNull();
      expect(result.queryByText('$0.00')).toBeNull();
      expect(result.queryByRole('adjustable')).toBeNull();
      expect(result.getByLabelText('No activity recorded in this period')).toBeTruthy();
      expect(announce).toHaveBeenCalledWith('Selection cleared, new window loaded');
      announce.mockClear();

      await rerenderChart(result, timestamps(4), [0.4, 0, 1.2, 0.6]);
      expect(result.getByRole('adjustable')).toBeTruthy();
      expect(result.queryByText('$0.6000')).toBeNull();
      expect(result.getByText('4 days')).toBeTruthy();
    } finally {
      announce.mockRestore();
    }
  });

  it('drops a selection clear silently in a blurred tab', async () => {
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

  it('derives chart height from measured width on large screens', async () => {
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
    expect(formatBucket.mock.calls.length).toBeLessThanOrEqual(2);
    expect(formatValue.mock.calls.length).toBeLessThanOrEqual(2);
    expect(result.getByRole('adjustable').props.accessibilityValue.text).toBe('D8: $0.60');
    expect(result.getByText('$0.60')).toBeTruthy();
    expect(result.getByText('D8')).toBeTruthy();
  });

  it('holds a tap inspection before fading (no ~300ms self-destruct)', async () => {
    setIsFocused(false);
    const reanimated = jest.requireMock('react-native-reanimated') as Record<string, unknown>;
    const rm = reanimated as {
      withTiming: (...args: unknown[]) => unknown;
      withDelay: (...args: unknown[]) => unknown;
    };
    const originalTiming = rm.withTiming;
    const originalDelay = rm.withDelay;
    let fadeCallback: ((finished: boolean) => void) | undefined;
    // Fade-in (120ms) completes immediately; the fade-out callback is withheld behind the hold.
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
      expect(SCRUB_HOLD_MS).toBeGreaterThanOrEqual(1500);
      expect(delaySpy).toHaveBeenCalledWith(SCRUB_HOLD_MS, expect.anything());
      expect(result.getByText('$0.6000')).toBeTruthy();
      expect(fadeCallback).toBeTruthy();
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
    expect(linearPathWithGaps(points)).toBe('M 0 10 L 10 5 M 30 0 M 60 8');
    expect(areaPathWithGaps(points, 20)).toBe('M 0 10 L 10 5 L 10 20 L 0 20 Z');
    expect(isolatedPoints(points)).toEqual([
      { x: 30, y: 0 },
      { x: 60, y: 8 },
    ]);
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
    setIsFocused(false);
    const result = await renderChart([0.4, null, 1.2, 0.6, null, 0.9]);

    const paths = hosts(result, 'RNSVGPath');
    const line = paths.find((p) => p.props.strokeWidth === 2);
    expect(line).toBeTruthy();
    expect(String(line?.props.d).match(/\bM\b/g)).toHaveLength(3);
    const area = paths.find((p) => String(p.props.d).includes('Z'));
    expect(area).toBeTruthy();
    expect(String(area?.props.d).match(/\bM\b/g)).toHaveLength(1);
    expect(String(area?.props.d)).toContain('Z');
    const dots = hosts(result, 'RNSVGCircle').filter((c) => c.props.r === 3.5);
    expect(dots).toHaveLength(2);
  });

  it('dots a lone measured bucket between unmeasured ones, with no area', async () => {
    setIsFocused(false);
    const result = await renderChart([null, 0.75, null]);

    const dots = hosts(result, 'RNSVGCircle').filter((c) => c.props.r === 3.5);
    expect(dots).toHaveLength(1);
    expect(hosts(result, 'RNSVGPath').some((p) => String(p.props.d).includes('Z'))).toBe(false);
    expect(result.getByLabelText(/peak \$0\.7500 on Jan 6/)).toBeTruthy();
  });

  it('withholds the resting handle and isolated dots until the reveal settles', async () => {
    const result = await renderChart([0.4, null, 1.2, 0.6]);
    expect(hosts(result, 'RNSVGClipPath')).toHaveLength(1);
    expect(hosts(result, 'RNSVGCircle').some((c) => c.props.r === 5)).toBe(false);
    expect(hosts(result, 'RNSVGCircle').filter((c) => c.props.r === 3.5)).toHaveLength(0);

    setIsFocused(false);
    const settled = await renderChart([0.4, null, 1.2, 0.6]);
    expect(hosts(settled, 'RNSVGCircle').some((c) => c.props.r === 5)).toBe(true);
    expect(hosts(settled, 'RNSVGCircle').filter((c) => c.props.r === 3.5)).toHaveLength(1);
  });

  it('draws handle and dots immediately for a segment-less (all-isolated) series', async () => {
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
    expect(String(line?.props.d).match(/\bM\b/g)).toHaveLength(2);
    expect(String(line?.props.d)).not.toContain('L');
    expect(hosts(result, 'RNSVGPath').some((p) => String(p.props.d).includes('Z'))).toBe(false);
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
      await act(async () => {
        await fireEvent(result.getByRole('adjustable'), 'accessibilityAction', {
          nativeEvent: { actionName: 'decrement' },
        });
      });
      expect(announce).toHaveBeenLastCalledWith('Jan 6: —');
      expect(result.getByText('—')).toBeTruthy();
      expect(result.getByRole('adjustable').props.accessibilityValue.text).toBe('Jan 6: —');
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
    expect(result.getByLabelText('Spend over 3 periods, total $2.90, peak $1.20')).toBeTruthy();
    expect(result.queryByLabelText(/peak \$1\.20 on/)).toBeNull();
  });

  it('omits the date when sub-cent buckets tie at the formatted bound', async () => {
    const result = await renderChart([0.0012, 0.0013, 0]);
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
    // Count kind keeps the y gutter at its 40pt floor, so the tick budget at 320pt is deterministic.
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
      await act(async () => {
        setWindowFontScale(1);
      });
      // 48 hourly buckets at a 4-label budget: stride 12 selects 0, 12, 24, 36 (+47).
      // Wide stamped/offset labels cannot survive next to the endpoints at 320pt,
      // so box thinning drops the interior ticks (the stamp migrates to the last).
      const result = await renderHourChart(48);
      const labels = tickLabels(result);
      expect(labels).toHaveLength(2);
      expect(labels[0]?.text).toMatch(/^\d{1,2}:\d{2} [AP]M$/);
      // START is Jan 5 00:00 UTC = Jan 4 13:00 Pacific/Midway, so +47h is Jan 6 local.
      expect(labels[1]?.text).toMatch(/^Jan 6, \d{1,2}:\d{2} [AP]M$/);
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
      // Pin Bold Text ON explicitly: the bold-scaled char width decides the tick budget.
      jest.spyOn(AccessibilityInfo, 'isBoldTextEnabled').mockResolvedValue(true);
      jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
      resetAccessibilityPreferencesForTests();
      const result = await renderHourChart(24);
      await waitFor(() => {
        expect(tickLabels(result)).toHaveLength(3);
      });
      const labels = tickLabels(result);
      expect(labels.length).toBeGreaterThan(0);
      expect(labels.some((l) => /GMT[+-]\d+/.test(l.text))).toBe(false);
      // A 24h window always crosses local midnight: exactly one tick is date-stamped.
      const stamped = labels.filter((l) => /^\w{3} \d{1,2}, /.test(l.text));
      expect(stamped).toHaveLength(1);
      expect(stamped[0]?.text).toMatch(/^Jan 5, \d{1,2}:00 AM$/);
      expect(labels[0]?.text).toMatch(/^\d{1,2}:\d{2} [AP]M$/);
      expect(labels[labels.length - 1]?.text).toMatch(/^\d{1,2}:\d{2} [AP]M$/);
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
      // Stride-8 candidates 0,8,16,24,29: bucket 24 drops, endpoints stay.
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
      // A 13-char custom label inks ~89pt, so thinning drops every interior tick.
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
      expect(timingSpy).not.toHaveBeenCalled();
      expect(hosts(result, 'RNSVGClipPath')).toHaveLength(0);
      expect(hosts(result, 'RNSVGPath').some((p) => p.props.strokeWidth === 2)).toBe(true);
    } finally {
      reanimatedMock.withTiming = originalWithTiming;
    }
  });

  it('does not settle an in-flight reveal when the tab blurs after mount', async () => {
    const result = await renderChart([0.4, 0, 1.2, 0.6]);
    expect(hosts(result, 'RNSVGClipPath')).toHaveLength(1);

    setIsFocused(false);
    await rerenderChart(result, timestamps(4), [0.4, 0, 1.2, 0.6]);
    // The latch reads only mount-time focus: blur does not settle the reveal mid-flight.
    expect(hosts(result, 'RNSVGClipPath')).toHaveLength(1);
  });
});
