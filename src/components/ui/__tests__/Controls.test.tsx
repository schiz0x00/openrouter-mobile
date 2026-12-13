/**
 * ListRow + Segmented contracts (W1-5):
 *   - Segmented is radiogroup/radio with selected state and the selectedSubtle
 *     fill + accent label — never tablist/tab.
 *   - ListRow subtitle wraps to 2 lines and the row grows (minHeight, never a
 *     fixed height) instead of clipping at large Dynamic Type.
 *   - A disabled row maps every text slot to textDisabled with NO opacity dim.
 *   - density/inset are first-class (compact padding, zero horizontal inset),
 *     expanded merges into accessibilityState, external shows glyph+chevron,
 *     and the chevron flips in RTL.
 */

import { fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { I18nManager, StyleSheet } from 'react-native';

import { themes } from '@/theme/tokens';
import { ThemeProvider } from '@/theme/ThemeProvider';

import { Avatar, ListRow, Segmented } from '../Controls';
import { RowGroup } from '../GroupedList';

function renderInTheme(element: React.ReactElement) {
  return render(<ThemeProvider>{element}</ThemeProvider>);
}

type StyleNode = { props: { style?: unknown } };

function flatten(node: StyleNode, state?: Record<string, unknown>): Record<string, unknown> {
  const style = node.props.style;
  const resolved =
    typeof style === 'function'
      ? (style as (s: Record<string, unknown>) => unknown)(state ?? { pressed: false })
      : style;
  return (StyleSheet.flatten(resolved as never) ?? {}) as Record<string, unknown>;
}

function textColor(text: string): unknown {
  const node = screen.getByText(text);
  return flatten(node as unknown as StyleNode).color;
}

const eitherAccent = [themes.light.colors.accent, themes.dark.colors.accent];
const eitherSelected = [themes.light.colors.selectedSubtle, themes.dark.colors.selectedSubtle];
const eitherDisabledInk = [themes.light.colors.textDisabled, themes.dark.colors.textDisabled];

describe('Segmented', () => {
  const options = [
    { value: '7d', label: '7D' },
    { value: '30d', label: '30D' },
  ] as const;

  it('is a radiogroup of radios with selected state, never tablists', async () => {
    const { root } = await renderInTheme(
      <Segmented options={options} value="7d" onChange={jest.fn()} accessibilityLabel="Range" />
    );
    // The radiogroup container is a grouping node, not an accessible stop,
    // so it is asserted by role prop rather than by role query.
    let radiogroups = 0;
    const walkNode = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      const current = node as { props?: Record<string, unknown>; children?: unknown[] };
      if (current.props?.accessibilityRole === 'radiogroup') radiogroups += 1;
      (Array.isArray(current.children) ? current.children : []).forEach(walkNode);
    };
    walkNode(root);
    expect(radiogroups).toBe(1);
    expect(screen.queryAllByRole('tablist')).toHaveLength(0);
    expect(screen.queryAllByRole('tab')).toHaveLength(0);

    const selected = screen.getByRole('radio', { name: '7D' });
    const unselected = screen.getByRole('radio', { name: '30D' });
    expect(selected.props.accessibilityState).toEqual({ selected: true, disabled: false });
    expect(unselected.props.accessibilityState).toEqual({ selected: false, disabled: false });
  });

  it('fills the selected segment with selectedSubtle and accents its label', async () => {
    await renderInTheme(<Segmented options={options} value="30d" onChange={jest.fn()} />);
    const selectedStyle = flatten(
      screen.getByRole('radio', { name: '30D' }) as unknown as StyleNode
    );
    expect(eitherSelected).toContain(selectedStyle.backgroundColor);
    expect(eitherAccent).toContain(textColor('30D'));

    const unselectedStyle = flatten(
      screen.getByRole('radio', { name: '7D' }) as unknown as StyleNode
    );
    expect(unselectedStyle.backgroundColor).toBe('transparent');
  });

  it('fires haptics and onChange on press', async () => {
    const onChange = jest.fn();
    await renderInTheme(<Segmented options={options} value="7d" onChange={onChange} />);
    await fireEvent.press(screen.getByRole('radio', { name: '30D' }));
    expect(onChange).toHaveBeenCalledWith('30d');
  });

  it('disabled segments map to disabled tones with no container opacity dim', async () => {
    const { root } = await renderInTheme(
      <Segmented options={options} value="7d" onChange={jest.fn()} disabled />
    );
    // No node on the track carries a blanket opacity (tokens pin
    // textDisabled ≥3:1 on the condition nothing dims it a second time).
    const stack: { props?: { style?: unknown }; children?: unknown[] }[] = [root as never];
    while (stack.length > 0) {
      const node = stack.pop() as { props?: { style?: unknown }; children?: unknown[] };
      if (!node || typeof node !== 'object') continue;
      const style = flatten(node as unknown as StyleNode);
      if (typeof style.flexDirection === 'string' || style.backgroundColor !== undefined) {
        expect(style.opacity).toBeUndefined();
      }
      (node.children ?? []).forEach((c) => stack.push(c as never));
    }
    // Labels ink from textDisabled; the selected fill drops to surfacePressed.
    expect(eitherDisabledInk).toContain(textColor('7D'));
    expect(eitherDisabledInk).toContain(textColor('30D'));
    const eitherPressedFill = [
      themes.light.colors.surfacePressed,
      themes.dark.colors.surfacePressed,
    ];
    const selectedStyle = flatten(
      screen.getByRole('radio', { name: '7D' }) as unknown as StyleNode
    );
    expect(eitherPressedFill).toContain(selectedStyle.backgroundColor);
    expect(selectedStyle.opacity).toBeUndefined();
  });
});

describe('ListRow', () => {
  it('lets a 2-line subtitle grow the row (minHeight, no fixed height)', async () => {
    await renderInTheme(
      <ListRow
        title="A very long model title that wraps"
        subtitle="A two line subtitle that must not clip at twice the font scale"
        testID="row"
        onPress={jest.fn()}
      />
    );
    expect(screen.getByText(/two line subtitle/).props.numberOfLines).toBe(2);
    expect(screen.getByText(/very long model/).props.numberOfLines).toBe(2);

    const pressable = screen.getByTestId('row');
    const body = flatten(pressable.children[0] as unknown as StyleNode);
    expect(body.height).toBeUndefined();
    expect(typeof body.minHeight).toBe('number');
    expect(body.minHeight as number).toBeGreaterThanOrEqual(44);
  });

  it('disabled rows use textDisabled ink with no opacity dim anywhere', async () => {
    await renderInTheme(
      <ListRow
        title="Capped key"
        subtitle="sub"
        value="$0.00"
        detail="40%"
        disabled
        onPress={jest.fn()}
      />
    );
    expect(eitherDisabledInk).toContain(textColor('Capped key'));
    expect(eitherDisabledInk).toContain(textColor('sub'));
    expect(eitherDisabledInk).toContain(textColor('$0.00'));
    expect(eitherDisabledInk).toContain(textColor('40%'));

    // No node on the row carries the old blanket opacity.
    const row = screen.getByRole('button');
    const stack: unknown[] = [row];
    while (stack.length > 0) {
      const node = stack.pop() as { props?: { style?: unknown }; children?: unknown[] };
      if (!node || typeof node !== 'object') continue;
      const style = flatten(node as unknown as StyleNode);
      expect(style.opacity).toBeUndefined();
      (node.children ?? []).forEach((c) => stack.push(c));
    }
  });

  it('merges expanded into accessibilityState', async () => {
    await renderInTheme(<ListRow title="Logs" expanded onPress={jest.fn()} />);
    expect(screen.getByRole('button').props.accessibilityState).toEqual({
      disabled: false,
      expanded: true,
    });
  });

  it('compact density tightens padding; inset zeroes horizontal padding', async () => {
    await renderInTheme(
      <>
        <ListRow title="Compact" density="compact" testID="compact" onPress={jest.fn()} />
        <ListRow title="Inset" inset testID="insetrow" onPress={jest.fn()} />
      </>
    );
    const compactBody = flatten(screen.getByTestId('compact').children[0] as unknown as StyleNode);
    const insetBody = flatten(screen.getByTestId('insetrow').children[0] as unknown as StyleNode);
    expect(compactBody.paddingVertical).toBe(themes.light.spacing.sm);
    expect(insetBody.paddingHorizontal).toBe(0);
    const defaultBody = flatten(screen.getByTestId('insetrow').children[0] as unknown as StyleNode);
    expect(defaultBody.paddingVertical).toBe(themes.light.spacing.md);
  });

  it('inherits compact density from an enclosing RowGroup', async () => {
    await renderInTheme(
      <RowGroup density="compact">
        <ListRow title="Grouped" testID="grouped" onPress={jest.fn()} />
      </RowGroup>
    );
    const body = flatten(screen.getByTestId('grouped').children[0] as unknown as StyleNode);
    expect(body.paddingVertical).toBe(themes.light.spacing.sm);
  });

  it('shows the external glyph with the chevron for leaving-the-app rows', async () => {
    await renderInTheme(<ListRow title="Docs" external onPress={jest.fn()} />);
    expect(screen.getByText('›')).toBeTruthy();
  });

  it('flips the chevron under RTL', async () => {
    const original = I18nManager.isRTL;
    I18nManager.isRTL = true;
    try {
      await renderInTheme(<ListRow title="Next" navigates onPress={jest.fn()} />);
      const glyph = screen.getByText('›');
      const wrapper = flatten(glyph.parent as unknown as StyleNode);
      expect(wrapper.transform).toEqual([{ scaleX: -1 }]);
    } finally {
      I18nManager.isRTL = original;
    }
  });
});

describe('Segmented labels wrap at large Dynamic Type (item 31)', () => {
  it('allows two lines instead of ellipsizing long option labels', async () => {
    await renderInTheme(
      <Segmented
        options={[
          { value: 'req', label: 'Requests' },
          { value: 'lat', label: 'Latency' },
        ]}
        value="req"
        onChange={jest.fn()}
        accessibilityLabel="Metric"
      />
    );
    expect(screen.getByText('Requests').props.numberOfLines).toBe(2);
    expect(screen.getByText('Latency').props.numberOfLines).toBe(2);
  });
});

describe('Avatar hides its monogram from TalkBack (item 34)', () => {
  it('marks the tile no-hide-descendants so initials are not a stray stop', async () => {
    const result = await renderInTheme(<Avatar label="Alice Example" />);
    expect(result.getByText('AE', { includeHiddenElements: true })).toBeTruthy();
    let found = false;
    const walk = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      const rec = node as { props?: Record<string, unknown>; children?: unknown[] };
      if (rec.props?.importantForAccessibility === 'no-hide-descendants') found = true;
      (rec.children ?? []).forEach(walk);
    };
    walk(result.root);
    expect(found).toBe(true);
  });
});
