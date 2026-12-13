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
 *
 * The composition assertions pin the `NoKeyState` re-implementation: the
 * gate is the shared left-aligned bordered card (capability title as the one
 * header, capability body as the copy), ONE primary row holding the
 * Create-or-Paste pair, and the docs link as the single secondary. The
 * combined form (a capability *list*, for a credential missing more than
 * one) keeps that shape: every listed title/body in the one card, still
 * one docs link and one Create/Paste row.
 */

import { fireEvent, screen } from '@testing-library/react-native';
import React from 'react';
import { Linking } from 'react-native';

import { ManagementGate } from '@/components/ManagementGate';
import {
  MANAGEMENT_KEYS_DOCS_URL,
  MANAGEMENT_KEYS_URL,
  MANAGEMENT_REQUIRED_COPY,
  MANAGEMENT_REQUIRED_STATE,
} from '@/lib/api/capabilities';
import { renderScreen, routerMock } from '@/testing/screen';

describe('ManagementGate', () => {
  it('opens OpenRouter’s Management-key page for "Create a management key"', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    await renderScreen(<ManagementGate capability="analytics.query" />, { tier: 'regular' });

    await fireEvent.press(screen.getByText(MANAGEMENT_REQUIRED_STATE.actions.createManagementKey));

    expect(openURL).toHaveBeenCalledWith(MANAGEMENT_KEYS_URL);
    expect(routerMock.push).not.toHaveBeenCalled();
    openURL.mockRestore();
  });

  it('opens this app’s key entry for "Paste a different key"', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    await renderScreen(<ManagementGate capability="analytics.query" />, { tier: 'regular' });

    await fireEvent.press(screen.getByText(MANAGEMENT_REQUIRED_STATE.actions.pasteDifferentKey));

    expect(routerMock.push).toHaveBeenCalledWith({
      pathname: '/connect',
      params: { intent: 'management' },
    });
    expect(openURL).not.toHaveBeenCalled();
    openURL.mockRestore();
  });

  it('renders the NoKeyState composition for the capability: one header, its body, one Create-or-Paste row and one docs link', async () => {
    await renderScreen(<ManagementGate capability="keys.manage" />, { tier: 'regular' });

    // The capability title is the card's single heading (NoKeyState headline
    // carries the header role), and its body is the card copy. Another
    // capability's wording must not leak in.
    expect(screen.getByRole('header')).toHaveTextContent(
      MANAGEMENT_REQUIRED_COPY['keys.manage'].title
    );
    expect(screen.getByText(MANAGEMENT_REQUIRED_COPY['keys.manage'].body)).toBeTruthy();
    expect(screen.queryByText(MANAGEMENT_REQUIRED_COPY['analytics.query'].title)).toBeNull();

    // Exactly the §6.9 pair as buttons, plus exactly one link (the docs
    // secondary) — no third route out, no duplicated action.
    expect(screen.getAllByRole('button')).toHaveLength(2);
    expect(screen.getByText(MANAGEMENT_REQUIRED_STATE.actions.createManagementKey)).toBeTruthy();
    expect(screen.getByText(MANAGEMENT_REQUIRED_STATE.actions.pasteDifferentKey)).toBeTruthy();
    expect(screen.getAllByRole('link')).toHaveLength(1);
    expect(screen.getByText('How Management keys work')).toBeTruthy();
  });

  it('renders the combined gate for a capability list: both titles and bodies, one docs link, one Create/Paste row', async () => {
    await renderScreen(<ManagementGate capability={['credits.balance', 'analytics.query']} />, {
      tier: 'regular',
    });

    // Every listed capability's title/body, verbatim — the analytics title
    // must not be dropped just because it is second in the list.
    expect(screen.getByText(MANAGEMENT_REQUIRED_COPY['credits.balance'].title)).toBeTruthy();
    expect(screen.getByText(MANAGEMENT_REQUIRED_COPY['credits.balance'].body)).toBeTruthy();
    expect(screen.getByText(MANAGEMENT_REQUIRED_COPY['analytics.query'].title)).toBeTruthy();
    expect(screen.getByText(MANAGEMENT_REQUIRED_COPY['analytics.query'].body)).toBeTruthy();

    // Still exactly one pair of actions and one docs link — the combined
    // gate replaces two stacked gates, it does not stack them into one card.
    expect(screen.getAllByRole('button')).toHaveLength(2);
    expect(screen.getAllByText(MANAGEMENT_REQUIRED_STATE.actions.createManagementKey)).toHaveLength(
      1
    );
    expect(screen.getAllByText(MANAGEMENT_REQUIRED_STATE.actions.pasteDifferentKey)).toHaveLength(
      1
    );
    expect(screen.getAllByRole('link')).toHaveLength(1);
    expect(screen.getByText('How Management keys work')).toBeTruthy();
  });

  it('opens the Management-keys docs for "How Management keys work" without navigating in-app', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    await renderScreen(<ManagementGate capability="analytics.query" />, { tier: 'regular' });

    await fireEvent.press(screen.getByText('How Management keys work'));

    expect(openURL).toHaveBeenCalledWith(MANAGEMENT_KEYS_DOCS_URL);
    expect(routerMock.push).not.toHaveBeenCalled();
    openURL.mockRestore();
  });
});
