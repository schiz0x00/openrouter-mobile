/**
 * Text tabular contract:
 *   - a style's token `tabular` flag applies by default (`mono` is tabular);
 *   - an explicit `tabular={false}` opts out even on a tabular-by-default
 *     style — the prop must not be OR-ed over by the token.
 */

import { render, screen } from '@testing-library/react-native';
import React from 'react';
import { StyleSheet } from 'react-native';

import { ThemeProvider } from '@/theme/ThemeProvider';

import { Text } from '../Text';

function renderInTheme(element: React.ReactElement) {
  return render(<ThemeProvider>{element}</ThemeProvider>);
}

function flatStyleOf(node: { props: { style?: unknown } }): Record<string, unknown> {
  return (StyleSheet.flatten(node.props.style as never) ?? {}) as Record<string, unknown>;
}

describe('Text tabular', () => {
  it('mono is tabular by default', async () => {
    await renderInTheme(<Text variant="mono">abc123</Text>);
    expect(flatStyleOf(screen.getByText('abc123')).fontVariant).toEqual(['tabular-nums']);
  });

  it('explicit tabular={false} turns tabular figures off on mono', async () => {
    await renderInTheme(
      <Text variant="mono" tabular={false}>
        abc123
      </Text>
    );
    expect(flatStyleOf(screen.getByText('abc123')).fontVariant).toBeUndefined();
  });

  it('explicit tabular opts a proportional style in', async () => {
    await renderInTheme(<Text tabular>123</Text>);
    expect(flatStyleOf(screen.getByText('123')).fontVariant).toEqual(['tabular-nums']);
  });
});
