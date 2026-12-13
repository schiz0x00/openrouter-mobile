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
import React, { useState, type ReactNode } from 'react';
import { PixelRatio, Pressable, Text as RNText } from 'react-native';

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

/**
 * Swaps the `items` handed to `RankedBars` for a caller-supplied array, so a
 * test can model a poll (fresh array/objects) without remounting the tree —
 * `rerender` on a `renderScreen` result would replace the provider stack.
 */
function PollHarness({
  initial,
  polled,
  changed,
  formatValue,
  formatDetail,
  leading,
}: {
  initial: readonly RankedItem[];
  polled: readonly RankedItem[];
  changed: readonly RankedItem[];
  formatValue: (value: number) => string;
  formatDetail: (item: RankedItem) => string | undefined;
  leading: (item: RankedItem) => ReactNode;
}) {
  const [items, setItems] = useState<readonly RankedItem[]>(initial);
  return (
    <>
      <RankedBars
        items={items}
        formatValue={formatValue}
        formatDetail={formatDetail}
        leading={leading}
      />
      <Pressable accessibilityLabel="poll unchanged" onPress={() => setItems(polled)}>
        <RNText>poll unchanged</RNText>
      </Pressable>
      <Pressable accessibilityLabel="poll changed" onPress={() => setItems(changed)}>
        <RNText>poll changed</RNText>
      </Pressable>
    </>
  );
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

describe('RankedBars row rhythm, hints and press lock', () => {
  it('gives every row the same vertical padding, pressable or not', async () => {
    const result = await renderScreen(
      <RankedBars
        items={[
          item('a/model', 'a/model', 10),
          item('__other__', '3 more', 1),
          item('b/model', 'b/model', 5),
        ]}
        formatValue={(v) => formatMoney(v)}
        onPressItem={jest.fn()}
      />
    );

    const padded = allHosts(result).filter(
      (node) => flattenStyle(node.props.style).paddingVertical === 6
    );
    expect(padded).toHaveLength(3);
  });

  it('keeps zero-value pressable rows at the 44pt touch floor (no track)', async () => {
    const result = await renderScreen(
      <RankedBars
        items={[
          item('a/model', 'a/model', 0, { hasShare: false }),
          item('b/model', 'b/model', 0, { hasShare: false }),
        ]}
        formatValue={(v) => formatMoney(v)}
        onPressItem={jest.fn()}
      />
    );

    expect(barStyles(result)).toHaveLength(0);
    const buttons = result.getAllByRole('button');
    expect(buttons).toHaveLength(2);
    for (const button of buttons) {
      const styleProp = button.props.style;
      const resolved =
        typeof styleProp === 'function'
          ? (styleProp as (state: { pressed: boolean }) => unknown)({ pressed: false })
          : styleProp;
      expect(flattenStyle(resolved).minHeight).toBe(44);
    }
  });

  it('groups an inert row in an interactive list into one labelled stop, with no hint', async () => {
    const result = await renderScreen(
      <RankedBars
        items={[item('a/model', 'a/model', 10), item('__other__', '3 more', 1)]}
        formatValue={(v) => formatMoney(v)}
        formatDetail={() => '10%'}
        onPressItem={jest.fn()}
      />
    );

    const inert = result.getByLabelText('3 more, $1.00, 10%');
    expect(inert.props.accessible).toBe(true);
    expect(inert.props.accessibilityRole).toBeUndefined();
    expect(inert.props.accessibilityHint).toBeUndefined();
    // Pressable rows announce where activation goes; the inert row does not.
    expect(result.getByRole('button', { name: /a\/model/ }).props.accessibilityHint).toBe(
      'Opens details'
    );
  });

  it('threads a caller accessibilityHint onto pressable rows only', async () => {
    const result = await renderScreen(
      <RankedBars
        items={[item('a/model', 'a/model', 10)]}
        formatValue={(v) => formatMoney(v)}
        onPressItem={jest.fn()}
        accessibilityHint="Opens the model detail page"
      />
    );

    expect(result.getByRole('button').props.accessibilityHint).toBe('Opens the model detail page');
  });

  it('reserves leading and chevron space so optional chrome cannot shift columns', async () => {
    const result = await renderScreen(
      <RankedBars
        items={[item('a/model', 'a/model', 10), item('__other__', '3 more', 1)]}
        formatValue={(v) => formatMoney(v)}
        onPressItem={jest.fn()}
        leading={(entry) =>
          entry.key === '__other__' ? null : <RNText>{`logo:${entry.key}`}</RNText>
        }
      />
    );

    const leadingSpacers = allHosts(result).filter((node) => {
      const style = flattenStyle(node.props.style);
      return style.width === 20 && style.marginEnd === 8;
    });
    expect(leadingSpacers).toHaveLength(1);
    const chevronSlots = allHosts(result).filter((node) => {
      const style = flattenStyle(node.props.style);
      return style.marginStart === 4 && style.height === 18;
    });
    expect(chevronSlots).toHaveLength(2);
  });

  it('swallows a double tap instead of pushing the model screen twice', async () => {
    const onPressItem = jest.fn();
    const result = await renderScreen(
      <RankedBars
        items={[item('a/model', 'a/model', 10)]}
        formatValue={(v) => formatMoney(v)}
        onPressItem={onPressItem}
      />
    );

    const button = result.getByRole('button');
    await act(async () => {
      await fireEvent(button, 'press');
    });
    await act(async () => {
      await fireEvent(button, 'press');
    });
    expect(onPressItem).toHaveBeenCalledTimes(1);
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

  it('caps the value column at 1.3x Dynamic Type and wraps the label to two lines', async () => {
    const spy = jest.spyOn(PixelRatio, 'getFontScale').mockReturnValue(2);
    try {
      const result = await renderScreen(
        <RankedBars
          items={[item('anthropic/claude-opus-4.5', 'anthropic/claude-opus-4.5', 10)]}
          formatValue={(v) => formatMoney(v)}
          formatDetail={() => '50% · 1.2M tok'}
        />
      );

      // 84pt × 1.3 cap — not the old 2x-scaled 168pt column that starved the
      // label to a few characters on a 360pt phone.
      const widths = allHosts(result).map((node) => flattenStyle(node.props.style).width);
      expect(widths.some((w) => typeof w === 'number' && Math.abs(w - 84 * 1.3) < 0.01)).toBe(true);
      expect(widths).not.toContain(168);
      const label = result.getByText('anthropic/claude-opus-4.5');
      expect(label.props.numberOfLines).toBe(2);
      expect(label.props.ellipsizeMode).toBe('middle');
      // One reserved detail line — bar tracks share one rhythm grid.
      const detail = result.getByText('50% · 1.2M tok');
      expect(detail.props.numberOfLines).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('allows the label two lines at normal Dynamic Type, not only past 1.3x', async () => {
    const spy = jest.spyOn(PixelRatio, 'getFontScale').mockReturnValue(1);
    try {
      const result = await renderScreen(
        <RankedBars
          items={[item('anthropic/claude-opus-4.5', 'anthropic/claude-opus-4.5', 10)]}
          formatValue={(v) => formatMoney(v)}
        />
      );

      // At 360dp the value column leaves the label ~14 characters on one
      // line; a long slug must get its second line (author + tail survive,
      // middle-ellipsised only after two lines) at every type size.
      const label = result.getByText('anthropic/claude-opus-4.5');
      expect(label.props.numberOfLines).toBe(2);
      expect(label.props.ellipsizeMode).toBe('middle');
    } finally {
      spy.mockRestore();
    }
  });

  it('reserves a detail line on every row when any row shows a detail', async () => {
    const result = await renderScreen(
      <RankedBars
        items={[
          item('a/model', 'a/model', 10, { share: 0.5 }),
          item('b/model', 'b/model', 5, { hasShare: false }),
        ]}
        formatValue={(v) => formatMoney(v)}
        formatDetail={(entry) =>
          entry.hasShare ? `${formatPercent(entry.share, { decimals: 0 })}` : '0% · 12 tok'
        }
      />
    );

    // The second row's visible detail is just '12 tok'; both value columns
    // reserve value+detail minHeight (18 + 14 at 1x, scaled with Dynamic
    // Type) so tracks align.
    const expectedMinHeight = Math.round(32 * Math.min(2, Math.max(1, PixelRatio.getFontScale())));
    const reserved = allHosts(result).filter(
      (node) => flattenStyle(node.props.style).minHeight === expectedMinHeight
    );
    expect(reserved).toHaveLength(2);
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

describe('RankedBars memo bail-out on an unchanged poll', () => {
  it('does not reconcile rows or logos when a poll returns equal primitives in fresh objects', async () => {
    const formatValue = (v: number) => formatMoney(v);
    const formatDetail = (entry: RankedItem) =>
      entry.hasShare ? `${formatPercent(entry.share, { decimals: 0 })}` : undefined;
    const leading = jest.fn((entry: RankedItem) => <RNText>{`logo:${entry.key}`}</RNText>);
    const initial = [
      item('a/model', 'a/model', 10, { share: 0.5 }),
      item('b/model', 'b/model', 5, { share: 0.25 }),
    ];
    // A poll's shape: a fresh array of fresh item objects, same primitives.
    const polled = [
      item('a/model', 'a/model', 10, { share: 0.5 }),
      item('b/model', 'b/model', 5, { share: 0.25 }),
    ];
    const changed = [
      item('a/model', 'a/model', 20, { share: 0.5 }),
      item('b/model', 'b/model', 5, { share: 0.25 }),
    ];
    const result = await renderScreen(
      <PollHarness
        initial={initial}
        polled={polled}
        changed={changed}
        formatValue={formatValue}
        formatDetail={formatDetail}
        leading={leading}
      />
    );

    expect(result.getByText('$10.00')).toBeTruthy();
    const callsAfterMount = leading.mock.calls.length;
    expect(callsAfterMount).toBeGreaterThan(0);

    await act(async () => {
      await fireEvent(result.getByLabelText('poll unchanged'), 'press');
    });
    // Identical primitives + stable callbacks: the memoised chart and its
    // rows bail out, so the leading renderer is not even re-invoked.
    expect(leading).toHaveBeenCalledTimes(callsAfterMount);
    expect(result.getByText('$10.00')).toBeTruthy();

    await act(async () => {
      await fireEvent(result.getByLabelText('poll changed'), 'press');
    });
    expect(leading.mock.calls.length).toBeGreaterThan(callsAfterMount);
    expect(result.getByText('$20.00')).toBeTruthy();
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
