/**
 * Settings — identity first, quiet capability summary, Sheet confirmations,
 * and the one-line web/legal rows.
 *
 * Pin list (W3-1):
 *   - the identity/tier card precedes the Organization links (the screen's
 *     central fact is which kind of key is connected, not the admin routes)
 *   - Management is never warning-toned; amber means "needs action"
 *   - "Re-verify key" is a secondary action, and reports the probe through
 *     `isRevalidating` (status deliberately stays `connected`)
 *   - both destructive confirmations open in a Sheet
 *   - no `gen- id` string; one shared no-key state when disconnected
 *   - Organization subtitles fit one line at 360dp (asserted as exact short
 *     copy with a length bound — jest has no layout engine to ellipsize with)
 */

import { onlineManager, QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, fireEvent, type RenderResult } from '@testing-library/react-native';
import React from 'react';
import {
  AccessibilityInfo,
  Dimensions,
  Linking,
  Platform,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import SettingsScreen from '../settings';
import { queryKeys } from '../../../hooks/queryKeys';
import { ATTRIBUTION_HEADERS } from '../../../lib/api/client';
import { ApiError } from '../../../lib/api/errors';
import { clearAllLocalData } from '../../../lib/storage/clearAll';
import { claimCredentialSupersession } from '../../../lib/storage/credentialSupersession';
import { suppressAppStorageWrites } from '../../../lib/storage/storageWriteSuppression';
import * as vault from '../../../lib/storage/vault';
import { useAppVisibilityStore } from '../../../state/appVisibility';
import {
  CLIPBOARD_CLEARED_MESSAGE,
  CLIPBOARD_CLEAR_ERROR_MESSAGE,
  setQueryClient,
  useCredentialStore,
} from '../../../state/credential';
import { haptics, useThemePreference } from '../../../theme/ThemeProvider';
import { Spacing, themes } from '../../../theme/tokens';
import {
  registerHarnessQueryClient,
  renderScreen,
  resetApi,
  routerMock,
  setIsFocused,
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

/** The `RefreshControl` the screen's ScrollView is actually wired with. */
function refreshControlOf(result: RenderResult) {
  const root = result.getByTestId('settings');
  return (
    root.props as {
      refreshControl?: { props: { onRefresh?: () => void; refreshing?: boolean } };
    }
  ).refreshControl;
}

/**
 * Reads the harness ThemeProvider's preference from inside the tree, so a
 * wipe test can preset Dark (through the real Segmented) and then assert the
 * wipe reset it to System — a fact no visible Settings copy states directly.
 */
function ThemeProbe() {
  const [preference] = useThemePreference();
  return <Text testID="theme-preference-probe">{preference}</Text>;
}

interface RefreshCounts {
  public: number;
  keyInfo: number;
  account: number;
}

/**
 * Mounted observers on the three query shapes the bulk-refresh predicate
 * must tell apart — the public catalog, `['key', 'info', …]`, and an
 * ordinary account query — counting every fetch. Active observers are
 * load-bearing: `invalidateQueries` only refetches active queries, so a
 * seeded-but-unmounted entry would count nothing either way and pin
 * nothing.
 */
function RefreshProbe({
  countsRef,
  failAccountOnRefetch = false,
}: {
  countsRef: { current: RefreshCounts };
  failAccountOnRefetch?: boolean;
}) {
  const epoch = useCredentialStore((s) => s.epoch);
  useQuery({
    queryKey: queryKeys.models(),
    queryFn: async () => {
      countsRef.current.public += 1;
      return [];
    },
  });
  useQuery({
    queryKey: queryKeys.keyInfo('regular', epoch),
    queryFn: async () => {
      countsRef.current.keyInfo += 1;
      return {};
    },
  });
  useQuery({
    queryKey: queryKeys.credits('regular', epoch),
    queryFn: async () => {
      countsRef.current.account += 1;
      if (failAccountOnRefetch && countsRef.current.account > 1) {
        throw new Error('account fetch failed');
      }
      return {};
    },
  });
  return null;
}

/**
 * Renders Settings against a real client (no `invalidateQueries` double)
 * with the probe mounted and `verify()` stubbed to a chosen outcome, and
 * waits until all three probe queries have fetched once. Restoring the
 * real `verify` is the caller's `finally` duty via the returned helper.
 */
async function renderRefreshHarness({
  verifyImpl,
  failAccountOnRefetch = false,
}: {
  verifyImpl: () => Promise<'verified' | 'failed' | 'skipped'>;
  failAccountOnRefetch?: boolean;
}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0 } },
  });
  registerHarnessQueryClient(client);
  const countsRef = { current: { public: 0, keyInfo: 0, account: 0 } as RefreshCounts };
  const counts = countsRef.current;
  const originalVerify = useCredentialStore.getState().verify;
  const result = await renderScreen(
    <QueryClientProvider client={client}>
      <>
        <SettingsScreen />
        <RefreshProbe countsRef={countsRef} failAccountOnRefetch={failAccountOnRefetch} />
      </>
    </QueryClientProvider>,
    { tier: 'regular' }
  );
  // Stubbed after the render on purpose: the harness seed now restores the
  // pristine credential actions, so a pre-render swap would be wiped and
  // the real probe (vault-empty in tests) would report "disconnected".
  useCredentialStore.setState({ verify: verifyImpl });
  await waitFor(() => {
    expect(counts.public).toBe(1);
    expect(counts.keyInfo).toBe(1);
    expect(counts.account).toBe(1);
  });
  return {
    result,
    counts,
    restoreVerify: () => useCredentialStore.setState({ verify: originalVerify, error: null }),
  };
}

describe('a re-verify of a connected key', () => {
  it('shows the probe that the status alone cannot show', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
    // Set after the render: the harness seed resets every probe-visible
    // field (isRevalidating included), so a pre-render write would be
    // wiped before the screen ever read it.
    await act(async () => {
      useCredentialStore.setState({ isRevalidating: true });
    });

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
    const identityAt = rendered.indexOf('sk-or-v1-test…test');
    const organizationAt = rendered.indexOf('ORGANIZATION');
    const firstLinkAt = rendered.indexOf('Scopes and spending budgets');
    expect(identityAt).toBeGreaterThan(-1);
    expect(organizationAt).toBeGreaterThan(identityAt);
    expect(firstLinkAt).toBeGreaterThan(organizationAt);
  });

  it('renders Management without the warning tone', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: 'management' });

    const chip = await waitFor(() => result.getByText('Management'));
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
    expect(result.getByText(/can create, edit and delete every key/)).toBeTruthy();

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
    expect(result.getByText('Lookup by generation id; rollup needs a Management key')).toBeTruthy();
    expect(result.queryByText(/gen- id/)).toBeNull();
  });
});

describe('appearance', () => {
  it('keeps a real Theme control whose caption says it applies immediately', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });

    await waitFor(() => expect(result.getByLabelText('Theme preference')).toBeTruthy());
    const caption = result.getByText(/Applies immediately/);
    expect(caption).toBeTruthy();
    // #0/#6: the caption reserves the tallest (System) branch's lines scaled
    // by the display font scale — four lines at 1x (caption lineHeight 18) —
    // so switching preference never resizes the card at any Dynamic Type size.
    expect(flattenStyle(caption.props.style).minHeight).toBe(
      Math.ceil(4 * Dimensions.get('window').fontScale) * themes.dark.type.caption.lineHeight
    );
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
    // The keychain was NOT cleared, so the store must not reconcile: the key
    // may still be on this device and Settings keeps describing it (the
    // `keychainCleared: true` variants below pin the opposite branch).
    expect(useCredentialStore.getState().status).toBe('connected');
    expect(useCredentialStore.getState().profile).not.toBeNull();
  });

  it('pressing the Disconnect confirm actually disconnects, drops only account cache, resets visibility, and routes to /connect', async () => {
    // Opening the sheet (asserted above) proves nothing about the handler:
    // a dead onDisconnect — no store disconnect, no cache drop, no
    // navigation — kept this suite green while Disconnect did nothing.
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 0 } },
    });
    registerHarnessQueryClient(client);
    // The root layout hands this same client to the credential store, whose
    // disconnect drops account queries selectively — wiring it here models
    // that, so the public catalog must survive while account rows go.
    setQueryClient(client);
    client.setQueryData(['account', 'settings-probe'], { label: 'cached row' });
    client.setQueryData(['models', 'public', 'probe'], { label: 'public catalog row' });
    const clearSpy = jest.spyOn(client, 'clear');
    useAppVisibilityStore.setState({ hidden: true, hydrated: true, saveFailed: false });

    const result = await renderScreen(
      <QueryClientProvider client={client}>
        <SettingsScreen />
      </QueryClientProvider>,
      { tier: 'regular' }
    );
    const before = useCredentialStore.getState();
    expect(before.status).toBe('connected');
    expect(before.profile).not.toBeNull();

    const trigger = await waitFor(() => result.getAllByLabelText('Disconnect')[0]);
    await fireEvent.press(trigger!);
    await fireEvent.press(await result.findByTestId('disconnect-confirm'));

    await waitFor(() => expect(useCredentialStore.getState().status).toBe('disconnected'));
    const after = useCredentialStore.getState();
    expect(after.profile).toBeNull();
    expect(after.epoch).toBeGreaterThan(before.epoch);
    // No whole-cache clear from Settings: the store removed only the account
    // query above, so the preserved public catalog is the proof.
    expect(clearSpy).not.toHaveBeenCalled();
    expect(client.getQueryData(['account', 'settings-probe'])).toBeUndefined();
    expect(client.getQueryData(['models', 'public', 'probe'])).toEqual({
      label: 'public catalog row',
    });
    // A connected account's hidden flag must not be inherited by the next one.
    expect(useAppVisibilityStore.getState().hidden).toBe(false);
    expect(routerMock.replace).toHaveBeenCalledWith('/connect');
    await waitFor(() => expect(result.queryByTestId('disconnect-confirm')).toBeNull());
    setQueryClient(null);
  });

  it('a successful Delete-all reconciles the store, resets preferences, and reports singular counts', async () => {
    mockedClearAllLocalData.mockResolvedValue({
      ok: true,
      keychainCleared: true,
      cacheCleared: true,
      storageKeysRemoved: ['or.credentialProfile.v1'],
      queriesDiscarded: 1,
      mutationsDiscarded: 1,
      queriesInCacheAtStart: 1,
      errors: [],
    });
    // Non-default preferences, so the reset assertions below can fail: a
    // wipe that left Dark / hidden applied in memory would keep sending a
    // visibility header and palette the user was told had been deleted.
    useAppVisibilityStore.setState({ hidden: true, hydrated: true });

    const result = await renderScreen(
      <>
        <SettingsScreen />
        <ThemeProbe />
      </>,
      { tier: 'regular' }
    );
    await fireEvent.press(result.getByText('Dark'));
    await waitFor(() =>
      expect(result.getByTestId('theme-preference-probe').props.children).toBe('dark')
    );
    const epochBefore = useCredentialStore.getState().epoch;

    const trigger = await waitFor(() => result.getByLabelText('Delete all local data'));
    await fireEvent.press(trigger);
    await fireEvent.press(await result.findByTestId('delete-confirm'));

    // The success-path reconciliation the partial-failure test cannot reach:
    // keychainCleared disconnects the store and bumps the credential epoch.
    await waitFor(() => expect(useCredentialStore.getState().status).toBe('disconnected'));
    const after = useCredentialStore.getState();
    expect(after.profile).toBeNull();
    expect(after.epoch).toBeGreaterThan(epochBefore);
    expect(useAppVisibilityStore.getState().hidden).toBe(false);
    await waitFor(() =>
      expect(result.getByTestId('theme-preference-probe').props.children).toBe('system')
    );

    await waitFor(() => expect(result.queryByTestId('delete-confirm')).toBeNull());
    // Singular/plural pin (the plural counts are pinned in the round-5 wipe
    // test below): 1 response / 1 change, not "1 responses".
    const note = result.getByText(
      /Deleted\. The key and 1 stored item removed\. 1 cached response cleared from memory\. 1 cached change discarded\./
    );
    expect(note).toBeTruthy();
    expect(result.getByText(/No account connected\./)).toBeTruthy();
    expect(mockedClearAllLocalData).toHaveBeenCalledTimes(1);
  });

  it('Delete-all still reconciles the store when ok is false but the keychain cleared', async () => {
    // The regression the settings.tsx comment describes: gating the store
    // update on the aggregate `ok` left Settings asserting a connected key
    // that had just been deleted. Reconciliation keys on keychainCleared.
    mockedClearAllLocalData.mockResolvedValue({
      ok: false,
      keychainCleared: true,
      cacheCleared: false,
      storageKeysRemoved: [],
      queriesDiscarded: 0,
      mutationsDiscarded: 0,
      queriesInCacheAtStart: 0,
      errors: ['Storage refused to clear.'],
    });
    useAppVisibilityStore.setState({ hidden: true, hydrated: true });

    const result = await renderScreen(
      <>
        <SettingsScreen />
        <ThemeProbe />
      </>,
      { tier: 'regular' }
    );
    await fireEvent.press(result.getByText('Dark'));
    await waitFor(() =>
      expect(result.getByTestId('theme-preference-probe').props.children).toBe('dark')
    );
    const epochBefore = useCredentialStore.getState().epoch;

    const trigger = await waitFor(() => result.getByLabelText('Delete all local data'));
    await fireEvent.press(trigger);
    await fireEvent.press(await result.findByTestId('delete-confirm'));

    await waitFor(() => expect(useCredentialStore.getState().status).toBe('disconnected'));
    const after = useCredentialStore.getState();
    expect(after.profile).toBeNull();
    expect(after.epoch).toBeGreaterThan(epochBefore);
    // Preference resets happen either way, failure included.
    expect(useAppVisibilityStore.getState().hidden).toBe(false);
    await waitFor(() =>
      expect(result.getByTestId('theme-preference-probe').props.children).toBe('system')
    );

    await waitFor(() => expect(result.queryByTestId('delete-confirm')).toBeNull());
    // Heading and each failure reason are separate lines now — the reason is
    // its own Text, not a suffix joined onto the heading.
    expect(
      result.getByText(
        /Could not delete everything\. The API key has been removed from this device and no account is connected\./
      )
    ).toBeTruthy();
    expect(result.getByText('Storage refused to clear.')).toBeTruthy();
  });
});

describe('the bulk refresh', () => {
  it('keeps its spinner through the invalidate phase, not only the verify', async () => {
    // `refresh()` sets its own busy flag for the whole verify-then-
    // invalidate sequence. Holding the invalidate call open on a gate
    // proves the spinner is that flag: bound only to the credential
    // store's verifying flag, it would idle through the invalidate phase
    // — the pull dismisses instantly, then the spinner pops back. (Which
    // queries that call actually refetches is pinned behaviourally by the
    // real-client tests below; this one only pins the busy span, so the
    // double may ignore the filters it receives.)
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

  it('spares the public catalog and key-info queries while refetching account data', async () => {
    // The predicate at settings.tsx (spare `isPublicQueryKey` results and
    // spare `['key', 'info']`) is the behaviour under test: counting
    // fetchers on a real client fail if either spare is dropped — e.g. a
    // revert to a hand-copied key list that silently stops matching.
    const { result, counts, restoreVerify } = await renderRefreshHarness({
      verifyImpl: jest.fn().mockResolvedValue('verified'),
    });
    try {
      await fireEvent.press(result.getByLabelText('Refresh account data'));
      await waitFor(() =>
        expect(
          result.getByText(
            /Credential re-verified and account data refreshed; public catalog kept\./
          )
        ).toBeTruthy()
      );
      expect(counts.account).toBe(2);
      expect(counts.public).toBe(1);
      expect(counts.keyInfo).toBe(1);
    } finally {
      restoreVerify();
    }
  });

  it('skips invalidation entirely when the probe fails, and reports the failure', async () => {
    const { result, counts, restoreVerify } = await renderRefreshHarness({
      verifyImpl: jest.fn().mockResolvedValue('failed'),
    });
    try {
      await act(async () => {
        useCredentialStore.setState({
          error: new ApiError({
            kind: 'unknown',
            message: 'The probe could not finish.',
            remedy: 'Pull to refresh and try again.',
            retryable: true,
          }),
        });
      });
      await fireEvent.press(result.getByLabelText('Refresh account data'));
      // The failure text renders twice — the identity card's inline error
      // and the refresh note take the same message — so assert presence,
      // and let the unchanged counts pin the skip.
      await waitFor(() =>
        expect(result.getAllByText('The probe could not finish.').length).toBeGreaterThanOrEqual(1)
      );
      expect(counts.account).toBe(1);
      expect(counts.public).toBe(1);
      expect(counts.keyInfo).toBe(1);
      expect(result.queryByText(/account data refreshed/)).toBeNull();
    } finally {
      restoreVerify();
    }
  });

  it('still refreshes account data when the probe was skipped, and says so', async () => {
    const { result, counts, restoreVerify } = await renderRefreshHarness({
      verifyImpl: jest.fn().mockResolvedValue('skipped'),
    });
    try {
      await fireEvent.press(result.getByLabelText('Refresh account data'));
      await waitFor(() =>
        expect(
          result.getByText(/Credential check was already in progress — account data refreshed\./)
        ).toBeTruthy()
      );
      expect(counts.account).toBe(2);
      expect(counts.public).toBe(1);
      expect(counts.keyInfo).toBe(1);
    } finally {
      restoreVerify();
    }
  });

  it('reports partial failure when a refetched account query errors', async () => {
    const { result, counts, restoreVerify } = await renderRefreshHarness({
      verifyImpl: jest.fn().mockResolvedValue('verified'),
      failAccountOnRefetch: true,
    });
    try {
      await fireEvent.press(result.getByLabelText('Refresh account data'));
      await waitFor(() =>
        expect(
          result.getByText(/Credential re-verified, but some data could not be refreshed\./)
        ).toBeTruthy()
      );
      expect(counts.account).toBe(2);
      expect(result.queryByText(/account data refreshed; public catalog kept/)).toBeNull();
    } finally {
      restoreVerify();
    }
  });

  it('reports nothing to refresh when the credential disconnects mid-refresh', async () => {
    const { result, restoreVerify } = await renderRefreshHarness({
      verifyImpl: jest.fn().mockImplementation(async () => {
        useCredentialStore.setState({ status: 'disconnected', profile: null });
        return 'verified';
      }),
    });
    try {
      await fireEvent.press(result.getByLabelText('Refresh account data'));
      await waitFor(() =>
        expect(
          result.getByText(/No account connected, so there is nothing to refresh\./)
        ).toBeTruthy()
      );
    } finally {
      restoreVerify();
    }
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

    // #17: the fallback is the shared Disclosure now (animated chevron, RTL
    // flip, expanded trait) rather than a hand-rolled row.
    const row = result.getByLabelText('Privacy & terms — shown in app');
    expect(row.props.accessibilityState).toMatchObject({ expanded: false });

    await fireEvent.press(result.getByText('Privacy & terms — shown in app'));

    expect(result.getByText('What this app stores')).toBeTruthy();
    // Heading navigation lands on the storage inventory, not past it.
    expect(result.getByText('What this app stores').props.accessibilityRole).toBe('header');
    expect(
      result.getByLabelText('Privacy & terms — shown in app').props.accessibilityState
    ).toMatchObject({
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
    expect(
      result.getByText(/reads only your own key usage|can also create, edit and delete API keys/)
    ).toBeTruthy();
    expect(result.getByText(/never writes to|reads only your own key usage/)).toBeTruthy();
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
      // #4: the placeholder mirrors the real first section's geometry,
      // header included; everything past ACCOUNT still must not render.
      expect(result.getByText('ACCOUNT')).toBeTruthy();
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
    expect(result.getByText('No account connected')).toBeTruthy();

    const connect = result.getByLabelText('Connect a key');
    await fireEvent.press(connect);
    expect(routerMock.push).toHaveBeenCalledWith('/connect');
  });
});

describe('a connected Management key', () => {
  it('has nothing to upgrade', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: 'management' });

    await waitFor(() => expect(result.getByText('Management')).toBeTruthy());
    expect(result.queryByLabelText('Add a Management key')).toBeNull();
  });
});

describe('round-5 settings fixes', () => {
  it('lists all four management capabilities in the capability card', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: 'management' });
    await waitFor(() => expect(result.getByText('BYOK provider credentials')).toBeTruthy());
    expect(result.getAllByText('Workspaces and budgets').length).toBeGreaterThan(0);
    expect(result.getAllByText('Organization members').length).toBeGreaterThan(0);
    expect(result.getAllByText('Guardrails').length).toBeGreaterThan(0);
  });

  it('names the missing management capabilities for a regular key', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
    await waitFor(() =>
      expect(
        result.getByText(
          /Not with this key: balance, activity, analytics, key management, BYOK credentials, workspaces, organization members, guardrails\./
        )
      ).toBeTruthy()
    );
  });

  it('stacks attribution labels above full-width mono values', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
    await waitFor(() => expect(result.getByText('Sent with API requests')).toBeTruthy());
    // #2 reconciliation: the caption now claims headers go on every client
    // API request incl. provider lists; only logo image loads send neither.
    // credential.test.ts pins probeKey sending the same headers.
    const caption = result.getByText(/Sent on every client API request/);
    expect(caption).toBeTruthy();
    expect(
      result.getByText(
        /provider lists and the connect check\. Logo image loads themselves send neither header/
      )
    ).toBeTruthy();
    for (const [header, value] of Object.entries(ATTRIBUTION_HEADERS)) {
      expect(result.getByText(header)).toBeTruthy();
      expect(result.getByText(value)).toBeTruthy();
      expect(result.getByLabelText(`${header}: ${value}`)).toBeTruthy();
    }
    expect(result.getByText('HTTP-Referer')).toBeTruthy();
    expect(result.getByText('https://openrouter.ai/settings/keys')).toBeTruthy();
    expect(result.getByText('X-OpenRouter-App-Visibility')).toBeTruthy();
  });

  it('gives every disclosure a contextual title', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
    await waitFor(() => expect(result.getByText('Why a Management key is powerful')).toBeTruthy());
    expect(result.getByText('When the visibility header applies')).toBeTruthy();
    expect(result.getByText('What OpenRouter keeps, in full')).toBeTruthy();
    expect(result.getByText('The full security picture')).toBeTruthy();
    expect(result.getByText('Why the key itself survives')).toBeTruthy();
    expect(result.queryByText('What delete-all cannot delete')).toBeNull();
    expect(result.getByText('Relationship with OpenRouter')).toBeTruthy();
  });

  it('announces the wipe result and names clipboard, catalog and logo caches', async () => {
    mockedClearAllLocalData.mockResolvedValue({
      ok: true,
      keychainCleared: true,
      cacheCleared: true,
      storageKeysRemoved: ['or.credentialProfile.v1'],
      queriesDiscarded: 2,
      mutationsDiscarded: 2,
      queriesInCacheAtStart: 2,
      errors: [],
    });
    const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
    const trigger = await waitFor(() => result.getByLabelText('Delete all local data'));
    await fireEvent.press(trigger);
    await fireEvent.press(await result.findByTestId('delete-confirm'));

    const note = await waitFor(() =>
      result.getByText(/Copies of the key this app registered were cleared/)
    );
    // No alert role (#4): the wipe handler's announce() is the single
    // spoken mechanism; a live-region role here would double-speak it.
    expect(note.props.accessibilityRole).not.toBe('alert');
    expect(note.props.children).toMatch(/The cached public catalog and cached logos were cleared/);
    expect(note.props.children).toMatch(/2 cached changes discarded/);
  });
});

describe('spillover: retained-profile errors, calm invalid state, visibility save failure', () => {
  const probeError = () =>
    new ApiError({
      kind: 'unknown',
      message: 'The probe could not finish.',
      remedy: 'Pull to refresh and try again.',
      retryable: true,
    });

  it('keeps the connected profile visible beside an inline error showing its remedy, retried only by Re-verify', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
    await waitFor(() => expect(result.getByText('sk-or-v1-test…test')).toBeTruthy());

    await act(async () => {
      useCredentialStore.setState({ error: probeError() });
    });

    // Non-replacing: the identity card survives, the error sits inside it with
    // its remedy — and deliberately no second retry control: the card's
    // Re-verify button below is the single busy/disabled retry.
    expect(result.getByText('sk-or-v1-test…test')).toBeTruthy();
    expect(result.getByText('The probe could not finish.')).toBeTruthy();
    expect(result.getByText(/Pull to refresh and try again/)).toBeTruthy();
    expect(result.queryByLabelText('Retry')).toBeNull();
    expect(result.getByLabelText('Re-verify key')).toBeTruthy();
  });

  it('renders the store error above the no-key state when disconnected', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: null });
    await waitFor(() => expect(result.getByText('No account connected')).toBeTruthy());

    await act(async () => {
      useCredentialStore.setState({ error: probeError() });
    });

    expect(result.getByText('The probe could not finish.')).toBeTruthy();
    expect(result.getByText(/Pull to refresh and try again/)).toBeTruthy();
    expect(result.getByText('No account connected')).toBeTruthy();
  });

  it('renders the invalid credential as the calm shared no-key state', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
    await waitFor(() => expect(result.getByText('Regular inference key')).toBeTruthy());

    await act(async () => {
      useCredentialStore.setState({ status: 'invalid', profile: null });
    });

    await waitFor(() => expect(result.getByText('That key was rejected')).toBeTruthy());
    expect(
      result.getByText(
        'OpenRouter did not accept the stored key. Connect a different key to continue.'
      )
    ).toBeTruthy();
    const connect = result.getByLabelText('Connect a key');
    await fireEvent.press(connect);
    expect(routerMock.push).toHaveBeenCalledWith('/connect');
  });

  it('surfaces a failed visibility save instead of leaving the toggle silently unpersisted', async () => {
    useAppVisibilityStore.setState({ hidden: true, hydrated: true, saveFailed: true });
    const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });

    await waitFor(() =>
      expect(
        result.getByText('Could not save this choice; it may revert next launch.')
      ).toBeTruthy()
    );
    await act(async () => {
      useAppVisibilityStore.setState({ saveFailed: false });
    });
  });

  it.each([
    {
      tier: 'management' as const,
      present:
        /Cached responses in memory, including your balance.*BYOK credential list, guardrails and their assignments, workspace budgets, generation records and any stored prompts\/completions from generations you looked up, the organization member list \(other people's email addresses\)/s,
      absent: null,
    },
    {
      tier: 'regular' as const,
      present:
        /Every cached response in memory for this key: its usage and limits, any generation record you looked up by id, and any stored prompt\/completion content from those lookups\./,
      absent: /the organization member list \(other people's email addresses\)/,
    },
    {
      tier: null,
      present: /Any cached responses in memory for the stored key\./,
      absent: /the organization member list \(other people's email addresses\)/,
    },
  ])('branches the delete-all memory bullet on tier ($tier)', async ({ tier, present, absent }) => {
    const result = await renderScreen(<SettingsScreen />, { tier });
    const trigger = await waitFor(() => result.getByLabelText('Delete all local data'));
    await fireEvent.press(trigger);
    await result.findByTestId('delete-confirm');
    // The inventory is behind the "This removes" disclosure (#0): both
    // actions stay above the fold on a 360dp phone.
    await fireEvent.press(result.getByLabelText('This removes'));

    expect(result.getByText(present)).toBeTruthy();
    // Both tier branches name the clipboard/catalog/visibility removals —
    // qualified to copies this app registered (#8b), with the elsewhere
    // copy called out; the web-only comparator sentence is appended on
    // ephemeral storage only.
    expect(
      result.getByText(
        /Copies of the key this app registered on the clipboard; catalog and logo caches/
      )
    ).toBeTruthy();
    expect(
      result.getByText(/A copy still on your clipboard from elsewhere may remain/)
    ).toBeTruthy();
    if (absent) expect(result.queryByText(absent)).toBeNull();
    // A regular/no-key profile never held the Management-only enumeration.
    if (tier !== 'management') {
      expect(result.queryByText(/your balance, the 30-day activity rollup/)).toBeNull();
    }
  });
});

describe('pull-to-refresh wiring and Organization rows (#10)', () => {
  it('wires no RefreshControl when disconnected or invalid with no profile', async () => {
    const disconnected = await renderScreen(<SettingsScreen />, { tier: null });
    await waitFor(() => expect(disconnected.getByText('No account connected')).toBeTruthy());
    expect(refreshControlOf(disconnected)).toBeUndefined();

    const invalid = await renderScreen(<SettingsScreen />, { tier: null });
    await act(async () => {
      useCredentialStore.setState({ status: 'invalid', profile: null, error: null });
    });
    await waitFor(() => expect(invalid.getByText('That key was rejected')).toBeTruthy());
    expect(refreshControlOf(invalid)).toBeUndefined();
  });

  it('wires a RefreshControl when connected and while checking with no profile', async () => {
    const connected = await renderScreen(<SettingsScreen />, { tier: 'regular' });
    await waitFor(() => expect(connected.getByText('sk-or-v1-test…test')).toBeTruthy());
    expect(refreshControlOf(connected)?.props.onRefresh).toEqual(expect.any(Function));

    const checking = await renderScreen(<SettingsScreen />, { tier: null });
    await act(async () => {
      useCredentialStore.setState({ status: 'checking', profile: null, error: null });
    });
    await waitFor(() => expect(checking.getByLabelText('Loading account')).toBeTruthy());
    expect(refreshControlOf(checking)?.props.onRefresh).toEqual(expect.any(Function));
  });

  it('navigates from each Organization row under a Management key and disables them under a regular key', async () => {
    const rows = [
      ['Workspaces and budgets, Scopes and spending budgets', '/workspaces'],
      ['Bring-your-own-key, Upstream provider credentials', '/byok'],
      ['Organization members, Who can access the account', '/members'],
      ['Guardrails, Limits on models, providers, regions', '/guardrails'],
    ] as const;

    // Fresh mount per row: the single-entry latch (#5r7) allows one push per
    // focus, and the router mock never blurs/refocuses — pressing all four
    // rows on one mount would (correctly) latch after the first.
    for (const [label, route] of rows) {
      const managed = await renderScreen(<SettingsScreen />, { tier: 'management' });
      await waitFor(() => expect(managed.getByText('ORGANIZATION')).toBeTruthy());
      (routerMock.push as jest.Mock).mockClear();
      const row = managed.getByLabelText(label);
      expect(row.props.accessibilityState).toMatchObject({ disabled: false });
      await fireEvent.press(row);
      expect(routerMock.push).toHaveBeenCalledWith(route);
    }

    const regular = await renderScreen(<SettingsScreen />, { tier: 'regular' });
    await waitFor(() => expect(regular.getByText('All four need a Management key.')).toBeTruthy());
    (routerMock.push as jest.Mock).mockClear();
    for (const [label, route] of rows) {
      const row = regular.getByLabelText(label);
      expect(row.props.accessibilityState).toMatchObject({ disabled: true });
      await fireEvent.press(row);
      expect(routerMock.push).not.toHaveBeenCalledWith(route);
    }
    expect(routerMock.push).not.toHaveBeenCalled();
  });
});

describe('ephemeral-storage (web) wording', () => {
  // `isEphemeralStorage()` is a module-level Platform fact in the vault
  // (web has no SecureStore backend), so flipping `Platform.OS` after
  // import cannot reach the branch — spy on the vault export the screen
  // reads at render time instead, and restore it in `finally` (the
  // connect.test.tsx ephemeral block, mirrored here for Settings).
  it('discloses memory-only storage in the facts, legal summary, security picture and wipe sheet', async () => {
    const spy = jest.spyOn(vault, 'isEphemeralStorage').mockReturnValue(true);
    try {
      const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
      expect(
        result.getByText(
          'Memory only, for this browsing session — the web build has no secure store.'
        )
      ).toBeTruthy();
      expect(result.queryByText(/on this device only, and nowhere else/)).toBeNull();

      await fireEvent.press(
        await waitFor(() => result.getByLabelText('Privacy & terms — shown in app'))
      );
      expect(result.getByText(/held in memory for this browsing session only/)).toBeTruthy();
      expect(result.queryByText(/secure keystore \(iOS Keychain/)).toBeNull();

      await fireEvent.press(result.getByLabelText('The full security picture'));
      expect(result.getByText(/web build has no secure store to raise that bar/)).toBeTruthy();
      expect(result.queryByText(/malware or a jailbreak/)).toBeNull();
      // (UNINSTALL_NOTE_SHORT is a module-level const frozen at import on
      // the host platform, so the ephemeral branch cannot be spied into
      // existence here the way the render-time reads below can.)

      await fireEvent.press(result.getByLabelText('Delete all local data'));
      // The inventory is behind the "This removes" disclosure so the
      // Cancel/Delete actions stay above the fold on a 360dp phone.
      await fireEvent.press(await result.findByLabelText('This removes'));
      expect(
        await result.findByText(/one-way SHA-256 comparator held in sessionStorage/)
      ).toBeTruthy();
      // First FactList is ephemeral-gated too: session memory, not device storage.
      expect(
        result.getByText(
          'The API key held in memory for this browsing session — the only copy this app holds.'
        )
      ).toBeTruthy();
      expect(
        result.queryByText('The API key stored on this device — the only copy this app holds.')
      ).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });
});

describe('final-round settings fixes', () => {
  const probeError = () =>
    new ApiError({
      kind: 'unknown',
      message: 'The probe could not finish.',
      remedy: 'Pull to refresh and try again.',
      retryable: true,
    });

  /** First ancestor (inclusive) carrying `key: value` in its flattened style. */
  function ancestorHasStyleValue(node: unknown, key: string, value: unknown): boolean {
    let current: unknown = node;
    while (current && typeof current === 'object' && 'props' in current) {
      const style = (current as { props?: { style?: unknown } }).props?.style;
      if (style && flattenStyle(style)[key] === value) return true;
      current = (current as { parent?: unknown }).parent;
    }
    return false;
  }

  function ancestorHasRole(node: unknown, role: string): boolean {
    let current: unknown = node;
    while (current && typeof current === 'object' && 'props' in current) {
      if (
        (current as { props?: { accessibilityRole?: unknown } }).props?.accessibilityRole === role
      )
        return true;
      current = (current as { parent?: unknown }).parent;
    }
    return false;
  }

  it('#0/#2 keeps Cancel/Delete above the fold: the wipe inventory is behind a disclosure', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
    await fireEvent.press(await waitFor(() => result.getByLabelText('Delete all local data')));
    // Both actions are present immediately, with the inventory collapsed:
    // on a 360x640 phone the stacked bullets used to push both below the
    // visible body, leaving only the header X as an exit.
    await waitFor(() => expect(result.getByTestId('delete-confirm')).toBeTruthy());
    expect(result.getByLabelText('Cancel')).toBeTruthy();
    expect(result.queryByLabelText(/Available: The API key stored on this device/)).toBeNull();

    await fireEvent.press(result.getByLabelText('This removes'));
    const first = await waitFor(() =>
      result.getByLabelText(/Available: The API key stored on this device/)
    );
    expect(first).toBeTruthy();
    // #2: the first bullet carries no extra top margin (the old heading +
    // sheet-gap + bullet-margin composition floated it 28dp below its
    // heading); later bullets keep the uniform 12dp rhythm.
    expect(flattenStyle(first.props.style).marginTop).toBeUndefined();
    const second = result.getByLabelText(/Available: Copies of the key this app registered/);
    expect(flattenStyle(second.props.style).marginTop).toBe(Spacing.md);
  });

  it('#3 fires the destructive warning haptic once per opener press (the primitive owns it)', async () => {
    const warningSpy = jest.spyOn(haptics, 'warning').mockResolvedValue(undefined);
    try {
      const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
      await fireEvent.press(await waitFor(() => result.getAllByLabelText('Disconnect')[0]!));
      await waitFor(() => expect(result.getByTestId('disconnect-confirm')).toBeTruthy());
      expect(warningSpy).toHaveBeenCalledTimes(1);
      await fireEvent.press(result.getByLabelText('Cancel'));
      await waitFor(() => expect(result.queryByTestId('disconnect-confirm')).toBeNull());
      await fireEvent.press(result.getByLabelText('Delete all local data'));
      await waitFor(() => expect(result.getByTestId('delete-confirm')).toBeTruthy());
      expect(warningSpy).toHaveBeenCalledTimes(2);
    } finally {
      warningSpy.mockRestore();
    }
  });

  it('#4 cards the disconnected clipboard-error state like every sibling account state', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: null });
    await waitFor(() => expect(result.getByText('No account connected')).toBeTruthy());
    await act(async () => {
      useCredentialStore.setState({
        error: new ApiError({
          kind: 'unknown',
          message: CLIPBOARD_CLEAR_ERROR_MESSAGE,
          remedy: 'Copy something else to replace the stored key on the clipboard.',
          retryable: true,
        }),
      });
    });
    const headline = await waitFor(() => result.getByText(CLIPBOARD_CLEAR_ERROR_MESSAGE));
    expect(ancestorHasStyleValue(headline, 'padding', Spacing.lg)).toBe(true);
  });

  it('#4/#14 cards the checking+error state and speaks its first mount', async () => {
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      const result = await renderScreen(<SettingsScreen />, { tier: null });
      await act(async () => {
        useCredentialStore.setState({
          status: 'checking',
          profile: null,
          isRevalidating: false,
          error: probeError(),
        });
      });
      const headline = await waitFor(() => result.getByText('The probe could not finish.'));
      expect(ancestorHasStyleValue(headline, 'padding', Spacing.lg)).toBe(true);
      await waitFor(() => expect(announceSpy).toHaveBeenCalledWith('The probe could not finish.'));
    } finally {
      announceSpy.mockRestore();
      useCredentialStore.setState({ error: null, status: 'disconnected' });
    }
  });

  it('#17 masks a restored raw-hash profile label at the display boundary', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
    await waitFor(() => expect(result.getByText('sk-or-v1-test…test')).toBeTruthy());
    const hashLabel = '0123456789abcdef'.repeat(4);
    await act(async () => {
      const s = useCredentialStore.getState();
      if (s.profile) useCredentialStore.setState({ profile: { ...s.profile, label: hashLabel } });
    });
    await waitFor(() => expect(result.getByText('Key ••••cdef')).toBeTruthy());
    expect(result.queryByText(hashLabel)).toBeNull();
    expect(result.getByLabelText(/Key label Key ••••cdef/)).toBeTruthy();
  });

  it('#14 announces a successful Re-verify', async () => {
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    const originalVerify = useCredentialStore.getState().verify;
    try {
      const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
      useCredentialStore.setState({ verify: jest.fn().mockResolvedValue('verified') });
      await fireEvent.press(await waitFor(() => result.getByLabelText('Re-verify key')));
      await waitFor(() => expect(announceSpy).toHaveBeenCalledWith('Key re-verified.'));
    } finally {
      announceSpy.mockRestore();
      useCredentialStore.setState({ verify: originalVerify, error: null });
    }
  });

  it('#14 announces a retained-profile Re-verify failure exactly once', async () => {
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    const originalVerify = useCredentialStore.getState().verify;
    const verifyMock = jest.fn(async (): Promise<'verified' | 'failed' | 'skipped'> => {
      useCredentialStore.setState({ error: probeError() });
      return 'failed';
    });
    try {
      const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
      useCredentialStore.setState({ verify: verifyMock });
      await fireEvent.press(await waitFor(() => result.getByLabelText('Re-verify key')));
      await waitFor(() =>
        expect(
          announceSpy.mock.calls.filter(([msg]) => msg === 'The probe could not finish.')
        ).toHaveLength(1)
      );
    } finally {
      announceSpy.mockRestore();
      useCredentialStore.setState({ verify: originalVerify, error: null });
    }
  });

  it('#14 keeps a rejected-key Re-verify silent (the root announcer owns invalid)', async () => {
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    const originalVerify = useCredentialStore.getState().verify;
    const verifyMock = jest.fn(async (): Promise<'verified' | 'failed' | 'skipped'> => {
      useCredentialStore.setState({ status: 'invalid', profile: null, error: probeError() });
      return 'failed';
    });
    try {
      const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
      useCredentialStore.setState({ verify: verifyMock });
      await fireEvent.press(await waitFor(() => result.getByLabelText('Re-verify key')));
      await waitFor(() => expect(result.queryByLabelText('Re-verify key')).toBeNull());
      await act(async () => {});
      expect(
        announceSpy.mock.calls.filter(([msg]) => msg === 'The probe could not finish.')
      ).toHaveLength(0);
    } finally {
      announceSpy.mockRestore();
      useCredentialStore.setState({ verify: originalVerify, error: null, status: 'connected' });
    }
  });

  it('#15 names the Retry-After wait in the Re-verify and Refresh hints', async () => {
    try {
      const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
      await waitFor(() => expect(result.getByText('sk-or-v1-test…test')).toBeTruthy());
      await act(async () => {
        useCredentialStore.setState({
          error: new ApiError({
            kind: 'unknown',
            message: 'The probe could not finish.',
            remedy: 'Pull to refresh and try again.',
            retryable: true,
            retryAfterUntil: Date.now() + 120_000,
          }),
        });
      });
      await waitFor(() =>
        expect(result.getByLabelText('Re-verify key').props.accessibilityHint).toMatch(
          /^Try again in /
        )
      );
      expect(result.getByLabelText('Refresh account data').props.accessibilityHint).toMatch(
        /^Try again in /
      );
    } finally {
      useCredentialStore.setState({ error: null });
    }
  });

  it('#1 gives the nested regular-tier warning its tone border (alert Notice)', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
    const title = await waitFor(() =>
      result.getByText('Account-wide analytics and key management')
    );
    expect(ancestorHasRole(title, 'alert')).toBe(true);
  });

  it('#6 branches the uninstall sentence by platform in the Management disclosure', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
    await fireEvent.press(
      await waitFor(() => result.getByLabelText('Why a Management key is powerful'))
    );
    expect(result.queryByText(/uninstalling does not remove it on iOS/)).toBeNull();
    expect(
      result.getAllByText(
        /reliably remove the key|removes the on-device key|Closing this tab forgets/
      ).length
    ).toBeGreaterThan(0);
  });

  it('#7 does not invalidate when a skipped probe was superseded by claim, epoch unmoved', async () => {
    // Two claims land during the probe (verify's own + a disconnect/wipe
    // claim) while the store epoch never moves — the epoch guard alone
    // used to invalidate account queries mid-wipe here.
    const { result, counts, restoreVerify } = await renderRefreshHarness({
      verifyImpl: async () => {
        claimCredentialSupersession();
        claimCredentialSupersession();
        return 'skipped';
      },
    });
    try {
      await fireEvent.press(await waitFor(() => result.getByLabelText('Refresh account data')));
      await waitFor(() =>
        expect(
          result.getByLabelText('Refresh account data').props.accessibilityState
        ).toMatchObject({ busy: false })
      );
      expect(counts.account).toBe(1);
      expect(result.queryByText(/already in progress/)).toBeNull();
    } finally {
      restoreVerify();
    }
  });

  it('#7 runs the partial scan for a skipped probe instead of claiming unqualified success', async () => {
    const { result, counts, restoreVerify } = await renderRefreshHarness({
      verifyImpl: async () => 'skipped',
      failAccountOnRefetch: true,
    });
    try {
      await fireEvent.press(await waitFor(() => result.getByLabelText('Refresh account data')));
      await waitFor(() =>
        expect(
          result.getByText(
            /Credential check was already in progress, but some account data could not be refreshed\./
          )
        ).toBeTruthy()
      );
      expect(counts.account).toBe(2);
      expect(result.queryByText(/already in progress — account data refreshed/)).toBeNull();
    } finally {
      restoreVerify();
    }
  });

  it('#7 disables the Disconnect/Delete-all openers while a bulk refresh is in flight', async () => {
    let resolveVerify: (value: 'verified') => void = () => undefined;
    const { result, restoreVerify } = await renderRefreshHarness({
      verifyImpl: () =>
        new Promise<'verified'>((resolve) => {
          resolveVerify = resolve;
        }),
    });
    try {
      await fireEvent.press(await waitFor(() => result.getByLabelText('Refresh account data')));
      await waitFor(() =>
        expect(result.getAllByLabelText('Disconnect')[0]!.props.accessibilityState).toMatchObject({
          disabled: true,
        })
      );
      expect(result.getByLabelText('Delete all local data').props.accessibilityState).toMatchObject(
        { disabled: true }
      );
      await act(async () => {
        resolveVerify('verified');
      });
      await waitFor(() => expect(result.getByText(/account data refreshed/)).toBeTruthy());
      expect(result.getAllByLabelText('Disconnect')[0]!.props.accessibilityState).toMatchObject({
        disabled: false,
      });
    } finally {
      restoreVerify();
    }
  });

  it('#11 single-flights Disconnect: a second confirm press before settle is dropped', async () => {
    const original = useCredentialStore.getState().disconnect;
    let resolveDisconnect: (value: boolean) => void = () => undefined;
    const disconnectMock = jest.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveDisconnect = resolve;
        })
    );
    try {
      const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
      useCredentialStore.setState({ disconnect: disconnectMock, error: null });
      await fireEvent.press(await waitFor(() => result.getAllByLabelText('Disconnect')[0]!));
      const confirm = await result.findByTestId('disconnect-confirm');
      await fireEvent.press(confirm);
      await fireEvent.press(confirm);
      expect(disconnectMock).toHaveBeenCalledTimes(1);
      await act(async () => {
        resolveDisconnect(true);
      });
      await waitFor(() => expect(routerMock.replace).toHaveBeenCalledWith('/connect'));
    } finally {
      useCredentialStore.setState({ disconnect: original, error: null });
    }
  });

  it('#11 single-flights Delete-all: a second confirm press before settle is dropped', async () => {
    let resolveWipe: (value: unknown) => void = () => undefined;
    mockedClearAllLocalData.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveWipe = resolve;
        })
    );
    try {
      const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
      await fireEvent.press(await waitFor(() => result.getByLabelText('Delete all local data')));
      const confirm = await result.findByTestId('delete-confirm');
      await fireEvent.press(confirm);
      await fireEvent.press(confirm);
      expect(mockedClearAllLocalData).toHaveBeenCalledTimes(1);
      await act(async () => {
        resolveWipe({
          ok: true,
          keychainCleared: true,
          cacheCleared: true,
          storageKeysRemoved: ['or.credentialProfile.v1'],
          queriesDiscarded: 0,
          mutationsDiscarded: 0,
          queriesInCacheAtStart: 0,
          errors: [],
        });
      });
      await waitFor(() => expect(result.queryByTestId('delete-confirm')).toBeNull());
    } finally {
      mockedClearAllLocalData.mockReset();
    }
  });

  it('#13 speaks a failed clipboard retry exactly once (ErrorState owns it)', async () => {
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    const original = useCredentialStore.getState().retryClipboardClear;
    const retryMock = jest.fn(async () => {
      useCredentialStore.setState({
        error: new ApiError({
          kind: 'unknown',
          message: CLIPBOARD_CLEAR_ERROR_MESSAGE,
          remedy: 'Copy something else to replace the stored key on the clipboard.',
          retryable: true,
        }),
      });
      return false;
    });
    try {
      const result = await renderScreen(<SettingsScreen />, { tier: null });
      await waitFor(() => expect(result.getByText('No account connected')).toBeTruthy());
      await act(async () => {
        useCredentialStore.setState({
          retryClipboardClear: retryMock,
          error: new ApiError({
            kind: 'unknown',
            message: CLIPBOARD_CLEAR_ERROR_MESSAGE,
            remedy: 'Copy something else to replace the stored key on the clipboard.',
            retryable: true,
          }),
        });
      });
      await fireEvent.press(await waitFor(() => result.getByLabelText('Try again')));
      await waitFor(() => expect(retryMock).toHaveBeenCalledTimes(1));
      await act(async () => {});
      await waitFor(() =>
        expect(
          announceSpy.mock.calls.filter(([msg]) => msg === CLIPBOARD_CLEAR_ERROR_MESSAGE)
        ).toHaveLength(1)
      );
    } finally {
      announceSpy.mockRestore();
      useCredentialStore.setState({ retryClipboardClear: original, error: null });
    }
  });

  it('#18 never speaks or notes a superseded external-open failure', async () => {
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    let resolveFirst: (value: boolean) => void = () => undefined;
    const openURL = jest
      .spyOn(Linking, 'openURL')
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            resolveFirst = resolve;
          })
      )
      .mockResolvedValue(true);
    try {
      const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
      await fireEvent.press(
        await waitFor(() => result.getByLabelText(/Prompt logging and privacy/))
      );
      await fireEvent.press(result.getByText('Notifications'));
      await act(async () => {
        resolveFirst(false);
      });
      await act(async () => {});
      expect(
        announceSpy.mock.calls.filter(([msg]) =>
          String(msg).includes('openrouter.ai/settings/privacy')
        )
      ).toHaveLength(0);
      expect(
        result.queryByText(/Couldn't open that page — go to openrouter\.ai\/settings\/privacy/)
      ).toBeNull();
    } finally {
      openURL.mockRestore();
      announceSpy.mockRestore();
    }
  });

  it('#19 re-arms the push-once latch after blur→refocus', async () => {
    (routerMock.push as jest.Mock).mockClear();
    const result = await renderScreen(<SettingsScreen />, { tier: 'management' });
    const row = () =>
      waitFor(() => result.getByLabelText('Workspaces and budgets, Scopes and spending budgets'));
    // The focus stub has no subscription (src/testing/routerFocus), so each
    // flip is paired with a root re-render via a fresh profile object.
    const bumpProfile = async () => {
      await act(async () => {
        const s = useCredentialStore.getState();
        if (s.profile) useCredentialStore.setState({ profile: { ...s.profile } });
      });
    };
    try {
      await fireEvent.press(await row());
      await fireEvent.press(await row());
      expect(routerMock.push).toHaveBeenCalledTimes(1);

      setIsFocused(false);
      await bumpProfile();
      await fireEvent.press(await row());
      expect(routerMock.push).toHaveBeenCalledTimes(1);

      setIsFocused(true);
      await bumpProfile();
      await fireEvent.press(await row());
      expect(routerMock.push).toHaveBeenCalledTimes(2);
      expect(routerMock.push).toHaveBeenLastCalledWith('/workspaces');
    } finally {
      setIsFocused(true);
    }
  });

  it('#21 announces a successful visibility re-read (the retry slot unmounts)', async () => {
    useAppVisibilityStore.setState({
      hidden: false,
      hydrated: false,
      readFailed: true,
      saveFailed: false,
      saveFailedOrigin: null,
    });
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
      await waitFor(() =>
        expect(
          result.getByLabelText(/Could not read your saved choice — tap Try again to retry\./)
        ).toBeTruthy()
      );
      await fireEvent.press(result.getByLabelText('Try again: read your saved visibility choice'));
      await waitFor(() =>
        expect(announceSpy).toHaveBeenCalledWith('Your saved visibility choice was read.')
      );
    } finally {
      announceSpy.mockRestore();
      useAppVisibilityStore.setState({
        hidden: false,
        hydrated: true,
        readFailed: false,
        saveFailed: false,
        saveFailedOrigin: null,
      });
    }
  });
});

describe('round-6 settings fixes', () => {
  const probeError = () =>
    new ApiError({
      kind: 'unknown',
      message: 'The probe could not finish.',
      remedy: 'Pull to refresh and try again.',
      retryable: true,
    });

  it('#1 gates disconnect on the boolean: ok:true with a clipboard error still navigates and resets', async () => {
    const original = useCredentialStore.getState().disconnect;
    useAppVisibilityStore.setState({ hidden: true, hydrated: true, saveFailed: false });
    try {
      const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
      // Stubbed after the render: the harness seed restores the pristine
      // credential actions (and clears `error`), wiping a pre-render swap.
      await act(async () => {
        useCredentialStore.setState({
          disconnect: jest.fn().mockResolvedValue(true),
          error: probeError(),
        });
      });
      const trigger = await waitFor(() => result.getAllByLabelText('Disconnect')[0]);
      await fireEvent.press(trigger!);
      await fireEvent.press(await result.findByTestId('disconnect-confirm'));
      await waitFor(() => expect(routerMock.replace).toHaveBeenCalledWith('/connect'));
      expect(useAppVisibilityStore.getState().hidden).toBe(false);
      await waitFor(() => expect(result.queryByTestId('disconnect-confirm')).toBeNull());
    } finally {
      useCredentialStore.setState({ disconnect: original, error: null });
    }
  });

  it('#1 superseded disconnect (false, no error) stays in the sheet and does not reset or navigate', async () => {
    const original = useCredentialStore.getState().disconnect;
    useAppVisibilityStore.setState({ hidden: true, hydrated: true, saveFailed: false });
    try {
      const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
      // Stubbed after the render, as in the test above: the harness seed
      // restores pristine credential actions over a pre-render swap.
      await act(async () => {
        useCredentialStore.setState({
          disconnect: jest.fn().mockResolvedValue(false),
          error: null,
        });
      });
      const trigger = await waitFor(() => result.getAllByLabelText('Disconnect')[0]);
      await fireEvent.press(trigger!);
      await fireEvent.press(await result.findByTestId('disconnect-confirm'));
      await waitFor(() =>
        expect(
          result.getByText('The stored key could not be removed from this device.')
        ).toBeTruthy()
      );
      // No alert role (#4): the handler's announce() already spoke it.
      expect(
        result.getByText('The stored key could not be removed from this device.').props
          .accessibilityRole
      ).not.toBe('alert');
      expect(result.getByTestId('disconnect-confirm')).toBeTruthy();
      expect(routerMock.replace).not.toHaveBeenCalled();
      expect(useAppVisibilityStore.getState().hidden).toBe(true);
    } finally {
      useCredentialStore.setState({ disconnect: original, error: null });
    }
  });

  it('#9 omits the dead retry in the disconnected error state', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: null });
    await waitFor(() => expect(result.getByText('No account connected')).toBeTruthy());
    await act(async () => {
      useCredentialStore.setState({ error: probeError() });
    });
    expect(result.getByText('The probe could not finish.')).toBeTruthy();
    expect(result.queryByLabelText('Try again')).toBeNull();
  });

  it('wires the clipboard retry in the disconnected error state to retryClipboardClear', async () => {
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    const original = useCredentialStore.getState().retryClipboardClear;
    const retryMock = jest.fn().mockResolvedValue(true);
    try {
      const result = await renderScreen(<SettingsScreen />, { tier: null });
      await waitFor(() => expect(result.getByText('No account connected')).toBeTruthy());
      // Stubbed after the render, as in the tests above: the harness seed
      // restores pristine credential actions over a pre-render swap.
      await act(async () => {
        useCredentialStore.setState({
          retryClipboardClear: retryMock,
          error: new ApiError({
            kind: 'unknown',
            message: CLIPBOARD_CLEAR_ERROR_MESSAGE,
            remedy: 'Copy something else to replace the stored key on the clipboard.',
            retryable: true,
          }),
        });
      });
      const retry = await waitFor(() => result.getByLabelText('Try again'));
      await fireEvent.press(retry);
      await waitFor(() => expect(retryMock).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(announceSpy).toHaveBeenCalledWith(CLIPBOARD_CLEARED_MESSAGE));
    } finally {
      announceSpy.mockRestore();
      useCredentialStore.setState({ retryClipboardClear: original, error: null });
    }
  });

  it('#18 reports no stored items removed for a no-key wipe', async () => {
    mockedClearAllLocalData.mockResolvedValue({
      ok: true,
      keychainCleared: true,
      cacheCleared: true,
      storageKeysRemoved: [],
      queriesDiscarded: 0,
      mutationsDiscarded: 0,
      queriesInCacheAtStart: 0,
      errors: [],
    });
    const result = await renderScreen(<SettingsScreen />, { tier: null });
    await fireEvent.press(await waitFor(() => result.getByLabelText('Delete all local data')));
    await fireEvent.press(await result.findByTestId('delete-confirm'));
    const note = await waitFor(() =>
      result.getByText(/No stored key or app data was present to remove/)
    );
    expect(note).toBeTruthy();
    expect(result.queryByText(/0 stored/)).toBeNull();
  });

  it('#22 clears a stale refresh note when the credential epoch changes under a retained profile', async () => {
    // The harness vault holds no secret, so the real verify() would report
    // "disconnected"; mock the probe outcome to reach the verdict code.
    const originalVerify = useCredentialStore.getState().verify;
    try {
      const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
      // Stubbed after the render: the harness seed restores pristine
      // credential actions, wiping a pre-render verify swap.
      useCredentialStore.setState({ verify: jest.fn().mockResolvedValue('verified') });
      const button = await waitFor(() => result.getByLabelText('Refresh account data'));
      await fireEvent.press(button);
      await waitFor(() => expect(result.getByText(/account data refreshed/)).toBeTruthy());
      // No alert role (#4): refresh() announces the note itself, once.
      expect(result.getByText(/account data refreshed/).props.accessibilityRole).not.toBe('alert');
      const before = useCredentialStore.getState();
      await act(async () => {
        useCredentialStore.setState({
          epoch: before.epoch + 1,
          profile: before.profile ? { ...before.profile, label: 'sk-or-v1-other…other' } : null,
        });
      });
      await waitFor(() => expect(result.queryByText(/account data refreshed/)).toBeNull());
    } finally {
      useCredentialStore.setState({ verify: originalVerify });
    }
  });

  it('#8 does not report partial failure for a stale inactive errored query', async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 0 } },
    });
    registerHarnessQueryClient(client);
    client.setQueryData(['account', 'inactive-stale'], { stale: true });
    const originalVerify = useCredentialStore.getState().verify;
    const seeded = client
      .getQueryCache()
      .find({ queryKey: ['account', 'inactive-stale'], exact: true });
    seeded?.setState({ status: 'error', error: new Error('stale failure') } as never);
    const result = await renderScreen(
      <QueryClientProvider client={client}>
        <SettingsScreen />
      </QueryClientProvider>,
      { tier: 'regular' }
    );
    // Stubbed after the render, as in #22 above.
    useCredentialStore.setState({ verify: jest.fn().mockResolvedValue('verified') });
    await fireEvent.press(await waitFor(() => result.getByLabelText('Refresh account data')));
    await waitFor(() =>
      expect(result.getByText(/Credential re-verified and account data refreshed/)).toBeTruthy()
    );
    expect(result.queryByText(/some data could not be refreshed/)).toBeNull();
    useCredentialStore.setState({ verify: originalVerify });
  });

  it('#20 branches the History hint by tier for a regular key', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
    await waitFor(() => expect(result.getByText('Look up a request')).toBeTruthy());
    const row = result.getByLabelText(/Look up a request/);
    expect(row.props.accessibilityHint).toBe(
      'Opens request lookup. The 30-day rollup needs a Management key'
    );
  });

  it('#25 gives the checking skeletons one distinguished loading stop', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: null });
    await act(async () => {
      useCredentialStore.setState({ status: 'checking', profile: null, error: null });
    });
    await waitFor(() => expect(result.getByLabelText('Loading account')).toBeTruthy());
    expect(result.queryByLabelText('Loading')).toBeNull();
  });

  it('#0 omits the Management-key caption when all four organization rows are enabled', async () => {
    const managed = await renderScreen(<SettingsScreen />, { tier: 'management' });
    await waitFor(() => expect(managed.getByText('ORGANIZATION')).toBeTruthy());
    expect(managed.queryByText('All four need a Management key.')).toBeNull();
    const regular = await renderScreen(<SettingsScreen />, { tier: 'regular' });
    await waitFor(() => expect(regular.getByText('All four need a Management key.')).toBeTruthy());
  });

  it('#4 opens the Management Keys page for a Management key revoke', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    try {
      const result = await renderScreen(<SettingsScreen />, { tier: 'management' });
      await fireEvent.press(
        await waitFor(() => result.getByLabelText(/Revoke the key at openrouter\.ai/))
      );
      expect(openURL).toHaveBeenCalledWith('https://openrouter.ai/settings/management-keys');
    } finally {
      openURL.mockRestore();
    }
  });

  it('#6 drops the compromised-backup vector the key storage already closes', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
    await fireEvent.press(await waitFor(() => result.getByLabelText('The full security picture')));
    expect(result.queryByText(/compromised backup/)).toBeNull();
    expect(result.getByText(/malware or a jailbreak/)).toBeTruthy();
  });

  it('#3+#11 renders the legal summary as plain paragraphs with a complete regular-reads clause', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
    await fireEvent.press(
      await waitFor(() => result.getByLabelText('Privacy & terms — shown in app'))
    );
    expect(result.getByText(/governed by OpenRouter/)).toBeTruthy();
    expect(
      result.getByText(
        /reads only your own key usage and limits, the public catalog and model endpoints, public provider listings for logos/
      )
    ).toBeTruthy();
  });

  it('#9 does not invalidate or announce a refresh superseded by an epoch change', async () => {
    const { result, restoreVerify } = await renderRefreshHarness({
      verifyImpl: async () => {
        const current = useCredentialStore.getState();
        useCredentialStore.setState({ epoch: current.epoch + 1 });
        return 'verified';
      },
    });
    try {
      await fireEvent.press(await waitFor(() => result.getByLabelText('Refresh account data')));
      await waitFor(() =>
        expect(
          result.getByLabelText('Refresh account data').props.accessibilityState
        ).toMatchObject({
          busy: false,
        })
      );
      expect(result.queryByText(/Credential re-verified/)).toBeNull();
      expect(result.queryByText(/account data refreshed/)).toBeNull();
    } finally {
      restoreVerify();
    }
  });

  it('#10 the settled checking+error Try again is enabled and calls verify once', async () => {
    const originalVerify = useCredentialStore.getState().verify;
    const verifyMock = jest.fn().mockResolvedValue('verified');
    try {
      const result = await renderScreen(<SettingsScreen />, { tier: null });
      await act(async () => {
        useCredentialStore.setState({
          verify: verifyMock,
          status: 'checking',
          profile: null,
          isRevalidating: false,
          error: probeError(),
        });
      });
      const retry = await waitFor(() => result.getByLabelText('Try again'));
      expect(retry.props.accessibilityState).toMatchObject({ busy: false, disabled: false });
      await fireEvent.press(retry);
      expect(verifyMock).toHaveBeenCalledTimes(1);
    } finally {
      useCredentialStore.setState({ verify: originalVerify, error: null, status: 'disconnected' });
    }
  });

  it('#1 indents delete-result error lines to the text column', async () => {
    mockedClearAllLocalData.mockResolvedValue({
      ok: false,
      keychainCleared: false,
      cacheCleared: false,
      storageKeysRemoved: [],
      queriesDiscarded: 0,
      mutationsDiscarded: 0,
      queriesInCacheAtStart: 0,
      errors: ['first wipe error', 'second wipe error'],
    });
    const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
    await fireEvent.press(await waitFor(() => result.getByLabelText('Delete all local data')));
    await fireEvent.press(await result.findByTestId('delete-confirm'));
    const first = await waitFor(() => result.getByText('first wipe error'));
    const second = result.getByText('second wipe error');
    expect(flattenStyle(first.props.style).marginStart).toBe(Spacing.lg + Spacing.sm);
    expect(flattenStyle(first.props.style).marginTop).toBe(Spacing.xs);
    expect(flattenStyle(second.props.style).marginStart).toBe(Spacing.lg + Spacing.sm);
    expect(flattenStyle(second.props.style).marginTop).toBe(Spacing.md);
  });

  it('#13 allows the History subtitle three lines', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
    const subtitle = await waitFor(() =>
      result.getByText('Lookup by generation id; rollup needs a Management key')
    );
    expect(subtitle.props.numberOfLines).toBe(3);
  });

  it('#7 renders repeated capability glyphs as static SVG, not SymbolView', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: 'management' });
    await waitFor(() => expect(result.getByText('Your key usage and limits')).toBeTruthy());
    let svgCount = 0;
    const walk = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      const current = node as { type?: unknown; children?: unknown[] };
      if (typeof current.type === 'string' && current.type.includes('Svg')) svgCount += 1;
      (current.children ?? []).forEach(walk);
    };
    walk(result.toJSON());
    expect(svgCount).toBeGreaterThan(0);
  });

  it('#4 states membership as read-only in the Management tier summary', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: 'management' });
    await waitFor(() =>
      expect(result.getByText(/reads the organization member list/)).toBeTruthy()
    );
    expect(result.queryByText(/organization members and guardrails/)).toBeNull();
  });

  it('#0 describes the previous-24-hours window honestly: totals include the current hour', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
    await fireEvent.press(await waitFor(() => result.getByLabelText('What your key can do')));
    // The headline total is the rolling window ending now (Usage/Overview say
    // "incl. current hour"); only the chart bars exclude the partial hour.
    // The previous copy claimed the opposite for the totals.
    expect(
      result.getByText(
        /Totals for the previous 24 hours include the current hour to date — the chart shows completed hours only/
      )
    ).toBeTruthy();
    expect(result.getByText(/the 90-day window is a rolling window ending now/)).toBeTruthy();
    expect(
      result.queryByText(
        /ends at the top of the current hour, so the in-progress hour is not included/
      )
    ).toBeNull();
  });

  it('#5 disarms Re-verify and the data refresh while the store error carries a Retry-After wait', async () => {
    const originalVerify = useCredentialStore.getState().verify;
    const verifyMock = jest.fn().mockResolvedValue('verified');
    try {
      const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
      await waitFor(() => expect(result.getByText('sk-or-v1-test…test')).toBeTruthy());
      await act(async () => {
        useCredentialStore.setState({
          verify: verifyMock,
          error: new ApiError({
            kind: 'unknown',
            message: 'The probe could not finish.',
            remedy: 'Pull to refresh and try again.',
            retryable: true,
            retryAfterUntil: Date.now() + 120_000,
          }),
        });
      });
      // The account card's ErrorState countdown is not bypassable from
      // this same screen: both other retries disarm while it runs.
      await waitFor(() =>
        expect(result.getByLabelText('Re-verify key').props.accessibilityState).toMatchObject({
          disabled: true,
        })
      );
      expect(result.getByLabelText('Refresh account data').props.accessibilityState).toMatchObject({
        disabled: true,
      });
      await fireEvent.press(result.getByLabelText('Refresh account data'));
      await fireEvent.press(result.getByLabelText('Re-verify key'));
      expect(verifyMock).not.toHaveBeenCalled();
    } finally {
      useCredentialStore.setState({ verify: originalVerify, error: null });
    }
  });

  it('#6 announces a successful disconnect', async () => {
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    const original = useCredentialStore.getState().disconnect;
    try {
      const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
      await act(async () => {
        useCredentialStore.setState({
          disconnect: jest.fn().mockResolvedValue(true),
          error: null,
        });
      });
      const trigger = await waitFor(() => result.getAllByLabelText('Disconnect')[0]);
      await fireEvent.press(trigger!);
      // Disconnect copy is qualified to registered clipboard copies (#8b).
      expect(
        result.getByText(/a copy still on your clipboard from elsewhere may remain/)
      ).toBeTruthy();
      await fireEvent.press(await result.findByTestId('disconnect-confirm'));
      await waitFor(() =>
        expect(announceSpy).toHaveBeenCalledWith(
          'Disconnected. The key was removed from this device.'
        )
      );
      expect(routerMock.replace).toHaveBeenCalledWith('/connect');
    } finally {
      announceSpy.mockRestore();
      useCredentialStore.setState({ disconnect: original, error: null });
    }
  });

  it('#6 combines a clipboard-clear store error into the one disconnect announcement', async () => {
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    const original = useCredentialStore.getState().disconnect;
    try {
      const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
      await act(async () => {
        useCredentialStore.setState({
          disconnect: jest.fn(async () => {
            useCredentialStore.setState({ error: probeError() });
            return true;
          }),
          error: null,
        });
      });
      const trigger = await waitFor(() => result.getAllByLabelText('Disconnect')[0]);
      await fireEvent.press(trigger!);
      await fireEvent.press(await result.findByTestId('disconnect-confirm'));
      await waitFor(() =>
        expect(announceSpy).toHaveBeenCalledWith(
          'Disconnected. The key was removed from this device. The probe could not finish.'
        )
      );
      expect(routerMock.replace).toHaveBeenCalledWith('/connect');
    } finally {
      announceSpy.mockRestore();
      useCredentialStore.setState({ disconnect: original, error: null });
    }
  });

  it('#8b shows the failed-read detail on first paint with an in-place retry that re-reads', async () => {
    useAppVisibilityStore.setState({
      hidden: false,
      hydrated: false,
      readFailed: true,
      saveFailed: false,
    });
    try {
      const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
      // The detail text itself is accessibility-hidden inside ToggleRow
      // (the switch label carries it), so query the switch by its label.
      await waitFor(() =>
        expect(
          result.getByLabelText(/Could not read your saved choice — tap Try again to retry\./)
        ).toBeTruthy()
      );
      await fireEvent.press(result.getByLabelText('Try again: read your saved visibility choice'));
      // The storage mock holds no value, so the re-read lands hydrated on
      // the fail-safe default and the failed-read detail retires.
      await waitFor(() =>
        expect(result.getByLabelText(/Read only when a new app is created\./)).toBeTruthy()
      );
      expect(useAppVisibilityStore.getState().hydrated).toBe(true);
    } finally {
      useAppVisibilityStore.setState({
        hidden: false,
        hydrated: true,
        readFailed: false,
        saveFailed: false,
      });
    }
  });

  it('#8b qualifies the wipe logo clause on web', async () => {
    mockedClearAllLocalData.mockResolvedValue({
      ok: true,
      keychainCleared: true,
      cacheCleared: true,
      storageKeysRemoved: ['or.credentialProfile.v1'],
      queriesDiscarded: 0,
      mutationsDiscarded: 0,
      queriesInCacheAtStart: 0,
      errors: [],
    });
    const originalOS = Platform.OS;
    try {
      const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
      // describeWipe reads the platform at wipe time; flip before the press.
      (Platform as { OS: string }).OS = 'web';
      await fireEvent.press(await waitFor(() => result.getByLabelText('Delete all local data')));
      await fireEvent.press(await result.findByTestId('delete-confirm'));
      const note = await waitFor(() =>
        result.getByText(/your browser may keep copies until they expire/)
      );
      expect(note.props.children).toMatch(/Copies of the key this app registered were cleared/);
      expect(note.props.children).toMatch(
        /cached logos were cleared from the app \(your browser may keep copies until they expire\)/
      );
    } finally {
      (Platform as { OS: string }).OS = originalOS;
    }
  });

  it('#5r7 double-tapping Connect pushes /connect once (single-entry latch)', async () => {
    (routerMock.push as jest.Mock).mockClear();
    const result = await renderScreen(<SettingsScreen />, { tier: null });
    const connect = await waitFor(() => result.getByLabelText('Connect a key'));
    await fireEvent.press(connect);
    await fireEvent.press(connect);
    expect(routerMock.push).toHaveBeenCalledTimes(1);
    expect(routerMock.push).toHaveBeenCalledWith('/connect');
  });

  it('#5r7 double-tapping an Organization row pushes its route once', async () => {
    (routerMock.push as jest.Mock).mockClear();
    const result = await renderScreen(<SettingsScreen />, { tier: 'management' });
    const row = await waitFor(() =>
      result.getByLabelText('Workspaces and budgets, Scopes and spending budgets')
    );
    await fireEvent.press(row);
    await fireEvent.press(row);
    expect(routerMock.push).toHaveBeenCalledTimes(1);
    expect(routerMock.push).toHaveBeenCalledWith('/workspaces');
  });

  it('#6r7 drives a real offline pause: the refresh invalidation pauses an enabled probe and reports partial', async () => {
    // The production shape the injected test below cannot pin: an ENABLED,
    // observed account query whose refetch is paused by the network layer
    // (`onlineManager` offline) when Refresh invalidates it. If the refresh
    // predicate stopped refetching account queries entirely, or
    // `settleOrPaused` regressed and hung on the never-settling paused
    // promise, this test fails — the hand-injected `fetchStatus: 'paused'`
    // version passes either way because it writes the very state it asserts.
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 0 } },
    });
    registerHarnessQueryClient(client);
    let fetchCount = 0;
    function LivePausedProbe() {
      useQuery({
        queryKey: ['account', 'live-paused-probe'],
        queryFn: async () => {
          fetchCount += 1;
          return { probe: true };
        },
      });
      return null;
    }
    const originalVerify = useCredentialStore.getState().verify;
    try {
      onlineManager.setOnline(true);
      const result = await renderScreen(
        <QueryClientProvider client={client}>
          <>
            <SettingsScreen />
            <LivePausedProbe />
          </>
        </QueryClientProvider>,
        { tier: 'regular' }
      );
      // Online first: the enabled probe fetches once and settles idle, so
      // any later `paused` is a transition the refresh caused.
      await waitFor(() => expect(fetchCount).toBe(1));
      await waitFor(() =>
        expect(client.getQueryState(['account', 'live-paused-probe'])?.fetchStatus).toBe('idle')
      );
      const settledDataUpdatedAt = client.getQueryState([
        'account',
        'live-paused-probe',
      ])?.dataUpdatedAt;
      expect(client.getQueryState(['account', 'live-paused-probe'])?.status).toBe('success');
      // Stubbed after the render, as in #22 above.
      useCredentialStore.setState({ verify: jest.fn().mockResolvedValue('verified') });

      onlineManager.setOnline(false);
      try {
        await fireEvent.press(await waitFor(() => result.getByLabelText('Refresh account data')));
        await waitFor(() =>
          expect(result.getByText(/some data could not be refreshed/)).toBeTruthy()
        );
        const pausedState = client.getQueryState(['account', 'live-paused-probe']);
        // `settleOrPaused` resolved via its paused race (the press above
        // completed instead of hanging on the paused refetch promise) and
        // the verdict read the real transition: idle -> paused, still
        // observed, data timestamp untouched.
        expect(pausedState?.fetchStatus).toBe('paused');
        expect(
          client
            .getQueryCache()
            .find({ queryKey: ['account', 'live-paused-probe'], exact: true })
            ?.getObserversCount()
        ).toBeGreaterThan(0);
        expect(pausedState?.dataUpdatedAt).toBe(settledDataUpdatedAt);
        // Paused by the network layer, not failed: the refetch attempt
        // never reached `queryFn`.
        expect(fetchCount).toBe(1);
      } finally {
        onlineManager.setOnline(true);
      }
      // Reconnect resumes the genuinely paused refetch — TanStack's own
      // pause, not hand-written state, is the only thing that resumes like
      // this.
      await waitFor(() => expect(fetchCount).toBeGreaterThanOrEqual(2));
      expect(result.queryByText(/Credential re-verified and account data refreshed/)).toBeNull();
    } finally {
      onlineManager.setOnline(true);
      useCredentialStore.setState({ verify: originalVerify });
    }
  });

  it('#6r7 (predicate unit, supplementary) reads a hand-injected paused fetchStatus as not refreshed', async () => {
    // Supplementary ONLY: this seeds `enabled: false` and writes
    // `fetchStatus: 'paused'` by hand, so it proves just the verdict
    // predicate's reading of that field. The production pause (enabled
    // probe paused offline by `onlineManager`) is pinned by the real-drive
    // test directly above; do not treat this test as covering it.
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 0 } },
    });
    registerHarnessQueryClient(client);
    client.setQueryData(['account', 'paused-probe'], { probe: true });
    const originalVerify = useCredentialStore.getState().verify;
    function PausedProbe() {
      useQuery({
        queryKey: ['account', 'paused-probe'],
        queryFn: async () => ({ probe: true }),
        enabled: false,
      });
      return null;
    }
    const result = await renderScreen(
      <QueryClientProvider client={client}>
        <SettingsScreen />
        <PausedProbe />
      </QueryClientProvider>,
      { tier: 'regular' }
    );
    const seeded = client
      .getQueryCache()
      .find({ queryKey: ['account', 'paused-probe'], exact: true });
    seeded?.setState({ status: 'success', fetchStatus: 'paused' } as never);
    // Stubbed after the render, as in #22 above.
    useCredentialStore.setState({ verify: jest.fn().mockResolvedValue('verified') });
    await fireEvent.press(await waitFor(() => result.getByLabelText('Refresh account data')));
    await waitFor(() => expect(result.getByText(/some data could not be refreshed/)).toBeTruthy());
    expect(result.queryByText(/Credential re-verified and account data refreshed/)).toBeNull();
    useCredentialStore.setState({ verify: originalVerify });
  });

  it('#7r7 clears a stale refresh success note when verify rejects the key (invalid episode)', async () => {
    const originalVerify = useCredentialStore.getState().verify;
    try {
      const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
      useCredentialStore.setState({ verify: jest.fn().mockResolvedValue('verified') });
      await fireEvent.press(await waitFor(() => result.getByLabelText('Refresh account data')));
      await waitFor(() => expect(result.getByText(/account data refreshed/)).toBeTruthy());
      const before = useCredentialStore.getState();
      await act(async () => {
        useCredentialStore.setState({
          epoch: before.epoch + 1,
          profile: null,
          status: 'invalid',
        });
      });
      await waitFor(() => expect(result.queryByText(/account data refreshed/)).toBeNull());
    } finally {
      useCredentialStore.setState({ verify: originalVerify });
    }
  });

  it('#8r7 shows a visible failure line when an external link cannot open', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(false as never);
    try {
      const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
      await fireEvent.press(
        await waitFor(() => result.getByLabelText(/Prompt logging and privacy/))
      );
      await waitFor(() =>
        expect(
          result.getByText(
            /Couldn't open that page — go to openrouter\.ai\/settings\/privacy yourself/
          )
        ).toBeTruthy()
      );
    } finally {
      openURL.mockRestore();
    }
  });

  it('#9r7+#10r7 FactList rows carry Available/Not available labels; static rows are one stop', async () => {
    const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
    await fireEvent.press(await waitFor(() => result.getByLabelText('What your key can do')));
    expect(result.getByLabelText(/Not available: There is no endpoint/)).toBeTruthy();
    expect(result.getByLabelText(/Available: With a Management key/)).toBeTruthy();
    expect(result.getByLabelText(/^Version /)).toBeTruthy();
    expect(result.getByLabelText(/^Last verified, /)).toBeTruthy();
  });

  it('regular tier copy puts the member list under cannot-read; BYOK hint lists enable/disable', async () => {
    const regular = await renderScreen(<SettingsScreen />, { tier: 'regular' });
    expect(
      regular.getByText(
        'Cannot read balance, the 30-day activity rollup, analytics, the list of keys, or the organization member list, and cannot manage BYOK provider credentials, workspace budgets or guardrails.'
      )
    ).toBeTruthy();
    const management = await renderScreen(<SettingsScreen />, { tier: 'management' });
    const byokRow = management.getByLabelText(/Bring-your-own-key/);
    expect(byokRow.props.accessibilityHint).toBe(
      'Opens the bring-your-own-key screen, where you can add, enable, disable and remove provider credentials'
    );
  });

  it('disconnect resets visibility (reset origin)', async () => {
    const original = useCredentialStore.getState().disconnect;
    useAppVisibilityStore.setState({
      hidden: true,
      hydrated: true,
      saveFailed: false,
    });
    try {
      const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
      await act(async () => {
        useCredentialStore.setState({
          disconnect: jest.fn().mockResolvedValue(true),
          error: null,
        });
      });
      const trigger = await waitFor(() => result.getAllByLabelText('Disconnect')[0]);
      await fireEvent.press(trigger!);
      await fireEvent.press(await result.findByTestId('disconnect-confirm'));
      await waitFor(() => expect(routerMock.replace).toHaveBeenCalledWith('/connect'));
      expect(useAppVisibilityStore.getState().hidden).toBe(false);
    } finally {
      useCredentialStore.setState({ disconnect: original, error: null });
    }
  });

  it('reserves the attribution caption slot from first paint, before any toggle or save failure', async () => {
    useAppVisibilityStore.setState({
      hidden: true,
      hydrated: true,
      saveFailed: false,
      saveFailedOrigin: null,
      readFailed: false,
    });
    try {
      const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
      await waitFor(() => expect(result.getByText('sk-or-v1-test…test')).toBeTruthy());
      expect(
        result.queryByText('Could not save this choice; it may revert next launch.')
      ).toBeNull();
      // The reserved slot (2 caption lines floor / 36dp button floor) is
      // already rendered, so the late saveFailed flip fills it in place.
      const hostViews: { props: Record<string, unknown> }[] = [];
      const walk = (node: unknown): void => {
        if (!node || typeof node !== 'object') return;
        const current = node as {
          type?: unknown;
          props?: Record<string, unknown>;
          children?: unknown[];
        };
        if (current.type === 'View' || current.type === View)
          hostViews.push(current as { props: Record<string, unknown> });
        (Array.isArray(current.children) ? current.children : []).forEach(walk);
      };
      walk(result.root);
      const slot = hostViews.some(
        (node) => (flattenStyle(node.props.style).minHeight as number) >= 36
      );
      expect(slot).toBe(true);
      await act(async () => {
        useAppVisibilityStore.setState({ saveFailed: true, saveFailedOrigin: 'user' });
      });
      await waitFor(() =>
        expect(
          result.getByText('Could not save this choice; it may revert next launch.')
        ).toBeTruthy()
      );
    } finally {
      useAppVisibilityStore.setState({
        hidden: false,
        hydrated: true,
        saveFailed: false,
        saveFailedOrigin: null,
        readFailed: false,
      });
    }
  });

  // Keep last in this file: suppression is process-lifetime and irreversible,
  // so it must not leak into the tests above (#5 caption hedge).
  it('#12/#20 states flush-on-lift for the suppressed theme choice, and never speaks it as a device failure', async () => {
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      const result = await renderScreen(<SettingsScreen />, { tier: 'regular' });
      await waitFor(() =>
        expect(
          result.getByText(/Applies immediately and is remembered on this device/)
        ).toBeTruthy()
      );
      // Flip suppression after mount (the caption reads it non-reactively,
      // so pair the flip with a root re-render via a fresh profile object).
      suppressAppStorageWrites();
      await act(async () => {
        const s = useCredentialStore.getState();
        if (s.profile) useCredentialStore.setState({ profile: { ...s.profile } });
      });
      // Flush-on-lift replayed on reconnect — the choice is saved again
      // then, not reset (the old caption claimed the opposite of the code).
      await waitFor(() =>
        expect(result.getByText(/it is saved again when you reconnect/)).toBeTruthy()
      );
      expect(result.getByText(/if you close the app first, it resets to System/)).toBeTruthy();
      expect(result.queryByText(/resets to System when you reconnect/)).toBeNull();
      expect(result.queryByText(/is remembered on this device/)).toBeNull();
      // #20: wipe-caused suppression is not a device write failure and must
      // never be spoken as one ('Theme choice could not be saved…').
      const themeFailureSpeeches = announceSpy.mock.calls.filter(([msg]) =>
        String(msg).includes('Theme choice could not be saved')
      );
      expect(themeFailureSpeeches).toHaveLength(0);
    } finally {
      announceSpy.mockRestore();
    }
  });
});
