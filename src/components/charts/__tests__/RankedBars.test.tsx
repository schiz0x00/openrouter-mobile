/**
 * RankedBars' zero-total, pressability and single-colour contracts
 * (charts#6/#7, visual#2/#8/#13/#14/#27/#35):
 *
 *   - a zero max renders NO track/full-width pill (compact rows);
 *   - share text is suppressed when `hasShare` is false (never `0%`), while a
 *     compound detail keeps its still-meaningful tokens segment;
 *   - `__other__` (and any predicate-excluded row) is never a button;
 *   - the `colors` prop is accepted and ignored — one accent fill;
 *   - the value column is the fixed 84pt right-aligned column on every row.
 */

import type { RenderResult } from '@testing-library/react-native';
import { act, fireEvent } from '@testing-library/react-native';
import React from 'react';
import { PixelRatio, Text as RNText } from 'react-native';

import type { RankedItem } from '../../../lib/analytics/series';
import { formatMoney, formatPercent, formatTokens } from '../../../lib/format/numbers';
import { renderScreen } from '../../../testing/screen';
import { RankedBars } from '../RankedBars';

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
    hasShare: value > 0,
    requestCount: 0,
    tokens: 0,
    ...extra,
  };
}

/** Flatten a (possibly nested-array) style prop into one object per node. */
function flattenStyle(style: unknown): Record<string, unknown> {
  if (Array.isArray(style)) {
    return style.reduce<Record<string, unknown>>(
      (acc, part) => ({ ...acc, ...flattenStyle(part) }),
      {}
    );
  }
  if (style && typeof style === 'object') return style as Record<string, unknown>;
  return {};
}

/** Every host node in the tree (for style-prop assertions). */
function allHosts(result: RenderResult): { props: Record<string, unknown> }[] {
  const found: { props: Record<string, unknown> }[] = [];
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    const host = node as { props: Record<string, unknown>; children: unknown[] };
    found.push(host);
    for (const child of host.children ?? []) walk(child);
  };
  if (result.root) walk(result.root);
  return found;
}

/** Styles of every node whose flattened style has an 8pt height (the bar). */
function barStyles(result: RenderResult): Record<string, unknown>[] {
  return allHosts(result)
    .map((node) => flattenStyle(node.props.style))
    .filter((style) => style.height === 8);
}

describe('RankedBars at zero', () => {
  const zeroItems = [
    item('a/model', 'a/model', 0, { hasShare: false, tokens: 5000 }),
    item('b/model', 'b/model', 0, { hasShare: false, tokens: 12 }),
  ];

  it('renders no track when max is 0 — compact rows, no full-width pill', async () => {
    const result = await renderScreen(
      <RankedBars
        items={zeroItems}
        formatValue={(v) => formatMoney(v)}
        formatDetail={(entry) =>
          `${formatPercent(entry.share, { decimals: 0 })} · ${formatTokens(entry.tokens)} tok`
        }
      />
    );

    expect(barStyles(result)).toHaveLength(0);
    // …but the labels and values still render as compact rows.
    expect(result.getByText('a/model')).toBeTruthy();
    expect(result.getAllByText('$0.00')).toHaveLength(2);
  });

  it('suppresses the 0% share but keeps the tokens segment of the detail', async () => {
    const result = await renderScreen(
      <RankedBars
        items={zeroItems}
        formatValue={(v) => formatMoney(v)}
        formatDetail={(entry) =>
          `${formatPercent(entry.share, { decimals: 0 })} · ${formatTokens(entry.tokens)} tok`
        }
      />
    );

    expect(result.queryByText(/0%/)).toBeNull();
    expect(result.getAllByText(/tok/)).toHaveLength(2);
  });
});

describe('RankedBars pressability', () => {
  it('renders `__other__` without a button role or press behaviour (charts#7)', async () => {
    const onPressItem = jest.fn();
    const result = await renderScreen(
      <RankedBars
        items={[
          item('a/model', 'a/model', 10, { share: 0.8 }),
          item('b/model', 'b/model', 2, { share: 0.2 }),
          item('__other__', '3 more', 1, { share: 0.1 }),
        ]}
        formatValue={(v) => formatMoney(v)}
        onPressItem={onPressItem}
      />
    );

    // Two real model buttons; the folded tail is plain content.
    expect(result.getAllByRole('button')).toHaveLength(2);
    expect(result.queryByRole('button', { name: /3 more/ })).toBeNull();
    expect(result.getByText('3 more')).toBeTruthy();

    await act(async () => {
      await fireEvent(result.getByRole('button', { name: /a\/model/ }), 'press');
    });
    expect(onPressItem).toHaveBeenCalledWith(expect.objectContaining({ key: 'a/model' }));
  });

  it('honours a caller `isItemPressable` predicate', async () => {
    const onPressItem = jest.fn();
    const result = await renderScreen(
      <RankedBars
        items={[item('openai/gpt', 'openai/gpt', 10), item('OpenAI', 'OpenAI provider', 5)]}
        formatValue={(v) => formatMoney(v)}
        onPressItem={onPressItem}
        isItemPressable={(entry) => entry.key.includes('/')}
      />
    );

    expect(result.getAllByRole('button')).toHaveLength(1);
    expect(result.getByRole('button', { name: /openai\/gpt/ })).toBeTruthy();
    expect(result.queryByRole('button', { name: /OpenAI provider/ })).toBeNull();
  });

  it('renders the `leading` slot inside the pressable row', async () => {
    const onPressItem = jest.fn();
    const result = await renderScreen(
      <RankedBars
        items={[item('a/model', 'a/model', 10)]}
        formatValue={(v) => formatMoney(v)}
        onPressItem={onPressItem}
        leading={(entry) => <RNText>{`logo:${entry.key}`}</RNText>}
      />
    );

    const slot = result.getByText('logo:a/model');
    expect(slot).toBeTruthy();
    await act(async () => {
      await fireEvent(slot, 'press');
    });
    expect(onPressItem).toHaveBeenCalledWith(expect.objectContaining({ key: 'a/model' }));
  });
});

describe('RankedBars colour and columns', () => {
  it('ignores the `colors` compat prop — a single fill for every bar (charts#6)', async () => {
    const result = await renderScreen(
      <RankedBars
        items={[
          item('a/model', 'a/model', 10),
          item('b/model', 'b/model', 5),
          item('c/model', 'c/model', 2),
        ]}
        formatValue={(v) => formatMoney(v)}
        colors={['#FF0000', '#00FF00', '#0000FF']}
      />
    );

    // Fills are full-width boxes scaled by transform (never width %), so
    // select them by their track-colour background instead.
    const fills = barStyles(result).filter(
      (s) => s.backgroundColor !== undefined && s.transform !== undefined
    );
    expect(fills.every((s) => s.width === '100%')).toBe(true);
    expect(fills.length).toBeGreaterThan(0);
    const colors = new Set(fills.map((s) => s.backgroundColor));
    expect(colors.has('#FF0000')).toBe(false);
    expect(colors.has('#00FF00')).toBe(false);
    expect(colors.has('#0000FF')).toBe(false);
    expect(colors.size).toBe(1);
  });

  it('scales the value column with Dynamic Type so values never ellipsize', async () => {
    const result = await renderScreen(
      <RankedBars
        items={[item('a/very-long-model-name-model', 'a/very-long-model-name-model', 10)]}
        formatValue={(v) => formatMoney(v)}
        formatDetail={() => '50% · 1.2M tok'}
      />
    );

    const scale = Math.min(2, Math.max(1, PixelRatio.getFontScale()));
    const widths = allHosts(result).map((node) => flattenStyle(node.props.style).width);
    expect(widths).toContain(84 * scale);
    // Detail may wrap to two lines at large Dynamic Type sizes.
    const detail = result.getByText('50% · 1.2M tok');
    expect(detail.props.numberOfLines).toBe(2);
  });

  it('settles instantly without animating while its tab is blurred', async () => {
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
        <RankedBars items={[item('a/model', 'a/model', 10)]} formatValue={(v) => formatMoney(v)} />
      );
      expect(result.getByText('a/model')).toBeTruthy();
      expect(timingSpy).not.toHaveBeenCalled();
    } finally {
      routerMock.useIsFocused = originalUseIsFocused;
      reanimatedMock.withTiming = originalWithTiming;
    }
  });
});

describe('RankedBars generated summary', () => {
  it('announces every rendered row, not just the first three (item 38)', async () => {
    const result = await renderScreen(
      <RankedBars
        items={[
          item('a/model', 'a/model', 50),
          item('b/model', 'b/model', 40),
          item('c/model', 'c/model', 30),
          item('d/model', 'd/model', 20),
          item('e/model', 'e/model', 10),
        ]}
        formatValue={(v) => formatMoney(v)}
      />
    );

    const summary = result.getByRole('image').props.accessibilityLabel as string;
    expect(summary).toContain('5 entries');
    for (const label of ['a/model', 'b/model', 'c/model', 'd/model', 'e/model']) {
      expect(summary).toContain(label);
    }
    expect(summary).toContain(formatMoney(10));
  });
});
