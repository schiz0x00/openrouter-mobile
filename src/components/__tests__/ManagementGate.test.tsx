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

import { fireEvent, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, Linking, StyleSheet } from 'react-native';

import { areManagementGatePropsEqual, ManagementGate } from '@/components/ManagementGate';
import { TypeScale } from '@/theme/tokens';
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

  it('gives both primary actions — and the docs link — an accessibility hint', async () => {
    await renderScreen(<ManagementGate capability="analytics.query" />, { tier: 'regular' });

    // The pair advertises its destinations symmetrically: Create said where
    // it goes while Paste (and the docs link) said nothing, so a screen
    // reader user heard two labels with no consequence attached to either.
    expect(
      screen.getByRole('button', { name: MANAGEMENT_REQUIRED_STATE.actions.createManagementKey })
        .props.accessibilityHint
    ).toBe('Opens openrouter.ai in your browser to create a new Management key');
    expect(
      screen.getByRole('button', { name: MANAGEMENT_REQUIRED_STATE.actions.pasteDifferentKey })
        .props.accessibilityHint
    ).toBe('Opens the connect screen to paste an existing Management key');
    expect(
      screen.getByRole('link', { name: 'How Management keys work' }).props.accessibilityHint
    ).toBe('Opens openrouter.ai in your browser');
  });

  it('demotes the combined gate’s second title below the card headline', async () => {
    await renderScreen(<ManagementGate capability={['credits.balance', 'analytics.query']} />, {
      tier: 'regular',
    });

    // Still a header (rotor navigation finds every missing capability), but
    // at `bodyStrong`, not the card headline's own `headline` step — two
    // competing screen titles in one card flattened the hierarchy.
    const secondTitle = screen.getByText(MANAGEMENT_REQUIRED_COPY['analytics.query'].title);
    expect(secondTitle.props.accessibilityRole).toBe('header');
    const flat = StyleSheet.flatten(secondTitle.props.style as never) as Record<string, unknown>;
    expect(flat.fontSize).toBe(TypeScale.bodyStrong.fontSize);
    expect(flat.fontSize).not.toBe(TypeScale.headline.fontSize);
  });

  it('pushes /connect once on a double-tap of Paste', async () => {
    await renderScreen(<ManagementGate capability="analytics.query" />, { tier: 'regular' });

    // Unconditional pushes stack two /connect screens; success pops one with
    // `router.back()` and strands the duplicate beneath it.
    await fireEvent.press(screen.getByText(MANAGEMENT_REQUIRED_STATE.actions.pasteDifferentKey));
    await fireEvent.press(screen.getByText(MANAGEMENT_REQUIRED_STATE.actions.pasteDifferentKey));

    expect(routerMock.push).toHaveBeenCalledTimes(1);
    expect(routerMock.push).toHaveBeenCalledWith({
      pathname: '/connect',
      params: { intent: 'management' },
    });
  });

  it('explains itself in a Notice when no browser handles the Create tap', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockRejectedValue(new Error('no handler'));
    await renderScreen(<ManagementGate capability="analytics.query" />, { tier: 'regular' });

    await fireEvent.press(screen.getByText(MANAGEMENT_REQUIRED_STATE.actions.createManagementKey));

    await waitFor(() => expect(screen.getByText("Couldn't open your browser")).toBeTruthy());
    expect(screen.getByText('Go to openrouter.ai/settings/management-keys yourself.')).toBeTruthy();
    openURL.mockRestore();
  });

  it('treats a resolved-false open (blocked web popup) as a failure too', async () => {
    // RNWeb's `window.open` resolves `false` when the popup is blocked
    // rather than rejecting — a rejection-only handler reads that as success
    // and the tap still does nothing.
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(false as never);
    await renderScreen(<ManagementGate capability="analytics.query" />, { tier: 'regular' });

    await fireEvent.press(screen.getByText('How Management keys work'));

    await waitFor(() => expect(screen.getByText("Couldn't open your browser")).toBeTruthy());
    expect(
      screen.getByText(
        'Go to openrouter.ai/docs/guides/overview/auth/management-api-keys yourself.'
      )
    ).toBeTruthy();
    openURL.mockRestore();
  });

  it('shows no failure Notice when the browser opens fine', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    await renderScreen(<ManagementGate capability="analytics.query" />, { tier: 'regular' });

    await fireEvent.press(screen.getByText(MANAGEMENT_REQUIRED_STATE.actions.createManagementKey));

    await waitFor(() => expect(openURL).toHaveBeenCalled());
    expect(screen.queryByText("Couldn't open your browser")).toBeNull();
    openURL.mockRestore();
  });

  it('stacks the primary pair full-width on a phone, side-by-side on a wide viewport', async () => {
    const spyOnWindow = (width: number, fontScale: number) =>
      jest
        .spyOn(Dimensions, 'get')
        .mockImplementation(() => ({ width, height: 800, scale: 2, fontScale }) as never);
    const actionsStyle = () =>
      StyleSheet.flatten(
        screen.getByTestId('management-gate-primary-actions').props.style as never
      ) as unknown as Record<string, unknown>;

    // 360dp phone at 1.0x: card-inner width cannot hold the pair's 366pt, so
    // the row stacks instead of wrapping 'Paste…' onto an orphaned line.
    let spy = spyOnWindow(360, 1);
    await renderScreen(<ManagementGate capability="analytics.query" />, { tier: 'regular' });
    expect(actionsStyle().flexDirection).toBe('column');
    spy.mockRestore();

    // Wide viewport (tablet/web) at 1.0x keeps the side-by-side primary row.
    spy = spyOnWindow(768, 1);
    await renderScreen(<ManagementGate capability="analytics.query" />, { tier: 'regular' });
    expect(actionsStyle().flexDirection).toBe('row');
    spy.mockRestore();

    // Large type scales the pair's need past even a tablet's inner width:
    // 768pt at 2.0x stacks rather than wrapping mid-label.
    spy = spyOnWindow(768, 2);
    await renderScreen(<ManagementGate capability="analytics.query" />, { tier: 'regular' });
    expect(actionsStyle().flexDirection).toBe('column');
    spy.mockRestore();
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

describe('areManagementGatePropsEqual (the memo comparator)', () => {
  it('treats a fresh capability array with the same entries as equal', () => {
    // Overview hands down a new array literal on every poll; the memo exists
    // precisely so that identity churn does not rebuild the card.
    expect(
      areManagementGatePropsEqual(
        { capability: ['credits.balance', 'analytics.query'] },
        { capability: ['credits.balance', 'analytics.query'] }
      )
    ).toBe(true);
  });

  it('treats the single-string and one-element-list forms as equal', () => {
    expect(
      areManagementGatePropsEqual({ capability: 'keys.manage' }, { capability: ['keys.manage'] })
    ).toBe(true);
  });

  it('differs when a capability changes, is added, or is reordered', () => {
    expect(
      areManagementGatePropsEqual({ capability: 'keys.manage' }, { capability: 'analytics.query' })
    ).toBe(false);
    expect(
      areManagementGatePropsEqual(
        { capability: ['credits.balance'] },
        { capability: ['credits.balance', 'analytics.query'] }
      )
    ).toBe(false);
    expect(
      areManagementGatePropsEqual(
        { capability: ['credits.balance', 'analytics.query'] },
        { capability: ['analytics.query', 'credits.balance'] }
      )
    ).toBe(false);
  });

  it('compares style by identity', () => {
    const style = { marginTop: 8 };
    expect(
      areManagementGatePropsEqual(
        { capability: 'keys.manage', style },
        { capability: 'keys.manage', style }
      )
    ).toBe(true);
    expect(
      areManagementGatePropsEqual(
        { capability: 'keys.manage', style },
        { capability: 'keys.manage', style: { marginTop: 8 } }
      )
    ).toBe(false);
  });
});
