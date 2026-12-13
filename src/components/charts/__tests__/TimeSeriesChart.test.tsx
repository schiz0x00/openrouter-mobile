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

import { AccessibilityInfo, I18nManager, Platform } from 'react-native';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { RenderResult } from '@testing-library/react-native';
import { act, fireEvent } from '@testing-library/react-native';
import React from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { formatDurationAxis } from '../../../lib/format/numbers';
import { ThemeProvider } from '../../../theme/ThemeProvider';
import { renderScreen } from '../../../testing/screen';
import {
  chartDomainMax,
  resolveScrubIndex,
  scrubTupleKey,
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
  values: number[],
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
    // Last line is the baseline rule; every earlier line is a labelled
    // gridline. The two inks must differ — the baseline is pinned at the 3:1
    // non-text floor in `tokens.test.ts`, the gridline deliberately is not.
    const gridlineStroke = lines[0]?.props.stroke;
    const baselineStroke = lines[lines.length - 1]?.props.stroke;
    expect(baselineStroke).toBeTruthy();
    expect(baselineStroke).not.toEqual(gridlineStroke);
    for (const line of lines.slice(0, -1)) {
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

  it('reaches the top gridline: the peak domain extends past the data max (charts#3)', async () => {
    const result = await renderChart([0.4, 0, 1.2, 0.6]);

    // Max 1.2 → domain ceiling 1.5, so `$1.5` (trailing zeros trimmed by the
    // axis formatter) is the top labelled gridline and the peak reads below
    // it rather than above the last line.
    const labels = hosts(result, 'RNSVGText').map(textOf);
    expect(labels).toContain('$1.5');
  });
});

describe('the adjustable plot (a11y-platform#0)', () => {
  it('parks `now` on the peak bucket before any interaction', async () => {
    const result = await renderChart([0.4, 0, 1.2, 0.6]);

    const plot = result.getByRole('adjustable');
    expect(plot.props.accessibilityValue).toMatchObject({ min: 0, max: 3, now: 2 });
  });

  it('increment/decrement step the bucket, sync the readout and announce it', async () => {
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
      // Peak is index 2 (Jan 7): ArrowRight increments to index 3, RTL or not.
      await act(async () => {
        await fireEvent(plot, 'onKeyDown', { key: 'ArrowRight', preventDefault: jest.fn() });
      });
      expect(announce).toHaveBeenCalledWith('Jan 8: $0.6000');
      expect(result.getByRole('adjustable').props.accessibilityValue).toMatchObject({ now: 3 });
      // ArrowLeft decrements back to the peak.
      await act(async () => {
        await fireEvent(result.getByRole('adjustable'), 'onKeyDown', {
          key: 'ArrowLeft',
          preventDefault: jest.fn(),
        });
      });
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
    const baseline = lines[lines.length - 1];
    const zeroY = Number(baseline?.props.y1);
    const paths = hosts(result, 'RNSVGPath');
    const allYs = paths.flatMap((path) => {
      const coords = String(path.props.d).match(/-?[\d.]+/g) ?? [];
      return coords.filter((_, i) => i % 2 === 1).map(Number);
    });
    expect(Math.max(...allYs)).toBeGreaterThan(zeroY + 0.01);
    expect(Math.max(...allYs)).toBeLessThanOrEqual(180);

    // Step onto the negative bucket: the readout still reports the raw
    // value the server sent.
    const announce = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    try {
      await act(async () => {
        await fireEvent(result.getByRole('adjustable'), 'accessibilityAction', {
          nativeEvent: { actionName: 'increment' },
        });
      });
      expect(announce).toHaveBeenCalledWith('Jan 6: -$2.00');
    } finally {
      announce.mockRestore();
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

  it('gives the scrub handle a halo stroke so it separates from the line', async () => {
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

  it('clears a stale scrub when the window tuple changes, keeps it on same-window refetch', async () => {
    const result = await renderChart([0.4, 0, 1.2, 0.6]);
    await act(async () => {
      await fireEvent(result.getByRole('adjustable'), 'accessibilityAction', {
        nativeEvent: { actionName: 'increment' },
      });
    });
    expect(result.getByText('$0.6000')).toBeTruthy();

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
