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
 *   - the `colors` prop is accepted and ignored — one accent fill;
 *   - the value column is the fixed 84pt right-aligned column on every row.
 */

import type { RenderResult } from '@testing-library/react-native';
import { act, fireEvent } from '@testing-library/react-native';
import React, { useState, type ReactNode } from 'react';
import { Dimensions, Pressable, Text as RNText } from 'react-native';

import * as Haptics from 'expo-haptics';

import type { RankedItem } from '../../../lib/analytics/series';
import { formatMoney, formatPercent, formatTokens } from '../../../lib/format/numbers';
import { themes } from '../../../theme/tokens';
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
      // Type) so tracks align.
      const expectedMinHeight = Math.round(32 * Math.min(2, Math.max(1, mockedFontScale)));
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
    expect(summary).toContain('5 entries');
    for (const label of ['a/model', 'b/model', 'c/model', 'd/model', 'e/model']) {
      expect(summary).toContain(label);
    }
    expect(summary).toContain(formatMoney(10));
  });
});
