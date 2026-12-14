/**
 * RankedBars' zero-total, pressability and single-colour contracts
 * (charts#6/#7, visual#2/#8/#13/#14/#27/#35):
 *
 *   - a zero max renders NO track/full-width pill (compact rows);
 *   - share text is suppressed when `hasShare` is false (never `0%`), while a
 *     compound detail keeps its still-meaningful tokens segment;
 *   - `__other__`, the `'unknown'` sentinel (and any predicate-excluded
 *     row) is never a button and stays tertiary, while a renamed real
 *     `__other__#name` group keeps full strength;
 *   - every bar takes the one accent fill (no per-rank colouring);
 *   - the value column is the fixed 84pt right-aligned column on every row;
 *   - negative values encode their magnitude in the series colour at a
 *     contrast-floored reduced opacity (never an empty track
 *     pixel-identical to zero, never below the palette's 3:1 fill floor
 *     in either theme, never a collapsed all-negative window, and never
 *     the flat tertiary ink reserved for the folded/unknown rows), the
 *     label is capped at 1.3x like the value
 *     with its two-line height reserved on every row, a settled fill is
 *     a plain `View` (no permanent `Animated.View`), the font scale
 *     comes from one shared parent subscription (width-only dimension
 *     changes re-render no row), and `maxRows` is sanitised with the
 *     sibling `sanitizeLimit` semantics.
 */

import type { RenderResult } from '@testing-library/react-native';
import { act, fireEvent } from '@testing-library/react-native';
import React, { useState, type ReactNode } from 'react';
import { Appearance, Dimensions, Pressable, Text as RNText } from 'react-native';

import * as Haptics from 'expo-haptics';

import type { RankedItem } from '../../../lib/analytics/series';
import { formatMoney, formatPercent, formatTokens } from '../../../lib/format/numbers';
import { themes } from '../../../theme/tokens';
import { renderScreen } from '../../../testing/screen';
import { negativeFillOpacityForTrack } from '../rankedNegativeFill';
import { effectiveRankedMaxRows, RankedBars } from '../RankedBars';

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

/**
 * The rows read their font scale from `useWindowDimensions`, whose initial
 * value is `Dimensions.get('window')` and whose subscription `Dimensions.set`
 * drives — the same levers the DonutChart/TimeSeriesChart suites use. (A
 * `PixelRatio.getFontScale()` spy no longer reaches the chart.)
 */
function mockWindowFontScale(fontScale: number) {
  return jest
    .spyOn(Dimensions, 'get')
    .mockImplementation(() => ({ width: 360, height: 800, scale: 2, fontScale }) as never);
}

function setWindowFontScale(fontScale: number) {
  const win = { width: 360, height: 800, scale: 2, fontScale };
  Dimensions.set({ window: win, screen: win } as never);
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

  it("demotes the 'unknown' sentinel like the folded tail, but not a renamed '__other__#name' group", async () => {
    const onPressItem = jest.fn();
    const result = await renderScreen(
      <RankedBars
        items={[
          item('a/model', 'a/model', 10, { share: 0.5 }),
          item('unknown', 'Unknown', 5, { share: 0.25 }),
          item('__other__#name', '__other__', 3, { share: 0.15 }),
        ]}
        formatValue={(v) => formatMoney(v)}
        onPressItem={onPressItem}
      />
    );

    // The sentinel is missing data, not an entity: no button, like `__other__`.
    // The renamed real group is an entity and stays a button.
    expect(result.getAllByRole('button')).toHaveLength(2);
    expect(result.queryByRole('button', { name: /Unknown/ })).toBeNull();
    expect(result.getByRole('button', { name: /__other__/ })).toBeTruthy();

    // Track fill: series colour for both real rows, tertiary ink for the
    // sentinel — in whichever theme the harness resolved (both are pinned).
    const fills = barStyles(result).filter(
      (s) => s.backgroundColor !== undefined && s.transform !== undefined
    );
    expect(fills).toHaveLength(3);
    const seriesFills = [themes.dark.series[0] ?? '', themes.light.series[0] ?? ''];
    const tertiaryFills = [themes.dark.colors.textTertiary, themes.light.colors.textTertiary];
    expect(seriesFills).toContain(fills[0]?.backgroundColor);
    expect(tertiaryFills).toContain(fills[1]?.backgroundColor);
    expect(seriesFills).toContain(fills[2]?.backgroundColor);
    expect(fills[0]?.backgroundColor).toBe(fills[2]?.backgroundColor);

    // Label/value tones follow the same demotion (tertiary vs secondary/primary).
    const textColor = (text: string) => flattenStyle(result.getByText(text).props.style).color;
    const secondaryTexts = [themes.dark.colors.textSecondary, themes.light.colors.textSecondary];
    const primaryTexts = [themes.dark.colors.text, themes.light.colors.text];
    expect(tertiaryFills).toContain(textColor('Unknown'));
    expect(secondaryTexts).toContain(textColor('a/model'));
    expect(secondaryTexts).toContain(textColor('__other__'));
    expect(tertiaryFills).toContain(textColor('$5.00'));
    expect(primaryTexts).toContain(textColor('$10.00'));
    expect(primaryTexts).toContain(textColor('$3.00'));

    await act(async () => {
      await fireEvent(result.getByRole('button', { name: /__other__/ }), 'press');
    });
    expect(onPressItem).toHaveBeenCalledWith(expect.objectContaining({ key: '__other__#name' }));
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
    const originalWindow = Dimensions.get('window');
    const originalScreen = Dimensions.get('screen');
    try {
      // Deterministic 1x: the chevron slot is the first caption line at the
      // (capped) font scale, which is exactly 18pt at 1x.
      await act(async () => {
        setWindowFontScale(1);
      });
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
    } finally {
      await act(async () => {
        Dimensions.set({ window: originalWindow, screen: originalScreen } as never);
      });
    }
  });

  it('centres the chevron slot on the first label line at larger Dynamic Type, not a fixed 18pt', async () => {
    // Regression: the slot was a hard-coded 18pt while the label's first
    // line grew to ~23pt at the 1.3x glyph cap, so every pressable row's
    // chevron sat ~2pt high (the donut legend already sized its slot to
    // the first line; the bars missed the same fix). Both the pressable
    // row's chevron slot and the inert row's reserved slot must follow
    // the scale live: 18pt at 1x, the capped first line (23pt) at 2x.
    const originalWindow = Dimensions.get('window');
    const originalScreen = Dimensions.get('screen');
    try {
      await act(async () => {
        setWindowFontScale(1);
      });
      const result = await renderScreen(
        <RankedBars
          items={[item('a/model', 'a/model', 10), item('__other__', '3 more', 1)]}
          formatValue={(v) => formatMoney(v)}
          onPressItem={jest.fn()}
        />
      );

      const slotHeights = () =>
        allHosts(result)
          .map((node) => flattenStyle(node.props.style))
          .filter((style) => style.marginStart === 4)
          .map((style) => style.height);

      expect(slotHeights()).toEqual([18, 18]);

      await act(async () => {
        setWindowFontScale(2);
      });
      const expected = Math.round(themes.dark.type.caption.lineHeight * Math.min(1.3, 2));
      expect(expected).toBe(23);
      expect(slotHeights()).toEqual([expected, expected]);
    } finally {
      await act(async () => {
        Dimensions.set({ window: originalWindow, screen: originalScreen } as never);
      });
    }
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
  it('uses a single fill for every bar (charts#6)', async () => {
    const result = await renderScreen(
      <RankedBars
        items={[
          item('a/model', 'a/model', 10),
          item('b/model', 'b/model', 5),
          item('c/model', 'c/model', 2),
        ]}
        formatValue={(v) => formatMoney(v)}
      />
    );

    // Fills are full-width boxes scaled by transform (never width %), so
    // select them by their track-colour background instead.
    const fills = barStyles(result).filter(
      (s) => s.backgroundColor !== undefined && s.transform !== undefined
    );
    expect(fills.every((s) => s.width === '100%')).toBe(true);
    expect(fills.length).toBeGreaterThan(0);
    const fillColors = new Set(fills.map((s) => s.backgroundColor));
    expect(fillColors.size).toBe(1);
  });

  it('caps the value column at 1.3x Dynamic Type and wraps the label to two lines', async () => {
    const spy = mockWindowFontScale(2);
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
    const spy = mockWindowFontScale(1);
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
    const mockedFontScale = 2;
    const spy = mockWindowFontScale(mockedFontScale);
    try {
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
      // Type up to the same 1.3 glyph cap as the column width — at 2.0x
      // that is 42pt, not the uncapped 64pt that left a phantom blank
      // under every detail row) so tracks align.
      const expectedMinHeight = Math.round(32 * Math.min(1.3, mockedFontScale));
      expect(expectedMinHeight).toBe(42);
      const reserved = allHosts(result).filter(
        (node) => flattenStyle(node.props.style).minHeight === expectedMinHeight
      );
      expect(reserved).toHaveLength(2);
    } finally {
      spy.mockRestore();
    }
  });

  it('refreshes the value column when Dynamic Type changes mid-session (memo cannot bail it out)', async () => {
    const originalWindow = Dimensions.get('window');
    const originalScreen = Dimensions.get('screen');
    try {
      await act(async () => {
        setWindowFontScale(1);
      });
      const result = await renderScreen(
        <RankedBars
          items={[item('a/model', 'a/model', 10, { share: 0.5 })]}
          formatValue={(v) => formatMoney(v)}
          formatDetail={() => '50%'}
        />
      );
      const widths = () => allHosts(result).map((node) => flattenStyle(node.props.style).width);
      const hasWidth = (expected: number) =>
        widths().some((w) => typeof w === 'number' && Math.abs(w - expected) < 0.01);

      expect(hasWidth(84)).toBe(true);
      expect(hasWidth(84 * 1.3)).toBe(false);

      // Same props, no parent re-render: only the `useWindowDimensions`
      // subscription inside the memoised row can pick this up.
      await act(async () => {
        setWindowFontScale(2);
      });
      expect(hasWidth(84 * 1.3)).toBe(true);
    } finally {
      await act(async () => {
        Dimensions.set({ window: originalWindow, screen: originalScreen } as never);
      });
    }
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

  it('treats a hasTokens-only change as a change (and an equal hasTokens as unchanged)', async () => {
    // `hasTokens` decides whether `tokens` may be presented as a total, so
    // it participates in memo equality: a poll that flips only that flag
    // must re-render, while a fresh-object poll carrying the same flag
    // (and the same tokens figure) still bails out.
    const formatValue = (v: number) => formatMoney(v);
    const formatDetail = (entry: RankedItem) =>
      entry.hasShare ? `${formatPercent(entry.share, { decimals: 0 })}` : undefined;
    const leading = jest.fn((entry: RankedItem) => <RNText>{`logo:${entry.key}`}</RNText>);
    const initial = [item('a/model', 'a/model', 10, { share: 1, tokens: 120, hasTokens: true })];
    const polled = [item('a/model', 'a/model', 10, { share: 1, tokens: 120, hasTokens: true })];
    const changed = [item('a/model', 'a/model', 10, { share: 1, tokens: 120, hasTokens: false })];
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

    const callsAfterMount = leading.mock.calls.length;
    expect(callsAfterMount).toBeGreaterThan(0);

    await act(async () => {
      await fireEvent(result.getByLabelText('poll unchanged'), 'press');
    });
    expect(leading).toHaveBeenCalledTimes(callsAfterMount);

    await act(async () => {
      await fireEvent(result.getByLabelText('poll changed'), 'press');
    });
    expect(leading.mock.calls.length).toBeGreaterThan(callsAfterMount);
  });

  it('treats a totalTokens-only change (null → measured 0) as a change', async () => {
    // Regression: `totalTokens` was added to `RankedItem` (null = no total
    // to show, 0 = a measured zero) but left out of the memo equality, so
    // a poll flipping only that field — tokens still 0, hasTokens still
    // false — bailed stale and any `formatDetail` gating on
    // `totalTokens != null` (the documented pattern) never re-rendered.
    const formatValue = (v: number) => formatMoney(v);
    const formatDetail = (entry: RankedItem) =>
      entry.totalTokens != null ? '0 tok total' : undefined;
    const leading = jest.fn((entry: RankedItem) => <RNText>{`logo:${entry.key}`}</RNText>);
    const base = { tokens: 0, hasTokens: false };
    const initial = [item('a/model', 'a/model', 10, { share: 1, ...base, totalTokens: null })];
    const polled = [item('a/model', 'a/model', 10, { share: 1, ...base, totalTokens: null })];
    const changed = [item('a/model', 'a/model', 10, { share: 1, ...base, totalTokens: 0 })];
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

    expect(result.queryByText('0 tok total')).toBeNull();
    const callsAfterMount = leading.mock.calls.length;
    expect(callsAfterMount).toBeGreaterThan(0);

    // An equal fresh-object poll (still null) still bails out entirely.
    await act(async () => {
      await fireEvent(result.getByLabelText('poll unchanged'), 'press');
    });
    expect(leading).toHaveBeenCalledTimes(callsAfterMount);
    expect(result.queryByText('0 tok total')).toBeNull();

    // null → 0: the row must re-render and the gated detail must appear.
    await act(async () => {
      await fireEvent(result.getByLabelText('poll changed'), 'press');
    });
    expect(leading.mock.calls.length).toBeGreaterThan(callsAfterMount);
    expect(result.getByText('0 tok total')).toBeTruthy();
  });
});

describe('RankedBars house press language', () => {
  const expectedFills = [themes.light.colors.surfacePressed, themes.dark.colors.surfacePressed];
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

  it('fills surfacePressed while pressed (never opacity), and ticks selection haptic', async () => {
    // The responder grant is the event a real touch drives through
    // Pressability (the Button/Controls precedent); web hover reads the
    // same `pressed || hovered` fill in the style callback, so pinning the
    // pressed wash pins the hover choice too.
    const onPressItem = jest.fn();
    (Haptics.selectionAsync as jest.Mock).mockClear();
    const result = await renderScreen(
      <RankedBars
        items={[item('a/model', 'a/model', 10)]}
        formatValue={(v) => formatMoney(v)}
        onPressItem={onPressItem}
      />
    );

    await fireEvent(result.getByRole('button'), 'responderGrant', touchEvent);
    const pressedStyle = flattenStyle(result.getByRole('button').props.style);
    expect(expectedFills).toContain(pressedStyle.backgroundColor);
    // The old whole-row opacity dim washed the secondary label under AA.
    expect(pressedStyle.opacity).toBeUndefined();

    await act(async () => {
      await fireEvent(result.getByRole('button'), 'press');
    });
    expect(onPressItem).toHaveBeenCalledTimes(1);
    expect(Haptics.selectionAsync).toHaveBeenCalledTimes(1);
  });

  it('wraps the value to two lines and caps value/detail glyphs at 1.3x', async () => {
    const result = await renderScreen(
      <RankedBars
        items={[item('a/model', 'a/model', 10, { share: 0.5 })]}
        formatValue={() => '12,345,678'}
        formatDetail={() => '50% · 1.2M tok'}
      />
    );

    // A long primary figure must wrap, never tail-ellipsise into a wrong
    // number inside the width-capped value column.
    const value = result.getByText('12,345,678');
    expect(value.props.numberOfLines).toBe(2);
    expect(value.props.maxFontSizeMultiplier).toBe(1.3);
    const detail = result.getByText('50% · 1.2M tok');
    expect(detail.props.maxFontSizeMultiplier).toBe(1.3);
  });
});

describe('RankedBars entrance gate and stale delayed entrance', () => {
  it('does not re-render rows when tab focus flips after mount', async () => {
    const router = jest.requireMock('expo-router') as { useIsFocused: () => boolean };
    const originalUseIsFocused = router.useIsFocused;
    let isFocused = true;
    router.useIsFocused = () => isFocused;
    const formatValue = (v: number) => formatMoney(v);
    const leading = jest.fn((entry: RankedItem) => <RNText>{`logo:${entry.key}`}</RNText>);
    const items = [item('a/model', 'a/model', 10)];

    function FocusHarness() {
      const [summaryLabel, setSummaryLabel] = useState('first');
      return (
        <>
          <RankedBars
            items={items}
            formatValue={formatValue}
            leading={leading}
            accessibilityLabel={summaryLabel}
          />
          <Pressable accessibilityLabel="tick" onPress={() => setSummaryLabel('second')}>
            <RNText>tick</RNText>
          </Pressable>
        </>
      );
    }

    try {
      const result = await renderScreen(<FocusHarness />);
      expect(result.getByText('a/model')).toBeTruthy();
      leading.mockClear();

      // The label change forces the list to re-render (and its focus hook to
      // re-read) without changing any row input — pre-fix the flipped
      // `animate` boolean busted every row memo and re-invoked `leading`.
      isFocused = false;
      await act(async () => {
        await fireEvent(result.getByLabelText('tick'), 'press');
      });
      expect(leading).not.toHaveBeenCalled();
    } finally {
      router.useIsFocused = originalUseIsFocused;
    }
  });

  it('cancels a pending delayed entrance when the ratio moves to the current value', async () => {
    // The shared-value mock collapses `withDelay` to its target, so it
    // cannot represent "delay armed, value still at the old ratio" — the
    // exact state the stale-entrance defect needs. These stand-ins model
    // it: assigning an animation descriptor parks it as `pending` while
    // `.value` keeps reading the pre-delay number; assigning a plain
    // number (what the fixed equality branch does) clears the pending arm.
    interface DelayedSharedValue {
      value: number;
      pending: number | null;
      flushPending: () => void;
    }
    const reanimated = jest.requireMock('react-native-reanimated') as Record<string, unknown>;
    const originalUseSharedValue = reanimated.useSharedValue;
    const originalWithTiming = reanimated.withTiming;
    const originalWithDelay = reanimated.withDelay;
    const originalCancelAnimation = reanimated.cancelAnimation;
    const sharedValues: DelayedSharedValue[] = [];
    const makeDelayedSharedValue = (initial: number): DelayedSharedValue => {
      let current = initial;
      const sv: DelayedSharedValue = {
        pending: null,
        get value() {
          return current;
        },
        set value(next: number) {
          // At runtime the assignment may be an animation descriptor, not
          // a number — that is the whole point of the double.
          const incoming: unknown = next;
          if (incoming !== null && typeof incoming === 'object' && '__animTarget' in incoming) {
            sv.pending = (incoming as { __animTarget: number }).__animTarget;
          } else {
            current = incoming as number;
            sv.pending = null;
          }
        },
        flushPending() {
          if (sv.pending !== null) {
            current = sv.pending;
            sv.pending = null;
          }
        },
      };
      sharedValues.push(sv);
      return sv;
    };
    // Stable across re-renders, exactly like the real hook: a fresh object
    // per render would orphan the armed value the test is watching. Named
    // `use*` so the rules-of-hooks lint recognises the hook it stands in for.
    const useDelayedSharedValue = (initial: number) => {
      const [sharedValue] = React.useState(() => makeDelayedSharedValue(initial));
      return sharedValue;
    };
    reanimated.useSharedValue = useDelayedSharedValue;
    reanimated.withTiming = (value: unknown) => ({ __animTarget: value });
    reanimated.withDelay = (_delay: unknown, value: unknown) => value;
    reanimated.cancelAnimation = (sv: DelayedSharedValue) => {
      sv.pending = null;
    };

    function StaleEntranceHarness() {
      const [zeroed, setZeroed] = useState(false);
      const harnessItems = zeroed
        ? [item('a/model', 'a/model', 0, { hasShare: false }), item('b/model', 'b/model', 10)]
        : [item('a/model', 'a/model', 5), item('b/model', 'b/model', 10)];
      return (
        <>
          <RankedBars items={harnessItems} formatValue={(v) => formatMoney(v)} />
          <Pressable accessibilityLabel="to zero" onPress={() => setZeroed(true)}>
            <RNText>to zero</RNText>
          </Pressable>
        </>
      );
    }

    try {
      const result = await renderScreen(<StaleEntranceHarness />);
      expect(result.getByText('a/model')).toBeTruthy();
      // Ratio 0.5 armed behind the delay; the value still reads 0.
      const armed = sharedValues.find((sv) => sv.pending === 0.5);
      expect(armed).toBeTruthy();
      expect(armed?.value).toBe(0);

      // The ratio moves to 0 — the value it already reads — inside the
      // stagger window. The equality branch must cancel the arm, not
      // return and leave the mount-ratio timing to fire later.
      await act(async () => {
        await fireEvent(result.getByLabelText('to zero'), 'press');
      });
      expect(armed?.pending).toBeNull();
      armed?.flushPending();
      expect(armed?.value).toBe(0);
    } finally {
      reanimated.useSharedValue = originalUseSharedValue;
      reanimated.withTiming = originalWithTiming;
      reanimated.withDelay = originalWithDelay;
      reanimated.cancelAnimation = originalCancelAnimation;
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
    expect(summary).toContain('5 entries by spend');
    for (const label of ['a/model', 'b/model', 'c/model', 'd/model', 'e/model']) {
      expect(summary).toContain(label);
    }
    expect(summary).toContain(formatMoney(10));
  });

  it('names the re-valued metric from `rankedBy` instead of the old metric-free "by value"', async () => {
    const items = [item('a/model', 'a/model', 5000), item('b/model', 'b/model', 3000)];

    const tokens = await renderScreen(
      <RankedBars items={items} formatValue={(v) => formatTokens(v)} rankedBy="tokens" />
    );
    const tokensSummary = tokens.getByRole('image').props.accessibilityLabel as string;
    expect(tokensSummary).toContain('2 entries by tokens');
    expect(tokensSummary).not.toContain('by value');
    expect(tokensSummary).not.toContain('by spend');

    const requests = await renderScreen(
      <RankedBars items={items} formatValue={(v) => `${v}`} rankedBy="requests" />
    );
    const requestsSummary = requests.getByRole('image').props.accessibilityLabel as string;
    expect(requestsSummary).toContain('2 entries by requests');
    expect(requestsSummary).not.toContain('by value');
  });

  it('excludes the folded tail from the entry count and names it separately', async () => {
    const result = await renderScreen(
      <RankedBars
        items={[
          item('a/model', 'a/model', 50),
          item('b/model', 'b/model', 40),
          item('__other__', 'Other · 6 more', 10),
        ]}
        formatValue={(v) => formatMoney(v)}
      />
    );

    const summary = result.getByRole('image').props.accessibilityLabel as string;
    // Six named models + a fold read here as 2 entries plus Other — not
    // "3 entries" (the aggregate counted as an entity) in the headline.
    expect(summary).toContain('2 entries by spend plus Other (6 more)');
    expect(summary).not.toContain('3 entries');
    // …but the fold's own row and value are still announced in the list.
    expect(summary).toContain('Other · 6 more');
    expect(summary).toContain(formatMoney(10));
  });

  it('announces a fold-only chart without a phantom entry count', async () => {
    const result = await renderScreen(
      <RankedBars
        items={[item('__other__', 'Other · 3 more', 10)]}
        formatValue={(v) => formatMoney(v)}
      />
    );

    const summary = result.getByRole('image').props.accessibilityLabel as string;
    expect(summary).toContain('Ranked chart, Other (3 more) by spend');
    expect(summary).not.toContain('1 entry');
  });

  it("still counts the 'unknown' sentinel as an entry, like the donut's neutral slices", async () => {
    const result = await renderScreen(
      <RankedBars
        items={[item('a/model', 'a/model', 50), item('unknown', 'Unknown (not reported)', 5)]}
        formatValue={(v) => formatMoney(v)}
      />
    );

    const summary = result.getByRole('image').props.accessibilityLabel as string;
    expect(summary).toContain('2 entries by spend');
    expect(summary).not.toContain('plus Other');
  });

  it('formats each row value once, shared by the summary and the rows', async () => {
    const formatValue = jest.fn((v: number) => formatMoney(v));
    await renderScreen(
      <RankedBars
        items={[
          item('a/model', 'a/model', 30),
          item('b/model', 'b/model', 20),
          item('c/model', 'c/model', 10),
        ]}
        formatValue={formatValue}
      />
    );

    // Pre-fix the summary memo and each row's visible text + accessibility
    // label each re-ran the Intl formatter (2–3× per row per landing).
    expect(formatValue).toHaveBeenCalledTimes(3);
  });
});

describe('RankedBars empty state', () => {
  it('renders a visible caption in the grouped branch, speaking the same words as the summary', async () => {
    const result = await renderScreen(
      <RankedBars items={[]} formatValue={(v) => formatMoney(v)} />
    );

    expect(result.getByText('No data to rank')).toBeTruthy();
    expect(result.getByRole('image').props.accessibilityLabel).toBe('No data to rank');
  });

  it('renders a visible caption in the interactive branch instead of a zero-height blank', async () => {
    const result = await renderScreen(
      <RankedBars items={[]} formatValue={(v) => formatMoney(v)} onPressItem={jest.fn()} />
    );

    expect(result.getByText('No data to rank')).toBeTruthy();
    expect(result.queryAllByRole('button')).toHaveLength(0);
  });

  it('uses a caller `emptyLabel` for the caption and the spoken summary alike', async () => {
    const result = await renderScreen(
      <RankedBars
        items={[]}
        formatValue={(v) => formatMoney(v)}
        accessibilityLabel="Spend by provider"
        emptyLabel="No provider recorded spend"
      />
    );

    expect(result.getByText('No provider recorded spend')).toBeTruthy();
    expect(result.getByRole('image').props.accessibilityLabel).toBe(
      'Spend by provider: no provider recorded spend'
    );
  });
});

describe('RankedBars negative values', () => {
  const seriesFills = [themes.dark.series[0] ?? '', themes.light.series[0] ?? ''];
  const tertiaryFills = [themes.dark.colors.textTertiary, themes.light.colors.textTertiary];
  /** Fill styles only: height-8 nodes carrying a fill colour and a transform. */
  const fillStyles = (result: RenderResult) =>
    barStyles(result).filter((s) => s.backgroundColor !== undefined && s.transform !== undefined);

  /**
   * The opacity the row must use for a given rendered fill colour: the
   * computed floor for that colour against its own theme's track (the
   * fill colour identifies the theme — dark and light slot 1 differ).
   */
  const expectedNegativeOpacity = (fillColor: unknown): number =>
    negativeFillOpacityForTrack(
      String(fillColor),
      fillColor === themes.dark.series[0] ? themes.dark.colors.track : themes.light.colors.track
    );

  /** Pins the OS scheme `ThemeProvider` resolves (the Icon.test pattern). */
  function mockSystemScheme(scheme: 'light' | 'dark'): jest.SpyInstance {
    return jest.spyOn(Appearance, 'getColorScheme').mockReturnValue(scheme);
  }

  it('fills a negative row by magnitude in the series colour at reduced opacity — never the empty track a true zero draws', async () => {
    const result = await renderScreen(
      <RankedBars
        items={[
          item('a/model', 'a/model', 100, { share: 1 }),
          item('refund/model', 'refund/model', -50, { hasShare: false }),
          item('zero/model', 'zero/model', 0, { hasShare: false }),
        ]}
        formatValue={(v) => formatMoney(v)}
      />
    );

    // Three tracks (an empty track per row, zero included); two fills:
    // both in the series colour, the negative at reduced opacity. Flat
    // tertiary ink is reserved for folded/unknown rows, so a refund can
    // no longer read as the aggregate. The zero row's track stays empty —
    // visibly distinct from -$50.
    expect(barStyles(result)).toHaveLength(5);
    const fills = fillStyles(result);
    expect(fills).toHaveLength(2);
    expect(seriesFills).toContain(fills[0]?.backgroundColor);
    expect(fills[0]?.opacity).toBeUndefined();
    expect(seriesFills).toContain(fills[1]?.backgroundColor);
    expect(tertiaryFills).not.toContain(fills[1]?.backgroundColor);
    expect(fills[1]?.opacity).toBe(expectedNegativeOpacity(fills[1]?.backgroundColor));
    expect(result.getByText('-$50.00')).toBeTruthy();
  });

  it('keeps every track in an all-negative window instead of collapsing to trackless rows', async () => {
    const result = await renderScreen(
      <RankedBars
        items={[
          item('a/refund', 'a/refund', -50, { hasShare: false }),
          item('b/refund', 'b/refund', -1, { hasShare: false }),
        ]}
        formatValue={(v) => formatMoney(v)}
      />
    );

    // Two tracks + two reduced-opacity series fills — pre-fix the scale
    // seeded at 0, `showTrack` was false, and the whole list lost its bars.
    expect(barStyles(result)).toHaveLength(4);
    const fills = fillStyles(result);
    expect(fills).toHaveLength(2);
    for (const fill of fills) {
      expect(seriesFills).toContain(fill.backgroundColor);
      expect(fill.opacity).toBe(expectedNegativeOpacity(fill.backgroundColor));
    }
    const summary = result.getByRole('image').props.accessibilityLabel as string;
    expect(summary).toContain('2 entries');
  });

  it('keeps a negative folded tail in flat tertiary — the aggregate meaning negatives no longer borrow', async () => {
    const result = await renderScreen(
      <RankedBars
        items={[
          item('refund/model', 'refund/model', -50, { hasShare: false }),
          item('__other__', 'Other · 6 more', -10, { hasShare: false }),
        ]}
        formatValue={(v) => formatMoney(v)}
      />
    );

    const fills = fillStyles(result);
    expect(fills).toHaveLength(2);
    // Named refund: series hue, dimmed. Folded tail: flat tertiary, full
    // strength — the two meanings stay visually distinct in one chart.
    expect(seriesFills).toContain(fills[0]?.backgroundColor);
    expect(fills[0]?.opacity).toBe(expectedNegativeOpacity(fills[0]?.backgroundColor));
    expect(tertiaryFills).toContain(fills[1]?.backgroundColor);
    expect(fills[1]?.opacity).toBeUndefined();
  });

  it('raises the light-theme refund fill above 0.45 so it clears 3:1 against the track', async () => {
    // Regression: at a flat 0.45 the light chartreuse blend measured
    // 1.71:1 against the light track — a -$50 row read as the empty track
    // a true zero draws, on exactly the screen (cheap Android, daylight)
    // the palette's 3:1 fill floor exists for. The computed opacity must
    // step up past even 0.85 (which only reached 2.99:1).
    const spy = mockSystemScheme('light');
    try {
      const result = await renderScreen(
        <RankedBars
          items={[
            item('a/model', 'a/model', 100, { share: 1 }),
            item('refund/model', 'refund/model', -50, { hasShare: false }),
          ]}
          formatValue={(v) => formatMoney(v)}
        />
      );

      const fills = fillStyles(result);
      expect(fills).toHaveLength(2);
      expect(fills[1]?.backgroundColor).toBe(themes.light.series[0]);
      const opacity = fills[1]?.opacity as number;
      expect(opacity).toBeGreaterThan(0.85);
      expect(opacity).toBe(
        negativeFillOpacityForTrack(themes.light.series[0] ?? '', themes.light.colors.track)
      );
      // The positive row beside it stays full strength.
      expect(fills[0]?.backgroundColor).toBe(themes.light.series[0]);
      expect(fills[0]?.opacity).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps the dark-theme refund fill at the 0.45 design floor', async () => {
    // Dark slot 1 at 0.45 already blends to 3.82:1 against the dark
    // track, so the computed floor must not raise it — a refund still
    // reads fainter than a positive row in dark.
    const spy = mockSystemScheme('dark');
    try {
      const result = await renderScreen(
        <RankedBars
          items={[
            item('a/model', 'a/model', 100, { share: 1 }),
            item('refund/model', 'refund/model', -50, { hasShare: false }),
          ]}
          formatValue={(v) => formatMoney(v)}
        />
      );

      const fills = fillStyles(result);
      expect(fills).toHaveLength(2);
      expect(fills[1]?.backgroundColor).toBe(themes.dark.series[0]);
      expect(fills[1]?.opacity).toBe(0.45);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('RankedBars label cap and two-line reserve', () => {
  it('caps the label glyphs at 1.3x and reserves two caption lines at the capped scale', async () => {
    const spy = mockWindowFontScale(2);
    try {
      const result = await renderScreen(
        <RankedBars
          items={[item('a/model', 'a/model', 10, { share: 0.5 })]}
          formatValue={(v) => formatMoney(v)}
        />
      );

      const label = result.getByText('a/model');
      // Same 1.3 glyph cap as the value/detail (and the donut legend):
      // at scale 2.0 the secondary label must not out-render the primary
      // ranked figure.
      expect(label.props.maxFontSizeMultiplier).toBe(1.3);
      // Two caption lines (2 × 18pt) at the *capped* 1.3 scale, reserved
      // on the row so a wrapped label cannot push its track down.
      expect(flattenStyle(label.props.style).minHeight).toBe(Math.round(36 * 1.3));
    } finally {
      spy.mockRestore();
    }
  });

  it('reserves the two-line label height at 1x even when no row shows a detail', async () => {
    const spy = mockWindowFontScale(1);
    try {
      const result = await renderScreen(
        <RankedBars
          items={[
            item('meta-llama/llama-3.3-70b-instruct', 'meta-llama/llama-3.3-70b-instruct', 10),
            item('openai/gpt-5', 'openai/gpt-5', 5),
          ]}
          formatValue={(v) => formatMoney(v)}
        />
      );

      // Both rows reserve 36pt of label height (the no-detail lists were
      // the worst stagger: 36pt wrapped vs 18pt unwrapped) — tracks sit
      // on one rhythm grid regardless of label length.
      for (const text of ['meta-llama/llama-3.3-70b-instruct', 'openai/gpt-5']) {
        expect(flattenStyle(result.getByText(text).props.style).minHeight).toBe(36);
      }
    } finally {
      spy.mockRestore();
    }
  });
});

describe('RankedBars settled fill', () => {
  /**
   * The mock's `useAnimatedStyle` returns its factory object verbatim, so
   * wrapping it with a marker makes the animated/plain fill
   * distinction observable in the rendered tree — the same distinction
   * the real runtime draws between an `Animated.View` style and a
   * static one.
   */
  function installFillMocks(fireCompletion: boolean) {
    const reanimated = jest.requireMock('react-native-reanimated') as {
      withTiming: (...args: unknown[]) => unknown;
      useAnimatedStyle: (factory: () => Record<string, unknown>) => Record<string, unknown>;
    };
    const originalWithTiming = reanimated.withTiming;
    const originalUseAnimatedStyle = reanimated.useAnimatedStyle;
    reanimated.useAnimatedStyle = (factory) => ({
      ...originalUseAnimatedStyle(factory),
      __animatedFillStyle: true,
    });
    reanimated.withTiming = (...args: unknown[]) => {
      if (fireCompletion) {
        const callback = args[2] as ((finished?: boolean) => void) | undefined;
        callback?.(true);
      }
      return args[0];
    };
    return () => {
      reanimated.withTiming = originalWithTiming;
      reanimated.useAnimatedStyle = originalUseAnimatedStyle;
    };
  }

  const fillStyles = (result: RenderResult) =>
    barStyles(result).filter((s) => s.backgroundColor !== undefined && s.transform !== undefined);

  it('renders the animated fill only while the animation is in flight', async () => {
    const restore = installFillMocks(false);
    try {
      const result = await renderScreen(
        <RankedBars items={[item('a/model', 'a/model', 10)]} formatValue={(v) => formatMoney(v)} />
      );
      const fills = fillStyles(result);
      expect(fills).toHaveLength(1);
      expect(fills[0]?.__animatedFillStyle).toBe(true);
    } finally {
      restore();
    }
  });

  it('swaps to a plain static fill once the animation finishes', async () => {
    const restore = installFillMocks(true);
    try {
      const result = await renderScreen(
        <RankedBars
          items={[item('a/model', 'a/model', 10), item('b/model', 'b/model', 5)]}
          formatValue={(v) => formatMoney(v)}
        />
      );

      // No `Animated.View` fill remains mounted: both fills are plain
      // Views carrying their final static scaleX (1 and 0.5).
      const fills = fillStyles(result);
      expect(fills).toHaveLength(2);
      for (const fill of fills) expect(fill.__animatedFillStyle).toBeUndefined();
      expect(fills[0]?.transform).toEqual([{ scaleX: 1 }]);
      expect(fills[1]?.transform).toEqual([{ scaleX: 0.5 }]);
    } finally {
      restore();
    }
  });
});

describe('RankedBars shared font-scale subscription', () => {
  it('ignores width-only dimension changes but refreshes on a font-scale change', async () => {
    const originalWindow = Dimensions.get('window');
    const originalScreen = Dimensions.get('screen');
    const formatValue = (v: number) => formatMoney(v);
    const leading = jest.fn((entry: RankedItem) => <RNText>{`logo:${entry.key}`}</RNText>);
    const setDims = (width: number, fontScale: number) => {
      const win = { width, height: 800, scale: 2, fontScale };
      Dimensions.set({ window: win, screen: win } as never);
    };
    try {
      await act(async () => {
        setDims(360, 1);
      });
      const result = await renderScreen(
        <RankedBars
          items={[item('a/model', 'a/model', 10), item('b/model', 'b/model', 5)]}
          formatValue={formatValue}
          leading={leading}
        />
      );
      expect(result.getByText('a/model')).toBeTruthy();
      const callsAfterMount = leading.mock.calls.length;
      expect(callsAfterMount).toBeGreaterThan(0);

      // Width-only change (rotation / foldable / web resize drag): the
      // font scale — the only dimension-derived row input — is
      // unchanged, so no row re-renders; the leading renderer is not
      // even re-invoked.
      await act(async () => {
        setDims(520, 1);
      });
      expect(leading).toHaveBeenCalledTimes(callsAfterMount);

      // An actual Dynamic Type change still reaches the rows through the
      // parent's one subscription: rows re-render and the value column
      // takes its capped 1.3x width.
      await act(async () => {
        setDims(520, 1.6);
      });
      expect(leading.mock.calls.length).toBeGreaterThan(callsAfterMount);
      const widths = allHosts(result).map((node) => flattenStyle(node.props.style).width);
      expect(widths.some((w) => typeof w === 'number' && Math.abs(w - 84 * 1.3) < 0.01)).toBe(true);
    } finally {
      await act(async () => {
        Dimensions.set({ window: originalWindow, screen: originalScreen } as never);
      });
    }
  });
});

describe('RankedBars maxRows sanitising', () => {
  it('mirrors the sibling sanitizeLimit semantics', () => {
    expect(effectiveRankedMaxRows(undefined)).toBe(8);
    expect(effectiveRankedMaxRows(Number.NaN)).toBe(Number.POSITIVE_INFINITY);
    expect(effectiveRankedMaxRows(Number.POSITIVE_INFINITY)).toBe(Number.POSITIVE_INFINITY);
    expect(effectiveRankedMaxRows(-1)).toBe(0);
    expect(effectiveRankedMaxRows(Number.NEGATIVE_INFINITY)).toBe(0);
    expect(effectiveRankedMaxRows(0)).toBe(0);
    expect(effectiveRankedMaxRows(2.9)).toBe(2);
    expect(effectiveRankedMaxRows(100)).toBe(100);
  });

  const threeItems = [
    item('a/model', 'a/model', 30),
    item('b/model', 'b/model', 20),
    item('c/model', 'c/model', 10),
  ];

  it('renders no rows for a negative maxRows instead of dropping the tail row', async () => {
    const result = await renderScreen(
      <RankedBars items={threeItems} formatValue={(v) => formatMoney(v)} maxRows={-1} />
    );

    // Raw `slice(0, -1)` would have shown the first two rows; the
    // sanitised cap is 0, and the summary honestly says there is
    // nothing to rank.
    expect(result.queryByText('a/model')).toBeNull();
    expect(result.queryByText('b/model')).toBeNull();
    expect(result.getByRole('image').props.accessibilityLabel).toBe('No data to rank');
  });

  it('renders every row for a NaN maxRows instead of emptying the list', async () => {
    const result = await renderScreen(
      <RankedBars items={threeItems} formatValue={(v) => formatMoney(v)} maxRows={Number.NaN} />
    );

    expect(result.getByText('a/model')).toBeTruthy();
    expect(result.getByText('c/model')).toBeTruthy();
    const summary = result.getByRole('image').props.accessibilityLabel as string;
    expect(summary).toContain('3 entries');
  });

  it('truncates a fractional maxRows and tolerates a cap beyond the length', async () => {
    const fractional = await renderScreen(
      <RankedBars items={threeItems} formatValue={(v) => formatMoney(v)} maxRows={2.9} />
    );
    expect(fractional.getByText('b/model')).toBeTruthy();
    expect(fractional.queryByText('c/model')).toBeNull();

    const beyond = await renderScreen(
      <RankedBars items={threeItems} formatValue={(v) => formatMoney(v)} maxRows={100} />
    );
    expect(beyond.getByText('c/model')).toBeTruthy();
  });
});
