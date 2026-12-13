/**
 * The donut's structure and colour contracts (charts#1, charts#6, charts#9,
 * charts#11, overview-usage#3):
 *
 *   - no RN `View` inside an `<Svg>` (the slices are a sibling overlay);
 *   - colour follows the entity (alphabetical slot assignment), not rank;
 *   - negatives are excluded from ring, centre total and the spoken total;
 *   - the legend (when asked for) maps colour → label → share → exact money,
 *     with the folded rest last, tertiary and inert.
 */

import type { RenderResult } from '@testing-library/react-native';
import { act, fireEvent } from '@testing-library/react-native';
import React from 'react';
import { PixelRatio, StyleSheet } from 'react-native';

import { buildRanked, type RankedItem } from '../../../lib/analytics/series';
import { formatMoney } from '../../../lib/format/numbers';
import { TypeScale } from '../../../theme/tokens';
import { renderScreen } from '../../../testing/screen';
import { DonutChart, MAX_CENTRE_FONT_SCALE, cappedCentreFontScale } from '../DonutChart';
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

const money = (v: number) => formatMoney(v);

describe('DonutChart structure', () => {
  it('nests no RN View inside an Svg — slices are a sibling overlay (charts#1)', async () => {
    const result = await renderScreen(
      <DonutChart
        items={[item('a/model', 'A model', 10), item('b/model', 'B model', 5)]}
        formatValue={money}
      />
    );

    const svgs = svgHosts(result, 'RNSVGSvgView');
    expect(svgs.length).toBeGreaterThanOrEqual(2); // track + slices overlay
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
    // under the same theme, its last rule is the baseline ink and every
    // earlier rule is the gridline ink, so the comparison holds whatever
    // form react-native-svg stores a processed stroke in. The baseline is
    // the ink pinned at the 3:1 non-text floor (`tokens.test.ts`); the
    // gridline deliberately stays below it.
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
    const gridlineStroke = lines[0]?.props.stroke;
    const baselineStroke = lines[lines.length - 1]?.props.stroke;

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

  it('grows the centre source size at 2.0x, capped — no shrink-to-1x defeat', async () => {
    const spy = jest.spyOn(PixelRatio, 'getFontScale').mockReturnValue(2);
    try {
      const result = await renderScreen(<DonutChart items={twoSlices()} formatValue={money} />);
      const centre = centreFont(result);
      // Genuinely larger than the 1x token size, but bounded by the cap —
      // RN's own scaling is off so the already-scaled size is not doubled.
      expect(centre.fontSize).toBe(TypeScale.title2.fontSize * MAX_CENTRE_FONT_SCALE);
      expect(centre.fontSize).toBeGreaterThan(TypeScale.title2.fontSize);
      expect(centre.lineHeight).toBe(TypeScale.title2.lineHeight * MAX_CENTRE_FONT_SCALE);
      expect(centre.props.allowFontScaling).toBe(false);
      // Shrink-to-fit stays, now only as the guard for over-long totals…
      expect(centre.props.adjustsFontSizeToFit).toBe(true);
      expect(centre.props.numberOfLines).toBe(1);
      // …and the full exact total is in the spoken label regardless.
      expect(result.getByLabelText(/Total \$15\.00/)).toBeTruthy();
    } finally {
      spy.mockRestore();
    }
  });

  it('renders the centre at the plain token size at 1.0x', async () => {
    const spy = jest.spyOn(PixelRatio, 'getFontScale').mockReturnValue(1);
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
    expect(result.getByText('Other')).toBeTruthy();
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

    // Label normalised from the producer's "3 more" to the category name.
    expect(result.getByText('Other')).toBeTruthy();
    expect(result.queryByText(/3 more/)).toBeNull();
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
    expect(textColor('Other')).not.toBe(textColor('a/model'));
    expect(svgHosts(result, 'RNSVGPath')).toHaveLength(3);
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
});
