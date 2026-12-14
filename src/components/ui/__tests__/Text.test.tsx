/**
 * Text tabular contract:
 *   - a style's token `tabular` flag applies by default (`mono` is tabular);
 *   - an explicit `tabular={false}` opts out even on a tabular-by-default
 *     style — the prop must not be OR-ed over by the token.
 */

import { render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { AccessibilityInfo, Platform, StyleSheet } from 'react-native';

import { resetAccessibilityPreferencesForTests, ThemeProvider } from '@/theme/ThemeProvider';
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

/**
 * The base style is cached per theme: two nodes with the same
 * variant/tone/tabular share one object by reference (the render path builds
 * it once, however many leaves a parent re-render touches), while a different
 * tone builds its own. Reverting to an inline object per node would silently
 * keep every value assertion above green — only identity pins the cache.
 */
describe('Text base-style cache', () => {
  it('shares one base style object across nodes with the same variant/tone/tabular', async () => {
    await renderInTheme(
      <>
        <Text variant="caption" tone="secondary">
          first
        </Text>
        <Text variant="caption" tone="secondary">
          second
        </Text>
        <Text variant="caption" tone="primary">
          third
        </Text>
      </>
    );
    const styleOf = (text: string) => screen.getByText(text).props.style as unknown[];
    const first = styleOf('first')[0];
    expect(styleOf('second')[0]).toBe(first);
    expect(styleOf('third')[0]).not.toBe(first);
  });
});

/**
 * iOS Bold Text: RN applies no bold trait to custom-sized text, so `Text`
 * bumps token weights while the OS setting is on (400→600, 500→700,
 * 600→700) and leaves them untouched while it is off. The bump lives in
 * `Text`, not the tokens, so token metrics stay OS-independent for raw
 * `RNText` borrowers. The mock is installed before
 * `resetAccessibilityPreferencesForTests()` (the AccessibilityPreferences
 * suite's pattern): the seam arms its fresh read eagerly, capturing the
 * mock, and `afterEach` below restores mocks and re-arms the preset reads
 * so the module-level bold cache cannot leak `true` into later tests.
 */
describe('Text iOS Bold Text weights', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    resetAccessibilityPreferencesForTests();
  });

  function mockBoldText(enabled: boolean): void {
    jest.spyOn(AccessibilityInfo, 'isBoldTextEnabled').mockResolvedValue(enabled);
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
    resetAccessibilityPreferencesForTests();
  }

  function baseWeightOf(text: string): unknown {
    const style = screen.getByText(text).props.style as unknown[];
    return (style[0] as { fontWeight?: unknown }).fontWeight;
  }

  async function renderWeights() {
    await renderInTheme(
      <>
        <Text variant="body">bold body</Text>
        <Text variant="caption">bold caption</Text>
        <Text variant="bodyStrong">bold strong</Text>
      </>
    );
  }

  it('bumps base fontWeights 400→600, 500→700 and 600→700 when Bold Text is on', async () => {
    mockBoldText(true);
    await renderWeights();
    await waitFor(() => expect(baseWeightOf('bold body')).toBe('600'));
    expect(baseWeightOf('bold caption')).toBe('700');
    expect(baseWeightOf('bold strong')).toBe('700');
  });

  it('leaves token fontWeights untouched when Bold Text is off', async () => {
    mockBoldText(false);
    await renderWeights();
    await waitFor(() => expect(baseWeightOf('bold body')).toBe('400'));
    expect(baseWeightOf('bold caption')).toBe('500');
    expect(baseWeightOf('bold strong')).toBe('600');
  });
});
