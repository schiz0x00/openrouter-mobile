/**
 * Surface contracts.
 *
 * `Surface` is the primitive every card, well and sheet is built from, but
 * since the liquid-glass material was removed (Wave 1) it had no dedicated
 * suite — its level backgrounds and bordered-default logic were asserted
 * nowhere, so a broken `sunken`/`elevated` branch or an inverted border
 * default passed the whole suite while every screen quietly restyled.
 * Screen suites mock at the API boundary, not at primitives, so this is the
 * only place the level → token mapping is pinned.
 */

import { render, screen } from '@testing-library/react-native';
import React, { useContext } from 'react';
import { StyleSheet, Text as RNText } from 'react-native';

import { themes, type Theme } from '@/theme/tokens';
import { ThemeProvider } from '@/theme/ThemeProvider';

import { Surface, SurfaceLevelContext, type SurfaceLevel } from '../Surface';

async function renderSurface(element: React.ReactElement) {
  return render(<ThemeProvider>{element}</ThemeProvider>);
}

function flatten(node: { props: { style?: unknown } }): Record<string, unknown> {
  return (StyleSheet.flatten(node.props.style as never) ?? {}) as Record<string, unknown>;
}

/** The token's value in either theme, so the pin is about the mapping, not the palette. */
function either(pick: (theme: Theme) => string): string[] {
  return [pick(themes.light), pick(themes.dark)];
}

async function surfaceStyle(element: React.ReactElement): Promise<Record<string, unknown>> {
  await renderSurface(element);
  return flatten(screen.getByTestId('surface'));
}

describe('Surface levels', () => {
  it.each<[SurfaceLevel, (theme: Theme) => string]>([
    ['sunken', (theme) => theme.colors.surfaceSunken],
    ['base', (theme) => theme.colors.surface],
    ['elevated', (theme) => theme.colors.surfaceElevated],
  ])('renders level %s in its background token', async (level, pick) => {
    const style = await surfaceStyle(
      <Surface level={level} testID="surface">
        <RNText>Content</RNText>
      </Surface>
    );
    expect(either(pick)).toContain(style.backgroundColor);
  });

  it('renders plain as transparent', async () => {
    const style = await surfaceStyle(
      <Surface level="plain" testID="surface">
        <RNText>Content</RNText>
      </Surface>
    );
    expect(style.backgroundColor).toBe('transparent');
  });

  it('defaults to the base level', async () => {
    const style = await surfaceStyle(
      <Surface testID="surface">
        <RNText>Content</RNText>
      </Surface>
    );
    expect(either((theme) => theme.colors.surface)).toContain(style.backgroundColor);
    expect(style.borderWidth).toBe(themes.light.hairline);
  });
});

describe('Surface borders', () => {
  it.each<SurfaceLevel>(['base', 'elevated'])('borders %s by default', async (level) => {
    const style = await surfaceStyle(
      <Surface level={level} testID="surface">
        <RNText>Content</RNText>
      </Surface>
    );
    expect(style.borderWidth).toBe(themes.light.hairline);
  });

  it.each<SurfaceLevel>(['sunken', 'plain'])('does not border %s by default', async (level) => {
    const style = await surfaceStyle(
      <Surface level={level} testID="surface">
        <RNText>Content</RNText>
      </Surface>
    );
    expect(style.borderWidth).toBeUndefined();
  });

  it('separates base with the plain border token and elevated with the lifted one', async () => {
    const base = await surfaceStyle(
      <Surface level="base" testID="surface">
        <RNText>Content</RNText>
      </Surface>
    );
    expect(either((theme) => theme.colors.border)).toContain(base.borderColor);

    const elevated = await surfaceStyle(
      <Surface level="elevated" testID="surface">
        <RNText>Content</RNText>
      </Surface>
    );
    expect(either((theme) => theme.colors.borderElevated)).toContain(elevated.borderColor);
  });

  it('separates a bordered sunken well with borderStrong, not the plain border', async () => {
    // Sunken vs the page ground is ~1.02:1 (dark) / ~1.07:1 (light), so the
    // plain border hairline leaves a bordered sunken card reading as loose
    // text; every other sunken well (States discs, BYOK wells) pairs
    // borderStrong with its fill. Surface owns that pairing now, so a
    // `bordered` sunken site needs no per-site override.
    const sunken = await surfaceStyle(
      <Surface level="sunken" bordered testID="surface">
        <RNText>Content</RNText>
      </Surface>
    );
    expect(sunken.borderWidth).toBe(themes.light.hairline);
    expect(either((theme) => theme.colors.borderStrong)).toContain(sunken.borderColor);
    expect(either((theme) => theme.colors.border)).not.toContain(sunken.borderColor);
  });

  it('honours an explicit bordered override in both directions', async () => {
    const borderedSunken = await surfaceStyle(
      <Surface level="sunken" bordered testID="surface">
        <RNText>Content</RNText>
      </Surface>
    );
    expect(borderedSunken.borderWidth).toBe(themes.light.hairline);
    expect(either((theme) => theme.colors.borderStrong)).toContain(borderedSunken.borderColor);

    const borderlessBase = await surfaceStyle(
      <Surface level="base" bordered={false} testID="surface">
        <RNText>Content</RNText>
      </Surface>
    );
    expect(borderlessBase.borderWidth).toBeUndefined();
    expect(borderlessBase.borderColor).toBeUndefined();
  });
});

describe('Surface elevation', () => {
  const eitherElevation = (pick: (theme: Theme) => number): number[] => [
    pick(themes.light),
    pick(themes.dark),
  ];

  it('spreads the card elevation on base surfaces', async () => {
    // Light cards are white on a near-white ground (1.02:1): without the
    // card shadow a base surface separated by its hairline alone. Dark
    // elevation is all zeros, so either theme's card values pin the mapping.
    const style = await surfaceStyle(
      <Surface level="base" testID="surface">
        <RNText>Content</RNText>
      </Surface>
    );
    expect(eitherElevation((theme) => theme.elevation.card.shadowRadius)).toContain(
      style.shadowRadius
    );
    expect(eitherElevation((theme) => theme.elevation.card.elevation)).toContain(style.elevation);
  });

  it('spreads the elevated elevation on elevated surfaces', async () => {
    const style = await surfaceStyle(
      <Surface level="elevated" testID="surface">
        <RNText>Content</RNText>
      </Surface>
    );
    expect(eitherElevation((theme) => theme.elevation.elevated.shadowRadius)).toContain(
      style.shadowRadius
    );
    expect(eitherElevation((theme) => theme.elevation.elevated.elevation)).toContain(
      style.elevation
    );
  });

  it.each<SurfaceLevel>(['sunken', 'plain'])(
    'carries no elevation on %s surfaces',
    async (level) => {
      const style = await surfaceStyle(
        <Surface level={level} testID="surface">
          <RNText>Content</RNText>
        </Surface>
      );
      expect(style.shadowRadius).toBeUndefined();
      expect(style.elevation).toBeUndefined();
    }
  );
});

describe('Surface level context', () => {
  function LevelReader() {
    const level = useContext(SurfaceLevelContext);
    return <RNText testID="surface-level">{level ?? 'none'}</RNText>;
  }

  it('provides sunken to descendants of a sunken surface', async () => {
    await renderSurface(
      <Surface level="sunken">
        <LevelReader />
      </Surface>
    );
    expect(screen.getByTestId('surface-level').props.children).toBe('sunken');
  });

  it('provides base to descendants of a base surface', async () => {
    await renderSurface(
      <Surface level="base">
        <LevelReader />
      </Surface>
    );
    expect(screen.getByTestId('surface-level').props.children).toBe('base');
  });

  it('resets at a nested surface instead of leaking the outer sunken level', async () => {
    // A base card inside a sunken well must press its rows with the base
    // fill, not the sunken one: every Surface provides its own level.
    await renderSurface(
      <Surface level="sunken">
        <Surface level="base">
          <LevelReader />
        </Surface>
      </Surface>
    );
    expect(screen.getByTestId('surface-level').props.children).toBe('base');
  });

  it('reads none with no enclosing surface', async () => {
    await renderSurface(<LevelReader />);
    expect(screen.getByTestId('surface-level').props.children).toBe('none');
  });
});

describe('Surface radius and padding', () => {
  it('defaults the radius to the md token', async () => {
    const style = await surfaceStyle(
      <Surface testID="surface">
        <RNText>Content</RNText>
      </Surface>
    );
    expect(style.borderRadius).toBe(themes.light.radius.md);
  });

  it('honours an explicit radius and padding', async () => {
    const style = await surfaceStyle(
      <Surface radius={7} padding={9} testID="surface">
        <RNText>Content</RNText>
      </Surface>
    );
    expect(style.borderRadius).toBe(7);
    expect(style.padding).toBe(9);
  });
});
