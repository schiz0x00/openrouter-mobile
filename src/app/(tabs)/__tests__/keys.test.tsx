/**
 * Keys tab.
 *
 * The behaviours pinned here are the ones that can lose or leak a credential,
 * plus the list contract the rewrite was for:
 *
 *   - a real `FlatList` whose rows render (the old screen mounted up to 100
 *     cards in a `ScrollView`);
 *   - an uncapped row with no meter track — an empty track reads as a broken
 *     meter and as a capped key at 0%;
 *   - a create form that *cannot* default to uncapped (capped $25 monthly is
 *     preselected, amount visible), with the whole-balance warning attached
 *     to the `No limit` selection instead;
 *   - an expiry preset that reaches the create mutation as a seconds-precise
 *     ISO timestamp;
 *   - a clipboard auto-clear that preserves whatever the user copied since,
 *     and clears only a clipboard still holding the key byte-for-byte.
 */

import { act, fireEvent, userEvent } from '@testing-library/react-native';
import * as Clipboard from 'expo-clipboard';
import * as ScreenCapture from 'expo-screen-capture';
import React from 'react';
import { onlineManager } from '@tanstack/react-query';
import { AccessibilityInfo, Platform, StyleSheet } from 'react-native';

import KeysScreen from '../keys';
import { ScreenChromeProvider } from '../../../components/ui';
import {
  RESET_OPTIONS,
  RESET_TO_API,
  asResetChoice,
  capMeterCaption,
  displayName,
  isKeyCapped,
} from '../../../components/keys/keyForm';
import { summarizeKeyUsage } from '../../../lib/analytics/summary';
import { ApiError } from '../../../lib/api/errors';
import { useCredentialStore } from '../../../state/credential';
import {
  givenApi,
  givenApiFailure,
  mockedOpenrouter,
  renderScreen,
  routerMock,
  waitFor,
} from '../../../testing/screen';

jest.mock('expo-clipboard', () => ({
  setStringAsync: jest.fn(async () => true),
  getStringAsync: jest.fn(async () => ''),
}));

jest.mock('expo-screen-capture', () => ({
  preventScreenCaptureAsync: jest.fn(async () => undefined),
  allowScreenCaptureAsync: jest.fn(async () => undefined),
  // The Sheet `secure` primitive engages app-switcher protection too.
  enableAppSwitcherProtectionAsync: jest.fn(async () => undefined),
  disableAppSwitcherProtectionAsync: jest.fn(async () => undefined),
}));

const clipboard = Clipboard as unknown as {
  setStringAsync: jest.Mock<Promise<boolean>, [string]>;
  getStringAsync: jest.Mock<Promise<string>, []>;
};

const screenCapture = ScreenCapture as unknown as {
  preventScreenCaptureAsync: jest.Mock<Promise<void>, []>;
  allowScreenCaptureAsync: jest.Mock<Promise<void>, []>;
  enableAppSwitcherProtectionAsync: jest.Mock<Promise<void>, []>;
  disableAppSwitcherProtectionAsync: jest.Mock<Promise<void>, []>;
};

function keyFixture(overrides: Record<string, unknown> = {}) {
  return {
    hash: 'hash-alpha',
    name: 'Alpha key',
    label: 'sk-or-v1-alpha…alpha',
    limit: 50,
    limit_remaining: 40,
    limit_reset: 'monthly',
    usage: 10,
    usage_daily: 1,
    usage_weekly: 2,
    usage_monthly: 3,
    byok_usage: 0,
    byok_usage_daily: 0,
    byok_usage_weekly: 0,
    byok_usage_monthly: 0,
    is_management_key: false,
    disabled: false,
    include_byok_in_limit: null,
    expires_at: null,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: null,
    ...overrides,
  };
}

const CREATED_KEY = {
  ...keyFixture({ name: 'Fresh key' }),
  key: 'sk-or-v1-created-secret',
};

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await Promise.resolve();
  }
}

beforeEach(() => {
  clipboard.setStringAsync.mockClear();
  clipboard.setStringAsync.mockResolvedValue(true);
  clipboard.getStringAsync.mockClear();
  clipboard.getStringAsync.mockResolvedValue('');
  screenCapture.preventScreenCaptureAsync.mockClear();
  screenCapture.preventScreenCaptureAsync.mockResolvedValue(undefined);
  screenCapture.allowScreenCaptureAsync.mockClear();
  screenCapture.allowScreenCaptureAsync.mockResolvedValue(undefined);
  screenCapture.enableAppSwitcherProtectionAsync.mockClear();
  screenCapture.enableAppSwitcherProtectionAsync.mockResolvedValue(undefined);
  screenCapture.disableAppSwitcherProtectionAsync.mockClear();
  screenCapture.disableAppSwitcherProtectionAsync.mockResolvedValue(undefined);
});

describe('no key connected', () => {
  it('connects with management intent, because this tab is management-gated whole', async () => {
    const result = await renderScreen(<KeysScreen />, { tier: null });
    expect(
      await result.findByText(
        'Connect an OpenRouter Management key to create, edit and delete API keys.'
      )
    ).toBeTruthy();
    await fireEvent.press(result.getByText('Connect a key'));
    expect(routerMock.push).toHaveBeenCalledWith({
      pathname: '/connect',
      params: { intent: 'management' },
    });
    // Double-tap guard: a second rapid press must not stack a duplicate.
    await fireEvent.press(result.getByText('Connect a key'));
    expect(routerMock.push).toHaveBeenCalledTimes(1);
  });
});

describe('the list', () => {
  it('renders rows in a FlatList, spend-descending', async () => {
    givenApi({
      fetchApiKeys: [
        keyFixture({
          hash: 'hash-low',
          name: 'Low spender',
          usage: 1,
          limit: null,
          limit_remaining: null,
        }),
        keyFixture({ hash: 'hash-high', name: 'High spender', usage: 20 }),
      ],
    });
    const result = await renderScreen(<KeysScreen />);

    await waitFor(() => expect(result.getByText('High spender')).toBeTruthy());
    expect(result.getByTestId('keys-list')).toBeTruthy();
    expect(result.getByText('Low spender')).toBeTruthy();
    // Exactly one meter track: the capped key's (AT-hidden inside its row, so
    // the query opts into hidden elements). The uncapped row has none.
    expect(result.getAllByTestId('progress-track', { includeHiddenElements: true })).toHaveLength(
      1
    );
    expect(result.getByText('$10.00 of $50.00', { hidden: true })).toBeTruthy();
    expect(result.getAllByText('No spend cap').length).toBeGreaterThan(0);
    expect(result.getAllByText(/Uncapped/).length).toBeGreaterThan(0);
  });

  it('hides the meter from AT: no progressbar stop nested inside the row button', async () => {
    givenApi({ fetchApiKeys: [keyFixture({})] });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());

    // Default (AT-traversal) queries must not surface the meter as its own
    // stop: the row button's label already states spend, percent and cap.
    expect(result.queryByRole('progressbar')).toBeNull();
    // The meter still renders, just hidden: an ancestor wrapper carries the
    // hide-descendants props (matching the Display caption pattern).
    const track = result.getByTestId('progress-track', { includeHiddenElements: true });
    let ancestor: unknown = track.parent;
    let found = false;
    while (ancestor && typeof ancestor === 'object') {
      const rec = ancestor as { props?: Record<string, unknown>; parent?: unknown };
      if (
        rec.props?.importantForAccessibility === 'no-hide-descendants' &&
        rec.props?.accessibilityElementsHidden === true
      ) {
        found = true;
      }
      ancestor = rec.parent;
    }
    expect(found).toBe(true);
  });

  it('summarises in one line: counts, spend, uncapped and headroom', async () => {
    givenApi({
      fetchApiKeys: [
        keyFixture({ usage: 10, limit: 50, limit_remaining: 40 }),
        keyFixture({
          hash: 'hash-beta',
          name: 'Beta key',
          usage: 5,
          limit: null,
          limit_remaining: null,
        }),
      ],
    });
    const result = await renderScreen(<KeysScreen />);

    await waitFor(() =>
      expect(result.getByText('2 keys · $15.00 spent · 1 uncapped · $40.00 headroom')).toBeTruthy()
    );
    // One compact warning line, not the bordered card.
    expect(result.getByText('1 key uncapped — set a cap')).toBeTruthy();
    // Fresh data still mounts the freshness note (it owns its own tick, so
    // the age escalates while the tab sits open — the old screen-level
    // clock gate could essentially never become true and was dead code).
    expect(result.getByText(/Updated/)).toBeTruthy();
    // Label-in-name: the toggle's accessible name is the visible text and
    // the action rides in the hint (FreshnessNote).
    expect(result.getByLabelText(/Updated/).props.accessibilityHint).toBe('Show absolute time');
  });

  it('says no spend yet at a genuine $0, and omits headroom it cannot sum honestly', async () => {
    givenApi({
      fetchApiKeys: [
        keyFixture({ usage: 0, limit: 50, limit_remaining: null }),
        keyFixture({
          hash: 'hash-zero2',
          name: 'Zero two',
          usage: 0,
          limit: null,
          limit_remaining: null,
        }),
      ],
    });
    const result = await renderScreen(<KeysScreen />);

    await waitFor(() => expect(result.getByText(/no spend yet/)).toBeTruthy());
    expect(result.queryByText(/\$0\.00 spent/)).toBeNull();
    expect(result.queryByText(/headroom/)).toBeNull();
  });

  it('filters by pill and by search, keeping spend order', async () => {
    givenApi({
      fetchApiKeys: [
        keyFixture({ hash: 'hash-a', name: 'Alpha key', usage: 10 }),
        keyFixture({
          hash: 'hash-b',
          name: 'Beta key',
          usage: 5,
          limit: null,
          limit_remaining: null,
        }),
        keyFixture({ hash: 'hash-c', name: 'Gamma key', usage: 1, disabled: true }),
      ],
    });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());

    await fireEvent.press(result.getByLabelText(/Uncapped, 1 key/));
    expect(result.getByText('Beta key')).toBeTruthy();
    expect(result.queryByText('Alpha key')).toBeNull();

    await fireEvent.press(result.getByLabelText(/Disabled, 1 key/));
    expect(result.getByText('Gamma key')).toBeTruthy();
    expect(result.queryByText('Beta key')).toBeNull();

    await fireEvent.press(result.getByLabelText(/All, 3 keys/));
    expect(result.getByText('Alpha key')).toBeTruthy();

    await userEvent.type(result.getByTestId('keys-search'), 'gamma');
    await waitFor(() => expect(result.getByText('Gamma key')).toBeTruthy());
    expect(result.queryByText('Alpha key')).toBeNull();
  });

  it('announces the settled result count for an applied search', async () => {
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      givenApi({
        fetchApiKeys: [keyFixture({}), keyFixture({ hash: 'hash-b', name: 'Beta key' })],
      });
      const result = await renderScreen(<KeysScreen />);
      await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());

      await userEvent.type(result.getByTestId('keys-search'), 'beta');
      await waitFor(() =>
        expect(announceSpy).toHaveBeenCalledWith(expect.stringMatching(/1 of 2 keys shown/))
      );
    } finally {
      announceSpy.mockRestore();
    }
  });
});

describe('list honesty at the edges', () => {
  it('marks every page-derived figure as a lower bound at 100 rows, and keeps the truncation notice on a failed refetch', async () => {
    const many = Array.from({ length: 100 }, (_, i) =>
      keyFixture({
        hash: `hash-${i}`,
        name: `Key ${i}`,
        usage: 1,
        limit: 50,
        limit_remaining: 40,
      })
    );
    givenApi({ fetchApiKeys: many });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText(/100\+ keys/)).toBeTruthy());
    expect(result.getByText(/\$100\.00\+ spent/)).toBeTruthy();
    expect(result.getByLabelText(/All, 100\+ keys/)).toBeTruthy();
    expect(result.getAllByText(/All · 100\+/).length).toBeGreaterThan(0);
    expect(result.getByText('This may not be every key on the account')).toBeTruthy();

    // A failed refetch retains the loaded page: the figures stay lower
    // bounds (the `100+` markings survive), the truncation notice stays up
    // beside the freshness error, and neither is dropped just because the
    // newest read failed. This is the clause the test name claims — it must
    // actually refetch and fail, or a gate change to `&& !isError` (which
    // kept the notice on first load but dropped it here) passes silently.
    (mockedOpenrouter.fetchApiKeys as jest.Mock).mockRejectedValueOnce(
      new ApiError({ kind: 'server', message: 'Keys exploded on refetch.' })
    );
    const list = result.getByTestId('keys-list');
    const refreshControl = (
      list.props as { refreshControl?: { props: { onRefresh?: () => void } } }
    ).refreshControl;
    expect(typeof refreshControl?.props.onRefresh).toBe('function');
    await act(async () => {
      refreshControl?.props.onRefresh?.();
    });
    await waitFor(() => expect(result.getByText(/Couldn't refresh/)).toBeTruthy());
    expect(mockedOpenrouter.fetchApiKeys).toHaveBeenCalledTimes(2);
    expect(result.getByText(/100\+ keys/)).toBeTruthy();
    expect(result.getByText(/\$100\.00\+ spent/)).toBeTruthy();
    expect(result.getByLabelText(/All, 100\+ keys/)).toBeTruthy();
    expect(result.getByText('This may not be every key on the account')).toBeTruthy();
  });

  it('reports null usage as unreported (never “— spent”), omits the spend total, and sorts it last', async () => {
    givenApi({
      fetchApiKeys: [
        keyFixture({ hash: 'hash-null', name: 'Unknown spender', usage: null }),
        keyFixture({ hash: 'hash-known', name: 'Known spender', usage: 10 }),
      ],
    });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Known spender')).toBeTruthy());
    expect(result.getByLabelText(/Unknown spender, spend unreported/)).toBeTruthy();
    expect(result.queryByLabelText(/— spent/)).toBeNull();
    // The header says nothing about spend rather than summing over a gap.
    expect(result.queryByText(/\$10\.00 spent/)).toBeNull();
    const rows = result.getAllByLabelText(/spender,/);
    expect(rows[0]?.props.accessibilityLabel).toMatch(/Known spender/);
    expect(rows[1]?.props.accessibilityLabel).toMatch(/Unknown spender/);
  });

  it('reads “spend unreported” — never “— of cap” — when a capped key reports neither remaining nor usage', async () => {
    givenApi({
      fetchApiKeys: [
        keyFixture({
          hash: 'hash-nullcap',
          name: 'Unknown cap spender',
          usage: null,
          limit: 50,
          limit_remaining: null,
        }),
      ],
    });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Unknown cap spender')).toBeTruthy());
    // Visible detail and spoken label both state the gap honestly, once.
    expect(result.getByText('spend unreported')).toBeTruthy();
    expect(result.queryByText('— of cap')).toBeNull();
    const label = String(result.getByLabelText(/Unknown cap spender/).props.accessibilityLabel);
    expect(label.split('spend unreported')).toHaveLength(2);
    expect(label).not.toContain('— of a');
  });

  it('breaks spend ties oldest-first, with invalid dates last', async () => {
    givenApi({
      fetchApiKeys: [
        keyFixture({
          hash: 'hash-new',
          name: 'Newer key',
          usage: 5,
          created_at: '2026-03-01T00:00:00Z',
        }),
        keyFixture({ hash: 'hash-bad', name: 'Undated key', usage: 5, created_at: 'not-a-date' }),
        keyFixture({
          hash: 'hash-old',
          name: 'Older key',
          usage: 5,
          created_at: '2026-01-01T00:00:00Z',
        }),
      ],
    });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Older key')).toBeTruthy());
    const labels = result
      .getAllByLabelText(/key,/)
      .map((row) => String(row.props.accessibilityLabel));
    const order = ['Older key', 'Newer key', 'Undated key'].map((name) =>
      labels.findIndex((label) => label.startsWith(name))
    );
    expect(order[0]).toBeLessThan(order[1]!);
    expect(order[1]).toBeLessThan(order[2]!);
  });

  it('excludes disabled keys from headroom and clamps each remaining figure to [0, limit]', async () => {
    givenApi({
      fetchApiKeys: [
        // Over-limit remaining clamps to its $50 cap.
        keyFixture({ hash: 'hash-a', usage: 1, limit: 50, limit_remaining: 999 }),
        // Disabled: contributes nothing, however large its allowance.
        keyFixture({ hash: 'hash-b', usage: 1, limit: 50, limit_remaining: 40, disabled: true }),
        // Negative remaining (in-flight overshoot) contributes $0, not −$5.
        keyFixture({ hash: 'hash-c', usage: 51, limit: 50, limit_remaining: -5 }),
      ],
    });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText(/\$50\.00 headroom/)).toBeTruthy());
    expect(result.queryByText(/\$90\.00 headroom/)).toBeNull();
    expect(result.queryByText(/−\$5\.00 headroom/)).toBeNull();
  });

  it('shows a retryable error instead of a forever-skeleton when the credential probe fails with no profile', async () => {
    givenApi({ fetchApiKeys: [keyFixture({})] });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
    await act(async () => {
      useCredentialStore.setState({
        status: 'checking',
        profile: null,
        error: new ApiError({ kind: 'offline', message: 'You are offline.' }),
      });
    });
    expect(useCredentialStore.getState().status).toBe('checking');
    expect(useCredentialStore.getState().profile).toBeNull();
    expect(useCredentialStore.getState().error?.message).toBe('You are offline.');
    expect(result.queryByText('Key management needs a Management key')).toBeNull();
    expect(result.getByText('You are offline.')).toBeTruthy();
    expect(result.queryByText('Alpha key')).toBeNull();
  });

  it('resets search and filter when the credential epoch changes', async () => {
    givenApi({
      fetchApiKeys: [
        keyFixture({ hash: 'hash-a', name: 'Alpha key' }),
        keyFixture({ hash: 'hash-b', name: 'Beta key', limit: null, limit_remaining: null }),
      ],
    });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
    await fireEvent.press(result.getByLabelText(/Uncapped, 1 key/));
    expect(result.queryByText('Alpha key')).toBeNull();
    await act(async () => {
      useCredentialStore.setState({ epoch: 2 });
    });
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
    expect(result.getByTestId('keys-search').props.value).toBe('');
  });
});

describe('creating a key', () => {
  async function openCreateSheet() {
    givenApi({ fetchApiKeys: [keyFixture({})], createApiKey: CREATED_KEY });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
    await fireEvent.press(result.getByTestId('create-key-button'));
    await result.findByTestId('create-key-name');
    return result;
  }

  it('defaults to capped $25 monthly — an uncapped default is impossible', async () => {
    const result = await openCreateSheet();

    expect(result.getByTestId('create-key-cap').props.value).toBe('25');
    // Visible label-in-name: the announced name is the visible label text.
    expect(result.getByText('Cap amount (USD)')).toBeTruthy();
    expect(result.getByLabelText('Cap amount (USD)')).toBeTruthy();
    expect(result.getByLabelText('Cap it').props.accessibilityState.selected).toBe(true);
    expect(result.getByLabelText('No limit').props.accessibilityState.selected).toBe(false);
    expect(result.getByLabelText('Monthly').props.accessibilityState.selected).toBe(true);

    await userEvent.type(result.getByTestId('create-key-name'), 'Fresh key');
    await fireEvent.press(result.getByTestId('create-key-submit'));

    await waitFor(() => expect(mockedOpenrouter.createApiKey).toHaveBeenCalled());
    expect((mockedOpenrouter.createApiKey as jest.Mock).mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        name: 'Fresh key',
        limit: 25,
        limit_reset: 'monthly',
        expires_at: null,
      })
    );
  });

  it('attaches the whole-balance warning to the No limit selection', async () => {
    const result = await openCreateSheet();

    await fireEvent.press(result.getByLabelText('No limit'));
    expect(result.getByText('This key can spend the entire balance')).toBeTruthy();
    expect(result.queryByTestId('create-key-cap')).toBeNull();
  });

  it('shows the parsed cap amount under the field before submit', async () => {
    const result = await openCreateSheet();

    // The $25 default parses to the very figure that will be sent.
    expect(result.getByText('= $25.00')).toBeTruthy();

    await fireEvent.changeText(result.getByTestId('create-key-cap'), '1,250.5');
    expect(result.getByText('= $1,250.50')).toBeTruthy();

    // A rejected parse shows no parsed figure (the error line stands alone).
    await fireEvent.changeText(result.getByTestId('create-key-cap'), 'abc');
    expect(result.queryByText(/= \$/)).toBeNull();
  });

  it('sends the expiry preset to the create mutation as seconds-precise ISO', async () => {
    const result = await openCreateSheet();

    await fireEvent.press(result.getByLabelText('30 days'));
    await userEvent.type(result.getByTestId('create-key-name'), 'Short lived');
    const before = Date.now();
    await fireEvent.press(result.getByTestId('create-key-submit'));

    await waitFor(() => expect(mockedOpenrouter.createApiKey).toHaveBeenCalled());
    const input = (mockedOpenrouter.createApiKey as jest.Mock).mock.calls[0]?.[0];
    expect(input.expires_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    const diffDays = (Date.parse(input.expires_at) - before) / (24 * 60 * 60 * 1000);
    expect(diffDays).toBeGreaterThan(29.9);
    expect(diffDays).toBeLessThan(30.1);
  });

  it('resetting the form restores the capped default', async () => {
    const result = await openCreateSheet();

    await fireEvent.press(result.getByLabelText('No limit'));
    await fireEvent.press(result.getByLabelText('Close'));
    await fireEvent.press(result.getByTestId('create-key-button'));
    await result.findByTestId('create-key-name');

    expect(result.getByLabelText('Cap it').props.accessibilityState.selected).toBe(true);
    expect(result.getByTestId('create-key-cap').props.value).toBe('25');
  });

  it('disables every form control while the create POST is in flight', async () => {
    givenApi({ fetchApiKeys: [keyFixture({})] });
    (mockedOpenrouter.createApiKey as jest.Mock).mockImplementationOnce(
      () => new Promise(() => {})
    );
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
    await fireEvent.press(result.getByTestId('create-key-button'));
    await userEvent.type(await result.findByTestId('create-key-name'), 'Pending key');
    await fireEvent.press(result.getByTestId('create-key-submit'));
    await waitFor(() => expect(mockedOpenrouter.createApiKey).toHaveBeenCalledTimes(1));
    // Wait for the pending render itself (the mock call precedes its
    // commit), so the disabled assertions read the settled-pending tree.
    await waitFor(() =>
      expect(result.getByTestId('create-key-submit').props.accessibilityState?.disabled).toBe(true)
    );

    // An edit landing now would be discarded by the reveal, which restates
    // only the minted key — so name, cap mode, cap amount, reset period and
    // expiry are all inert until the POST settles.
    expect(result.getByTestId('create-key-name').props.editable).toBe(false);
    expect(result.getByLabelText('Cap it').props.accessibilityState.disabled).toBe(true);
    expect(result.getByLabelText('No limit').props.accessibilityState.disabled).toBe(true);
    expect(result.getByTestId('create-key-cap').props.editable).toBe(false);
    expect(result.getByLabelText('Monthly').props.accessibilityState.disabled).toBe(true);
    expect(result.getByLabelText('30 days').props.accessibilityState.disabled).toBe(true);
  });
});

describe('the reveal and its clipboard', () => {
  async function createAndReveal() {
    givenApi({ fetchApiKeys: [keyFixture({})], createApiKey: CREATED_KEY });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
    await fireEvent.press(result.getByTestId('create-key-button'));
    await userEvent.type(await result.findByTestId('create-key-name'), 'Fresh key');
    await fireEvent.press(result.getByTestId('create-key-submit'));
    await waitFor(() => expect(result.getByText('Your new key')).toBeTruthy());
    // Starts masked: the raw key is not rendered (or selectable) until the
    // user explicitly reveals it.
    expect(result.getByTestId('created-key-masked')).toBeTruthy();
    expect(result.queryByTestId('created-key-value')).toBeNull();
    return result;
  }

  async function copyDisclosureOn(os: string) {
    const originalOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: os, configurable: true });
    try {
      const result = await createAndReveal();
      await fireEvent.press(result.getByText('Copy key'));
      await waitFor(() =>
        expect(
          result.getByText(/the clipboard clears automatically in about a minute/)
        ).toBeTruthy()
      );
      return result;
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    }
  }

  it('announces the shared clipboard claim plus only the Android extras on Android', async () => {
    const result = await copyDisclosureOn('android');
    expect(result.getByText(/Android may show a clipboard preview of the key/)).toBeTruthy();
    expect(result.getByText(/It may not clear if you close the app sooner/)).toBeTruthy();
    expect(result.queryByText(/while the app is running/)).toBeNull();
  });

  it('announces the shared clipboard claim plus only the Universal Clipboard extra on iOS', async () => {
    const result = await copyDisclosureOn('ios');
    expect(result.getByText(/may sync to nearby devices via Universal Clipboard/)).toBeTruthy();
    expect(result.getByText(/It may not clear if you close the app sooner/)).toBeTruthy();
    expect(result.queryByText(/while the app is running/)).toBeNull();
  });

  it('puts the Sheet into secure mode on reveal so the dialog window is FLAG_SECURE', async () => {
    const result = await createAndReveal();
    // Both engages — the caller's own acquire in onSuccess (before the
    // reveal renders) and the Sheet primitive's engage when `secure`
    // flips at the swap (the primitive remounts the Modal so the Android
    // dialog is recreated secure) — now stack through the shared
    // ref-counted guard (`lib/screenCapture`), so the platform engage
    // fires exactly once for the stacked holds, iOS app-switcher
    // protection included. The matching `allow`/`disable` likewise fire
    // only when the last hold goes (asserted on close below).
    await waitFor(() => expect(screenCapture.preventScreenCaptureAsync).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screenCapture.enableAppSwitcherProtectionAsync).toHaveBeenCalledTimes(1)
    );
    expect(screenCapture.allowScreenCaptureAsync).not.toHaveBeenCalled();

    await fireEvent.press(result.getByText("I've saved it"));
    await waitFor(() => expect(screenCapture.allowScreenCaptureAsync).toHaveBeenCalledTimes(1));
    expect(screenCapture.disableAppSwitcherProtectionAsync).toHaveBeenCalledTimes(1);
  });

  it('restates the minted cap and reset in the reveal caption', async () => {
    const result = await createAndReveal();
    expect(result.getByText(/\$50\.00 cap · resets monthly/)).toBeTruthy();
  });

  it('keeps the reveal on screen when hardware back fires', async () => {
    const result = await createAndReveal();

    type TreeNode = { props?: Record<string, unknown>; children?: unknown[] };
    const findBackHandler = (node: unknown): (() => void) | null => {
      if (!node || typeof node !== 'object') return null;
      const current = node as TreeNode;
      if (
        current.props?.visible === true &&
        typeof current.props?.onRequestClose === 'function' &&
        'animationType' in (current.props ?? {})
      ) {
        return current.props.onRequestClose as () => void;
      }
      for (const child of Array.isArray(current.children) ? current.children : []) {
        const found = findBackHandler(child);
        if (found) return found;
      }
      return null;
    };

    const onBack = findBackHandler(result.root);
    expect(onBack).not.toBeNull();
    await act(async () => {
      onBack?.();
    });

    // The secret is still on screen: back is not a dismissal of the reveal.
    expect(result.getByTestId('created-key-masked')).toBeTruthy();
  });

  it('does not overwrite a clipboard the user changed since copying', async () => {
    const result = await createAndReveal();
    clipboard.getStringAsync.mockResolvedValue('a password copied since');

    jest.useFakeTimers();
    try {
      await fireEvent.press(result.getByText('Copy key'));
      await act(async () => {
        await flushMicrotasks();
      });
      expect(clipboard.setStringAsync).toHaveBeenCalledWith('sk-or-v1-created-secret');

      await act(async () => {
        jest.advanceTimersByTime(60_000);
        await flushMicrotasks();
      });
      expect(clipboard.getStringAsync).toHaveBeenCalled();
      expect(clipboard.setStringAsync).not.toHaveBeenCalledWith('');
    } finally {
      jest.useRealTimers();
    }
  });

  it('clears the clipboard only while it still holds the copied key', async () => {
    const result = await createAndReveal();
    clipboard.getStringAsync.mockResolvedValue('sk-or-v1-created-secret');

    jest.useFakeTimers();
    try {
      await fireEvent.press(result.getByText('Copy key'));
      await act(async () => {
        await flushMicrotasks();
      });

      await act(async () => {
        jest.advanceTimersByTime(60_000);
        await flushMicrotasks();
      });
      expect(clipboard.setStringAsync).toHaveBeenCalledWith('');
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('the reveal, honestly', () => {
  it('shows the whole key in wrapped, non-selectable lines when revealed — and re-masks on hide', async () => {
    const LONG_KEY = `sk-or-v1-${'a1b2c3d4'.repeat(9)}`;
    const result = await (async () => {
      givenApi({
        fetchApiKeys: [keyFixture({})],
        createApiKey: { ...CREATED_KEY, key: LONG_KEY },
      });
      const rendered = await renderScreen(<KeysScreen />);
      await waitFor(() => expect(rendered.getByText('Alpha key')).toBeTruthy());
      await fireEvent.press(rendered.getByTestId('create-key-button'));
      await userEvent.type(await rendered.findByTestId('create-key-name'), 'Fresh key');
      await fireEvent.press(rendered.getByTestId('create-key-submit'));
      await waitFor(() => expect(rendered.getByText('Your new key')).toBeTruthy());
      return rendered;
    })();

    await fireEvent.press(result.getByLabelText('Show the key'));
    const revealed = result.getByTestId('created-key-value');
    // Non-selectable: long-press Copy cannot bypass the auto-clear registry.
    expect(revealed.props.selectable).toBe(false);
    const shown = String(revealed.props.children);
    // Display-only line breaks; stripping them restores the raw key, which
    // is what the Copy button writes.
    expect(shown).toContain('\n');
    expect(shown.replace(/\n/g, '')).toBe(LONG_KEY);

    await fireEvent.press(result.getByLabelText('Hide the key'));
    expect(result.getByTestId('created-key-masked')).toBeTruthy();
    expect(result.queryByTestId('created-key-value')).toBeNull();
  });

  it('cannot mint a duplicate during the deferred screen-capture window', async () => {
    let releaseCapture: () => void = () => {};
    screenCapture.preventScreenCaptureAsync.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseCapture = () => resolve();
        })
    );
    givenApi({ fetchApiKeys: [keyFixture({})], createApiKey: CREATED_KEY });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
    await fireEvent.press(result.getByTestId('create-key-button'));
    await userEvent.type(await result.findByTestId('create-key-name'), 'Fresh key');
    await fireEvent.press(result.getByTestId('create-key-submit'));
    await waitFor(() => expect(mockedOpenrouter.createApiKey).toHaveBeenCalledTimes(1));

    // The POST has settled but the reveal has not landed: the form is still
    // up, yet Create must already be inert (loading + disabled).
    expect(result.queryByText('Your new key')).toBeNull();
    const submit = result.getByTestId('create-key-submit');
    expect(submit.props.accessibilityState?.disabled).toBe(true);
    await fireEvent.press(submit);
    await fireEvent.press(submit);
    expect(mockedOpenrouter.createApiKey).toHaveBeenCalledTimes(1);

    releaseCapture();
    await waitFor(() => expect(result.getByText('Your new key')).toBeTruthy());
    expect(mockedOpenrouter.createApiKey).toHaveBeenCalledTimes(1);
  });

  it('claims no capture entirely when the block refuses, and keeps the secret on screen', async () => {
    screenCapture.preventScreenCaptureAsync.mockRejectedValueOnce(new Error('unsupported'));
    givenApi({ fetchApiKeys: [keyFixture({})], createApiKey: CREATED_KEY });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
    await fireEvent.press(result.getByTestId('create-key-button'));
    await userEvent.type(await result.findByTestId('create-key-name'), 'Fresh key');
    await fireEvent.press(result.getByTestId('create-key-submit'));

    await waitFor(() =>
      expect(result.getByText(/Screen capture could not be blocked/)).toBeTruthy()
    );
    expect(result.queryByText('Screen capture is blocked while this key is on screen.')).toBeNull();
    expect(result.getByTestId('created-key-masked')).toBeTruthy();
  });

  it('surfaces a refused copy while keeping the revealed key readable', async () => {
    givenApi({ fetchApiKeys: [keyFixture({})], createApiKey: CREATED_KEY });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
    await fireEvent.press(result.getByTestId('create-key-button'));
    await userEvent.type(await result.findByTestId('create-key-name'), 'Fresh key');
    await fireEvent.press(result.getByTestId('create-key-submit'));
    await waitFor(() => expect(result.getByText('Your new key')).toBeTruthy());

    clipboard.setStringAsync.mockResolvedValueOnce(false);
    await fireEvent.press(result.getByText('Copy key'));
    await waitFor(() => expect(result.getByText(/clipboard refused the copy/)).toBeTruthy());

    await fireEvent.press(result.getByLabelText('Show the key'));
    expect(result.getByTestId('created-key-value')).toBeTruthy();
  });

  it('keeps the create sheet (and its in-flight secret) mounted across a credential verdict flip', async () => {
    let releaseCreate: (value: typeof CREATED_KEY) => void = () => {};
    const pending = new Promise<typeof CREATED_KEY>((resolve) => {
      releaseCreate = resolve;
    });
    givenApi({ fetchApiKeys: [keyFixture({})] });
    (mockedOpenrouter.createApiKey as jest.Mock).mockImplementationOnce(() => pending);
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
    await fireEvent.press(result.getByTestId('create-key-button'));
    await userEvent.type(await result.findByTestId('create-key-name'), 'Fresh key');
    await fireEvent.press(result.getByTestId('create-key-submit'));
    await waitFor(() => expect(mockedOpenrouter.createApiKey).toHaveBeenCalledTimes(1));

    // The stored key is found revoked mid-flight: status flips to invalid.
    // The sheet must survive so the landed secret can still be shown.
    await act(async () => {
      useCredentialStore.setState({ status: 'invalid', profile: null, epoch: 2 });
    });
    releaseCreate(CREATED_KEY);
    await waitFor(() => expect(result.getByText('Your new key')).toBeTruthy());
    expect(result.getByTestId('created-key-masked')).toBeTruthy();
  });

  it('lets the clipboard registry clear the key after the sheet has closed', async () => {
    givenApi({ fetchApiKeys: [keyFixture({})], createApiKey: CREATED_KEY });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
    await fireEvent.press(result.getByTestId('create-key-button'));
    await userEvent.type(await result.findByTestId('create-key-name'), 'Fresh key');
    await fireEvent.press(result.getByTestId('create-key-submit'));
    await waitFor(() => expect(result.getByText('Your new key')).toBeTruthy());

    clipboard.getStringAsync.mockResolvedValue('sk-or-v1-created-secret');
    jest.useFakeTimers();
    try {
      await fireEvent.press(result.getByText('Copy key'));
      await act(async () => {
        await flushMicrotasks();
      });
      await fireEvent.press(result.getByText("I've saved it"));
      await act(async () => {
        jest.advanceTimersByTime(60_000);
        await flushMicrotasks();
      });
      // The registry — not a sheet-local timer — owns the clear, so closing
      // the sheet does not strand the key in the clipboard.
      expect(clipboard.setStringAsync).toHaveBeenCalledWith('');
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('keyForm', () => {
  it('keeps the shared reset vocabulary and its API mapping', () => {
    expect(RESET_OPTIONS.map((option) => option.value)).toEqual([
      'daily',
      'weekly',
      'monthly',
      'never',
    ]);
    expect(RESET_TO_API).toEqual({
      daily: 'daily',
      weekly: 'weekly',
      monthly: 'monthly',
      never: null,
    });
    expect(asResetChoice('weekly')).toBe('weekly');
    expect(asResetChoice('yearly')).toBe('never');
    expect(asResetChoice(null)).toBe('never');
    expect(asResetChoice(undefined)).toBe('never');
  });

  it('resolves display names, capped state and the meter caption', () => {
    expect(displayName({ name: '  Named  ', label: 'lbl' })).toBe('Named');
    expect(displayName({ name: null, label: 'lbl' })).toBe('lbl');
    expect(displayName({ name: ' ', label: null })).toBe('Unnamed key');

    expect(isKeyCapped(keyFixture({ limit: 25 }))).toBe(true);
    expect(isKeyCapped(keyFixture({ limit: null }))).toBe(false);

    expect(capMeterCaption(keyFixture({ usage: 10, limit: 50 }))).toBe('$10.00 of $50.00');
    // Windowed numerator: lifetime $340 against a $10 monthly cap whose
    // window has spent $0.50 reads that beside the 5% meter, never $340.
    expect(capMeterCaption(keyFixture({ usage: 340, limit: 10, limit_remaining: 9.5 }))).toBe(
      '$0.5000 of $10.00'
    );
    // Lifetime cap in-contract: windowed spend equals usage.
    expect(capMeterCaption(keyFixture({ usage: 5, limit: 10, limit_remaining: 5 }))).toBe(
      '$5.00 of $10.00'
    );
    expect(capMeterCaption(keyFixture({ usage: 10, limit: null }))).toBe('Spend cap');
    // A summary result captions identically to the record it came from.
    const summary = summarizeKeyUsage({ usage: 10, limit: 50, limit_remaining: 40 });
    expect(capMeterCaption(summary)).toBe('$10.00 of $50.00');
  });
});

describe('wide-screen width cap', () => {
  it('caps the list content and the pinned create row at 640, centred', async () => {
    givenApi({ fetchApiKeys: [keyFixture({})] });
    const result = await renderScreen(<KeysScreen />);

    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());

    const content = StyleSheet.flatten(
      result.getByTestId('keys-list').props.contentContainerStyle as never
    ) as Record<string, unknown>;
    expect(content.maxWidth).toBe(640);
    expect(content.width).toBe('100%');
    expect(content.alignSelf).toBe('center');

    const pinned = StyleSheet.flatten(
      result.getByTestId('keys-pinned-create').props.style as never
    ) as Record<string, unknown>;
    expect(pinned.maxWidth).toBe(640);
    expect(pinned.width).toBe('100%');
    expect(pinned.alignSelf).toBe('center');
  });

  it('keeps the list out of automatic content-inset adjustment', async () => {
    givenApi({ fetchApiKeys: [keyFixture({})] });
    const result = await renderScreen(<KeysScreen />);

    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
    expect(result.getByTestId('keys-list').props.contentInsetAdjustmentBehavior).toBe('never');
  });

  it('pads the pinned title/create block by the unspent top inset (iOS native tabs)', async () => {
    // As on Models: under iOS native tabs the column pads 0 and credits the
    // inset to the first scroll view — the list. The pinned block is not a
    // scroll view, so it spends `edgeTop - top` itself (47pt in the harness
    // safe area, plus its own 8pt top step); elsewhere the column padding
    // already clears the bar and only the step applies.
    givenApi({ fetchApiKeys: [keyFixture({})] });
    const result = await renderScreen(
      <ScreenChromeProvider chrome={{ kind: 'native-tabs' }}>
        <KeysScreen />
      </ScreenChromeProvider>
    );

    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
    const pinned = StyleSheet.flatten(
      result.getByTestId('keys-pinned-create').props.style as never
    ) as Record<string, unknown>;
    expect(pinned.paddingTop).toBe(Platform.OS === 'ios' ? 47 + 8 : 8);
  });
});

describe('empty state carries the sole create CTA (item 3)', () => {
  it('suppresses the header Create key button when loaded-empty', async () => {
    givenApi({ fetchApiKeys: [] });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('No API keys yet')).toBeTruthy());
    expect(result.queryByTestId('create-key-button')).toBeNull();
    expect(result.getAllByText('Create key')).toHaveLength(1);
  });
});

describe('web refresh on the scroll={false} branch (item 18)', () => {
  const originalOS = Platform.OS;

  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
  });

  it('renders the Screen web Refresh button on web and pressing it refetches', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    givenApi({ fetchApiKeys: [keyFixture({})] });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
    (mockedOpenrouter.fetchApiKeys as jest.Mock).mockClear();
    // The refresh control names the data's age once a read has landed.
    expect(result.getByTestId('screen-web-refresh').props.accessibilityLabel).toMatch(
      /Refresh, Updated/
    );

    await fireEvent.press(result.getByTestId('screen-web-refresh'));

    await waitFor(() => expect(mockedOpenrouter.fetchApiKeys).toHaveBeenCalled());
  });
});

describe('uncapped create submission (wire contract)', () => {
  async function openSheet() {
    givenApi({ fetchApiKeys: [keyFixture({})], createApiKey: CREATED_KEY });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
    await fireEvent.press(result.getByTestId('create-key-button'));
    await result.findByTestId('create-key-name');
    return result;
  }

  it('submits limit:null and limit_reset:null for a no-limit key', async () => {
    const result = await openSheet();
    await userEvent.type(result.getByTestId('create-key-name'), 'Unbounded');
    await fireEvent.press(result.getByLabelText('No limit'));
    await fireEvent.press(result.getByTestId('create-key-submit'));
    await waitFor(() => expect(mockedOpenrouter.createApiKey).toHaveBeenCalled());
    expect((mockedOpenrouter.createApiKey as jest.Mock).mock.calls[0]?.[0]).toEqual({
      name: 'Unbounded',
      limit: null,
      limit_reset: null,
      expires_at: null,
    });
  });

  it('still sends limit_reset:null after Daily was selected then switched to No limit', async () => {
    const result = await openSheet();
    await fireEvent.press(result.getByLabelText('Daily'));
    await userEvent.type(result.getByTestId('create-key-name'), 'Unbounded two');
    await fireEvent.press(result.getByLabelText('No limit'));
    await fireEvent.press(result.getByTestId('create-key-submit'));
    await waitFor(() => expect(mockedOpenrouter.createApiKey).toHaveBeenCalled());
    expect((mockedOpenrouter.createApiKey as jest.Mock).mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ name: 'Unbounded two', limit: null, limit_reset: null })
    );
  });
});

describe('ambiguous create failure', () => {
  it('shows only the check-the-list notice, never a try-again remedy under it', async () => {
    givenApi({ fetchApiKeys: [keyFixture({})], createApiKey: CREATED_KEY });
    (mockedOpenrouter.createApiKey as jest.Mock).mockRejectedValueOnce(
      new ApiError({ kind: 'server', message: 'Create exploded ambiguously.' })
    );
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
    await fireEvent.press(result.getByTestId('create-key-button'));
    await userEvent.type(await result.findByTestId('create-key-name'), 'Maybe created');
    await fireEvent.press(result.getByTestId('create-key-submit'));
    await waitFor(() =>
      expect(result.getByText('This key may already have been created')).toBeTruthy()
    );
    expect(result.queryByText('Create exploded ambiguously.')).toBeNull();
    expect(result.queryByText('Try again')).toBeNull();
  });
});

describe('blocked back while create is pending', () => {
  it('announces please-wait and does not dismiss', async () => {
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      givenApi({ fetchApiKeys: [keyFixture({})] });
      (mockedOpenrouter.createApiKey as jest.Mock).mockImplementationOnce(
        () => new Promise(() => {})
      );
      const result = await renderScreen(<KeysScreen />);
      await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
      await fireEvent.press(result.getByTestId('create-key-button'));
      await userEvent.type(await result.findByTestId('create-key-name'), 'Pending key');
      await fireEvent.press(result.getByTestId('create-key-submit'));
      await waitFor(() => expect(mockedOpenrouter.createApiKey).toHaveBeenCalledTimes(1));
      // The mock being called precedes the pending render committing; the
      // back handler read below must come from the pending tree (its
      // `dismissible` is false only there), so wait for that render too.
      await waitFor(() =>
        expect(result.getByTestId('create-key-submit').props.accessibilityState?.disabled).toBe(
          true
        )
      );

      type TreeNode = { props?: Record<string, unknown>; children?: unknown[] };
      const findBackHandler = (node: unknown): (() => void) | null => {
        if (!node || typeof node !== 'object') return null;
        const current = node as TreeNode;
        if (
          current.props?.visible === true &&
          typeof current.props?.onRequestClose === 'function' &&
          'animationType' in (current.props ?? {})
        ) {
          return current.props.onRequestClose as () => void;
        }
        for (const child of Array.isArray(current.children) ? current.children : []) {
          const found = findBackHandler(child);
          if (found) return found;
        }
        return null;
      };
      const onBack = findBackHandler(result.root);
      expect(onBack).not.toBeNull();
      await act(async () => {
        onBack?.();
      });
      expect(announceSpy).toHaveBeenCalledWith('Please wait while your key is being created.');
      // Sheet still open on the form.
      expect(result.getByTestId('create-key-name')).toBeTruthy();
    } finally {
      announceSpy.mockRestore();
    }
  });
});

describe('list read failures', () => {
  it('shows the load error with retry (and no header Create) and refetches on retry', async () => {
    givenApi({ fetchApiKeys: [keyFixture({})] });
    givenApiFailure('fetchApiKeys', new ApiError({ kind: 'server', message: 'Keys exploded.' }));
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Keys exploded.')).toBeTruthy());
    expect(result.getByText('Keys did not load')).toBeTruthy();
    expect(result.queryByTestId('create-key-button')).toBeNull();

    (mockedOpenrouter.fetchApiKeys as jest.Mock).mockResolvedValue([keyFixture({})]);
    await fireEvent.press(result.getByText('Try again'));
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
  });

  it('shows the offline error state while the first load is paused offline', async () => {
    givenApi({ fetchApiKeys: [keyFixture({})] });
    onlineManager.setOnline(false);
    try {
      const result = await renderScreen(<KeysScreen />);
      await waitFor(() => expect(result.getByText('You are offline.')).toBeTruthy());
      expect(result.getByText('Try again')).toBeTruthy();
      // Paused offline: the retry paints busy (the settle latch resolves
      // immediately when paused, so `isFetching` alone would read idle).
      expect(result.getByLabelText('Try again').props.accessibilityState?.busy).toBe(true);
    } finally {
      onlineManager.setOnline(true);
    }
    await act(async () => {});
  });
});

describe('hashless keys', () => {
  it('renders a non-button row with the manage-at-openrouter subtitle', async () => {
    givenApi({
      fetchApiKeys: [keyFixture({ hash: null, name: 'Bulk key', label: 'sk-or-v1-bulk…bulk' })],
    });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Bulk key')).toBeTruthy());
    expect(result.getByText('Manage this key at openrouter.ai/settings/keys')).toBeTruthy();
    expect(result.getByLabelText(/Bulk key/)).toBeTruthy();
    const row = result.getByLabelText(/not manageable in this app/);
    expect(row.props.accessibilityLabel).toMatch(/not manageable in this app$/);
    expect(row.props.accessibilityRole).not.toBe('button');
    expect(result.queryByRole('button', { name: /Bulk key/ })).toBeNull();
  });

  it('renders two hashless keys sharing label and created_at (extractor fallback)', async () => {
    givenApi({
      fetchApiKeys: [
        keyFixture({ hash: null, name: 'Bulk one', label: 'sk-or-v1-same…same' }),
        keyFixture({ hash: null, name: 'Bulk two', label: 'sk-or-v1-same…same' }),
      ],
    });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Bulk one')).toBeTruthy());
    expect(result.getByText('Bulk two')).toBeTruthy();
    expect(result.getAllByText('Manage this key at openrouter.ai/settings/keys')).toHaveLength(2);
  });
});

describe('row navigation guard', () => {
  it('pushes the key detail exactly once on a rapid double-tap', async () => {
    givenApi({ fetchApiKeys: [keyFixture({})] });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
    const row = result.getByLabelText(/Alpha key/);
    await fireEvent.press(row);
    await fireEvent.press(row);
    expect(routerMock.push).toHaveBeenCalledTimes(1);
    expect(routerMock.push).toHaveBeenCalledWith({
      pathname: '/key/[hash]',
      params: { hash: 'hash-alpha' },
    });
  });

  it('holds the lock past the old 600ms window and failsafes at 1500ms', async () => {
    givenApi({ fetchApiKeys: [keyFixture({})] });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
    const row = result.getByLabelText(/Alpha key/);
    // Plain sleep, deliberately NOT wrapped in act(): holding an act scope
    // open across the wait lets background timers (debounces, query
    // callbacks) fire inside it and overlap the next act — which then
    // poisons every later test's rendering. The presses below act
    // themselves; stray background updates are filtered by the setup.
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    fireEvent.press(row);
    // Past the old timestamp guard: a slow-device transition may still
    // not have landed, so this tap must still not stack a duplicate.
    await wait(700);
    fireEvent.press(row);
    expect(routerMock.push).toHaveBeenCalledTimes(1);
    // Failsafe expiry: a later deliberate press works again.
    await wait(900);
    fireEvent.press(row);
    expect(routerMock.push).toHaveBeenCalledTimes(2);
  });
});

describe('create sheet return focus', () => {
  it('returns focus to the Create invoker by name when the sheet dismisses (Android)', async () => {
    const originalOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      givenApi({ fetchApiKeys: [keyFixture({})] });
      const result = await renderScreen(<KeysScreen />);
      await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
      await fireEvent.press(result.getByTestId('create-key-button'));
      await result.findByTestId('create-key-name');

      // The Modal host's onDismiss is the Sheet's dismiss wrapper, which
      // restores return-focus before chaining a caller onDismiss. On
      // Android the invoker is named by announcement (setAccessibilityFocus
      // is an iOS-only stub there) — hearing "Create key" proves the
      // invoker ref was mounted and labelled.
      type TreeNode = { props?: Record<string, unknown>; children?: unknown[] };
      const findDismiss = (node: unknown): (() => void) | null => {
        if (!node || typeof node !== 'object') return null;
        const current = node as TreeNode;
        if (
          current.props?.visible === true &&
          typeof current.props?.onDismiss === 'function' &&
          'animationType' in (current.props ?? {})
        ) {
          return current.props.onDismiss as () => void;
        }
        for (const child of Array.isArray(current.children) ? current.children : []) {
          const found = findDismiss(child);
          if (found) return found;
        }
        return null;
      };
      const onDismiss = findDismiss(result.root);
      expect(onDismiss).not.toBeNull();
      await act(async () => {
        onDismiss?.();
      });
      expect(announceSpy).toHaveBeenCalledWith('Create key');
    } finally {
      announceSpy.mockRestore();
      Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    }
  });
});

describe('credential probe retry latch', () => {
  it('guards the checking-state retry: a second rapid press does not re-probe', async () => {
    givenApi({ fetchApiKeys: [keyFixture({})] });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());

    let release: () => void = () => {};
    const verifyMock = jest.fn(
      () =>
        new Promise<'failed'>((resolve) => {
          release = () => resolve('failed');
        })
    );
    await act(async () => {
      useCredentialStore.setState({
        status: 'checking',
        profile: null,
        error: new ApiError({ kind: 'offline', message: 'You are offline.' }),
        verify: verifyMock as never,
      });
    });
    await waitFor(() => expect(result.getByText('You are offline.')).toBeTruthy());
    await fireEvent.press(result.getByText('Try again'));
    await fireEvent.press(result.getByText('Try again'));
    expect(verifyMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      release();
    });
  });
});

describe('web live region for the create sheet', () => {
  const originalOS = Platform.OS;
  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
  });

  it('carries the copied-key disclosure on web, where announce() is a stub', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    givenApi({ fetchApiKeys: [keyFixture({})], createApiKey: CREATED_KEY });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
    await fireEvent.press(result.getByTestId('create-key-button'));
    await userEvent.type(await result.findByTestId('create-key-name'), 'Fresh key');
    await fireEvent.press(result.getByTestId('create-key-submit'));
    await waitFor(() => expect(result.getByText('Your new key')).toBeTruthy());
    await fireEvent.press(result.getByText('Copy key'));
    await waitFor(() =>
      expect(String(result.getByTestId('create-key-live-region').props.children)).toMatch(
        /Key copied/
      )
    );
  });
});

describe('web filter pill keyboard pattern', () => {
  const originalOS = Platform.OS;
  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
  });

  it('ArrowRight selects the next pill and Home returns to the first', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    givenApi({
      fetchApiKeys: [
        keyFixture({ hash: 'hash-a', name: 'Alpha key', usage: 10 }),
        keyFixture({
          hash: 'hash-b',
          name: 'Beta key',
          usage: 5,
          limit: null,
          limit_remaining: null,
        }),
      ],
    });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());

    const preventDefault = jest.fn();
    fireEvent(result.getByLabelText(/All, 2 keys/), 'keyDown', {
      key: 'ArrowRight',
      preventDefault,
    });
    expect(preventDefault).toHaveBeenCalled();
    expect(result.getByText('Beta key')).toBeTruthy();
    await waitFor(() =>
      expect(result.getByLabelText(/Uncapped, 1 key/).props.accessibilityState.selected).toBe(true)
    );
    expect(result.queryByText('Alpha key')).toBeNull();

    fireEvent(result.getByLabelText(/Uncapped, 1 key/), 'keyDown', {
      key: 'Home',
      preventDefault: jest.fn(),
    });
    await waitFor(() =>
      expect(result.getByLabelText(/All, 2 keys/).props.accessibilityState.selected).toBe(true)
    );
    expect(result.getByText('Alpha key')).toBeTruthy();
  });
});
