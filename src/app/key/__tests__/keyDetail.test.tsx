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
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { AccessibilityInfo, InteractionManager, Linking, Platform, StyleSheet } from 'react-native';

const mockUseIsFocused = jest.fn(() => true);
// Every options object handed to Stack.Screen, in render order, so a test can
// pin object identity across keystrokes (the memoized-title fix).
const mockStackScreenOptions: ({ title?: string } | undefined)[] = [];

type BeforeRemoveHandler = (event: {
  preventDefault: () => void;
  data: { action: unknown };
}) => void;

let mockBeforeRemoveHandler: BeforeRemoveHandler | null = null;
// The fresh preventDefault spy handed to the handler on dispatch re-entry,
// exposed so a test can assert the re-entry was NOT prevented.
let mockDispatchPreventDefault: jest.Mock | null = null;

const mockNavigation = {
  addListener: jest.fn((_event: string, handler: BeforeRemoveHandler) => {
    mockBeforeRemoveHandler = handler;
    return () => {
      if (mockBeforeRemoveHandler === handler) mockBeforeRemoveHandler = null;
    };
  }),
  // Re-invoke the registered beforeRemove handler with the dispatched
  // action, as real navigation does: the discard path's allow-once flag is
  // only exercised by that re-entry actually passing through the listener,
  // and a bare jest.fn() left it (and the double-tap guard) dead in tests.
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
  // The below-the-fold sections mount behind the deferred latch (they must
  // not ride the push transition), so "settled" for these tests includes
  // the latch having fired — otherwise every facts/danger assertion below
  // would race the InteractionManager drain.
  await waitFor(() => expect(result.getByText('Usage by window')).toBeTruthy());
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
    // field carries the value). The name appears exactly once: as the
    // visually-hidden heading naming this key (the native Stack title is
    // not a heading-rotor stop), never as a duplicated body row.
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

    // The top notice carries the warning; the inline caption under the
    // still-selected "No limit" must not repeat it.
    expect(result.getByText('This key has no spend cap')).toBeTruthy();
    expect(result.queryByText('This key can spend the entire balance')).toBeNull();
    // The notice spells out the concrete consequence in plain words —
    // never the abstract "largest blast radius on the account".
    expect(result.getByText(/can spend your entire balance/)).toBeTruthy();
    expect(result.queryByText(/blast radius/)).toBeNull();

    // Once the user chooses No limit this session, the inline warning is
    // the only place the choice itself is warned about, so it appears —
    // in the create screen's icon + accessible-group treatment.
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
    // The connected notice says nothing about the missing cap, so the
    // inline warning under "No limit" is not a duplicate here.
    expect(result.getByText('This key can spend the entire balance')).toBeTruthy();
  });

  it('does not promise requests keep being served for a disabled or expired uncapped key', async () => {
    const disabled = await renderKey({ limit: null, limit_remaining: null, disabled: true });
    expect(
      disabled.getByText(/^If this key is enabled and unexpired, OpenRouter will keep serving/)
    ).toBeTruthy();
    expect(disabled.queryByText(/^OpenRouter will keep serving requests/)).toBeNull();
    // The balance sentence is prospective for a key that can currently spend
    // nothing — never the unconditional present-tense claim beside the
    // Disabled chip.
    expect(disabled.getByText(/would be able to spend your entire balance/)).toBeTruthy();
    expect(disabled.queryByText(/An uncapped key can spend your entire balance/)).toBeNull();

    // The inline warning under the selector (shown once the user re-selects
    // "No limit") carries the same conditional claim — never the
    // unconditional "can spend the entire balance" beside a Disabled chip.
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

    // Serving certainly stops at expiry, long before the balance runs out —
    // the notice must say so instead of promising "until the balance".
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

    // One fact, one severity: the Expired chip is danger red, so the Expiry
    // fact value must wear danger too — not the softer warning amber it
    // shared with expiring-soon. (The Created row formats to the same
    // string, so the danger match is found among all matches.)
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

    // The title derives from the server record, so typing must not mint a
    // fresh options literal per keystroke (expo-router would dispatch
    // setOptions + a native header update every render).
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

    // A label-only key is the common case: the field opens empty and must
    // not greet the reader with a red (and screen-reader-announced) error
    // for a field they have not touched.
    expect(result.queryByText('A key needs a name.', { hidden: true })).toBeNull();
    // …while Save stays gated by the internal validation + dirty state.
    expect(result.getByLabelText('Save changes').props.accessibilityState.disabled).toBe(true);

    // The title's promise, actually exercised: typing a name and clearing
    // it back to the (empty) server value is an edit to a key that never
    // had a name — no error appears and nothing is dirty. (The wedge this
    // pins against: touched-and-empty blocked Save forever, even for an
    // unrelated Disabled toggle — see the urgent-save pin below.)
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
    const calls = (mockedOpenrouter.updateApiKey as jest.Mock).mock.calls;
    const submitted = calls[calls.length - 1]?.[1] as { name?: string };
    expect(submitted.name).toBe('x'.repeat(256));
    expect(submitted.name).toHaveLength(256);
  });

  it('caps by code points at an astral boundary, never submitting a lone surrogate', async () => {
    const ASTRAL = '\u{1F600}';
    const result = await renderKey();
    const field = result.getByLabelText('Name');

    // 255 ASCII + one astral char = 256 code points in 257 UTF-16 units:
    // a unit-based slice(0, 256) would split the pair into a lone high
    // surrogate, which JSON escapes and the server stores as U+FFFD.
    await fireEvent.changeText(field, 'a'.repeat(255) + ASTRAL);
    givenApi({ updateApiKey: { ...KEY, name: 'x'.repeat(255) } });
    await fireEvent.press(result.getByLabelText('Save changes'));

    await waitFor(() => expect(mockedOpenrouter.updateApiKey).toHaveBeenCalled());
    const calls = (mockedOpenrouter.updateApiKey as jest.Mock).mock.calls;
    const submitted = calls[calls.length - 1]?.[1] as { name?: string };
    // The harness field truncates by UTF-16 units under maxLength, so the
    // submitted name is either the whole astral char at code point 256 or
    // the 255 ASCII chars with the split pair dropped by the submit cap —
    // either way within 256 code points and free of lone surrogates.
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
    // The key is beyond the held list page, so the record on screen came from
    // useApiKey — the query a list-only refresh used to skip (keys-models#7).
    // With the detail answered and the key known to be outside the list, the
    // list observer is switched off for the session, and pull-to-refresh
    // refetches the authority alone instead of re-reading up to 100 list rows
    // that cannot change this screen.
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

    const scroller = result.getByTestId('key-detail-screen');
    const refreshControl = scroller.props.refreshControl as React.ReactElement<{
      onRefresh: () => void;
      enabled: boolean;
    }>;
    refreshControl.props.onRefresh();
    await waitFor(() => expect(mockedOpenrouter.fetchApiKeys).toHaveBeenCalledTimes(1));
    // The retained error's deadline reaches the Screen: the pull control
    // renders disabled instead of inviting a pull the handler would refuse.
    await waitFor(() =>
      expect(
        (
          result.getByTestId('key-detail-screen').props.refreshControl as React.ReactElement<{
            enabled: boolean;
          }>
        ).props.enabled
      ).toBe(false)
    );

    const gatedScroller = result.getByTestId('key-detail-screen');
    (
      gatedScroller.props.refreshControl as React.ReactElement<{ onRefresh: () => void }>
    ).props.onRefresh();
    expect(mockedOpenrouter.fetchApiKeys).toHaveBeenCalledTimes(1);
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
      result.getByLabelText('I understand this may sign the app out if this is the connected key')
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

describe('delete sheet usage sentence', () => {
  const CREATED = formatTimestamp(KEY.created_at);
  const TAIL = 'Usage history stays on the account; only the key itself is removed.';

  async function openDelete(overrides: KeyOverrides) {
    const result = await renderKey(overrides);
    await fireEvent.press(result.getByText('Delete CI runner'));
    await waitFor(() => expect(result.getByText('Delete permanently')).toBeTruthy());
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

    // Keep editing closes the sheet and stays on the screen, still dirty.
    await fireEvent.press(result.getByText('Keep editing'));
    await waitFor(() => expect(result.queryByText('Discard changes to this key?')).toBeNull());
    expect(result.getByText('Unsaved changes')).toBeTruthy();

    // A second back attempt is intercepted again; Discard lets it through.
    mockBeforeRemoveHandler?.({ preventDefault: jest.fn(), data: { action } });
    await waitFor(() => expect(result.getByText('Discard changes to this key?')).toBeTruthy());
    await fireEvent.press(result.getByText('Discard changes'));
    expect(mockNavigation.dispatch).toHaveBeenCalledWith(action);
    expect(mockNavigation.dispatch).toHaveBeenCalledTimes(1);

    // The mock dispatch re-entered the REAL handler with the stored action:
    // the allow-once flag let it through unprevented — that re-entry is the
    // only path that actually pops in production.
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
    // '.' survives encodeURIComponent and path-normalises; the route param
    // is untrusted, so anything outside a conservative charset/length must
    // not reach GET /keys/{hash} — or a query key — at all.
    setSearchParams({ hash: '..' });

    const result = await renderScreen(<KeyDetailScreen />);

    await waitFor(() => expect(result.getByText('Key not found')).toBeTruthy());
    expect(mockedOpenrouter.fetchApiKey).not.toHaveBeenCalled();
    // The copy claims only that the *identifier* was not looked up — the
    // list read above still ran and settled the branch.
    expect(result.getByText(/identifier itself was not looked up/)).toBeTruthy();
    expect(result.queryByText('Edit')).toBeNull();
  });
});

describe('unnamed key: dirtying elsewhere saves without inventing a name', () => {
  it('saves a Disabled toggle for a never-named key, sending no name', async () => {
    const result = await renderKey({ name: null });
    expect(result.queryByText('A key needs a name.', { hidden: true })).toBeNull();

    await fireEvent.press(result.getByRole('switch', { name: /Disabled/ }));
    // Untouched-empty is not an error: the wire omits an untouched name, so
    // requiring one here would block disabling a leaked unnamed key — the
    // most urgent save — behind inventing a name.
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
      // A fetch paused offline is NOT busy: the shared latch resolves
      // instantly against a dead network (`settleOrPaused`), and painting
      // a spinner for it misreads as "working". The paused term disables
      // the retry instead — disabled without the spinner (the ErrorState
      // paused contract the pending branch now passes through).
      const retryState = result.getByLabelText('Try again').props.accessibilityState;
      expect(retryState.disabled).toBe(true);
      expect(retryState.busy).not.toBe(true);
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

  it('uses one skeleton geometry for the credential-pending and data-loading branches', async () => {
    // Heights of every skeleton block in the tree, in render order. The two
    // loading branches previously rendered different block sets (the
    // credential one carried a trailing line the other lacked), so the
    // layout visibly dropped a line when the credential resolved.
    const skeletonHeights = (result: Awaited<ReturnType<typeof renderScreen>>): number[] => {
      const heights: number[] = [];
      const collect = (node: unknown): void => {
        if (Array.isArray(node)) {
          node.forEach(collect);
          return;
        }
        if (node && typeof node === 'object') {
          const record = node as { props?: { style?: unknown }; children?: unknown };
          const style = record.props?.style;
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
          collect(record.children);
        }
      };
      collect(result.toJSON());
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

    // The settled retryable shape the vault leaves behind: hydrated, still
    // 'checking', no profile, error retained. `useCredentialPending` also
    // reports this shape as pending, so this screen must key its retry
    // branch off the raw triple *ahead* of the pending skeleton — the shape
    // the previous pin missed by leaving `hydrated: false` (and a profile)
    // in place.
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
    await waitFor(() =>
      expect(
        (
          result.getByTestId('key-detail-screen').props.refreshControl as React.ReactElement<{
            onRefresh: () => void;
          }>
        ).props.onRefresh
      ).toBeTruthy()
    );

    (
      result.getByTestId('key-detail-screen').props.refreshControl as React.ReactElement<{
        onRefresh: () => void;
      }>
    ).props.onRefresh();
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
    // Mirrors the Keys tab pin: the root must not subscribe to the volatile
    // `isRevalidating` flag (nor the error object) — the checking+error
    // child owns those, so a settled detail renders zero times per probe.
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
    // Let the deferred below-the-fold latch fire before zeroing the counter:
    // its reveal commit is a legitimate mount commit, not a probe commit.
    await waitFor(() => expect(profiled.getByText('Usage by window')).toBeTruthy());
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
    // The subtitle glosses BYOK in place: spend billed to your own
    // provider keys, counted toward (or not) this key's cap.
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
    // AT-hidden while empty, so queried as a hidden element (cf. line 945).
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
    // `displayName` falls back to the label, so the nav title / sr heading
    // already states it; the caption under the chips must not say it again.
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
    // The harness has no DOM; stub the singleton's document (the
    // States.test / keys.test pattern) so the web path can actually write.
    // Installed only around the press: with a document present, web
    // feature-detects elsewhere in the tree during render.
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
      // No screen-local region: a second one would double-speak on web,
      // and the native path is never also called there.
      expect(result.queryByTestId('key-detail-live-region')).toBeNull();
      expect(announceSpy).not.toHaveBeenCalled();

      // An identical repeat re-announces: the singleton alternates a
      // trailing suffix so the region value still changes in browsers.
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
    // The caption row is hidden from assistive tech (the track carries the
    // one progressbar stop), so it is queried as a hidden element.
    expect(result.getByText('$7.50 of $20.00', { hidden: true })).toBeTruthy();
    expect(result.getByText('$12.50 remaining')).toBeTruthy();
    expect(result.queryByText(/of the cap used/)).toBeNull();
  });

  it('clamps a negative limit_remaining to $0.00 remaining beside the full meter', async () => {
    // In-flight overshoot: the server reports -$5 against a $20 cap. The
    // meter/caption clamp to the cap; the remaining line must agree —
    // never "-$5.00 remaining" under a full meter.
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
    // No `limit_remaining`, so no remaining line can be derived — but
    // reported usage still yields a fraction, and the meter caption above
    // already states "$7.50 of $20.00". A second "… of the cap used" line
    // below the track only restates it, so none is rendered (and the
    // spend is reported, so "Spend unreported" is wrong here too).
    const result = await renderKey({ limit_remaining: null });
    expect(result.getByText('$7.50 of $20.00', { hidden: true })).toBeTruthy();
    expect(result.queryByText(/of the cap used/)).toBeNull();
    expect(result.queryByText(/remaining/)).toBeNull();
    expect(result.queryByText('Spend unreported')).toBeNull();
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

    await fireEvent.press(result.getByText('Delete CI runner'));
    await waitFor(() => expect(result.getByText('Delete permanently')).toBeTruthy());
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

      // Every control is inert while the write is in flight, so nothing can
      // be edited and then silently clobbered by the success resync.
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
      // The danger zone is inert too: confirming a delete mid-PATCH would
      // let the late save resurrect the deleted cache entry. (The optimistic
      // rename has already rewritten the record, hence the new name.)
      expect(result.getByLabelText('Delete Renamed runner').props.accessibilityState.disabled).toBe(
        true
      );
      await fireEvent.press(result.getByLabelText('Delete Renamed runner'));
      expect(result.queryByText('Delete permanently')).toBeNull();

      await fireEvent.press(result.getByLabelText('No limit'));
      expect(result.getByLabelText('Cap it').props.accessibilityState.selected).toBe(true);

      // Back is held with a Saving announcement instead of the discard sheet:
      // popping now would announce "Saved" over whatever screen is on top.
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
    // Untouched, the picker reads Never over the server's "yearly": the cap
    // hint carries the cadence verbatim instead of the generic
    // "does not refill automatically" caption (which would assert a policy
    // the server never set), and the saving-strips-it warning stays off
    // until the user actually touches Never.
    // The cap hint is AT-hidden natively (the input's composed hint carries
    // it), so hint queries include hidden elements.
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
    // The verbatim cadence appears once (in the cap hint above), not again
    // as the warning's first sentence.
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
    // Never alone is a change: both sides of the picker comparison map to
    // 'never', so dirty must come from the wire diff — otherwise the
    // announced consequence is uncommittable without an unrelated edit.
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

  it('renders Key not found — not the retained ghost — when the list failed with no data and a refresh 404s', async () => {
    // The nastier half of the ghost residual: the list never produced data
    // (it errored), so `query.data` stays undefined while `isError` settles
    // it. Keying the early-404 guard on data-presence alone ignored the
    // per-hash 404 here and kept rendering the retained record as a live,
    // editable form for a deleted key.
    givenCredential('management');
    givenApi({ fetchApiKey: KEY });
    givenApiFailure(
      'fetchApiKeys',
      new ApiError({ kind: 'unknown', message: 'The key list could not be loaded.' })
    );
    setSearchParams({ hash: HASH });
    const result = await renderScreen(<KeyDetailScreen />);
    await waitFor(() => expect(result.getByText('Edit')).toBeTruthy());

    // Deleted elsewhere: the refresh's per-hash read 404s (the list fails
    // again too, still with no data).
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

describe('error precedence when the reads fail (#22)', () => {
  it('shows the per-hash server error — not Key not found — when the settled-empty list misses and the detail 500s, and retry re-reads both', async () => {
    // A settled-empty list only proves the key is beyond the held page; the
    // per-hash read is the authority on the key itself. Its non-404 failure
    // is a failure to look, so the screen must say so (the server error),
    // never "Key not found" — a verdict only a 404 can earn.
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

    // Neither read has answered: the retry latch goes through
    // settleOrPaused with BOTH refetches, so one press re-asks the list and
    // the per-hash route instead of betting on whichever failed last.
    (mockedOpenrouter.fetchApiKeys as jest.Mock).mockClear();
    (mockedOpenrouter.fetchApiKey as jest.Mock).mockClear();
    givenApi({ fetchApiKeys: [], fetchApiKey: KEY });
    await fireEvent.press(result.getByLabelText('Try again'));

    await waitFor(() => expect(result.getByText('Edit')).toBeTruthy());
    expect(mockedOpenrouter.fetchApiKeys).toHaveBeenCalled();
    expect(mockedOpenrouter.fetchApiKey).toHaveBeenCalled();
  });

  it('prefers the per-hash failure over the list failure when both reads fail', async () => {
    // The detail branch precedes the list-error branch: the per-hash read is
    // the authority on this key, so its failure is the one the user sees
    // (and retries) — the list error must not mask it.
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
    // An implausible route hash never fires the per-hash read, so the list
    // error is the only failure to show: a failed lookup must not be dressed
    // up as the implausible-hash "Key not found" verdict below it either.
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

    // The shared retry latch re-reads through settleOrPaused. `refetch()`
    // ignores `enabled:false`, so the per-hash task stays gated on the
    // implausible hash here: only the list is re-read, and the recovered
    // list (carrying the key under the route string) renders the form —
    // a list-matched record needs no per-hash call, and '..' must never
    // reach GET /keys/{encodeURIComponent(hash)} with the credential.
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

    await fireEvent.press(result.getByText('Delete CI runner'));
    await waitFor(() => expect(result.getByText('Delete permanently')).toBeTruthy());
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

    await fireEvent.press(result.getByText('Delete CI runner'));
    await waitFor(() => expect(result.getByText('Delete permanently')).toBeTruthy());
    await fireEvent.press(
      result.getByLabelText('I understand this may sign the app out if this is the connected key')
    );

    // Foreground verify rejects the old credential; a different key connects
    // (epoch bump) while the sheet state still lives in this component.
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
    // The post-delete probe: the stored credential now answers 401, proving
    // the deleted key really was the connected one.
    givenApiFailure(
      'fetchKeyInfo',
      new ApiError({ kind: 'unauthorized', message: 'No such key.' })
    );
    const result = await renderKey({ label: CONNECTED_LABEL, is_management_key: true });

    await fireEvent.press(result.getByText('Delete CI runner'));
    await waitFor(() => expect(result.getByText('Delete permanently')).toBeTruthy());
    await fireEvent.press(
      result.getByLabelText('I understand this may sign the app out if this is the connected key')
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
      result.getByLabelText('I understand this may sign the app out if this is the connected key')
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
      givenApiFailure(
        'fetchKeyInfo',
        new ApiError({ kind: 'unauthorized', message: 'No such key.' })
      );
      const result = await renderKey({ label: CONNECTED_LABEL, is_management_key: true });

      await fireEvent.press(result.getByText('Delete CI runner'));
      await waitFor(() => expect(result.getByText('Delete permanently')).toBeTruthy());
      await fireEvent.press(
        result.getByLabelText('I understand this may sign the app out if this is the connected key')
      );
      await fireEvent.press(result.getByText('Delete permanently'));

      // One combined announcement: a second say() in the same turn would
      // clobber the signed-out fact before it is ever heard.
      const combined =
        'Key deleted. You have been signed out. The copied key could not be cleared from the clipboard.';
      await waitFor(() => expect(spy).toHaveBeenCalledWith(combined));
      expect(spy).not.toHaveBeenCalledWith('Key deleted. You have been signed out.');
      await waitFor(() => expect(routerMock.back).toHaveBeenCalled());
      // The error is announced before the navigation it precedes, so it is
      // not swallowed by leaving this screen.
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

      await fireEvent.press(result.getByText('Delete CI runner'));
      await waitFor(() => expect(result.getByText('Delete permanently')).toBeTruthy());
      await fireEvent.press(
        result.getByLabelText('I understand this may sign the app out if this is the connected key')
      );
      await fireEvent.press(result.getByText('Delete permanently'));

      // The dead credential is still stored and the just-deleted key is
      // still on screen: the signed-out claim must never have been made,
      // only the store error, and the screen stays put.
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

      await fireEvent.press(result.getByText('Delete CI runner'));
      await waitFor(() => expect(result.getByText('Delete permanently')).toBeTruthy());
      await fireEvent.press(
        result.getByLabelText('I understand this may sign the app out if this is the connected key')
      );
      await fireEvent.press(result.getByText('Delete permanently'));

      // The stored credential still answers GET /key, so it is a different
      // key sharing the label: the session survives and says so.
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

    await fireEvent.press(result.getByText('Delete CI runner'));
    await waitFor(() => expect(result.getByText('Delete permanently')).toBeTruthy());
    await fireEvent.press(result.getByText('Delete permanently'));

    await waitFor(() => expect(spy).toHaveBeenCalledWith('Key deleted.'));
    await waitFor(() => expect(routerMock.back).toHaveBeenCalled());
    expect(result.queryByText('Delete permanently')).toBeNull();
    spy.mockRestore();
  });
});

describe('disabling the connected key warns before Save (#0)', () => {
  it('shows the sign-out warning, adjusts the toggle detail, and never announces a plain Saved', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    try {
      const result = await renderKey({ label: CONNECTED_LABEL, is_management_key: true });

      // The toggle detail no longer claims a plain "Reversible." for the
      // connected key — this app cannot re-enable it with the disabled
      // secret. (The detail text is AT-hidden inside the row; the switch's
      // accessible name carries label + detail, which is what is pinned.)
      expect(
        result.queryByRole('switch', { name: /without deleting it\. Reversible\./ })
      ).toBeNull();
      expect(result.getByRole('switch', { name: /cannot re-enable it/ })).toBeTruthy();

      await fireEvent.press(result.getByRole('switch', { name: /Disabled/ }));
      await waitFor(() =>
        expect(result.getByText('Disabling this key may sign the app out')).toBeTruthy()
      );
      // The toggle announcement scopes its recovery claim to the connected
      // case: in the false-match case the connected credential in this same
      // form could simply toggle back on.
      expect(spy).toHaveBeenCalledWith(
        'Warning: Disabling this key looks like it would sign the app out. If it is the connected key, this app cannot re-enable it — re-enabling then requires openrouter.ai or another management key.'
      );
      // The Notice body sits inside its accessible group, so it is queried
      // as a hidden element.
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

describe('form copy parity with create (#5/#6/#9)', () => {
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

describe('disabled notice on an expired key (#8)', () => {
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

describe('key type fact tri-state (#10)', () => {
  it('reads an unreported is_management_key as Not reported, never Inference key', async () => {
    const result = await renderKey({ is_management_key: null });
    expect(result.getByText('Not reported')).toBeTruthy();
    expect(result.queryByText('Inference key')).toBeNull();
    expect(result.queryByText('Management key')).toBeNull();
  });
});

describe('delete sheet danger hierarchy (#7)', () => {
  it('keeps one danger slab for the connected key and demotes clients-fail to a caption', async () => {
    const result = await renderKey({ label: CONNECTED_LABEL, is_management_key: true });
    await fireEvent.press(result.getByText('Delete CI runner'));
    await waitFor(() => expect(result.getByText('Delete permanently')).toBeTruthy());

    // The connected notice is the sheet's danger slab (the same title also
    // sits on the screen behind the sheet); clients-fail is plain caption
    // text now, not a second identical danger Notice.
    expect(result.queryByText('Every client using this key will start failing')).toBeNull();
    expect(
      result.getByText(/Every client using this key will start failing\. The key is invalid/)
    ).toBeTruthy();
  });

  it('keeps the clients-fail danger notice when the key is not connected', async () => {
    const result = await renderKey();
    await fireEvent.press(result.getByText('Delete CI runner'));
    await waitFor(() => expect(result.getByText('Delete permanently')).toBeTruthy());
    expect(result.getByText('Every client using this key will start failing')).toBeTruthy();
  });
});

describe('unsaved-changes announcement (#13)', () => {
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

describe('beyond-page cold open never flashes the no-hash verdict (#11)', () => {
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

    // The list has settled empty and the (now-enabled) per-hash read is in
    // flight: that is a skeleton, never the false "This screen has no hash"
    // verdict the idle-commit fallthrough used to paint. Wait for the
    // per-hash call itself so the resolver is armed before resolving.
    await waitFor(() => expect(mockedOpenrouter.fetchApiKey).toHaveBeenCalled());
    await waitFor(() => expect(result.queryAllByLabelText('Loading').length).toBeGreaterThan(0));
    expect(result.queryByText(/This screen has no hash to look up/)).toBeNull();
    expect(result.queryByText('Key not found')).toBeNull();

    resolveDetail(KEY);
    await waitFor(() => expect(result.getByText('Edit')).toBeTruthy());
  });
});

/* ------------------------------------------------------------------ */
/* Final-round pins: tri-state disabled, deferred below-fold mount,   */
/* probe busy state, epoch/hash reset completeness, scoped waits.     */
/* ------------------------------------------------------------------ */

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

      // Strip + form mounted in the first commit; the below-fold sections
      // (and the delete path living in the danger zone) have not.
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

      await fireEvent.press(result.getByText('Delete CI runner'));
      await waitFor(() => expect(result.getByText('Delete permanently')).toBeTruthy());
      await fireEvent.press(
        result.getByLabelText('I understand this may sign the app out if this is the connected key')
      );
      await fireEvent.press(result.getByText('Delete permanently'));
      await waitFor(() => expect(mockedOpenrouter.fetchKeyInfo).toHaveBeenCalled());

      // The DELETE has settled but the probe is still out: the sheet stays
      // open, Keep is disabled, Delete is busy, and the scrim is dead. The
      // deleted key's form behind the sheet must not be live and editable.
      // (Waited on the busy state: between the DELETE settling and the
      // probe latch landing there is one commit where the button is
      // momentarily neither pending-queried by label nor busy.)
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

      // The probe proves a same-label different key: session survives,
      // sheet closes, we pop — exactly the previous completion path.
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

    // Credential swaps while the save is in flight: its reset is deferred,
    // not skipped — the settle below must still clear the error.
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

    await waitFor(() => expect(result.getByLabelText('Name')).toBeTruthy());
    await waitFor(() => expect(result.queryByText('The old credential was rejected.')).toBeNull());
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

    // The reconnected record seeds the form afresh: no resurrected edits,
    // no unsaved state, and no Saved banner from the previous session.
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
    const refreshControl = result.getByTestId('key-detail-screen').props
      .refreshControl as React.ReactElement<{ onRefresh: () => void; enabled?: boolean }>;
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
    // Rendered manually (not via renderScreen/renderKey) so the SAME tree —
    // same QueryClient, same component instance — can be rerendered with a
    // changed route param: that in-place instance reuse is the production
    // shape under test (navigate-in-place), which a fresh mount cannot model.
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 0 } },
    });
    registerHarnessQueryClient(client);
    // A factory, not a reused element: rerendering the identical element
    // object lets React bail out without re-rendering (and re-reading the
    // route params) at all.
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

    await fireEvent.press(result.getByText('Delete CI runner'));
    await waitFor(() => expect(result.getByText('Delete permanently')).toBeTruthy());
    await fireEvent.press(
      result.getByLabelText('I understand this may sign the app out if this is the connected key')
    );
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
    await fireEvent.press(result.getByText('Delete Other key'));
    await waitFor(() => expect(result.getByText('Delete permanently')).toBeTruthy());
    expect(result.getByLabelText('Delete permanently').props.accessibilityState.disabled).toBe(
      true
    );
  });
});
