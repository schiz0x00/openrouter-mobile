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

import { fireEvent } from '@testing-library/react-native';
import * as Clipboard from 'expo-clipboard';
import * as ScreenCapture from 'expo-screen-capture';
import React from 'react';
import { AccessibilityInfo, Keyboard, StyleSheet } from 'react-native';

import ConnectScreen from '../connect';
import { useCredentialStore } from '../../state/credential';
import {
  givenCredential,
  renderScreen,
  resetApi,
  routerMock,
  setSearchParams,
  waitFor,
} from '../../testing/screen';

jest.mock('expo-screen-capture', () => ({
  preventScreenCaptureAsync: jest.fn(async () => undefined),
  allowScreenCaptureAsync: jest.fn(async () => undefined),
}));

jest.mock('expo-clipboard', () => ({
  setStringAsync: jest.fn(async () => true),
  getStringAsync: jest.fn(async () => ''),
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
    expect(
      result.getByText('Recommended: an inference key for completions and this key’s usage.')
    ).toBeTruthy();

    await fireEvent.press(result.getByTestId('key-tier-management'));
    expect(
      result.getByText('Management: balance, analytics and key control — no completions.')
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
});

describe('arrival intent', () => {
  it('shows management guidance and recommendation when arriving with intent=management', async () => {
    setSearchParams({ intent: 'management' });
    const result = await renderScreen(<ConnectScreen />, { tier: null });

    expect(
      result.getByText('Management: balance, analytics and key control — no completions.')
    ).toBeTruthy();
    expect(
      result.queryByText('Recommended: an inference key for completions and this key’s usage.')
    ).toBeNull();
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
    expect(
      result.getByText('Recommended: an inference key for completions and this key’s usage.')
    ).toBeTruthy();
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
    expect(
      result.getByText('Recommended: an inference key for completions and this key’s usage.')
    ).toBeTruthy();
    expect(result.getByLabelText(/Regular inference key.*recommended/)).toBeTruthy();
    expect(result.queryByLabelText(/Management key.*recommended/)).toBeNull();
  });

  it('ignores an unknown intent value and falls back to regular', async () => {
    setSearchParams({ intent: 'bogus' });
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    expect(
      result.getByText('Recommended: an inference key for completions and this key’s usage.')
    ).toBeTruthy();
    expect(result.getByLabelText(/Regular inference key.*recommended/)).toBeTruthy();
    expect(result.queryByLabelText(/Management key.*recommended/)).toBeNull();
  });

  it('honours the first value of a repeated intent param', async () => {
    setSearchParams({ intent: ['management', 'regular'] });
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    expect(
      result.getByText('Management: balance, analytics and key control — no completions.')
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
  it('puts GET A KEY above PASTE A KEY on a genuine first run', async () => {
    const result = await renderScreen(<ConnectScreen />, { tier: null });
    const tree = JSON.stringify(result.toJSON());
    expect(tree.indexOf('GET A KEY')).toBeGreaterThan(-1);
    expect(tree.indexOf('GET A KEY')).toBeLessThan(tree.indexOf('PASTE A KEY'));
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
      expect(result.queryAllByLabelText('Connected')).toHaveLength(0);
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
    // The user's own key is not hidden from them by a protection failure.
    expect(result.getByLabelText('Hide')).toBeTruthy();
  });
});
