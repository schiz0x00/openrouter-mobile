/**
 * GroupedList contracts (W1-5):
 *   - RowGroup is one surface+border+radius container; dividers sit strictly
 *     between children — never after the last. Its outline defaults to the
 *     plain `border` token; `borderTone="borderStrong"` selects the strong
 *     token for sheet-contained groups (on the Sheet's elevated ground the
 *     plain border is ~1.03:1 in dark — effectively no outline).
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

/** The inner clipping surface's children (rows/dividers), past the outer wrapper. */
function innerChildren(outer: { children: unknown[] }): unknown[] {
  return (outer.children[0] as { children: unknown[] }).children;
}

const eitherSeparator = [themes.light.colors.separator, themes.dark.colors.separator];
const eitherSurface = [themes.light.colors.surface, themes.dark.colors.surface];
const eitherBorder = [themes.light.colors.border, themes.dark.colors.border];
const eitherBorderStrong = [themes.light.colors.borderStrong, themes.dark.colors.borderStrong];

describe('RowGroup', () => {
  it('wraps rows in a surface/border/radius container', async () => {
    await renderInTheme(
      <RowGroup testID="group">
        <RNText>One</RNText>
        <RNText>Two</RNText>
      </RowGroup>
    );
    // testID rides the outer (elevation) wrapper; the surface/border/radius/
    // clipping style is its single inner child.
    const outer = screen.getByTestId('group');
    expect(outer.children).toHaveLength(1);
    const style = flatten(outer.children[0] as never);
    expect(eitherSurface).toContain(style.backgroundColor);
    expect(eitherBorder).toContain(style.borderColor);
    expect(style.borderWidth).toBe(themes.light.hairline);
    expect(style.borderRadius).toBe(themes.light.radius.md);
    expect(style.overflow).toBe('hidden');
  });

  it('defaults to the plain border token — the global default is unchanged', async () => {
    await renderInTheme(
      <RowGroup testID="group">
        <RNText>One</RNText>
      </RowGroup>
    );
    const style = flatten(screen.getByTestId('group').children[0] as never);
    expect(eitherBorder).toContain(style.borderColor);
    // The strong token is a different value under either scheme, so this
    // also proves the default did not silently become the strong outline.
    expect(eitherBorderStrong).not.toContain(style.borderColor);
  });

  it('borderTone="borderStrong" outlines the group in the strong token (sheet-contained groups)', async () => {
    await renderInTheme(
      <RowGroup testID="group" borderTone="borderStrong">
        <RNText>One</RNText>
      </RowGroup>
    );
    const style = flatten(screen.getByTestId('group').children[0] as never);
    expect(eitherBorderStrong).toContain(style.borderColor);
    expect(eitherBorder).not.toContain(style.borderColor);
  });

  it('carries card elevation and the caller style on the outer wrapper, unclipped', async () => {
    await renderInTheme(
      <RowGroup testID="group" style={{ marginTop: 7 }}>
        <RNText>One</RNText>
      </RowGroup>
    );
    const outerStyle = flatten(screen.getByTestId('group'));
    // Either theme's card elevation (light shadow / dark no-op zeros) rides
    // the outer view, and the caller's style lands there too…
    expect([themes.light.elevation.card.elevation, themes.dark.elevation.card.elevation]).toContain(
      outerStyle.elevation
    );
    expect([
      themes.light.elevation.card.shadowOpacity,
      themes.dark.elevation.card.shadowOpacity,
    ]).toContain(outerStyle.shadowOpacity);
    expect([
      themes.light.elevation.card.shadowRadius,
      themes.dark.elevation.card.shadowRadius,
    ]).toContain(outerStyle.shadowRadius);
    expect(outerStyle.marginTop).toBe(7);
    // The outer wrapper carries the card radius too: elevation (and the
    // light-theme shadow) is cast from its bounds, so a square-cornered
    // wrapper would peek into the inner surface's rounded cut-outs as a
    // square halo. The radius sits before the caller style above, so this
    // default holds unless the caller overrides it.
    expect(outerStyle.borderRadius).toBe(themes.light.radius.md);
    // …while the overflow that would clip that shadow stays on the inner
    // surface, never on the elevation-carrying outer view.
    expect(outerStyle.overflow).not.toBe('hidden');
    const innerStyle = flatten(screen.getByTestId('group').children[0] as never);
    expect(innerStyle.overflow).toBe('hidden');
    expect(innerStyle.marginTop).toBeUndefined();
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
    // Children of the inner clipping surface alternate row/divider; the
    // last must be a row.
    const kinds = innerChildren(group).map((child) => {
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
    // Outer wrapper holds exactly the inner surface, which holds the one row.
    expect(screen.getByTestId('group').children).toHaveLength(1);
    expect(innerChildren(screen.getByTestId('group'))).toHaveLength(1);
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
    const divider = innerChildren(screen.getByTestId('group'))[1] as never;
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

  it('is memoized, so RowGroup re-renders with no props do not re-execute every divider', async () => {
    // `RowGroup` mints a fresh `<RowDivider/>` per row pair inside `.map`
    // (the compiler cannot cache elements there) and passes no props, so
    // the memo's shallow compare is what stops every parent re-render —
    // poll flips, whole-screen Settings updates — from re-running each
    // divider's theme/density hooks on a low-end JS thread.
    expect((RowDivider as unknown as { $$typeof?: symbol }).$$typeof).toBe(
      Symbol.for('react.memo')
    );
  });

  it('still follows density context through the memo (context bypasses the bailout)', async () => {
    const group = (density: 'comfortable' | 'compact') => (
      <ThemeProvider>
        <RowGroup density={density} testID="group">
          <RNText>One</RNText>
          <RNText>Two</RNText>
        </RowGroup>
      </ThemeProvider>
    );
    const { rerender } = await render(group('compact'));
    const dividerStyle = () => flatten(innerChildren(screen.getByTestId('group'))[1] as never);
    expect(dividerStyle().marginStart).toBe(themes.light.spacing.md);

    await rerender(group('comfortable'));
    expect(dividerStyle().marginStart).toBe(themes.light.spacing.lg);
  });
});
