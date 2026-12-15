/** Connect under Android: the back guard, and announce (never focus) on success.
 *
 * react-native is `jest.doMock`ed with `Platform.OS === 'android'` before the
 * screen is required, so its `Platform` import binds to the android fake;
 * the shared module's `Platform.OS` is mutated for the render instead. */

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
    // Only the removal guard is recorded; focus/blur subscriptions are not.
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

// Inert NetInfo mock: connect's import chain binds NetInfo at load, and the
// real native state crashes this suite.
jest.mock('@react-native-community/netinfo', () => ({
  __esModule: true,
  default: {
    addEventListener: jest.fn(() => () => undefined),
    fetch: jest.fn(async () => ({ isConnected: true, isInternetReachable: true })),
  },
}));

// Object.create(actual) fake: only `Platform` is overridden, lazy getters stay lazy.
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

// Stub `connect` landing in the connected state for `tier`.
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

    // Keep editing closes the sheet, still holding the secret.
    await fireEvent.press(result.getByText('Keep editing'));
    await waitFor(() => expect(result.queryByText('Discard the pasted key?')).toBeNull());
    expect(result.getByLabelText('OpenRouter API key').props.value).toBe(VALID_KEY);
    expect(mockNavigation.dispatch).not.toHaveBeenCalled();

    // A second back attempt re-intercepts; Discard dispatches the held
    // action, and the resulting removal is then allowed exactly once.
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
    //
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
      // Android announces (iOS moves focus) — never both.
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
