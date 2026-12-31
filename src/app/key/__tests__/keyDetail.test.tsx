/**
 * Key detail screen tests: hierarchy, notices, refresh authority,
 * delete/dirty-guard flows, credential gates, save payloads, and the
 * key deep link. Navigation is mocked locally for `useNavigation`
 * (beforeRemove guard) and a controllable `useIsFocused`.
 */

import { act, fireEvent } from '@testing-library/react-native';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { AccessibilityInfo, InteractionManager, Linking, Platform, StyleSheet } from 'react-native';

const mockUseIsFocused = jest.fn(() => true);
// Every options object handed to Stack.Screen, for identity pins across keystrokes.
const mockStackScreenOptions: ({ title?: string } | undefined)[] = [];

type BeforeRemoveHandler = (event: {
  preventDefault: () => void;
  data: { action: unknown };
}) => void;

let mockBeforeRemoveHandler: BeforeRemoveHandler | null = null;
// The preventDefault spy from the last dispatch re-entry.
let mockDispatchPreventDefault: jest.Mock | null = null;

const mockNavigation = {
  addListener: jest.fn((_event: string, handler: BeforeRemoveHandler) => {
    mockBeforeRemoveHandler = handler;
    return () => {
      if (mockBeforeRemoveHandler === handler) mockBeforeRemoveHandler = null;
    };
  }),
  // Re-invoke the handler on dispatch, as real navigation does, so the
  // allow-once flag is actually exercised through the listener.
  dispatch: jest.fn((action: unknown) => {
    mockDispatchPreventDefault = jest.fn();
    mockBeforeRemoveHandler?.({ preventDefault: mockDispatchPreventDefault, data: { action } });
  }),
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
    Stack: {
      Screen: (props: { options?: { title?: string } }) => {
        mockStackScreenOptions.push(props.options);
        return null;
      },
    },
  };
});

/* eslint-disable import/first -- the mock above must register first */
import KeyDetailScreen from '../[hash]';
import {
  givenApi,
  givenApiFailure,
  givenCredential,
  mockedOpenrouter,
  registerHarnessQueryClient,
  render,
  renderScreen,
  routerMock,
  setSearchParams,
  waitFor,
} from '../../../testing/screen';
import { ApiError } from '../../../lib/api/errors';
import { useCredentialStore } from '../../../state/credential';
import { formatTimestamp } from '../../../lib/format/dates';
import { ThemeProvider } from '../../../theme/ThemeProvider';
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
  mockStackScreenOptions.length = 0;
  mockUseIsFocused.mockReturnValue(true);
  mockNavigation.addListener.mockClear();
  mockNavigation.dispatch.mockClear();
  mockBeforeRemoveHandler = null;
  mockDispatchPreventDefault = null;
  // The spend breakdown reads analytics below the fold: empty by default.
  givenApi({
    queryAnalytics: {
      data: { data: [], metadata: { row_count: 0, truncated: false, query_time_ms: 1 } },
    },
  });
});

/**
 * Walks the JSON tree (children only: props carry circular refs).
 * `visit` sees every node, strings included.
 */
function walkTree(node: unknown, visit: (node: unknown) => void): void {
  visit(node);
  if (Array.isArray(node)) {
    node.forEach((child) => walkTree(child, visit));
    return;
  }
  if (node && typeof node === 'object') {
    walkTree((node as { children?: unknown }).children, visit);
  }
}

/** Index of an exact rendered text token in render order (order pins). */
function textIndex(result: Awaited<ReturnType<typeof renderScreen>>, token: string): number {
  const texts: string[] = [];
  walkTree(result.toJSON(), (node) => {
    if (typeof node === 'string') texts.push(node);
  });
  return texts.indexOf(token);
}

/** Index of an accessibility label in render order (loading buttons swap
 * their text for a spinner, so label order is the stable pin). */
function a11yLabelIndex(result: Awaited<ReturnType<typeof renderScreen>>, label: string): number {
  const labels: string[] = [];
  walkTree(result.toJSON(), (node) => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return;
    const value = (node as { props?: { accessibilityLabel?: unknown } }).props?.accessibilityLabel;
    if (typeof value === 'string') labels.push(value);
  });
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
  // Settled includes the below-fold latch having fired (Usage by window).
  await waitFor(() => expect(result.getByText('Usage by window')).toBeTruthy());
  return result;
}

function refreshControlOf(result: Awaited<ReturnType<typeof renderScreen>>) {
  return result.getByTestId('key-detail-screen').props.refreshControl as React.ReactElement<{
    onRefresh: () => void;
    enabled?: boolean;
  }>;
}

function lastSubmittedUpdate(): [string, Record<string, unknown>] {
  const calls = (mockedOpenrouter.updateApiKey as jest.Mock).mock.calls;
  return calls[calls.length - 1] as [string, Record<string, unknown>];
}

async function openDeleteSheet(
  result: Awaited<ReturnType<typeof renderKey>>,
  buttonText = 'Delete CI runner'
) {
  await fireEvent.press(result.getByText(buttonText));
  await waitFor(() => expect(result.getByText('Delete permanently')).toBeTruthy());
}

async function acknowledgeSignOut(result: Awaited<ReturnType<typeof renderKey>>) {
  await fireEvent.press(
    result.getByLabelText('I understand this may sign the app out if this is the connected key')
  );
}

describe('key detail hierarchy', () => {
  it('puts Edit above the facts and stops duplicating Name/Status in the facts card', async () => {
    const result = await renderKey();

    // Edit (the job) precedes the Key facts card (below the fold).
    expect(textIndex(result, 'Edit')).toBeGreaterThanOrEqual(0);
    expect(textIndex(result, 'Edit')).toBeLessThan(textIndex(result, 'Key'));

    // Status/name are not duplicated in the facts: the name appears once,
    // as the sr-only heading.
    expect(result.getAllByText('Active')).toHaveLength(1);
    expect(result.getAllByText('CI runner')).toHaveLength(1);
    expect(result.getByRole('header', { name: 'CI runner' })).toBeTruthy();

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

    expect(result.getByText('This looks like the key this app is connected with')).toBeTruthy();
    expect(result.queryByText('This key has no spend cap')).toBeNull();
    expect(result.queryByText('This key is disabled')).toBeNull();
    // …but both losing states still read as chips in the strip.
    expect(result.getByText('Disabled')).toBeTruthy();
    expect(result.getAllByText('No spend cap').length).toBeGreaterThan(0);
  });

  it('does not duplicate the uncapped warning inline for a seeded-uncapped key', async () => {
    const result = await renderKey({ limit: null, limit_remaining: null });

    // The top notice carries the warning; the inline caption must not
    // repeat it, and the notice states the consequence in plain words.
    expect(result.getByText('This key has no spend cap')).toBeTruthy();
    expect(result.queryByText('This key can spend the entire balance')).toBeNull();
    expect(result.getByText(/can spend your entire balance/)).toBeTruthy();
    expect(result.queryByText(/blast radius/)).toBeNull();

    // Once the user chooses No limit this session, the inline warning appears.
    await fireEvent.press(result.getByLabelText('Cap it'));
    await fireEvent.press(result.getByLabelText('No limit'));
    expect(result.getByLabelText('Warning: This key can spend the entire balance')).toBeTruthy();
    expect(result.getByText('This key can spend the entire balance')).toBeTruthy();
  });

  it('still warns inline when the connected notice outranks the uncapped one', async () => {
    const result = await renderKey({
      label: CONNECTED_LABEL,
      is_management_key: true,
      limit: null,
      limit_remaining: null,
    });

    expect(result.getByText('This looks like the key this app is connected with')).toBeTruthy();
    expect(result.queryByText('This key has no spend cap')).toBeNull();
    // The connected notice says nothing about the cap, so this is no duplicate.
    expect(result.getByText('This key can spend the entire balance')).toBeTruthy();
  });

  it('does not promise requests keep being served for a disabled or expired uncapped key', async () => {
    const disabled = await renderKey({ limit: null, limit_remaining: null, disabled: true });
    expect(
      disabled.getByText(/^If this key is enabled and unexpired, OpenRouter will keep serving/)
    ).toBeTruthy();
    expect(disabled.queryByText(/^OpenRouter will keep serving requests/)).toBeNull();
    // Prospective: never the present-tense claim beside the Disabled chip.
    expect(disabled.getByText(/would be able to spend your entire balance/)).toBeTruthy();
    expect(disabled.queryByText(/An uncapped key can spend your entire balance/)).toBeNull();

    // Same conditional claim inline, never the unconditional one.
    await fireEvent.press(disabled.getByLabelText('Cap it'));
    await fireEvent.press(disabled.getByLabelText('No limit'));
    expect(disabled.queryByText('This key can spend the entire balance')).toBeNull();
    expect(
      disabled.getByText(
        'If this key is enabled and unexpired, OpenRouter will keep serving requests for it until the account balance runs out.'
      )
    ).toBeTruthy();

    const expired = await renderKey({
      limit: null,
      limit_remaining: null,
      expires_at: '2020-01-01T00:00:00.000Z',
    });
    expect(
      expired.getByText(/^If this key is enabled and unexpired, OpenRouter will keep serving/)
    ).toBeTruthy();
    expect(expired.queryByText(/^OpenRouter will keep serving requests/)).toBeNull();
  });

  it('names expiry as the endpoint for an uncapped key expiring soon', async () => {
    const soon = new Date(Date.now() + 10 * 86_400_000).toISOString();
    const result = await renderKey({ limit: null, limit_remaining: null, expires_at: soon });

    // Serving stops at expiry, long before the balance: say so.
    expect(
      result.getByText(
        /^OpenRouter will keep serving requests for it until it expires or the account balance runs out\./
      )
    ).toBeTruthy();
    expect(
      result.queryByText(
        /^OpenRouter will keep serving requests for it until the account balance runs out\./
      )
    ).toBeNull();

    // Same conditional claim inline once "No limit" is re-selected.
    await fireEvent.press(result.getByLabelText('Cap it'));
    await fireEvent.press(result.getByLabelText('No limit'));
    expect(result.queryByText('This key can spend the entire balance')).toBeNull();
    expect(
      result.getByText(
        'OpenRouter will keep serving requests for it until it expires or the account balance runs out.'
      )
    ).toBeTruthy();
  });

  it('renders BYOK window rows only for windows with BYOK spend', async () => {
    const result = await renderKey({
      byok_usage: 2,
      byok_usage_daily: 0.5,
      byok_usage_weekly: 0,
      byok_usage_monthly: 2,
    });

    expect(result.getByText('BYOK total')).toBeTruthy();
    // The first BYOK window row expands the acronym once on screen.
    expect(
      result.getByText('Since the key was created · spend billed to your own provider keys (BYOK)')
    ).toBeTruthy();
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

  it('tones an expired key’s Expiry value with the chip’s danger severity, and soon as warning', async () => {
    const coloredValues = (result: Awaited<ReturnType<typeof renderKey>>, stamp: string) =>
      result.getAllByText(formatTimestamp(stamp)).map((value) => {
        const flat = StyleSheet.flatten(value.props.style as never) as { color?: string };
        return flat.color;
      });

    const expired = '2020-01-01T00:00:00.000Z';
    const expiredResult = await renderKey({ expires_at: expired });

    // The Expiry value wears the chip's severity (danger for expired).
    const dangerColors = [themes.light.colors.danger, themes.dark.colors.danger];
    expect(
      coloredValues(expiredResult, expired).some((c) => c !== undefined && dangerColors.includes(c))
    ).toBe(true);

    const soon = new Date(Date.now() + 7 * 86_400_000).toISOString();
    const soonResult = await renderKey({ expires_at: soon });
    const warningColors = [themes.light.colors.warning, themes.dark.colors.warning];
    expect(
      coloredValues(soonResult, soon).some((c) => c !== undefined && warningColors.includes(c))
    ).toBe(true);
  });

  it('keeps the Stack.Screen options object identical while typing Name', async () => {
    const result = await renderKey();
    mockStackScreenOptions.length = 0;

    await fireEvent.changeText(result.getByLabelText('Name'), 'R');
    await fireEvent.changeText(result.getByLabelText('Name'), 'Re');

    // Typing must not mint a fresh options literal per keystroke.
    expect(mockStackScreenOptions.length).toBeGreaterThan(1);
    for (const options of mockStackScreenOptions) {
      expect(options).toBe(mockStackScreenOptions[0]);
    }
    expect(mockStackScreenOptions[0]?.title).toBe('CI runner');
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

    // An untouched unnamed key must not greet the reader with an error.
    expect(result.queryByText('A key needs a name.', { hidden: true })).toBeNull();
    // …while Save stays gated by the internal validation + dirty state.
    expect(result.getByLabelText('Save changes').props.accessibilityState.disabled).toBe(true);

    // Typing then clearing back to the empty server value: still no
    // error, nothing dirty (clearing an *existing* name is pinned below).
    await fireEvent.changeText(result.getByLabelText('Name'), 'x');
    await fireEvent.changeText(result.getByLabelText('Name'), '');
    expect(result.queryByText('A key needs a name.', { hidden: true })).toBeNull();
    expect(result.getByLabelText('Save changes').props.accessibilityState.disabled).toBe(true);
  });

  it('still saves an unnamed key after touching and clearing Name — sending only the toggle', async () => {
    const result = await renderKey({ name: null });

    await fireEvent.changeText(result.getByLabelText('Name'), 'x');
    await fireEvent.changeText(result.getByLabelText('Name'), '');
    await fireEvent.press(result.getByRole('switch', { name: /Disabled/ }));

    await waitFor(() =>
      expect(result.queryByText('A key needs a name.', { hidden: true })).toBeNull()
    );
    expect(result.getByLabelText('Save changes').props.accessibilityState.disabled).toBe(false);

    givenApi({ updateApiKey: { ...KEY, name: null, disabled: true } });
    await fireEvent.press(result.getByLabelText('Save changes'));
    await waitFor(() =>
      expect(mockedOpenrouter.updateApiKey).toHaveBeenCalledWith(
        HASH,
        { disabled: true },
        expect.anything()
      )
    );
  });

  it('shows the name error after clearing a named key', async () => {
    const result = await renderKey();

    // Clearing the name is an edit away from the server value: the error
    // appears now, and only now.
    await fireEvent.changeText(result.getByLabelText('Name'), '');
    await waitFor(() =>
      expect(result.getByText('A key needs a name.', { hidden: true })).toBeTruthy()
    );
    expect(result.getByLabelText('Save changes').props.accessibilityState.disabled).toBe(true);
  });
});

describe('name length cap', () => {
  it('caps the Name field and the submitted name at 256', async () => {
    const result = await renderKey();
    const field = result.getByLabelText('Name');
    expect(field.props.maxLength).toBe(256);

    await fireEvent.changeText(field, 'x'.repeat(257));
    givenApi({ updateApiKey: { ...KEY, name: 'x'.repeat(256) } });
    await fireEvent.press(result.getByLabelText('Save changes'));

    await waitFor(() => expect(mockedOpenrouter.updateApiKey).toHaveBeenCalled());
    const submitted = lastSubmittedUpdate()[1] as { name?: string };
    expect(submitted.name).toBe('x'.repeat(256));
    expect(submitted.name).toHaveLength(256);
  });

  it('caps by code points at an astral boundary, never submitting a lone surrogate', async () => {
    const ASTRAL = '\u{1F600}';
    const result = await renderKey();
    const field = result.getByLabelText('Name');

    // 255 ASCII + one astral char = 256 code points in 257 UTF-16 units:
    // a unit slice would split the pair into a lone surrogate.
    await fireEvent.changeText(field, 'a'.repeat(255) + ASTRAL);
    givenApi({ updateApiKey: { ...KEY, name: 'x'.repeat(255) } });
    await fireEvent.press(result.getByLabelText('Save changes'));

    await waitFor(() => expect(mockedOpenrouter.updateApiKey).toHaveBeenCalled());
    const submitted = lastSubmittedUpdate()[1] as { name?: string };
    // Within 256 code points and free of lone surrogates either way.
    expect(submitted.name?.startsWith('a'.repeat(255))).toBe(true);
    expect([...(submitted.name ?? '')].length).toBeLessThanOrEqual(256);
    expect(
      [...(submitted.name ?? '')].every((ch) => {
        const cp = ch.codePointAt(0) ?? 0;
        return cp < 0xd800 || cp > 0xdfff;
      })
    ).toBe(true);
  });
});

describe('key detail refresh', () => {
  it('refetches only the per-hash detail once it is the answering authority', async () => {
    // Beyond-page key: the per-hash read answered, so pull-to-refresh
    // refetches that authority alone (list observer switched off).
    givenCredential('management');
    givenApi({ fetchApiKeys: [], fetchApiKey: KEY });
    setSearchParams({ hash: HASH });
    const result = await renderScreen(<KeyDetailScreen />);
    await waitFor(() => expect(result.getByText('Edit')).toBeTruthy());

    (mockedOpenrouter.fetchApiKeys as jest.Mock).mockClear();
    (mockedOpenrouter.fetchApiKey as jest.Mock).mockClear();

    const refreshControl = refreshControlOf(result);
    // Deliberately NOT wrapped in act(): that corrupts the act
    // environment for later renders in this file. Assert via waitFor.
    refreshControl.props.onRefresh();

    await waitFor(() => {
      expect(mockedOpenrouter.fetchApiKey).toHaveBeenCalled();
    });
    expect(mockedOpenrouter.fetchApiKeys).not.toHaveBeenCalled();
  });
});

describe('key detail refresh inside a Retry-After wait', () => {
  it('does not refetch when pulled inside the server-named wait', async () => {
    const result = await renderKey();
    (mockedOpenrouter.fetchApiKeys as jest.Mock).mockClear();
    givenApiFailure(
      'fetchApiKeys',
      new ApiError({
        kind: 'server',
        message: 'OpenRouter is busy.',
        retryAfterUntil: Date.now() + 60_000,
      })
    );

    const refreshControl = refreshControlOf(result);
    refreshControl.props.onRefresh();
    await waitFor(() => expect(mockedOpenrouter.fetchApiKeys).toHaveBeenCalledTimes(1));
    // The deadline reaches the Screen: the pull renders disabled.
    await waitFor(() => expect(refreshControlOf(result).props.enabled).toBe(false));

    refreshControlOf(result).props.onRefresh();
    expect(mockedOpenrouter.fetchApiKeys).toHaveBeenCalledTimes(1);
  });
});

describe('key detail delete flow', () => {
  it('cannot be dismissed while the DELETE is in flight, and stacks Keep over Delete', async () => {
    // A DELETE held in flight until resolved below (a never-settling
    // mutation keeps Jest's event loop alive via its gc timer).
    let resolveDelete: (value: unknown) => void = () => {};
    (mockedOpenrouter.deleteApiKey as jest.Mock).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDelete = resolve;
        })
    );
    const result = await renderKey();

    await openDeleteSheet(result);

    await fireEvent.press(result.getByText('Delete permanently'));

    // Keep disabled while pending (pending lands on a macrotask notify).
    await waitFor(() =>
      expect(result.getByLabelText('Keep the key').props.accessibilityState.disabled).toBe(true)
    );

    // The scrim cannot dismiss either (handler unset while pending).
    await fireEvent.press(
      result.getByTestId('delete-key-sheet-scrim', { includeHiddenElements: true })
    );
    // Still open: Delete is in its loading state (label, not visible text).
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

    await openDeleteSheet(result);

    expect(result.getByLabelText('Delete permanently').props.accessibilityState.disabled).toBe(
      true
    );

    await acknowledgeSignOut(result);

    expect(result.getByLabelText('Delete permanently').props.accessibilityState.disabled).toBe(
      false
    );
  });

  it('pops back after a successful delete while still focused', async () => {
    givenApi({ deleteApiKey: { deleted: true } });
    const result = await renderKey();

    await openDeleteSheet(result);
    await fireEvent.press(result.getByText('Delete permanently'));

    await waitFor(() => expect(mockedOpenrouter.deleteApiKey).toHaveBeenCalled());
    await waitFor(() => expect(routerMock.back).toHaveBeenCalled());
  });

  it('does not pop whatever is on top if the screen lost focus before the delete landed', async () => {
    mockUseIsFocused.mockReturnValue(false);
    givenApi({ deleteApiKey: { deleted: true } });
    const result = await renderKey();

    await openDeleteSheet(result);
    await fireEvent.press(result.getByText('Delete permanently'));

    await waitFor(() => expect(mockedOpenrouter.deleteApiKey).toHaveBeenCalled());
    // Give the success path its tick, then assert no pop happened.
    await waitFor(() => expect(result.queryByText('Delete permanently')).toBeNull());
    expect(routerMock.back).not.toHaveBeenCalled();
  });
});

describe('delete sheet usage sentence', () => {
  const CREATED = formatTimestamp(KEY.created_at);
  const TAIL = 'Usage history stays on the account; only the key itself is removed.';

  async function openDelete(overrides: KeyOverrides) {
    const result = await renderKey(overrides);
    await openDeleteSheet(result);
    return result;
  }

  it('is two complete sentences in all four reporting combinations', async () => {
    const reported = await openDelete({});
    expect(
      reported.getByText(`This key has spent $7.50 since it was created on ${CREATED}. ${TAIL}`)
    ).toBeTruthy();

    const reportedNoDate = await openDelete({ created_at: 'not-a-date' });
    expect(reportedNoDate.getByText(`This key has spent $7.50. ${TAIL}`)).toBeTruthy();

    const unreported = await openDelete({ usage: null });
    expect(
      unreported.getByText(
        `Spend for this key was not reported since it was created on ${CREATED}. ${TAIL}`
      )
    ).toBeTruthy();

    const unreportedNoDate = await openDelete({ usage: null, created_at: 'not-a-date' });
    expect(unreportedNoDate.getByText(`Spend for this key was not reported. ${TAIL}`)).toBeTruthy();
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

    // Keep editing closes the sheet, still dirty.
    await fireEvent.press(result.getByText('Keep editing'));
    await waitFor(() => expect(result.queryByText('Discard changes to this key?')).toBeNull());
    expect(result.getByText('Unsaved changes')).toBeTruthy();

    // Intercepted again; Discard lets it through.
    mockBeforeRemoveHandler?.({ preventDefault: jest.fn(), data: { action } });
    await waitFor(() => expect(result.getByText('Discard changes to this key?')).toBeTruthy());
    await fireEvent.press(result.getByText('Discard changes'));
    expect(mockNavigation.dispatch).toHaveBeenCalledWith(action);
    expect(mockNavigation.dispatch).toHaveBeenCalledTimes(1);

    // The mock dispatch re-entered the real handler: the allow-once
    // flag let it through unprevented (the only production pop path).
    expect(mockDispatchPreventDefault).not.toBeNull();
    expect(mockDispatchPreventDefault).not.toHaveBeenCalled();

    // …and the allow was consumed: a further removal is prevented again.
    const preventAgain = jest.fn();
    mockBeforeRemoveHandler?.({ preventDefault: preventAgain, data: { action } });
    expect(preventAgain).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(result.getByText('Discard changes to this key?')).toBeTruthy());
    await fireEvent.press(result.getByText('Keep editing'));
  });

  it('dispatches the removal exactly once on a double-press of Discard', async () => {
    const result = await renderKey();
    await fireEvent.changeText(result.getByLabelText('Name'), 'Renamed runner');
    await waitFor(() => expect(mockBeforeRemoveHandler).not.toBeNull());

    mockBeforeRemoveHandler?.({
      preventDefault: jest.fn(),
      data: { action: { type: 'GO_BACK' } },
    });
    const discard = await waitFor(() => result.getByText('Discard changes'));

    await fireEvent.press(discard);
    await fireEvent.press(discard);

    expect(mockNavigation.dispatch).toHaveBeenCalledTimes(1);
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
      // Per-hash record without a hash: the route param names the key.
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
      // An unencoded slash or `#` would steer the user to a different page.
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

  it('announces the destination when no browser handles the key link', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockRejectedValue(new Error('no browser'));
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    try {
      const result = await renderKey();
      const row = await waitFor(() => result.getByText(LINK_ROW));
      await fireEvent.press(row);
      await waitFor(() =>
        expect(announceSpy).toHaveBeenCalledWith(
          `Couldn't open that page — go to https://openrouter.ai/keys/${HASH} yourself.`
        )
      );
    } finally {
      openURL.mockRestore();
      announceSpy.mockRestore();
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

  it('never fires a management-credential fetch for an implausible deep-link hash', async () => {
    givenCredential('management');
    givenApi({ fetchApiKeys: [], fetchApiKey: KEY });
    // '.' path-normalises; untrusted params must not reach the fetch or a query key.
    setSearchParams({ hash: '..' });

    const result = await renderScreen(<KeyDetailScreen />);

    await waitFor(() => expect(result.getByText('Key not found')).toBeTruthy());
    expect(mockedOpenrouter.fetchApiKey).not.toHaveBeenCalled();
    // The copy claims only that the identifier was not looked up.
    expect(result.getByText(/identifier itself was not looked up/)).toBeTruthy();
    expect(result.queryByText('Edit')).toBeNull();
  });
});

describe('unnamed key: dirtying elsewhere saves without inventing a name', () => {
  it('saves a Disabled toggle for a never-named key, sending no name', async () => {
    const result = await renderKey({ name: null });
    expect(result.queryByText('A key needs a name.', { hidden: true })).toBeNull();

    await fireEvent.press(result.getByRole('switch', { name: /Disabled/ }));
    // Untouched-empty is not an error: requiring a name would block the urgent save.
    await waitFor(() =>
      expect(result.queryByText('A key needs a name.', { hidden: true })).toBeNull()
    );
    expect(result.getByLabelText('Save changes').props.accessibilityState.disabled).toBe(false);

    givenApi({ updateApiKey: { ...KEY, name: null, disabled: true } });
    await fireEvent.press(result.getByLabelText('Save changes'));
    await waitFor(() =>
      expect(mockedOpenrouter.updateApiKey).toHaveBeenCalledWith(
        HASH,
        { disabled: true },
        expect.anything()
      )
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

  it('shows the offline retry as disabled while paused, not as a dead tap target', async () => {
    givenCredential('management');
    givenApi({ fetchApiKeys: [KEY], fetchApiKey: KEY });
    setSearchParams({ hash: HASH });
    onlineManager.setOnline(false);
    try {
      const result = await renderScreen(<KeyDetailScreen />);
      await waitFor(() => expect(result.getByText('You are offline.')).toBeTruthy());
      // Paused-offline is not busy (latch resolves instantly); paused disables.
      const retryState = result.getByLabelText('Try again').props.accessibilityState;
      expect(retryState.disabled).toBe(true);
      expect(retryState.busy).not.toBe(true);
    } finally {
      onlineManager.setOnline(true);
    }
  });
});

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

  it('uses one skeleton geometry for the credential-pending and data-loading branches', async () => {
    // One skeleton geometry for both loading branches (no layout drop).
    const skeletonHeights = (result: Awaited<ReturnType<typeof renderScreen>>): number[] => {
      const heights: number[] = [];
      walkTree(result.toJSON(), (node) => {
        if (!node || typeof node !== 'object' || Array.isArray(node)) return;
        const style = (node as { props?: { style?: unknown } }).props?.style;
        const entries = Array.isArray(style) ? style : [style];
        for (const entry of entries) {
          if (
            entry &&
            typeof entry === 'object' &&
            'height' in entry &&
            'backgroundColor' in entry
          ) {
            heights.push((entry as { height: number }).height);
          }
        }
      });
      return heights;
    };

    givenCredential('management');
    givenApi({ fetchApiKeys: [KEY], fetchApiKey: KEY });
    setSearchParams({ hash: HASH });
    const credentialPending = await renderScreen(<KeyDetailScreen />, {
      tier: 'management',
      hydrated: false,
    });
    const credentialHeights = skeletonHeights(credentialPending);
    expect(credentialHeights.length).toBeGreaterThan(0);

    let resolveList: (value: unknown) => void = () => {};
    (mockedOpenrouter.fetchApiKeys as jest.Mock).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveList = resolve as (value: unknown) => void;
        })
    );
    const dataLoading = await renderScreen(<KeyDetailScreen />);
    await waitFor(() =>
      expect(dataLoading.queryAllByLabelText('Loading').length).toBeGreaterThan(0)
    );
    expect(skeletonHeights(dataLoading)).toEqual(credentialHeights);

    resolveList([KEY]);
    await waitFor(() => expect(dataLoading.getByText('Edit')).toBeTruthy());
  });

  it('shows the credential error with a working retry in the settled checking shape', async () => {
    givenCredential('management');
    givenApi({ fetchApiKeys: [KEY], fetchApiKey: KEY });
    setSearchParams({ hash: HASH });
    const result = await renderScreen(<KeyDetailScreen />, { tier: 'management', hydrated: false });

    // Settled retryable shape: hydrated, 'checking', no profile, error
    // retained. The retry branch keys off this triple, not pending.
    const verifySpy = jest.fn(async () => undefined);
    await act(async () => {
      useCredentialStore.setState({
        hydrated: true,
        status: 'checking',
        profile: null,
        verify: verifySpy as never,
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
    expect(result.queryByText('Edit')).toBeNull();

    await fireEvent.press(result.getByText('Try again'));
    expect(verifySpy).toHaveBeenCalled();
  });

  it('latches the credential retry so repeat taps share one verify while in flight', async () => {
    givenCredential('management');
    givenApi({ fetchApiKeys: [KEY], fetchApiKey: KEY });
    setSearchParams({ hash: HASH });
    const result = await renderScreen(<KeyDetailScreen />, { tier: 'management', hydrated: false });

    let resolveVerify: () => void = () => {};
    const gatedVerify = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveVerify = resolve;
        })
    );
    await act(async () => {
      useCredentialStore.setState({
        hydrated: true,
        status: 'checking',
        profile: null,
        verify: gatedVerify as never,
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

    await fireEvent.press(result.getByText('Try again'));
    await fireEvent.press(result.getByText('Try again'));
    expect(gatedVerify).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveVerify();
    });
    await fireEvent.press(result.getByText('Try again'));
    expect(gatedVerify).toHaveBeenCalledTimes(2);
  });

  it('does not re-probe from pull-to-refresh inside the Retry-After wait', async () => {
    givenCredential('management');
    givenApi({ fetchApiKeys: [KEY], fetchApiKey: KEY });
    setSearchParams({ hash: HASH });
    const result = await renderScreen(<KeyDetailScreen />, { tier: 'management', hydrated: false });

    const verifySpy = jest.fn(async () => 'failed' as const);
    await act(async () => {
      useCredentialStore.setState({
        hydrated: true,
        status: 'checking',
        profile: null,
        verify: verifySpy as never,
        error: new ApiError({
          kind: 'server',
          message: 'OpenRouter is busy.',
          retryAfterUntil: Date.now() + 60_000,
        }),
      });
    });
    await waitFor(() => expect(refreshControlOf(result).props.onRefresh).toBeTruthy());

    refreshControlOf(result).props.onRefresh();
    expect(verifySpy).not.toHaveBeenCalled();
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

  it('pops exactly once for two rapid Back to keys presses, then again after the window', async () => {
    const result = await renderKey();
    await act(async () => {
      useCredentialStore.setState({ status: 'invalid', profile: null, error: null });
    });
    await waitFor(() => expect(result.getByText('Back to keys')).toBeTruthy());

    let now = Date.now();
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      await fireEvent.press(result.getByText('Back to keys'));
      await fireEvent.press(result.getByText('Back to keys'));
      expect(routerMock.back).toHaveBeenCalledTimes(1);

      now += 601;
      await fireEvent.press(result.getByText('Back to keys'));
      expect(routerMock.back).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });
});

describe('settled screen does not re-render per credential probe', () => {
  it('commits zero times when isRevalidating flips around a foreground verify', async () => {
    // The root must not subscribe to `isRevalidating`/`error`: the
    // checking+error child owns those, so a settled detail commits 0 times.
    let commits = 0;
    givenCredential('management');
    givenApi({ fetchApiKeys: [KEY], fetchApiKey: KEY });
    setSearchParams({ hash: HASH });
    const profiled = await renderScreen(
      <React.Profiler
        id="key-detail-screen"
        onRender={() => {
          commits += 1;
        }}
      >
        <KeyDetailScreen />
      </React.Profiler>
    );
    await waitFor(() => expect(profiled.getByText('Edit')).toBeTruthy());
    // Zero after the below-fold latch fires (a legitimate mount commit).
    await waitFor(() => expect(profiled.getByText('Usage by window')).toBeTruthy());
    // The spend breakdown loads once it mounts; its replies commit too.
    await waitFor(() => expect(profiled.getByText('No activity in this window')).toBeTruthy());
    await act(async () => {});
    commits = 0;
    await act(async () => {
      useCredentialStore.setState({ isRevalidating: true });
    });
    await act(async () => {
      useCredentialStore.setState({ isRevalidating: false });
    });
    expect(commits).toBe(0);
    expect(profiled.getByText('Edit')).toBeTruthy();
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

  it('pairs a neutral BYOK subtitle with Off and Not reported alike', async () => {
    const gloss = 'Whether spend billed to your own provider keys (BYOK) counts toward this cap';
    const off = await renderKey({ include_byok_in_limit: false });
    expect(off.getByText('Off')).toBeTruthy();
    expect(off.getByText(gloss)).toBeTruthy();
    expect(off.queryByText('Counts BYOK spend toward this cap')).toBeNull();

    const unreported = await renderKey({ include_byok_in_limit: null });
    expect(unreported.getByText('Not reported')).toBeTruthy();
    expect(unreported.getByText(gloss)).toBeTruthy();
    expect(unreported.queryByText('Counts BYOK spend toward this cap')).toBeNull();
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

describe('reserved announcement/echo slots', () => {
  it('reserves the Unsaved header slot and the Saved slot while clean', async () => {
    const result = await renderKey();
    expect(result.getByTestId('unsaved-changes-placeholder', { hidden: true })).toBeTruthy();
    expect(result.queryByText('Unsaved changes')).toBeNull();
    expect(
      String(result.getByTestId('saved-confirmation', { hidden: true }).props.children ?? '')
    ).toBe('');

    await fireEvent.changeText(result.getByLabelText('Name'), 'Renamed runner');
    await waitFor(() => expect(result.getByText('Unsaved changes')).toBeTruthy());
    expect(result.queryByTestId('unsaved-changes-placeholder', { hidden: true })).toBeNull();
  });

  it('echoes the parsed cap in exact grouped form, not compact', async () => {
    const result = await renderKey();
    await fireEvent.changeText(result.getByLabelText('Cap amount (USD)'), '1500');
    expect(result.getByText('= $1,500.00')).toBeTruthy();
  });
});

describe('status-strip label caption', () => {
  it('states a label-only key’s label once — the caption does not repeat the nav title', async () => {
    const result = await renderKey({ name: null });
    // displayName falls back to the label, so the caption must not repeat it.
    expect(result.getAllByText(KEY.label)).toHaveLength(1);
  });

  it('still shows the label caption for a named key, where title and label differ', async () => {
    const result = await renderKey();
    expect(result.getByText(KEY.label)).toBeTruthy();
  });

  it('keeps the no-label caption when the server returned no label', async () => {
    const result = await renderKey({ name: null, label: null });
    expect(result.getByText('No label returned')).toBeTruthy();
  });
});

describe('web announcements ride the announce() singleton', () => {
  const originalOS = Platform.OS;

  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
  });

  it('routes the uncapped warning through the singleton only, re-announcing identical repeats', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    // No DOM in the harness: stub the singleton's document around the press.
    const node = {
      textContent: '',
      style: { cssText: '' },
      setAttribute: jest.fn(),
    };
    const originalDocument = globalThis.document;
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    try {
      const result = await renderKey();
      Object.defineProperty(globalThis, 'document', {
        value: {
          createElement: () => node,
          body: { appendChild: jest.fn(), contains: () => true },
          documentElement: { appendChild: jest.fn() },
        },
        configurable: true,
      });

      await fireEvent.press(result.getByLabelText('No limit'));
      await waitFor(() =>
        expect(node.textContent).toContain('Warning: This key can spend the entire balance')
      );
      // No screen-local region (would double-speak on web).
      expect(result.queryByTestId('key-detail-live-region')).toBeNull();
      expect(announceSpy).not.toHaveBeenCalled();

      // Identical repeats re-announce via the singleton's alternated suffix.
      const first = node.textContent;
      await fireEvent.press(result.getByLabelText('No limit'));
      await waitFor(() => expect(node.textContent).not.toBe(first));
      expect(node.textContent).toContain('Warning: This key can spend the entire balance');
    } finally {
      Object.defineProperty(globalThis, 'document', {
        value: originalDocument,
        configurable: true,
      });
      announceSpy.mockRestore();
    }
  });
});

describe('status strip meter copy', () => {
  it('states the remaining amount once for a capped key, with no second percentage', async () => {
    const result = await renderKey();
    // The caption row is AT-hidden (the track carries the progressbar stop).
    expect(result.getByText('$7.50 of $20.00', { hidden: true })).toBeTruthy();
    expect(result.getByText('$12.50 remaining')).toBeTruthy();
    expect(result.queryByText(/of the cap used/)).toBeNull();
  });

  it('clamps a negative limit_remaining to $0.00 remaining beside the full meter', async () => {
    // Overshoot: -$5 reported against a $20 cap; remaining must clamp to $0.00.
    const result = await renderKey({ limit_remaining: -5 });
    expect(result.getByText('$20.00 of $20.00', { hidden: true })).toBeTruthy();
    expect(result.getByText('$0.00 remaining')).toBeTruthy();
    expect(result.queryByText(/-\$5\.00 remaining/)).toBeNull();
  });

  it('clamps a limit_remaining past the cap to the full cap', async () => {
    const result = await renderKey({ limit_remaining: 999 });
    expect(result.getByText('$0.00 of $20.00', { hidden: true })).toBeTruthy();
    expect(result.getByText('$20.00 remaining')).toBeTruthy();
    expect(result.queryByText('$999.00 remaining')).toBeNull();
  });

  it('says Spend unreported for a capped key with no remaining and no usable fraction', async () => {
    const result = await renderKey({ limit_remaining: null, usage: null });
    expect(result.getByText('Spend unreported')).toBeTruthy();
    expect(result.queryByText(/of the cap used/)).toBeNull();
  });

  it('shows no percent line under a capped meter with a fraction but no remaining figure', async () => {
    // No remaining figure to derive, and the caption already states spend
    // vs cap: no second line (and spend is reported, so not "unreported").
    const result = await renderKey({ limit_remaining: null });
    expect(result.getByText('$7.50 of $20.00', { hidden: true })).toBeTruthy();
    expect(result.queryByText(/of the cap used/)).toBeNull();
    expect(result.queryByText(/remaining/)).toBeNull();
    expect(result.queryByText('Spend unreported')).toBeNull();
  });

  it('does not stack three “no cap” lines for an uncapped key', async () => {
    const result = await renderKey({ limit: null, limit_remaining: null });
    // One "No spend cap" statement (the meter); only the spent figure below.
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
    expect(result.queryByText('A key needs a name.', { hidden: true })).toBeNull();
    expect(result.queryByText('Unsaved changes')).toBeNull();
    expect(result.getByLabelText('Save changes').props.accessibilityState.disabled).toBe(true);

    await fireEvent.changeText(result.getByLabelText('Name'), 'Renamed runner');
    await fireEvent.press(result.getByLabelText('Save changes'));
    await waitFor(() =>
      expect(mockedOpenrouter.updateApiKey).toHaveBeenCalledWith(
        HASH,
        { name: 'Renamed runner' },
        expect.anything()
      )
    );
    await waitFor(() => expect(result.getByText('Renamed runner')).toBeTruthy());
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

    await openDeleteSheet(result);
    await fireEvent.press(result.getByText('Delete permanently'));

    await waitFor(() =>
      expect(mockedOpenrouter.deleteApiKey).toHaveBeenCalledWith(
        HASH,
        expect.anything(),
        expect.anything()
      )
    );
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
    return lastSubmittedUpdate();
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

describe('save in flight', () => {
  it('disables every form control and holds back-navigation while the PATCH is in flight', async () => {
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    let resolveUpdate: (value: unknown) => void = () => {};
    (mockedOpenrouter.updateApiKey as jest.Mock).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveUpdate = resolve;
        })
    );
    try {
      const result = await renderKey();
      await fireEvent.changeText(result.getByLabelText('Name'), 'Renamed runner');
      await fireEvent.press(result.getByLabelText('Save changes'));

      // Every control inert while the write is in flight.
      await waitFor(() =>
        expect(result.getByLabelText('Name').props.accessibilityState.disabled).toBe(true)
      );
      expect(result.getByLabelText('Cap amount (USD)').props.accessibilityState.disabled).toBe(
        true
      );
      expect(result.getByLabelText('No limit').props.accessibilityState.disabled).toBe(true);
      expect(result.getByLabelText('Daily').props.accessibilityState.disabled).toBe(true);
      expect(
        result.getByRole('switch', { name: /Disabled/ }).props.accessibilityState.disabled
      ).toBe(true);
      // Danger zone inert too: a mid-PATCH delete would resurrect on save.
      expect(result.getByLabelText('Delete Renamed runner').props.accessibilityState.disabled).toBe(
        true
      );
      await fireEvent.press(result.getByLabelText('Delete Renamed runner'));
      expect(result.queryByText('Delete permanently')).toBeNull();

      await fireEvent.press(result.getByLabelText('No limit'));
      expect(result.getByLabelText('Cap it').props.accessibilityState.selected).toBe(true);

      // Back held with a Saving announcement, not the discard sheet.
      await waitFor(() => expect(mockBeforeRemoveHandler).not.toBeNull());
      const preventDefault = jest.fn();
      mockBeforeRemoveHandler?.({ preventDefault, data: { action: { type: 'GO_BACK' } } });
      expect(preventDefault).toHaveBeenCalledTimes(1);
      expect(announceSpy).toHaveBeenCalledWith('Saving…');
      expect(result.queryByText('Discard changes to this key?')).toBeNull();

      // Let the PATCH land so no pending mutation outlives the test.
      resolveUpdate({ ...KEY, name: 'Renamed runner' });
      await waitFor(() => expect(result.queryByText('Unsaved changes')).toBeNull());
    } finally {
      announceSpy.mockRestore();
    }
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
      expect(mockedOpenrouter.updateApiKey).toHaveBeenCalledWith(
        HASH,
        {
          name: 'Renamed key',
          disabled: true,
        },
        expect.anything()
      )
    );
    await waitFor(() => expect(result.queryByText('Unsaved changes')).toBeNull());
  });

  it('preserves a picker-inexpressible cadence on a rename, warns only when dropping it', async () => {
    const result = await renderKey({ limit_reset: 'yearly' });
    // Untouched: the hint carries "yearly" verbatim (the generic caption
    // would assert a policy never set); the warning waits for a touch.
    // Hint queries include hidden elements (AT-hidden natively).
    expect(result.getByText(/reports this cap as resetting yearly/, { hidden: true })).toBeTruthy();
    expect(
      result.queryByText('The cap does not refill automatically.', { hidden: true })
    ).toBeNull();
    expect(result.queryByText(/so saving will set it to no reset period/)).toBeNull();

    await fireEvent.changeText(result.getByLabelText('Name'), 'Renamed key');
    givenApi({ updateApiKey: { ...KEY, name: 'Renamed key', limit_reset: 'yearly' } });
    await fireEvent.press(result.getByLabelText('Save changes'));
    await waitFor(() =>
      expect(mockedOpenrouter.updateApiKey).toHaveBeenCalledWith(
        HASH,
        { name: 'Renamed key' },
        expect.anything()
      )
    );
  });

  it('warns verbatim when the picker would drop the cadence, and sends null for explicit Never', async () => {
    const result = await renderKey({ limit_reset: 'yearly' });
    await fireEvent.press(result.getByLabelText('Never'));
    await waitFor(() =>
      expect(
        result.getByText(
          'The options above cannot express that, so saving will set it to no reset period.'
        )
      ).toBeTruthy()
    );
    // The cadence appears once (the hint), not again in the warning.
    expect(
      result.getAllByText(/reports this cap as resetting yearly/, { hidden: true })
    ).toHaveLength(1);

    // Choosing an expressible cadence instead removes the warning and the drop.
    await fireEvent.press(result.getByLabelText('Daily'));
    expect(result.queryByText(/reports this cap as resetting/, { hidden: true })).toBeNull();

    await fireEvent.press(result.getByLabelText('Never'));
    await fireEvent.changeText(result.getByLabelText('Name'), 'Renamed key');
    givenApi({ updateApiKey: { ...KEY, name: 'Renamed key', limit_reset: null } });
    await fireEvent.press(result.getByLabelText('Save changes'));
    await waitFor(() =>
      expect(mockedOpenrouter.updateApiKey).toHaveBeenCalledWith(
        HASH,
        {
          name: 'Renamed key',
          limit_reset: null,
        },
        expect.anything()
      )
    );
  });

  it('saves explicit Never alone over an unlisted cadence', async () => {
    const result = await renderKey({ limit_reset: 'yearly' });
    await fireEvent.press(result.getByLabelText('Never'));
    await waitFor(() =>
      expect(result.getByText(/so saving will set it to no reset period/)).toBeTruthy()
    );
    // Dirty must come from the wire diff: both picker sides map to 'never'.
    expect(result.getByLabelText('Save changes').props.accessibilityState.disabled).toBe(false);

    givenApi({ updateApiKey: { ...KEY, limit_reset: null } });
    await fireEvent.press(result.getByLabelText('Save changes'));
    await waitFor(() =>
      expect(mockedOpenrouter.updateApiKey).toHaveBeenCalledWith(
        HASH,
        { limit_reset: null },
        expect.anything()
      )
    );
  });

  it('announces when Never would drop an unlisted cadence', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    try {
      const result = await renderKey({ limit_reset: 'yearly' });
      await fireEvent.press(result.getByLabelText('Never'));
      await waitFor(() =>
        expect(spy).toHaveBeenCalledWith(
          'Warning: The options above cannot express that cadence, so saving will set it to no reset period.'
        )
      );
    } finally {
      spy.mockRestore();
    }
  });

  it('syncs untouched fields from a concurrent server change without clobbering the edit', async () => {
    const result = await renderKey();
    await fireEvent.changeText(result.getByLabelText('Name'), 'My rename');

    givenApi({ fetchApiKeys: [{ ...KEY, limit: 30, limit_remaining: 22.5 }] });
    refreshControlOf(result).props.onRefresh();

    await waitFor(() => expect(result.getByLabelText('Cap amount (USD)').props.value).toBe('30'));
    expect(result.getByLabelText('Name').props.value).toBe('My rename');

    givenApi({ updateApiKey: { ...KEY, name: 'My rename', limit: 30, limit_remaining: 22.5 } });
    await fireEvent.press(result.getByLabelText('Save changes'));
    await waitFor(() =>
      expect(mockedOpenrouter.updateApiKey).toHaveBeenCalledWith(
        HASH,
        { name: 'My rename' },
        expect.anything()
      )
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

    // Deleted elsewhere: the refresh 404s over the retained success.
    (mockedOpenrouter.fetchApiKey as jest.Mock).mockRejectedValueOnce(
      new ApiError({ kind: 'not_found', message: 'No such key.' })
    );
    refreshControlOf(result).props.onRefresh();

    await waitFor(() => expect(result.getByText('Key not found')).toBeTruthy(), { timeout: 4000 });
    expect(result.queryByText('Edit')).toBeNull();
  });

  it('renders Key not found — not the retained ghost — when the list failed with no data and a refresh 404s', async () => {
    // List errored with no data: `data` stays undefined while settled, so
    // the early-404 guard must not key on data presence alone.
    givenCredential('management');
    givenApi({ fetchApiKey: KEY });
    givenApiFailure(
      'fetchApiKeys',
      new ApiError({ kind: 'unknown', message: 'The key list could not be loaded.' })
    );
    setSearchParams({ hash: HASH });
    const result = await renderScreen(<KeyDetailScreen />);
    await waitFor(() => expect(result.getByText('Edit')).toBeTruthy());

    // Deleted elsewhere: refresh 404s (list fails again, still no data).
    (mockedOpenrouter.fetchApiKey as jest.Mock).mockRejectedValueOnce(
      new ApiError({ kind: 'not_found', message: 'No such key.' })
    );
    refreshControlOf(result).props.onRefresh();

    await waitFor(() => expect(result.getByText('Key not found')).toBeTruthy(), { timeout: 4000 });
    expect(result.queryByText('Edit')).toBeNull();
  });
});

describe('error precedence when the reads fail', () => {
  it('shows the per-hash server error — not Key not found — when the settled-empty list misses and the detail 500s, and retry re-reads both', async () => {
    // A settled-empty list only proves beyond-page; the per-hash failure
    // is a failed look, never a "not found" verdict (only a 404 earns that).
    givenCredential('management');
    givenApi({ fetchApiKeys: [] });
    givenApiFailure(
      'fetchApiKey',
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    setSearchParams({ hash: HASH });
    const result = await renderScreen(<KeyDetailScreen />);

    await waitFor(() =>
      expect(result.getByText('OpenRouter returned a server error.')).toBeTruthy()
    );
    expect(result.queryByText('Key not found')).toBeNull();
    expect(result.queryByText('Edit')).toBeNull();

    // Neither read answered: one press re-asks both reads.
    (mockedOpenrouter.fetchApiKeys as jest.Mock).mockClear();
    (mockedOpenrouter.fetchApiKey as jest.Mock).mockClear();
    givenApi({ fetchApiKeys: [], fetchApiKey: KEY });
    await fireEvent.press(result.getByLabelText('Try again'));

    await waitFor(() => expect(result.getByText('Edit')).toBeTruthy());
    expect(mockedOpenrouter.fetchApiKeys).toHaveBeenCalled();
    expect(mockedOpenrouter.fetchApiKey).toHaveBeenCalled();
  });

  it('prefers the per-hash failure over the list failure when both reads fail', async () => {
    // The per-hash read is the authority on this key: its failure wins.
    givenCredential('management');
    givenApiFailure(
      'fetchApiKeys',
      new ApiError({ kind: 'unknown', message: 'The key list could not be loaded.' })
    );
    givenApiFailure(
      'fetchApiKey',
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    setSearchParams({ hash: HASH });
    const result = await renderScreen(<KeyDetailScreen />);

    await waitFor(() =>
      expect(result.getByText('OpenRouter returned a server error.')).toBeTruthy()
    );
    expect(result.queryByText('The key list could not be loaded.')).toBeNull();
    expect(result.queryByText('Key not found')).toBeNull();
    expect(mockedOpenrouter.fetchApiKey).toHaveBeenCalled();
  });

  it('shows the list error alone when the per-hash read cannot run, and retry re-reads through settleOrPaused', async () => {
    // Implausible hash: the per-hash read never ran, so only the list
    // failure shows (never dressed as a not-found verdict).
    givenCredential('management');
    givenApi({ fetchApiKey: KEY });
    givenApiFailure(
      'fetchApiKeys',
      new ApiError({ kind: 'unknown', message: 'The key list could not be loaded.' })
    );
    setSearchParams({ hash: '..' });
    const result = await renderScreen(<KeyDetailScreen />);

    await waitFor(() => expect(result.getByText('The key list could not be loaded.')).toBeTruthy());
    expect(mockedOpenrouter.fetchApiKey).not.toHaveBeenCalled();
    expect(result.queryByText('Key not found')).toBeNull();

    // Only the list re-reads: a list-matched record needs no per-hash
    // call, and '..' must never reach GET /keys/{hash} with the credential.
    (mockedOpenrouter.fetchApiKeys as jest.Mock).mockClear();
    (mockedOpenrouter.fetchApiKey as jest.Mock).mockClear();
    givenApi({ fetchApiKeys: [{ ...KEY, hash: '..' }], fetchApiKey: KEY });
    await fireEvent.press(result.getByLabelText('Try again'));

    await waitFor(() => expect(result.getByText('Edit')).toBeTruthy());
    expect(mockedOpenrouter.fetchApiKeys).toHaveBeenCalled();
    expect(mockedOpenrouter.fetchApiKey).not.toHaveBeenCalled();
  });
});

describe('connected-key cross-check', () => {
  it('does not treat a same-label inference key as the connected management credential', async () => {
    const result = await renderKey({ label: CONNECTED_LABEL, is_management_key: false });
    expect(result.queryByText('This looks like the key this app is connected with')).toBeNull();

    await openDeleteSheet(result);
    expect(
      result.queryByLabelText('I understand this may sign the app out if this is the connected key')
    ).toBeNull();
    expect(result.getByLabelText('Delete permanently').props.accessibilityState.disabled).toBe(
      false
    );
  });
});

describe('credential swap clears confirmation state', () => {
  it('closes the delete sheet and its acknowledgement when the credential swaps', async () => {
    const result = await renderKey({ label: CONNECTED_LABEL, is_management_key: true });

    await openDeleteSheet(result);
    await acknowledgeSignOut(result);

    // Credential swaps (epoch bump) while the sheet state still lives here.
    await act(async () => {
      useCredentialStore.setState({
        epoch: 42,
        status: 'connected',
        profile: { label: 'sk-or-v1-other…other', tier: 'management', userId: 'user_2' },
      });
    });

    await waitFor(() => expect(result.getByText('Edit')).toBeTruthy());
    // No resurrected sheet over the reconnected record.
    expect(result.queryByText('Delete permanently')).toBeNull();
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
    // Probe: the stored credential now answers 401 (really the connected key).
    givenApiFailure(
      'fetchKeyInfo',
      new ApiError({ kind: 'unauthorized', message: 'No such key.' })
    );
    const result = await renderKey({ label: CONNECTED_LABEL, is_management_key: true });

    await openDeleteSheet(result);
    await acknowledgeSignOut(result);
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

    await openDeleteSheet(result);
    await acknowledgeSignOut(result);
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
      givenApiFailure(
        'fetchKeyInfo',
        new ApiError({ kind: 'unauthorized', message: 'No such key.' })
      );
      const result = await renderKey({ label: CONNECTED_LABEL, is_management_key: true });

      await openDeleteSheet(result);
      await acknowledgeSignOut(result);
      await fireEvent.press(result.getByText('Delete permanently'));

      // One combined announcement: a second say() would clobber the first.
      const combined =
        'Key deleted. You have been signed out. The copied key could not be cleared from the clipboard.';
      await waitFor(() => expect(spy).toHaveBeenCalledWith(combined));
      expect(spy).not.toHaveBeenCalledWith('Key deleted. You have been signed out.');
      await waitFor(() => expect(routerMock.back).toHaveBeenCalled());
      // Announced before the navigation it precedes.
      const errorCall = spy.mock.calls.findIndex(([message]) => message === combined);
      expect(spy.mock.invocationCallOrder[errorCall]).toBeLessThan(
        (routerMock.back as jest.Mock).mock.invocationCallOrder[0] as number
      );
    } finally {
      useCredentialStore.setState({ disconnect: originalDisconnect });
      spy.mockRestore();
    }
  });

  it('does not announce signed-out when the disconnect cannot clear the credential', async () => {
    const spy = spyAnnounce();
    const originalDisconnect = useCredentialStore.getState().disconnect;
    useCredentialStore.setState({
      disconnect: async () => {
        useCredentialStore.setState({
          status: 'connected',
          error: new ApiError({
            kind: 'unknown',
            message: 'The keychain could not be cleared.',
          }),
        });
        return false;
      },
    });
    try {
      givenApi({ deleteApiKey: { deleted: true } });
      givenApiFailure(
        'fetchKeyInfo',
        new ApiError({ kind: 'unauthorized', message: 'No such key.' })
      );
      const result = await renderKey({ label: CONNECTED_LABEL, is_management_key: true });

      await openDeleteSheet(result);
      await acknowledgeSignOut(result);
      await fireEvent.press(result.getByText('Delete permanently'));

      // Still stored and still on screen: only the store error, never signed-out.
      await waitFor(() => expect(spy).toHaveBeenCalledWith('The keychain could not be cleared.'));
      expect(spy).not.toHaveBeenCalledWith('Key deleted. You have been signed out.');
      expect(routerMock.back).not.toHaveBeenCalled();
    } finally {
      useCredentialStore.setState({ disconnect: originalDisconnect });
      spy.mockRestore();
    }
  });

  it('stays connected when the probe proves a same-label different key was deleted', async () => {
    const spy = spyAnnounce();
    try {
      givenApi({ deleteApiKey: { deleted: true }, fetchKeyInfo: { label: CONNECTED_LABEL } });
      const result = await renderKey({ label: CONNECTED_LABEL, is_management_key: true });

      await openDeleteSheet(result);
      await acknowledgeSignOut(result);
      await fireEvent.press(result.getByText('Delete permanently'));

      // Credential still answers GET /key: a different same-label key.
      await waitFor(() =>
        expect(spy).toHaveBeenCalledWith(
          'Key deleted. This app is still connected with a different key that shares the same label.'
        )
      );
      expect(spy).not.toHaveBeenCalledWith('Key deleted. You have been signed out.');
      expect(useCredentialStore.getState().status).toBe('connected');
      await waitFor(() => expect(routerMock.back).toHaveBeenCalled());
    } finally {
      spy.mockRestore();
    }
  });

  it('takes the same completion path when the DELETE converged to not_found', async () => {
    const spy = spyAnnounce();
    givenApi({ deleteApiKey: { deleted: true } });
    const result = await renderKey();
    givenApiFailure('deleteApiKey', new ApiError({ kind: 'not_found', message: 'No such key.' }));

    await openDeleteSheet(result);
    await fireEvent.press(result.getByText('Delete permanently'));

    await waitFor(() => expect(spy).toHaveBeenCalledWith('Key deleted.'));
    await waitFor(() => expect(routerMock.back).toHaveBeenCalled());
    expect(result.queryByText('Delete permanently')).toBeNull();
    spy.mockRestore();
  });
});

describe('disabling the connected key warns before Save', () => {
  it('shows the sign-out warning, adjusts the toggle detail, and never announces a plain Saved', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    try {
      const result = await renderKey({ label: CONNECTED_LABEL, is_management_key: true });

      // No plain "Reversible." for the connected key (cannot re-enable it).
      // The switch's accessible name carries label + detail.
      expect(
        result.queryByRole('switch', { name: /without deleting it\. Reversible\./ })
      ).toBeNull();
      expect(result.getByRole('switch', { name: /cannot re-enable it/ })).toBeTruthy();

      await fireEvent.press(result.getByRole('switch', { name: /Disabled/ }));
      await waitFor(() =>
        expect(result.getByText('Disabling this key may sign the app out')).toBeTruthy()
      );
      // Scoped to the connected case (false-match could toggle back on).
      expect(spy).toHaveBeenCalledWith(
        'Warning: Disabling this key looks like it would sign the app out. If it is the connected key, this app cannot re-enable it — re-enabling then requires openrouter.ai or another management key.'
      );
      // Inside its accessible group: queried as hidden.
      expect(
        result.getByText(/this app cannot re-enable the key with the disabled secret/, {
          hidden: true,
        })
      ).toBeTruthy();

      givenApi({
        updateApiKey: { ...KEY, label: CONNECTED_LABEL, is_management_key: true, disabled: true },
      });
      await fireEvent.press(result.getByLabelText('Save changes'));
      await waitFor(() =>
        expect(spy).toHaveBeenCalledWith(
          'Saved. This key is disabled. If it is the key this app is connected with, this app can no longer load Management screens with it, and re-enabling it then requires openrouter.ai or another management key.'
        )
      );
      expect(spy).not.toHaveBeenCalledWith('Saved. OpenRouter applied the change to this key.');
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps the reversible detail and plain Saved for a non-connected key', async () => {
    const result = await renderKey();
    expect(result.getByRole('switch', { name: /without deleting it\. Reversible\./ })).toBeTruthy();
    await fireEvent.press(result.getByRole('switch', { name: /Disabled/ }));
    expect(result.queryByText('Disabling this key may sign the app out')).toBeNull();
  });
});

describe('form copy parity with create', () => {
  it('gives the Name field the create hint and placeholder, not its own label repeated', async () => {
    const result = await renderKey();
    const nameField = result.getByLabelText('Name');
    expect(nameField.props.placeholder).toBe('What this key is for');
    expect(
      result.getByText('A short description of what this key is used for', { hidden: true })
    ).toBeTruthy();
  });

  it('states the reset caption once — under the picker, not again in the cap hint', async () => {
    const result = await renderKey();
    expect(
      result.getByText('OpenRouter rejects requests once the cap is reached.', { hidden: true })
    ).toBeTruthy();
    expect(result.getAllByText('How often the cap refills to its full amount.')).toHaveLength(1);
  });

  it('hints that Save applies your changes, not all four fields', async () => {
    const result = await renderKey();
    await fireEvent.changeText(result.getByLabelText('Name'), 'Renamed runner');
    await waitFor(() =>
      expect(result.getByLabelText('Save changes').props.accessibilityHint).toBe(
        'Applies your changes to this key'
      )
    );
  });
});

describe('disabled notice on an expired key', () => {
  it('does not promise re-enabling restores access when the key has also expired', async () => {
    const result = await renderKey({ disabled: true, expires_at: '2020-01-01T00:00:00.000Z' });
    expect(result.getByText(/Re-enabling it alone will not restore access/)).toBeTruthy();
    expect(result.queryByText(/restores access immediately/)).toBeNull();
  });

  it('still promises immediate restore for a disabled, unexpired key', async () => {
    const result = await renderKey({ disabled: true });
    expect(result.getByText(/Re-enabling it restores access immediately/)).toBeTruthy();
  });
});

describe('key type fact tri-state', () => {
  it('reads an unreported is_management_key as Not reported, never Inference key', async () => {
    const result = await renderKey({ is_management_key: null });
    expect(result.getByText('Not reported')).toBeTruthy();
    expect(result.queryByText('Inference key')).toBeNull();
    expect(result.queryByText('Management key')).toBeNull();
  });
});

describe('delete sheet danger hierarchy', () => {
  it('keeps one danger slab for the connected key and demotes clients-fail to a caption', async () => {
    const result = await renderKey({ label: CONNECTED_LABEL, is_management_key: true });
    await openDeleteSheet(result);

    // Connected notice is the danger slab; clients-fail is a plain caption.
    expect(result.queryByText('Every client using this key will start failing')).toBeNull();
    expect(
      result.getByText(/Every client using this key will start failing\. The key is invalid/)
    ).toBeTruthy();
  });

  it('keeps the clients-fail danger notice when the key is not connected', async () => {
    const result = await renderKey();
    await openDeleteSheet(result);
    expect(result.getByText('Every client using this key will start failing')).toBeTruthy();
  });
});

describe('unsaved-changes announcement', () => {
  it('announces Unsaved changes once on the clean-to-dirty edge, never per keystroke', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    try {
      const result = await renderKey();
      spy.mockClear();

      await fireEvent.changeText(result.getByLabelText('Name'), 'R');
      await waitFor(() => expect(spy).toHaveBeenCalledWith('Unsaved changes'));
      const afterFirst = spy.mock.calls.filter((c) => c[0] === 'Unsaved changes').length;

      await fireEvent.changeText(result.getByLabelText('Name'), 'Re');
      await fireEvent.changeText(result.getByLabelText('Name'), 'Renamed');
      expect(spy.mock.calls.filter((c) => c[0] === 'Unsaved changes')).toHaveLength(afterFirst);
      expect(afterFirst).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('beyond-page cold open never flashes the no-hash verdict', () => {
  it('shows the skeleton — not “no hash to look up” — while the per-hash read is pending', async () => {
    let resolveDetail: (value: unknown) => void = () => {};
    givenCredential('management');
    givenApi({ fetchApiKeys: [] });
    (mockedOpenrouter.fetchApiKey as jest.Mock).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDetail = resolve as (value: unknown) => void;
        })
    );
    setSearchParams({ hash: HASH });
    const result = await renderScreen(<KeyDetailScreen />);

    // List settled empty, per-hash read in flight: skeleton, never the
    // false no-hash verdict. Wait for the fetch itself before resolving.
    await waitFor(() => expect(mockedOpenrouter.fetchApiKey).toHaveBeenCalled());
    await waitFor(() => expect(result.queryAllByLabelText('Loading').length).toBeGreaterThan(0));
    expect(result.queryByText(/This screen has no hash to look up/)).toBeNull();
    expect(result.queryByText('Key not found')).toBeNull();

    resolveDetail(KEY);
    await waitFor(() => expect(result.getByText('Edit')).toBeTruthy());
  });
});

describe('unreported disabled state', () => {
  it('wears no green Active chip and keeps the uncapped serving claim conditional', async () => {
    const result = await renderKey({ disabled: null, limit: null, limit_remaining: null });

    // `disabled` is softBool-nullish: unreported must not read as enabled.
    expect(result.queryByText('Active')).toBeNull();
    expect(
      result.getByText(/^If this key is enabled and unexpired, OpenRouter will keep serving/)
    ).toBeTruthy();
    expect(result.queryByText(/^OpenRouter will keep serving requests/)).toBeNull();
    expect(result.getByText(/would be able to spend your entire balance/)).toBeTruthy();
  });

  it('shows Active only when the server reported enabled', async () => {
    const reported = await renderKey({ disabled: false });
    expect(reported.getAllByText('Active')).toHaveLength(1);
  });
});

describe('below-the-fold sections defer past the push transition', () => {
  it('mounts usage/facts/danger only after interactions drain', async () => {
    const held: Parameters<typeof InteractionManager.runAfterInteractions>[0][] = [];
    const spy = jest
      .spyOn(InteractionManager, 'runAfterInteractions')
      .mockImplementation((task) => {
        held.push(task);
        return { cancel: jest.fn() } as unknown as ReturnType<
          typeof InteractionManager.runAfterInteractions
        >;
      });
    try {
      givenCredential('management');
      givenApi({ fetchApiKeys: [KEY], fetchApiKey: KEY });
      setSearchParams({ hash: HASH });
      const result = await renderScreen(<KeyDetailScreen />);
      await waitFor(() => expect(result.getByText('Edit')).toBeTruthy());

      // Strip + form mounted; below-fold sections have not.
      expect(result.queryByText('Usage by window')).toBeNull();
      expect(result.queryByText('Danger zone')).toBeNull();
      expect(result.queryByText('Delete CI runner')).toBeNull();

      await act(async () => {
        for (const task of held.splice(0)) {
          if (typeof task === 'function') task();
        }
      });

      await waitFor(() => expect(result.getByText('Usage by window')).toBeTruthy());
      expect(result.getByText('Danger zone')).toBeTruthy();
      expect(result.getByText('Delete CI runner')).toBeTruthy();
    } finally {
      spy.mockRestore();
    }
  });
});

describe('post-delete probe busy state', () => {
  it('keeps the sheet open and single-flight while the credential probe is in flight', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    try {
      const result = await renderKey({ label: CONNECTED_LABEL, is_management_key: true });

      givenApi({ deleteApiKey: { deleted: true } });
      let resolveProbe: (value: unknown) => void = () => {};
      (mockedOpenrouter.fetchKeyInfo as jest.Mock).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveProbe = resolve as (value: unknown) => void;
          })
      );

      await openDeleteSheet(result);
      await acknowledgeSignOut(result);
      await fireEvent.press(result.getByText('Delete permanently'));
      await waitFor(() => expect(mockedOpenrouter.fetchKeyInfo).toHaveBeenCalled());

      // DELETE settled, probe still out: sheet open, Keep disabled,
      // Delete busy, scrim dead. (Waited on busy: one commit lands neither.)
      await waitFor(() =>
        expect(result.getByLabelText('Delete permanently').props.accessibilityState.busy).toBe(true)
      );
      await waitFor(() =>
        expect(result.getByLabelText('Keep the key').props.accessibilityState.disabled).toBe(true)
      );
      await fireEvent.press(
        result.getByTestId('delete-key-sheet-scrim', { includeHiddenElements: true })
      );
      expect(result.getByLabelText('Delete permanently')).toBeTruthy();

      // Single flight: a second confirm cannot re-fire the DELETE.
      (mockedOpenrouter.deleteApiKey as jest.Mock).mockClear();
      await fireEvent.press(result.getByLabelText('Delete permanently'));
      expect(mockedOpenrouter.deleteApiKey).not.toHaveBeenCalled();

      // Same-label different key: session survives, sheet closes, we pop.
      resolveProbe({ label: CONNECTED_LABEL });
      await waitFor(() =>
        expect(spy).toHaveBeenCalledWith(
          'Key deleted. This app is still connected with a different key that shares the same label.'
        )
      );
      await waitFor(() => expect(routerMock.back).toHaveBeenCalled());
    } finally {
      spy.mockRestore();
    }
  });
});

describe('credential swap settles mutation and form state', () => {
  it('resets a save that fails after the swap instead of showing the old account’s error', async () => {
    const result = await renderKey();
    await fireEvent.changeText(result.getByLabelText('Name'), 'Renamed runner');

    let rejectSave: (error: unknown) => void = () => {};
    (mockedOpenrouter.updateApiKey as jest.Mock).mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectSave = reject as (error: unknown) => void;
        })
    );
    await fireEvent.press(result.getByLabelText('Save changes'));
    await waitFor(() => expect(mockedOpenrouter.updateApiKey).toHaveBeenCalled());

    // Swap mid-save: the reset is deferred to settle, not skipped.
    await act(async () => {
      useCredentialStore.setState({
        epoch: 42,
        status: 'connected',
        profile: { label: 'sk-or-v1-other…other', tier: 'management', userId: 'user_2' },
      });
    });
    await act(async () => {
      rejectSave(
        new ApiError({ kind: 'unauthorized', message: 'The old credential was rejected.' })
      );
    });

    // React Query notifies on a timer: let the rejection and the deferred
    // reset both land before asserting, or a loaded runner checks "no error"
    // before the error has even rendered.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await waitFor(() => expect(result.getByLabelText('Name')).toBeTruthy());
    await waitFor(() => expect(result.queryByText('The old credential was rejected.')).toBeNull());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(result.queryByText('The old credential was rejected.')).toBeNull();
  });

  it('clears the Saved banner and pre-disconnect form edits on credential swap', async () => {
    const result = await renderKey();
    givenApi({ updateApiKey: { ...KEY, name: 'Renamed runner' } });
    await fireEvent.changeText(result.getByLabelText('Name'), 'Renamed runner');
    await fireEvent.press(result.getByLabelText('Save changes'));
    await waitFor(() =>
      expect(result.getByText('Saved. OpenRouter applied the change to this key.')).toBeTruthy()
    );

    await fireEvent.changeText(result.getByLabelText('Name'), 'Pre-disconnect edit');
    await act(async () => {
      useCredentialStore.setState({
        epoch: 42,
        status: 'connected',
        profile: { label: 'sk-or-v1-other…other', tier: 'management', userId: 'user_2' },
      });
    });

    // No resurrected edits, unsaved state, or Saved banner.
    await waitFor(() => expect(result.getByLabelText('Name').props.value).toBe('CI runner'));
    expect(
      String(result.getByTestId('saved-confirmation', { hidden: true }).props.children ?? '')
    ).toBe('');
    expect(result.queryByText('Unsaved changes')).toBeNull();
    expect(result.getByLabelText('Save changes').props.accessibilityState.disabled).toBe(true);
  });
});

describe('Retry-After scoping to the answering authority', () => {
  it('does not let a dead list 429 block pull-to-refresh once the per-hash read answered', async () => {
    givenCredential('management');
    givenApiFailure(
      'fetchApiKeys',
      new ApiError({
        kind: 'server',
        message: 'The key list is busy.',
        retryAfterUntil: Date.now() + 3_600_000,
      })
    );
    givenApi({ fetchApiKey: KEY });
    setSearchParams({ hash: HASH });
    const result = await renderScreen(<KeyDetailScreen />);
    await waitFor(() => expect(result.getByText('Edit')).toBeTruthy());

    (mockedOpenrouter.fetchApiKeys as jest.Mock).mockClear();
    (mockedOpenrouter.fetchApiKey as jest.Mock).mockClear();
    const refreshControl = refreshControlOf(result);
    // The pull control is not disabled by the non-authoritative list wait…
    expect(refreshControl.props.enabled).not.toBe(false);
    refreshControl.props.onRefresh();
    // …and the refresh refetches the authority (per-hash) alone.
    await waitFor(() => expect(mockedOpenrouter.fetchApiKey).toHaveBeenCalled());
    expect(mockedOpenrouter.fetchApiKeys).not.toHaveBeenCalled();
  });

  it('lets Try again retry the detail read behind a retained list 429', async () => {
    givenCredential('management');
    givenApiFailure(
      'fetchApiKeys',
      new ApiError({
        kind: 'server',
        message: 'The key list is busy.',
        retryAfterUntil: Date.now() + 3_600_000,
      })
    );
    givenApiFailure(
      'fetchApiKey',
      new ApiError({ kind: 'server', message: 'OpenRouter is busy.' })
    );
    setSearchParams({ hash: HASH });
    const result = await renderScreen(<KeyDetailScreen />);
    await waitFor(() => expect(result.getByText('OpenRouter is busy.')).toBeTruthy());

    (mockedOpenrouter.fetchApiKey as jest.Mock).mockClear();
    await fireEvent.press(result.getByLabelText('Try again'));
    await waitFor(() => expect(mockedOpenrouter.fetchApiKey).toHaveBeenCalled());
  });
});

describe('skeleton pull-to-refresh', () => {
  it('offers pull-to-refresh on the credential-pending skeleton', async () => {
    givenCredential('management');
    givenApi({ fetchApiKeys: [KEY], fetchApiKey: KEY });
    setSearchParams({ hash: HASH });
    const result = await renderScreen(<KeyDetailScreen />, { tier: 'management', hydrated: false });

    expect(result.queryAllByLabelText('Loading').length).toBeGreaterThan(0);
    const refreshControl = result.getByTestId('key-detail-screen').props.refreshControl as
      React.ReactElement<{ onRefresh: () => void }> | undefined;
    expect(refreshControl?.props.onRefresh).toBeInstanceOf(Function);
  });

  it('offers pull-to-refresh on the online data-loading skeleton and settles its latch', async () => {
    let resolveList: (value: unknown) => void = () => {};
    givenCredential('management');
    givenApi({ fetchApiKeys: [KEY], fetchApiKey: KEY });
    (mockedOpenrouter.fetchApiKeys as jest.Mock).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveList = resolve as (value: unknown) => void;
        })
    );
    setSearchParams({ hash: HASH });
    const result = await renderScreen(<KeyDetailScreen />);
    await waitFor(() => expect(result.queryAllByLabelText('Loading').length).toBeGreaterThan(0));

    const refreshControl = result.getByTestId('key-detail-screen').props.refreshControl as
      React.ReactElement<{ onRefresh: () => void }> | undefined;
    expect(refreshControl?.props.onRefresh).toBeInstanceOf(Function);

    resolveList([KEY]);
    await waitFor(() => expect(result.getByText('Edit')).toBeTruthy());
  });
});

describe('in-place route-hash change', () => {
  it('closes the delete sheet and clears the acknowledgement for the new key', async () => {
    const otherHash = 'b'.repeat(64);
    // Manual render so the same instance can rerender with a changed
    // route param (in-place reuse a fresh mount cannot model).
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 0 } },
    });
    registerHarnessQueryClient(client);
    // Factory, not a reused element (identical rerender would bail out).
    const makeUi = () => (
      <SafeAreaProvider
        initialMetrics={{
          frame: { x: 0, y: 0, width: 390, height: 844 },
          insets: { top: 47, left: 0, right: 0, bottom: 34 },
        }}
      >
        <QueryClientProvider client={client}>
          <ThemeProvider>
            <KeyDetailScreen />
          </ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>
    );
    givenCredential('management');
    givenApi({
      fetchApiKeys: [{ ...KEY, label: CONNECTED_LABEL, is_management_key: true }],
      fetchApiKey: { ...KEY, label: CONNECTED_LABEL, is_management_key: true },
    });
    setSearchParams({ hash: HASH });
    const result = await render(makeUi());
    await waitFor(() => expect(result.getByText('Edit')).toBeTruthy());
    await waitFor(() => expect(result.getByText('Usage by window')).toBeTruthy());

    await openDeleteSheet(result);
    await acknowledgeSignOut(result);
    expect(result.getByLabelText('Delete permanently').props.accessibilityState.disabled).toBe(
      false
    );

    const otherKey = {
      ...KEY,
      hash: otherHash,
      name: 'Other key',
      label: CONNECTED_LABEL,
      is_management_key: true,
    };
    givenApi({ fetchApiKeys: [otherKey], fetchApiKey: otherKey });
    setSearchParams({ hash: otherHash });
    await result.rerender(makeUi());

    await waitFor(() => expect(result.getAllByText('Other key').length).toBeGreaterThan(0));
    // No resurrected sheet over the newly addressed key…
    expect(result.queryByText('Delete permanently')).toBeNull();
    // …and reopening its own delete sheet starts un-acknowledged.
    await openDeleteSheet(result, 'Delete Other key');
    expect(result.getByLabelText('Delete permanently').props.accessibilityState.disabled).toBe(
      true
    );
  });
});

describe('Where it went: the spend breakdown for one key', () => {
  const OTHER_HASH = 'b'.repeat(64);
  const DAY = 86_400_000;
  type Input = Parameters<typeof mockedOpenrouter.queryAnalytics>[0];
  type Response = Awaited<ReturnType<typeof mockedOpenrouter.queryAnalytics>>;
  type Row = Record<string, string | number>;

  const reply = (rows: Row[], warnings?: string[]) =>
    ({
      data: {
        data: rows,
        metadata: { row_count: rows.length, truncated: false, query_time_ms: 1 },
        warnings,
      },
    }) as unknown as Response;

  /** A bucket inside every completed-day window. */
  const yesterday = () => new Date((Math.floor(Date.now() / DAY) - 1) * DAY).toISOString();
  const seriesRows = (spend = 3.5, requests = 12): Row[] => [
    { date__day: yesterday(), total_usage: spend, request_count: requests },
  ];
  const MODEL_ROWS: Row[] = [{ model: 'openai/gpt-5', total_usage: 2.25, request_count: 9 }];

  const isModels = (input: Input) => input.dimensions !== undefined;
  const analyticsCalls = () => mockedOpenrouter.queryAnalytics.mock.calls.map(([input]) => input);
  const filterFor = (hash: string) => [{ field: 'api_key_id', operator: 'eq', value: hash }];

  function givenBreakdown(
    series: () => Promise<Response> = async () => reply(seriesRows()),
    models: () => Promise<Response> = async () => reply(MODEL_ROWS)
  ) {
    mockedOpenrouter.queryAnalytics.mockImplementation((input) =>
      isModels(input) ? models() : series()
    );
  }

  const never = () => new Promise<Response>(() => {});
  const failure = (retryAfterMs?: number) => async (): Promise<Response> => {
    throw new ApiError({ kind: 'server', message: 'Analytics is down.', retryAfterMs });
  };

  function holdBelowFold() {
    const held: Parameters<typeof InteractionManager.runAfterInteractions>[0][] = [];
    const spy = jest
      .spyOn(InteractionManager, 'runAfterInteractions')
      .mockImplementation((task) => {
        held.push(task);
        return { cancel: jest.fn() } as unknown as ReturnType<
          typeof InteractionManager.runAfterInteractions
        >;
      });
    const release = () =>
      act(async () => {
        for (const task of held.splice(0)) {
          if (typeof task === 'function') task();
        }
      });
    return { spy, release };
  }

  function expectNoFigures(result: Awaited<ReturnType<typeof renderScreen>>) {
    expect(result.queryByText(/\$3\.50 total/)).toBeNull();
    expect(result.queryByText('$2.25')).toBeNull();
    expect(result.queryByText('openai/gpt-5')).toBeNull();
  }

  it('asks for this key only, and nothing before the below-the-fold delay ends', async () => {
    const { spy, release } = holdBelowFold();
    try {
      givenCredential('management');
      givenApi({ fetchApiKeys: [KEY], fetchApiKey: KEY });
      givenBreakdown();
      setSearchParams({ hash: HASH });
      const result = await renderScreen(<KeyDetailScreen />);
      await waitFor(() => expect(result.getByText('Edit')).toBeTruthy());
      expect(mockedOpenrouter.queryAnalytics).not.toHaveBeenCalled();

      await release();
      await waitFor(() => expect(result.getByText('$3.50 total · 12 requests')).toBeTruthy());

      expect(result.getByText('openai/gpt-5')).toBeTruthy();
      expect(result.getByText('$2.25')).toBeTruthy();
      expect(result.getByText('9 requests')).toBeTruthy();
      expect(
        result.getByText('Previous 7 completed days. Today is not included; 24H covers it.')
      ).toBeTruthy();
      expect(textIndex(result, 'Usage by window')).toBeLessThan(textIndex(result, 'Where it went'));
      expect(textIndex(result, 'Where it went')).toBeLessThan(textIndex(result, 'Key'));

      const calls = analyticsCalls();
      expect(calls).toHaveLength(2);
      const series = calls.find((input) => !isModels(input))!;
      const models = calls.find(isModels)!;
      expect(series.filters).toEqual(filterFor(HASH));
      expect(models.filters).toEqual(filterFor(HASH));
      expect(series.metrics).toEqual(['total_usage', 'request_count']);
      expect(series.granularity).toBe('day');
      expect(models.metrics).toEqual(['total_usage', 'request_count']);
      expect(models.dimensions).toEqual(['model']);
      expect(models.granularity).toBeUndefined();
      expect(models.orderBy).toEqual({ field: 'total_usage', direction: 'desc' });
      expect(models.limit).toBe(7);
      expect(models.timeRange).toEqual(series.timeRange);
      // The hash is never on screen.
      walkTree(result.toJSON(), (node) => {
        if (typeof node === 'string') expect(node).not.toContain(HASH);
      });
    } finally {
      spy.mockRestore();
    }
  });

  it.each(['series', 'models'])(
    'shows no figures when only the %s response carries a warning',
    async (warned) => {
      const warnings = [`Could not resolve ${HASH}`];
      givenBreakdown(
        async () => reply(seriesRows(), warned === 'series' ? warnings : []),
        async () => reply(MODEL_ROWS, warned === 'models' ? warnings : [])
      );
      const result = await renderKey();

      await waitFor(() =>
        expect(result.getByText('Breakdown unavailable for this key')).toBeTruthy()
      );
      expectNoFigures(result);
      expect(result.queryByText(/Could not resolve/)).toBeNull();
      expect(result.getByText('30D')).toBeTruthy();
    }
  );

  it('holds one half back until the other has answered', async () => {
    givenBreakdown(async () => reply(seriesRows()), never);
    const result = await renderKey();

    await waitFor(() => expect(analyticsCalls()).toHaveLength(2));
    await act(async () => {});
    expectNoFigures(result);
  });

  it('shows nothing of the previous key after an in-place hash change', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    registerHarnessQueryClient(client);
    const makeUi = () => (
      <SafeAreaProvider
        initialMetrics={{
          frame: { x: 0, y: 0, width: 390, height: 844 },
          insets: { top: 47, left: 0, right: 0, bottom: 34 },
        }}
      >
        <QueryClientProvider client={client}>
          <ThemeProvider>
            <KeyDetailScreen />
          </ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>
    );
    givenCredential('management');
    givenApi({ fetchApiKeys: [KEY, { ...KEY, hash: OTHER_HASH, name: 'Other key' }] });
    givenBreakdown();
    setSearchParams({ hash: HASH });
    const result = await render(makeUi());
    await waitFor(() => expect(result.getByText('openai/gpt-5')).toBeTruthy());

    mockedOpenrouter.queryAnalytics.mockClear();
    givenBreakdown(never, never);
    setSearchParams({ hash: OTHER_HASH });
    await result.rerender(makeUi());

    await waitFor(() => expect(analyticsCalls()).toHaveLength(2));
    expectNoFigures(result);
    for (const input of analyticsCalls()) expect(input.filters).toEqual(filterFor(OTHER_HASH));
  });

  it('never shows the old window under a new range', async () => {
    givenBreakdown();
    const result = await renderKey();
    await waitFor(() => expect(result.getByText('openai/gpt-5')).toBeTruthy());

    mockedOpenrouter.queryAnalytics.mockClear();
    let answer: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      answer = resolve;
    });
    givenBreakdown(
      () => gate.then(() => reply(seriesRows(8, 20))),
      () => gate.then(() => reply(MODEL_ROWS))
    );
    await fireEvent.press(result.getByText('30D'));

    expectNoFigures(result);
    expect(
      result.getByText('Previous 30 completed days. Today is not included; 24H covers it.')
    ).toBeTruthy();
    await act(async () => answer());
    await waitFor(() => expect(result.getByText('$8.00 total · 20 requests')).toBeTruthy());
    const [first] = analyticsCalls();
    const { start, end } = first!.timeRange!;
    expect(Date.parse(end) - Date.parse(start)).toBe(30 * DAY);
  });

  it('keeps a failed breakdown to itself: the key can still be disabled', async () => {
    givenBreakdown(failure(), failure());
    const result = await renderKey();
    await waitFor(() => expect(result.getByText('Analytics is down.')).toBeTruthy());
    expect(result.getAllByText('Analytics is down.')).toHaveLength(1);

    givenApi({ updateApiKey: { ...KEY, disabled: true } });
    await fireEvent.press(result.getByRole('switch', { name: /Disabled/ }));
    await fireEvent.press(result.getByText('Save changes'));

    await waitFor(() => expect(lastSubmittedUpdate()).toBeTruthy());
    expect(lastSubmittedUpdate().slice(0, 2)).toEqual([HASH, { disabled: true }]);
    await waitFor(() =>
      expect(result.getByText('Saved. OpenRouter applied the change to this key.')).toBeTruthy()
    );
  });

  it('shows the half that loaded and retries the half that failed', async () => {
    givenBreakdown(undefined, failure());
    const result = await renderKey();
    await waitFor(() => expect(result.getByText('Analytics is down.')).toBeTruthy());
    expect(result.getByText('$3.50 total · 12 requests')).toBeTruthy();

    givenBreakdown();
    await fireEvent.press(result.getByLabelText('Retry spend breakdown'));
    await waitFor(() => expect(result.getByText('openai/gpt-5')).toBeTruthy());
  });

  it('holds Retry for the length of a Retry-After wait', async () => {
    givenBreakdown(failure(60_000), failure(60_000));
    const result = await renderKey();
    await waitFor(() => expect(result.getByText('Analytics is down.')).toBeTruthy());

    mockedOpenrouter.queryAnalytics.mockClear();
    await fireEvent.press(result.getByText(/Try again in/));
    expect(mockedOpenrouter.queryAnalytics).not.toHaveBeenCalled();
  });

  it('keeps the figures and says so when a refresh fails', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    registerHarnessQueryClient(client);
    givenCredential('management');
    givenApi({ fetchApiKeys: [KEY], fetchApiKey: KEY });
    givenBreakdown();
    setSearchParams({ hash: HASH });
    const result = await render(
      <SafeAreaProvider
        initialMetrics={{
          frame: { x: 0, y: 0, width: 390, height: 844 },
          insets: { top: 47, left: 0, right: 0, bottom: 34 },
        }}
      >
        <QueryClientProvider client={client}>
          <ThemeProvider>
            <KeyDetailScreen />
          </ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>
    );
    await waitFor(() => expect(result.getByText('openai/gpt-5')).toBeTruthy());

    givenBreakdown(failure(), failure());
    await act(async () => {
      await client.refetchQueries({ queryKey: ['analytics'] });
    });

    await waitFor(() => expect(result.getByText("Couldn't refresh this breakdown")).toBeTruthy());
    expect(result.getByText('$3.50 total · 12 requests')).toBeTruthy();
    expect(result.getByText('openai/gpt-5')).toBeTruthy();
  });

  it('says it is offline inside the section', async () => {
    const { spy, release } = holdBelowFold();
    try {
      givenCredential('management');
      givenApi({ fetchApiKeys: [KEY], fetchApiKey: KEY });
      givenBreakdown();
      setSearchParams({ hash: HASH });
      const result = await renderScreen(<KeyDetailScreen />);
      await waitFor(() => expect(result.getByText('Edit')).toBeTruthy());

      await act(async () => onlineManager.setOnline(false));
      await release();

      await waitFor(() => expect(result.getByText('You are offline.')).toBeTruthy());
      expect(result.getByText('Usage by window')).toBeTruthy();
      expect(result.getByText('Save changes')).toBeTruthy();
      expect(mockedOpenrouter.queryAnalytics).not.toHaveBeenCalled();
    } finally {
      await act(async () => onlineManager.setOnline(true));
      spy.mockRestore();
    }
  });

  it('has one empty state for a key with no activity', async () => {
    givenBreakdown(
      async () => reply([]),
      async () => reply([])
    );
    const result = await renderKey();
    await waitFor(() => expect(result.getByText('No activity in this window')).toBeTruthy());
    expect(result.queryByText('No models recorded')).toBeNull();
  });

  it('shows request counts for free requests rather than calling it no activity', async () => {
    givenBreakdown(
      async () => reply(seriesRows(0, 4)),
      async () => reply([{ model: 'openai/gpt-5', total_usage: 0, request_count: 4 }])
    );
    const result = await renderKey();
    await waitFor(() => expect(result.getByText('No spend in this window')).toBeTruthy());
    expect(result.getByText('4 requests, $0.00 spend.')).toBeTruthy();
    expect(result.getByText('4 requests')).toBeTruthy();
    expect(result.queryByText('No activity in this window')).toBeNull();
  });

  it('does not print unreported spend as $0', async () => {
    givenBreakdown(
      async () => reply([{ date__day: yesterday(), request_count: 4 }]),
      async () => reply([{ model: 'openai/gpt-5', request_count: 4 }])
    );
    const result = await renderKey();
    await waitFor(() => expect(result.getByText('Spend was not reported')).toBeTruthy());
    expect(result.getByText('Spend not reported · 4 requests')).toBeTruthy();
    expect(result.getByText('—')).toBeTruthy();
  });

  const twoDaysAgo = () => new Date((Math.floor(Date.now() / DAY) - 2) * DAY).toISOString();
  const partlyReported = (spend: number) => async () =>
    reply([
      { date__day: yesterday(), total_usage: spend, request_count: 2 },
      { date__day: twoDaysAgo(), request_count: 50 },
    ]);

  it('does not call a window $0 when part of its spend was not reported', async () => {
    givenBreakdown(partlyReported(0), async () =>
      reply([{ model: 'openai/gpt-5', request_count: 52 }])
    );
    const result = await renderKey();

    await waitFor(() => expect(result.getByText('Spend was not fully reported')).toBeTruthy());
    expect(
      result.getByText(
        '52 requests. Spend was not reported for part of this window. The reported part is $0.00.'
      )
    ).toBeTruthy();
    expect(result.queryByText('No spend in this window')).toBeNull();
    expect(result.queryByText(/\$0\.00 spend/)).toBeNull();
  });

  it('does not present a partly reported total as complete', async () => {
    givenBreakdown(partlyReported(3));
    const result = await renderKey();

    await waitFor(() => expect(result.getByText('$3.00 reported · 52 requests')).toBeTruthy());
    expect(
      result.getByText('Spend was not reported for part of this window. The total is incomplete.')
    ).toBeTruthy();
    expect(result.queryByText(/\$3\.00 total/)).toBeNull();
    expect(
      result.getByLabelText(
        'Spend over time for this key. $3.00 reported. Spend was not reported for part of this window.'
      )
    ).toBeTruthy();

    // Stepping back from the peak lands on the day with no spend figure.
    await fireEvent(result.getByLabelText('Spend chart'), 'accessibilityAction', {
      nativeEvent: { actionName: 'decrement' },
    });
    expect(result.getByLabelText('Spend chart').props.accessibilityValue.text).toMatch(/: —$/);
  });

  it('draws refunds, and says when there are more models than it lists', async () => {
    givenBreakdown(
      async () => reply(seriesRows(-2, 7)),
      async () =>
        reply(
          Array.from({ length: 7 }, (_, i) => ({
            model: `vendor/model-${i}`,
            total_usage: -i - 1,
            request_count: 1,
          }))
        )
    );
    const result = await renderKey();
    await waitFor(() => expect(result.getByText(/total · 7 requests/)).toBeTruthy());
    expect(result.getByText('vendor/model-5')).toBeTruthy();
    expect(result.queryByText('vendor/model-6')).toBeNull();
    expect(result.getByText('Only 6 models are listed. This key used more.')).toBeTruthy();
  });

  it('opens a model once per double tap, and leaves an unnamed row inert', async () => {
    givenBreakdown(undefined, async () =>
      reply([...MODEL_ROWS, { total_usage: 1, request_count: 3 }])
    );
    const result = await renderKey();
    await waitFor(() => expect(result.getByText('openai/gpt-5')).toBeTruthy());

    await fireEvent.press(result.getByText('Model not reported'));
    expect(routerMock.push).not.toHaveBeenCalled();
    await fireEvent.press(result.getByText('openai/gpt-5'));
    await fireEvent.press(result.getByText('openai/gpt-5'));
    expect(routerMock.push).toHaveBeenCalledTimes(1);
    expect(routerMock.push).toHaveBeenCalledWith({
      pathname: '/model/[id]',
      params: { id: 'openai/gpt-5' },
    });
  });
});
