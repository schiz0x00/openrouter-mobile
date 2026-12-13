/**
 * GroupedList contracts (W1-5):
 *   - RowGroup is one surface+border+radius container; dividers sit strictly
 *     between children — never after the last.
 *   - RowDivider is a theme.hairline separator in the separator token, inset
 *     to the text column (lg comfortable / md compact).
 *   - Compact density context tightens descendant ListRows (see Controls).
 */

import { render, screen } from '@testing-library/react-native';
import React from 'react';
import { StyleSheet, Text as RNText } from 'react-native';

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
});

describe('RowDivider', () => {
  it('is a hairline in the separator token, inset to the lg text column by default', async () => {
    await renderInTheme(<RowDivider testID="rule" />);
    const style = flatten(screen.getByTestId('rule', { includeHiddenElements: true }));
    expect(style.height).toBe(themes.light.hairline);
    expect(eitherSeparator).toContain(style.backgroundColor);
    expect(style.marginLeft).toBe(themes.light.spacing.lg);
  });

  it('insets tighter (md) inside a compact group', async () => {
    await renderInTheme(
      <RowGroup density="compact" testID="group">
        <RNText>One</RNText>
        <RNText>Two</RNText>
      </RowGroup>
    );
    const divider = screen.getByTestId('group').children[1] as never;
    expect(flatten(divider).marginLeft).toBe(themes.light.spacing.md);
  });

  it('honours an explicit inset override', async () => {
    await renderInTheme(<RowDivider inset={themes.light.spacing.xl} testID="rule" />);
    expect(flatten(screen.getByTestId('rule', { includeHiddenElements: true })).marginLeft).toBe(
      themes.light.spacing.xl
    );
  });
});
