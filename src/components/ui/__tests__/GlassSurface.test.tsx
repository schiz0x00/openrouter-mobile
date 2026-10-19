/**
 * `GlassSurface`'s fallback branch.
 *
 * Jest resolves the iOS build of `expo-glass-effect` (the RN preset's platform
 * is `ios`) and its native module answers truthy in a test, so the glass branch
 * is what runs by default here — and that is the branch that already worked.
 * The gate is forced shut below so these tests exercise the fallback, which is
 * what every other platform gets and which had drifted from the glass one:
 *
 *   - `padding` landed on the outer surface *and* on the wrapper inside it, so
 *     an inset that was 16 on iOS was 32 everywhere else.
 *   - `tint` was painted by an empty view with no size, which is to say it was
 *     never painted at all.
 */

import { StyleSheet } from 'react-native';
import React from 'react';

import { renderScreen } from '../../../testing/screen';
import { GlassSurface } from '../GlassSurface';

jest.mock('expo-glass-effect', () => ({
  ...jest.requireActual('expo-glass-effect'),
  isLiquidGlassAvailable: () => false,
}));

type Flat = Record<string, unknown>;

/** Every host node in the rendered tree, with its style flattened. */
function styledNodes(result: Awaited<ReturnType<typeof renderScreen>>) {
  const root = result.root;
  if (root === null) throw new Error('GlassSurface did not commit a tree');
  return root
    .queryAll(() => true)
    .map((node) => ({
      type: node.type,
      // `pointerEvents` is a prop on RN's `View`, not part of its style.
      pointerEvents: node.props.pointerEvents as unknown,
      style: StyleSheet.flatten(node.props.style) as Flat,
    }))
    .filter((node) => node.style !== undefined && node.style !== null);
}

/** Guards the two tests below against silently running the glass branch. */
function expectFallback(result: Awaited<ReturnType<typeof renderScreen>>) {
  const types = styledNodes(result).map((node) => node.type);
  expect(types.some((type) => type.includes('GlassEffect'))).toBe(false);
  expect(types.some((type) => type.includes('Blur'))).toBe(true);
}

describe('GlassSurface (fallback branch)', () => {
  it('insets its content exactly once', async () => {
    const result = await renderScreen(
      <GlassSurface padding={16}>
        <React.Fragment />
      </GlassSurface>
    );
    expectFallback(result);

    const padded = styledNodes(result).filter((node) => node.style.padding === 16);
    expect(padded).toHaveLength(1);
  });

  it('paints the tint over the blur instead of into a zero-sized view', async () => {
    const result = await renderScreen(
      <GlassSurface tint="#FF0000">
        <React.Fragment />
      </GlassSurface>
    );
    expectFallback(result);

    const tinted = styledNodes(result).filter((node) => node.style.backgroundColor === '#FF0000');
    expect(tinted).toHaveLength(1);
    // Absolutely positioned is the difference between an overlay and a view
    // that measures 0×0 and shows nothing.
    expect(tinted[0]?.style.position).toBe('absolute');
    expect(tinted[0]?.pointerEvents).toBe('none');
  });

  it('keeps the hairline edge on the material', async () => {
    const result = await renderScreen(
      <GlassSurface padding={16}>
        <React.Fragment />
      </GlassSurface>
    );

    const bordered = styledNodes(result).filter((node) => node.style.borderWidth === 0.5);
    expect(bordered.length).toBeGreaterThan(0);
  });
});
