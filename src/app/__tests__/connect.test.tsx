/**
 * Connect — the credential entry flow.
 *
 * The behaviours pinned here are the ones a first run lives or dies by:
 *
 *   - whitespace-normalised submit: one `replace(/\s+/g, '')` feeds the
 *     looks-valid check, the submit gate and the probe, so a key pasted from
 *     a wrapped email connects stripped while the field keeps showing raw;
 *   - the Paste button fills the field through the same change path;
 *   - an off-pattern non-empty key is visibly distinct (warning tone, warning
 *     glyph, warning border) while submit stays enabled — the server stays
 *     authoritative;
 *   - the tier rows are plain guidance buttons (never radios): pressing one
 *     changes only the guidance copy, because the server decides the tier
 *     from the pasted key;
 *   - arrival intent: `intent=management` opens on management guidance with
 *     the recommendation on that row; no/unknown intent keeps the regular
 *     default;
 *   - a stored key surfaces the replacement notice reactively;
 *   - success routing: tier-aware `replace` only when there is no back
 *     stack, Done/back otherwise;
 *   - task-first order: Connect reachable before the key-type reference, and
 *     autoFocus only on a genuine first run (hydrated, disconnected,
 *     epoch 0) — never after a disconnect.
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

// Local expo-router mock (the keyDetail/android-suite pattern): the shared
// stub in jest.setup.ts has no `useNavigation`, which left Connect's
// beforeRemove back guard inert here — and with it any way to raise the
// discard/busy sheets the returnFocus assertions below depend on. The
// handler is captured on registration and re-invoked on dispatch, exactly
// as real navigation re-enters it after Discard allows the removal once.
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

// Connect imports the shared ref-counted capture guard from
// `lib/screenCapture` (#10 — directly, not via the root layout, so this
// suite no longer pulls in the layout's provider tree). The guard's
// module graph still touches NetInfo-bound code at load, whose real
// native state crashes this suite's environment, so — as in
// rootLayout.test.tsx — mock it inertly: no events, connected on fetch.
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

/**
 * Replaces the store's `connect` with a stub that records its argument and
 * lands in the connected state for `tier`, exactly as a successful probe
 * would. The probe itself is credential-store territory and stays tested
 * there; this suite pins what the *screen* hands it and does with the result.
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

/**
 * Replaces the store's `connect` with a stub that always rejects with
 * `error` — what a failed probe looks like to the screen. The store's own
 * rejection handling stays tested in credential.test.ts; this suite pins
 * what the *screen* does with the rejection (the first-run failure a user
 * actually sees).
 */
function givenRejectingConnect(error: ApiError) {
  const mockConnect = jest.fn(async (_secret: string) => {
    throw error;
  });
  useCredentialStore.setState({
    connect: mockConnect as unknown as (secret: string) => Promise<void>,
  });
  return mockConnect;
}

/** The router stub's `canGoBack` is a jest.fn behind the real router's types. */
function setCanGoBack(value: boolean): void {
  (routerMock.canGoBack as jest.Mock).mockReturnValue(value);
}

function flattenedColor(node: { props: { style?: unknown } }): string | undefined {
  const flat = StyleSheet.flatten(node.props.style as never) as { color?: string };
  return flat?.color;
}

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
    // The only action a user who already has a key came for must not sit
    // below the reference cards — on a small phone that meant scrolling past
    // both explainer cards, then fighting the keyboard for the button.
    expect(tree.indexOf('PASTE A KEY')).toBeLessThan(connectAt);
    expect(connectAt).toBeLessThan(tree.indexOf('WHICH KEY DO YOU HAVE?'));
  });

  it('autoFocuses on a genuine first run', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    expect(result.getByLabelText('OpenRouter API key').props.autoFocus).toBe(true);
  });

  it('does not autoFocus when a credential already exists', async () => {
    // Returning flow (add/replace a key): the keyboard must not pop over
    // context the user may need to read first.
    const result = await renderScreen(<ConnectScreen />, { tier: 'regular' });
    expect(result.getByLabelText('OpenRouter API key').props.autoFocus).toBe(false);
  });

  it('does not autoFocus just after a disconnect (epoch has moved, profile has not)', async () => {
    // Settings disconnects (epoch bumps) then `replace('/connect')` mounts a
    // fresh screen with `profile === null` — indistinguishable from a first
    // run by profile alone, and exactly the deliberate-disconnect context
    // where the keyboard must not pop.
    const result = await renderScreen(<ConnectScreen />, { tier: null, epoch: 2 });
    expect(result.getByLabelText('OpenRouter API key').props.autoFocus).toBe(false);
  });

  it('does not autoFocus before hydration has settled', async () => {
    // Cold-start deep link: mounted while `primeVault`/hydrate is still in
    // flight, `profile` is null but that is the initial value, not a
    // verdict — no keyboard until the vault has answered.
    const result = await renderScreen(<ConnectScreen />, { tier: null, hydrated: false });
    expect(result.getByLabelText('OpenRouter API key').props.autoFocus).toBe(false);
  });
});

describe('key-type rows', () => {
  it('are guidance buttons, never radios, and only change the guidance copy', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: null });

    const regular = result.getByLabelText(
      'I have a Regular inference key — show what it unlocks, recommended, currently showing this guidance'
    );
    const management = result.getByLabelText('I have a Management key — show what it unlocks');
    // Plain buttons (not radios): selection changes only guidance, but the
    // selected/recommended state is spoken in the accessible name.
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
    // Still buttons after the press — guidance changed, semantics did not.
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
    // `recommended` stays only on the regular card regardless of which is active.
    expect(result.getByLabelText(/Regular inference key.*recommended/)).toBeTruthy();
    expect(result.queryByLabelText(/Management key.*recommended/)).toBeNull();

    // The disclosure depth follows the guidance too.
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

  it('keeps the tier-decides caption with the WHICH KEY rows, not in the preamble (#1)', async () => {
    // The caption describes rows not yet reached from the preamble; standing
    // above the field it pushed Connect below the keyboard on small phones.
    // It now precedes the rows it describes, below WHICH KEY DO YOU HAVE?.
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

  it('names the deciding powers in the Why-this-matters detail for both tiers (#6)', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.press(result.getByLabelText('Why this matters'));
    // Regular: the cannot side names the headline Management-only powers.
    // Membership is read-only for a regular key too, so it sits under
    // "cannot read … the organization member list", never under "manage".
    expect(result.getByText(/BYOK provider credentials, workspace budgets/)).toBeTruthy();
    expect(
      result.getByText(/or the organization member list, and cannot manage BYOK/)
    ).toBeTruthy();
    expect(result.getByText(/workspace budgets or guardrails/)).toBeTruthy();
    expect(result.queryByText(/cannot manage[^.]*organization members/)).toBeNull();

    await fireEvent.press(result.getByTestId('key-tier-management'));
    // Management manages budgets/guardrails but only READs the member list —
    // membership is changed on openrouter.ai, so "manages organization
    // members" would overstate what this key (in this app) does.
    expect(
      result.getByText(
        /BYOK provider credentials, workspace budgets and guardrails; reads the organization member list/
      )
    ).toBeTruthy();
    expect(result.queryByText(/manages API keys.*organization members/)).toBeNull();
  });

  it('reads each Why-this-matters bullet as one Available/Not available stop (#9)', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.press(result.getByLabelText('Why this matters'));
    // Regular guidance: the check line is "Available:", the close line is
    // "Not available:" — the granted/refused meaning in words (the Settings
    // FactList shape), not colour+glyph alone.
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

    // The recommendation is the arrival intent, not the active row: switching
    // guidance to regular must not move the badge.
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
    const field = result.getByLabelText('OpenRouter API key');

    await fireEvent.changeText(field, 'sk-or-v1-short');
    const warningHint = result.getByText(/does not look like an OpenRouter key/);
    expect(WARNING_COLORS).toContain(flattenedColor(warningHint));

    // The field itself escalates too: warning border while off-pattern, and
    // the 16pt input that stops the web build's focus zoom.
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
    await fireEvent.changeText(result.getByLabelText('OpenRouter API key'), 'not-a-key-at-all');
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
      expect(result.getByLabelText('OpenRouter API key').props.value).toBe(VALID_KEY);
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
      // Wrapped as if copied from an email: spaces and a newline inside the
      // secret. Display stays raw; the probe must receive the stripped key.
      const raw = ' sk-or-v1-abcd efgh\n ijklmnop ';
      const field = result.getByLabelText('OpenRouter API key');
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
    await fireEvent.changeText(result.getByLabelText('OpenRouter API key'), VALID_KEY);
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
    await fireEvent.changeText(result.getByLabelText('OpenRouter API key'), VALID_KEY);
    await fireEvent.press(result.getByLabelText('Connect'));

    await waitFor(() => expect(result.getByText('Connected')).toBeTruthy());
    await fireEvent.press(result.getByLabelText('Browse models'));
    expect(routerMock.replace).toHaveBeenCalledWith('/(tabs)/models');
  });

  it('keeps Done/back behaviour when there is a back stack', async () => {
    givenConnect('management');
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.changeText(result.getByLabelText('OpenRouter API key'), VALID_KEY);
    await fireEvent.press(result.getByLabelText('Connect'));

    await waitFor(() => expect(result.getByText('Connected')).toBeTruthy());
    await fireEvent.press(result.getByLabelText('Done'));
    expect(routerMock.back).toHaveBeenCalledTimes(1);
    expect(routerMock.replace).not.toHaveBeenCalled();
  });
});

describe('first-run layout and success announcement (items 37/38)', () => {
  it('puts GET A KEY below PASTE A KEY on a genuine first run (#204)', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const tree = JSON.stringify(result.toJSON());
    expect(tree.indexOf('GET A KEY')).toBeGreaterThan(-1);
    expect(tree.indexOf('GET A KEY')).toBeGreaterThan(tree.indexOf('PASTE A KEY'));
    expect(tree.indexOf('PASTE A KEY')).toBeLessThan(tree.indexOf('WHICH KEY DO YOU HAVE?'));
  });

  it('announces success exactly once and carries no duplicate Connected icon label', async () => {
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
      // iOS moves focus; other platforms announce. Never both.
      const total = focusSpy.mock.calls.length + announceSpy.mock.calls.length;
      expect(total).toBe(1);
      // No wrapper element carries a 'Connected — <tier>' label grouping the
      // card: focus targets the inner heading node alone, so the chip,
      // next-step line and storage copy stay reachable reader stops.
      expect(result.queryAllByLabelText(/Connected —/)).toHaveLength(0);
      expect(result.getByText('Connected').props.accessibilityRole).toBe('header');
      expect(
        result.getByText('The key is stored on this device only and is never shown in full again.')
      ).toBeTruthy();
    } finally {
      focusSpy.mockRestore();
      announceSpy.mockRestore();
    }
  });

  it('engages capture protection before reveal and does not churn it per keystroke', async () => {
    const prevent = ScreenCapture.preventScreenCaptureAsync as jest.Mock;
    const allow = ScreenCapture.allowScreenCaptureAsync as jest.Mock;
    prevent.mockClear();
    allow.mockClear();
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const field = result.getByLabelText('OpenRouter API key');
    await fireEvent.changeText(field, VALID_KEY);
    await fireEvent.press(result.getByLabelText('Show'));
    await waitFor(() => expect(prevent).toHaveBeenCalled());
    allow.mockClear();
    await fireEvent.changeText(field, VALID_KEY + 'x');
    expect(allow).not.toHaveBeenCalled();
  });

  it('releases capture protection when unmounted during the async engage (#10)', async () => {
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
    await fireEvent.changeText(result.getByLabelText('OpenRouter API key'), VALID_KEY);
    await fireEvent.press(result.getByLabelText('Show'));
    // Back out while the engage is still in flight: the hold must be
    // released the moment it lands, not stranded app-wide.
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
    await fireEvent.changeText(result.getByLabelText('OpenRouter API key'), VALID_KEY);
    await fireEvent.press(result.getByLabelText('Show'));
    await waitFor(() =>
      expect(result.getByText(/Screen-capture protection is unavailable/)).toBeTruthy()
    );
    // The revealed state also names the keyboard-app exposure: showing the
    // secret re-enables third-party keyboards and typing learning, which
    // capture protection never covered.
    expect(result.getByText(/keyboard app can also see what you type/)).toBeTruthy();
    // The user's own key is not hidden from them by a protection failure.
    expect(result.getByLabelText('Hide')).toBeTruthy();
  });

  it('warns while shown when only the app-switcher blur fails to engage (#0)', async () => {
    // A resolved acquire is not proof of full protection: screenshots stay
    // blocked by `prevent…`, but a failed iOS app-switcher engage leaves
    // the recents thumbnail uncovered. The reveal must still proceed and
    // the footer must swap to the capture+keyboard warning.
    const enable = ScreenCapture.enableAppSwitcherProtectionAsync as jest.Mock;
    enable.mockRejectedValueOnce(new Error('unavailable'));
    const originalOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    try {
      const result = await renderScreen(<ConnectScreen />, { tier: null });
      await fireEvent.changeText(result.getByLabelText('OpenRouter API key'), VALID_KEY);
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
    // The consequence rides in the verdict block above PASTE A KEY (still
    // well above the field), rather than as a row inserted between the
    // caption and the field when the tier flips.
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

  it('renders the Management consequence exactly once (above the field, not under GET A KEY) (#4)', async () => {
    setSearchParams({ intent: 'management' });
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const tree = JSON.stringify(result.toJSON());
    expect(tree.split('can create, edit and delete every key')).toHaveLength(2);
  });
});

describe('ephemeral-storage (web) wording', () => {
  // `isEphemeralStorage()` is a module-level Platform fact in the vault
  // (web has no SecureStore backend), so flipping `Platform.OS` after
  // import cannot reach the branch — spy on the vault export the screen
  // reads at render time instead, and restore it in `finally`.
  it('discloses memory-only storage above the field, not device storage', async () => {
    const spy = jest.spyOn(vault, 'isEphemeralStorage').mockReturnValue(true);
    try {
      const result = await renderScreen(<ConnectScreen />, { tier: null });
      expect(
        result.getByText(
          'Only to openrouter.ai to verify; stored only in memory for this browsing session — any script on this origin could read it.'
        )
      ).toBeTruthy();
      expect(result.queryByText('Only to openrouter.ai to verify; stored here.')).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  it('says memory-only storage on the success notice, not "on this device"', async () => {
    const spy = jest.spyOn(vault, 'isEphemeralStorage').mockReturnValue(true);
    try {
      givenConnect('regular');
      const result = await renderScreen(<ConnectScreen />, { tier: null });
      await fireEvent.changeText(result.getByLabelText('OpenRouter API key'), VALID_KEY);
      await fireEvent.press(result.getByLabelText('Connect'));
      await waitFor(() => expect(result.getByText('Connected')).toBeTruthy());
      expect(
        result.getByText(
          'Stored only in memory for this browsing session — any script on this origin could read it. It is never shown in full again.'
        )
      ).toBeTruthy();
      expect(
        result.queryByText(
          'The key is stored on this device only and is never shown in full again.'
        )
      ).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });
});

describe('sheet return focus', () => {
  // Both back-guard sheets are raised by navigation (beforeRemove), never
  // by a button press, so their `returnFocus` invoker is the screen's
  // primary action — the Connect button both sheets were guarding. The
  // assertions are effect-level (the Sheet.test.tsx pattern): raise the
  // sheet through the captured beforeRemove handler, fire the Modal's
  // onDismiss (the moment Sheet restores focus), and check the iOS focus
  // move lands on the Connect-labelled button.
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
    const focusSpy = jest
      .spyOn(AccessibilityInfo, 'setAccessibilityFocus')
      .mockImplementation(() => undefined);
    try {
      const result = await renderScreen(<ConnectScreen />, { tier: null });
      await fireEvent.changeText(result.getByLabelText('OpenRouter API key'), VALID_KEY);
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
    } finally {
      focusSpy.mockRestore();
    }
  });

  it('returns focus to Connect when the busy sheet dismisses', async () => {
    setPlatformOS('ios');
    const focusSpy = jest
      .spyOn(AccessibilityInfo, 'setAccessibilityFocus')
      .mockImplementation(() => undefined);
    let finishConnect: () => void = () => {};
    try {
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
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.changeText(result.getByLabelText('OpenRouter API key'), VALID_KEY);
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
    await fireEvent.changeText(result.getByLabelText('OpenRouter API key'), VALID_KEY);
    await fireEvent.press(result.getByLabelText('Connect'));
    await waitFor(() =>
      expect(result.getByLabelText('Connect').props.accessibilityState).toMatchObject({
        disabled: false,
      })
    );
    // No false success, no error, and the typed secret is not erased.
    expect(result.queryByText('Connected')).toBeNull();
    expect(result.getByLabelText('OpenRouter API key').props.value).toBe(VALID_KEY);
  });

  it('clears the submitted secret from the clipboard after a successful connect', async () => {
    givenConnect('regular');
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.changeText(result.getByLabelText('OpenRouter API key'), VALID_KEY);
    await fireEvent.press(result.getByLabelText('Connect'));
    await waitFor(() => expect(result.getByText('Connected')).toBeTruthy());
    // Secondary slot, never the primary: a pasted key must not evict an
    // earlier in-app copy's registration while that copy may still be the
    // clipboard content. `clearCopiedSecretNow` compares both slots.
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
    await fireEvent.changeText(result.getByLabelText('OpenRouter API key'), VALID_KEY);
    await fireEvent.press(result.getByLabelText('Connect'));
    await waitFor(() => expect(result.queryByText('Nope.')).not.toBeNull());
    expect(rememberCopiedSecret).not.toHaveBeenCalled();
    // Entry-time registration (#13): the paste-shaped input registered the
    // secret for deadline/wipe coverage the moment it landed, so a failed
    // probe still leaves coverage — but the failure itself clears nothing.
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
    await fireEvent.changeText(result.getByLabelText('OpenRouter API key'), VALID_KEY);
    resolvePaste('sk-or-v1-pastedpastedpasted');
    await waitFor(() =>
      expect(result.getByLabelText('OpenRouter API key').props.value).toBe(VALID_KEY)
    );
  });

  it('caps an unbounded paste/typing at 512 characters', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.changeText(result.getByLabelText('OpenRouter API key'), 'x'.repeat(600));
    expect(result.getByLabelText('OpenRouter API key').props.value).toHaveLength(512);
    expect(result.getByLabelText('OpenRouter API key').props.maxLength).toBe(512);
  });

  it('exposes expanded state on Show/Hide', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.changeText(result.getByLabelText('OpenRouter API key'), VALID_KEY);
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
    // The States.test.tsx fake-document pattern: `announce()` on web writes
    // its singleton aria-live node, so the screen must carry no region of
    // its own (two regions spoke every message twice).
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
        // The Connect button leaf's app-active subscription (focus-gated
        // Retry-After tick) listens on the document on web.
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
      // A re-press of the active row re-announces: the singleton alternates
      // its suffix so the repeated value still fires in browsers.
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
    const field = result.getByLabelText('OpenRouter API key');
    await fireEvent.changeText(field, VALID_KEY);
    await fireEvent.press(result.getByLabelText('Connect'));

    await waitFor(() => expect(result.getByText('OpenRouter rejected that key.')).toBeTruthy());
    expect(result.getByText(/create a new regular key/)).toBeTruthy();
    // The secret survives for correction: a typo is fixed, not retyped.
    expect(field.props.value).toBe(VALID_KEY);
    // Busy reset: Connect is enabled again for the retry/correction.
    await waitFor(() =>
      expect(result.getByLabelText('Connect').props.accessibilityState).toMatchObject({
        disabled: false,
      })
    );
    // Non-retryable: no Retry affordance — the way out is clearing the key.
    expect(result.queryByLabelText('Try again')).toBeNull();
    expect(result.getByLabelText('Clear the key and try another')).toBeTruthy();
    // Registration happened at entry time (paste-shaped input); the failed
    // probe itself neither registers anew nor clears the clipboard.
    expect(rememberCopiedSecret).not.toHaveBeenCalled();
    expect(rememberCopiedSecretSecondary).toHaveBeenCalledWith(VALID_KEY);
    expect(clearCopiedSecretNow).not.toHaveBeenCalled();
  });

  it('clears the error when the user starts correcting the key', async () => {
    givenRejectingConnect(UNAUTHORIZED);
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const field = result.getByLabelText('OpenRouter API key');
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
    const field = result.getByLabelText('OpenRouter API key');
    await fireEvent.changeText(field, VALID_KEY);
    await fireEvent.press(result.getByLabelText('Connect'));
    await waitFor(() => expect(result.getByText('OpenRouter rejected that key.')).toBeTruthy());

    // Submit itself calls clearError at flight start; isolate the Clear press.
    clearErrorSpy.mockClear();
    await fireEvent.press(result.getByLabelText('Clear the key and try another'));

    expect(clearErrorSpy).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(result.queryByText('OpenRouter rejected that key.')).toBeNull());
    expect(field.props.value).toBe('');
  });

  it('retryable rejection leaves Connect as the single retry control, which resubmits the same trimmed key (#1)', async () => {
    const mockConnect = givenRejectingConnect(
      new ApiError({ kind: 'offline', message: 'You appear to be offline.' })
    );
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const field = result.getByLabelText('OpenRouter API key');
    // Wrapped as if copied from an email: the retry must resubmit stripped.
    await fireEvent.changeText(field, `  ${VALID_KEY}\n`);
    await fireEvent.press(result.getByLabelText('Connect'));

    await waitFor(() => expect(result.getByText('You appear to be offline.')).toBeTruthy());
    expect(mockConnect).toHaveBeenCalledWith(VALID_KEY);
    expect(result.queryByLabelText('Clear the key and try another')).toBeNull();
    // No second accent-filled primary under the error copy: ErrorState's
    // `Try again` is gone — the Connect button above IS the retry control
    // (the Settings account-card rule).
    expect(result.queryByLabelText('Try again')).toBeNull();

    await fireEvent.press(result.getByLabelText('Connect'));
    await waitFor(() => expect(mockConnect).toHaveBeenCalledTimes(2));
    expect(mockConnect).toHaveBeenLastCalledWith(VALID_KEY);
    // The field keeps what the user typed, and busy reset after the retry too.
    expect(field.props.value).toBe(`  ${VALID_KEY}\n`);
    await waitFor(() =>
      expect(result.getByLabelText('Connect').props.accessibilityState).toMatchObject({
        disabled: false,
      })
    );
  });

  it('renders the mount-seeded invalid-store error on arrival', async () => {
    // Manual mount, not renderScreen: renderScreen reseeds the store via
    // givenCredential, which would erase the invalid state the screen's
    // mount initializer reads. The provider stack mirrors renderScreen's.
    useCredentialStore.setState({
      status: 'invalid',
      profile: null,
      hydrated: true,
      epoch: 1,
      error: new ApiError({ kind: 'unauthorized', message: 'The stored key was rejected.' }),
      connect: REAL_CONNECT,
    });
    const result = await render(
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

    expect(result.getByText('The stored key was rejected.')).toBeTruthy();
    expect(result.getByLabelText('Clear the key and try another')).toBeTruthy();
    expect(result.getByLabelText('OpenRouter API key').props.value).toBe('');
    // A probe-verdict seed is still cleared from the store on mount, so a
    // remount does not reseed it — only the clipboard-clear error (#9) is
    // retained.
    await waitFor(() => expect(useCredentialStore.getState().error).toBeNull());
  });

  it('renders a mount-seeded disconnected clipboard-clear error and retains it in the store for the Settings retry (#9)', async () => {
    // A disconnect whose clipboard sweep failed lands `disconnected` + error
    // (never `invalid`): gating the seed on `invalid` hid that error here.
    // Manual mount, as above: renderScreen would reseed the store first.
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
    const tree = (element: React.ReactElement) => (
      <SafeAreaProvider
        initialMetrics={{
          frame: { x: 0, y: 0, width: 390, height: 844 },
          insets: { top: 47, left: 0, right: 0, bottom: 34 },
        }}
      >
        <QueryClientProvider client={new QueryClient()}>
          <ThemeProvider>{element}</ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>
    );

    const first = await render(tree(<ConnectScreen />));
    expect(first.getByText('The copied key could not be cleared from the clipboard.')).toBeTruthy();
    // Shown on this screen from the seeded local copy, but retained in the
    // store: it is not a shown-once probe verdict — it is the live retry
    // state for a secret still on the clipboard, and Settings' account
    // card is its only manual retry. Clearing it here destroyed that
    // surface (the screen disconnect itself navigates to).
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
    const second = await render(tree(<ConnectScreen />));
    expect(
      second.getByText('The copied key could not be cleared from the clipboard.')
    ).toBeTruthy();
  });

  it('offers no Try again for a seeded retryable error while the field is empty (#11)', async () => {
    // An unconditional retry would fire onConnect with an empty secret and
    // replace the seeded explanation with 'Paste a key first.'.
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
    const result = await render(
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

    expect(
      result.getByText('The copied key could not be cleared from the clipboard.')
    ).toBeTruthy();
    expect(result.queryByLabelText('Try again')).toBeNull();
    expect(result.queryByText('Paste a key first.')).toBeNull();
  });

  it('an empty clipboard read leaves typed contents untouched', async () => {
    clipboard.getStringAsync.mockResolvedValue('');
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const field = result.getByLabelText('OpenRouter API key');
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
    const field = result.getByLabelText('OpenRouter API key');
    await fireEvent.changeText(field, VALID_KEY);

    await fireEvent.press(result.getByLabelText('Paste'));
    await waitFor(() => {
      expect(clipboard.getStringAsync).toHaveBeenCalledTimes(1);
      expect(field.props.value).toBe(VALID_KEY);
    });
  });
});

describe('stable layout: reserved notice slots, card header, inline error (#0/#1/#2/#3)', () => {
  const flatStyle = (node: { props: { style?: unknown } }) =>
    StyleSheet.flatten(node.props.style as never) as Record<string, number | string>;

  it('reserves three caption lines for the footer notice in both hint and warning states', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    // Empty state: the one-line hint already sits in the reserved slot, so
    // the off-pattern paste cannot push Connect down.
    const hint = result.getByText('The key is checked against OpenRouter before it is saved.');
    // The longest footer notice (133 chars) needs 3 lines at 360dp/1x; at
    // the test window's fontScale (2) that is 6 scaled lines: 18 × 2 × 6.
    // A fixed three-line reserve under-reserved it at raised scales (#6).
    expect(flatStyle(hint.parent as never).minHeight).toBe(216);

    await fireEvent.changeText(result.getByLabelText('OpenRouter API key'), 'sk-or-v1-short');
    const warning = result.getByText(/does not look like an OpenRouter key/);
    expect(flatStyle(warning.parent as never).minHeight).toBe(216);
  });

  it('grows the footer slot to the measured line count when a wrap beats the estimate (#6)', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const hint = result.getByText('The key is checked against OpenRouter before it is saved.');
    expect(flatStyle(hint.parent as never).minHeight).toBe(216);
    // The real device reporting a 7-line wrap (360dp at a raised scale):
    // the measured floor wins over the estimate, so the slot grows to the
    // text instead of overflowing and shoving Connect down.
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
    expect(header.minHeight).toBe(88); // bodyStrong 22 × 2 lines × fontScale 2, both tiers (#6)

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
    await fireEvent.changeText(result.getByLabelText('OpenRouter API key'), VALID_KEY);
    await fireEvent.press(result.getByLabelText('Connect'));
    await waitFor(() => expect(result.getByText('Rejected here.')).toBeTruthy());
    // The message sits in ErrorState's alert block; its parent is the
    // container our start-aligned override is applied to.
    const container = flatStyle(result.getByText('Rejected here.').parent?.parent as never);
    expect(container.alignItems).toBe('flex-start');
    expect(container.paddingHorizontal).toBe(0);
    expect(container.paddingVertical).toBe(0);
  });

  it('warns about keyboard-app exposure whenever the key is shown', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.changeText(result.getByLabelText('OpenRouter API key'), VALID_KEY);
    await fireEvent.press(result.getByLabelText('Show'));
    await waitFor(() =>
      expect(result.getByText(/keyboard app can also see what you type/)).toBeTruthy()
    );
  });
});

describe('tier-row announcements (#7)', () => {
  it('announces the Management consequence with the verdict, and re-announces on re-press', async () => {
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    try {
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

      // Re-pressing the already-active row is how a reader re-hears the
      // guidance: it must announce again, consequence included.
      await fireEvent.press(result.getByTestId('key-tier-management'));
      expect(consequenceCalls()).toHaveLength(2);
    } finally {
      announceSpy.mockRestore();
    }
  });
});

describe('Retry-After gate on Connect (#5)', () => {
  it('keeps Connect and keyboard submit closed during the wait, even after an edit', async () => {
    const mockConnect = givenRejectingConnect(
      new ApiError({
        kind: 'rate_limited',
        message: 'Too many attempts. Wait before trying again.',
        retryAfterMs: 60_000,
      })
    );
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const field = result.getByLabelText('OpenRouter API key');
    await fireEvent.changeText(field, VALID_KEY);
    await fireEvent.press(result.getByLabelText('Connect'));
    await waitFor(() => expect(result.getByText(/Too many attempts/)).toBeTruthy());

    // The countdown ErrorState shows is no longer decorative.
    await waitFor(() =>
      expect(result.getByLabelText('Connect').props.accessibilityState).toMatchObject({
        disabled: true,
      })
    );
    // The wait is carried on the single Connect control's hint (there is
    // no second `Try again` button any more, #1).
    await waitFor(() =>
      expect(result.getByLabelText('Connect').props.accessibilityHint).toMatch(/Try again in/)
    );

    // Editing the key does not clear the wait (or the error) away.
    await fireEvent.changeText(field, VALID_KEY + 'x');
    expect(result.getByText(/Too many attempts/)).toBeTruthy();
    expect(result.getByLabelText('Connect').props.accessibilityState).toMatchObject({
      disabled: true,
    });

    // Keyboard submit is closed too: no second probe inside the wait.
    await fireEvent(field, 'submitEditing', { nativeEvent: { text: VALID_KEY + 'x' } });
    expect(mockConnect).toHaveBeenCalledTimes(1);
  });
});

describe('create-a-key rows, keyboard submit and discard fallback (#10)', () => {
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
      // The announcement alone left a sighted user with a dead row: the
      // destination is also on screen, under the rows it was tapped from.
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
    const field = result.getByLabelText('OpenRouter API key');
    await fireEvent.changeText(field, VALID_KEY);
    await fireEvent(field, 'submitEditing', { nativeEvent: { text: VALID_KEY } });
    await waitFor(() => expect(mockConnect).toHaveBeenCalledTimes(1));
    expect(mockConnect).toHaveBeenCalledWith(VALID_KEY);
    await waitFor(() => expect(result.getByText('Connected')).toBeTruthy());
  });

  it('does not submit twice when keyboard submit fires while verification is in flight', async () => {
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
    const mockConnect = jest.fn(() => pending);
    useCredentialStore.setState({
      connect: mockConnect as unknown as (secret: string) => Promise<void>,
    });
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const field = result.getByLabelText('OpenRouter API key');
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
    await fireEvent.changeText(result.getByLabelText('OpenRouter API key'), VALID_KEY);
    await fireEvent.press(result.getByLabelText('Connect'));
    await waitFor(() => expect(result.getByText('Connected')).toBeTruthy());

    await fireEvent.press(result.getByText('Done'));
    expect(routerMock.replace).toHaveBeenCalledWith('/');
  });

  it('falls back to router.back() when Discard has no held navigation action', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.changeText(result.getByLabelText('OpenRouter API key'), VALID_KEY);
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

describe('production-pass residuals: consequence, cards, clipboard, announcements', () => {
  const flatStyleOf = (node: { props: { style?: unknown } }) =>
    StyleSheet.flatten(node.props.style as never) as Record<string, number | string>;

  it('renders the Management consequence as its own warning row in a font-scale-aware reserved slot', async () => {
    setSearchParams({ intent: 'management' });
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    // The verdict stands alone now — the consequence is no longer a second
    // sentence of it in the same secondary tone.
    expect(
      result.getByText('Management: balance, analytics and key control — no completions.')
    ).toBeTruthy();
    const consequence = result.getByText(
      'A Management key can create, edit and delete every key. Add a spend limit and expiry before pasting it.'
    );
    expect(WARNING_COLORS).toContain(flattenedColor(consequence));
    // 115 chars = 3 lines at 360dp/1x → 6 lines at the test fontScale (2):
    // 18 × 2 × 6 (#6 — a fixed three-line reserve overflowed at 1.3x+).
    expect(flatStyleOf(consequence.parent as never).minHeight).toBe(216);
    expect(result.getByTestId('connect-management-consequence-slot')).toBeTruthy();
  });

  it('reserves no blank band for the consequence on the default regular path (#0)', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    // Regular guidance: the slot is not rendered at all — no 54dp void
    // between the verdict and PASTE A KEY on a first run.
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
    // The management card is the inactive one at mount (regular guidance).
    const row = result.getByTestId('key-tier-management');
    const rawStyle = row.props.style as
      ((state: { pressed: boolean }) => unknown) | Record<string, unknown>;
    const resolved = typeof rawStyle === 'function' ? rawStyle({ pressed: false }) : rawStyle;
    const flat = StyleSheet.flatten(resolved as never) as Record<string, unknown>;
    expect(['#2A3336', '#C9C9CE']).toContain(flat.borderColor as string);
    expect(flat).toHaveProperty('elevation');
  });

  it('gates the stored-key warning and the Connect hint on ephemeral storage', async () => {
    const spy = jest.spyOn(vault, 'isEphemeralStorage').mockReturnValue(true);
    try {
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
    } finally {
      spy.mockRestore();
    }
  });

  it('a whitespace-only clipboard read leaves typed contents untouched (#14)', async () => {
    clipboard.getStringAsync.mockResolvedValue(' \n');
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const field = result.getByLabelText('OpenRouter API key');
    await fireEvent.changeText(field, VALID_KEY);

    await fireEvent.press(result.getByLabelText('Paste'));
    await waitFor(() => expect(clipboard.getStringAsync).toHaveBeenCalled());
    expect(field.props.value).toBe(VALID_KEY);
  });

  it('Clear the key beats a slow in-flight clipboard read and resets reveal (#8)', async () => {
    givenRejectingConnect(new ApiError({ kind: 'unauthorized', message: 'Rejected here.' }));
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const field = result.getByLabelText('OpenRouter API key');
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

    // The late read must not resurrect the rejected key, and the field is
    // no longer revealed (capture hold released with it).
    expect(field.props.value).toBe('');
    expect(result.getByLabelText('Show')).toBeTruthy();
  });

  it('registers paste-shaped input and the Paste button at entry, not single-char typing (#13)', async () => {
    (rememberCopiedSecretSecondary as jest.Mock).mockClear();
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const field = result.getByLabelText('OpenRouter API key');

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

  it('compare-clears the pasted key from the clipboard on discard (#13)', async () => {
    (rememberCopiedSecretSecondary as jest.Mock).mockClear();
    clipboard.getStringAsync.mockResolvedValue(VALID_KEY);
    clipboard.setStringAsync.mockClear();
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    await fireEvent.changeText(result.getByLabelText('OpenRouter API key'), VALID_KEY);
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

  it('announces the stored-key warning exactly once when hydration lands it after mount (#10)', async () => {
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    try {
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
    } finally {
      announceSpy.mockRestore();
    }
  });

  it('does not announce the stored-key warning for a profile already present at mount (#10)', async () => {
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    try {
      await renderScreen(<ConnectScreen />, { tier: 'regular' });
      const warningCalls = announceSpy.mock.calls.filter(([message]) =>
        String(message).includes('A key is already stored')
      );
      expect(warningCalls).toHaveLength(0);
    } finally {
      announceSpy.mockRestore();
    }
  });

  it('explains the disabled Connect button with the remaining wait in its hint (#11)', async () => {
    givenRejectingConnect(
      new ApiError({
        kind: 'rate_limited',
        message: 'Too many attempts. Wait before trying again.',
        retryAfterMs: 60_000,
      })
    );
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const field = result.getByLabelText('OpenRouter API key');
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

  it('never promises saved/stored in the footer on ephemeral (web) storage (#2)', async () => {
    const spy = jest.spyOn(vault, 'isEphemeralStorage').mockReturnValue(true);
    try {
      const result = await renderScreen(<ConnectScreen />, { tier: 'regular' });
      // Empty-state footer hint, ephemeral form.
      expect(
        result.getByText(
          'The key is checked against OpenRouter before it is held for this browsing session.'
        )
      ).toBeTruthy();
      expect(result.queryByText(/before it is saved/)).toBeNull();

      await fireEvent.changeText(result.getByLabelText('OpenRouter API key'), VALID_KEY);
      // Looks-valid footer line (and the same words the announcement uses).
      expect(
        result.getByText(
          'Looks like an OpenRouter key. It will be verified before it is held for this browsing session.'
        )
      ).toBeTruthy();
      expect(result.queryByText(/before it is stored/)).toBeNull();
      expect(result.queryByText(/before it is saved/)).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  it('announces a probe rejection on native, where ErrorState never announces a first mount (#5)', async () => {
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    try {
      givenRejectingConnect(
        new ApiError({ kind: 'unauthorized', message: 'OpenRouter rejected that key.' })
      );
      const result = await renderScreen(<ConnectScreen />, { tier: null });
      await fireEvent.changeText(result.getByLabelText('OpenRouter API key'), VALID_KEY);
      announceSpy.mockClear();
      await fireEvent.press(result.getByLabelText('Connect'));
      await waitFor(() => expect(result.getByText('OpenRouter rejected that key.')).toBeTruthy());
      expect(announceSpy).toHaveBeenCalledWith('OpenRouter rejected that key.');
    } finally {
      announceSpy.mockRestore();
    }
  });

  it('submits the fully typed key after incremental typing bursts (#3)', async () => {
    // `onConnect` now reads the candidate from the synchronous mirror, not
    // the rendered state: a burst of changeText calls ending in a submit
    // must hand the probe the final value, stripped, exactly once.
    const mockConnect = givenConnect('regular');
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const field = result.getByLabelText('OpenRouter API key');
    for (const prefix of ['s', 'sk-or-v1-alpha', 'sk-or-v1-alpha-key-1', VALID_KEY]) {
      await fireEvent.changeText(field, prefix);
    }
    await fireEvent.press(result.getByLabelText('Connect'));
    await waitFor(() => expect(mockConnect).toHaveBeenCalledTimes(1));
    expect(mockConnect).toHaveBeenCalledWith(VALID_KEY);
  });

  it('retains a seeded Retry-After error in the store on mount, so other screens stay gated (#4)', async () => {
    // Manual mount, as the clipboard-clear retention test above:
    // renderScreen would reseed the store first.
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
    const result = await render(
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

    // Shown once here from the seeded local copy…
    expect(result.getByText('Too many attempts. Wait before trying again.')).toBeTruthy();
    // …but NOT cleared from the store: Settings' Re-verify gate reads the
    // store error, and clearing it on mount let those surfaces probe
    // inside the server-named window.
    await act(async () => {});
    expect(useCredentialStore.getState().error?.message).toBe(
      'Too many attempts. Wait before trying again.'
    );
  });

  it('caps Paste-button registration at SECRET_MAX_LENGTH for an oversized clipboard (#7)', async () => {
    (rememberCopiedSecretSecondary as jest.Mock).mockClear();
    const oversized = `sk-or-v1-${'a'.repeat(600)}`;
    clipboard.getStringAsync.mockResolvedValue(oversized);
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const field = result.getByLabelText('OpenRouter API key');

    await fireEvent.press(result.getByLabelText('Paste'));
    await waitFor(() => expect(field.props.value).toBe(oversized.slice(0, 512)));
    // Every registration from the paste path stayed within the cap — the
    // whole 610-char clipboard document is never retained or hashed.
    const registered = (rememberCopiedSecretSecondary as jest.Mock).mock.calls.map(
      ([value]) => value as string
    );
    expect(registered.length).toBeGreaterThan(0);
    expect(registered.every((value) => value.length <= 512)).toBe(true);
    expect(registered).toContain(oversized.slice(0, 512));
  });

  it('compare-clears the first-pasted key on discard after a paste-then-edit (#8)', async () => {
    const pasted = 'sk-or-v1-aaaaaaaaaaaaaaaa';
    clipboard.getStringAsync.mockResolvedValue(pasted);
    clipboard.setStringAsync.mockClear();
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const field = result.getByLabelText('OpenRouter API key');

    await fireEvent.press(result.getByLabelText('Paste'));
    await waitFor(() => expect(field.props.value).toBe(pasted));
    // The canonical fix-a-typo edit: the field now holds B, but the system
    // clipboard still holds the first-pasted A.
    await fireEvent.changeText(field, `${pasted}x`);

    await act(async () => {
      mockBeforeRemoveHandler?.({
        preventDefault: jest.fn(),
        data: { action: undefined },
      });
    });
    await waitFor(() => expect(result.getByText('Discard the pasted key?')).toBeTruthy());
    await fireEvent.press(result.getByText('Discard'));
    // Matching only the current field value (B) would miss and leave A
    // pasteable; the first-pasted match blanks it.
    await waitFor(() => expect(clipboard.setStringAsync).toHaveBeenCalledWith(''));
  });

  it('makes the Connected heading programmatically focusable on web (#12)', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(Platform, 'OS');
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    try {
      givenConnect('regular');
      const result = await renderScreen(<ConnectScreen />, { tier: null });
      await fireEvent.changeText(result.getByLabelText('OpenRouter API key'), VALID_KEY);
      await fireEvent.press(result.getByLabelText('Connect'));
      await waitFor(() => expect(result.getByText('Connected')).toBeTruthy());
      expect(result.getByText('Connected').props.tabIndex).toBe(-1);
    } finally {
      if (descriptor) Object.defineProperty(Platform, 'OS', descriptor);
    }
  });
});
