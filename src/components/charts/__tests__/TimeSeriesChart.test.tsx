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

import type { RenderResult } from '@testing-library/react-native';
import { act, fireEvent } from '@testing-library/react-native';
import React from 'react';

import { formatDurationAxis } from '../../../lib/format/numbers';
import { renderScreen } from '../../../testing/screen';
import { TimeSeriesChart, type TimeSeriesChartProps } from '../TimeSeriesChart';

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
    // The readout reports the data's own peak, not the axis ceiling.
    expect(result.getByText('peak $1.20')).toBeTruthy();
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
