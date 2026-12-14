/**
 * Connect under Android — the back guard and the non-iOS success announce.
 *
 * Mirrors the local navigation mock in `key/[hash]`'s suite (the shared
 * setup stub has no `useNavigation`), plus the android boot used by
 * `tabsLayout.android.test.tsx`: react-native is `jest.doMock`ed with
 * `Platform.OS === 'android'` before the connect screen is required, so the
 * screen's own `Platform` import binds to the android fake at load. The
 * already-cached UI primitives (the discard `Sheet`) read the shared
 * module's `Platform.OS` at render time, so that module is mutated to
 * android for the render and restored after — the pattern `Screen.test.tsx`
 * uses for its web branch.
 *
 * Contracts pinned here:
 *
 *   - the guard is armed only with something to lose: no `beforeRemove`
 *     listener while the field is empty, one once a secret is typed;
 *   - a back attempt with a pasted, unconnected secret is prevented and
 *     presents "Discard the pasted key?" — Keep editing closes the sheet and
 *     the guard re-arms; Discard dispatches the held navigation action, and
 *     the re-dispatched removal is then allowed through exactly once;
 *   - a back attempt while verification is in flight presents the
 *     non-dismissible "Still connecting…" sheet instead;
 *   - on success Android takes the announce branch (never the iOS-only
 *     `setAccessibilityFocus`): exactly one announcement, no focus move.
 */

import { fireEvent } from '@testing-library/react-native';
import React from 'react';
import { AccessibilityInfo, Platform } from 'react-native';

import { useCredentialStore } from '../../state/credential';
import { givenCredential, renderScreen, resetApi, waitFor } from '../../testing/screen';

type BeforeRemoveHandler = (event: {
  preventDefault: () => void;
  data: { action: unknown };
}) => void;

let mockBeforeRemoveHandler: BeforeRemoveHandler | null = null;

const mockNavigation = {
  addListener: jest.fn((event: string, handler: BeforeRemoveHandler) => {
    // Only the removal guard is recorded: focus/blur subscriptions (the
    // tab-focus hooks the screen's leaves now use) are unrelated to the
    // back-guard contract pinned here and must not read as an armed guard.
    if (event !== 'beforeRemove') return () => undefined;
    mockBeforeRemoveHandler = handler;
    return () => {
      if (mockBeforeRemoveHandler === handler) mockBeforeRemoveHandler = null;
    };
  }),
  dispatch: jest.fn(),
};

jest.mock('expo-router', () => {
  const ReactMock = require('react') as typeof React;
  const { getSearchParams } = require('../../testing/routerParams');
  const router = {
    push: jest.fn(),
    back: jest.fn(),
    replace: jest.fn(),
    dismiss: jest.fn(),
    canGoBack: jest.fn(() => true),
  };
  return {
    router,
    useRouter: () => router,
    useLocalSearchParams: () => getSearchParams(),
    useIsFocused: () => true,
    useNavigation: () => mockNavigation,
    Link: ({ children }: { children: React.ReactNode }) =>
      ReactMock.createElement(ReactMock.Fragment, null, children),
    Stack: { Screen: () => null },
  };
});

jest.mock('expo-screen-capture', () => ({
  preventScreenCaptureAsync: jest.fn(async () => undefined),
  allowScreenCaptureAsync: jest.fn(async () => undefined),
}));

jest.mock('expo-clipboard', () => ({
  setStringAsync: jest.fn(async () => true),
  getStringAsync: jest.fn(async () => ''),
}));

// connect.tsx imports the screen-capture guard from './_layout', whose
// module binds NetInfo at load; the real native state crashes this suite
// ("Cannot read properties of undefined (reading isInternetReachable)").
// Same inert mock as `connect.test.tsx` / `rootLayout.test.tsx`: no events,
// connected on fetch.
jest.mock('@react-native-community/netinfo', () => ({
  __esModule: true,
  default: {
    addEventListener: jest.fn(() => () => undefined),
    fetch: jest.fn(async () => ({ isConnected: true, isInternetReachable: true })),
  },
}));

/**
 * Android react-native, registered before the connect screen is required
 * below — same Object.create(actual) fake as the tabs suite, so the real
 * module's lazy getters stay lazy and only `Platform` is overridden.
 */
jest.doMock('react-native', () => {
  const actual = jest.requireActual<typeof import('react-native')>('react-native');
  const androidPlatform = { ...actual.Platform, OS: 'android' as const };
  const fake = Object.create(actual) as Record<string, unknown>;
  Object.defineProperty(fake, 'Platform', { value: androidPlatform });
  return fake;
});

// Required (not imported) after the doMock above, so the screen's Platform import binds to the android fake:
const ConnectScreen = require('../../app/connect')
  .default as typeof import('../../app/connect').default;

const REAL_CONNECT = useCredentialStore.getState().connect;
const VALID_KEY = 'sk-or-v1-abcdefghijklmnop';

const originalOS = Platform.OS;

function setSharedPlatformOS(os: string) {
  Object.defineProperty(Platform, 'OS', { value: os, configurable: true });
}

/**
 * Replaces the store's `connect` with a stub landing in the connected state
 * for `tier`, as in `connect.test.tsx`: the probe itself is credential-store
 * territory; this suite pins the screen's guard and announce behaviour.
 */
function givenConnect(tier: 'regular' | 'management') {
  const mockConnect = jest.fn(async (_secret: string) => {
    useCredentialStore.setState({
      status: 'connected',
      profile: { label: 'sk-or-v1-test…test', tier, userId: 'user_1' },
      error: null,
    });
  });
  useCredentialStore.setState({
    connect: mockConnect as unknown as (secret: string) => Promise<void>,
  });
  return mockConnect;
}

beforeEach(() => {
  resetApi();
  useCredentialStore.setState({ connect: REAL_CONNECT });
  mockNavigation.addListener.mockClear();
  mockNavigation.dispatch.mockClear();
  mockBeforeRemoveHandler = null;
  // The cached primitives (Sheet) read the shared Platform at render; the
  // screen module itself already bound the android fake at load.
  setSharedPlatformOS('android');
  expect(Platform.OS).toBe('android');
});

afterEach(() => {
  setSharedPlatformOS(originalOS);
});

describe('connect back guard on android (platform-android)', () => {
  it('arms no listener while the field is empty, and one once a secret is typed', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: null });

    expect(mockBeforeRemoveHandler).toBeNull();
    expect(mockNavigation.addListener).not.toHaveBeenCalledWith(
      'beforeRemove',
      expect.any(Function)
    );

    await fireEvent.changeText(result.getByLabelText('OpenRouter API key'), VALID_KEY);
    await waitFor(() => expect(mockBeforeRemoveHandler).not.toBeNull());
    expect(mockNavigation.addListener).toHaveBeenCalledWith('beforeRemove', expect.any(Function));
  });

  it('prevents back with a pasted secret, offers Keep editing, then dispatches on Discard', async () => {
    givenCredential(null);
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.changeText(result.getByLabelText('OpenRouter API key'), VALID_KEY);
    await waitFor(() => expect(mockBeforeRemoveHandler).not.toBeNull());

    const preventDefault = jest.fn();
    const action = { type: 'GO_BACK' };
    mockBeforeRemoveHandler?.({ preventDefault, data: { action } });

    expect(preventDefault).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(result.getByText('Discard the pasted key?')).toBeTruthy());
    expect(result.getByTestId('connect-discard-sheet')).toBeTruthy();

    // Keep editing closes the sheet and stays put, still holding the secret.
    await fireEvent.press(result.getByText('Keep editing'));
    await waitFor(() => expect(result.queryByText('Discard the pasted key?')).toBeNull());
    expect(result.getByLabelText('OpenRouter API key').props.value).toBe(VALID_KEY);
    expect(mockNavigation.dispatch).not.toHaveBeenCalled();

    // A second back attempt is intercepted again; Discard lets it through by
    // dispatching the held action — and the removal that dispatch triggers
    // is then allowed exactly once, without a second sheet.
    mockBeforeRemoveHandler?.({ preventDefault: jest.fn(), data: { action } });
    await waitFor(() => expect(result.getByText('Discard the pasted key?')).toBeTruthy());
    await fireEvent.press(result.getByText('Discard'));
    expect(mockNavigation.dispatch).toHaveBeenCalledWith(action);

    const allowedPreventDefault = jest.fn();
    mockBeforeRemoveHandler?.({ preventDefault: allowedPreventDefault, data: { action } });
    expect(allowedPreventDefault).not.toHaveBeenCalled();
  });

  it('presents the still-connecting sheet when back is pressed mid-verification', async () => {
    let finishConnect: () => void = () => {};
    const pending = new Promise<void>((resolve) => {
      finishConnect = () => {
        useCredentialStore.setState({
          status: 'connected',
          profile: { label: 'sk-or-v1-test…test', tier: 'regular', userId: 'user_1' },
          error: null,
        });
        resolve();
      };
    });
    useCredentialStore.setState({
      connect: jest.fn(() => pending) as unknown as (secret: string) => Promise<void>,
    });

    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.changeText(result.getByLabelText('OpenRouter API key'), VALID_KEY);
    await fireEvent.press(result.getByLabelText('Connect'));
    await waitFor(() =>
      expect(result.getByLabelText('Show').props.accessibilityState).toMatchObject({
        disabled: true,
      })
    );
    await waitFor(() => expect(mockBeforeRemoveHandler).not.toBeNull());

    const preventDefault = jest.fn();
    mockBeforeRemoveHandler?.({ preventDefault, data: { action: { type: 'GO_BACK' } } });

    expect(preventDefault).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(result.getByText('Still connecting…')).toBeTruthy());
    expect(result.getByTestId('connect-busy-sheet')).toBeTruthy();
    // The discard copy must not appear alongside the busy copy.
    expect(result.queryByText('Discard the pasted key?')).toBeNull();

    await fireEvent.press(result.getByText('Keep waiting'));
    await waitFor(() => expect(result.queryByText('Still connecting…')).toBeNull());

    finishConnect();
    await waitFor(() => expect(result.getByText('Connected')).toBeTruthy());
  });

  it('announces success on android instead of moving accessibility focus', async () => {
    const focusSpy = jest
      .spyOn(AccessibilityInfo, 'setAccessibilityFocus')
      .mockImplementation(() => undefined);
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    try {
      givenConnect('management');
      const result = await renderScreen(<ConnectScreen />, { tier: null });
      await fireEvent.changeText(result.getByLabelText('OpenRouter API key'), VALID_KEY);
      await fireEvent.press(result.getByText('Connect'));

      await waitFor(() => expect(result.getByText('Connected')).toBeTruthy());
      // Android/Web announce; iOS moves focus. Never both on one platform —
      // and on android it is the announce, with the connected tier named.
      expect(focusSpy).not.toHaveBeenCalled();
      expect(announceSpy).toHaveBeenCalledWith(
        expect.stringContaining('Connected — Management key')
      );
      // Exactly one *Connected* announcement (a debounced looks-valid hint
      // from typing may also announce, and is a different message).
      const connectedAnnouncements = announceSpy.mock.calls.filter(([message]) =>
        String(message).startsWith('Connected —')
      );
      expect(connectedAnnouncements).toHaveLength(1);
    } finally {
      focusSpy.mockRestore();
      announceSpy.mockRestore();
    }
  });
});
