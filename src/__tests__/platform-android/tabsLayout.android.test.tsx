/**
 * Android boot of the tab layout — the `(tabs)/_layout` font-scale branch
 * under a `Platform.OS === 'android'` that was already in place when the
 * layout module loaded, as it is in a real Android process.
 *
 * The existing `tabsLayout.test.tsx` mutates `Platform.OS` on the shared
 * react-native module after import (the repo pattern for render-time reads).
 * This suite instead `jest.doMock`s react-native *before* requiring the
 * layout, so the layout's own `Platform` import binds to an Android fake
 * at load and its font scale reads from the fake's `Dimensions.get('window')`:
 * `labelVisibilityMode` falls back to `selected` only
 * on Android past the 1.3x font-scale cap (five always-on labels ellipsize a
 * ~72dp slot on a 360dp phone), and `minimizeBehavior` stays `never` (the
 * iOS-only shrink-to-fit bar). At exactly 1.3x the cap has not been passed,
 * so every label stays on screen (`labeled`).
 *
 * The native-tabs host is mocked as a props capture, exactly as in
 * `tabsLayout.test.tsx`: the contract under test is the props the layout
 * hands the host, and the real Material bar needs a native runtime.
 */

import React from 'react';
import { screen } from '@testing-library/react-native';
import { Dimensions } from 'react-native';

import { renderScreen } from '../../testing/screen';

interface CapturedNativeTabsProps {
  labelVisibilityMode?: string;
  minimizeBehavior?: string;
  indicatorColor?: string;
  tintColor?: string;
}

interface CapturedIconProps {
  sf?: string;
  md?: string;
}

const capture = (): {
  nativeTabsProps?: CapturedNativeTabsProps;
  nativeIcons: CapturedIconProps[];
} => {
  const store = globalThis as unknown as {
    __platformAndroidTabsCapture?: {
      nativeTabsProps?: CapturedNativeTabsProps;
      nativeIcons: CapturedIconProps[];
    };
  };
  store.__platformAndroidTabsCapture ??= { nativeIcons: [] };
  return store.__platformAndroidTabsCapture;
};

jest.mock('expo-router/unstable-native-tabs', () => {
  const ReactMock = require('react') as typeof React;
  const { Text: RNText } = require('react-native') as typeof import('react-native');

  function NativeTabs(props: CapturedNativeTabsProps & { children?: React.ReactNode }) {
    const store = globalThis as unknown as {
      __platformAndroidTabsCapture?: {
        nativeTabsProps?: CapturedNativeTabsProps;
        nativeIcons: CapturedIconProps[];
      };
    };
    store.__platformAndroidTabsCapture ??= { nativeIcons: [] };
    store.__platformAndroidTabsCapture.nativeTabsProps = props;
    return ReactMock.createElement(ReactMock.Fragment, null, props.children);
  }
  NativeTabs.Trigger = Object.assign(
    (props: { children?: React.ReactNode }) =>
      ReactMock.createElement(ReactMock.Fragment, null, props.children),
    {
      Label: (props: { children?: React.ReactNode }) =>
        ReactMock.createElement(RNText, null, props.children),
      Icon: (props: CapturedIconProps) => {
        const store = globalThis as unknown as {
          __platformAndroidTabsCapture?: {
            nativeTabsProps?: CapturedNativeTabsProps;
            nativeIcons: CapturedIconProps[];
          };
        };
        store.__platformAndroidTabsCapture ??= { nativeIcons: [] };
        store.__platformAndroidTabsCapture.nativeIcons.push(props);
        return null;
      },
    }
  );
  return { NativeTabs };
});

/** The font scale the Android fake reports; each test pins its own. */
let mockFontScaleValue = 2;

/**
 * Pins the fake's font scale and fires the matching `Dimensions` change:
 * the layout's scale comes from the shared `useDisplayFontScale` store,
 * whose module-level cache seeds once at load — a bare
 * `mockFontScaleValue` assignment after that seed, or while a previous
 * tree is still subscribed, would never reach the mounted bar, while the
 * change payload is the store's live input. Before the first mount the
 * change reaches no listener and the store's subscribe-time
 * `Dimensions.get('window')` re-sync reads the pinned value instead.
 */
function setMockFontScale(value: number) {
  mockFontScaleValue = value;
  const frame = { ...Dimensions.get('window'), fontScale: value };
  Dimensions.set({ window: frame, screen: frame });
}

/**
 * Android react-native, registered before the layout is required below.
 *
 * The fake is `Object.create(actual)` with only `Platform`/`Dimensions`
 * overridden: every other export still resolves through the real module's
 * lazy getters, so no native-backed getter is evaluated by the fake itself
 * (spreading the actual exports would evaluate all of them). `Platform.OS`
 * is `'android'` from the first read inside the layout — a module-load
 * android boot, not a post-import mutation of the shared module.
 */
jest.doMock('react-native', () => {
  const actual = jest.requireActual<typeof import('react-native')>('react-native');
  const androidPlatform = { ...actual.Platform, OS: 'android' as const };
  // The layout seeds (and subscribes) its font scale from `Dimensions`:
  // the change payload carries `fontScale`, and the seed reads
  // `Dimensions.get('window')`. Overriding `get`'s `fontScale` therefore
  // drives the seed, while width/height/scale still resolve through the
  // real module.
  const androidDimensions: typeof actual.Dimensions = {
    ...actual.Dimensions,
    get: (dimension) => ({
      ...actual.Dimensions.get(dimension),
      fontScale: mockFontScaleValue,
    }),
  };
  // `defineProperty`, not `assign`: the real exports object carries
  // getter-only accessors, and an own property has to shadow them.
  const fake = Object.create(actual) as Record<string, unknown>;
  Object.defineProperty(fake, 'Platform', { value: androidPlatform });
  Object.defineProperty(fake, 'Dimensions', { value: androidDimensions });
  return fake;
});

// Required (not imported) after the doMock above, so the screen's Platform import binds to the android fake:
const TabsLayout = require('../../app/(tabs)/_layout')
  .default as typeof import('../../app/(tabs)/_layout').default;

const TAB_LABELS = ['Overview', 'Usage', 'Models', 'Keys', 'Settings'] as const;

beforeEach(() => {
  capture().nativeIcons.length = 0;
  setMockFontScale(2);
});

describe('android tab layout (platform-android)', () => {
  it('drops to selected-only labels past the 1.3x font-scale cap on Android', async () => {
    setMockFontScale(2);
    await renderScreen(<TabsLayout />);

    const props = capture().nativeTabsProps;
    if (!props) throw new Error('tab layout did not render under the android fake');
    expect(props.labelVisibilityMode).toBe('selected');
    // `minimizeBehavior` is the iOS 26 shrink-on-scroll; android never shrinks.
    expect(props.minimizeBehavior).toBe('never');
    // The labels stay in the tree for TalkBack; only Material's sighted
    // rendering narrows to the selected tab.
    for (const label of TAB_LABELS) {
      expect(screen.getByText(label)).toBeTruthy();
    }
  });

  it('keeps every label on Android at exactly the 1.3x cap', async () => {
    setMockFontScale(1.3);
    await renderScreen(<TabsLayout />);

    expect(capture().nativeTabsProps?.labelVisibilityMode).toBe('labeled');
  });

  it('keeps every label on Android below the cap', async () => {
    setMockFontScale(1);
    await renderScreen(<TabsLayout />);

    expect(capture().nativeTabsProps?.labelVisibilityMode).toBe('labeled');
  });

  it('hands the Material bar the android (md) glyphs, Models included', async () => {
    await renderScreen(<TabsLayout />);

    const icons = capture().nativeIcons;
    const distinct = icons.filter(
      (icon, index) => icons.findIndex((candidate) => candidate.sf === icon.sf) === index
    );
    expect(distinct).toHaveLength(5);
    for (const icon of distinct) {
      expect(typeof icon.md).toBe('string');
      expect(icon.md).not.toBe('');
    }
    // `box` is the expo-symbols Android table's cube glyph for Models.
    expect(distinct[2]).toEqual({ sf: 'cube.fill', md: 'box' });
  });
});
