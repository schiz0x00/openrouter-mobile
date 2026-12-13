/**
 * GroupedList contracts (W1-5):
 *   - RowGroup is one surface+border+radius container; dividers sit strictly
 *     between children — never after the last.
 *   - RowDivider is a theme.hairline separator in the separator token, inset
 *     to the text column (lg comfortable / md compact).
 *   - Compact density context tightens descendant ListRows (see Controls).
 */

import { fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { I18nManager, Pressable, StyleSheet, Text as RNText } from 'react-native';

import { themes } from '@/theme/tokens';
import { ThemeProvider } from '@/theme/ThemeProvider';

import { RowDivider, RowGroup } from '../GroupedList';

function renderInTheme(element: React.ReactElement) {
  return render(<ThemeProvider>{element}</ThemeProvider>);
}

function flatten(node: { props: { style?: unknown } }): Record<string, unknown> {
  return (StyleSheet.flatten(node.props.style as never) ?? {}) as Record<string, unknown>;
}

const eitherSeparator = [themes.light.colors.separator, themes.dark.colors.separator];
const eitherSurface = [themes.light.colors.surface, themes.dark.colors.surface];
const eitherBorder = [themes.light.colors.border, themes.dark.colors.border];

describe('RowGroup', () => {
  it('wraps rows in a surface/border/radius container', async () => {
    await renderInTheme(
      <RowGroup testID="group">
        <RNText>One</RNText>
        <RNText>Two</RNText>
      </RowGroup>
    );
    const style = flatten(screen.getByTestId('group'));
    expect(eitherSurface).toContain(style.backgroundColor);
    expect(eitherBorder).toContain(style.borderColor);
    expect(style.borderWidth).toBe(themes.light.hairline);
    expect(style.borderRadius).toBe(themes.light.radius.md);
  });

  it('puts dividers between children only — never after the last', async () => {
    await renderInTheme(
      <RowGroup testID="group">
        <RNText>One</RNText>
        <RNText>Two</RNText>
        <RNText>Three</RNText>
      </RowGroup>
    );
    const group = screen.getByTestId('group');
    // Children of the container alternate row/divider; the last must be a row.
    const kinds = group.children.map((child) => {
      const style = flatten(child as never);
      return style.height === themes.light.hairline ? 'divider' : 'row';
    });
    expect(kinds).toEqual(['row', 'divider', 'row', 'divider', 'row']);
  });

  it('a single row gets no divider at all', async () => {
    await renderInTheme(
      <RowGroup testID="group">
        <RNText>Only</RNText>
      </RowGroup>
    );
    expect(screen.getByTestId('group').children).toHaveLength(1);
  });

  it('preserves child keys so stateful rows keep their state on reorder', async () => {
    function StatefulRow({ label }: { label: string }) {
      const [count, setCount] = React.useState(0);
      return (
        <Pressable onPress={() => setCount((value) => value + 1)}>
          <RNText>{`${label}:${count}`}</RNText>
        </Pressable>
      );
    }
    const group = (order: string[]) => (
      <ThemeProvider>
        <RowGroup testID="group">
          {order.map((label) => (
            <StatefulRow key={label} label={label} />
          ))}
        </RowGroup>
      </ThemeProvider>
    );
    const { rerender } = await render(group(['a', 'b']));
    await fireEvent.press(screen.getByText('a:0'));
    expect(screen.getByText('a:1')).toBeTruthy();

    await rerender(group(['b', 'a']));
    // State follows the key, not the position: `a` keeps its count at its
    // new index, and `b` does not inherit it.
    expect(screen.getByText('a:1')).toBeTruthy();
    expect(screen.getByText('b:0')).toBeTruthy();
  });
});

describe('RowDivider', () => {
  it('is a hairline in the separator token, inset to the lg text column by default', async () => {
    await renderInTheme(<RowDivider testID="rule" />);
    const style = flatten(screen.getByTestId('rule', { includeHiddenElements: true }));
    expect(style.height).toBe(themes.light.hairline);
    expect(eitherSeparator).toContain(style.backgroundColor);
    expect(style.marginStart).toBe(themes.light.spacing.lg);
  });

  it('insets tighter (md) inside a compact group', async () => {
    await renderInTheme(
      <RowGroup density="compact" testID="group">
        <RNText>One</RNText>
        <RNText>Two</RNText>
      </RowGroup>
    );
    const divider = screen.getByTestId('group').children[1] as never;
    expect(flatten(divider).marginStart).toBe(themes.light.spacing.md);
  });

  it('insets from the logical start even in RTL (never physical marginLeft)', async () => {
    const original = I18nManager.isRTL;
    I18nManager.isRTL = true;
    try {
      await renderInTheme(<RowDivider testID="rule" />);
      const style = flatten(screen.getByTestId('rule', { includeHiddenElements: true }));
      expect(style.marginStart).toBe(themes.light.spacing.lg);
      expect(style.marginLeft).toBeUndefined();
    } finally {
      I18nManager.isRTL = original;
    }
  });

  it('honours an explicit inset override', async () => {
    await renderInTheme(<RowDivider inset={themes.light.spacing.xl} testID="rule" />);
    expect(flatten(screen.getByTestId('rule', { includeHiddenElements: true })).marginStart).toBe(
      themes.light.spacing.xl
    );
  });
});
