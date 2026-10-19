/**
 * Settings — the credential section, the management-key upgrade, and the
 * web-only privacy links.
 *
 * Three things the screen is the only surface for:
 *
 *   - **A re-verify of an already-connected key.** It deliberately keeps
 *     `status: 'connected'` so gated routes do not blank for the length of the
 *     probe, which leaves `isRevalidating` as the only observable that says a
 *     probe is running. Nothing read it, so "Verify now" and pull-to-refresh
 *     sat still through a 20-second request and invited a second press.
 *   - **The upgrade path.** A regular key unlocks the inference half and
 *     nothing else. The screen listed what was locked and linked to
 *     openrouter.ai — where a key is *created*, not where this app's stored key
 *     is replaced. `§7.2` calls for "add a Management key" in this section.
 *   - **§7.2's Data & privacy block:** the retention posture, the
 *     prompt/response disclosure, and the three web-only deep links. The URLs
 *     were defined in `capabilities.ts` and imported by nothing.
 */

import { fireEvent } from '@testing-library/react-native';
import React from 'react';
import { Linking } from 'react-native';

import SettingsScreen from '../settings';
import { useCredentialStore } from '../../../state/credential';
import { renderScreen, resetApi, routerMock, waitFor } from '../../../testing/screen';

beforeEach(() => {
  resetApi();
  useCredentialStore.setState({ isRevalidating: false });
});

describe('a re-verify of a connected key', () => {
  it('shows the probe that the status alone cannot show', async () => {
    // Set before the render: `givenCredential` fills in the status and profile
    // and leaves this flag alone, and writing to the store after a render would
    // need an `act` scope nested inside RNTL's own — which React refuses.
    useCredentialStore.setState({ isRevalidating: true });
    const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });

    await waitFor(() =>
      expect(result.getByLabelText('Verify now').props.accessibilityState).toMatchObject({
        busy: true,
        disabled: true,
      })
    );
  });

  it('has an idle button once the probe has finished', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });

    // The other half of the same fact: the spinner is driven by the flag, not
    // left on. A connected key that is not being re-checked has a live button.
    await waitFor(() =>
      expect(result.getByLabelText('Verify now').props.accessibilityState).toMatchObject({
        busy: false,
        disabled: false,
      })
    );
  });
});

describe('a connected regular key', () => {
  it('is offered the Management-key upgrade, with what it costs', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });

    const button = await waitFor(() => result.getByLabelText('Add a Management key'));
    // Account-admin access is the sentence that changes the decision, so it
    // travels with the button rather than being implied by the label.
    expect(result.getByText('Account-wide analytics and key management')).toBeTruthy();

    await fireEvent.press(button);
    expect(routerMock.push).toHaveBeenCalledWith('/connect');
  });

  it('sees the three web-only preferences as real links', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    try {
      const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });

      // The disclosure, not just the links: prompts and responses leave the
      // device, and the app states where they go.
      await waitFor(() => expect(result.getByText('DATA & PRIVACY')).toBeTruthy());
      expect(result.getByText(/Prompts and responses go to OpenRouter/)).toBeTruthy();
      expect(result.getByText('Managed on the web, not by this app')).toBeTruthy();

      await fireEvent.press(result.getByText('Prompt logging and privacy'));
      expect(openURL).toHaveBeenCalledWith('https://openrouter.ai/settings/privacy');

      await fireEvent.press(result.getByText('Notifications'));
      expect(openURL).toHaveBeenCalledWith('https://openrouter.ai/settings/notifications');

      await fireEvent.press(result.getByText('Credits and billing'));
      expect(openURL).toHaveBeenCalledWith('https://openrouter.ai/settings/credits');
    } finally {
      openURL.mockRestore();
    }
  });
});

describe('a connected Management key', () => {
  it('has nothing to upgrade', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: 'management' });

    await waitFor(() => expect(result.getByText('MANAGEMENT')).toBeTruthy());
    expect(result.queryByLabelText('Add a Management key')).toBeNull();
  });
});
