/**
 * Pull-to-refresh on an Android tab, under a `Platform.OS === 'android'`
 * boot: the Models tab owns its list (`scroll={false}`), so it puts a
 * `RefreshControl` on its `FlatList` directly — on Android that control
 * is the pull gesture, with no web ghost Refresh button to fall back on.
 */

import React from 'react';
import { Platform, RefreshControl, StyleSheet } from 'react-native';

import { ScreenChromeProvider } from '../../components/ui';
import { givenApi, mockedOpenrouter, renderScreen, resetApi, waitFor } from '../../testing/screen';

// Android react-native, registered before the models screen is required
// below, so the screen's Platform import binds to the android fake.
jest.doMock('react-native', () => {
  const actual = jest.requireActual<typeof import('react-native')>('react-native');
  const androidPlatform = { ...actual.Platform, OS: 'android' as const };
  const fake = Object.create(actual) as Record<string, unknown>;
  Object.defineProperty(fake, 'Platform', { value: androidPlatform });
  return fake;
});

const ModelsScreen = require('../../app/(tabs)/models')
  .default as typeof import('../../app/(tabs)/models').default;

const CATALOG = [
  {
    id: 'openai/gpt-4o',
    canonical_slug: 'openai/gpt-4o',
    name: 'GPT-4o',
    created: 1_700_000_000,
    context_length: 128_000,
    pricing: { prompt: 0.0000025, completion: 0.00001 },
  },
  {
    id: 'acme/text-1',
    canonical_slug: 'acme/text-1',
    name: 'Text One',
    created: 1_700_000_300,
    context_length: 8_000,
    pricing: { prompt: 0.000001, completion: 0.000002 },
    architecture: { input_modalities: ['text'], output_modalities: ['text'] },
    supported_parameters: [],
  },
];

function flatStyleOf(node: { props: Record<string, unknown> }): Record<string, unknown> {
  return (StyleSheet.flatten(node.props.style as never) ?? {}) as Record<string, unknown>;
}

const originalOS = Platform.OS;

function setSharedPlatformOS(os: string) {
  Object.defineProperty(Platform, 'OS', { value: os, configurable: true });
}

beforeEach(() => {
  resetApi();
  setSharedPlatformOS('android');
  expect(Platform.OS).toBe('android');
});

afterEach(() => {
  setSharedPlatformOS(originalOS);
});

describe('models tab pull-to-refresh on android (platform-android)', () => {
  it('puts a RefreshControl on the catalog list and refetches when pulled', async () => {
    givenApi({ fetchModels: CATALOG });
    const result = await renderScreen(
      <ScreenChromeProvider chrome={{ kind: 'native-tabs' }}>
        <ModelsScreen />
      </ScreenChromeProvider>
    );
    await waitFor(() => expect(result.getByText(/2 models in the catalog/)).toBeTruthy());

    const list = result.getByTestId('models-list');
    const wrapper = list.props.refreshControl as React.ReactElement<{
      refreshing?: boolean;
      onRefresh?: () => void;
    }>;
    // The rendered control must be the platform RefreshControl itself,
    // wired to refetch — found by walking the list's fiber subtree
    // (RNTL 14 exposes no by-type query).
    expect(wrapper).toBeTruthy();
    type FiberLike = {
      type?: unknown;
      child?: FiberLike | null;
      sibling?: FiberLike | null;
      memoizedProps?: Record<string, unknown> | null;
    };
    let controlProps: Record<string, unknown> | null = null;
    const listFiber = list.unstable_fiber as unknown as FiberLike | null;
    const stack: FiberLike[] = listFiber ? [listFiber] : [];
    while (stack.length > 0) {
      const fiber = stack.pop() as FiberLike;
      if (fiber.type === RefreshControl) {
        controlProps = fiber.memoizedProps ?? null;
        break;
      }
      if (fiber.sibling) stack.push(fiber.sibling);
      if (fiber.child) stack.push(fiber.child);
    }
    expect(controlProps).toBeTruthy();
    const control = controlProps as { refreshing?: boolean; onRefresh?: () => void };
    expect(typeof control.onRefresh).toBe('function');
    expect(typeof control.refreshing).toBe('boolean');
    expect(control.refreshing).toBe(wrapper.props.refreshing);
    expect(control.onRefresh).toBe(wrapper.props.onRefresh);

    // Android has no web fallback: no ghost Refresh button replaces the pull.
    expect(result.queryByTestId('screen-web-refresh')).toBeNull();

    (mockedOpenrouter.fetchModels as jest.Mock).mockClear();
    control.onRefresh?.();
    await waitFor(() => expect(mockedOpenrouter.fetchModels).toHaveBeenCalled());
  });

  it('owes only its own top step inside android native tabs (no status-bar inset)', async () => {
    givenApi({ fetchModels: CATALOG });
    const result = await renderScreen(
      <ScreenChromeProvider chrome={{ kind: 'native-tabs' }}>
        <ModelsScreen />
      </ScreenChromeProvider>
    );
    await waitFor(() => expect(result.getByText(/2 models in the catalog/)).toBeTruthy());

    // Android native tabs pad the content top itself, so the pinned block
    // adds only spacing.sm (8) — the iOS branch would be 47 + 8.
    const pinned = flatStyleOf(result.getByTestId('models-pinned-controls'));
    expect(pinned.paddingTop).toBe(8);
  });
});
