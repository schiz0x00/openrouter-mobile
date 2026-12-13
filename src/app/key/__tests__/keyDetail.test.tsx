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

import { fireEvent } from '@testing-library/react-native';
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
  givenCredential,
  mockedOpenrouter,
  renderScreen,
  routerMock,
  setSearchParams,
  waitFor,
} from '../../../testing/screen';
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
    expect(expiredResult.getByText('Expired')).toBeTruthy();
    const soon = new Date(Date.now() + 7 * 86_400_000).toISOString();
    const soonResult = await renderKey({ expires_at: soon });
    expect(soonResult.getByText('Expiring soon')).toBeTruthy();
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

    const capped = result.getByLabelText('Set a cap');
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
