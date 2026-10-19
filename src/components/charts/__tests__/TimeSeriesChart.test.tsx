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

import type { RenderResult } from '@testing-library/react-native';
import { act, fireEvent } from '@testing-library/react-native';
import React from 'react';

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
  const frame = result.getByRole('image');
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

/** The text of one host element, whether it arrived as a string or a node. */
function textOf(node: { children: unknown[] }): string {
  return node.children.map((child) => (typeof child === 'string' ? child : '')).join('');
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
});
