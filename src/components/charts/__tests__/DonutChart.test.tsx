/**
 * The donut's structure and colour contracts (charts#1, charts#6, charts#9,
 * charts#11, overview-usage#3):
 *
 *   - no RN `View` inside an `<Svg>` (the slices are a sibling overlay only
 *     while the entrance plays; once settled they join the base Svg, so a
 *     mounted donut keeps one Svg surface — charts#12);
 *   - colour follows the entity (alphabetical slot assignment), not rank;
 *   - negatives are excluded from ring, centre total and the spoken total;
 *   - the legend (when asked for) maps colour → label → share → exact money,
 *     with the folded rest last, tertiary and inert.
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

/**
 * The chart reads its font scale from the shared store (`useChartFontScale`
 * in RankedBars), whose snapshot seeds from `Dimensions.get('window')` —
 * the mock sibling suites (States, ManagementGate) drive it with. The store
 * re-reads on its first subscriber, so each fresh mount picks the mock up.
 */
function mockWindowFontScale(fontScale: number) {
  return jest
    .spyOn(Dimensions, 'get')
    .mockImplementation(() => ({ width: 360, height: 800, scale: 2, fontScale }) as never);
}

const money = (v: number) => formatMoney(v);

describe('DonutChart structure', () => {
  it('nests no RN View inside an Svg — slices are a sibling overlay while the entrance plays (charts#1)', async () => {
    const result = await renderScreen(
      <DonutChart
        items={[item('a/model', 'A model', 10), item('b/model', 'B model', 5)]}
        formatValue={money}
      />
    );

    const svgs = svgHosts(result, 'RNSVGSvgView');
    // Exactly two while the entrance plays: the base track Svg plus the
    // temporary slices overlay (which unmounts on settle — see the
    // blurred-settle test below, charts#12).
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
      // react-native-svg children are SVG elements only (RNSVG*); a plain
      // RN View in here is the unsupported nesting that broke the entrance.
      expect(descendantTypes.every((t) => t.startsWith('RNSVG'))).toBe(true);
      expect(descendantTypes).not.toContain('View');
    }
    // Both slices drew.
    expect(svgHosts(result, 'RNSVGPath')).toHaveLength(2);
  });

  it('is memoised like RankedBars/TimeSeriesChart, bailing out of unrelated renders (#5)', async () => {
    // The wrapper pin first (cheap), then the behaviour it exists for: a
    // parent re-render with identical prop identities must not recompute the
    // centre value at all, and a changed `items` identity must. Counting
    // `formatValue` invocations is the observable — the centre total is the
    // one place the body formats a value per render — mirroring how
    // RankedBars.test pins its bail-out by counting `leading()` calls.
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
    // Identical prop identities: the memoised donut bails out, so the body
    // (and its centre formatting) does not run again.
    expect(formatValue).toHaveBeenCalledTimes(callsAfterMount);

    await act(async () => {
      await fireEvent(result.getByLabelText('change items'), 'press');
    });
    expect(formatValue.mock.calls.length).toBeGreaterThan(callsAfterMount);
    expect(result.getByText('$25.00')).toBeTruthy();
  });

  it('draws a full-ring single slice with a butt cap, no round knob (charts#9)', async () => {
    const result = await renderScreen(
      <DonutChart items={[item('only/model', 'Only model', 5)]} formatValue={money} />
    );

    const circles = svgHosts(result, 'RNSVGCircle');
    // react-native-svg extracts linecap to a native enum on the host:
    // butt = 0, round = 1. The ring must carry butt (0), never round (1).
    const ring = circles.find((c) => c.props.strokeLinecap === 0);
    expect(ring).toBeTruthy();
    expect(circles.some((c) => c.props.strokeLinecap === 1)).toBe(false);
  });

  it('draws the track in the chart baseline ink, not the gridline ink', async () => {
    // The sibling time-series chart is the processed-colour oracle: rendered
    // under the same theme, its bottom-most horizontal rule is the baseline
    // ink and the rules above it are the gridline ink (identified by
    // geometry, not draw order — the baseline now draws first, under the
    // area fill), so the comparison holds whatever form react-native-svg
    // stores a processed stroke in. The baseline is the ink pinned at the
    // 3:1 non-text floor (`tokens.test.ts`); the gridline deliberately
    // stays below it.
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

    // The track is the donut's ring: the only circle stroked at the default
    // 22pt thickness (the sibling chart's scrub handle is a filled 5pt dot).
    const track = svgHosts(result, 'RNSVGCircle').find((c) => c.props.strokeWidth === 22);
    expect(track).toBeTruthy();
    expect(track?.props.stroke).toEqual(baselineStroke);
    expect(track?.props.stroke).not.toEqual(gridlineStroke);
  });
});

describe('DonutChart colours and totals', () => {
  it('assigns colour by entity key, stable across re-ranks (charts#6)', async () => {
    const a = item('a/model', 'A model', 10);
    const b = item('b/model', 'B model', 5);

    const first = await renderScreen(<DonutChart items={[b, a]} formatValue={money} />);
    const firstFills = svgHosts(first, 'RNSVGPath').map((p) => p.props.fill);

    const second = await renderScreen(<DonutChart items={[a, b]} formatValue={money} />);
    const secondFills = svgHosts(second, 'RNSVGPath').map((p) => p.props.fill);

    // Distinct slots… (fills arrive as processed colour objects, so
    // equality is by value, not identity.)
    expect(firstFills[0]).not.toEqual(firstFills[1]);
    // …and `a/model` (second path in the first render, first in the second)
    // keeps its hue when the ranking flips.
    expect(secondFills[0]).toEqual(firstFills[1]);
    expect(secondFills[1]).toEqual(firstFills[0]);
  });

  it('excludes negatives from slices, centre total and the spoken total (charts#11)', async () => {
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
    // Centre is the filtered-positive sum ($20), not the all-items sum ($16).
    expect(result.getByText('$20.00')).toBeTruthy();
    // The accessible label states that same total and that negatives are out.
    expect(result.getByLabelText(/Total \$20\.00 \(negative values excluded\)/)).toBeTruthy();
  });

  it('recomputes the share against the filtered total even when the producer reported none', async () => {
    // The producer's `hasShare: false` was computed against a grand total
    // that included negatives; the ring the donut draws (one positive
    // slice against a positive filtered total) is fully shareable, so the
    // donut derives the share itself — 100% here, not suppressed text.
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
    // Producer shares are correct against the grand total *including* the
    // negative bucket: grand = 80, so A/B/C carry 0.75/0.375/0.125. The
    // ring excludes the negative and angles against 100 — the legend and
    // the spoken percentages must use that same denominator, or the two
    // bases mix in one legend and sum well past 100%.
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
    // Grand total including the refund is -10, so the producer marks
    // `hasShare: false` — yet the filtered ring (10 + 10) is positive and
    // its shares are perfectly defined. Suppressing them described nothing.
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
    // Raw, the total is Infinity (1e308 + 1e308) and `value / total` zeroed
    // every share and sweep — a blank ring for real spend. Scaling by the
    // maximum before summing preserves the proportions.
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
    // Display values restore to the originals, finite.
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

    // Eight huge slices capped at six: the folded tail accumulates in
    // scaled units (2 of 8), then its restored/clamped value stays finite.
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
    // Two distinct half-ring arcs — with zeroed sweeps both paths would
    // degenerate to the same start point.
    const paths = svgHosts(result, 'RNSVGPath').filter((p) => String(p.props.d).startsWith('M '));
    expect(paths).toHaveLength(2);
    expect(paths[0]?.props.d).not.toBe(paths[1]?.props.d);
    for (const p of paths) expect(String(p.props.d)).not.toContain('NaN');
    // Shares survive in legend and speech.
    expect(result.getAllByText('50.0%')).toHaveLength(2);
    const label = result.getByLabelText(/Spend by 2 categories/).props.accessibilityLabel as string;
    expect(label).toContain('A model 50.0%');
    expect(label).toContain('B model 50.0%');
    // The centre total is scaled-then-clamped: finite, never Infinity.
    expect(formatValue.mock.calls.length).toBeGreaterThan(0);
    for (const [value] of formatValue.mock.calls) {
      expect(Number.isFinite(value)).toBe(true);
    }
  });
});

describe('DonutChart empty states', () => {
  it('names the negative total for an all-negative breakdown instead of a bare "No spend"', async () => {
    // `prepareSlices` filters to positives, so a refund-only window has no
    // slices — but the credits are real. The empty branch must say so,
    // formatted with the caller's `formatValue` (a sentinel here, so the
    // money-hardcoded `formatExact` cannot pass by coincidence), beside the
    // ranked −$X rows, with a spoken label on the container.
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
    // Nothing negative to format and no ring to total: the caller's
    // formatter is never invoked on this branch.
    expect(formatValue).not.toHaveBeenCalled();
  });
});

describe('DonutChart centre Dynamic Type (a11y-platform#3)', () => {
  /** The host carrying the centre value, with its props. */
  function centreHost(result: RenderResult, text: string) {
    const host = allHosts(result).find(
      (node) => node.children.length === 1 && node.children[0] === text && node.props.style != null
    );
    if (!host) throw new Error(`No centre text host for "${text}"`);
    return host;
  }

  function centreFont(result: RenderResult, text = '$15.00') {
    const host = centreHost(result, text);
    const flat = StyleSheet.flatten(host.props.style as never) as {
      fontSize?: number;
      lineHeight?: number;
    };
    return { props: host.props, fontSize: flat.fontSize, lineHeight: flat.lineHeight };
  }

  const twoSlices = () => [item('a/model', 'A model', 10), item('b/model', 'B model', 5)];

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
      // Genuinely larger than the 1x token size, but bounded by the cap —
      // RN's own scaling is off so the already-scaled size is not doubled.
      expect(centre.fontSize).toBe(TypeScale.title2.fontSize * MAX_CENTRE_FONT_SCALE);
      expect(centre.fontSize).toBeGreaterThan(TypeScale.title2.fontSize);
      expect(centre.lineHeight).toBe(TypeScale.title2.lineHeight * MAX_CENTRE_FONT_SCALE);
      expect(centre.props.allowFontScaling).toBe(false);
      // One line, natively shrink-to-fit to the 0.45 floor: at DT 1.3+ an
      // ordinary 7-glyph total exceeds the hole and previously *wrapped*
      // mid-figure across the ring. jsdom-scale rendering cannot measure
      // the shrink itself, so the props are the pin — the native text
      // measurement they enable is the production mechanism.
      expect(centre.props.numberOfLines).toBe(1);
      expect(centre.props.adjustsFontSizeToFit).toBe(true);
      expect(centre.props.minimumFontScale).toBe(CENTRE_MIN_FONT_SCALE);
      expect(CENTRE_MIN_FONT_SCALE).toBe(0.45);
      // …and the full exact total is in the spoken label regardless.
      expect(result.getByLabelText(/Total \$15\.00/)).toBeTruthy();
    } finally {
      spy.mockRestore();
    }
  });

  it('derives the centre overlay padding from the ring geometry, not a fixed inset', async () => {
    // `size / 2 - innerRadius` == ring thickness + the 2pt outer inset:
    // 24pt at the 168pt phone size, growing with a 248pt tablet ring, and
    // following a caller-supplied thickness verbatim.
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
  function centreHost(result: RenderResult, text: string) {
    const host = allHosts(result).find(
      (node) => node.children.length === 1 && node.children[0] === text && node.props.style != null
    );
    if (!host) throw new Error(`No centre text host for "${text}"`);
    return host;
  }

  function centreFontSize(result: RenderResult, text = '$15.00') {
    const host = centreHost(result, text);
    const flat = StyleSheet.flatten(host.props.style as never) as { fontSize?: number };
    return flat.fontSize;
  }

  const twoSlices = () => [item('a/model', 'A model', 10), item('b/model', 'B model', 5)];

  it('derives thickness as clamp(size * 0.13, 18, 34) and centre scale as clamp(size/168, 1, 1.3)', () => {
    // 168pt is the phone size the fixed 22pt ring was tuned for.
    expect(effectiveDonutThickness(168)).toBe(22);
    // 248pt (tablet/web) keeps ~13% weight instead of thinning to 22pt.
    expect(effectiveDonutThickness(248)).toBe(32);
    expect(effectiveDonutThickness(100)).toBe(18);
    expect(effectiveDonutThickness(400)).toBe(34);
    expect(effectiveDonutThickness(Number.NaN)).toBe(22);
    // A caller-supplied thickness always wins verbatim.
    expect(effectiveDonutThickness(248, 10)).toBe(10);
    expect(effectiveDonutThickness(248, Number.NaN)).toBe(32);

    expect(donutCentreSizeScale(168)).toBe(1);
    expect(donutCentreSizeScale(248)).toBe(MAX_CENTRE_FONT_SCALE);
    // Smaller donuts never shrink the centre below its token size.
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
      expect(centreFontSize(result)).toBe(TypeScale.title2.fontSize * MAX_CENTRE_FONT_SCALE);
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
      expect(centreFontSize(result)).toBe(TypeScale.title2.fontSize);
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

    // Legend rows are the model buttons; the folded Other is not one.
    expect(result.getAllByRole('button')).toHaveLength(6);
    // The fold names its category and its count (7 items, cap 6 → 1 folded).
    expect(result.getByText('Other · 1 more')).toBeTruthy();
    expect(result.queryByRole('button', { name: /Other/ })).toBeNull();
    // Exact money is on the rows (formatExact), share beside it. The shares
    // are recomputed against the filtered total (130), not the hand-set
    // producer shares on the fixtures: 60/130 = 46.2%.
    expect(result.getByText('$60.00')).toBeTruthy();
    expect(result.getByText('46.2%')).toBeTruthy();

    // A model legend row routes by key, like the ranked bars below it.
    await act(async () => {
      await fireEvent(result.getByRole('button', { name: /Model One/ }), 'press');
    });
    expect(onPressItem).toHaveBeenCalledWith('m1/model');
  });

  it("treats a producer's '__other__' folded row as tertiary and inert, labelled Other", async () => {
    // The natural donut input is the same `buildRanked(..., {collapseRest:
    // true})` list handed to RankedBars — whose folded tail is keyed
    // `__other__`. The donut must recognise that sentinel (as RankedBars
    // does): neutral tertiary, no palette slot, never a pressable routing
    // the meaningless key.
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

    // Label normalised from the producer's bare "3 more" to the shared fold
    // name — category plus count, the same naming the bars' producer uses —
    // so the bare count never stands alone as the category.
    expect(result.getByText('Other · 3 more')).toBeTruthy();
    expect(result.queryByText('3 more')).toBeNull();
    // Inert: only the two real models are buttons; Other routes nowhere.
    expect(result.getAllByRole('button')).toHaveLength(2);
    expect(result.queryByRole('button', { name: /Other/ })).toBeNull();
    await act(async () => {
      await fireEvent(result.getByRole('button', { name: /A model|a\/model/ }), 'press');
    });
    expect(onPressItem).toHaveBeenCalledWith('a/model');
    expect(onPressItem).not.toHaveBeenCalledWith('__other__');
    // Tertiary: the Other row's label resolves through the tertiary tone,
    // where a real model's label is secondary — a different resolved ink.
    const textColor = (text: string): unknown => {
      const style = result.getByText(text).props.style as unknown[];
      const first = (Array.isArray(style) ? style[0] : style) as { color?: unknown } | undefined;
      return first?.color;
    };
    expect(textColor('Other · 3 more')).not.toBe(textColor('a/model'));
    // Three slice arcs (arc `d` starts "M <x>"); the two pressable rows also
    // carry RowChevron strokes, whose `d` is a different shape entirely.
    const slicePaths = svgHosts(result, 'RNSVGPath').filter((p) =>
      String(p.props.d).startsWith('M ')
    );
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
    // Only the two finite slices draw; no arc path carries a NaN coordinate.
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
    const flat = (s: unknown) =>
      s == null ? {} : (StyleSheet.flatten(s as never) as Record<string, unknown>);
    // One 20pt chevron slot per row — real rows carry the glyph, the folded
    // Other row carries an empty slot, so the value column never shifts.
    const slots = allHosts(result).filter((h) => flat(h.props.style).width === 20);
    expect(slots.length).toBeGreaterThanOrEqual(7);
    // The legend is capped centrally at 480pt and centred — full width below
    // the cap, never shrink-wrapped to its longest row — and interactive
    // rows, folded included, keep a uniform 44pt height so the tail does
    // not compress the rhythm.
    const legend = allHosts(result).find((h) => flat(h.props.style).maxWidth === 480);
    expect(legend).toBeTruthy();
    expect(flat(legend?.props.style).alignSelf).toBe('center');
    expect(flat(legend?.props.style).width).toBe('100%');
    const rows44 = allHosts(result).filter((h) => flat(h.props.style).minHeight === 44);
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
      // Exact money is content-sized and wraps to two lines instead of
      // tail-ellipsising: no scaled fixed-minWidth column, so the label
      // pays for the width and the number never truncates. Label, share
      // and value all carry the same 1.3x glyph cap as RankedBars.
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

    // Only the two model-id rows are buttons; `unknown` (no '/') is visible
    // but inert, mirroring Usage's `openModelByKey` guard.
    expect(result.getAllByRole('button')).toHaveLength(2);
    expect(result.queryByRole('button', { name: /Unknown/ })).toBeNull();
    expect(result.getByText('Unknown')).toBeTruthy();
    // RowChevron's static stroke appears only on pressable rows: two
    // chevrons, not one per legend row.
    const chevrons = svgHosts(result, 'RNSVGPath').filter(
      (p) => String(p.props.d) === 'M9 4.5L16.5 12L9 19.5'
    );
    expect(chevrons).toHaveLength(2);

    // The 600ms latch + selection haptic: an accepted press routes and
    // ticks once; an immediate repeat is swallowed whole (no route, no
    // tick); a press after the window routes and ticks again.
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
    // `unknown` is the producers' missing-data sentinel (rows.ts labels it
    // "Model not reported"). Colour/legend tone treat it neutrally like
    // RankedBars, but it is NOT folded: it keeps its own slice and label,
    // counts in the spoken category headline, consumes no palette slot
    // (`z/model`, alphabetically after it, keeps slot 1), and stays inert.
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

    // Four arcs: the two models, `unknown` on its own, and the folded rest
    // (c/model past the cap of 3). Slice paths start "M <x>"; legend
    // row chevrons are a different shape.
    const slicePaths = svgHosts(result, 'RNSVGPath').filter((p) =>
      String(p.props.d).startsWith('M ')
    );
    expect(slicePaths).toHaveLength(4);
    // `unknown` carries the neutral other colour — the same fill as the
    // folded slice — not a categorical slot.
    expect(slicePaths[1]?.props.fill).toEqual(slicePaths[3]?.props.fill);
    expect(slicePaths[1]?.props.fill).not.toEqual(slicePaths[0]?.props.fill);
    expect(slicePaths[1]?.props.fill).not.toEqual(slicePaths[2]?.props.fill);

    // No palette slot consumed: against a reference render without the
    // sentinel, z/model (sorted after `unknown`) keeps the very hue it
    // holds there.
    const reference = await renderScreen(
      <DonutChart
        items={[item('a/model', 'A model', 40), item('z/model', 'Z model', 20)]}
        formatValue={money}
      />
    );
    const referencePaths = svgHosts(reference, 'RNSVGPath').filter((p) =>
      String(p.props.d).startsWith('M ')
    );
    expect(slicePaths[2]?.props.fill).toEqual(referencePaths[1]?.props.fill);
    expect(slicePaths[0]?.props.fill).toEqual(referencePaths[0]?.props.fill);

    // Label unchanged, tertiary legend tone like the folded row's.
    expect(result.getByText('Model not reported')).toBeTruthy();
    const textColor = (text: string): unknown => {
      const style = result.getByText(text).props.style as unknown[];
      const first = (Array.isArray(style) ? style[0] : style) as { color?: unknown } | undefined;
      return first?.color;
    };
    expect(textColor('Model not reported')).not.toBe(textColor('A model'));

    // Still its own slice in the spoken headline (3 categories = a, unknown,
    // z) with the fold named separately — neutral rendering never folds it.
    const spoken = result.getByLabelText(/Spend by 3 categories plus Other \(1 more\)/).props
      .accessibilityLabel as string;
    expect(spoken).toContain('Model not reported');

    // Inert: only the two model-id rows are buttons.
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
    // No `onPressItem`: a model-id key alone must not mint a button. The
    // rows used to render role=button "Opens details" Pressables whose
    // press fired a haptic into `onPressItem?.()` — a dead control — while
    // the inert branch without a handler left the row's texts as separate
    // screen-reader stops.
    const result = await renderScreen(
      <DonutChart
        items={[item('a/model', 'A model', 10), item('b/model', 'B model', 5)]}
        formatValue={money}
        legend
      />
    );

    expect(result.queryByRole('button', { name: /A model/ })).toBeNull();
    expect(result.queryByRole('button', { name: /B model/ })).toBeNull();
    // One grouped, accessible stop per row carrying the composed label a
    // pressable row would — and explicitly not a button.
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
      // flex-start, not centre: a two-line label must not drag the dot,
      // share or chevron to mid-row (they jumped ~11pt against the ranked
      // bars′ first-line anchoring below).
      expect(flatStyle(row?.props.style).alignItems).toBe('flex-start');
      expect(dotSlots.length).toBeGreaterThanOrEqual(2);
      expect(chevronSlots.length).toBeGreaterThanOrEqual(2);
      for (const slot of [...dotSlots, ...chevronSlots]) {
        const f = flatStyle(slot.props.style);
        // One first caption line at 1x, glyph centred within it.
        expect(f.height).toBe(TypeScale.caption.lineHeight);
        expect(f.justifyContent).toBe('center');
      }
    } finally {
      spy1.mockRestore();
    }
  });

  it("scales the first-line slot with Dynamic Type to the 1.3x cap, not RankedBars' hard-coded 18pt", async () => {
    // Separate test (its own mount) so the shared font-scale store re-reads
    // Dimensions — a second mount inside the test above would keep the
    // first mount's subscribed snapshot.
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
    // Usage passes the chart's own strict `isPressableModelItem` (stable
    // `useCallback`): a slash-bearing id the router would choke on (`%`)
    // must not render as a chevroned button its own handler refuses,
    // while a safe model id still routes.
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

    // Only the two safe model rows are buttons; the unsafe id stays a
    // visible, announced, inert row with no chevron.
    expect(result.getAllByRole('button')).toHaveLength(2);
    expect(result.queryByRole('button', { name: /Bad model/ })).toBeNull();
    expect(result.getByText('Bad model')).toBeTruthy();
    const chevrons = svgHosts(result, 'RNSVGPath').filter(
      (p) => String(p.props.d) === 'M9 4.5L16.5 12L9 19.5'
    );
    expect(chevrons).toHaveLength(2);

    await act(async () => {
      await fireEvent(result.getByRole('button', { name: /A model/ }), 'press');
    });
    expect(onPressItem).toHaveBeenCalledWith('a/model');
    expect(onPressItem).not.toHaveBeenCalledWith('bad%key/model');
  });

  it('lets a caller predicate admit a slash-less key the default heuristic would refuse', async () => {
    // The predicate replaces the slash check when provided (the fallback
    // applies only in its absence): a provider-dimension row keyed
    // `openai` — safe, non-neutral, slash-less — becomes a real button.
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
    // `isSafeIdentifier('__rest__')` and `('unknown')` are both true; the
    // neutral rows must stay inert regardless of the caller predicate.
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
    // Six named models (cap) are buttons; `unknown` and the folded Other
    // (a/model..f/model is 7 rows -> 6 + Other... plus unknown = 8 slices
    // capped to 6 + fold) never are.
    expect(result.queryByRole('button', { name: /Unknown/ })).toBeNull();
    expect(result.queryByRole('button', { name: /Other/ })).toBeNull();
    for (const button of result.getAllByRole('button')) {
      const label = String(button.props.accessibilityLabel ?? '');
      expect(label).not.toContain('Unknown');
      expect(label).not.toContain('Other');
    }
  });

  it('pins the strict default rule: sentinels, slash-less, and unsafe ids never route', () => {
    // The production predicate Usage/Activity share: safer than Overview's
    // (`isSafeIdentifier` alone admits `unknown` and slash-less ids).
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
    // The round-8 residue: the strict predicate existed only as a test
    // injection while the sole production caller passed none and the
    // default was slash-only, so a lone-surrogate id rendered as a
    // chevroned button whose tap threw `URIError` in the router. The
    // default is now the strict rule itself, so even a caller that
    // forgets `isItemPressable` cannot mint that button.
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

    // Only the two safe model rows are buttons; every unsafe row stays a
    // visible, announced, inert row.
    expect(result.getAllByRole('button')).toHaveLength(2);
    for (const label of ['Bad percent', 'Surrogate model', 'Traversal model', 'Spaced model']) {
      expect(result.queryByRole('button', { name: new RegExp(label) })).toBeNull();
      expect(result.getByText(label)).toBeTruthy();
    }
    const chevrons = svgHosts(result, 'RNSVGPath').filter(
      (p) => String(p.props.d) === 'M9 4.5L16.5 12L9 19.5'
    );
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
    // 12 models, cap 6: the tail is models 7–12 (60+50+40+30+20+10 = $210).
    // The ranked bars below fold at a different threshold (beyond 8) under
    // the same "Other · N more" name, so the count — not a different word —
    // is what signals the different aggregation.
    const result = await renderScreen(<DonutChart items={twelve()} formatValue={money} legend />);
    expect(result.getByText('Other · 6 more')).toBeTruthy();
    // The folded Other is an aggregate, not a seventh category: the headline
    // counts only the six named models and names the fold (and its six
    // entities) separately — "7 categories" was neither count.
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
    // A caller feeding `buildRanked(..., {collapseRest: true})` items: the
    // producer's `__other__` row ("4 more") is a fold here too, so the
    // headline must not count it as a seventh category either.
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
    // No palette assigns no colours, so it imposes no bound.
    expect(effectiveDonutMaxSlices(20, 0)).toBe(20);
  });

  it('folds past the palette into Other instead of reusing a hue (maxSlices 20, 12 models)', async () => {
    const result = await renderScreen(
      <DonutChart items={twelve()} formatValue={money} legend maxSlices={20} />
    );
    // Eight palette slots + the neutral fold; a cycled ninth slice would
    // repeat slot 1's hue for the ninth model.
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
    // Centre and the folded row's exact money both carry the $15 total.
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
    // The visible centre is unchanged — only the spoken noun follows it.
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
    // Style may arrive as a function or a pre-resolved array depending on
    // the host; flatten recursively either way (FreshnessNote's pattern).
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

    // The host element's style arrives pre-resolved by Pressable, so drive
    // the row's own style callback directly: walk the fiber chain above the
    // button host to the composite Pressable carrying it (the `Display.test`
    // precedent — RNTL's tree is host-only, and native Pressable passes only
    // `{pressed}`, so `hovered` is supplied by react-native-web at runtime
    // and the callback itself is the contract under test). Web hover takes
    // the same surfacePressed fill (`pressed || hovered`); rest has no wash.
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

    // Drive the real pressed state through Pressability's responder events,
    // the same path a touch takes.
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
    // No opacity wash: label/value/detail stay at full contrast while pressed.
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
    // Label edge: 20pt dot slot + 8pt row gap — the bars' 20pt leading slot
    // + 8pt margin. Trailing edge: 8pt gap cancelled by the slot's -8 start
    // margin, leaving the slot's 20pt — the bars' 4pt margin + 16pt icon.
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
      // The legend value column is content-sized at every scale — no
      // scale-multiplied minWidth to refresh; exact money wraps instead.
      expect(legendValue()?.props.numberOfLines).toBe(2);
      expect(flatStyle(legendValue()?.props.style).minWidth).toBeUndefined();

      // Same props, no parent re-render: only the shared font-scale
      // subscription inside the memoised chart can pick this up.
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

  it('settles into a single Svg surface with the slices in the base Svg (charts#12)', async () => {
    // A blurred mount settles during render (no entrance ever plays), so the
    // temporary AnimatedView overlay is never mounted and the base track Svg
    // draws track + slices itself — one full-size Svg surface, not two.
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
      // Both slices still drew — now as children of that one base Svg.
      expect(svgHosts(result, 'RNSVGPath')).toHaveLength(2);
      expect(result.getByText('$15.00')).toBeTruthy();
    } finally {
      routerMock.useIsFocused = originalUseIsFocused;
    }
  });
});
