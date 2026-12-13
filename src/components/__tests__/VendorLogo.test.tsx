/**
 * VendorLogo's hoisting and recycling contracts (performance#6/#8,
 * design-system#15):
 *
 *   - a caller-supplied `icons` map is used WITHOUT subscribing to the
 *     provider-icons query (one map build per list, not per logo);
 *   - without the prop the subscribing fallback still serves the logo;
 *   - the image carries `recyclingKey={uri}` for cell reuse;
 *   - initials sit behind the image while it loads, and scale with `size`;
 *   - the tile chrome is the dark muted ground, but the glyph sits on a
 *     fixed white inner plate in both themes, so black-on-transparent
 *     marks (OpenAI, Anthropic) cannot vanish on the dark tile.
 */

import type { RenderResult } from '@testing-library/react-native';
import { act, fireEvent } from '@testing-library/react-native';
import React from 'react';

import { useProviderIcons } from '../../hooks/queries';
import { vendorLogoCandidates } from '../../lib/catalog/vendorLogos';
import { themes } from '../../theme/tokens';
import { renderScreen } from '../../testing/screen';
import { VendorLogo } from '../VendorLogo';

// The subscribing hook is rigged to explode by default: a logo handed an
// `icons` map must never call it. The fallback test re-arms it explicitly.
jest.mock('../../hooks/queries', () => ({
  useProviderIcons: jest.fn(() => {
    throw new Error('VendorLogo subscribed despite a provided icons map');
  }),
}));

const mockedUseProviderIcons = useProviderIcons as jest.MockedFunction<typeof useProviderIcons>;

/** Every host node in the tree. */
function allHosts(result: RenderResult): { type: unknown; props: Record<string, unknown> }[] {
  const found: { type: unknown; props: Record<string, unknown> }[] = [];
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    const host = node as { type: unknown; props: Record<string, unknown>; children: unknown[] };
    found.push(host);
    for (const child of host.children ?? []) walk(child);
  };
  if (result.root) walk(result.root);
  return found;
}

/** Flatten a (possibly nested-array) style prop into one object. */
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

/** The host node(s) carrying a given prop value (the expo-image here). */
function nodesWithProp(result: RenderResult, prop: string, value: unknown) {
  return allHosts(result).filter((node) => node.props[prop] === value);
}

beforeEach(() => {
  mockedUseProviderIcons.mockImplementation(() => {
    throw new Error('VendorLogo subscribed despite a provided icons map');
  });
});

afterEach(() => {
  jest.clearAllMocks();
});

describe('VendorLogo with a hoisted icons map', () => {
  it('never subscribes when `icons` is provided (performance#6)', async () => {
    // The mocked hook throws if called, so a successful render with the
    // initials shown is itself the proof; assert the call count too.
    const result = await renderScreen(<VendorLogo vendor="zzz-unknown" icons={{}} />);

    expect(mockedUseProviderIcons).not.toHaveBeenCalled();
    expect(result.getByText('ZU', { includeHiddenElements: true })).toBeTruthy();
  });

  it('resolves the mark from the provided map and stamps recyclingKey (performance#8)', async () => {
    const uri = 'https://openrouter.ai/images/icons/OpenAI.svg';
    const result = await renderScreen(
      <VendorLogo vendor="openai" icons={{ openai: 'OpenAI.svg' }} />
    );

    const expected = vendorLogoCandidates('openai', { openai: 'OpenAI.svg' }, 'author')[0];
    expect(expected).toContain('OpenAI.svg');
    expect(nodesWithProp(result, 'recyclingKey', expected)).toHaveLength(1);
    expect(uri).toContain('OpenAI.svg');
  });

  it('shows initials behind the image while it loads, on a dark muted tile', async () => {
    const result = await renderScreen(<VendorLogo vendor="openai" size={48} icons={{}} />);

    // Loading state: initials are in the tree behind the (not yet loaded) image.
    expect(result.getByText('O', { includeHiddenElements: true })).toBeTruthy();
    expect(allHosts(result).some((node) => typeof node.props.recyclingKey === 'string')).toBe(true);

    // The tile ground/border are the theme's elevated pair (surfaceElevated +
    // borderStrong) — token-driven muted tile in either theme, not the old
    // hardcoded pure-white TILE constant. (In light theme surfaceElevated
    // happens to be white; the pair match is what pins the token choice.)
    const tile = allHosts(result)
      .map((node) => flattenStyle(node.props.style))
      .find(
        (style) => style.width === 48 && style.height === 48 && style.borderRadius !== undefined
      );
    expect(tile).toBeTruthy();
    const pair = Object.values(themes).some(
      (theme) =>
        tile?.backgroundColor === theme.colors.surfaceElevated &&
        tile?.borderColor === theme.colors.borderStrong
    );
    expect(pair).toBe(true);
  });

  it('puts a fixed white plate behind the glyph in both themes, with dark-ink initials on it', async () => {
    const result = await renderScreen(<VendorLogo vendor="openai" size={48} icons={{}} />);

    // The white inner plate: 48 − inset(8) = 40pt, centred inside the dark
    // tile chrome, present behind the (transparent, black) mark.
    const plate = allHosts(result)
      .map((node) => flattenStyle(node.props.style))
      .find(
        (style) =>
          style.backgroundColor === '#FFFFFF' && style.position === 'absolute' && style.width === 40
      );
    expect(plate).toBeTruthy();
    expect(plate?.width).toBe(40);
    expect(plate?.height).toBe(40);

    // Initials on the plate are set in the plate's fixed dark ink, readable
    // on white in both themes (never the theme secondary tone).
    const initials = result.getByText('O', { includeHiddenElements: true });
    expect(flattenStyle(initials.props.style).color).toBe('#09090B');
  });

  it('scales the initials with size, capped (caption at 36, title2 at 48)', async () => {
    const small = await renderScreen(<VendorLogo vendor="openai" size={36} icons={{}} />);
    const smallText = small.getByText('O', { includeHiddenElements: true });
    const smallStyle = flattenStyle(smallText.props.style);
    expect(smallStyle.fontSize).toBe(13);

    const large = await renderScreen(<VendorLogo vendor="openai" size={48} icons={{}} />);
    const largeText = large.getByText('O', { includeHiddenElements: true });
    const largeStyle = flattenStyle(largeText.props.style);
    expect(largeStyle.fontSize).toBe(24);
  });

  it('drops the initials once the image loads', async () => {
    const result = await renderScreen(<VendorLogo vendor="openai" icons={{}} />);
    expect(result.getByText('O', { includeHiddenElements: true })).toBeTruthy();

    const image = allHosts(result).find((node) => typeof node.props.recyclingKey === 'string');
    expect(image).toBeTruthy();
    await act(async () => {
      await fireEvent(image as never, 'load', {
        nativeEvent: { source: { width: 24, height: 24 } },
      });
    });
    expect(result.queryByText('O', { includeHiddenElements: true })).toBeNull();
  });
});

describe('VendorLogo without a hoisted map', () => {
  it('falls back to subscribing internally for non-list uses', async () => {
    mockedUseProviderIcons.mockImplementation(() => ({}));
    const result = await renderScreen(<VendorLogo vendor="zzz-unknown" />);

    expect(mockedUseProviderIcons).toHaveBeenCalledTimes(1);
    expect(result.getByText('ZU', { includeHiddenElements: true })).toBeTruthy();
  });
});

describe('VendorLogo tile hides initials from TalkBack (item 34)', () => {
  it('marks the tile no-hide-descendants', async () => {
    const result = await renderScreen(<VendorLogo vendor="openai" icons={{}} />);
    const found = allHosts(result).some(
      (node) => node.props.importantForAccessibility === 'no-hide-descendants'
    );
    expect(found).toBe(true);
  });
});
