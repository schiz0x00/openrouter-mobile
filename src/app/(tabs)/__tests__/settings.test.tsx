/**
 * Settings — identity first, quiet capability summary, Sheet confirmations,
 * and the one-line web/legal rows.
 *
 * Pin list (W3-1):
 *   - the identity/tier card precedes the Organization links (the screen's
 *     central fact is which kind of key is connected, not the admin routes)
 *   - MANAGEMENT is never warning-toned; amber means "needs action"
 *   - "Re-verify key" is a secondary action, and reports the probe through
 *     `isRevalidating` (status deliberately stays `connected`)
 *   - both destructive confirmations open in a Sheet
 *   - no `gen- id` string; one shared no-key state when disconnected
 *   - Organization subtitles fit one line at 360dp (asserted as exact short
 *     copy with a length bound — jest has no layout engine to ellipsize with)
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent } from '@testing-library/react-native';
import React from 'react';
import { Linking, StyleSheet } from 'react-native';

import SettingsScreen from '../settings';
import { clearAllLocalData } from '../../../lib/storage/clearAll';
import { useCredentialStore } from '../../../state/credential';
import { Spacing, themes } from '../../../theme/tokens';
import {
  registerHarnessQueryClient,
  renderScreen,
  resetApi,
  routerMock,
  waitFor,
} from '../../../testing/screen';

jest.mock('../../../lib/storage/clearAll', () => ({ clearAllLocalData: jest.fn() }));

const mockedClearAllLocalData = clearAllLocalData as jest.Mock;

beforeEach(() => {
  resetApi();
  useCredentialStore.setState({ isRevalidating: false });
});

/** Flatten a rendered node's style (array or callback result) into one object. */
function flattenStyle(style: unknown): Record<string, unknown> {
  const resolved =
    typeof style === 'function'
      ? (style as (state: { pressed: boolean }) => unknown)({ pressed: false })
      : style;
  return (StyleSheet.flatten(resolved as never) ?? {}) as Record<string, unknown>;
}

function textColor(style: unknown): unknown {
  return flattenStyle(style).color;
}

describe('a re-verify of a connected key', () => {
  it('shows the probe that the status alone cannot show', async () => {
    // Set before the render: `givenCredential` fills in the status and profile
    // and leaves this flag alone, and writing to the store after a render would
    // need an `act` scope nested inside RNTL's own — which React refuses.
    useCredentialStore.setState({ isRevalidating: true });
    const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });

    await waitFor(() =>
      expect(result.getByLabelText('Re-verify key').props.accessibilityState).toMatchObject({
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
      expect(result.getByLabelText('Re-verify key').props.accessibilityState).toMatchObject({
        busy: false,
        disabled: false,
      })
    );
  });

  it('is a secondary action, never the chartreuse primary', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });

    const button = await waitFor(() => result.getByLabelText('Re-verify key'));
    const background = flattenStyle(button.props.style).backgroundColor;
    // Secondary fill in either theme — and emphatically not the accent fill a
    // primary "Verify now" used to spend inside an already-connected card.
    expect([themes.light.colors.surfacePressed, themes.dark.colors.surfacePressed]).toContain(
      background
    );
    expect([themes.light.colors.accent, themes.dark.colors.accent]).not.toContain(background);
    expect(result.queryByLabelText('Verify now')).toBeNull();
  });
});

describe('the account hierarchy', () => {
  it('puts the identity card before the Organization links', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: 'management' });

    await waitFor(() => expect(result.getByText('ORGANIZATION')).toBeTruthy());
    // Render order, walked rather than stringified: the host tree contains a
    // circular context reference, so JSON.stringify cannot serialize it.
    const texts: string[] = [];
    const walk = (node: unknown): void => {
      if (typeof node === 'string') {
        texts.push(node);
        return;
      }
      if (node && typeof node === 'object' && 'children' in node) {
        const children = (node as { children?: unknown }).children;
        if (Array.isArray(children)) children.forEach(walk);
      }
    };
    walk(result.toJSON());
    const rendered = texts.join('\n');
    const identityAt = rendered.indexOf('Management key');
    const organizationAt = rendered.indexOf('ORGANIZATION');
    const firstLinkAt = rendered.indexOf('Workspaces and budgets');
    expect(identityAt).toBeGreaterThan(-1);
    expect(organizationAt).toBeGreaterThan(identityAt);
    expect(firstLinkAt).toBeGreaterThan(organizationAt);
  });

  it('renders MANAGEMENT without the warning tone', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: 'management' });

    const chip = await waitFor(() => result.getByText('MANAGEMENT'));
    const color = textColor(chip.props.style);
    expect([themes.light.colors.warning, themes.dark.colors.warning]).not.toContain(color);
    expect(color).toBe(
      // The management tone's ink is the secondary text colour in both themes.
      themes.light.colors.textSecondary === color
        ? themes.light.colors.textSecondary
        : themes.dark.colors.textSecondary
    );
  });

  it('summarises capabilities without green Unlocked rows', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: 'management' });

    await waitFor(() => expect(result.getByText('Account balance')).toBeTruthy());
    expect(result.queryByText('Unlocked')).toBeNull();
    expect(result.queryByText('Locked')).toBeNull();
    // What a Management key cannot do is one line, inference included.
    expect(result.getByText(/Not with this key: inference/)).toBeTruthy();
  });

  it('keeps Organization subtitles to one short line at 360dp', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: 'management' });

    const expected = [
      'Scopes and spending budgets',
      'Upstream provider credentials',
      'Who can access the account',
      'Limits on models, providers, regions',
    ];
    for (const subtitle of expected) {
      await waitFor(() => expect(result.getByText(subtitle)).toBeTruthy());
      // 40 caption characters is the widest subtitle that still fits one line
      // beside the chevron at 360dp; anything longer ellipsized mid-word.
      expect(subtitle.length).toBeLessThanOrEqual(40);
    }
  });
});

describe('a connected regular key', () => {
  it('is offered the Management-key upgrade, with what it costs', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });

    const button = await waitFor(() => result.getByLabelText('Paste a Management key'));
    // Account-admin access is the sentence that changes the decision, so it
    // travels with the button rather than being implied by the label.
    expect(result.getByText('Account-wide analytics and key management')).toBeTruthy();
    expect(result.getByText(/can delete every key/)).toBeTruthy();

    await fireEvent.press(button);
    expect(routerMock.push).toHaveBeenCalledWith({
      pathname: '/connect',
      params: { intent: 'management' },
    });
    // Creation is the separate external destination, labelled as such.
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    await fireEvent.press(await waitFor(() => result.getByLabelText('Create a Management key')));
    expect(openURL).toHaveBeenCalledWith('https://openrouter.ai/settings/management-keys');
  });

  it('sees the three web-only preferences as real links, without raw URL subtitles', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    try {
      const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });

      // The visible disclosure is two lines now; the full retention posture
      // sits behind its disclosure row.
      await waitFor(() => expect(result.getByText('DATA & PRIVACY')).toBeTruthy());
      expect(result.getByText(/Prompts go to OpenRouter and your provider/)).toBeTruthy();
      expect(result.getByText('Managed on the web, not by this app')).toBeTruthy();
      // No per-row raw URLs anywhere on the screen.
      expect(result.queryByText('openrouter.ai/settings/privacy')).toBeNull();
      expect(result.queryByText('openrouter.ai/settings/notifications')).toBeNull();
      expect(result.queryByText('openrouter.ai/settings/credits')).toBeNull();
      expect(result.queryByText('openrouter.ai/settings/keys')).toBeNull();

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

  it('fixes the History subtitle and drops its decorative icon copy', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });

    await waitFor(() => expect(result.getByText('Look up a request')).toBeTruthy());
    expect(result.getByText('By gen-id, plus the 30-day rollup')).toBeTruthy();
    expect(result.queryByText(/gen- id/)).toBeNull();
  });
});

describe('appearance', () => {
  it('keeps a real Theme control whose caption says it applies immediately', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });

    await waitFor(() => expect(result.getByLabelText('Theme preference')).toBeTruthy());
    expect(result.getByText(/Applies immediately/)).toBeTruthy();
  });
});

describe('destructive confirmations', () => {
  it('opens Disconnect in a Sheet with a filled-danger confirm', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });

    const trigger = await waitFor(() => result.getAllByLabelText('Disconnect')[0]);
    await fireEvent.press(trigger!);

    await waitFor(() => expect(result.getByTestId('disconnect-confirm')).toBeTruthy());
    expect(result.getByText('Delete the stored key from this device?')).toBeTruthy();
    expect(result.getByText(/paste the key again to reconnect/)).toBeTruthy();
  });

  it('opens Delete-all in a Sheet, not an inline below-fold panel', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });

    const trigger = await waitFor(() => result.getByLabelText('Delete all local data'));
    // Closed: the confirm is nowhere on screen.
    expect(result.queryByTestId('delete-confirm')).toBeNull();

    await fireEvent.press(trigger);

    await waitFor(() => expect(result.getByTestId('delete-confirm')).toBeTruthy());
    expect(result.getByText('Delete all local data on this device?')).toBeTruthy();
    expect(result.getByText(/This cannot be undone/)).toBeTruthy();
  });

  it('closes the confirmation sheet on a partial failure so the reason is visible', async () => {
    // The failure explanation lives in the inline result note on the page
    // behind the sheet. Keeping the sheet open on failure covered exactly
    // that note, leaving a re-enabled "Delete everything" button with no
    // visible reason it had not worked.
    mockedClearAllLocalData.mockResolvedValue({
      ok: false,
      keychainCleared: false,
      cacheCleared: false,
      storageKeysRemoved: [],
      queriesDiscarded: 0,
      mutationsDiscarded: 0,
      queriesInCacheAtStart: 0,
      errors: ['Storage refused to clear.'],
    });
    const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });

    const trigger = await waitFor(() => result.getByLabelText('Delete all local data'));
    await fireEvent.press(trigger);
    await fireEvent.press(await result.findByTestId('delete-confirm'));

    await waitFor(() => expect(result.queryByTestId('delete-confirm')).toBeNull());
    expect(result.getByText(/Could not delete everything/)).toBeTruthy();
    expect(result.getByText(/Storage refused to clear/)).toBeTruthy();
  });
});

describe('the bulk refresh', () => {
  it('keeps its spinner through the invalidate phase, not only the verify', async () => {
    // `refresh()` awaits `invalidateQueries()` (every active refetch) before
    // `verify()` starts. A spinner bound only to the credential store's
    // verifying flag is idle through that whole phase — the pull dismisses
    // instantly, then the spinner pops back for the verify.
    let releaseInvalidate: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseInvalidate = resolve;
    });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 0 } },
    });
    // Registered for teardown-after-unmount in the setup's `afterEach`;
    // a `client.clear()` at the end of this test would destroy the queries
    // while still mounted and let their unmount reschedule gc timers on
    // orphans no later clear can reach (see `registerHarnessQueryClient`).
    registerHarnessQueryClient(client);
    jest.spyOn(client, 'invalidateQueries').mockImplementation(() => gate);

    const result = await renderScreen(
      <QueryClientProvider client={client}>
        <SettingsScreen />
      </QueryClientProvider>,
      { tier: 'regular' }
    );

    const button = await waitFor(() => result.getByLabelText('Refresh account data'));
    await fireEvent.press(button);

    await waitFor(() =>
      expect(result.getByLabelText('Refresh account data').props.accessibilityState).toMatchObject({
        busy: true,
      })
    );

    releaseInvalidate();
    await waitFor(() =>
      expect(result.getByLabelText('Refresh account data').props.accessibilityState).toMatchObject({
        busy: false,
      })
    );
  });

  it('gaps the account identity icon from its label with a logical margin', async () => {
    // In RTL the icon/text gap is the inline-start side; a physical left
    // margin would leave the icon touching the label.
    const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });

    const label = await waitFor(() => result.getByText('sk-or-v1-test…test'));
    let node: unknown = label;
    let found: Record<string, unknown> | null = null;
    while (node && typeof node === 'object' && 'props' in node) {
      const style = (node as { props?: { style?: unknown } }).props?.style;
      if (style) {
        const flat = (StyleSheet.flatten(style as never) ?? {}) as Record<string, unknown>;
        if ('marginStart' in flat || 'marginLeft' in flat) {
          found = flat;
          break;
        }
      }
      node = (node as { parent?: unknown }).parent;
    }
    expect(found?.marginStart).toBe(Spacing.md);
    expect(found?.marginLeft).toBeUndefined();
  });
});

describe('legal rows', () => {
  it('uses one Privacy & terms row in the unconfigured fallback', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });

    await waitFor(() => expect(result.getByText('Privacy & terms — shown in app')).toBeTruthy());
    expect(result.queryByLabelText(/Terms of service/)).toBeNull();

    const rowLabel = 'Privacy & terms — shown in app, What this app stores and where';
    const row = result.getByLabelText(rowLabel);
    expect(row.props.accessibilityState).toMatchObject({ expanded: false });

    await fireEvent.press(result.getByText('Privacy & terms — shown in app'));

    expect(result.getByText('What this app stores')).toBeTruthy();
    expect(result.getByLabelText(rowLabel).props.accessibilityState).toMatchObject({
      expanded: true,
    });

    // The fallback summary must name the logo hosts: favicons are retrieved
    // from Google's t0.gstatic.com faviconV2 through openrouter.ai's
    // image-proxy, with no account data or key sent to a logo host.
    expect(result.getByText(/t0\.gstatic\.com faviconV2/)).toBeTruthy();
    expect(result.getByText(/image-proxy/)).toBeTruthy();
    expect(result.getByText(/No account data or API key is sent to a logo host/)).toBeTruthy();
    expect(result.queryByText(/requests only to openrouter\.ai/)).toBeNull();

    // Not a read-only client: with a Management key the app writes keys,
    // BYOK credentials, guardrails and workspace caps.
    expect(result.queryByText(/read-only client/)).toBeNull();
    expect(result.getByText(/can also create, edit and delete API keys/)).toBeTruthy();
    expect(result.getByText(/never writes to/)).toBeTruthy();
  });
});

describe('the blurred-tab gate', () => {
  it('renders only the light placeholder while never focused', async () => {
    // `useTabWarm` reads `useIsFocused` from expo-router; the shared stub
    // reports every screen focused, so flip it for this render (the
    // DonutChart blurred-gate pattern) and restore it after.
    const router = jest.requireMock('expo-router') as { useIsFocused: () => boolean };
    const originalUseIsFocused = router.useIsFocused;
    router.useIsFocused = () => false;
    try {
      const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });

      // The placeholder is the whole tree: title plus skeleton, none of the
      // heavy sections a never-opened tab should not pay to build.
      expect(result.getByText('Settings')).toBeTruthy();
      expect(result.queryByText('ACCOUNT')).toBeNull();
      expect(result.queryByText('APPEARANCE')).toBeNull();
      expect(result.queryByLabelText('Theme preference')).toBeNull();
      expect(result.queryByLabelText('Re-verify key')).toBeNull();
    } finally {
      router.useIsFocused = originalUseIsFocused;
    }
  });
});

describe('no key connected', () => {
  it('renders the shared NoKeyState with one primary action', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: null });

    await waitFor(() => expect(result.getByText('Settings')).toBeTruthy());
    expect(result.getByText('No key connected')).toBeTruthy();

    const connect = result.getByLabelText('Connect a key');
    await fireEvent.press(connect);
    expect(routerMock.push).toHaveBeenCalledWith('/connect');
  });
});

describe('a connected Management key', () => {
  it('has nothing to upgrade', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: 'management' });

    await waitFor(() => expect(result.getByText('MANAGEMENT')).toBeTruthy());
    expect(result.queryByLabelText('Add a Management key')).toBeNull();
  });
});
