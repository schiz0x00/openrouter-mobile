/**
 * §6.9's Management-key gate, wired.
 *
 * The two destinations are the whole reason this component exists: `create` is
 * an external page on openrouter.ai and `paste` is this app's key entry, and
 * the gate shipped for a while with the *second* handler on three screens
 * doing the *first* action's job — a copy-paste that reads as correct in the
 * source. These assertions are what stop that from coming back, and they are
 * on the wired component rather than on `GatedState`, because `GatedState`
 * itself only knows that it was handed two callbacks.
 */

import { fireEvent, screen } from '@testing-library/react-native';
import React from 'react';
import { Linking } from 'react-native';

import { ManagementGate } from '@/components/ManagementGate';
import { MANAGEMENT_KEYS_URL, MANAGEMENT_REQUIRED_STATE } from '@/lib/api/capabilities';
import { renderScreen, routerMock } from '@/testing/screen';

describe('ManagementGate', () => {
  it('opens OpenRouter\u2019s Management-key page for "Create a management key"', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    await renderScreen(<ManagementGate capability="analytics.query" />, { tier: 'regular' });

    await fireEvent.press(screen.getByText(MANAGEMENT_REQUIRED_STATE.actions.createManagementKey));

    expect(openURL).toHaveBeenCalledWith(MANAGEMENT_KEYS_URL);
    expect(routerMock.push).not.toHaveBeenCalled();
    openURL.mockRestore();
  });

  it('opens this app\u2019s key entry for "Paste a different key"', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    await renderScreen(<ManagementGate capability="analytics.query" />, { tier: 'regular' });

    await fireEvent.press(screen.getByText(MANAGEMENT_REQUIRED_STATE.actions.pasteDifferentKey));

    expect(routerMock.push).toHaveBeenCalledWith('/connect');
    expect(openURL).not.toHaveBeenCalled();
    openURL.mockRestore();
  });
});
