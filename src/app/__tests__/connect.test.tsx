/**
 * Connect — credential entry. Pins: whitespace-stripped submit through the
 * single change path; off-pattern keys warn but stay submittable; tier rows
 * change guidance only (never radios); arrival intent; success routing;
 * task-first order and first-run-only autoFocus.
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent } from '@testing-library/react-native';
import * as Clipboard from 'expo-clipboard';
import * as ScreenCapture from 'expo-screen-capture';
import React from 'react';
import { AccessibilityInfo, Keyboard, Linking, Platform, StyleSheet } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import ConnectScreen from '../connect';
import { ApiError } from '../../lib/api/errors';
import {
  clearCopiedSecretNow,
  rememberCopiedSecret,
  rememberCopiedSecretSecondary,
} from '../../lib/storage/clipboardSecret';
import * as vault from '../../lib/storage/vault';
import { useCredentialStore } from '../../state/credential';
import {
  givenCredential,
  render,
  renderScreen,
  resetApi,
  routerMock,
  setSearchParams,
  waitFor,
} from '../../testing/screen';
import { ThemeProvider } from '../../theme/ThemeProvider';

// Local expo-router mock: captures the beforeRemove handler so tests can
// raise the discard/busy sheets and re-enter it on dispatch, as real
// navigation does after Discard allows removal once.
type BeforeRemoveHandler = (event: {
  preventDefault: () => void;
  data: { action: unknown };
}) => void;
let mockBeforeRemoveHandler: BeforeRemoveHandler | null = null;
const mockNavigation = {
  addListener: jest.fn((_event: string, handler: BeforeRemoveHandler) => {
    mockBeforeRemoveHandler = handler;
    return () => {
      if (mockBeforeRemoveHandler === handler) mockBeforeRemoveHandler = null;
    };
  }),
  dispatch: jest.fn((action: unknown) => {
    mockBeforeRemoveHandler?.({ preventDefault: jest.fn(), data: { action } });
  }),
};

jest.mock('expo-router', () => {
  const React = require('react');
  const { getSearchParams } = require('../../testing/routerParams');
  const { getIsFocused } = require('../../testing/routerFocus');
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
    useIsFocused: () => getIsFocused(),
    useFocusEffect: (effect: () => void | (() => void)) => {
      const focused = getIsFocused();
      React.useEffect(() => (focused ? effect() : undefined), [effect, focused]);
    },
    useNavigation: () => mockNavigation,
    Link: ({ children }: { children: unknown }) =>
      React.createElement(React.Fragment, null, children),
    Stack: { Screen: () => null },
  };
});

jest.mock('expo-screen-capture', () => ({
  preventScreenCaptureAsync: jest.fn(async () => undefined),
  allowScreenCaptureAsync: jest.fn(async () => undefined),
  enableAppSwitcherProtectionAsync: jest.fn(async () => undefined),
  disableAppSwitcherProtectionAsync: jest.fn(async () => undefined),
}));

jest.mock('expo-clipboard', () => ({
  setStringAsync: jest.fn(async () => true),
  getStringAsync: jest.fn(async () => ''),
}));

jest.mock('../../lib/storage/clipboardSecret', () => ({
  rememberCopiedSecret: jest.fn(),
  rememberCopiedSecretSecondary: jest.fn(),
  clearCopiedSecretNow: jest.fn(async () => true),
}));

// Inert NetInfo mock: real native state crashes this suite's environment
// (same as rootLayout.test.tsx).
jest.mock('@react-native-community/netinfo', () => ({
  __esModule: true,
  default: {
    addEventListener: jest.fn(() => () => undefined),
    fetch: jest.fn(async () => ({ isConnected: true, isInternetReachable: true })),
  },
}));

const clipboard = Clipboard as unknown as {
  setStringAsync: jest.Mock<Promise<boolean>, [string]>;
  getStringAsync: jest.Mock<Promise<string>, []>;
};

const REAL_CONNECT = useCredentialStore.getState().connect;
const VALID_KEY = 'sk-or-v1-abcdefghijklmnop';
const WARNING_COLORS = ['#F0B429', '#8A5B00'];

/** Stub `connect` landing connected for `tier` (the probe itself is
 *  tested in the credential-store suite). */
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

/** Stub `connect` that always rejects with `error`. */
function givenRejectingConnect(error: ApiError) {
  const mockConnect = jest.fn(async (_secret: string) => {
    throw error;
  });
  useCredentialStore.setState({
    connect: mockConnect as unknown as (secret: string) => Promise<void>,
  });
  return mockConnect;
}

function setCanGoBack(value: boolean): void {
  (routerMock.canGoBack as jest.Mock).mockReturnValue(value);
}

function flatStyle(node: { props: { style?: unknown } }): Record<string, number | string> {
  return StyleSheet.flatten(node.props.style as never) as Record<string, number | string>;
}

function flattenedColor(node: { props: { style?: unknown } }): string | undefined {
  return flatStyle(node)?.color as string | undefined;
}

/** Connect stub whose probe stays pending until `finish` lands it connected. */
function givenPendingConnect() {
  let finish: () => void = () => {};
  const pending = new Promise<void>((resolve) => {
    finish = () => {
      useCredentialStore.setState({
        status: 'connected',
        profile: { label: 'sk-or-v1-test…test', tier: 'regular', userId: 'user_1' },
        error: null,
      });
      resolve();
    };
  });
  const mockConnect = jest.fn(() => pending);
  useCredentialStore.setState({
    connect: mockConnect as unknown as (secret: string) => Promise<void>,
  });
  return { mockConnect, finish };
}

/** Mount without `renderScreen`, which reseeds the store and would erase
 *  the seeded state these mounts exist to show. */
async function renderSeededConnect() {
  return render(
    <SafeAreaProvider
      initialMetrics={{
        frame: { x: 0, y: 0, width: 390, height: 844 },
        insets: { top: 47, left: 0, right: 0, bottom: 34 },
      }}
    >
      <QueryClientProvider client={new QueryClient()}>
        <ThemeProvider>
          <ConnectScreen />
        </ThemeProvider>
      </QueryClientProvider>
    </SafeAreaProvider>
  );
}

const keyField = (result: Awaited<ReturnType<typeof renderScreen>>) =>
  result.getByLabelText('OpenRouter API key');

// Spies restored centrally, so tests need no try/finally boilerplate.
const ephemeralSpies: jest.SpyInstance[] = [];
function givenEphemeralStorage(): void {
  ephemeralSpies.push(jest.spyOn(vault, 'isEphemeralStorage').mockReturnValue(true));
}
const accessibilitySpies: jest.SpyInstance[] = [];
function spyOnFocus() {
  const spy = jest
    .spyOn(AccessibilityInfo, 'setAccessibilityFocus')
    .mockImplementation(() => undefined);
  accessibilitySpies.push(spy);
  return spy;
}
function spyOnAnnounce() {
  const spy = jest
    .spyOn(AccessibilityInfo, 'announceForAccessibility')
    .mockImplementation(() => undefined);
  accessibilitySpies.push(spy);
  return spy;
}
afterEach(() => {
  while (ephemeralSpies.length > 0) ephemeralSpies.pop()?.mockRestore();
  while (accessibilitySpies.length > 0) accessibilitySpies.pop()?.mockRestore();
});

beforeEach(() => {
  resetApi();
  mockBeforeRemoveHandler = null;
  mockNavigation.addListener.mockClear();
  mockNavigation.dispatch.mockClear();
  useCredentialStore.setState({ connect: REAL_CONNECT });
  setCanGoBack(true);
  clipboard.getStringAsync.mockClear();
  clipboard.getStringAsync.mockResolvedValue('');
});

describe('task-first layout', () => {
  it('puts Connect before the key-type reference', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const tree = JSON.stringify(result.toJSON());
    const connectAt = tree.indexOf('"Connect"');
    expect(connectAt).toBeGreaterThan(-1);
    expect(tree.indexOf('PASTE A KEY')).toBeLessThan(connectAt);
    expect(connectAt).toBeLessThan(tree.indexOf('WHICH KEY DO YOU HAVE?'));
  });

  it('autoFocuses on a genuine first run', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    expect(keyField(result).props.autoFocus).toBe(true);
  });

  it('does not autoFocus when a credential already exists', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: 'regular' });
    expect(keyField(result).props.autoFocus).toBe(false);
  });

  it('does not autoFocus just after a disconnect (epoch has moved, profile has not)', async () => {
    // Epoch moved (disconnect): profile null alone looks like a first run.
    const result = await renderScreen(<ConnectScreen />, { tier: null, epoch: 2 });
    expect(keyField(result).props.autoFocus).toBe(false);
  });

  it('does not autoFocus before hydration has settled', async () => {
    // Cold-start deep link: no keyboard until hydration settles.
    const result = await renderScreen(<ConnectScreen />, { tier: null, hydrated: false });
    expect(keyField(result).props.autoFocus).toBe(false);
  });
});

describe('key-type rows', () => {
  it('are guidance buttons, never radios, and only change the guidance copy', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: null });

    const regular = result.getByLabelText(
      'I have a Regular inference key — show what it unlocks, recommended, currently showing this guidance'
    );
    const management = result.getByLabelText('I have a Management key — show what it unlocks');
    expect(regular.props.accessibilityRole).toBe('button');
    expect(management.props.accessibilityRole).toBe('button');
    expect(regular.props.accessibilityState?.selected).toBe(true);
    expect(management.props.accessibilityState?.selected).toBe(false);
    expect(result.queryByRole('radio')).toBeNull();
    expect(result.getByText('An inference key for completions and this key’s usage.')).toBeTruthy();

    await fireEvent.press(result.getByTestId('key-tier-management'));
    expect(
      result.getByText(/Management: balance, analytics and key control — no completions\./)
    ).toBeTruthy();
    expect(
      result.getByLabelText(
        'I have a Management key — show what it unlocks, currently showing this guidance'
      ).props.accessibilityRole
    ).toBe('button');
    expect(
      result.getByLabelText(
        'I have a Management key — show what it unlocks, currently showing this guidance'
      ).props.accessibilityState?.selected
    ).toBe(true);
    expect(result.getByLabelText(/Regular inference key.*recommended/)).toBeTruthy();
    expect(result.queryByLabelText(/Management key.*recommended/)).toBeNull();

    await fireEvent.press(result.getByLabelText('Why this matters'));
    expect(
      result.getByText('Cannot run inference — a Management key is rejected by /chat/completions.')
    ).toBeTruthy();
    expect(result.queryByText(/Cannot read the account balance/)).toBeNull();
  });

  it('states that the pasted key itself decides the tier', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    expect(
      result.getByText(
        'OpenRouter decides the key type from the key you paste — selecting a row below only changes this guidance.'
      )
    ).toBeTruthy();
  });

  it('keeps the tier-decides caption with the WHICH KEY rows, not in the preamble', async () => {
    // Caption precedes the rows it describes; preamble is title + verdict.
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const tree = JSON.stringify(result.toJSON());
    const captionAt = tree.indexOf('OpenRouter decides the key type');
    expect(captionAt).toBeGreaterThan(tree.indexOf('WHICH KEY DO YOU HAVE?'));
    expect(captionAt).toBeLessThan(tree.indexOf('Regular inference key'));
    // And the preamble above the field is title + verdict only.
    expect(tree.indexOf('Connect an account')).toBeLessThan(
      tree.indexOf('An inference key for completions')
    );
    expect(tree.indexOf('An inference key for completions')).toBeLessThan(
      tree.indexOf('PASTE A KEY')
    );
  });

  it('names the deciding powers in the Why-this-matters detail for both tiers', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.press(result.getByLabelText('Why this matters'));
    // Membership is read-only for a regular key: under "cannot read", never "manage".
    expect(result.getByText(/BYOK provider credentials, workspace budgets/)).toBeTruthy();
    expect(
      result.getByText(/or the organization member list, and cannot manage BYOK/)
    ).toBeTruthy();
    expect(result.getByText(/workspace budgets or guardrails/)).toBeTruthy();
    expect(result.queryByText(/cannot manage[^.]*organization members/)).toBeNull();

    await fireEvent.press(result.getByTestId('key-tier-management'));
    // Management manages budgets/guardrails but only READs the member list.
    expect(
      result.getByText(
        /BYOK provider credentials, workspace budgets and guardrails; reads the organization member list/
      )
    ).toBeTruthy();
    expect(result.queryByText(/manages API keys.*organization members/)).toBeNull();
  });

  it('reads each Why-this-matters bullet as one Available/Not available stop', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.press(result.getByLabelText('Why this matters'));
    // One Available/Not available stop per bullet (meaning in words).
    expect(result.getByLabelText(/Available: On OpenRouter it runs completions/)).toBeTruthy();
    expect(result.getByLabelText(/Not available: Cannot read the account balance/)).toBeTruthy();
  });
});

describe('arrival intent', () => {
  it('shows management guidance and recommendation when arriving with intent=management', async () => {
    setSearchParams({ intent: 'management' });
    const result = await renderScreen(<ConnectScreen />, { tier: null });

    expect(
      result.getByText(/Management: balance, analytics and key control — no completions\./)
    ).toBeTruthy();
    expect(result.queryByText('An inference key for completions and this key’s usage.')).toBeNull();
    const management = result.getByLabelText(
      'I have a Management key — show what it unlocks, recommended, currently showing this guidance'
    );
    expect(management.props.accessibilityState?.selected).toBe(true);
    expect(
      result.getByLabelText('I have a Regular inference key — show what it unlocks')
    ).toBeTruthy();
    expect(result.queryByLabelText(/Regular inference key.*recommended/)).toBeNull();

    // Recommendation stays on the arrival tier after switching guidance.
    await fireEvent.press(result.getByTestId('key-tier-regular'));
    expect(result.getByLabelText(/Management key.*recommended/)).toBeTruthy();
    expect(result.queryByLabelText(/Regular inference key.*recommended/)).toBeNull();
  });

  it('keeps regular guidance and recommendation with no intent param', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    expect(result.getByText('An inference key for completions and this key’s usage.')).toBeTruthy();
    expect(
      result.getByLabelText(
        'I have a Regular inference key — show what it unlocks, recommended, currently showing this guidance'
      ).props.accessibilityState?.selected
    ).toBe(true);
    expect(result.queryByLabelText(/Management key.*recommended/)).toBeNull();
  });

  it('treats intent=regular like the default', async () => {
    setSearchParams({ intent: 'regular' });
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    expect(result.getByText('An inference key for completions and this key’s usage.')).toBeTruthy();
    expect(result.getByLabelText(/Regular inference key.*recommended/)).toBeTruthy();
    expect(result.queryByLabelText(/Management key.*recommended/)).toBeNull();
  });

  it('ignores an unknown intent value and falls back to regular', async () => {
    setSearchParams({ intent: 'bogus' });
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    expect(result.getByText('An inference key for completions and this key’s usage.')).toBeTruthy();
    expect(result.getByLabelText(/Regular inference key.*recommended/)).toBeTruthy();
    expect(result.queryByLabelText(/Management key.*recommended/)).toBeNull();
  });

  it('honours the first value of a repeated intent param', async () => {
    setSearchParams({ intent: ['management', 'regular'] });
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    expect(
      result.getByText(/Management: balance, analytics and key control — no completions\./)
    ).toBeTruthy();
    expect(result.getByLabelText(/Management key.*recommended/)).toBeTruthy();
  });
});

describe('the already-connected notice', () => {
  it('warns that connecting another key replaces the stored one', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: 'regular' });
    expect(
      result.getByText('A key is already stored on this device — connecting another replaces it.')
    ).toBeTruthy();
  });

  it('shows no replacement notice on a genuine first run', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    expect(result.queryByText(/already stored on this device/)).toBeNull();
  });
});

describe('the looks-valid signal', () => {
  it('renders an off-pattern key in the warning tone, and a good key is not warning', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const field = keyField(result);

    await fireEvent.changeText(field, 'sk-or-v1-short');
    const warningHint = result.getByText(/does not look like an OpenRouter key/);
    expect(WARNING_COLORS).toContain(flattenedColor(warningHint));

    // Field escalates too: warning border + 16pt input.
    const rowStyle = () =>
      StyleSheet.flatten(field.parent?.props.style as never) as { borderColor?: string };
    expect(WARNING_COLORS).toContain(rowStyle().borderColor);
    const inputStyle = StyleSheet.flatten(field.props.style as never) as { fontSize?: number };
    expect(inputStyle.fontSize).toBe(16);

    await fireEvent.changeText(field, VALID_KEY);
    const validHint = result.getByText(/Looks like an OpenRouter key/);
    expect(WARNING_COLORS).not.toContain(flattenedColor(validHint));
    expect(WARNING_COLORS).not.toContain(rowStyle().borderColor);
  });

  it('keeps submit enabled for an off-pattern key (the server stays authoritative)', async () => {
    const mockConnect = givenConnect('regular');
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.changeText(keyField(result), 'not-a-key-at-all');
    const connectButton = result.getByLabelText('Connect');
    expect(connectButton.props.accessibilityState).toMatchObject({ disabled: false });
    await fireEvent.press(connectButton);
    await waitFor(() => expect(mockConnect).toHaveBeenCalledWith('not-a-key-at-all'));
  });
});

describe('paste', () => {
  it('fills the field from the clipboard through the change path', async () => {
    clipboard.getStringAsync.mockResolvedValue(`  ${VALID_KEY}\n`);
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.press(result.getByLabelText('Paste'));
    await waitFor(() => {
      expect(keyField(result).props.value).toBe(VALID_KEY);
    });
    expect(clipboard.getStringAsync).toHaveBeenCalledTimes(1);
    // And the pasted value validates like typed input does.
    expect(result.getByText(/Looks like an OpenRouter key/)).toBeTruthy();
  });
});

describe('submit', () => {
  it('connects the whitespace-stripped key and dismisses the keyboard first', async () => {
    const dismissSpy = jest.spyOn(Keyboard, 'dismiss').mockImplementation(() => {});
    try {
      const mockConnect = givenConnect('regular');
      const result = await renderScreen(<ConnectScreen />, { tier: null });
      // Wrapped as if from email: display stays raw, probe gets stripped.
      const raw = ' sk-or-v1-abcd efgh\n ijklmnop ';
      const field = keyField(result);
      await fireEvent.changeText(field, raw);
      expect(field.props.value).toBe(raw);
      await waitFor(() =>
        expect(result.getByLabelText('Connect').props.accessibilityState).toMatchObject({
          disabled: false,
        })
      );

      await fireEvent.press(result.getByLabelText('Connect'));
      await waitFor(() => expect(mockConnect).toHaveBeenCalledWith(VALID_KEY));
      expect(dismissSpy).toHaveBeenCalled();
    } finally {
      dismissSpy.mockRestore();
    }
  });

  it('disables Show/Hide and Paste while verification is in flight', async () => {
    const { finish: finishConnect } = givenPendingConnect();
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.changeText(keyField(result), VALID_KEY);
    await fireEvent.press(result.getByLabelText('Connect'));

    await waitFor(() =>
      expect(result.getByLabelText('Show').props.accessibilityState).toMatchObject({
        disabled: true,
      })
    );
    expect(result.getByLabelText('Paste').props.accessibilityState).toMatchObject({
      disabled: true,
    });

    finishConnect();
    await waitFor(() => expect(result.getByText('Connected')).toBeTruthy());
  });
});

describe('success routing', () => {
  it('replaces to Overview for a management key when there is no back stack', async () => {
    givenCredential(null);
    setCanGoBack(false);
    givenConnect('management');
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.changeText(keyField(result), VALID_KEY);
    await fireEvent.press(result.getByLabelText('Connect'));

    await waitFor(() => expect(result.getByText('Connected')).toBeTruthy());
    expect(result.getByText('Next: see your balance and analytics on Overview.')).toBeTruthy();
    expect(result.queryByText(/Reads the account balance/)).toBeNull();

    await fireEvent.press(result.getByLabelText('Go to Overview'));
    expect(routerMock.replace).toHaveBeenCalledWith('/');
    expect(routerMock.back).not.toHaveBeenCalled();
  });

  it('replaces to the model catalog for a regular key when there is no back stack', async () => {
    setCanGoBack(false);
    givenConnect('regular');
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.changeText(keyField(result), VALID_KEY);
    await fireEvent.press(result.getByLabelText('Connect'));

    await waitFor(() => expect(result.getByText('Connected')).toBeTruthy());
    await fireEvent.press(result.getByLabelText('Browse models'));
    expect(routerMock.replace).toHaveBeenCalledWith('/(tabs)/models');
  });

  it('keeps Done/back behaviour when there is a back stack', async () => {
    givenConnect('management');
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.changeText(keyField(result), VALID_KEY);
    await fireEvent.press(result.getByLabelText('Connect'));

    await waitFor(() => expect(result.getByText('Connected')).toBeTruthy());
    await fireEvent.press(result.getByLabelText('Done'));
    expect(routerMock.back).toHaveBeenCalledTimes(1);
    expect(routerMock.replace).not.toHaveBeenCalled();
  });
});

describe('first-run layout and success announcement', () => {
  it('puts GET A KEY below PASTE A KEY on a genuine first run', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const tree = JSON.stringify(result.toJSON());
    expect(tree.indexOf('GET A KEY')).toBeGreaterThan(-1);
    expect(tree.indexOf('GET A KEY')).toBeGreaterThan(tree.indexOf('PASTE A KEY'));
    expect(tree.indexOf('PASTE A KEY')).toBeLessThan(tree.indexOf('WHICH KEY DO YOU HAVE?'));
  });

  it('announces success exactly once and carries no duplicate Connected icon label', async () => {
    const focusSpy = spyOnFocus();
    const announceSpy = spyOnAnnounce();
    givenConnect('management');
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.changeText(keyField(result), VALID_KEY);
    await fireEvent.press(result.getByText('Connect'));
    await waitFor(() => expect(result.getByText('Connected')).toBeTruthy());
    // iOS moves focus; other platforms announce. Never both.
    const total = focusSpy.mock.calls.length + announceSpy.mock.calls.length;
    expect(total).toBe(1);
    expect(result.queryAllByLabelText(/Connected —/)).toHaveLength(0);
    expect(result.getByText('Connected').props.accessibilityRole).toBe('header');
    expect(
      result.getByText('The key is stored on this device only and is never shown in full again.')
    ).toBeTruthy();
  });

  it('engages capture protection before reveal and does not churn it per keystroke', async () => {
    const prevent = ScreenCapture.preventScreenCaptureAsync as jest.Mock;
    const allow = ScreenCapture.allowScreenCaptureAsync as jest.Mock;
    prevent.mockClear();
    allow.mockClear();
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const field = keyField(result);
    await fireEvent.changeText(field, VALID_KEY);
    await fireEvent.press(result.getByLabelText('Show'));
    await waitFor(() => expect(prevent).toHaveBeenCalled());
    allow.mockClear();
    await fireEvent.changeText(field, VALID_KEY + 'x');
    expect(allow).not.toHaveBeenCalled();
  });

  it('releases capture protection when unmounted during the async engage', async () => {
    const prevent = ScreenCapture.preventScreenCaptureAsync as jest.Mock;
    const allow = ScreenCapture.allowScreenCaptureAsync as jest.Mock;
    let resolveEngage: () => void = () => {};
    prevent.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveEngage = () => resolve();
        })
    );
    allow.mockClear();
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.changeText(keyField(result), VALID_KEY);
    await fireEvent.press(result.getByLabelText('Show'));
    // Back out mid-engage: the hold releases when it lands.
    await act(async () => {
      result.unmount();
    });
    resolveEngage();
    await waitFor(() => expect(allow).toHaveBeenCalled());
    prevent.mockImplementation(async () => undefined);
  });
});

describe('capture protection unavailable', () => {
  it('reveals anyway when prevention fails, and says protection is unavailable', async () => {
    const prevent = ScreenCapture.preventScreenCaptureAsync as jest.Mock;
    prevent.mockRejectedValueOnce(new Error('unavailable'));
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.changeText(keyField(result), VALID_KEY);
    await fireEvent.press(result.getByLabelText('Show'));
    await waitFor(() =>
      expect(result.getByText(/Screen-capture protection is unavailable/)).toBeTruthy()
    );
    // Revealing also names keyboard-app exposure.
    expect(result.getByText(/keyboard app can also see what you type/)).toBeTruthy();
    // The user's own key is not hidden from them by a protection failure.
    expect(result.getByLabelText('Hide')).toBeTruthy();
  });

  it('warns while shown when only the app-switcher blur fails to engage', async () => {
    // Only the app-switcher blur failed: still reveal, swap footer warning.
    const enable = ScreenCapture.enableAppSwitcherProtectionAsync as jest.Mock;
    enable.mockRejectedValueOnce(new Error('unavailable'));
    const originalOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    try {
      const result = await renderScreen(<ConnectScreen />, { tier: null });
      await fireEvent.changeText(keyField(result), VALID_KEY);
      await fireEvent.press(result.getByLabelText('Show'));
      await waitFor(() =>
        expect(result.getByText(/can be captured while shown\. Your keyboard app/)).toBeTruthy()
      );
      expect(result.getByLabelText('Hide')).toBeTruthy();
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    }
  });
});

describe('prominent pre-entry disclosure', () => {
  const DESTINATION = 'openrouter.ai to verify';
  it('states destination/storage above the field on a first run', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const tree = JSON.stringify(result.toJSON());
    expect(tree.indexOf('PASTE A KEY')).toBeLessThan(tree.indexOf(DESTINATION));
    expect(tree.indexOf(DESTINATION)).toBeLessThan(tree.indexOf('sk-or-v1-'));
  });

  it('states destination/storage above the field for a returning user', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: 'regular' });
    const tree = JSON.stringify(result.toJSON());
    expect(tree.indexOf('PASTE A KEY')).toBeLessThan(tree.indexOf(DESTINATION));
    expect(tree.indexOf(DESTINATION)).toBeLessThan(tree.indexOf('sk-or-v1-'));
  });

  it('puts the Management consequence above the field for a management arrival', async () => {
    setSearchParams({ intent: 'management' });
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const tree = JSON.stringify(result.toJSON());
    expect(tree.indexOf('can create, edit and delete every key')).toBeLessThan(
      tree.indexOf('PASTE A KEY')
    );
    expect(tree.indexOf('can create, edit and delete every key')).toBeLessThan(
      tree.indexOf('sk-or-v1-')
    );
  });

  it('surfaces the Management consequence above the field once that row is tapped', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.press(result.getByTestId('key-tier-management'));
    const tree = JSON.stringify(result.toJSON());
    expect(tree.indexOf('can create, edit and delete every key')).toBeLessThan(
      tree.indexOf('sk-or-v1-')
    );
  });

  it('renders the Management consequence exactly once (above the field, not under GET A KEY)', async () => {
    setSearchParams({ intent: 'management' });
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const tree = JSON.stringify(result.toJSON());
    expect(tree.split('can create, edit and delete every key')).toHaveLength(2);
  });
});

describe('ephemeral-storage (web) wording', () => {
  // `isEphemeralStorage` is a module-level Platform fact, so spy on the
  // vault export the screen reads (restored in afterEach).
  it('discloses memory-only storage above the field, not device storage', async () => {
    givenEphemeralStorage();
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    expect(
      result.getByText(
        'Only to openrouter.ai to verify; stored only in memory for this browsing session — any script on this origin could read it.'
      )
    ).toBeTruthy();
    expect(result.queryByText('Only to openrouter.ai to verify; stored here.')).toBeNull();
  });

  it('says memory-only storage on the success notice, not "on this device"', async () => {
    givenEphemeralStorage();
    givenConnect('regular');
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.changeText(keyField(result), VALID_KEY);
    await fireEvent.press(result.getByLabelText('Connect'));
    await waitFor(() => expect(result.getByText('Connected')).toBeTruthy());
    expect(
      result.getByText(
        'Stored only in memory for this browsing session — any script on this origin could read it. It is never shown in full again.'
      )
    ).toBeTruthy();
    expect(
      result.queryByText('The key is stored on this device only and is never shown in full again.')
    ).toBeNull();
  });
});

describe('sheet return focus', () => {
  // Sheets are raised by beforeRemove, never a button press: returnFocus
  // targets Connect. Raise via the captured handler, fire onDismiss.
  type TreeNode = {
    props?: Record<string, unknown>;
    children?: unknown[];
  };
  const walkTree = (node: unknown, visit: (node: TreeNode) => void): void => {
    if (!node || typeof node !== 'object') return;
    const current = node as TreeNode;
    visit(current);
    (Array.isArray(current.children) ? current.children : []).forEach((child) =>
      walkTree(child, visit)
    );
  };
  const fireModalDismissFor = (root: unknown, sheetTestID: string): void => {
    const holder: { node: TreeNode | null } = { node: null };
    walkTree(root, (node) => {
      if (
        !holder.node &&
        node.props?.testID === sheetTestID &&
        typeof node.props?.onDismiss === 'function' &&
        'visible' in (node.props ?? {})
      ) {
        holder.node = node;
      }
    });
    expect(holder.node).not.toBeNull();
    (holder.node?.props?.onDismiss as (() => void) | undefined)?.();
  };
  const raiseBackGuardSheet = async (): Promise<void> => {
    await waitFor(() => expect(mockBeforeRemoveHandler).not.toBeNull());
    await act(async () => {
      mockBeforeRemoveHandler?.({
        preventDefault: jest.fn(),
        data: { action: { type: 'GO_BACK' } },
      });
    });
  };
  const originalOS = Platform.OS;
  const setPlatformOS = (os: string): void => {
    Object.defineProperty(Platform, 'OS', { value: os, configurable: true });
  };

  afterEach(() => {
    setPlatformOS(originalOS);
  });

  it('returns focus to Connect when the discard sheet dismisses', async () => {
    setPlatformOS('ios');
    const focusSpy = spyOnFocus();
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.changeText(keyField(result), VALID_KEY);
    await raiseBackGuardSheet();
    await waitFor(() => expect(result.getByText('Discard the pasted key?')).toBeTruthy());

    focusSpy.mockClear();
    await act(async () => {
      fireModalDismissFor(result.root, 'connect-discard-sheet');
    });
    expect(focusSpy).toHaveBeenCalled();
    const calls = focusSpy.mock.calls;
    const target = calls[calls.length - 1]?.[0] as {
      props?: { accessibilityLabel?: unknown };
    } | null;
    expect(target?.props?.accessibilityLabel).toBe('Connect');
  });

  it('returns focus to Connect when the busy sheet dismisses', async () => {
    setPlatformOS('ios');
    const focusSpy = spyOnFocus();
    const { finish: finishConnect } = givenPendingConnect();
    try {
      const result = await renderScreen(<ConnectScreen />, { tier: null });
      await fireEvent.changeText(keyField(result), VALID_KEY);
      await fireEvent.press(result.getByLabelText('Connect'));
      await waitFor(() =>
        expect(result.getByLabelText('Show').props.accessibilityState).toMatchObject({
          disabled: true,
        })
      );
      await raiseBackGuardSheet();
      await waitFor(() => expect(result.getByText('Still connecting…')).toBeTruthy());

      focusSpy.mockClear();
      await act(async () => {
        fireModalDismissFor(result.root, 'connect-busy-sheet');
      });
      expect(focusSpy).toHaveBeenCalled();
      const calls = focusSpy.mock.calls;
      const target = calls[calls.length - 1]?.[0] as {
        props?: { accessibilityLabel?: unknown };
      } | null;
      expect(target?.props?.accessibilityLabel).toBe('Connect');

      finishConnect();
      await waitFor(() => expect(result.getByText('Connected')).toBeTruthy());
    } finally {
      finishConnect();
      focusSpy.mockRestore();
    }
  });
});

describe('submit guards and clipboard hygiene', () => {
  beforeEach(() => {
    (rememberCopiedSecret as jest.Mock).mockClear();
    (rememberCopiedSecretSecondary as jest.Mock).mockClear();
    (clearCopiedSecretNow as jest.Mock).mockClear();
  });

  it('ignores a second synchronous submit while one is in flight', async () => {
    const { mockConnect, finish } = givenPendingConnect();
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.changeText(keyField(result), VALID_KEY);
    await fireEvent.press(result.getByLabelText('Connect'));
    await fireEvent.press(result.getByLabelText('Connect'));
    expect(mockConnect).toHaveBeenCalledTimes(1);
    finish();
    await waitFor(() => expect(result.getByText('Connected')).toBeTruthy());
  });

  it('silently ignores a cancelled (superseded) connect result', async () => {
    useCredentialStore.setState({
      connect: jest.fn(async () => {
        throw new ApiError({ kind: 'cancelled', message: 'cancelled' });
      }) as unknown as (secret: string) => Promise<void>,
    });
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.changeText(keyField(result), VALID_KEY);
    await fireEvent.press(result.getByLabelText('Connect'));
    await waitFor(() =>
      expect(result.getByLabelText('Connect').props.accessibilityState).toMatchObject({
        disabled: false,
      })
    );
    // No false success, no error, and the typed secret is not erased.
    expect(result.queryByText('Connected')).toBeNull();
    expect(keyField(result).props.value).toBe(VALID_KEY);
  });

  it('clears the submitted secret from the clipboard after a successful connect', async () => {
    givenConnect('regular');
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.changeText(keyField(result), VALID_KEY);
    await fireEvent.press(result.getByLabelText('Connect'));
    await waitFor(() => expect(result.getByText('Connected')).toBeTruthy());
    // Secondary slot only (never the primary registration).
    expect(rememberCopiedSecretSecondary).toHaveBeenCalledWith(VALID_KEY);
    expect(rememberCopiedSecret).not.toHaveBeenCalled();
    expect(clearCopiedSecretNow).toHaveBeenCalled();
  });

  it('registers at entry but does not clear the clipboard when the probe fails', async () => {
    useCredentialStore.setState({
      connect: jest.fn(async () => {
        throw new ApiError({ kind: 'bad_request', message: 'Nope.' });
      }) as unknown as (secret: string) => Promise<void>,
    });
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.changeText(keyField(result), VALID_KEY);
    await fireEvent.press(result.getByLabelText('Connect'));
    await waitFor(() => expect(result.queryByText('Nope.')).not.toBeNull());
    expect(rememberCopiedSecret).not.toHaveBeenCalled();
    // Entry-time registration only; the failed probe clears nothing.
    expect(rememberCopiedSecretSecondary).toHaveBeenCalledWith(VALID_KEY);
    expect(clearCopiedSecretNow).not.toHaveBeenCalled();
  });
});

describe('paste races, caps and reveal state', () => {
  it('does not let a late clipboard read overwrite in-progress typing', async () => {
    let resolvePaste: (v: string) => void = () => {};
    clipboard.getStringAsync.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          resolvePaste = resolve;
        })
    );
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.press(result.getByLabelText('Paste'));
    await fireEvent.changeText(keyField(result), VALID_KEY);
    resolvePaste('sk-or-v1-pastedpastedpasted');
    await waitFor(() => expect(keyField(result).props.value).toBe(VALID_KEY));
  });

  it('caps an unbounded paste/typing at 512 characters', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.changeText(keyField(result), 'x'.repeat(600));
    expect(keyField(result).props.value).toHaveLength(512);
    expect(keyField(result).props.maxLength).toBe(512);
  });

  it('exposes expanded state on Show/Hide', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.changeText(keyField(result), VALID_KEY);
    expect(result.getByLabelText('Show').props.accessibilityState).toMatchObject({
      expanded: false,
    });
    await fireEvent.press(result.getByLabelText('Show'));
    await waitFor(() =>
      expect(result.getByLabelText('Hide').props.accessibilityState).toMatchObject({
        expanded: true,
      })
    );
  });

  it('routes web announcements through the singleton region only, never a screen-local one', async () => {
    // announce() writes the singleton web region; no screen-local one.
    const descriptor = Object.getOwnPropertyDescriptor(Platform, 'OS');
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    const node = {
      textContent: '',
      style: { cssText: '' },
      setAttribute: jest.fn(),
    };
    const originalDocument = globalThis.document;
    Object.defineProperty(globalThis, 'document', {
      value: {
        createElement: () => node,
        body: { appendChild: jest.fn(), contains: () => true },
        documentElement: { appendChild: jest.fn() },
        // The Retry-After tick listens on document visibility on web.
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
      },
      configurable: true,
    });
    try {
      const result = await renderScreen(<ConnectScreen />, { tier: null });
      await fireEvent.press(result.getByTestId('key-tier-management'));
      await waitFor(() => {
        expect(node.textContent).toContain('balance, analytics and key control');
      });
      expect(result.queryByTestId('connect-live-region')).toBeNull();
      // A re-press re-announces (singleton alternates its suffix).
      const first = node.textContent;
      await fireEvent.press(result.getByTestId('key-tier-management'));
      await waitFor(() => expect(node.textContent).not.toBe(first));
      expect(node.textContent).toContain('balance, analytics and key control');
    } finally {
      Object.defineProperty(globalThis, 'document', {
        value: originalDocument,
        configurable: true,
      });
      if (descriptor) Object.defineProperty(Platform, 'OS', descriptor);
      else Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    }
  });
});

describe('rejection path — a typo costs only a retry', () => {
  const UNAUTHORIZED = new ApiError({
    kind: 'unauthorized',
    message: 'OpenRouter rejected that key.',
  });

  it('shows the rejection, keeps the typed secret, and resets busy', async () => {
    givenRejectingConnect(UNAUTHORIZED);
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const field = keyField(result);
    await fireEvent.changeText(field, VALID_KEY);
    await fireEvent.press(result.getByLabelText('Connect'));

    await waitFor(() => expect(result.getByText('OpenRouter rejected that key.')).toBeTruthy());
    expect(result.getByText(/create a new regular key/)).toBeTruthy();
    expect(field.props.value).toBe(VALID_KEY);
    await waitFor(() =>
      expect(result.getByLabelText('Connect').props.accessibilityState).toMatchObject({
        disabled: false,
      })
    );
    expect(result.queryByLabelText('Try again')).toBeNull();
    expect(result.getByLabelText('Clear the key and try another')).toBeTruthy();
    // Registered at entry; the failed probe neither registers anew nor clears.
    expect(rememberCopiedSecret).not.toHaveBeenCalled();
    expect(rememberCopiedSecretSecondary).toHaveBeenCalledWith(VALID_KEY);
    expect(clearCopiedSecretNow).not.toHaveBeenCalled();
  });

  it('clears the error when the user starts correcting the key', async () => {
    givenRejectingConnect(UNAUTHORIZED);
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const field = keyField(result);
    await fireEvent.changeText(field, VALID_KEY);
    await fireEvent.press(result.getByLabelText('Connect'));
    await waitFor(() => expect(result.getByText('OpenRouter rejected that key.')).toBeTruthy());

    await fireEvent.changeText(field, VALID_KEY + 'x');
    await waitFor(() => expect(result.queryByText('OpenRouter rejected that key.')).toBeNull());
  });

  it('Clear the key and try another empties the field and clears the store error', async () => {
    const clearErrorSpy = jest.fn(() => {
      useCredentialStore.setState({ error: null });
    });
    useCredentialStore.setState({
      clearError: clearErrorSpy as unknown as () => void,
    });
    givenRejectingConnect(UNAUTHORIZED);
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const field = keyField(result);
    await fireEvent.changeText(field, VALID_KEY);
    await fireEvent.press(result.getByLabelText('Connect'));
    await waitFor(() => expect(result.getByText('OpenRouter rejected that key.')).toBeTruthy());

    // Submit also calls clearError; isolate the Clear press.
    clearErrorSpy.mockClear();
    await fireEvent.press(result.getByLabelText('Clear the key and try another'));

    expect(clearErrorSpy).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(result.queryByText('OpenRouter rejected that key.')).toBeNull());
    expect(field.props.value).toBe('');
  });

  it('retryable rejection leaves Connect as the single retry control, which resubmits the same trimmed key', async () => {
    const mockConnect = givenRejectingConnect(
      new ApiError({ kind: 'offline', message: 'You appear to be offline.' })
    );
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const field = keyField(result);
    // Wrapped as if copied from an email: the retry must resubmit stripped.
    await fireEvent.changeText(field, `  ${VALID_KEY}\n`);
    await fireEvent.press(result.getByLabelText('Connect'));

    await waitFor(() => expect(result.getByText('You appear to be offline.')).toBeTruthy());
    expect(mockConnect).toHaveBeenCalledWith(VALID_KEY);
    expect(result.queryByLabelText('Clear the key and try another')).toBeNull();
    expect(result.queryByLabelText('Try again')).toBeNull();

    await fireEvent.press(result.getByLabelText('Connect'));
    await waitFor(() => expect(mockConnect).toHaveBeenCalledTimes(2));
    expect(mockConnect).toHaveBeenLastCalledWith(VALID_KEY);
    expect(field.props.value).toBe(`  ${VALID_KEY}\n`);
    await waitFor(() =>
      expect(result.getByLabelText('Connect').props.accessibilityState).toMatchObject({
        disabled: false,
      })
    );
  });

  it('renders the mount-seeded invalid-store error on arrival', async () => {
    // Manual mount: renderScreen reseeds the store, erasing this state.
    useCredentialStore.setState({
      status: 'invalid',
      profile: null,
      hydrated: true,
      epoch: 1,
      error: new ApiError({ kind: 'unauthorized', message: 'The stored key was rejected.' }),
      connect: REAL_CONNECT,
    });
    const result = await renderSeededConnect();

    expect(result.getByText('The stored key was rejected.')).toBeTruthy();
    expect(result.getByLabelText('Clear the key and try another')).toBeTruthy();
    expect(keyField(result).props.value).toBe('');
    // Shown-once seeds clear from the store so a remount doesn't reseed.
    await waitFor(() => expect(useCredentialStore.getState().error).toBeNull());
  });

  it('renders a mount-seeded disconnected clipboard-clear error and retains it in the store for the Settings retry', async () => {
    // Manual mount: renderScreen would reseed first. A failed sweep lands
    // `disconnected` + error — gating the seed on `invalid` hid it.
    const seededError = new ApiError({
      kind: 'unknown',
      message: 'The copied key could not be cleared from the clipboard.',
      retryable: true,
    });
    useCredentialStore.setState({
      status: 'disconnected',
      profile: null,
      hydrated: true,
      epoch: 1,
      error: seededError,
      connect: REAL_CONNECT,
    });
    const first = await renderSeededConnect();
    expect(first.getByText('The copied key could not be cleared from the clipboard.')).toBeTruthy();
    // Shown here from the seeded copy but retained in the store for
    // Settings' retry — clearing it destroyed that surface.
    await waitFor(() =>
      expect(useCredentialStore.getState().error?.message).toBe(
        'The copied key could not be cleared from the clipboard.'
      )
    );

    await act(async () => {
      first.unmount();
    });
    expect(useCredentialStore.getState().error?.message).toBe(
      'The copied key could not be cleared from the clipboard.'
    );
    const second = await renderSeededConnect();
    expect(
      second.getByText('The copied key could not be cleared from the clipboard.')
    ).toBeTruthy();
  });

  it('offers no Try again for a seeded retryable error while the field is empty', async () => {
    // Manual mount as above. An unconditional retry would replace the
    // explanation with 'Paste a key first.'.
    const seededError = new ApiError({
      kind: 'unknown',
      message: 'The copied key could not be cleared from the clipboard.',
      retryable: true,
    });
    useCredentialStore.setState({
      status: 'disconnected',
      profile: null,
      hydrated: true,
      epoch: 1,
      error: seededError,
      connect: REAL_CONNECT,
    });
    const result = await renderSeededConnect();

    expect(
      result.getByText('The copied key could not be cleared from the clipboard.')
    ).toBeTruthy();
    expect(result.queryByLabelText('Try again')).toBeNull();
    expect(result.queryByText('Paste a key first.')).toBeNull();
  });

  it('an empty clipboard read leaves typed contents untouched', async () => {
    clipboard.getStringAsync.mockResolvedValue('');
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const field = keyField(result);
    await fireEvent.changeText(field, VALID_KEY);

    await fireEvent.press(result.getByLabelText('Paste'));
    await waitFor(() => {
      expect(clipboard.getStringAsync).toHaveBeenCalledTimes(1);
      expect(field.props.value).toBe(VALID_KEY);
    });
  });

  it('a refused clipboard read leaves typed contents untouched', async () => {
    clipboard.getStringAsync.mockRejectedValueOnce(new Error('Clipboard unavailable.'));
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const field = keyField(result);
    await fireEvent.changeText(field, VALID_KEY);

    await fireEvent.press(result.getByLabelText('Paste'));
    await waitFor(() => {
      expect(clipboard.getStringAsync).toHaveBeenCalledTimes(1);
      expect(field.props.value).toBe(VALID_KEY);
    });
  });
});

describe('stable layout: reserved notice slots, card header, inline error', () => {
  it('reserves three caption lines for the footer notice in both hint and warning states', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const hint = result.getByText('The key is checked against OpenRouter before it is saved.');
    // Longest notice: 3 lines at 1x → 6 scaled lines at fontScale 2: 18 × 2 × 6.
    expect(flatStyle(hint.parent as never).minHeight).toBe(216);

    await fireEvent.changeText(keyField(result), 'sk-or-v1-short');
    const warning = result.getByText(/does not look like an OpenRouter key/);
    expect(flatStyle(warning.parent as never).minHeight).toBe(216);
  });

  it('grows the footer slot to the measured line count when a wrap beats the estimate', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const hint = result.getByText('The key is checked against OpenRouter before it is saved.');
    expect(flatStyle(hint.parent as never).minHeight).toBe(216);
    // A 7-line measured wrap beats the estimate: the slot grows to it.
    await fireEvent(hint, 'onTextLayout', {
      nativeEvent: { lines: [{}, {}, {}, {}, {}, {}, {}] },
    });
    expect(flatStyle(hint.parent as never).minHeight).toBe(252); // 7 lines × 18 × fontScale 2
  });

  it('reserves the already-stored warning at its font-scale-aware wrapped height', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: 'regular' });
    const warning = result.getByText(
      'A key is already stored on this device — connecting another replaces it.'
    );
    // 79 chars = 2 lines at 360dp/1x → 4 lines at fontScale 2: 18 × 2 × 4.
    expect(flatStyle(warning.parent as never).minHeight).toBe(144);
  });

  it('gives the key-type header a gap, a two-line floor and a first-line-aligned pill', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const header = flatStyle(result.getByText('Regular inference key').parent as never);
    expect(header.gap).toBe(8);
    expect(header.alignItems).toBe('flex-start');
    expect(header.minHeight).toBe(88); // bodyStrong 22 × 2 lines × fontScale 2, both tiers

    const pill = flatStyle(result.getByText('RECOMMENDED').parent as never);
    expect(pill.marginTop).toBe(2);
  });

  it('spaces GET A KEY like every other headed section', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const header = result.getByText('GET A KEY');
    const section = flatStyle(header.parent?.parent as never);
    expect(section.gap).toBe(12);
  });

  it('renders the form error start-aligned with no centred-state padding', async () => {
    givenRejectingConnect(new ApiError({ kind: 'unauthorized', message: 'Rejected here.' }));
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.changeText(keyField(result), VALID_KEY);
    await fireEvent.press(result.getByLabelText('Connect'));
    await waitFor(() => expect(result.getByText('Rejected here.')).toBeTruthy());
    // Message's grandparent is the container our override applies to.
    const container = flatStyle(result.getByText('Rejected here.').parent?.parent as never);
    expect(container.alignItems).toBe('flex-start');
    expect(container.paddingHorizontal).toBe(0);
    expect(container.paddingVertical).toBe(0);
  });

  it('warns about keyboard-app exposure whenever the key is shown', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.changeText(keyField(result), VALID_KEY);
    await fireEvent.press(result.getByLabelText('Show'));
    await waitFor(() =>
      expect(result.getByText(/keyboard app can also see what you type/)).toBeTruthy()
    );
  });
});

describe('tier-row announcements', () => {
  it('announces the Management consequence with the verdict, and re-announces on re-press', async () => {
    const announceSpy = spyOnAnnounce();
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.press(result.getByTestId('key-tier-management'));
    const consequenceCalls = () =>
      announceSpy.mock.calls.filter(([message]) =>
        String(message).includes('can create, edit and delete every key')
      );
    expect(consequenceCalls()).toHaveLength(1);
    expect(consequenceCalls()[0]?.[0]).toContain(
      'Management: balance, analytics and key control — no completions.'
    );

    // Re-pressing the active row re-announces, consequence included.
    await fireEvent.press(result.getByTestId('key-tier-management'));
    expect(consequenceCalls()).toHaveLength(2);
  });
});

describe('Retry-After gate on Connect', () => {
  it('keeps Connect and keyboard submit closed during the wait, even after an edit', async () => {
    const mockConnect = givenRejectingConnect(
      new ApiError({
        kind: 'rate_limited',
        message: 'Too many attempts. Wait before trying again.',
        retryAfterMs: 60_000,
      })
    );
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const field = keyField(result);
    await fireEvent.changeText(field, VALID_KEY);
    await fireEvent.press(result.getByLabelText('Connect'));
    await waitFor(() => expect(result.getByText(/Too many attempts/)).toBeTruthy());

    await waitFor(() =>
      expect(result.getByLabelText('Connect').props.accessibilityState).toMatchObject({
        disabled: true,
      })
    );
    // The wait rides on Connect's hint (no second Try again button).
    await waitFor(() =>
      expect(result.getByLabelText('Connect').props.accessibilityHint).toMatch(/Try again in/)
    );

    await fireEvent.changeText(field, VALID_KEY + 'x');
    expect(result.getByText(/Too many attempts/)).toBeTruthy();
    expect(result.getByLabelText('Connect').props.accessibilityState).toMatchObject({
      disabled: true,
    });

    await fireEvent(field, 'submitEditing', { nativeEvent: { text: VALID_KEY + 'x' } });
    expect(mockConnect).toHaveBeenCalledTimes(1);
  });
});

describe('create-a-key rows, keyboard submit and discard fallback', () => {
  it('opens both GET A KEY destinations from their rows', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    try {
      const result = await renderScreen(<ConnectScreen />, { tier: null });
      await fireEvent.press(result.getByText('Create a regular key'));
      expect(openURL).toHaveBeenCalledWith('https://openrouter.ai/settings/keys');
      await fireEvent.press(result.getByText('Create a Management key'));
      expect(openURL).toHaveBeenCalledWith('https://openrouter.ai/settings/management-keys');
    } finally {
      openURL.mockRestore();
    }
  });

  it('shows a visible failure note under GET A KEY when no browser handles the tap', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockRejectedValue(new Error('no handler'));
    try {
      const result = await renderScreen(<ConnectScreen />, { tier: null });
      await fireEvent.press(result.getByText('Create a regular key'));
      // Destination also on screen, not just announced.
      await waitFor(() =>
        expect(
          result.getByText("Couldn't open that page — go to openrouter.ai/settings/keys yourself.")
        ).toBeTruthy()
      );
    } finally {
      openURL.mockRestore();
    }
  });

  it('connects exactly once on keyboard submit with a valid key', async () => {
    const mockConnect = givenConnect('regular');
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const field = keyField(result);
    await fireEvent.changeText(field, VALID_KEY);
    await fireEvent(field, 'submitEditing', { nativeEvent: { text: VALID_KEY } });
    await waitFor(() => expect(mockConnect).toHaveBeenCalledTimes(1));
    expect(mockConnect).toHaveBeenCalledWith(VALID_KEY);
    await waitFor(() => expect(result.getByText('Connected')).toBeTruthy());
  });

  it('does not submit twice when keyboard submit fires while verification is in flight', async () => {
    const { mockConnect, finish: finishConnect } = givenPendingConnect();
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const field = keyField(result);
    await fireEvent.changeText(field, VALID_KEY);
    await fireEvent.press(result.getByLabelText('Connect'));
    await waitFor(() =>
      expect(result.getByLabelText('Show').props.accessibilityState).toMatchObject({
        disabled: true,
      })
    );

    await fireEvent(field, 'submitEditing', { nativeEvent: { text: VALID_KEY } });
    expect(mockConnect).toHaveBeenCalledTimes(1);

    finishConnect();
    await waitFor(() => expect(result.getByText('Connected')).toBeTruthy());
  });

  it('sends the regular secondary Done home when there is no back stack', async () => {
    setCanGoBack(false);
    givenConnect('regular');
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.changeText(keyField(result), VALID_KEY);
    await fireEvent.press(result.getByLabelText('Connect'));
    await waitFor(() => expect(result.getByText('Connected')).toBeTruthy());

    await fireEvent.press(result.getByText('Done'));
    expect(routerMock.replace).toHaveBeenCalledWith('/');
  });

  it('falls back to router.back() when Discard has no held navigation action', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.changeText(keyField(result), VALID_KEY);
    await waitFor(() => expect(mockBeforeRemoveHandler).not.toBeNull());
    await act(async () => {
      mockBeforeRemoveHandler?.({
        preventDefault: jest.fn(),
        data: { action: undefined },
      });
    });
    await waitFor(() => expect(result.getByText('Discard the pasted key?')).toBeTruthy());
    await fireEvent.press(result.getByText('Discard'));
    expect(routerMock.back).toHaveBeenCalledTimes(1);
    expect(mockNavigation.dispatch).not.toHaveBeenCalled();
  });
});

describe('management consequence, cards, clipboard and announcements', () => {
  it('renders the Management consequence as its own warning row in a font-scale-aware reserved slot', async () => {
    setSearchParams({ intent: 'management' });
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    expect(
      result.getByText('Management: balance, analytics and key control — no completions.')
    ).toBeTruthy();
    const consequence = result.getByText(
      'A Management key can create, edit and delete every key. Add a spend limit and expiry before pasting it.'
    );
    expect(WARNING_COLORS).toContain(flattenedColor(consequence));
    // 115 chars = 3 lines at 1x → 6 at fontScale 2: 18 × 2 × 6.
    expect(flatStyle(consequence.parent as never).minHeight).toBe(216);
    expect(result.getByTestId('connect-management-consequence-slot')).toBeTruthy();
  });

  it('reserves no blank band for the consequence on the default regular path', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    // No slot rendered on the regular path (no blank band).
    expect(result.queryByTestId('connect-management-consequence-slot')).toBeNull();
    expect(
      result.queryByText(
        'A Management key can create, edit and delete every key. Add a spend limit and expiry before pasting it.'
      )
    ).toBeNull();
    // Tapping the Management row (below the field) is what brings it in.
    await fireEvent.press(result.getByTestId('key-tier-management'));
    expect(result.getByTestId('connect-management-consequence-slot')).toBeTruthy();
  });

  it('gives inactive key-type cards the elevated border and card elevation', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const row = result.getByTestId('key-tier-management');
    const rawStyle = row.props.style as
      ((state: { pressed: boolean }) => unknown) | Record<string, unknown>;
    const resolved = typeof rawStyle === 'function' ? rawStyle({ pressed: false }) : rawStyle;
    const flat = StyleSheet.flatten(resolved as never) as Record<string, unknown>;
    expect(['#2A3336', '#C9C9CE']).toContain(flat.borderColor as string);
    expect(flat).toHaveProperty('elevation');
  });

  it('gates the stored-key warning and the Connect hint on ephemeral storage', async () => {
    givenEphemeralStorage();
    const result = await renderScreen(<ConnectScreen />, { tier: 'regular' });
    expect(
      result.getByText(
        'A key is already stored for this browsing session — connecting another replaces it.'
      )
    ).toBeTruthy();
    expect(result.queryByText(/already stored on this device/)).toBeNull();
    expect(result.getByLabelText('Connect').props.accessibilityHint).toContain(
      'only in memory for this browsing session'
    );
  });

  it('a whitespace-only clipboard read leaves typed contents untouched', async () => {
    clipboard.getStringAsync.mockResolvedValue(' \n');
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const field = keyField(result);
    await fireEvent.changeText(field, VALID_KEY);

    await fireEvent.press(result.getByLabelText('Paste'));
    await waitFor(() => expect(clipboard.getStringAsync).toHaveBeenCalled());
    expect(field.props.value).toBe(VALID_KEY);
  });

  it('Clear the key beats a slow in-flight clipboard read and resets reveal', async () => {
    givenRejectingConnect(new ApiError({ kind: 'unauthorized', message: 'Rejected here.' }));
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const field = keyField(result);
    await fireEvent.changeText(field, VALID_KEY);
    await fireEvent.press(result.getByLabelText('Connect'));
    await waitFor(() => expect(result.getByText('Rejected here.')).toBeTruthy());
    await fireEvent.press(result.getByLabelText('Show'));
    await waitFor(() => expect(result.getByLabelText('Hide')).toBeTruthy());

    let resolvePaste: (value: string) => void = () => {};
    clipboard.getStringAsync.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          resolvePaste = resolve;
        })
    );
    await fireEvent.press(result.getByLabelText('Paste'));
    await fireEvent.press(result.getByLabelText('Clear the key and try another'));
    resolvePaste('sk-or-v1-pastedpastedpasted');
    await act(async () => {});

    // Late read must not resurrect the key; reveal reset with the field.
    expect(field.props.value).toBe('');
    expect(result.getByLabelText('Show')).toBeTruthy();
  });

  it('registers paste-shaped input and the Paste button at entry, not single-char typing', async () => {
    (rememberCopiedSecretSecondary as jest.Mock).mockClear();
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const field = keyField(result);

    await fireEvent.changeText(field, 's');
    await fireEvent.changeText(field, 'sk');
    expect(rememberCopiedSecretSecondary).not.toHaveBeenCalled();

    await fireEvent.changeText(field, VALID_KEY);
    expect(rememberCopiedSecretSecondary).toHaveBeenCalledWith(VALID_KEY);

    (rememberCopiedSecretSecondary as jest.Mock).mockClear();
    clipboard.getStringAsync.mockResolvedValue('sk-or-v1-otherpastedkey');
    await fireEvent.press(result.getByLabelText('Paste'));
    await waitFor(() => expect(field.props.value).toBe('sk-or-v1-otherpastedkey'));
    expect(rememberCopiedSecretSecondary).toHaveBeenCalledWith('sk-or-v1-otherpastedkey');
  });

  it('compare-clears the pasted key from the clipboard on discard', async () => {
    (rememberCopiedSecretSecondary as jest.Mock).mockClear();
    clipboard.getStringAsync.mockResolvedValue(VALID_KEY);
    clipboard.setStringAsync.mockClear();
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.changeText(keyField(result), VALID_KEY);
    await act(async () => {
      mockBeforeRemoveHandler?.({
        preventDefault: jest.fn(),
        data: { action: undefined },
      });
    });
    await waitFor(() => expect(result.getByText('Discard the pasted key?')).toBeTruthy());
    await fireEvent.press(result.getByText('Discard'));
    await waitFor(() => expect(clipboard.setStringAsync).toHaveBeenCalledWith(''));
    expect(rememberCopiedSecretSecondary).toHaveBeenCalledWith(VALID_KEY);
  });

  it('announces the stored-key warning exactly once when hydration lands it after mount', async () => {
    const announceSpy = spyOnAnnounce();
    await renderScreen(<ConnectScreen />, { tier: null });
    announceSpy.mockClear();
    await act(async () => {
      useCredentialStore.setState({
        profile: { label: 'sk-or-v1-test…test', tier: 'regular', userId: 'user_1' },
      });
    });
    const warningCalls = () =>
      announceSpy.mock.calls.filter(([message]) =>
        String(message).includes('A key is already stored')
      );
    await waitFor(() => expect(warningCalls()).toHaveLength(1));
  });

  it('does not announce the stored-key warning for a profile already present at mount', async () => {
    const announceSpy = spyOnAnnounce();
    await renderScreen(<ConnectScreen />, { tier: 'regular' });
    const warningCalls = announceSpy.mock.calls.filter(([message]) =>
      String(message).includes('A key is already stored')
    );
    expect(warningCalls).toHaveLength(0);
  });

  it('explains the disabled Connect button with the remaining wait in its hint', async () => {
    givenRejectingConnect(
      new ApiError({
        kind: 'rate_limited',
        message: 'Too many attempts. Wait before trying again.',
        retryAfterMs: 60_000,
      })
    );
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const field = keyField(result);
    await fireEvent.changeText(field, VALID_KEY);
    await fireEvent.press(result.getByLabelText('Connect'));
    await waitFor(() => expect(result.getByText(/Too many attempts/)).toBeTruthy());

    await waitFor(() =>
      expect(result.getByLabelText('Connect').props.accessibilityHint).toMatch(/Try again in/)
    );
    expect(result.getByLabelText('Connect').props.accessibilityState).toMatchObject({
      disabled: true,
    });
  });

  it('never promises saved/stored in the footer on ephemeral (web) storage', async () => {
    givenEphemeralStorage();
    const result = await renderScreen(<ConnectScreen />, { tier: 'regular' });
    // Empty-state footer hint, ephemeral form.
    expect(
      result.getByText(
        'The key is checked against OpenRouter before it is held for this browsing session.'
      )
    ).toBeTruthy();
    expect(result.queryByText(/before it is saved/)).toBeNull();

    await fireEvent.changeText(keyField(result), VALID_KEY);
    // Looks-valid footer line (and the same words the announcement uses).
    expect(
      result.getByText(
        'Looks like an OpenRouter key. It will be verified before it is held for this browsing session.'
      )
    ).toBeTruthy();
    expect(result.queryByText(/before it is stored/)).toBeNull();
    expect(result.queryByText(/before it is saved/)).toBeNull();
  });

  it('announces a probe rejection on native, where ErrorState never announces a first mount', async () => {
    const announceSpy = spyOnAnnounce();
    givenRejectingConnect(
      new ApiError({ kind: 'unauthorized', message: 'OpenRouter rejected that key.' })
    );
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.changeText(keyField(result), VALID_KEY);
    announceSpy.mockClear();
    await fireEvent.press(result.getByLabelText('Connect'));
    await waitFor(() => expect(result.getByText('OpenRouter rejected that key.')).toBeTruthy());
    expect(announceSpy).toHaveBeenCalledWith('OpenRouter rejected that key.');
  });

  it('submits the fully typed key after incremental typing bursts', async () => {
    // onConnect reads the sync mirror: a typing burst submits the final value.
    const mockConnect = givenConnect('regular');
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const field = keyField(result);
    for (const prefix of ['s', 'sk-or-v1-alpha', 'sk-or-v1-alpha-key-1', VALID_KEY]) {
      await fireEvent.changeText(field, prefix);
    }
    await fireEvent.press(result.getByLabelText('Connect'));
    await waitFor(() => expect(mockConnect).toHaveBeenCalledTimes(1));
    expect(mockConnect).toHaveBeenCalledWith(VALID_KEY);
  });

  it('retains a seeded Retry-After error in the store on mount, so other screens stay gated', async () => {
    // Manual mount: renderScreen would reseed the store first.
    const seededError = new ApiError({
      kind: 'rate_limited',
      message: 'Too many attempts. Wait before trying again.',
      retryAfterMs: 60_000,
    });
    useCredentialStore.setState({
      status: 'connected',
      profile: { label: 'sk-or-v1-test…test', tier: 'regular', userId: 'user_1' },
      hydrated: true,
      epoch: 1,
      error: seededError,
      connect: REAL_CONNECT,
    });
    const result = await renderSeededConnect();

    // Shown once here, but retained in the store for other surfaces' gates.
    expect(result.getByText('Too many attempts. Wait before trying again.')).toBeTruthy();
    await act(async () => {});
    expect(useCredentialStore.getState().error?.message).toBe(
      'Too many attempts. Wait before trying again.'
    );
  });

  it('caps Paste-button registration at SECRET_MAX_LENGTH for an oversized clipboard', async () => {
    (rememberCopiedSecretSecondary as jest.Mock).mockClear();
    const oversized = `sk-or-v1-${'a'.repeat(600)}`;
    clipboard.getStringAsync.mockResolvedValue(oversized);
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const field = keyField(result);

    await fireEvent.press(result.getByLabelText('Paste'));
    await waitFor(() => expect(field.props.value).toBe(oversized.slice(0, 512)));
    // Every registration stayed within the cap (never the whole document).
    const registered = (rememberCopiedSecretSecondary as jest.Mock).mock.calls.map(
      ([value]) => value as string
    );
    expect(registered.length).toBeGreaterThan(0);
    expect(registered.every((value) => value.length <= 512)).toBe(true);
    expect(registered).toContain(oversized.slice(0, 512));
  });

  it('compare-clears the first-pasted key on discard after a paste-then-edit', async () => {
    const pasted = 'sk-or-v1-aaaaaaaaaaaaaaaa';
    clipboard.getStringAsync.mockResolvedValue(pasted);
    clipboard.setStringAsync.mockClear();
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const field = keyField(result);

    await fireEvent.press(result.getByLabelText('Paste'));
    await waitFor(() => expect(field.props.value).toBe(pasted));
    // Field now holds B; the clipboard still holds first-pasted A.
    await fireEvent.changeText(field, `${pasted}x`);

    await act(async () => {
      mockBeforeRemoveHandler?.({
        preventDefault: jest.fn(),
        data: { action: undefined },
      });
    });
    await waitFor(() => expect(result.getByText('Discard the pasted key?')).toBeTruthy());
    await fireEvent.press(result.getByText('Discard'));
    // Matching only B would miss; the first-pasted match blanks A.
    await waitFor(() => expect(clipboard.setStringAsync).toHaveBeenCalledWith(''));
  });

  it('makes the Connected heading programmatically focusable on web', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(Platform, 'OS');
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    try {
      givenConnect('regular');
      const result = await renderScreen(<ConnectScreen />, { tier: null });
      await fireEvent.changeText(keyField(result), VALID_KEY);
      await fireEvent.press(result.getByLabelText('Connect'));
      await waitFor(() => expect(result.getByText('Connected')).toBeTruthy());
      expect(result.getByText('Connected').props.tabIndex).toBe(-1);
    } finally {
      if (descriptor) Object.defineProperty(Platform, 'OS', descriptor);
    }
  });
});
