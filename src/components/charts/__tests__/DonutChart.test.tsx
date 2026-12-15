/**
 * The donut's contracts: no RN `View` inside an `<Svg>`; colour follows the
 * entity, not rank; negatives are excluded from ring, centre and spoken
 * total; the legend maps colour → label → share → exact money, folded last.
 */

import type { RenderResult } from '@testing-library/react-native';
import { act, fireEvent } from '@testing-library/react-native';
import React, { useState } from 'react';
import { Dimensions, Pressable, StyleSheet, Text as RNText } from 'react-native';

import * as Haptics from 'expo-haptics';

import { isSafeIdentifier } from '../../../lib/api/openrouter';
import { buildRanked, type RankedItem } from '../../../lib/analytics/series';
import { formatMoney } from '../../../lib/format/numbers';
import { Radius, TypeScale, darkTheme, lightTheme } from '../../../theme/tokens';
import { renderScreen } from '../../../testing/screen';
import {
  CENTRE_MIN_FONT_SCALE,
  DonutChart,
  MAX_CENTRE_FONT_SCALE,
  cappedCentreFontScale,
  donutCentrePaddingHorizontal,
  donutCentreSizeScale,
  effectiveDonutMaxSlices,
  effectiveDonutThickness,
  isPressableModelItem,
  isPressableModelKey,
  prepareSlices,
} from '../DonutChart';
import { TimeSeriesChart } from '../TimeSeriesChart';

function item(
  key: string,
  label: string,
  value: number,
  extra: Partial<RankedItem> = {}
): RankedItem {
  return {
    key,
    label,
    value,
    share: 0,
    hasShare: true,
    requestCount: 0,
    tokens: 0,
    ...extra,
  };
}

/** Every host in the tree, flattened depth-first. */
function allHosts(
  result: RenderResult
): { type: unknown; props: Record<string, unknown>; children: unknown[] }[] {
  const found: { type: unknown; props: Record<string, unknown>; children: unknown[] }[] = [];
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    const host = node as { type: unknown; props: Record<string, unknown>; children: unknown[] };
    found.push(host);
    for (const child of host.children ?? []) walk(child);
  };
  if (result.root) walk(result.root);
  return found;
}

/** Hosts of one react-native-svg type, in tree order. */
function svgHosts(result: RenderResult, type: string) {
  return allHosts(result).filter((node) => node.type === type);
}

const flatStyle = (s: unknown) =>
  s == null ? {} : (StyleSheet.flatten(s as never) as Record<string, unknown>);

// The shared font-scale store seeds from `Dimensions.get('window')` and
// re-reads on its first subscriber, so each fresh mount picks this mock up.
function mockWindowFontScale(fontScale: number) {
  return jest
    .spyOn(Dimensions, 'get')
    .mockImplementation(() => ({ width: 360, height: 800, scale: 2, fontScale }) as never);
}

const money = (v: number) => formatMoney(v);

/** Two-slice fixture shared by the centre-size suites. */
const twoSlices = () => [item('a/model', 'A model', 10), item('b/model', 'B model', 5)];

/** The host carrying the centre value (`text`), with flattened font metrics. */
function centreFont(result: RenderResult, text = '$15.00') {
  const host = allHosts(result).find(
    (node) => node.children.length === 1 && node.children[0] === text && node.props.style != null
  );
  if (!host) throw new Error(`No centre text host for "${text}"`);
  const flat = StyleSheet.flatten(host.props.style as never) as {
    fontSize?: number;
    lineHeight?: number;
  };
  return { props: host.props, fontSize: flat.fontSize, lineHeight: flat.lineHeight };
}

/** Legend chevrons (RowChevron's static stroke). */
const chevronPaths = (result: RenderResult) =>
  svgHosts(result, 'RNSVGPath').filter((p) => String(p.props.d) === 'M9 4.5L16.5 12L9 19.5');

/** Slice arcs only (arc `d` starts "M <x>"; chevrons are a different shape). */
const arcPaths = (result: RenderResult) =>
  svgHosts(result, 'RNSVGPath').filter((p) => String(p.props.d).startsWith('M '));

/** Resolved text colour of the host carrying `text`. */
function textColorIn(result: RenderResult, text: string): unknown {
  const style = result.getByText(text).props.style as unknown[];
  const first = (Array.isArray(style) ? style[0] : style) as { color?: unknown } | undefined;
  return first?.color;
}

describe('DonutChart structure', () => {
  it('nests no RN View inside an Svg — slices are a sibling overlay while the entrance plays ', async () => {
    const result = await renderScreen(
      <DonutChart
        items={[item('a/model', 'A model', 10), item('b/model', 'B model', 5)]}
        formatValue={money}
      />
    );

    const svgs = svgHosts(result, 'RNSVGSvgView');
    // Two while the entrance plays: base track Svg + temporary overlay.
    expect(svgs.length).toBe(2);
    for (const svg of svgs) {
      const descendantTypes: string[] = [];
      const collect = (node: unknown): void => {
        if (!node || typeof node !== 'object') return;
        const host = node as { type: unknown; children: unknown[] };
        if (host !== (svg as unknown)) descendantTypes.push(String(host.type));
        for (const child of host.children ?? []) collect(child);
      };
      collect(svg);
      // SVG children only (RNSVG*); a plain RN View here is unsupported.
      expect(descendantTypes.every((t) => t.startsWith('RNSVG'))).toBe(true);
      expect(descendantTypes).not.toContain('View');
    }
    // Both slices drew.
    expect(svgHosts(result, 'RNSVGPath')).toHaveLength(2);
  });

  it('is memoised like RankedBars/TimeSeriesChart, bailing out of unrelated renders', async () => {
    // A parent re-render with identical prop identities must not recompute
    // the centre value; counting `formatValue` calls is the observable.
    expect((DonutChart as unknown as { $$typeof?: symbol }).$$typeof).toBe(
      Symbol.for('react.memo')
    );

    const formatValue = jest.fn((value: number) => formatMoney(value));
    const onPressItem = jest.fn();
    const initial = [item('a/model', 'A model', 10), item('b/model', 'B model', 5)];
    const changed = [item('a/model', 'A model', 20), item('b/model', 'B model', 5)];

    function Harness() {
      const [items, setItems] = useState<readonly RankedItem[]>(initial);
      const [, setTick] = useState(0);
      return (
        <>
          <DonutChart items={items} formatValue={formatValue} onPressItem={onPressItem} legend />
          <Pressable accessibilityLabel="unrelated render" onPress={() => setTick((t) => t + 1)}>
            <RNText>unrelated render</RNText>
          </Pressable>
          <Pressable accessibilityLabel="change items" onPress={() => setItems(changed)}>
            <RNText>change items</RNText>
          </Pressable>
        </>
      );
    }

    const result = await renderScreen(<Harness />);
    expect(result.getByText('$15.00')).toBeTruthy();
    const callsAfterMount = formatValue.mock.calls.length;
    expect(callsAfterMount).toBeGreaterThan(0);

    await act(async () => {
      await fireEvent(result.getByLabelText('unrelated render'), 'press');
    });
    // Identical props: the memoised donut bails out.
    expect(formatValue).toHaveBeenCalledTimes(callsAfterMount);

    await act(async () => {
      await fireEvent(result.getByLabelText('change items'), 'press');
    });
    expect(formatValue.mock.calls.length).toBeGreaterThan(callsAfterMount);
    expect(result.getByText('$25.00')).toBeTruthy();
  });

  it('draws a full-ring single slice with a butt cap, no round knob ', async () => {
    const result = await renderScreen(
      <DonutChart items={[item('only/model', 'Only model', 5)]} formatValue={money} />
    );

    const circles = svgHosts(result, 'RNSVGCircle');
    // Linecap extracts to a native enum: butt = 0, round = 1. Never round.
    const ring = circles.find((c) => c.props.strokeLinecap === 0);
    expect(ring).toBeTruthy();
    expect(circles.some((c) => c.props.strokeLinecap === 1)).toBe(false);
  });

  it('draws the track in the chart baseline ink, not the gridline ink', async () => {
    // Oracle: the sibling time-series chart's bottom-most horizontal rule
    // is the baseline ink; the rules above it are the gridline ink.
    const day = 24 * 60 * 60 * 1000;
    const start = Date.UTC(2026, 0, 5);
    const result = await renderScreen(
      <>
        <DonutChart
          items={[item('a/model', 'A model', 10), item('b/model', 'B model', 5)]}
          formatValue={money}
        />
        <TimeSeriesChart
          timestamps={[0, 1, 2, 3].map((i) => start + i * day)}
          values={[0.4, 0, 1.2, 0.6]}
          granularity="day"
        />
      </>
    );
    await act(async () => {
      await fireEvent(result.getByTestId('time-series-chart'), 'layout', {
        nativeEvent: { layout: { x: 0, y: 0, width: 320, height: 180 } },
      });
    });

    const lines = svgHosts(result, 'RNSVGLine');
    expect(lines.length).toBeGreaterThan(1);
    const horizontal = lines.filter((l) => l.props.y1 === l.props.y2);
    const baselineLine = horizontal.reduce((lowest, line) =>
      Number(line.props.y1) > Number(lowest.props.y1) ? line : lowest
    );
    const baselineStroke = baselineLine?.props.stroke;
    const gridlineStroke = horizontal.find((l) => l !== baselineLine)?.props.stroke;
    expect(gridlineStroke).toBeTruthy();

    // The track is the donut's ring: the only circle at the default 22pt.
    const track = svgHosts(result, 'RNSVGCircle').find((c) => c.props.strokeWidth === 22);
    expect(track).toBeTruthy();
    expect(track?.props.stroke).toEqual(baselineStroke);
    expect(track?.props.stroke).not.toEqual(gridlineStroke);
  });
});

describe('DonutChart colours and totals', () => {
  it('assigns colour by entity key, stable across re-ranks ', async () => {
    const a = item('a/model', 'A model', 10);
    const b = item('b/model', 'B model', 5);

    const first = await renderScreen(<DonutChart items={[b, a]} formatValue={money} />);
    const firstFills = svgHosts(first, 'RNSVGPath').map((p) => p.props.fill);

    const second = await renderScreen(<DonutChart items={[a, b]} formatValue={money} />);
    const secondFills = svgHosts(second, 'RNSVGPath').map((p) => p.props.fill);

    // Distinct slots (fills arrive as processed colours; compare by value).
    expect(firstFills[0]).not.toEqual(firstFills[1]);
    // …and each model keeps its hue when the ranking flips.
    expect(secondFills[0]).toEqual(firstFills[1]);
    expect(secondFills[1]).toEqual(firstFills[0]);
  });

  it('excludes negatives from slices, centre total and the spoken total ', async () => {
    const result = await renderScreen(
      <DonutChart
        items={[
          item('a/model', 'A model', 10),
          item('refund/bucket', 'Refund', -4),
          item('c/model', 'C model', 10),
        ]}
        formatValue={money}
      />
    );

    expect(svgHosts(result, 'RNSVGPath')).toHaveLength(2);
    expect(result.getByText('$20.00')).toBeTruthy();
    expect(result.getByLabelText(/Total \$20\.00 \(negative values excluded\)/)).toBeTruthy();
  });

  it('recomputes the share against the filtered total even when the producer reported none', async () => {
    // Producer `hasShare: false` was against a grand total including
    // negatives; the filtered ring is fully shareable (100% here).
    const result = await renderScreen(
      <DonutChart
        items={[item('a/model', 'A model', 10, { hasShare: false })]}
        formatValue={money}
        legend
      />
    );

    const label = result.getByLabelText(/Spend by 1 category/).props.accessibilityLabel as string;
    expect(label).toContain('A model 100% $10.00');
    expect(result.getByText('100%')).toBeTruthy();
  });

  it('labels slices with shares against the filtered-positive total, summing to 100%', async () => {
    // Producer shares use the grand total including the negative bucket
    // (80); the ring angles against 100, so legend/speech must too.
    const result = await renderScreen(
      <DonutChart
        items={[
          item('a/model', 'A model', 60, { share: 0.75 }),
          item('b/model', 'B model', 30, { share: 0.375 }),
          item('c/model', 'C model', 10, { share: 0.125 }),
          item('refund/bucket', 'Refund', -20),
        ]}
        formatValue={money}
        legend
      />
    );

    expect(result.getByText('60.0%')).toBeTruthy();
    expect(result.getByText('30.0%')).toBeTruthy();
    expect(result.getByText('10.0%')).toBeTruthy();
    const label = result.getByLabelText(/Spend by 3 categories/).props.accessibilityLabel as string;
    const spoken = [...label.matchAll(/([\d.]+)%/g)].map((m) => Number(m[1]));
    expect(spoken.reduce((s, v) => s + v, 0)).toBeCloseTo(100, 5);
  });

  it('shows shares when the producer grand total was non-positive but the filtered ring is positive', async () => {
    // Grand total is -10 (`hasShare: false`), yet the filtered ring is
    // positive and its shares are defined.
    const result = await renderScreen(
      <DonutChart
        items={[
          item('a/model', 'A model', 10, { share: 0, hasShare: false }),
          item('b/model', 'B model', 10, { share: 0, hasShare: false }),
          item('refund/bucket', 'Refund', -30, { share: 0, hasShare: false }),
        ]}
        formatValue={money}
        legend
      />
    );

    expect(result.getAllByText('50.0%')).toHaveLength(2);
    const label = result.getByLabelText(/Spend by 2 categories/).props.accessibilityLabel as string;
    expect(label).toContain('A model 50.0% $10.00');
  });
});

describe('DonutChart overflow scaling', () => {
  const palette = [
    '#111111',
    '#222222',
    '#333333',
    '#444444',
    '#555555',
    '#666666',
    '#777777',
    '#888888',
  ];

  it('keeps two 1e308 slices at share 0.5 / sweep PI each instead of zeroing the ring', () => {
    // Raw total is Infinity, zeroing every share; scaling preserves them.
    const slices = prepareSlices(
      [item('a/model', 'A model', 1e308), item('b/model', 'B model', 1e308)],
      6,
      '#999999',
      palette
    );
    expect(slices).toHaveLength(2);
    expect(slices[0]?.share).toBe(0.5);
    expect(slices[1]?.share).toBe(0.5);
    expect(slices[0]?.hasShare).toBe(true);
    expect((slices[0]?.endAngle ?? 0) - (slices[0]?.startAngle ?? 0)).toBeCloseTo(Math.PI, 12);
    expect((slices[1]?.endAngle ?? 0) - (slices[1]?.startAngle ?? 0)).toBeCloseTo(Math.PI, 12);
    expect(slices[0]?.value).toBe(1e308);
    expect(slices[1]?.value).toBe(1e308);
  });

  it('clamps restored MAX_VALUE slices instead of overflowing them to Infinity', () => {
    const slices = prepareSlices(
      [item('a/model', 'A model', Number.MAX_VALUE), item('b/model', 'B model', Number.MAX_VALUE)],
      6,
      '#999999',
      palette
    );
    expect(slices[0]?.share).toBe(0.5);
    expect(slices[1]?.share).toBe(0.5);
    expect((slices[0]?.endAngle ?? 0) - (slices[0]?.startAngle ?? 0)).toBeCloseTo(Math.PI, 12);
    expect((slices[1]?.endAngle ?? 0) - (slices[1]?.startAngle ?? 0)).toBeCloseTo(Math.PI, 12);
    for (const slice of slices) {
      expect(Number.isFinite(slice?.value)).toBe(true);
      expect(slice?.value).toBe(Number.MAX_VALUE);
    }
  });

  it('preserves unequal huge proportions and folds a huge tail in scaled units', () => {
    const unequal = prepareSlices(
      [item('a/model', 'A model', 1e308), item('b/model', 'B model', 5e307)],
      6,
      '#999999',
      palette
    );
    expect(unequal[0]?.share).toBeCloseTo(2 / 3, 12);
    expect(unequal[1]?.share).toBeCloseTo(1 / 3, 12);

    // Eight huge slices capped at six: the fold accumulates scaled (2 of 8).
    const many = prepareSlices(
      Array.from({ length: 8 }, (_, i) => item(`m${i}/model`, `Model ${i}`, 1e308)),
      6,
      '#999999',
      palette
    );
    expect(many).toHaveLength(7);
    const folded = many[many.length - 1];
    expect(folded?.key).toBe('__rest__');
    expect(folded?.share).toBe(0.25);
    expect(Number.isFinite(folded?.value)).toBe(true);
    expect((folded?.endAngle ?? 0) - (folded?.startAngle ?? 0)).toBeCloseTo(Math.PI / 2, 12);
  });

  it('draws both half rings and never hands the centre formatter Infinity', async () => {
    const formatValue = jest.fn((value: number) => formatMoney(value));
    const result = await renderScreen(
      <DonutChart
        items={[item('a/model', 'A model', 1e308), item('b/model', 'B model', 1e308)]}
        formatValue={formatValue}
        legend
      />
    );
    // Two distinct half-ring arcs (zeroed sweeps would degenerate together).
    const paths = arcPaths(result);
    expect(paths).toHaveLength(2);
    expect(paths[0]?.props.d).not.toBe(paths[1]?.props.d);
    for (const p of paths) expect(String(p.props.d)).not.toContain('NaN');
    expect(result.getAllByText('50.0%')).toHaveLength(2);
    const label = result.getByLabelText(/Spend by 2 categories/).props.accessibilityLabel as string;
    expect(label).toContain('A model 50.0%');
    expect(label).toContain('B model 50.0%');
    expect(formatValue.mock.calls.length).toBeGreaterThan(0);
    for (const [value] of formatValue.mock.calls) {
      expect(Number.isFinite(value)).toBe(true);
    }
  });
});

describe('DonutChart empty states', () => {
  it('names the negative total for an all-negative breakdown instead of a bare "No spend"', async () => {
    // Refund-only: no slices, but the credits are real — named via the
    // caller's `formatValue` (a sentinel, so `formatExact` cannot pass).
    const formatValue = jest.fn((value: number) => `fmt:${value}`);
    const result = await renderScreen(
      <DonutChart
        items={[item('refund/a', 'Refund A', -4), item('refund/b', 'Refund B', -6)]}
        formatValue={formatValue}
      />
    );

    expect(result.getByText('No positive spend to split')).toBeTruthy();
    expect(result.getByText('fmt:-10')).toBeTruthy();
    expect(result.queryByText('No spend')).toBeNull();
    expect(formatValue).toHaveBeenCalledWith(-10);
    const container = result.getByLabelText(/No positive spend to split/);
    expect(container.props.accessibilityLabel).toContain('Negative total fmt:-10');
  });

  it('keeps plain "No spend" (visibly and spoken) for an all-zero breakdown', async () => {
    const formatValue = jest.fn((value: number) => `fmt:${value}`);
    const result = await renderScreen(
      <DonutChart
        items={[item('a/model', 'A model', 0), item('b/model', 'B model', 0)]}
        formatValue={formatValue}
      />
    );

    expect(result.getByText('No spend')).toBeTruthy();
    expect(result.queryByText('No positive spend to split')).toBeNull();
    expect(result.getAllByLabelText('No spend').length).toBeGreaterThanOrEqual(1);
    // The caller's formatter is never invoked on this branch.
    expect(formatValue).not.toHaveBeenCalled();
  });
});

describe('DonutChart centre Dynamic Type', () => {
  it('caps the centre scale at 1.3x (and harmless input at 1x)', () => {
    expect(MAX_CENTRE_FONT_SCALE).toBe(1.3);
    expect(cappedCentreFontScale(1)).toBe(1);
    expect(cappedCentreFontScale(1.15)).toBe(1.15);
    expect(cappedCentreFontScale(1.3)).toBe(1.3);
    expect(cappedCentreFontScale(2)).toBe(1.3);
    expect(cappedCentreFontScale(0)).toBe(1);
    expect(cappedCentreFontScale(-1)).toBe(1);
    expect(cappedCentreFontScale(Number.NaN)).toBe(1);
    expect(cappedCentreFontScale(Number.POSITIVE_INFINITY)).toBe(1);
  });

  it('grows the centre source size at 2.0x, capped — shrink-to-fit guards one line', async () => {
    const spy = mockWindowFontScale(2);
    try {
      const result = await renderScreen(<DonutChart items={twoSlices()} formatValue={money} />);
      const centre = centreFont(result);
      // Larger than 1x but bounded by the cap; RN scaling is off (no doubling).
      expect(centre.fontSize).toBe(TypeScale.title2.fontSize * MAX_CENTRE_FONT_SCALE);
      expect(centre.fontSize).toBeGreaterThan(TypeScale.title2.fontSize);
      expect(centre.lineHeight).toBe(TypeScale.title2.lineHeight * MAX_CENTRE_FONT_SCALE);
      expect(centre.props.allowFontScaling).toBe(false);
      // One line, shrink-to-fit to the 0.45 floor (the props are the pin;
      // native measurement does the fitting).
      expect(centre.props.numberOfLines).toBe(1);
      expect(centre.props.adjustsFontSizeToFit).toBe(true);
      expect(centre.props.minimumFontScale).toBe(CENTRE_MIN_FONT_SCALE);
      expect(CENTRE_MIN_FONT_SCALE).toBe(0.45);
      expect(result.getByLabelText(/Total \$15\.00/)).toBeTruthy();
    } finally {
      spy.mockRestore();
    }
  });

  it('derives the centre overlay padding from the ring geometry, not a fixed inset', async () => {
    // Thickness + 2pt: 24 at 168pt, growing with a 248pt ring, following
    // a caller-supplied thickness verbatim.
    expect(donutCentrePaddingHorizontal(168)).toBe(24);
    expect(donutCentrePaddingHorizontal(248)).toBe(34);
    expect(donutCentrePaddingHorizontal(100)).toBe(20);
    expect(donutCentrePaddingHorizontal(168, 10)).toBe(12);
    expect(donutCentrePaddingHorizontal(Number.NaN)).toBe(24);

    const spy = mockWindowFontScale(1);
    try {
      const result = await renderScreen(<DonutChart items={twoSlices()} formatValue={money} />);
      const overlay = allHosts(result).find(
        (h) => typeof flatStyle(h.props.style).paddingHorizontal === 'number'
      );
      if (!overlay) throw new Error('no centre overlay host');
      expect(flatStyle(overlay.props.style).paddingHorizontal).toBe(24);
    } finally {
      spy.mockRestore();
    }
  });

  it('renders the centre at the plain token size at 1.0x', async () => {
    const spy = mockWindowFontScale(1);
    try {
      const result = await renderScreen(<DonutChart items={twoSlices()} formatValue={money} />);
      const centre = centreFont(result);
      expect(centre.fontSize).toBe(TypeScale.title2.fontSize);
      expect(centre.lineHeight).toBe(TypeScale.title2.lineHeight);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('DonutChart ring and centre scale with size', () => {
  it('derives thickness as clamp(size * 0.13, 18, 34) and centre scale as clamp(size/168, 1, 1.3)', () => {
    expect(effectiveDonutThickness(168)).toBe(22);
    expect(effectiveDonutThickness(248)).toBe(32);
    expect(effectiveDonutThickness(100)).toBe(18);
    expect(effectiveDonutThickness(400)).toBe(34);
    expect(effectiveDonutThickness(Number.NaN)).toBe(22);
    // A caller-supplied thickness always wins verbatim.
    expect(effectiveDonutThickness(248, 10)).toBe(10);
    expect(effectiveDonutThickness(248, Number.NaN)).toBe(32);

    expect(donutCentreSizeScale(168)).toBe(1);
    expect(donutCentreSizeScale(248)).toBe(MAX_CENTRE_FONT_SCALE);
    expect(donutCentreSizeScale(100)).toBe(1);
    expect(donutCentreSizeScale(Number.NaN)).toBe(1);
    expect(donutCentreSizeScale(0)).toBe(1);
  });

  it('draws a 32pt ring and a grown centre at 248pt with no thickness passed', async () => {
    const spy = mockWindowFontScale(1);
    try {
      const result = await renderScreen(
        <DonutChart items={twoSlices()} formatValue={money} size={248} />
      );
      const track = svgHosts(result, 'RNSVGCircle').find((c) => c.props.strokeWidth === 32);
      expect(track).toBeTruthy();
      expect(centreFont(result).fontSize).toBe(TypeScale.title2.fontSize * MAX_CENTRE_FONT_SCALE);
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps the 22pt phone ring and plain centre size at the default 168pt', async () => {
    const spy = mockWindowFontScale(1);
    try {
      const result = await renderScreen(<DonutChart items={twoSlices()} formatValue={money} />);
      const track = svgHosts(result, 'RNSVGCircle').find((c) => c.props.strokeWidth === 22);
      expect(track).toBeTruthy();
      expect(centreFont(result).fontSize).toBe(TypeScale.title2.fontSize);
    } finally {
      spy.mockRestore();
    }
  });

  it('honours an explicit thickness at a large size instead of deriving one', async () => {
    const result = await renderScreen(
      <DonutChart items={twoSlices()} formatValue={money} size={248} thickness={20} />
    );
    const track = svgHosts(result, 'RNSVGCircle').find((c) => c.props.strokeWidth === 20);
    expect(track).toBeTruthy();
    expect(svgHosts(result, 'RNSVGCircle').some((c) => c.props.strokeWidth === 32)).toBe(false);
  });

  it('scales a single-slice ring with size too', async () => {
    const result = await renderScreen(
      <DonutChart items={[item('a/model', 'A model', 10)]} formatValue={money} size={248} />
    );
    const ring = svgHosts(result, 'RNSVGCircle').find((c) => c.props.strokeWidth === 32);
    expect(ring).toBeTruthy();
  });
});

describe('DonutChart legend', () => {
  it('renders slice-order rows with share + exact money, Other last and inert', async () => {
    const onPressItem = jest.fn();
    const items = [
      item('m1/model', 'Model One', 60, { share: 0.6 }),
      item('m2/model', 'Model Two', 30, { share: 0.3 }),
      item('m3/model', 'Model Three', 20, { share: 0.2 }),
      item('m4/model', 'Model Four', 10, { share: 0.1 }),
      item('m5/model', 'Model Five', 5, { share: 0.05 }),
      item('m6/model', 'Model Six', 3, { share: 0.03 }),
      item('m7/model', 'Model Seven', 2, { share: 0.02 }),
    ];
    const result = await renderScreen(
      <DonutChart items={items} formatValue={money} legend onPressItem={onPressItem} />
    );

    expect(result.getAllByRole('button')).toHaveLength(6);
    expect(result.getByText('Other · 1 more')).toBeTruthy();
    expect(result.queryByRole('button', { name: /Other/ })).toBeNull();
    // Shares recompute against the filtered total (130), not the fixtures'
    // hand-set producer shares: 60/130 = 46.2%.
    expect(result.getByText('$60.00')).toBeTruthy();
    expect(result.getByText('46.2%')).toBeTruthy();

    await act(async () => {
      await fireEvent(result.getByRole('button', { name: /Model One/ }), 'press');
    });
    expect(onPressItem).toHaveBeenCalledWith('m1/model');
  });

  it("treats a producer's '__other__' folded row as tertiary and inert, labelled Other", async () => {
    // Producer fold keyed `__other__`: neutral, no palette slot, inert.
    const onPressItem = jest.fn();
    const ranked = buildRanked(
      [
        { model: 'a/model', total_usage: 50, request_count: 5 },
        { model: 'b/model', total_usage: 30, request_count: 3 },
        { model: 'c/model', total_usage: 10, request_count: 1 },
        { model: 'd/model', total_usage: 6, request_count: 1 },
        { model: 'e/model', total_usage: 4, request_count: 1 },
      ],
      { dimension: 'model', valueColumn: 'total_usage', limit: 2, collapseRest: true }
    );
    expect(ranked[ranked.length - 1]?.key).toBe('__other__');

    const result = await renderScreen(
      <DonutChart items={ranked} formatValue={money} legend onPressItem={onPressItem} />
    );

    // Label normalised from bare "3 more" to "Other · 3 more".
    expect(result.getByText('Other · 3 more')).toBeTruthy();
    expect(result.queryByText('3 more')).toBeNull();
    expect(result.getAllByRole('button')).toHaveLength(2);
    expect(result.queryByRole('button', { name: /Other/ })).toBeNull();
    await act(async () => {
      await fireEvent(result.getByRole('button', { name: /A model|a\/model/ }), 'press');
    });
    expect(onPressItem).toHaveBeenCalledWith('a/model');
    expect(onPressItem).not.toHaveBeenCalledWith('__other__');
    // Tertiary tone: a different resolved ink than a real model.
    expect(textColorIn(result, 'Other · 3 more')).not.toBe(textColorIn(result, 'a/model'));
    const slicePaths = arcPaths(result);
    expect(slicePaths).toHaveLength(3);
  });

  it('excludes non-finite values instead of poisoning the whole ring', async () => {
    const result = await renderScreen(
      <DonutChart
        items={[
          item('a/model', 'A model', 10),
          item('bad/model', 'Bad model', Number.POSITIVE_INFINITY),
          item('nan/model', 'NaN model', Number.NaN),
          item('b/model', 'B model', 10),
        ]}
        formatValue={money}
        legend
      />
    );
    const paths = svgHosts(result, 'RNSVGPath');
    expect(paths).toHaveLength(2);
    for (const p of paths) expect(String(p.props.d)).not.toContain('NaN');
    expect(result.getByText('$20.00')).toBeTruthy();
    expect(result.getByLabelText(/Total \$20\.00/)).toBeTruthy();
    expect(result.queryByText('Bad model')).toBeNull();
  });

  it('reserves a chevron slot on every legend row when rows are pressable', async () => {
    const onPressItem = jest.fn();
    const result = await renderScreen(
      <DonutChart
        items={[
          item('a/model', 'A model', 10),
          item('b/model', 'B model', 5),
          item('c/model', 'C model', 1),
          item('d/model', 'D model', 1),
          item('e/model', 'E model', 1),
          item('f/model', 'F model', 1),
          item('g/model', 'G model', 1),
        ]}
        formatValue={money}
        legend
        onPressItem={onPressItem}
      />
    );
    // One 20pt chevron slot per row (empty on the folded row, so the
    // value column never shifts).
    const slots = allHosts(result).filter((h) => flatStyle(h.props.style).width === 20);
    expect(slots.length).toBeGreaterThanOrEqual(7);
    // Legend capped at 480pt and centred; rows keep a uniform 44pt height.
    const legend = allHosts(result).find((h) => flatStyle(h.props.style).maxWidth === 480);
    expect(legend).toBeTruthy();
    expect(flatStyle(legend?.props.style).alignSelf).toBe('center');
    expect(flatStyle(legend?.props.style).width).toBe('100%');
    const rows44 = allHosts(result).filter((h) => flatStyle(h.props.style).minHeight === 44);
    expect(rows44.length).toBeGreaterThanOrEqual(7);
  });

  it('caps legend glyphs at 1.3x and wraps exact money to two lines at 2x font scale', async () => {
    const spy = mockWindowFontScale(2);
    try {
      const result = await renderScreen(
        <DonutChart
          items={[item('a/model', 'A model', 10), item('b/model', 'B model', 5)]}
          formatValue={money}
          legend
          centerLabel="partial total"
        />
      );
      const centreLabel = allHosts(result).find((h) => h.children[0] === 'partial total');
      expect(centreLabel?.props.maxFontSizeMultiplier).toBe(1.3);
      expect(centreLabel?.props.numberOfLines).toBe(2);
      // Exact money wraps instead of truncating; no fixed-minWidth column.
      const value = allHosts(result).find((h) => h.children[0] === '$10.00');
      expect(value?.props.numberOfLines).toBe(2);
      expect(value?.props.maxFontSizeMultiplier).toBe(1.3);
      expect(flatStyle(value?.props.style).minWidth).toBeUndefined();
      expect(flatStyle(value?.props.style).flexShrink).toBe(0);
      const share = allHosts(result).find((h) => h.children[0] === '66.7%');
      expect(share?.props.maxFontSizeMultiplier).toBe(1.3);
      const modelLabel = allHosts(result).find((h) => h.children[0] === 'A model');
      expect(modelLabel?.props.numberOfLines).toBe(2);
      expect(modelLabel?.props.maxFontSizeMultiplier).toBe(1.3);
    } finally {
      spy.mockRestore();
    }
  });

  it("makes only model-id legend rows pressable — slash-less 'unknown' stays inert and unchevroned, and the latch ticks haptics only on accepted presses", async () => {
    const onPressItem = jest.fn();
    (Haptics.selectionAsync as jest.Mock).mockClear();
    const result = await renderScreen(
      <DonutChart
        items={[
          item('a/model', 'A model', 10),
          item('unknown', 'Unknown', 5),
          item('b/model', 'B model', 5),
        ]}
        formatValue={money}
        legend
        onPressItem={onPressItem}
      />
    );

    // Only model-id rows are buttons; `unknown` is visible but inert.
    expect(result.getAllByRole('button')).toHaveLength(2);
    expect(result.queryByRole('button', { name: /Unknown/ })).toBeNull();
    expect(result.getByText('Unknown')).toBeTruthy();
    const chevrons = chevronPaths(result);
    expect(chevrons).toHaveLength(2);

    // 600ms latch + haptic: accepted press routes/ticks once, an immediate
    // repeat is swallowed whole, a press after the window routes again.
    let now = 1000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      await act(async () => {
        await fireEvent(result.getByRole('button', { name: /A model/ }), 'press');
      });
      expect(onPressItem).toHaveBeenCalledTimes(1);
      expect(onPressItem).toHaveBeenCalledWith('a/model');
      expect(Haptics.selectionAsync).toHaveBeenCalledTimes(1);

      now = 1200;
      await act(async () => {
        await fireEvent(result.getByRole('button', { name: /B model/ }), 'press');
      });
      expect(onPressItem).toHaveBeenCalledTimes(1);
      expect(Haptics.selectionAsync).toHaveBeenCalledTimes(1);

      now = 2000;
      await act(async () => {
        await fireEvent(result.getByRole('button', { name: /B model/ }), 'press');
      });
      expect(onPressItem).toHaveBeenCalledTimes(2);
      expect(onPressItem).toHaveBeenLastCalledWith('b/model');
      expect(Haptics.selectionAsync).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("renders 'unknown' neutral — other colour and tertiary tone, no palette slot — keeping its label, slice and inertness", async () => {
    // `unknown` is neutral but NOT folded: own slice/label, counts in the
    // spoken headline, consumes no palette slot, stays inert.
    const onPressItem = jest.fn();
    const result = await renderScreen(
      <DonutChart
        items={[
          item('a/model', 'A model', 40),
          item('unknown', 'Model not reported', 30),
          item('z/model', 'Z model', 20),
          item('c/model', 'C model', 10),
        ]}
        formatValue={money}
        legend
        maxSlices={3}
        onPressItem={onPressItem}
      />
    );

    // Four arcs: two models, `unknown`, and the folded rest (cap 3).
    const slicePaths = arcPaths(result);
    expect(slicePaths).toHaveLength(4);
    // `unknown` carries the neutral colour, same as the folded slice.
    expect(slicePaths[1]?.props.fill).toEqual(slicePaths[3]?.props.fill);
    expect(slicePaths[1]?.props.fill).not.toEqual(slicePaths[0]?.props.fill);
    expect(slicePaths[1]?.props.fill).not.toEqual(slicePaths[2]?.props.fill);

    // No palette slot consumed: vs a no-sentinel reference, hues match.
    const reference = await renderScreen(
      <DonutChart
        items={[item('a/model', 'A model', 40), item('z/model', 'Z model', 20)]}
        formatValue={money}
      />
    );
    const referencePaths = arcPaths(reference);
    expect(slicePaths[2]?.props.fill).toEqual(referencePaths[1]?.props.fill);
    expect(slicePaths[0]?.props.fill).toEqual(referencePaths[0]?.props.fill);

    expect(result.getByText('Model not reported')).toBeTruthy();
    expect(textColorIn(result, 'Model not reported')).not.toBe(textColorIn(result, 'A model'));

    // Still its own slice in the spoken headline, fold named separately.
    const spoken = result.getByLabelText(/Spend by 3 categories plus Other \(1 more\)/).props
      .accessibilityLabel as string;
    expect(spoken).toContain('Model not reported');

    expect(result.getAllByRole('button')).toHaveLength(2);
    expect(result.queryByRole('button', { name: /not reported/ })).toBeNull();
  });

  it('renders no legend rows unless asked', async () => {
    const result = await renderScreen(
      <DonutChart
        items={[item('a/model', 'A model', 10), item('b/model', 'B model', 5)]}
        formatValue={money}
      />
    );
    expect(result.queryByText('A model')).toBeNull();
  });

  it('renders no fake buttons without a handler — every legend row is one grouped stop', async () => {
    // No `onPressItem`: a model-id key alone must not mint a button.
    const result = await renderScreen(
      <DonutChart
        items={[item('a/model', 'A model', 10), item('b/model', 'B model', 5)]}
        formatValue={money}
        legend
      />
    );

    expect(result.queryByRole('button', { name: /A model/ })).toBeNull();
    expect(result.queryByRole('button', { name: /B model/ })).toBeNull();
    // One grouped stop per row with the composed label, not a button.
    const grouped = result.getByLabelText('A model, 66.7%, $10.00');
    expect(grouped.props.accessible).toBe(true);
    expect(grouped.props.accessibilityRole).not.toBe('button');
    expect(result.getByLabelText('B model, 33.3%, $5.00')).toBeTruthy();
    expect(result.getByText('A model')).toBeTruthy();
  });

  it("anchors dot and chevron to the first caption line, like RankedBars' header", async () => {
    const onPressItem = jest.fn();
    const slotsAt = (result: RenderResult) => {
      const hosts = allHosts(result);
      const row = hosts.find((h) => {
        const f = flatStyle(h.props.style);
        return f.gap === 8 && f.minHeight === 44;
      });
      const dotSlots = hosts.filter((h) => {
        const f = flatStyle(h.props.style);
        return f.width === 20 && f.alignItems === 'center';
      });
      const chevronSlots = hosts.filter((h) => flatStyle(h.props.style).marginStart === -8);
      return { row, dotSlots, chevronSlots };
    };
    const renderLegend = () => (
      <DonutChart
        items={[item('a/model', 'A model', 10), item('b/model', 'B model', 5)]}
        formatValue={money}
        legend
        onPressItem={onPressItem}
      />
    );

    const spy1 = mockWindowFontScale(1);
    try {
      const result = await renderScreen(renderLegend());
      const { row, dotSlots, chevronSlots } = slotsAt(result);
      // flex-start, not centre: a two-line label must not drag slots mid-row.
      expect(flatStyle(row?.props.style).alignItems).toBe('flex-start');
      expect(dotSlots.length).toBeGreaterThanOrEqual(2);
      expect(chevronSlots.length).toBeGreaterThanOrEqual(2);
      for (const slot of [...dotSlots, ...chevronSlots]) {
        const f = flatStyle(slot.props.style);
        expect(f.height).toBe(TypeScale.caption.lineHeight);
        expect(f.justifyContent).toBe('center');
      }
    } finally {
      spy1.mockRestore();
    }
  });

  it("scales the first-line slot with Dynamic Type to the 1.3x cap, not RankedBars' hard-coded 18pt", async () => {
    // Own mount so the font-scale store re-reads Dimensions.
    const spy = mockWindowFontScale(2);
    try {
      const result = await renderScreen(
        <DonutChart
          items={[item('a/model', 'A model', 10), item('b/model', 'B model', 5)]}
          formatValue={money}
          legend
          onPressItem={jest.fn()}
        />
      );
      const hosts = allHosts(result);
      const expected = Math.round(TypeScale.caption.lineHeight * 1.3);
      const dotSlots = hosts.filter((h) => {
        const f = flatStyle(h.props.style);
        return f.width === 20 && f.alignItems === 'center';
      });
      const chevronSlots = hosts.filter((h) => flatStyle(h.props.style).marginStart === -8);
      expect(dotSlots.length).toBeGreaterThanOrEqual(2);
      expect(chevronSlots.length).toBeGreaterThanOrEqual(2);
      for (const slot of [...dotSlots, ...chevronSlots]) {
        expect(flatStyle(slot.props.style).height).toBe(expected);
      }
    } finally {
      spy.mockRestore();
    }
  });
});

describe('DonutChart isItemPressable predicate', () => {
  it('honours a stricter caller predicate over the default rule — unsafe ids render inert, safe ones route', async () => {
    // Strict `isPressableModelItem`: an unsafe id (`%`) stays inert, a safe
    // model id still routes.
    const onPressItem = jest.fn();
    const result = await renderScreen(
      <DonutChart
        items={[
          item('a/model', 'A model', 10),
          item('bad%key/model', 'Bad model', 5),
          item('b/model', 'B model', 5),
        ]}
        formatValue={money}
        legend
        onPressItem={onPressItem}
        isItemPressable={isPressableModelItem}
      />
    );

    // Only safe model rows are buttons; the unsafe row stays inert.
    expect(result.getAllByRole('button')).toHaveLength(2);
    expect(result.queryByRole('button', { name: /Bad model/ })).toBeNull();
    expect(result.getByText('Bad model')).toBeTruthy();
    const chevrons = chevronPaths(result);
    expect(chevrons).toHaveLength(2);

    await act(async () => {
      await fireEvent(result.getByRole('button', { name: /A model/ }), 'press');
    });
    expect(onPressItem).toHaveBeenCalledWith('a/model');
    expect(onPressItem).not.toHaveBeenCalledWith('bad%key/model');
  });

  it('lets a caller predicate admit a slash-less key the default heuristic would refuse', async () => {
    // The predicate replaces the slash check: slash-less `openai` routes.
    const onPressItem = jest.fn();
    const result = await renderScreen(
      <DonutChart
        items={[item('openai', 'OpenAI', 10), item('anthropic', 'Anthropic', 5)]}
        formatValue={money}
        legend
        onPressItem={onPressItem}
        isItemPressable={(itemToCheck) => isSafeIdentifier(itemToCheck.key)}
      />
    );
    expect(result.getAllByRole('button')).toHaveLength(2);
    await act(async () => {
      await fireEvent(result.getByRole('button', { name: /OpenAI/ }), 'press');
    });
    expect(onPressItem).toHaveBeenCalledWith('openai');
  });

  it('keeps folded and unknown rows inert even when the predicate would admit their keys', async () => {
    // Neutral rows stay inert even when the predicate admits their keys.
    const onPressItem = jest.fn();
    const result = await renderScreen(
      <DonutChart
        items={[
          item('a/model', 'A model', 10),
          item('unknown', 'Unknown', 5),
          item('b/model', 'B model', 5),
          item('c/model', 'C model', 1),
          item('d/model', 'D model', 1),
          item('e/model', 'E model', 1),
          item('f/model', 'F model', 1),
        ]}
        formatValue={money}
        legend
        onPressItem={onPressItem}
        isItemPressable={(itemToCheck) => isSafeIdentifier(itemToCheck.key)}
      />
    );
    // `unknown` and the folded Other are never buttons.
    expect(result.queryByRole('button', { name: /Unknown/ })).toBeNull();
    expect(result.queryByRole('button', { name: /Other/ })).toBeNull();
    for (const button of result.getAllByRole('button')) {
      const label = String(button.props.accessibilityLabel ?? '');
      expect(label).not.toContain('Unknown');
      expect(label).not.toContain('Other');
    }
  });

  it('pins the strict default rule: sentinels, slash-less, and unsafe ids never route', () => {
    // The strict rule Usage/Activity share.
    for (const key of ['a/model', 'openai/gpt-4o', 'openai/gpt-4o:free']) {
      expect(isPressableModelKey(key)).toBe(true);
      expect(isPressableModelItem(item(key, key, 1))).toBe(true);
    }
    for (const key of [
      '__other__',
      '__rest__',
      'unknown',
      'openai',
      '',
      'openai/\ud800gpt',
      'a/../b',
      'a/./b',
      'bad%key/model',
      'bad?key/model',
      'bad#key/model',
      'a/b c',
      'a//b',
      '/model',
      'a/',
      'a\\b/model',
    ]) {
      expect(isPressableModelKey(key)).toBe(false);
    }
  });

  it('renders unsafe ids inert by default — no button, no chevron, no route (no predicate passed)', async () => {
    // Even with no predicate passed, unsafe ids cannot mint a button
    // whose tap would throw `URIError` in the router.
    const onPressItem = jest.fn();
    const result = await renderScreen(
      <DonutChart
        items={[
          item('a/model', 'A model', 30),
          item('bad%key/model', 'Bad percent', 10),
          item('openai/\ud800gpt', 'Surrogate model', 9),
          item('a/../b', 'Traversal model', 8),
          item('a/b c', 'Spaced model', 7),
          item('b/model', 'B model', 5),
        ]}
        formatValue={money}
        legend
        onPressItem={onPressItem}
      />
    );

    // Only safe model rows are buttons; unsafe rows stay inert.
    expect(result.getAllByRole('button')).toHaveLength(2);
    for (const label of ['Bad percent', 'Surrogate model', 'Traversal model', 'Spaced model']) {
      expect(result.queryByRole('button', { name: new RegExp(label) })).toBeNull();
      expect(result.getByText(label)).toBeTruthy();
    }
    const chevrons = chevronPaths(result);
    expect(chevrons).toHaveLength(2);

    await act(async () => {
      await fireEvent(result.getByRole('button', { name: /A model/ }), 'press');
    });
    expect(onPressItem).toHaveBeenCalledTimes(1);
    expect(onPressItem).toHaveBeenCalledWith('a/model');
  });
});

describe('DonutChart fold naming, palette bound, spoken total and alignment', () => {
  const twelve = () =>
    Array.from({ length: 12 }, (_, i) => item(`m${i + 1}/model`, `Model ${i + 1}`, (12 - i) * 10));

  it('names its fold "Other · N more" with the folded count, in legend and speech', async () => {
    // 12 models, cap 6: the tail (models 7–12) totals $210.
    const result = await renderScreen(<DonutChart items={twelve()} formatValue={money} legend />);
    expect(result.getByText('Other · 6 more')).toBeTruthy();
    // The fold is not a seventh category: six named plus the fold.
    const spoken = result.getByLabelText(/Spend by 6 categories plus Other \(6 more\)/).props
      .accessibilityLabel as string;
    expect(spoken).not.toContain('7 categories');
    expect(spoken).toContain('Other · 6 more');
    expect(spoken).toContain('$210.00');
  });

  it('speaks the singular + fold headline without counting Other as a category', async () => {
    const result = await renderScreen(
      <DonutChart
        items={[item('a/model', 'A model', 10), item('b/model', 'B model', 5)]}
        formatValue={money}
        maxSlices={1}
      />
    );
    const spoken = result.getByLabelText(/Spend by 1 category plus Other \(1 more\)/).props
      .accessibilityLabel as string;
    expect(spoken).toContain('A model');
    expect(spoken).toContain('Other · 1 more');
  });

  it('speaks an all-folded ring as Other alone, never "0 categories"', async () => {
    const result = await renderScreen(
      <DonutChart
        items={[item('a/model', 'A model', 10), item('b/model', 'B model', 5)]}
        formatValue={money}
        maxSlices={-2}
      />
    );
    const spoken = result.getByLabelText(/Spend by Other \(2 more\)/).props
      .accessibilityLabel as string;
    expect(spoken).not.toContain('0 categories');
    expect(spoken).toContain('Other · 2 more');
  });

  it('speaks a producer-folded tail as Other with its entity count, not a category', async () => {
    // A producer `__other__` row is a fold here too, not a category.
    const items = [
      ...Array.from({ length: 6 }, (_, i) => item(`m${i + 1}/model`, `Model ${i + 1}`, 10)),
      item('__other__', '4 more', 40),
    ];
    const result = await renderScreen(<DonutChart items={items} formatValue={money} />);
    const spoken = result.getByLabelText(/Spend by 6 categories plus Other \(4 more\)/).props
      .accessibilityLabel as string;
    expect(spoken).toContain('Other · 4 more');
  });

  it('sanitises maxSlices and bounds it by the palette, never cycling hues', () => {
    expect(effectiveDonutMaxSlices(6, 8)).toBe(6);
    expect(effectiveDonutMaxSlices(20, 8)).toBe(8);
    expect(effectiveDonutMaxSlices(6, 2)).toBe(2);
    expect(effectiveDonutMaxSlices(Number.NaN, 8)).toBe(8);
    expect(effectiveDonutMaxSlices(Number.POSITIVE_INFINITY, 8)).toBe(8);
    expect(effectiveDonutMaxSlices(-3, 8)).toBe(0);
    expect(effectiveDonutMaxSlices(Number.NEGATIVE_INFINITY, 8)).toBe(0);
    expect(effectiveDonutMaxSlices(2.9, 8)).toBe(2);
    expect(effectiveDonutMaxSlices(20, 0)).toBe(20);
  });

  it('folds past the palette into Other instead of reusing a hue (maxSlices 20, 12 models)', async () => {
    const result = await renderScreen(
      <DonutChart items={twelve()} formatValue={money} legend maxSlices={20} />
    );
    // Eight palette slots + the neutral fold (no cycled hue).
    const paths = svgHosts(result, 'RNSVGPath');
    expect(paths).toHaveLength(9);
    const fills = paths.map((p) => JSON.stringify(p.props.fill));
    expect(new Set(fills).size).toBe(9);
    expect(result.getByText('Other · 4 more')).toBeTruthy();
  });

  it('folds past a short caller palette rather than wrapping it', async () => {
    const result = await renderScreen(
      <DonutChart
        items={twelve().slice(0, 5)}
        formatValue={money}
        legend
        maxSlices={6}
        colors={['#111111', '#222222']}
      />
    );
    expect(svgHosts(result, 'RNSVGPath')).toHaveLength(3);
    expect(result.getByText('Other · 3 more')).toBeTruthy();
  });

  it('treats a negative maxSlices as 0 — everything folds, nothing is dropped', async () => {
    const result = await renderScreen(
      <DonutChart
        items={[item('a/model', 'A model', 10), item('b/model', 'B model', 5)]}
        formatValue={money}
        legend
        maxSlices={-2}
      />
    );
    expect(result.getByText('Other · 2 more')).toBeTruthy();
    expect(result.getAllByText('$15.00').length).toBeGreaterThanOrEqual(2);
  });

  it('announces a "Partial total" when the centre label says the total is partial', async () => {
    const partial = await renderScreen(
      <DonutChart
        items={[item('a/model', 'A model', 10), item('b/model', 'B model', 5)]}
        formatValue={money}
        centerLabel="partial total"
      />
    );
    const partialSpoken = partial.getByLabelText(/Spend by/).props.accessibilityLabel as string;
    expect(partialSpoken).toContain('Partial total $15.00');
    expect(partialSpoken).not.toMatch(/\bTotal \$15\.00/);
    expect(partial.getByText('partial total')).toBeTruthy();

    const complete = await renderScreen(
      <DonutChart
        items={[item('a/model', 'A model', 10), item('b/model', 'B model', 5)]}
        formatValue={money}
        centerLabel="total"
      />
    );
    const completeSpoken = complete.getByLabelText(/Spend by/).props.accessibilityLabel as string;
    expect(completeSpoken).toContain('Total $15.00');
  });

  it('fills the pressed legend row with surfacePressed instead of dimming its text', async () => {
    const result = await renderScreen(
      <DonutChart
        items={[item('a/model', 'A model', 10), item('b/model', 'B model', 5)]}
        formatValue={money}
        legend
        onPressItem={jest.fn()}
      />
    );
    // Flatten recursively whether style is a function or a resolved array.
    const deepFlatten = (
      style: unknown,
      state: Record<string, unknown> = { pressed: true, focused: false }
    ): Record<string, unknown> => {
      if (Array.isArray(style)) {
        return style.reduce<Record<string, unknown>>(
          (acc, part) => ({ ...acc, ...deepFlatten(part, state) }),
          {}
        );
      }
      if (typeof style === 'function') {
        return deepFlatten((style as (s: Record<string, unknown>) => unknown)(state), state);
      }
      return style && typeof style === 'object' ? (style as Record<string, unknown>) : {};
    };
    const rowStyle = (state?: Record<string, unknown>) =>
      deepFlatten(result.getByRole('button', { name: /A model/ }).props.style, state);
    expect(rowStyle().opacity).toBeUndefined();

    // Host style arrives pre-resolved, so walk the fiber chain to the
    // composite Pressable's style callback (native passes only `{pressed}`;
    // web supplies `hovered`). Hover takes the pressed fill; rest has none.
    type Fiber = {
      type?: unknown;
      memoizedProps?: Record<string, unknown>;
      return?: Fiber | null;
    };
    let fiber = (result.getByRole('button', { name: /A model/ }) as { unstable_fiber?: Fiber })
      .unstable_fiber;
    let styleFn: ((s: Record<string, unknown>) => unknown) | undefined;
    while (fiber) {
      if (
        typeof fiber.type === 'function' &&
        (fiber.type as { name?: string }).name === 'Pressable' &&
        typeof fiber.memoizedProps?.style === 'function'
      ) {
        styleFn = fiber.memoizedProps.style as (s: Record<string, unknown>) => unknown;
        break;
      }
      fiber = fiber.return ?? undefined;
    }
    expect(styleFn).toBeDefined();
    const restStyle = deepFlatten(styleFn?.({ pressed: false, hovered: false, focused: false }));
    expect(restStyle.backgroundColor).toBeUndefined();
    const hoveredStyle = deepFlatten(styleFn?.({ pressed: false, hovered: true, focused: false }));
    expect([darkTheme.colors.surfacePressed, lightTheme.colors.surfacePressed]).toContain(
      hoveredStyle.backgroundColor
    );
    expect(hoveredStyle.borderRadius).toBe(Radius.sm);
    expect(hoveredStyle.opacity).toBeUndefined();

    // Drive the real pressed state via responder events (the touch path).
    const touchEvent = {
      persist: () => {},
      stopPropagation: () => {},
      preventDefault: () => {},
      nativeEvent: {
        timestamp: 1,
        locationX: 10,
        locationY: 10,
        pageX: 10,
        pageY: 10,
        target: 1,
        touches: [],
        changedTouches: [],
      },
    };
    await act(async () => {
      await fireEvent(
        result.getByRole('button', { name: /A model/ }),
        'responderGrant',
        touchEvent
      );
    });
    const pressedStyle = rowStyle();
    expect(pressedStyle.opacity).toBeUndefined();
    expect([darkTheme.colors.surfacePressed, lightTheme.colors.surfacePressed]).toContain(
      pressedStyle.backgroundColor
    );
    expect(pressedStyle.borderRadius).toBe(Radius.sm);
  });

  it('aligns legend label/value edges with the ranked bars (28pt in, 20pt trailing)', async () => {
    const onPressItem = jest.fn();
    const result = await renderScreen(
      <DonutChart
        items={[
          item('a/model', 'A model', 10),
          item('b/model', 'B model', 5),
          item('c/model', 'C model', 1),
        ]}
        formatValue={money}
        legend
        onPressItem={onPressItem}
      />
    );
    const hosts = allHosts(result);
    const row = hosts.find((h) => {
      const f = flatStyle(h.props.style);
      return f.gap === 8 && f.minHeight === 44;
    });
    expect(row).toBeTruthy();
    const dotSlots = hosts.filter((h) => {
      const f = flatStyle(h.props.style);
      return f.width === 20 && f.marginStart === undefined && f.alignItems === 'center';
    });
    const chevronSlots = hosts.filter((h) => {
      const f = flatStyle(h.props.style);
      return f.width === 20 && f.marginStart === -8;
    });
    expect(dotSlots.length).toBeGreaterThanOrEqual(3);
    expect(chevronSlots.length).toBeGreaterThanOrEqual(3);
    const rowGap = Number(flatStyle(row?.props.style).gap);
    // Label edge 28pt (20pt slot + 8pt gap); trailing edge 20pt (the -8
    // margin cancels the gap, leaving the 20pt slot).
    expect(Number(flatStyle(dotSlots[0]?.props.style).width) + rowGap).toBe(28);
    const chevron = flatStyle(chevronSlots[0]?.props.style);
    expect(rowGap + Number(chevron.marginStart) + Number(chevron.width)).toBe(20);
  });

  it('wraps long legend labels to two middle-ellipsised lines even at 1x', async () => {
    const spy = mockWindowFontScale(1);
    try {
      const result = await renderScreen(
        <DonutChart
          items={[
            item('anthropic/claude-sonnet-4.5', 'anthropic/claude-sonnet-4.5', 10),
            item('b/model', 'B model', 5),
          ]}
          formatValue={money}
          legend
        />
      );
      const label = allHosts(result).find((h) => h.children[0] === 'anthropic/claude-sonnet-4.5');
      expect(label?.props.numberOfLines).toBe(2);
      expect(label?.props.ellipsizeMode).toBe('middle');
    } finally {
      spy.mockRestore();
    }
  });

  it('refreshes centre geometry when the window font scale changes mid-session (memo cannot bail it out)', async () => {
    const originalWindow = Dimensions.get('window');
    const originalScreen = Dimensions.get('screen');
    const setWindowFontScale = (fontScale: number) => {
      const win = { width: 360, height: 800, scale: 2, fontScale };
      Dimensions.set({ window: win, screen: win } as never);
    };
    try {
      await act(async () => {
        setWindowFontScale(1);
      });
      const result = await renderScreen(
        <DonutChart
          items={[item('a/model', 'A model', 10), item('b/model', 'B model', 5)]}
          formatValue={money}
          legend
        />
      );
      const centreFontSize = () => {
        const host = allHosts(result).find(
          (h) => h.children.length === 1 && h.children[0] === '$15.00' && h.props.style != null
        );
        return flatStyle(host?.props.style).fontSize;
      };
      const legendValue = () => allHosts(result).find((h) => h.children[0] === '$10.00');

      expect(centreFontSize()).toBe(TypeScale.title2.fontSize);
      // Value column is content-sized; exact money wraps instead.
      expect(legendValue()?.props.numberOfLines).toBe(2);
      expect(flatStyle(legendValue()?.props.style).minWidth).toBeUndefined();

      // Same props, no parent re-render: only the font-scale subscription
      // inside the memoised chart can pick this up.
      await act(async () => {
        setWindowFontScale(2);
      });
      expect(centreFontSize()).toBe(TypeScale.title2.fontSize * MAX_CENTRE_FONT_SCALE);
      expect(legendValue()?.props.numberOfLines).toBe(2);
      expect(legendValue()?.props.maxFontSizeMultiplier).toBe(1.3);
      expect(allHosts(result).some((h) => flatStyle(h.props.style).minWidth === 144)).toBe(false);
    } finally {
      await act(async () => {
        Dimensions.set({ window: originalWindow, screen: originalScreen } as never);
      });
    }
  });
});

describe('DonutChart blurred-tab entrance gate', () => {
  it('settles instantly without animating while blurred', async () => {
    const router = jest.requireMock('expo-router') as Record<string, unknown>;
    const routerMock = router as { useIsFocused: () => boolean };
    const originalUseIsFocused = routerMock.useIsFocused;
    routerMock.useIsFocused = () => false;
    const reanimated = jest.requireMock('react-native-reanimated') as Record<string, unknown>;
    const reanimatedMock = reanimated as { withTiming: (...args: unknown[]) => unknown };
    const originalWithTiming = reanimatedMock.withTiming;
    const timingSpy = jest.fn((...args: unknown[]) => originalWithTiming(...args));
    reanimatedMock.withTiming = timingSpy;
    try {
      const result = await renderScreen(
        <DonutChart
          items={[item('a/model', 'A', 10), item('b/model', 'B', 5)]}
          formatValue={money}
        />
      );
      expect(result.getByLabelText(/Spend by/)).toBeTruthy();
      expect(timingSpy).not.toHaveBeenCalled();
    } finally {
      routerMock.useIsFocused = originalUseIsFocused;
      reanimatedMock.withTiming = originalWithTiming;
    }
  });

  it('settles into a single Svg surface with the slices in the base Svg ', async () => {
    // Blurred mount settles during render: one Svg surface, not two.
    const router = jest.requireMock('expo-router') as Record<string, unknown>;
    const routerMock = router as { useIsFocused: () => boolean };
    const originalUseIsFocused = routerMock.useIsFocused;
    routerMock.useIsFocused = () => false;
    try {
      const result = await renderScreen(
        <DonutChart
          items={[item('a/model', 'A', 10), item('b/model', 'B', 5)]}
          formatValue={money}
        />
      );
      expect(svgHosts(result, 'RNSVGSvgView')).toHaveLength(1);
      expect(svgHosts(result, 'RNSVGPath')).toHaveLength(2);
      expect(result.getByText('$15.00')).toBeTruthy();
    } finally {
      routerMock.useIsFocused = originalUseIsFocused;
    }
  });
});
