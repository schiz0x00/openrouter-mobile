/**
 * Text tabular contract:
 *   - a style's token `tabular` flag applies by default (`mono` is tabular);
 *   - an explicit `tabular={false}` opts out even on a tabular-by-default
 *     style — the prop must not be OR-ed over by the token.
 */

import { render, screen } from '@testing-library/react-native';
import React from 'react';
import { Platform, StyleSheet } from 'react-native';

import { ThemeProvider } from '@/theme/ThemeProvider';
import { darkTheme, lightTheme } from '@/theme/tokens';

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

/**
 * The rendered-style contract beyond tabular figures.
 *
 * The token suite pins that `TypeScale.mono` *carries* a `fontFamily`; these
 * assert that `Text` actually *applies* it (and the tone → colour map, and
 * the overline transform). Deleting the `fontFamily` entry from `Text`'s
 * style passed the whole suite while every `variant="mono"` ID and key line
 * silently rendered in the proportional system font again — the token was
 * intact, the rendering was not.
 */
describe('Text family, tone and overline', () => {
  it('applies the mono token family to variant="mono"', async () => {
    await renderInTheme(<Text variant="mono">sk-or-v1-abc</Text>);
    expect(flatStyleOf(screen.getByText('sk-or-v1-abc')).fontFamily).toBe(
      Platform.select({ ios: 'Menlo', default: 'monospace' })
    );
  });

  it('applies no family to a proportional style', async () => {
    await renderInTheme(<Text>prose</Text>);
    expect(flatStyleOf(screen.getByText('prose')).fontFamily).toBeUndefined();
  });

  it('maps tone="accent" to the theme accent colour', async () => {
    await renderInTheme(<Text tone="accent">accented</Text>);
    expect([darkTheme.colors.accent, lightTheme.colors.accent]).toContain(
      flatStyleOf(screen.getByText('accented')).color
    );
  });

  it('maps tone="danger" to the theme danger colour, not the accent', async () => {
    await renderInTheme(<Text tone="danger">dangerous</Text>);
    const color = flatStyleOf(screen.getByText('dangerous')).color;
    expect([darkTheme.colors.danger, lightTheme.colors.danger]).toContain(color);
    expect([darkTheme.colors.accent, lightTheme.colors.accent]).not.toContain(color);
  });

  it('uppercases variant="overline"', async () => {
    await renderInTheme(<Text variant="overline">requires a management key</Text>);
    expect(flatStyleOf(screen.getByText('requires a management key')).textTransform).toBe(
      'uppercase'
    );
  });
});
