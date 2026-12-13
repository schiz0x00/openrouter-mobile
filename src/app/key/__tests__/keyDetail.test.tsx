/**
 * Key detail screen — the one link off the app that has to name a single key,
 * plus the Wave-2 behaviour pins:
 *
 *   - form-first hierarchy: Edit precedes the facts, the facts no longer
 *     duplicate the editable Name/Status (keys-models#4);
 *   - at most ONE status notice — connected > uncapped > disabled, the rest
 *     chip-only;
 *   - expiry is a read-only fact with a warning tone when past/soon, and BYOK
 *     windows appear only for a key that spends through BYOK (keys-models#14);
 *   - pull-to-refresh refetches BOTH the list and the per-hash detail
 *     (keys-models#7);
 *   - the delete sheet cannot be dismissed while the DELETE is in flight, its
 *     actions stack Keep-over-filled-Danger, and the connected-key
 *     acknowledgement gates Delete (keys-models#5/#6);
 *   - leaving while dirty presents a discard confirmation instead of silently
 *     dropping cap edits (keys-models#15).
 *
 * The deep-link tests from the original suite are preserved verbatim at the
 * bottom.
 *
 * Navigation is mocked locally (not the shared setup stub) because this screen
 * now reads two hooks the shared stub does not provide: `useNavigation` (the
 * beforeRemove dirty guard — SDK 57 does not export `usePreventRemove` from
 * the expo-router top level) and a controllable `useIsFocused` (the
 * post-delete pop guard). Everything else mirrors the shared stub.
 */

import { act, fireEvent } from '@testing-library/react-native';
import { onlineManager } from '@tanstack/react-query';
import React from 'react';
import { AccessibilityInfo, Linking, StyleSheet } from 'react-native';

const mockUseIsFocused = jest.fn(() => true);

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
  dispatch: jest.fn(),
};

jest.mock('expo-router', () => {
  const React = require('react');
  const { getSearchParams } = require('../../../testing/routerParams');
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
    useIsFocused: () => mockUseIsFocused(),
    useNavigation: () => mockNavigation,
    Link: ({ children }: { children: unknown }) =>
      React.createElement(React.Fragment, null, children),
    Stack: { Screen: () => null },
  };
});

/* eslint-disable import/first -- the mock above must register first */
import KeyDetailScreen from '../[hash]';
import {
  givenApi,
  givenApiFailure,
  givenCredential,
  mockedOpenrouter,
  renderScreen,
  routerMock,
  setSearchParams,
  waitFor,
} from '../../../testing/screen';
import { ApiError } from '../../../lib/api/errors';
import { useCredentialStore } from '../../../state/credential';
import { formatTimestamp } from '../../../lib/format/dates';
import { themes } from '../../../theme/tokens';
/* eslint-enable import/first */

const HASH = 'a'.repeat(64);

/** A capped key. The fields both the list row and the deep link read. */
const KEY = {
  hash: HASH,
  name: 'CI runner',
  label: 'sk-or-v1-0e6…1c96',
  limit: 20,
  limit_remaining: 12.5,
  limit_reset: 'monthly' as const,
  usage: 7.5,
  usage_daily: 0.4,
  usage_weekly: 2.1,
  usage_monthly: 7.5,
  byok_usage: 0,
  byok_usage_daily: 0,
  byok_usage_weekly: 0,
  byok_usage_monthly: 0,
  is_free_tier: false,
  is_provisioning_key: false,
  is_management_key: false,
  disabled: false,
  include_byok_in_limit: true,
  external_user: null,
  creator_user_id: 'user_1',
  workspace_id: null,
  expires_at: null,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-02-01T00:00:00.000Z',
};

/** The harness profile label (`givenCredential`), i.e. the connected key. */
const CONNECTED_LABEL = 'sk-or-v1-test…test';

const LINK_ROW = 'Open this key on openrouter.ai';

beforeEach(() => {
  mockUseIsFocused.mockReturnValue(true);
  mockNavigation.addListener.mockClear();
  mockNavigation.dispatch.mockClear();
  mockBeforeRemoveHandler = null;
});

/**
 * Index of an exact rendered text token in render order, for order pins.
 * Walks `children` only: the JSON tree's props carry circular references
 * (context providers), so stringifying the whole tree throws.
 */
function textIndex(result: Awaited<ReturnType<typeof renderScreen>>, token: string): number {
  const texts: string[] = [];
  const collect = (node: unknown): void => {
    if (typeof node === 'string') {
      texts.push(node);
      return;
    }
    if (Array.isArray(node)) {
      node.forEach(collect);
      return;
    }
    if (node && typeof node === 'object') {
      collect((node as { children?: unknown }).children);
    }
  };
  collect(result.toJSON());
  return texts.indexOf(token);
}

/** Index of an accessibility label in render order (loading buttons swap
 * their text for a spinner, so label order is the stable pin). */
function a11yLabelIndex(result: Awaited<ReturnType<typeof renderScreen>>, label: string): number {
  const labels: string[] = [];
  const collect = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(collect);
      return;
    }
    if (node && typeof node === 'object') {
      const record = node as { props?: { accessibilityLabel?: unknown }; children?: unknown };
      if (typeof record.props?.accessibilityLabel === 'string') {
        labels.push(record.props.accessibilityLabel);
      }
      collect(record.children);
    }
  };
  collect(result.toJSON());
  return labels.indexOf(label);
}

type KeyOverrides = {
  [K in keyof typeof KEY]?: (typeof KEY)[K] | string | number | boolean | null;
};

async function renderKey(overrides: KeyOverrides = {}) {
  const key = { ...KEY, ...overrides };
  givenCredential('management');
  givenApi({ fetchApiKeys: [key], fetchApiKey: key });
  setSearchParams({ hash: HASH });
  const result = await renderScreen(<KeyDetailScreen />);
  await waitFor(() => expect(result.getByText('Edit')).toBeTruthy());
  return result;
}

describe('key detail hierarchy', () => {
  it('puts Edit above the facts and stops duplicating Name/Status in the facts card', async () => {
    const result = await renderKey();

    // Edit (the job) precedes the Key facts card (below the fold).
    expect(textIndex(result, 'Edit')).toBeGreaterThanOrEqual(0);
    expect(textIndex(result, 'Edit')).toBeLessThan(textIndex(result, 'Key'));

    // Status is carried by the chip alone now — the facts card's restating
    // Status row is gone, as is the read-only Name row (the editable Name
    // field carries the value; 'CI runner' as body text appears nowhere).
    expect(result.getAllByText('Active')).toHaveLength(1);
    expect(result.queryByText('CI runner')).toBeNull();

    // No BYOK spend on this fixture, so no BYOK rows.
    expect(result.queryByText('BYOK total')).toBeNull();

    // Expiry is always stated: 'No expiry' when the API reports none.
    expect(result.getByText('Expiry')).toBeTruthy();
    expect(result.getByText('No expiry')).toBeTruthy();
  });

  it('shows at most one status notice — connected wins, the rest are chip-only', async () => {
    const result = await renderKey({
      label: CONNECTED_LABEL,
      is_management_key: true,
      disabled: true,
      limit: null,
      limit_remaining: null,
    });

    expect(result.getByText('This is the key this app is connected with')).toBeTruthy();
    expect(result.queryByText('This key has no spend cap')).toBeNull();
    expect(result.queryByText('This key is disabled')).toBeNull();
    // …but both losing states still read as chips in the strip.
    expect(result.getByText('Disabled')).toBeTruthy();
    expect(result.getAllByText('No spend cap').length).toBeGreaterThan(0);
  });

  it('renders BYOK window rows only for windows with BYOK spend', async () => {
    const result = await renderKey({
      byok_usage: 2,
      byok_usage_daily: 0.5,
      byok_usage_weekly: 0,
      byok_usage_monthly: 2,
    });

    expect(result.getByText('BYOK total')).toBeTruthy();
    expect(result.getByText('BYOK today')).toBeTruthy();
    expect(result.getByText('BYOK this month')).toBeTruthy();
    expect(result.queryByText('BYOK this week')).toBeNull();
  });

  it('states Expired / Expiring soon in words, not colour alone', async () => {
    const expiredResult = await renderKey({ expires_at: '2020-01-01T00:00:00.000Z' });
    expect(expiredResult.getAllByText('Expired').length).toBeGreaterThan(0);
    const soon = new Date(Date.now() + 7 * 86_400_000).toISOString();
    const soonResult = await renderKey({ expires_at: soon });
    expect(soonResult.getAllByText('Expiring soon').length).toBeGreaterThan(0);
    const far = new Date(Date.now() + 90 * 86_400_000).toISOString();
    const farResult = await renderKey({ expires_at: far });
    expect(farResult.queryByText('Expired')).toBeNull();
    expect(farResult.queryByText('Expiring soon')).toBeNull();
  });

  it('tones an expired key’s Expiry value as a warning', async () => {
    const expired = '2020-01-01T00:00:00.000Z';
    const result = await renderKey({ expires_at: expired });

    // The Created row formats to the same string, so among the matches the
    // Expiry one is the warning-toned value.
    const matches = result.getAllByText(formatTimestamp(expired));
    const warningColors = [themes.light.colors.warning, themes.dark.colors.warning];
    const hasWarningTone = matches.some((value) => {
      const flat = StyleSheet.flatten(value.props.style as never) as { color?: string };
      return flat.color !== undefined && warningColors.includes(flat.color);
    });
    expect(hasWarningTone).toBe(true);
  });

  it('announces cap mode as a selected radio state, not colour alone', async () => {
    const result = await renderKey();

    const capped = result.getByLabelText('Cap it');
    expect(capped.props.accessibilityState.selected).toBe(true);
    expect(result.getByLabelText('No limit').props.accessibilityState.selected).toBe(false);

    await fireEvent.press(result.getByLabelText('No limit'));
    expect(result.getByLabelText('No limit').props.accessibilityState.selected).toBe(true);
  });
});

describe('key detail name validation', () => {
  it('shows no name error on mount for an unnamed key, then validates after an edit', async () => {
    const result = await renderKey({ name: null });

    // A label-only key is the common case: the field opens empty and must
    // not greet the reader with a red (and screen-reader-announced) error
    // for a field they have not touched.
    expect(result.queryByText('A key needs a name.')).toBeNull();
    // …while Save stays gated by the internal validation + dirty state.
    expect(result.getByLabelText('Save changes').props.accessibilityState.disabled).toBe(true);
  });

  it('shows the name error after clearing a named key', async () => {
    const result = await renderKey();

    // Clearing the name is an edit away from the server value: the error
    // appears now, and only now.
    await fireEvent.changeText(result.getByLabelText('Name'), '');
    await waitFor(() => expect(result.getByText('A key needs a name.')).toBeTruthy());
    expect(result.getByLabelText('Save changes').props.accessibilityState.disabled).toBe(true);
  });
});

describe('key detail refresh', () => {
  it('refetches both the list and the per-hash detail', async () => {
    // The key is beyond the held list page, so the record on screen came from
    // useApiKey — the query a list-only refresh used to skip (keys-models#7).
    givenCredential('management');
    givenApi({ fetchApiKeys: [], fetchApiKey: KEY });
    setSearchParams({ hash: HASH });
    const result = await renderScreen(<KeyDetailScreen />);
    await waitFor(() => expect(result.getByText('Edit')).toBeTruthy());

    (mockedOpenrouter.fetchApiKeys as jest.Mock).mockClear();
    (mockedOpenrouter.fetchApiKey as jest.Mock).mockClear();

    const scroller = result.getByTestId('key-detail-screen');
    const refreshControl = scroller.props.refreshControl as React.ReactElement<{
      onRefresh: () => void;
    }>;
    // Direct invocation, deliberately NOT wrapped in act(): calling RNTL's
    // act() around a bare handler here corrupts the act environment for every
    // later render in this file (queries stop firing). The refetch itself is
    // asserted via waitFor below, which wraps the updates properly.
    refreshControl.props.onRefresh();

    await waitFor(() => {
      expect(mockedOpenrouter.fetchApiKeys).toHaveBeenCalled();
      expect(mockedOpenrouter.fetchApiKey).toHaveBeenCalled();
    });
  });
});

describe('key detail delete flow', () => {
  it('cannot be dismissed while the DELETE is in flight, and stacks Keep over Delete', async () => {
    // A DELETE that stays in flight until the assertions are done — then
    // resolved, because a never-settling mutation keeps Jest's event loop
    // alive via its gc timer long after the test ends.
    let resolveDelete: (value: unknown) => void = () => {};
    (mockedOpenrouter.deleteApiKey as jest.Mock).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDelete = resolve;
        })
    );
    const result = await renderKey();

    await fireEvent.press(result.getByText('Delete CI runner'));
    await waitFor(() => expect(result.getByText('Delete permanently')).toBeTruthy());

    await fireEvent.press(result.getByText('Delete permanently'));

    // Keep is disabled while pending… (waitFor: the mutation's pending state
    // lands on React Query's macrotask notify, after the press returns).
    await waitFor(() =>
      expect(result.getByLabelText('Keep the key').props.accessibilityState.disabled).toBe(true)
    );

    // …the scrim cannot dismiss either (its handler is unset while pending)…
    await fireEvent.press(
      result.getByTestId('delete-key-sheet-scrim', { includeHiddenElements: true })
    );
    // Still open: the Delete button is in its loading (spinner) state, so it
    // answers to its accessibility label rather than visible text.
    expect(result.getByLabelText('Delete permanently')).toBeTruthy();
    expect(result.getByLabelText('Delete permanently').props.accessibilityState.busy).toBe(true);

    // …and the way out stacks above the destructive confirm.
    expect(a11yLabelIndex(result, 'Keep the key')).toBeLessThan(
      a11yLabelIndex(result, 'Delete permanently')
    );

    // Let the DELETE land: the sheet closes and, still focused, we pop back.
    resolveDelete({ deleted: true });
    await waitFor(() => expect(routerMock.back).toHaveBeenCalled());
  });

  it('gates Delete behind the sign-out acknowledgement for the connected key', async () => {
    const result = await renderKey({
      label: CONNECTED_LABEL,
      is_management_key: true,
    });

    await fireEvent.press(result.getByText('Delete CI runner'));
    await waitFor(() => expect(result.getByText('Delete permanently')).toBeTruthy());

    expect(result.getByLabelText('Delete permanently').props.accessibilityState.disabled).toBe(
      true
    );

    await fireEvent.press(
      result.getByLabelText('I understand deleting this key signs the app out')
    );

    expect(result.getByLabelText('Delete permanently').props.accessibilityState.disabled).toBe(
      false
    );
  });

  it('pops back after a successful delete while still focused', async () => {
    givenApi({ deleteApiKey: { deleted: true } });
    const result = await renderKey();

    await fireEvent.press(result.getByText('Delete CI runner'));
    await waitFor(() => expect(result.getByText('Delete permanently')).toBeTruthy());
    await fireEvent.press(result.getByText('Delete permanently'));

    await waitFor(() => expect(mockedOpenrouter.deleteApiKey).toHaveBeenCalled());
    await waitFor(() => expect(routerMock.back).toHaveBeenCalled());
  });

  it('does not pop whatever is on top if the screen lost focus before the delete landed', async () => {
    mockUseIsFocused.mockReturnValue(false);
    givenApi({ deleteApiKey: { deleted: true } });
    const result = await renderKey();

    await fireEvent.press(result.getByText('Delete CI runner'));
    await waitFor(() => expect(result.getByText('Delete permanently')).toBeTruthy());
    await fireEvent.press(result.getByText('Delete permanently'));

    await waitFor(() => expect(mockedOpenrouter.deleteApiKey).toHaveBeenCalled());
    // Give the success path its tick, then assert no pop happened.
    await waitFor(() => expect(result.queryByText('Delete permanently')).toBeNull());
    expect(routerMock.back).not.toHaveBeenCalled();
  });
});

describe('key detail dirty guard', () => {
  it('confirms discarding unsaved edits on back, and dispatches the removal on Discard', async () => {
    const result = await renderKey();

    await fireEvent.changeText(result.getByLabelText('Name'), 'Renamed runner');

    await waitFor(() => expect(result.getByText('Unsaved changes')).toBeTruthy());
    await waitFor(() => expect(mockBeforeRemoveHandler).not.toBeNull());

    const preventDefault = jest.fn();
    const action = { type: 'GO_BACK' };
    mockBeforeRemoveHandler?.({ preventDefault, data: { action } });

    expect(preventDefault).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(result.getByText('Discard changes to this key?')).toBeTruthy());

    // Keep editing closes the sheet and stays on the screen, still dirty.
    await fireEvent.press(result.getByText('Keep editing'));
    await waitFor(() => expect(result.queryByText('Discard changes to this key?')).toBeNull());
    expect(result.getByText('Unsaved changes')).toBeTruthy();

    // A second back attempt is intercepted again; Discard lets it through.
    mockBeforeRemoveHandler?.({ preventDefault: jest.fn(), data: { action } });
    await waitFor(() => expect(result.getByText('Discard changes to this key?')).toBeTruthy());
    await fireEvent.press(result.getByText('Discard changes'));
    expect(mockNavigation.dispatch).toHaveBeenCalledWith(action);
  });
});

describe('the key deep link', () => {
  it('links to this key’s own page, not the account’s key list', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    try {
      givenCredential('management');
      givenApi({ fetchApiKeys: [KEY], fetchApiKey: KEY });
      setSearchParams({ hash: HASH });

      const result = await renderScreen(<KeyDetailScreen />);
      const row = await waitFor(() => result.getByText(LINK_ROW));
      await fireEvent.press(row);

      expect(openURL).toHaveBeenCalledWith(`https://openrouter.ai/keys/${HASH}`);
    } finally {
      openURL.mockRestore();
    }
  });

  it('falls back to the route hash when the record carries none', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    try {
      givenCredential('management');
      // The list answers with one page, so a key outside it arrives from the
      // per-hash route — and a record without a `hash` is still this screen's
      // key as far as the link is concerned: the route param is what opened it.
      givenApi({ fetchApiKeys: [], fetchApiKey: { ...KEY, hash: null } });
      setSearchParams({ hash: HASH });

      const result = await renderScreen(<KeyDetailScreen />);
      const row = await waitFor(() => result.getByText(LINK_ROW));
      await fireEvent.press(row);

      expect(openURL).toHaveBeenCalledWith(`https://openrouter.ai/keys/${HASH}`);
    } finally {
      openURL.mockRestore();
    }
  });

  it('encodes the hash rather than letting it steer the URL', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    try {
      // 64 hex characters is the documented shape, not a guarantee about what
      // arrives: an unencoded `/` or `#` in a route parameter would send the
      // user to a different page of the site, silently, from the screen whose
      // whole job is opening the right one.
      const hostile = 'abc/def#x';
      givenCredential('management');
      givenApi({
        fetchApiKeys: [{ ...KEY, hash: hostile }],
        fetchApiKey: { ...KEY, hash: hostile },
      });
      setSearchParams({ hash: hostile });

      const result = await renderScreen(<KeyDetailScreen />);
      const row = await waitFor(() => result.getByText(LINK_ROW));
      await fireEvent.press(row);

      expect(openURL).toHaveBeenCalledWith('https://openrouter.ai/keys/abc%2Fdef%23x');
    } finally {
      openURL.mockRestore();
    }
  });

  it('does not offer the link when there is no hash to name a key with', async () => {
    givenCredential('management');
    givenApi({ fetchApiKeys: [], fetchApiKey: { ...KEY, hash: null } });
    setSearchParams({});

    const result = await renderScreen(<KeyDetailScreen />);

    await waitFor(() => expect(result.getByText('Key not found')).toBeTruthy());
    expect(result.queryByText(LINK_ROW)).toBeNull();
  });
});

describe('unnamed key: dirtying elsewhere surfaces the blocking name error', () => {
  it('shows the name error when only Disabled is toggled, and Save enables once named', async () => {
    const result = await renderKey({ name: null });
    expect(result.queryByText('A key needs a name.')).toBeNull();

    await fireEvent.press(result.getByRole('switch', { name: /Disabled/ }));
    await waitFor(() => expect(result.getByText('A key needs a name.')).toBeTruthy());
    expect(result.getByLabelText('Save changes').props.accessibilityState.disabled).toBe(true);

    await fireEvent.changeText(result.getByLabelText('Name'), 'Named now');
    await waitFor(() =>
      expect(result.getByLabelText('Save changes').props.accessibilityState.disabled).toBe(false)
    );
  });

  it('announces a successful save via announceForAccessibility', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    try {
      const result = await renderKey();
      await fireEvent.changeText(result.getByLabelText('Name'), 'Renamed key');
      await fireEvent.press(result.getByLabelText('Save changes'));
      await waitFor(() =>
        expect(spy).toHaveBeenCalledWith('Saved. OpenRouter applied the change to this key.')
      );
    } finally {
      spy.mockRestore();
    }
  });
});

describe('offline first load', () => {
  it('shows the offline error instead of a skeleton when the reads are paused', async () => {
    givenCredential('management');
    givenApi({ fetchApiKeys: [KEY], fetchApiKey: KEY });
    setSearchParams({ hash: HASH });
    onlineManager.setOnline(false);
    try {
      const result = await renderScreen(<KeyDetailScreen />);
      await waitFor(() => expect(result.getByText('You are offline.')).toBeTruthy());
      expect(result.queryAllByLabelText('Loading')).toHaveLength(0);
    } finally {
      onlineManager.setOnline(true);
    }
  });
});

/* ------------------------------------------------------------------ */
/* Round-5 pins: credential gates, save payloads, form sync, deletes. */
/* ------------------------------------------------------------------ */

const GATE_TITLE = 'Key management needs a Management key';

describe('credential gates mirror the sibling management surfaces', () => {
  it('shows a skeleton — not the Management gate — while the credential is pending', async () => {
    givenCredential('management');
    givenApi({ fetchApiKeys: [KEY], fetchApiKey: KEY });
    setSearchParams({ hash: HASH });
    const result = await renderScreen(<KeyDetailScreen />, { tier: 'management', hydrated: false });

    expect(result.queryByText(GATE_TITLE)).toBeNull();
    expect(result.queryAllByLabelText('Loading').length).toBeGreaterThan(0);
  });

  it('shows the credential error with a retry while checking failed retryably', async () => {
    givenCredential('management');
    givenApi({ fetchApiKeys: [KEY], fetchApiKey: KEY });
    setSearchParams({ hash: HASH });
    const result = await renderScreen(<KeyDetailScreen />, { tier: 'management', hydrated: false });

    await act(async () => {
      useCredentialStore.setState({
        error: new ApiError({
          kind: 'timeout',
          message: 'OpenRouter took too long to respond.',
          retryable: true,
        }),
      });
    });

    await waitFor(() =>
      expect(result.getByText('OpenRouter took too long to respond.')).toBeTruthy()
    );
    expect(result.queryByText(GATE_TITLE)).toBeNull();
  });

  it('says the stored key was rejected once the credential settles invalid', async () => {
    const result = await renderKey();

    await act(async () => {
      useCredentialStore.setState({ status: 'invalid', profile: null, error: null });
    });

    await waitFor(() => expect(result.getByText('That key was rejected')).toBeTruthy());
    expect(result.queryByText(GATE_TITLE)).toBeNull();
    expect(result.queryByText('Edit')).toBeNull();
  });
});

describe('expiry chips and the BYOK-in-cap fact', () => {
  it('never wears the green Active chip for an expired or expiring key', async () => {
    const expired = await renderKey({ expires_at: '2020-01-01T00:00:00.000Z' });
    expect(expired.queryByText('Active')).toBeNull();
    expect(expired.getAllByText('Expired').length).toBeGreaterThan(0);

    const soon = new Date(Date.now() + 7 * 86_400_000).toISOString();
    const soonResult = await renderKey({ expires_at: soon });
    expect(soonResult.queryByText('Active')).toBeNull();
    expect(soonResult.getAllByText('Expiring soon').length).toBeGreaterThan(0);
  });

  it('carries Disabled and Expired independently', async () => {
    const result = await renderKey({ disabled: true, expires_at: '2020-01-01T00:00:00.000Z' });
    expect(result.getByText('Disabled')).toBeTruthy();
    expect(result.getAllByText('Expired').length).toBeGreaterThan(0);
    expect(result.queryByText('Active')).toBeNull();
  });

  it('reads an unreported include_byok_in_limit as Not reported, never Off', async () => {
    const nullResult = await renderKey({ include_byok_in_limit: null });
    expect(nullResult.getByText('Not reported')).toBeTruthy();
    expect(nullResult.queryByText('Off')).toBeNull();

    const { include_byok_in_limit: _omitted, ...withoutFlag } = KEY;
    void _omitted;
    givenCredential('management');
    givenApi({ fetchApiKeys: [withoutFlag], fetchApiKey: withoutFlag });
    setSearchParams({ hash: HASH });
    const absentResult = await renderScreen(<KeyDetailScreen />);
    await waitFor(() => expect(absentResult.getByText('Edit')).toBeTruthy());
    expect(absentResult.getByText('Not reported')).toBeTruthy();
    expect(absentResult.queryByText('Off')).toBeNull();
  });

  it('omits the BYOK-in-cap row entirely for an uncapped key', async () => {
    const result = await renderKey({ limit: null, limit_remaining: null });
    expect(result.queryByText('Include BYOK spend in this cap')).toBeNull();
  });

  it('qualifies every usage window as UTC', async () => {
    const result = await renderKey({
      byok_usage: 1,
      byok_usage_daily: 1,
      byok_usage_weekly: 1,
      byok_usage_monthly: 1,
    });
    expect(result.getAllByText('Current UTC day').length).toBeGreaterThan(0);
    expect(result.getAllByText('Current UTC week').length).toBeGreaterThan(0);
    expect(result.getAllByText('Current UTC month').length).toBeGreaterThan(0);
    expect(result.queryByText('Current week')).toBeNull();
    expect(result.queryByText('Current month')).toBeNull();
    expect(result.queryByText('Current day')).toBeNull();
  });
});

describe('status strip meter copy', () => {
  it('states the remaining amount once for a capped key, with no second percentage', async () => {
    const result = await renderKey();
    // The caption row is hidden from assistive tech (the track carries the
    // one progressbar stop), so it is queried as a hidden element.
    expect(result.getByText('$7.50 of $20.00', { hidden: true })).toBeTruthy();
    expect(result.getByText('$12.50 remaining')).toBeTruthy();
    expect(result.queryByText(/of the cap used/)).toBeNull();
  });

  it('does not stack three “no cap” lines for an uncapped key', async () => {
    const result = await renderKey({ limit: null, limit_remaining: null });
    // The meter is the one "No spend cap" statement; the status strip
    // carries no duplicate chip, only the spent figure underneath it.
    expect(result.getAllByText('No spend cap')).toHaveLength(1);
    expect(result.getByText('$7.50 spent')).toBeTruthy();
  });
});

describe('hash-less per-hash record', () => {
  it('seeds the form from the record and saves/deletes against the route hash', async () => {
    givenCredential('management');
    givenApi({
      fetchApiKeys: [],
      fetchApiKey: { ...KEY, hash: null },
      updateApiKey: { ...KEY, name: 'Renamed runner' },
    });
    setSearchParams({ hash: HASH });
    const result = await renderScreen(<KeyDetailScreen />);
    await waitFor(() => expect(result.getByText('Edit')).toBeTruthy());

    // Seeded, not the empty defaults: no phantom name error, no discard arm.
    expect(result.getByLabelText('Name').props.value).toBe('CI runner');
    expect(result.getByLabelText('Cap amount (USD)').props.value).toBe('20');
    expect(result.queryByText('A key needs a name.')).toBeNull();
    expect(result.queryByText('Unsaved changes')).toBeNull();
    expect(result.getByLabelText('Save changes').props.accessibilityState.disabled).toBe(true);

    await fireEvent.changeText(result.getByLabelText('Name'), 'Renamed runner');
    await fireEvent.press(result.getByLabelText('Save changes'));
    await waitFor(() =>
      expect(mockedOpenrouter.updateApiKey).toHaveBeenCalledWith(HASH, { name: 'Renamed runner' })
    );
  });

  it('deletes a hash-less record against the route hash', async () => {
    givenCredential('management');
    givenApi({
      fetchApiKeys: [],
      fetchApiKey: { ...KEY, hash: null },
      deleteApiKey: { deleted: true },
    });
    setSearchParams({ hash: HASH });
    const result = await renderScreen(<KeyDetailScreen />);
    await waitFor(() => expect(result.getByText('Edit')).toBeTruthy());

    await fireEvent.press(result.getByText('Delete CI runner'));
    await waitFor(() => expect(result.getByText('Delete permanently')).toBeTruthy());
    await fireEvent.press(result.getByText('Delete permanently'));

    await waitFor(() => expect(mockedOpenrouter.deleteApiKey).toHaveBeenCalledWith(HASH));
    await waitFor(() => expect(routerMock.back).toHaveBeenCalled());
  });
});

describe('save payloads are per-field diffs', () => {
  async function save(
    result: Awaited<ReturnType<typeof renderKey>>,
    updated: Record<string, unknown>
  ) {
    givenApi({ updateApiKey: updated });
    await fireEvent.press(result.getByLabelText('Save changes'));
    await waitFor(() => expect(mockedOpenrouter.updateApiKey).toHaveBeenCalled());
    const calls = (mockedOpenrouter.updateApiKey as jest.Mock).mock.calls;
    return calls[calls.length - 1] as [string, Record<string, unknown>];
  }

  it('sends only the name for a rename', async () => {
    const result = await renderKey();
    await fireEvent.changeText(result.getByLabelText('Name'), 'Renamed key');
    const [hash, input] = await save(result, { ...KEY, name: 'Renamed key' });
    expect(hash).toBe(HASH);
    expect(input).toEqual({ name: 'Renamed key' });
  });

  it('sends never limit 0 when switching to No limit', async () => {
    const result = await renderKey();
    await fireEvent.press(result.getByLabelText('No limit'));
    const [, input] = await save(result, { ...KEY, limit: null, limit_remaining: null });
    expect(input).toEqual({ limit: null });
  });

  it('sends only the parsed amount for a cap edit and only the cadence for a reset edit', async () => {
    const capResult = await renderKey();
    await fireEvent.changeText(capResult.getByLabelText('Cap amount (USD)'), '30');
    const [, capInput] = await save(capResult, { ...KEY, limit: 30 });
    expect(capInput).toEqual({ limit: 30 });

    const resetResult = await renderKey();
    await fireEvent.press(resetResult.getByLabelText('Daily'));
    const [, resetInput] = await save(resetResult, { ...KEY, limit_reset: 'daily' });
    expect(resetInput).toEqual({ limit_reset: 'daily' });
  });

  it('previews the parsed cap amount under the cap field', async () => {
    const result = await renderKey();
    await fireEvent.changeText(result.getByLabelText('Cap amount (USD)'), '25.5');
    expect(result.getByText('= $25.50')).toBeTruthy();
  });

  it('sends only the disabled flag for a toggle', async () => {
    const result = await renderKey();
    await fireEvent.press(result.getByRole('switch', { name: /Disabled/ }));
    const [, input] = await save(result, { ...KEY, disabled: true });
    expect(input).toEqual({ disabled: true });
  });

  it('resyncs after a save so the form is clean again', async () => {
    const result = await renderKey();
    await fireEvent.changeText(result.getByLabelText('Name'), 'Renamed key');
    await save(result, { ...KEY, name: 'Renamed key' });
    await waitFor(() => expect(result.queryByText('Unsaved changes')).toBeNull());
    expect(result.getByLabelText('Save changes').props.accessibilityState.disabled).toBe(true);
  });
});

describe('whitespace and cadence edges', () => {
  it('treats a trailing-space-only name edit as no change', async () => {
    const result = await renderKey();
    await fireEvent.changeText(result.getByLabelText('Name'), 'CI runner ');
    expect(result.queryByText('Unsaved changes')).toBeNull();
    expect(result.getByLabelText('Save changes').props.accessibilityState.disabled).toBe(true);
  });

  it('trims the name on save and clears dirty afterwards', async () => {
    const result = await renderKey();
    await fireEvent.changeText(result.getByLabelText('Name'), 'Renamed key ');
    await fireEvent.press(result.getByRole('switch', { name: /Disabled/ }));
    givenApi({ updateApiKey: { ...KEY, name: 'Renamed key', disabled: true } });
    await fireEvent.press(result.getByLabelText('Save changes'));
    await waitFor(() =>
      expect(mockedOpenrouter.updateApiKey).toHaveBeenCalledWith(HASH, {
        name: 'Renamed key',
        disabled: true,
      })
    );
    await waitFor(() => expect(result.queryByText('Unsaved changes')).toBeNull());
  });

  it('preserves a picker-inexpressible cadence on a rename, warns only when dropping it', async () => {
    const result = await renderKey({ limit_reset: 'yearly' });
    expect(result.queryByText(/reports this cap as resetting/)).toBeNull();

    await fireEvent.changeText(result.getByLabelText('Name'), 'Renamed key');
    givenApi({ updateApiKey: { ...KEY, name: 'Renamed key', limit_reset: 'yearly' } });
    await fireEvent.press(result.getByLabelText('Save changes'));
    await waitFor(() =>
      expect(mockedOpenrouter.updateApiKey).toHaveBeenCalledWith(HASH, { name: 'Renamed key' })
    );
  });

  it('warns verbatim when the picker would drop the cadence, and sends null for explicit Never', async () => {
    const result = await renderKey({ limit_reset: 'yearly' });
    await fireEvent.press(result.getByLabelText('Never'));
    await waitFor(() =>
      expect(
        result.getByText(
          'OpenRouter reports this cap as resetting yearly. The options above cannot express that, so saving will set it to no reset period.'
        )
      ).toBeTruthy()
    );

    // Choosing an expressible cadence instead removes the warning and the drop.
    await fireEvent.press(result.getByLabelText('Daily'));
    expect(result.queryByText(/reports this cap as resetting/)).toBeNull();

    await fireEvent.press(result.getByLabelText('Never'));
    await fireEvent.changeText(result.getByLabelText('Name'), 'Renamed key');
    givenApi({ updateApiKey: { ...KEY, name: 'Renamed key', limit_reset: null } });
    await fireEvent.press(result.getByLabelText('Save changes'));
    await waitFor(() =>
      expect(mockedOpenrouter.updateApiKey).toHaveBeenCalledWith(HASH, {
        name: 'Renamed key',
        limit_reset: null,
      })
    );
  });

  it('syncs untouched fields from a concurrent server change without clobbering the edit', async () => {
    const result = await renderKey();
    await fireEvent.changeText(result.getByLabelText('Name'), 'My rename');

    givenApi({ fetchApiKeys: [{ ...KEY, limit: 30, limit_remaining: 22.5 }] });
    const scroller = result.getByTestId('key-detail-screen');
    const refreshControl = scroller.props.refreshControl as React.ReactElement<{
      onRefresh: () => void;
    }>;
    refreshControl.props.onRefresh();

    await waitFor(() => expect(result.getByLabelText('Cap amount (USD)').props.value).toBe('30'));
    expect(result.getByLabelText('Name').props.value).toBe('My rename');

    givenApi({ updateApiKey: { ...KEY, name: 'My rename', limit: 30, limit_remaining: 22.5 } });
    await fireEvent.press(result.getByLabelText('Save changes'));
    await waitFor(() =>
      expect(mockedOpenrouter.updateApiKey).toHaveBeenCalledWith(HASH, { name: 'My rename' })
    );
  });

  it('seeds a negative limit as uncapped with no phantom error', async () => {
    const result = await renderKey({ limit: -5, limit_remaining: null });
    expect(result.getByLabelText('Cap it').props.accessibilityState.selected).toBe(false);
    expect(result.getByLabelText('No limit').props.accessibilityState.selected).toBe(true);
    expect(result.queryByText('Enter a cap above $0, or choose No limit.')).toBeNull();
    expect(result.getByLabelText('Save changes').props.accessibilityState.disabled).toBe(true);
    expect(result.getByText('No spend cap')).toBeTruthy();
  });

  it('seeds an exponential limit as plain decimal digits the parser accepts', async () => {
    const result = await renderKey({ limit: 1e21, limit_remaining: 1e21 });
    expect(result.getByLabelText('Cap amount (USD)').props.value).toBe('1000000000000000000000');
    expect(result.queryByText('Enter a cap above $0, or choose No limit.')).toBeNull();
    expect(result.getByLabelText('Save changes').props.accessibilityState.disabled).toBe(true);
  });
});

describe('read authority: list settling beats a fast per-hash failure', () => {
  it('does not fire the per-hash read while the list is still pending', async () => {
    let resolveList: (value: unknown) => void = () => {};
    givenCredential('management');
    givenApi({ fetchApiKey: KEY });
    (mockedOpenrouter.fetchApiKeys as jest.Mock).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveList = resolve as (value: unknown) => void;
        })
    );
    setSearchParams({ hash: HASH });
    const result = await renderScreen(<KeyDetailScreen />);

    await waitFor(() => expect(result.queryAllByLabelText('Loading').length).toBeGreaterThan(0));
    expect(mockedOpenrouter.fetchApiKey).not.toHaveBeenCalled();
    expect(result.queryByText('Key not found')).toBeNull();

    resolveList([KEY]);
    await waitFor(() => expect(result.getByText('Edit')).toBeTruthy());
    // The list answered, so the per-hash request was never needed.
    expect(mockedOpenrouter.fetchApiKey).not.toHaveBeenCalled();
  });

  it('renders Key not found — not the retained ghost — when a settled-empty list and a 404 agree', async () => {
    givenCredential('management');
    givenApi({ fetchApiKeys: [], fetchApiKey: KEY });
    setSearchParams({ hash: HASH });
    const result = await renderScreen(<KeyDetailScreen />);
    await waitFor(() => expect(result.getByText('Edit')).toBeTruthy());

    // The key is deleted elsewhere: the refresh's per-hash read 404s while
    // its earlier success is still retained in the cache.
    (mockedOpenrouter.fetchApiKey as jest.Mock).mockRejectedValueOnce(
      new ApiError({ kind: 'not_found', message: 'No such key.' })
    );
    const scroller = result.getByTestId('key-detail-screen');
    const refreshControl = scroller.props.refreshControl as React.ReactElement<{
      onRefresh: () => void;
    }>;
    refreshControl.props.onRefresh();

    await waitFor(() => expect(result.getByText('Key not found')).toBeTruthy(), { timeout: 4000 });
    expect(result.queryByText('Edit')).toBeNull();
  });
});

describe('connected-key cross-check', () => {
  it('does not treat a same-label inference key as the connected management credential', async () => {
    const result = await renderKey({ label: CONNECTED_LABEL, is_management_key: false });
    expect(result.queryByText('This is the key this app is connected with')).toBeNull();

    await fireEvent.press(result.getByText('Delete CI runner'));
    await waitFor(() => expect(result.getByText('Delete permanently')).toBeTruthy());
    expect(result.queryByLabelText('I understand deleting this key signs the app out')).toBeNull();
    expect(result.getByLabelText('Delete permanently').props.accessibilityState.disabled).toBe(
      false
    );
  });
});

describe('delete completion', () => {
  function spyAnnounce() {
    return jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
  }

  it('announces and signs out when the connected key is deleted', async () => {
    const spy = spyAnnounce();
    givenApi({ deleteApiKey: { deleted: true } });
    const result = await renderKey({ label: CONNECTED_LABEL, is_management_key: true });

    await fireEvent.press(result.getByText('Delete CI runner'));
    await waitFor(() => expect(result.getByText('Delete permanently')).toBeTruthy());
    await fireEvent.press(
      result.getByLabelText('I understand deleting this key signs the app out')
    );
    await fireEvent.press(result.getByText('Delete permanently'));

    await waitFor(() => expect(spy).toHaveBeenCalledWith('Key deleted. You have been signed out.'));
    await waitFor(() => expect(useCredentialStore.getState().status).toBe('disconnected'));
    await waitFor(() => expect(routerMock.back).toHaveBeenCalled());
    spy.mockRestore();
  });

  it('leaves a swapped-in credential untouched when the delete completes after the swap', async () => {
    const spy = spyAnnounce();
    let resolveDelete: (value: unknown) => void = () => {};
    (mockedOpenrouter.deleteApiKey as jest.Mock).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDelete = resolve;
        })
    );
    const result = await renderKey({ label: CONNECTED_LABEL, is_management_key: true });

    await fireEvent.press(result.getByText('Delete CI runner'));
    await waitFor(() => expect(result.getByText('Delete permanently')).toBeTruthy());
    await fireEvent.press(
      result.getByLabelText('I understand deleting this key signs the app out')
    );
    await fireEvent.press(result.getByText('Delete permanently'));
    await waitFor(() =>
      expect(result.getByLabelText('Keep the key').props.accessibilityState.disabled).toBe(true)
    );

    // A different account connects while the DELETE is in flight.
    await act(async () => {
      useCredentialStore.setState({
        epoch: 2,
        status: 'connected',
        profile: { label: 'sk-or-v1-other…other', tier: 'management', userId: 'user_2' },
      });
    });

    resolveDelete({ deleted: true });
    await waitFor(() => expect(spy).toHaveBeenCalledWith('Key deleted.'));
    expect(spy).not.toHaveBeenCalledWith('Key deleted. You have been signed out.');
    expect(useCredentialStore.getState().profile?.userId).toBe('user_2');
    expect(useCredentialStore.getState().status).toBe('connected');
    spy.mockRestore();
  });

  it('announces a store error left by disconnect before navigating back', async () => {
    const spy = spyAnnounce();
    const originalDisconnect = useCredentialStore.getState().disconnect;
    useCredentialStore.setState({
      disconnect: async () => {
        useCredentialStore.setState({
          status: 'disconnected',
          profile: null,
          error: new ApiError({
            kind: 'unknown',
            message: 'The copied key could not be cleared from the clipboard.',
          }),
        });
        return true;
      },
    });
    try {
      givenApi({ deleteApiKey: { deleted: true } });
      const result = await renderKey({ label: CONNECTED_LABEL, is_management_key: true });

      await fireEvent.press(result.getByText('Delete CI runner'));
      await waitFor(() => expect(result.getByText('Delete permanently')).toBeTruthy());
      await fireEvent.press(
        result.getByLabelText('I understand deleting this key signs the app out')
      );
      await fireEvent.press(result.getByText('Delete permanently'));

      await waitFor(() =>
        expect(spy).toHaveBeenCalledWith('The copied key could not be cleared from the clipboard.')
      );
      await waitFor(() => expect(routerMock.back).toHaveBeenCalled());
      // The error is announced before the navigation it precedes, so it is
      // not swallowed by leaving this screen.
      const errorCall = spy.mock.calls.findIndex(
        ([message]) => message === 'The copied key could not be cleared from the clipboard.'
      );
      expect(spy.mock.invocationCallOrder[errorCall]).toBeLessThan(
        (routerMock.back as jest.Mock).mock.invocationCallOrder[0] as number
      );
    } finally {
      useCredentialStore.setState({ disconnect: originalDisconnect });
      spy.mockRestore();
    }
  });

  it('takes the same completion path when the DELETE converged to not_found', async () => {
    const spy = spyAnnounce();
    givenApi({ deleteApiKey: { deleted: true } });
    const result = await renderKey();
    givenApiFailure('deleteApiKey', new ApiError({ kind: 'not_found', message: 'No such key.' }));

    await fireEvent.press(result.getByText('Delete CI runner'));
    await waitFor(() => expect(result.getByText('Delete permanently')).toBeTruthy());
    await fireEvent.press(result.getByText('Delete permanently'));

    await waitFor(() => expect(spy).toHaveBeenCalledWith('Key deleted.'));
    await waitFor(() => expect(routerMock.back).toHaveBeenCalled());
    expect(result.queryByText('Delete permanently')).toBeNull();
    spy.mockRestore();
  });
});
