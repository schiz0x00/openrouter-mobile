/**
 * VendorLogo's hoisting and recycling contracts (performance#6/#8,
 * design-system#15):
 *
 *   - a caller-supplied `icons` map is used WITHOUT subscribing to the
 *     provider-icons query (one map build per list, not per logo);
 *   - without the prop the subscribing fallback still serves the logo;
 *   - the image carries `recyclingKey={uri}` for cell reuse;
 *   - initials sit behind the image while it loads, and scale with `size`;
 *   - the tile chrome is the muted theme ground (`surfaceElevated`, or
 *     `surfaceSunken` in light theme where the elevated ground is white on
 *     a white card), but the glyph sits on a fixed white inner plate in
 *     both themes, so black-on-transparent marks (OpenAI, Anthropic)
 *     cannot vanish on the dark tile.
 */

import { onlineManager } from '@tanstack/react-query';
import type { RenderResult } from '@testing-library/react-native';
import { act, fireEvent } from '@testing-library/react-native';
import React, { useState } from 'react';
import { Platform, Pressable, Text as RNText } from 'react-native';

import { useProviderIcons, useProviderIconsUpdatedAt } from '../../hooks/queries';
import { clearVendorLogoCaches, vendorLogoCandidates } from '../../lib/catalog/vendorLogos';
import { useTheme, useThemePreference } from '../../theme/ThemeProvider';
import { themes } from '../../theme/tokens';
import { renderScreen } from '../../testing/screen';
import { VendorLogo } from '../VendorLogo';

// The subscribing hooks are rigged to explode / stamp zero by default: a
// logo handed an `icons` map must never call them. The fallback tests
// re-arm them explicitly.
jest.mock('../../hooks/queries', () => ({
  useProviderIcons: jest.fn(() => {
    throw new Error('VendorLogo subscribed despite a provided icons map');
  }),
  useProviderIconsUpdatedAt: jest.fn(() => 0),
}));

// Count candidate lookups so the memoised core's bail-out is observable:
// a bailed re-render never reaches `vendorLogoCandidates`, a real one
// calls it exactly once per render.
jest.mock('../../lib/catalog/vendorLogos', () => {
  const actual = jest.requireActual('../../lib/catalog/vendorLogos') as Record<string, unknown>;
  return {
    ...actual,
    vendorLogoCandidates: jest.fn(actual.vendorLogoCandidates as never),
  };
});

const mockedUseProviderIcons = useProviderIcons as jest.MockedFunction<typeof useProviderIcons>;
const mockedUseProviderIconsUpdatedAt = useProviderIconsUpdatedAt as jest.MockedFunction<
  typeof useProviderIconsUpdatedAt
>;
const mockedVendorLogoCandidates = vendorLogoCandidates as jest.MockedFunction<
  typeof vendorLogoCandidates
>;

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

/** The expo-image host for one resolved URI (its `recyclingKey`), if mounted. */
function imageWithKey(result: RenderResult, uri: string) {
  return allHosts(result).find((node) => node.props.recyclingKey === uri);
}

/** Any mounted expo-image host, if one is mounted. */
function anyImage(result: RenderResult) {
  return allHosts(result).find((node) => typeof node.props.recyclingKey === 'string');
}

async function fireLoad(image: { props: Record<string, unknown> }): Promise<void> {
  await act(async () => {
    await fireEvent(image as never, 'load', {
      nativeEvent: { source: { width: 24, height: 24 } },
    });
  });
}

async function fireError(image: { props: Record<string, unknown> }): Promise<void> {
  await act(async () => {
    await fireEvent(image as never, 'error', {
      nativeEvent: { error: 'candidate failed' },
    });
  });
}

/**
 * One logo whose vendor / focus / online signals a press can flip, so a test
 * can blur, recycle and reconnect the SAME mounted instance — `rerender` on
 * a `renderScreen` result would replace the provider stack above it.
 */
function LogoHarness({
  icons,
  vendorA,
  vendorB,
}: {
  icons: Record<string, string>;
  vendorA: string;
  vendorB?: string;
}) {
  const [vendor, setVendor] = useState(vendorA);
  const [focused, setFocused] = useState(true);
  const [online, setOnline] = useState(true);
  return (
    <>
      <VendorLogo vendor={vendor} icons={icons} focused={focused} online={online} />
      <Pressable accessibilityLabel="flip-focus" onPress={() => setFocused((f) => !f)}>
        <RNText>flip-focus</RNText>
      </Pressable>
      {vendorB ? (
        <>
          <Pressable accessibilityLabel="show-b" onPress={() => setVendor(vendorB)}>
            <RNText>show-b</RNText>
          </Pressable>
          <Pressable accessibilityLabel="show-a" onPress={() => setVendor(vendorA)}>
            <RNText>show-a</RNText>
          </Pressable>
        </>
      ) : null}
      <Pressable accessibilityLabel="go-offline" onPress={() => setOnline(false)}>
        <RNText>go-offline</RNText>
      </Pressable>
      <Pressable accessibilityLabel="go-online" onPress={() => setOnline(true)}>
        <RNText>go-online</RNText>
      </Pressable>
    </>
  );
}

beforeEach(() => {
  mockedUseProviderIcons.mockImplementation(() => {
    throw new Error('VendorLogo subscribed despite a provided icons map');
  });
  mockedUseProviderIconsUpdatedAt.mockImplementation(() => 0);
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
    expect(mockedUseProviderIconsUpdatedAt).not.toHaveBeenCalled();
    expect(result.getByText('ZU', { includeHiddenElements: true })).toBeTruthy();
  });

  it('resolves the mark from the provided map and stamps recyclingKey (performance#8)', async () => {
    // `new-lab` exists ONLY in the supplied map: the static author table has
    // no `newlab` entry, so a component that ignored `icons` and fell back
    // to that table (or the throwing subscribing hook) could not produce
    // this URL. The literal is pinned outright — computing the expectation
    // via `vendorLogoCandidates` (the unit under test) would pass even if
    // VendorLogo never consulted the map, because the static OpenAI entry
    // resolves to the same OpenAI.svg.
    const result = await renderScreen(
      <VendorLogo vendor="new-lab" kind="provider" icons={{ newlab: '/images/icons/NewLab.svg' }} />
    );

    const image = nodesWithProp(
      result,
      'recyclingKey',
      'https://openrouter.ai/images/icons/NewLab.svg'
    );
    expect(image).toHaveLength(1);
    // expo-image normalises `source` to an array of resolved sources.
    const sources = image[0]?.props.source as { uri?: string }[] | undefined;
    expect(sources?.[0]?.uri).toBe('https://openrouter.ai/images/icons/NewLab.svg');
  });

  it('shows initials behind the image while it loads, on the theme tile ground', async () => {
    const result = await renderScreen(<VendorLogo vendor="openai" size={48} icons={{}} />);

    // Loading state: initials are in the tree behind the (not yet loaded) image.
    expect(result.getByText('O', { includeHiddenElements: true })).toBeTruthy();
    expect(allHosts(result).some((node) => typeof node.props.recyclingKey === 'string')).toBe(true);

    // The tile ground/border are the theme's tile pair — token-driven muted
    // tile in either theme, not the old hardcoded pure-white TILE constant.
    // The ground is theme-conditional: `surfaceElevated`, except in light
    // theme where that is `#FFFFFF` on a white card (white-on-white, the
    // container vanishes), so light tiles use `surfaceSunken`. The border
    // is `borderStrong` in both. Matched against either theme so the
    // assertion does not depend on the harness's default scheme.
    const tile = allHosts(result)
      .map((node) => flattenStyle(node.props.style))
      .find(
        (style) => style.width === 48 && style.height === 48 && style.borderRadius !== undefined
      );
    expect(tile).toBeTruthy();
    const pair = Object.values(themes).some(
      (theme) =>
        tile?.backgroundColor ===
          (theme.name === 'light' ? theme.colors.surfaceSunken : theme.colors.surfaceElevated) &&
        tile?.borderColor === theme.colors.borderStrong
    );
    expect(pair).toBe(true);
    // Regression pin for the white-on-white tile: in light theme the ground
    // is the sunken token, never the plain white card surface it sits on.
    expect(tile?.backgroundColor).not.toBe(themes.light.colors.surface);
  });

  it('puts a fixed white plate behind the glyph in both themes, with dark-ink initials on it', async () => {
    const result = await renderScreen(<VendorLogo vendor="openai" size={48} icons={{}} />);

    // The white inner plate is exactly the glyph box: 48 − 2·inset(8) = 32pt,
    // centred inside the dark tile chrome, present behind the
    // (transparent, black) mark. A plate wider than the glyph read as a
    // dotted field of white squircles down a dark list.
    const plate = allHosts(result)
      .map((node) => flattenStyle(node.props.style))
      .find(
        (style) =>
          style.backgroundColor === '#FFFFFF' && style.position === 'absolute' && style.width === 32
      );
    expect(plate).toBeTruthy();
    expect(plate?.width).toBe(32);
    expect(plate?.height).toBe(32);
    expect(plate?.top).toBe(8);
    expect(plate?.left).toBe(8);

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

  it('derives initials from a fully non-ASCII vendor instead of ?', async () => {
    // The shared `initialsForVendor` helper is Unicode-aware; the deleted
    // local ASCII copy split a CJK name away to nothing and showed '?'.
    const result = await renderScreen(<VendorLogo vendor="中文实验室" icons={{}} />);
    expect(result.getByText('中', { includeHiddenElements: true })).toBeTruthy();
    expect(result.queryByText('?', { includeHiddenElements: true })).toBeNull();
  });

  it('strips the `~` variant prefix when deriving initials', async () => {
    const openrouter = await renderScreen(<VendorLogo vendor="~openrouter" icons={{}} />);
    expect(openrouter.getByText('O', { includeHiddenElements: true })).toBeTruthy();

    const aion = await renderScreen(<VendorLogo vendor="~aion-labs" icons={{}} />);
    expect(aion.getByText('AL', { includeHiddenElements: true })).toBeTruthy();

    const anthropic = await renderScreen(<VendorLogo vendor="~anthropic" icons={{}} />);
    expect(anthropic.getByText('A', { includeHiddenElements: true })).toBeTruthy();
  });

  it('sets initials bold and unscaled by Dynamic Type inside the fixed tile', async () => {
    const result = await renderScreen(<VendorLogo vendor="aion-labs" icons={{}} />);
    const initials = result.getByText('AL', { includeHiddenElements: true });
    const style = flattenStyle(initials.props.style);
    // 700 matches the house Avatar: at caption weight a single letter in a
    // 36pt tile was near-invisible (the only content on screen offline).
    expect(style.fontWeight).toBe('700');
    // The size ladder already sizes type to the tile; system scaling at 2x
    // would clip the monogram inside the overflow-hidden plate.
    expect(initials.props.allowFontScaling).toBe(false);
  });

  it('crossfades by default and not at all when transitionMs is 0 (list rows)', async () => {
    // expo-image normalises a numeric transition to `{ duration }`.
    const durationOf = (node: { props: Record<string, unknown> } | undefined) => {
      const transition = node?.props.transition as { duration?: number } | number | undefined;
      return typeof transition === 'number' ? transition : transition?.duration;
    };
    const withDefault = await renderScreen(<VendorLogo vendor="openai" icons={{}} />);
    const defaultImage = allHosts(withDefault).find(
      (node) => typeof node.props.recyclingKey === 'string'
    );
    expect(durationOf(defaultImage)).toBe(120);

    const inList = await renderScreen(<VendorLogo vendor="openai" icons={{}} transitionMs={0} />);
    const listImage = allHosts(inList).find((node) => typeof node.props.recyclingKey === 'string');
    expect(durationOf(listImage)).toBe(0);
  });

  it('skips the initials beat on remount once the mark has loaded once', async () => {
    // Map keys are normalised vendor spellings (`cachetestvendor`), as the
    // live provider-icon build produces them.
    const icons = { cachetestvendor: '/images/icons/CacheTestVendor.svg' };
    const first = await renderScreen(<VendorLogo vendor="cachetest-vendor" icons={icons} />);
    expect(first.getByText('CV', { includeHiddenElements: true })).toBeTruthy();

    const image = allHosts(first).find((node) => typeof node.props.recyclingKey === 'string');
    expect(image).toBeTruthy();
    await act(async () => {
      await fireEvent(image as never, 'load', {
        nativeEvent: { source: { width: 24, height: 24 } },
      });
    });
    expect(first.queryByText('CV', { includeHiddenElements: true })).toBeNull();
    await first.unmount();

    // Same icons identity, same URI: the cross-instance loaded set means the
    // remounted tile shows the mark without replaying initials → onLoad.
    const remounted = await renderScreen(<VendorLogo vendor="cachetest-vendor" icons={icons} />);
    expect(remounted.queryByText('CV', { includeHiddenElements: true })).toBeNull();
    expect(allHosts(remounted).some((node) => typeof node.props.recyclingKey === 'string')).toBe(
      true
    );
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
    // The fallback also subscribes to the read's success stamp, so its
    // `retryKey` recovers on a successful refetch (pinned below) — and a
    // hoisted-map logo never reaches either subscription (pinned above).
    expect(mockedUseProviderIconsUpdatedAt).toHaveBeenCalled();
    expect(result.getByText('ZU', { includeHiddenElements: true })).toBeTruthy();
  });

  it('retries a transiently failed URI when the subscribing stamp moves', async () => {
    const TABLE_URI = 'https://openrouter.ai/images/icons/OpenAI.svg';
    const LIST_URI = 'https://openrouter.ai/images/icons/ChainOpenAI.svg';
    const stamp = { value: 0 };
    mockedUseProviderIcons.mockImplementation(() => ({
      openai: '/images/icons/ChainOpenAI.svg',
    }));
    mockedUseProviderIconsUpdatedAt.mockImplementation(() => stamp.value);

    // The subscribing path: no `icons`, no `retryKey` from the caller —
    // `VendorLogoSubscribed` must supply the stamp itself. Bumping it
    // (a successful icons refetch returning the same URLs, so the map
    // identity and candidate list are unchanged) re-enables the failed
    // first candidate.
    function SubscribedRetryHarness() {
      const [tick, setTick] = useState(0);
      return (
        <>
          <VendorLogo vendor="openai" />
          <RNText>{tick}</RNText>
          <Pressable
            accessibilityLabel="bump-stamp"
            onPress={() => {
              stamp.value = 1;
              setTick((t) => t + 1);
            }}
          >
            <RNText>bump-stamp</RNText>
          </Pressable>
        </>
      );
    }
    const result = await renderScreen(<SubscribedRetryHarness />);
    await fireError(imageWithKey(result, TABLE_URI) as never);
    expect(imageWithKey(result, LIST_URI)).toBeTruthy();

    await act(async () => {
      await fireEvent(result.getByLabelText('bump-stamp'), 'press');
    });
    expect(mockedUseProviderIconsUpdatedAt).toHaveBeenCalled();
    expect(imageWithKey(result, TABLE_URI)).toBeTruthy();
    expect(imageWithKey(result, LIST_URI)).toBeUndefined();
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

  it('also hides from the web accessibility tree, where RNW ignores the native props', async () => {
    const originalOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    try {
      const result = await renderScreen(<VendorLogo vendor="openai" icons={{}} />);
      const tile = allHosts(result).find(
        (node) => node.props.importantForAccessibility === 'no-hide-descendants'
      );
      expect(tile?.props['aria-hidden']).toBe(true);
      const image = anyImage(result);
      expect(image?.props.accessible).toBe(false);
      // (`alt=""` is also set in code, but the expo-image test double does
      // not forward it to the host, so it cannot be pinned here.)
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    }
  });
});

describe('VendorLogo corner geometry (concentric plate)', () => {
  it('rounds the plate and the image at size/6 — tile radius minus inset', async () => {
    // 48pt tile: radius 16, inset 8, so the concentric plate/image radius is
    // 8 — not plateSize/3 (~10.7), which thinned the ring on the diagonals.
    const result = await renderScreen(<VendorLogo vendor="openai" size={48} icons={{}} />);
    const plate = allHosts(result)
      .map((node) => flattenStyle(node.props.style))
      .find(
        (style) =>
          style.backgroundColor === '#FFFFFF' && style.position === 'absolute' && style.width === 32
      );
    expect(plate?.borderRadius).toBe(8);
    const image = anyImage(result);
    expect(image).toBeTruthy();
    expect(flattenStyle(image?.props.style).borderRadius).toBe(8);
  });
});

describe('VendorLogo focus gate and hoisted signals', () => {
  it('defers the first load until focus, then never unmounts the loaded mark on blur', async () => {
    const icons = { focuslatchvendor: '/images/icons/FocusLatch.svg' };
    const uri = 'https://openrouter.ai/images/icons/FocusLatch.svg';
    const result = await renderScreen(<LogoHarness icons={icons} vendorA="focuslatch-vendor" />);
    expect(imageWithKey(result, uri)).toBeTruthy();

    // Blur BEFORE first load: no image is mounted (the gate's whole point),
    // initials carry the tile.
    await act(async () => {
      await fireEvent(result.getByLabelText('flip-focus'), 'press');
    });
    expect(imageWithKey(result, uri)).toBeUndefined();
    expect(result.getByText('FV', { includeHiddenElements: true })).toBeTruthy();

    // Focus again and let it load, then blur: the decoded mark stays mounted
    // — blur/focus must not churn the native image view per tab switch.
    await act(async () => {
      await fireEvent(result.getByLabelText('flip-focus'), 'press');
    });
    const image = imageWithKey(result, uri);
    expect(image).toBeTruthy();
    await fireLoad(image as never);
    await act(async () => {
      await fireEvent(result.getByLabelText('flip-focus'), 'press');
    });
    expect(imageWithKey(result, uri)).toBeTruthy();
  });

  it('subscribes to neither focus nor online when both signals are hoisted', async () => {
    const routerMock = jest.requireMock('expo-router') as { useIsFocused: () => boolean };
    const originalUseIsFocused = routerMock.useIsFocused;
    const useIsFocusedSpy = jest.fn(() => true);
    routerMock.useIsFocused = useIsFocusedSpy;
    const subscribeSpy = jest.spyOn(onlineManager, 'subscribe');
    try {
      // Baseline: the harness's own QueryClientProvider subscribes to the
      // online manager once per mount (reconnect refetch), so "no per-logo
      // subscription" means the harness mount adds nothing beyond the count
      // an empty screen mount already makes.
      const baseline = await renderScreen(<RNText>baseline</RNText>);
      const baselineSubscriptions = subscribeSpy.mock.calls.length;
      await baseline.unmount();
      subscribeSpy.mockClear();

      const result = await renderScreen(
        <LogoHarness icons={{ hoistvendor: '/images/icons/Hoist.svg' }} vendorA="hoistvendor" />
      );
      expect(anyImage(result)).toBeTruthy();
      expect(useIsFocusedSpy).not.toHaveBeenCalled();
      expect(subscribeSpy.mock.calls.length).toBe(baselineSubscriptions);
    } finally {
      routerMock.useIsFocused = originalUseIsFocused;
      subscribeSpy.mockRestore();
    }
  });
});

describe('VendorLogo candidate fallback chain', () => {
  // Author-kind ordering: the static table candidate first, the live-list
  // candidate second (vendorLogos.ts). `openai` is the table vendor with a
  // list override, so both candidates exist and are pinned literally.
  const TABLE_URI = 'https://openrouter.ai/images/icons/OpenAI.svg';
  const LIST_URI = 'https://openrouter.ai/images/icons/ChainOpenAI.svg';
  const icons = { openai: '/images/icons/ChainOpenAI.svg' };

  it('walks to the second candidate when the first errors', async () => {
    const result = await renderScreen(<VendorLogo vendor="openai" icons={icons} />);
    const first = imageWithKey(result, TABLE_URI);
    expect(first).toBeTruthy();

    await fireError(first as never);

    expect(imageWithKey(result, TABLE_URI)).toBeUndefined();
    expect(imageWithKey(result, LIST_URI)).toBeTruthy();
  });

  it('keeps a failed URI blocked on a same-URIs refresh, but retries after the candidate list changes (#16)', async () => {
    const REFRESHED_URI = 'https://openrouter.ai/images/icons/RefreshedOpenAI.svg';
    function RefreshHarness() {
      const [map, setMap] = useState<Record<string, string>>(icons);
      return (
        <>
          <VendorLogo vendor="openai" icons={map} focused online />
          <Pressable
            accessibilityLabel="refresh-same"
            onPress={() => setMap({ openai: '/images/icons/ChainOpenAI.svg' })}
          >
            <RNText>refresh-same</RNText>
          </Pressable>
          <Pressable
            accessibilityLabel="refresh-new"
            onPress={() => setMap({ openai: '/images/icons/RefreshedOpenAI.svg' })}
          >
            <RNText>refresh-new</RNText>
          </Pressable>
        </>
      );
    }
    const result = await renderScreen(<RefreshHarness />);
    await fireError(imageWithKey(result, TABLE_URI) as never);
    expect(imageWithKey(result, LIST_URI)).toBeTruthy();

    // A refreshed map object carrying the SAME URIs: the candidate list is
    // unchanged, so the failed table URI stays blocked within this cycle.
    await act(async () => {
      await fireEvent(result.getByLabelText('refresh-same'), 'press');
    });
    expect(imageWithKey(result, TABLE_URI)).toBeUndefined();
    expect(imageWithKey(result, LIST_URI)).toBeTruthy();

    // A refreshed map with a NEW URI changes the candidate list: the failed
    // set is keyed by that list, so loading re-enables from the first
    // candidate instead of staying blocked until an offline → online flap.
    await act(async () => {
      await fireEvent(result.getByLabelText('refresh-new'), 'press');
    });
    expect(imageWithKey(result, TABLE_URI)).toBeTruthy();
    expect(imageWithKey(result, REFRESHED_URI)).toBeUndefined();
  });

  it('falls back to initials with no image when every candidate errors', async () => {
    const result = await renderScreen(<VendorLogo vendor="openai" icons={icons} />);
    await fireError(imageWithKey(result, TABLE_URI) as never);
    await fireError(imageWithKey(result, LIST_URI) as never);

    expect(anyImage(result)).toBeUndefined();
    expect(result.getByText('O', { includeHiddenElements: true })).toBeTruthy();
  });

  it('retries from the first candidate after an offline → online transition', async () => {
    onlineManager.setOnline(false);
    try {
      const result = await renderScreen(
        <VendorLogo vendor="anthropic" icons={{ anthropic: '/images/icons/ChainAnthropic.svg' }} />
      );
      const tableUri = 'https://openrouter.ai/images/icons/Anthropic.svg';
      await fireError(imageWithKey(result, tableUri) as never);
      expect(
        imageWithKey(result, 'https://openrouter.ai/images/icons/ChainAnthropic.svg')
      ).toBeTruthy();

      await act(async () => {
        onlineManager.setOnline(true);
      });
      // The failure memory was cleared on reconnect: the first candidate is
      // retried rather than the tile staying on the fallback (or initials).
      expect(imageWithKey(result, tableUri)).toBeTruthy();
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it('evicts a loaded URI from the cross-instance set when it later errors', async () => {
    const evictIcons = { evictvendor: '/images/icons/EvictVendor.svg' };
    const uri = 'https://openrouter.ai/images/icons/EvictVendor.svg';

    const first = await renderScreen(<VendorLogo vendor="evictvendor" icons={evictIcons} />);
    await fireLoad(imageWithKey(first, uri) as never);
    await first.unmount();

    // A fresh instance skips the initials beat for the loaded mark…
    const second = await renderScreen(<VendorLogo vendor="evictvendor" icons={evictIcons} />);
    expect(second.queryByText('E', { includeHiddenElements: true })).toBeNull();
    // …until that mark errors there: the URI is evicted, the candidate fails,
    // and initials return.
    await fireError(imageWithKey(second, uri) as never);
    expect(second.getByText('E', { includeHiddenElements: true })).toBeTruthy();
    await second.unmount();

    // The next instance must NOT skip initials for a URI that errored — if
    // eviction regressed, `LOADED_URIS` would still claim it loaded.
    const third = await renderScreen(<VendorLogo vendor="evictvendor" icons={evictIcons} />);
    expect(third.getByText('E', { includeHiddenElements: true })).toBeTruthy();
  });
});

describe('VendorLogo loaded state across cell recycling', () => {
  const icons = {
    applevendor: '/images/icons/AppleVendor.svg',
    bananavendor: '/images/icons/BananaVendor.svg',
  };
  const appleUri = 'https://openrouter.ai/images/icons/AppleVendor.svg';
  const bananaUri = 'https://openrouter.ai/images/icons/BananaVendor.svg';

  it('shows the new vendor’s initials after A loads and the cell recycles to B', async () => {
    const result = await renderScreen(
      <LogoHarness icons={icons} vendorA="apple-vendor" vendorB="banana-vendor" />
    );
    await fireLoad(imageWithKey(result, appleUri) as never);
    expect(result.queryByText('AV', { includeHiddenElements: true })).toBeNull();

    // Recycled to B (never loaded): B's initials must show behind B's image.
    // A bare (unkeyed) loadedUri === appleUri would also pass the initials
    // check for B — the keyed state is what rolls it over.
    await act(async () => {
      await fireEvent(result.getByLabelText('show-b'), 'press');
    });
    expect(result.getByText('BV', { includeHiddenElements: true })).toBeTruthy();
    expect(imageWithKey(result, bananaUri)).toBeTruthy();

    // Back to A while its URI is still in the loaded set: no initials replay.
    await act(async () => {
      await fireEvent(result.getByLabelText('show-a'), 'press');
    });
    expect(result.queryByText('AV', { includeHiddenElements: true })).toBeNull();
    expect(imageWithKey(result, appleUri)).toBeTruthy();
  });

  it('restores A’s initials when its URI was evicted while the cell showed B', async () => {
    // Two mounted instances of A: the under-test one (recycled below) and a
    // bystander whose error evicts A's URI from the shared loaded set.
    function TwoLogoHarness() {
      const [vendor, setVendor] = useState('apple-vendor');
      return (
        <>
          <VendorLogo vendor={vendor} icons={icons} focused online />
          <VendorLogo vendor="apple-vendor" icons={icons} focused online />
          <Pressable accessibilityLabel="show-b" onPress={() => setVendor('banana-vendor')}>
            <RNText>show-b</RNText>
          </Pressable>
          <Pressable accessibilityLabel="show-a" onPress={() => setVendor('apple-vendor')}>
            <RNText>show-a</RNText>
          </Pressable>
        </>
      );
    }

    const result = await renderScreen(<TwoLogoHarness />);
    const appleImages = () =>
      allHosts(result).filter((node) => node.props.recyclingKey === appleUri);
    expect(appleImages()).toHaveLength(2);
    await fireLoad(appleImages()[0] as never);
    expect(result.queryAllByText('AV', { includeHiddenElements: true })).toHaveLength(0);

    // Recycle the first instance to B, then evict A via the bystander.
    await act(async () => {
      await fireEvent(result.getByLabelText('show-b'), 'press');
    });
    expect(appleImages()).toHaveLength(1);
    await fireError(appleImages()[0] as never);

    // Back to A on the recycled instance: its keyed loaded state was rolled
    // over at B and the URI is evicted, so initials show until it reloads —
    // no blank plate.
    await act(async () => {
      await fireEvent(result.getByLabelText('show-a'), 'press');
    });
    expect(result.getAllByText('AV', { includeHiddenElements: true }).length).toBeGreaterThan(0);
    const reloaded = imageWithKey(result, appleUri);
    expect(reloaded).toBeTruthy();
    await fireLoad(reloaded as never);
    // The recycled instance drops its initials on load (the bystander's
    // failed tile keeps its own).
    expect(result.getAllByText('AV', { includeHiddenElements: true })).toHaveLength(1);
  });
});

describe('VendorLogo retryKey (successful icons refetch retries identical URLs)', () => {
  const TABLE_URI = 'https://openrouter.ai/images/icons/OpenAI.svg';
  const LIST_URI = 'https://openrouter.ai/images/icons/ChainOpenAI.svg';

  it('re-enables a failed URI when the retry stamp changes, not on a plain rerender', async () => {
    // One stable icons-map identity for the whole test: the candidate list
    // never changes, which is exactly the transient-failure case (captive
    // portal, proxy 500) where a successful icons refetch returns the same
    // URLs and only the refetch stamp (`dataUpdatedAt`) can say so.
    function RetryHarness() {
      const [icons] = useState<Record<string, string>>({
        openai: '/images/icons/ChainOpenAI.svg',
      });
      const [stamp, setStamp] = useState(0);
      const [tick, setTick] = useState(0);
      return (
        <>
          <VendorLogo vendor="openai" icons={icons} focused online retryKey={stamp} />
          <RNText>{tick}</RNText>
          <Pressable accessibilityLabel="rerender-same" onPress={() => setTick((t) => t + 1)}>
            <RNText>rerender-same</RNText>
          </Pressable>
          <Pressable accessibilityLabel="bump-retry" onPress={() => setStamp(1)}>
            <RNText>bump-retry</RNText>
          </Pressable>
        </>
      );
    }
    const result = await renderScreen(<RetryHarness />);
    await fireError(imageWithKey(result, TABLE_URI) as never);
    expect(imageWithKey(result, LIST_URI)).toBeTruthy();

    // A rerender with the SAME stamp: the failure stays blocked within the
    // cycle, exactly as the unchanged-candidate-list case above pins.
    await act(async () => {
      await fireEvent(result.getByLabelText('rerender-same'), 'press');
    });
    expect(imageWithKey(result, TABLE_URI)).toBeUndefined();
    expect(imageWithKey(result, LIST_URI)).toBeTruthy();

    // The stamp moves (a successful provider-icons refetch): the identical
    // first candidate is retried instead of staying blocked until an
    // offline → online flap or relaunch.
    await act(async () => {
      await fireEvent(result.getByLabelText('bump-retry'), 'press');
    });
    expect(imageWithKey(result, TABLE_URI)).toBeTruthy();
    expect(imageWithKey(result, LIST_URI)).toBeUndefined();
  });
});

describe('VendorLogo cache clearing (Delete-all pairing)', () => {
  it('forgets loaded marks so remounted and mounted tiles show initials again', async () => {
    const icons = { clearcachevendor: '/images/icons/ClearCache.svg' };
    const uri = 'https://openrouter.ai/images/icons/ClearCache.svg';
    const result = await renderScreen(<LogoHarness icons={icons} vendorA="clearcache-vendor" />);
    await fireLoad(imageWithKey(result, uri) as never);
    expect(result.queryByText('CV', { includeHiddenElements: true })).toBeNull();

    // Blur after load: the loaded latch keeps the mark mounted (the focus
    // gate contract above)…
    await act(async () => {
      await fireEvent(result.getByLabelText('flip-focus'), 'press');
    });
    expect(imageWithKey(result, uri)).toBeTruthy();

    // …until the wipe clears the caches. `clearVendorLogoCaches` empties
    // the cross-instance loaded set AND bumps the epoch folded into the
    // candidate key, so the mounted tile's next render drops its loaded
    // latch: initials behind the re-loading image, no blank white plate.
    await act(async () => {
      clearVendorLogoCaches();
    });
    await act(async () => {
      await fireEvent(result.getByLabelText('flip-focus'), 'press');
    });
    expect(result.getByText('CV', { includeHiddenElements: true })).toBeTruthy();
    expect(imageWithKey(result, uri)).toBeTruthy();
    await result.unmount();

    // And a fresh mount no longer skips the initials beat either.
    const remounted = await renderScreen(
      <VendorLogo vendor="clearcache-vendor" icons={icons} focused online />
    );
    expect(remounted.getByText('CV', { includeHiddenElements: true })).toBeTruthy();
  });

  it('uses memory-only cache policy on web, memory-disk elsewhere', async () => {
    // On web the disk tier is the browser HTTP cache, which the wipe's
    // `clearDiskCache` cannot clear (it resolves false there); memory-only
    // keeps every web-cached mark inside the cache the wipe does clear.
    const originalOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    try {
      const webResult = await renderScreen(<VendorLogo vendor="openai" icons={{}} />);
      expect(anyImage(webResult)?.props.cachePolicy).toBe('memory');
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    }

    const nativeResult = await renderScreen(<VendorLogo vendor="openai" icons={{}} />);
    expect(anyImage(nativeResult)?.props.cachePolicy).toBe('memory-disk');
  });
});

describe('VendorLogoCore memo (epoch-aware bail-out)', () => {
  it('bails on a same-props rerender, renders on a focus flip and on a cache clear', async () => {
    const icons = { memovendor: '/images/icons/MemoVendor.svg' };
    const uri = 'https://openrouter.ai/images/icons/MemoVendor.svg';

    function MemoHarness() {
      const [iconsMap] = useState(icons);
      const [tick, setTick] = useState(0);
      const [focused, setFocused] = useState(true);
      return (
        <>
          <VendorLogo vendor="memo-vendor" icons={iconsMap} focused={focused} online />
          <RNText>{tick}</RNText>
          <Pressable accessibilityLabel="rerender-same" onPress={() => setTick((t) => t + 1)}>
            <RNText>rerender-same</RNText>
          </Pressable>
          <Pressable accessibilityLabel="flip-focus" onPress={() => setFocused((f) => !f)}>
            <RNText>flip-focus</RNText>
          </Pressable>
          <Pressable
            accessibilityLabel="clear-cache"
            onPress={() => {
              clearVendorLogoCaches();
            }}
          >
            <RNText>clear-cache</RNText>
          </Pressable>
        </>
      );
    }

    const result = await renderScreen(<MemoHarness />);
    await fireLoad(imageWithKey(result, uri) as never);
    expect(result.queryByText('MV', { includeHiddenElements: true })).toBeNull();

    // A parent re-render with identical logo props (a sibling poll, a
    // metric switch) bails out of the core: no candidate lookup, no image
    // element churn. The lookup count is the observable.
    const callsAfterLoad = mockedVendorLogoCandidates.mock.calls.length;
    await act(async () => {
      await fireEvent(result.getByLabelText('rerender-same'), 'press');
    });
    expect(mockedVendorLogoCandidates.mock.calls.length).toBe(callsAfterLoad);

    // A focus flip is a changed prop, so the leaf — and only the leaf —
    // re-renders through the memo.
    await act(async () => {
      await fireEvent(result.getByLabelText('flip-focus'), 'press');
    });
    expect(mockedVendorLogoCandidates.mock.calls.length).toBeGreaterThan(callsAfterLoad);
    await act(async () => {
      await fireEvent(result.getByLabelText('flip-focus'), 'press');
    });

    // The epoch fold survives the memo: after a Delete-all clear, a
    // same-props re-render must NOT bail — the loaded latch drops and the
    // initials come back behind the re-loading image instead of a blank
    // plate over a cleared cache. (A plain shallow memo would fail this:
    // identical props, stale tile.)
    const callsBeforeClear = mockedVendorLogoCandidates.mock.calls.length;
    await act(async () => {
      await fireEvent(result.getByLabelText('clear-cache'), 'press');
    });
    await act(async () => {
      await fireEvent(result.getByLabelText('rerender-same'), 'press');
    });
    expect(mockedVendorLogoCandidates.mock.calls.length).toBeGreaterThan(callsBeforeClear);
    expect(result.getByText('MV', { includeHiddenElements: true })).toBeTruthy();
    expect(imageWithKey(result, uri)).toBeTruthy();
  });
});

describe('VendorLogo tile ground per theme (light white-on-white)', () => {
  function ThemeHarness() {
    const [, setPreference] = useThemePreference();
    const theme = useTheme();
    return (
      <>
        <VendorLogo vendor="openai" size={48} icons={{}} focused online />
        <RNText>{theme.name}</RNText>
        <Pressable accessibilityLabel="to-light" onPress={() => setPreference('light')}>
          <RNText>to-light</RNText>
        </Pressable>
        <Pressable accessibilityLabel="to-dark" onPress={() => setPreference('dark')}>
          <RNText>to-dark</RNText>
        </Pressable>
        <Pressable accessibilityLabel="to-system" onPress={() => setPreference('system')}>
          <RNText>to-system</RNText>
        </Pressable>
      </>
    );
  }

  const styleOf = (result: RenderResult, pick: (style: Record<string, unknown>) => boolean) =>
    allHosts(result)
      .map((node) => flattenStyle(node.props.style))
      .find(pick);
  const tileOf = (result: RenderResult) =>
    styleOf(
      result,
      (style) => style.width === 48 && style.height === 48 && style.borderRadius !== undefined
    );
  const plateOf = (result: RenderResult) =>
    styleOf(
      result,
      (style) =>
        style.backgroundColor === '#FFFFFF' && style.position === 'absolute' && style.width === 32
    );

  it('uses surfaceSunken in light theme and surfaceElevated in dark, white plate in both', async () => {
    const result = await renderScreen(<ThemeHarness />);
    try {
      // Light: `surfaceElevated` is `#FFFFFF` — identical to the white card
      // surface the tile sits on — so the ground must be `surfaceSunken`,
      // or tile, plate and card are three stacked whites behind a hairline.
      await act(async () => {
        await fireEvent(result.getByLabelText('to-light'), 'press');
      });
      expect(result.getByText('light')).toBeTruthy();
      expect(tileOf(result)?.backgroundColor).toBe(themes.light.colors.surfaceSunken);
      expect(tileOf(result)?.backgroundColor).not.toBe(themes.light.colors.surface);
      expect(tileOf(result)?.borderColor).toBe(themes.light.colors.borderStrong);
      // The glyph plate is unchanged: fixed white in both themes.
      expect(plateOf(result)?.backgroundColor).toBe('#FFFFFF');

      // Dark: the lifted elevated ground, as before.
      await act(async () => {
        await fireEvent(result.getByLabelText('to-dark'), 'press');
      });
      expect(result.getByText('dark')).toBeTruthy();
      expect(tileOf(result)?.backgroundColor).toBe(themes.dark.colors.surfaceElevated);
      expect(tileOf(result)?.borderColor).toBe(themes.dark.colors.borderStrong);
      expect(plateOf(result)?.backgroundColor).toBe('#FFFFFF');
    } finally {
      // Restore the default preference so the flip cannot leak into a later
      // test in this file.
      await act(async () => {
        await fireEvent(result.getByLabelText('to-system'), 'press');
      });
    }
  });
});
