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
import { AccessibilityInfo, Dimensions, Platform, RefreshControl, StyleSheet } from 'react-native';

import KeysScreen, {
  KEY_NAME_MAX_LENGTH,
  capKeyNameForSubmit,
  chunkKeyForDisplay,
  revealedChunkSize,
} from '../keys';
import { ScreenChromeProvider } from '../../../components/ui';
import { useTheme } from '../../../theme/ThemeProvider';
import { formatTimestamp } from '../../../lib/format/dates';
import { Spacing } from '../../../theme/tokens';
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
import * as vaultModule from '../../../lib/storage/vault';
import {
  givenApi,
  givenApiFailure,
  mockedOpenrouter,
  renderScreen,
  routerMock,
  waitFor,
} from '../../../testing/screen';

/** Fires every registered external-clear listener (see the vault mock). */
function fireExternalClear(): void {
  (
    vaultModule as unknown as { __fireExternalClearForTests: () => void }
  ).__fireExternalClearForTests();
}

jest.mock('expo-clipboard', () => ({
  setStringAsync: jest.fn(async () => true),
  getStringAsync: jest.fn(async () => ''),
}));

// External-clear seam (the create sheet's sibling-wipe reaction has no
// production-reachable trigger in this non-web harness: the vault's
// listener registry is module-private and its BroadcastChannel/storage
// dispatch is already pinned in vault.test.ts). The mock preserves every
// real vault implementation and only exposes a fire function for the
// registered listeners — the credential store's, the clipboard
// registry's, and the create sheet's — so firing it exercises the real
// production handlers end to end.
jest.mock('../../../lib/storage/vault', () => {
  const actual = jest.requireActual('../../../lib/storage/vault') as Record<string, unknown>;
  const listeners = new Set<() => void>();
  return {
    ...actual,
    onCredentialClearedExternally: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    __fireExternalClearForTests: () => {
      for (const listener of [...listeners]) listener();
    },
  };
});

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

/** Count host nodes of a type in a subtree (the RNTL 14 host tree exposes
 *  host types only, so glyph assertions count rendered symbol hosts). */
function countHostType(root: unknown, type: string): number {
  let count = 0;
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    const rec = node as { type?: unknown; children?: unknown };
    if (rec.type === type) count += 1;
    if (Array.isArray(rec.children)) rec.children.forEach(walk);
  };
  walk(root);
  return count;
}

/** Flattened styles of every host node in a subtree (RNTL host tree). */
function allHostStyles(root: unknown): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    const rec = node as { props?: { style?: unknown }; children?: unknown };
    if (rec.props?.style !== undefined && rec.props?.style !== null && rec.props?.style !== false) {
      const flat = StyleSheet.flatten(rec.props.style as never) as
        Record<string, unknown> | undefined;
      if (flat) out.push(flat);
    }
    if (Array.isArray(rec.children)) rec.children.forEach(walk);
  };
  walk(root);
  return out;
}

let capturedColors: Record<string, string> | null = null;
function ThemeProbe() {
  const colors = useTheme().colors;
  React.useEffect(() => {
    capturedColors = colors as unknown as Record<string, string>;
  }, [colors]);
  return null;
}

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
    expect(result.getByLabelText(/Updated/).props.accessibilityHint).toBe('Show the exact time');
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
    // Type a search that actually filters (Beta stays, Alpha goes) *before*
    // the epoch bump, so the reset below is pinned against a non-empty
    // search value — asserting '' on a never-typed field would pass even
    // with the `setSearch('')` half of the epoch effect deleted.
    await userEvent.type(result.getByTestId('keys-search'), 'beta');
    await waitFor(() => expect(result.getByText('Beta key')).toBeTruthy());
    expect(result.queryByText('Alpha key')).toBeNull();
    expect(result.getByTestId('keys-search').props.value).toBe('beta');
    await fireEvent.press(result.getByLabelText(/Uncapped, 1 key/));
    expect(result.queryByText('Alpha key')).toBeNull();
    // Beta is the uncapped key, so the pill keeps it while Alpha (capped,
    // and already search-filtered out) stays hidden. Alpha reappearing
    // after the bump therefore pins *both* halves of the reset: a leftover
    // search would hide it by name, a leftover filter by cap.
    expect(result.getByText('Beta key')).toBeTruthy();
    await act(async () => {
      useCredentialStore.setState({ epoch: 2 });
    });
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
    expect(result.getByText('Beta key')).toBeTruthy();
    expect(result.getByTestId('keys-search').props.value).toBe('');
    expect(result.getByLabelText(/All, 2 keys/).props.accessibilityState.selected).toBe(true);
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
    // The visible label is hidden from assistive tech (the input announces it
    // as its accessibility label), so the text query must include hidden nodes.
    expect(result.getByText('Cap amount (USD)', { includeHiddenElements: true })).toBeTruthy();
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
    // is what the Copy button writes. At the harness window/font scale the
    // chunk size is the 24-char clamp, so the line lengths are pinned —
    // a padding/spacing drift that shrank the chunk would fail here rather
    // than silently corrupting the hand-copy grouping.
    expect(shown).toContain('\n');
    expect(shown.replace(/\n/g, '')).toBe(LONG_KEY);
    expect(shown.split('\n').map((line) => line.length)).toEqual([24, 24, 24, 9]);
    // The secret must not ride the accessibility label: assistive tech
    // would speak it aloud and expose it in the accessibility tree.
    expect(revealed.props.accessibilityLabel).toBe('The new API key, visible');
    expect(String(revealed.props.accessibilityLabel)).not.toContain(LONG_KEY);

    await fireEvent.press(result.getByLabelText('Hide the key'));
    expect(result.getByTestId('created-key-masked')).toBeTruthy();
    expect(result.queryByTestId('created-key-value')).toBeNull();
  });

  it('reserves the revealed height in both states so Show/Hide does not jump the actions', async () => {
    const LONG_KEY = `sk-or-v1-${'a1b2c3d4'.repeat(9)}`;
    givenApi({
      fetchApiKeys: [keyFixture({})],
      createApiKey: { ...CREATED_KEY, key: LONG_KEY },
    });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
    await fireEvent.press(result.getByTestId('create-key-button'));
    await userEvent.type(await result.findByTestId('create-key-name'), 'Fresh key');
    await fireEvent.press(result.getByTestId('create-key-submit'));
    await waitFor(() => expect(result.getByText('Your new key')).toBeTruthy());

    const reservedHeight = (testID: string) =>
      (
        StyleSheet.flatten(result.getByTestId(testID).parent?.props.style as never) as Record<
          string,
          unknown
        >
      ).minHeight;
    const maskedHeight = reservedHeight('created-key-masked');
    expect(typeof maskedHeight).toBe('number');
    expect(maskedHeight as number).toBeGreaterThan(0);

    await fireEvent.press(result.getByLabelText('Show the key'));
    // Identical reserve revealed: the meta line, Copy and "I've saved it"
    // below stay put when the bullets swap for the chunked key.
    expect(reservedHeight('created-key-value')).toBe(maskedHeight);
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
    // The engaged guard holds with no gap, so the caption may claim the
    // protection in full — the weaker wording is reserved for the honest
    // could-not-be-blocked branch below.
    expect(
      result.getByText('Screen capture is fully blocked while this key is on screen.')
    ).toBeTruthy();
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
    expect(
      result.queryByText('Screen capture is fully blocked while this key is on screen.')
    ).toBeNull();
    expect(result.getByTestId('created-key-masked')).toBeTruthy();
  });

  it('does not claim capture is blocked when the iOS app-switcher engage fails inside the guard', async () => {
    // The shared guard swallows a failed enableAppSwitcherProtectionAsync
    // and still resolves — `acquire` resolving is not full protection, so
    // the caption must reconcile against the guard's gap report.
    screenCapture.enableAppSwitcherProtectionAsync.mockRejectedValueOnce(new Error('unsupported'));
    givenApi({ fetchApiKeys: [keyFixture({})], createApiKey: CREATED_KEY });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
    await fireEvent.press(result.getByTestId('create-key-button'));
    await userEvent.type(await result.findByTestId('create-key-name'), 'Fresh key');
    await fireEvent.press(result.getByTestId('create-key-submit'));

    await waitFor(() =>
      expect(result.getByText(/Screen capture could not be blocked/)).toBeTruthy()
    );
    expect(
      result.queryByText('Screen capture is fully blocked while this key is on screen.')
    ).toBeNull();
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
    givenApi({ fetchApiKeys: [keyFixture({})] });
    (mockedOpenrouter.createApiKey as jest.Mock).mockImplementationOnce(
      (_input: unknown, signal?: AbortSignal) =>
        new Promise<typeof CREATED_KEY>((resolve, reject) => {
          releaseCreate = resolve;
          signal?.addEventListener(
            'abort',
            () =>
              reject(new ApiError({ kind: 'cancelled', message: 'The request was cancelled.' })),
            { once: true }
          );
        })
    );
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

    // The sole CTA opens the create sheet.
    await fireEvent.press(result.getByText('Create key'));
    expect(await result.findByTestId('create-key-name')).toBeTruthy();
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

  it('does not refetch on a pull while the keys read’s Retry-After wait runs', async () => {
    // The pull paths (Screen, list) bypass the ErrorState button's own
    // wait, so the gate must live in `handleRefresh`: a pull inside the
    // named window would re-fire `GET /keys` and earn a fresh deadline.
    givenApi({ fetchApiKeys: [keyFixture({})] });
    givenApiFailure(
      'fetchApiKeys',
      new ApiError({
        kind: 'rate_limited',
        message: 'Keys are rate limited.',
        retryAfterUntil: Date.now() + 60_000,
      })
    );
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Keys are rate limited.')).toBeTruthy());
    (mockedOpenrouter.fetchApiKeys as jest.Mock).mockClear();

    const list = result.getByTestId('keys-list');
    const refreshControl = (
      list.props as { refreshControl?: { props: { onRefresh?: () => void } } }
    ).refreshControl;
    expect(typeof refreshControl?.props.onRefresh).toBe('function');
    await act(async () => {
      refreshControl?.props.onRefresh?.();
    });

    expect(mockedOpenrouter.fetchApiKeys).not.toHaveBeenCalled();
  });

  it('shows the offline error state while the first load is paused offline', async () => {
    givenApi({ fetchApiKeys: [keyFixture({})] });
    onlineManager.setOnline(false);
    try {
      const result = await renderScreen(<KeysScreen />);
      await waitFor(() => expect(result.getByText('You are offline.')).toBeTruthy());
      expect(result.getByText('Try again')).toBeTruthy();
      // The paused first load never reaches `isError`, but it is still a
      // blocked load: the pinned Create must not outrank the offline retry,
      // and the caption must not read "Loading keys…" forever above it.
      expect(result.queryByTestId('create-key-button')).toBeNull();
      expect(result.getByText('Keys did not load')).toBeTruthy();
      expect(result.queryByText('Loading keys…')).toBeNull();
      // Paused offline: the retry is honestly disabled WITHOUT the busy
      // spinner — folding `paused` into busy left a perpetual spinner
      // and `busy=true` announced forever over a read that cannot run.
      const retryState = result.getByLabelText('Try again').props.accessibilityState as
        { disabled?: boolean; busy?: boolean } | undefined;
      expect(retryState?.disabled).toBe(true);
      expect(retryState?.busy).not.toBe(true);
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
    // The spoken label must carry the destination the sighted subtitle
    // shows — the accessible wrap overrides the subtitle text for AT.
    expect(row.props.accessibilityLabel).toMatch(/not manageable in this app/);
    expect(row.props.accessibilityLabel).toMatch(
      /manage this key at openrouter\.ai\/settings\/keys$/
    );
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
  // End-to-end dismissal, never the Modal props: the production chain is
  // Cancel / "I've saved it" press -> `handleClose` (pending guard,
  // `resetForm`, `createKey.reset()`) -> `onClose` flips the parent's
  // `visible` false -> the Sheet's Android visible-edge synthesis settles
  // (`SHEET_SLIDE_DISMISS_SETTLE_MS`, or 0 ms at `animationType: 'none'`
  // once the reveal's secure epoch engaged) -> `performDismiss` ->
  // `restoreReturnFocus` announces the invoker label. The previous version
  // of the Cancel test walked the tree and invoked the Modal host's
  // `onDismiss` prop directly while `visible` was still true, so it passed
  // even with `handleClose` wedged behind its pending guard, the buttons
  // unwired, or `onClose` never flipping `visible` — the round-8 workspaces
  // budget-editor failure pattern (sheet remounts on close, return-focus
  // never fires, tests fake the dismissal). Pressing the real controls and
  // awaiting the announcement after the sheet hides pins every link: a
  // break anywhere upstream means the announcement never arrives.
  // On Android the invoker is named by announcement (`setAccessibilityFocus`
  // is an iOS-only stub there), so hearing "Create key" also proves the
  // invoker ref was mounted and labelled.

  it('returns focus to the Create invoker when Cancel dismisses the form (Android)', async () => {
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
      await userEvent.type(await result.findByTestId('create-key-name'), 'Discard me');

      await fireEvent.press(result.getByText('Cancel'));
      await waitFor(() => expect(announceSpy).toHaveBeenCalledWith('Create key'));
      expect(result.getByTestId('create-key-button')).toBeTruthy();

      // `handleClose` ran `resetForm` on the way out: reopening the sheet
      // starts from an empty name, not the discarded one.
      await fireEvent.press(result.getByTestId('create-key-button'));
      const reopenedName = await result.findByTestId('create-key-name');
      expect(reopenedName.props.value).toBe('');
    } finally {
      announceSpy.mockRestore();
      Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    }
  });

  it('returns focus to the Create invoker when "I\'ve saved it" dismisses the secured reveal (Android)', async () => {
    const originalOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      givenApi({ fetchApiKeys: [keyFixture({})], createApiKey: CREATED_KEY });
      const result = await renderScreen(<KeysScreen />);
      await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
      await fireEvent.press(result.getByTestId('create-key-button'));
      await userEvent.type(await result.findByTestId('create-key-name'), 'Fresh key');
      await fireEvent.press(result.getByTestId('create-key-submit'));
      // The reveal engaged the Sheet's secure epoch and flipped `resetKey`
      // form -> revealed; dismissal must unwind both (secure epoch reset in
      // `performDismiss`) and still land focus on the invoker.
      await waitFor(() => expect(result.getByText('Your new key')).toBeTruthy());

      await fireEvent.press(result.getByText("I've saved it"));
      await waitFor(() => expect(announceSpy).toHaveBeenCalledWith('Create key'));
      expect(result.getByTestId('create-key-button')).toBeTruthy();

      // `resetForm` killed the reveal with the sheet: no masked secret
      // survives, and a reopened sheet is a fresh form.
      expect(result.queryByTestId('created-key-masked')).toBeNull();
      await fireEvent.press(result.getByTestId('create-key-button'));
      const reopenedName = await result.findByTestId('create-key-name');
      expect(reopenedName.props.value).toBe('');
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

  it('does not re-probe on a pull while the credential Retry-After wait runs', async () => {
    // Overview/Usage precedent: the checking gate's pull-to-refresh lands
    // in `retryCredential`, so the Retry-After gate must live in the
    // handler — the ErrorState button's own wait cannot cover a pull.
    givenApi({ fetchApiKeys: [keyFixture({})] });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());

    const originalVerify = useCredentialStore.getState().verify;
    const verifyMock = jest.fn(async () => 'failed' as const);
    try {
      await act(async () => {
        useCredentialStore.setState({
          status: 'checking',
          profile: null,
          isRevalidating: false,
          verify: verifyMock as never,
          error: new ApiError({
            kind: 'server',
            message: 'Could not reach OpenRouter.',
            retryAfterMs: 60_000,
          }),
        });
      });
      await waitFor(() => expect(result.getByText('Could not reach OpenRouter.')).toBeTruthy());

      const root = result.getByTestId('keys-screen');
      const control = (root.props as { refreshControl?: { props: { onRefresh?: () => void } } })
        .refreshControl;
      expect(typeof control?.props.onRefresh).toBe('function');
      await act(async () => {
        control?.props.onRefresh?.();
      });

      expect(verifyMock).not.toHaveBeenCalled();
    } finally {
      useCredentialStore.setState({ verify: originalVerify });
    }
  });
});

describe('web announcements ride the announce() singleton', () => {
  const originalOS = Platform.OS;
  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
  });

  it('carries the copied-key disclosure on web, with no screen-local live region', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    // The harness has no DOM; stub the singleton's document (the
    // States.test announce pattern) so the web path can actually write.
    const node = {
      textContent: '',
      style: { cssText: '' },
      setAttribute: jest.fn(),
    };
    const originalDocument = globalThis.document;
    try {
      givenApi({ fetchApiKeys: [keyFixture({})], createApiKey: CREATED_KEY });
      const result = await renderScreen(<KeysScreen />);
      await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
      await fireEvent.press(result.getByTestId('create-key-button'));
      await userEvent.type(await result.findByTestId('create-key-name'), 'Fresh key');
      await fireEvent.press(result.getByTestId('create-key-submit'));
      await waitFor(() => expect(result.getByText('Your new key')).toBeTruthy());
      // Install the stub only around the copy: with a document present,
      // web feature-detects elsewhere in the tree during render.
      Object.defineProperty(globalThis, 'document', {
        value: {
          createElement: () => node,
          body: { appendChild: jest.fn(), contains: () => true },
          documentElement: { appendChild: jest.fn() },
        },
        configurable: true,
      });
      await fireEvent.press(result.getByText('Copy key'));
      // No local plumbing: a second region would double-speak on web.
      expect(result.queryByTestId('create-key-live-region')).toBeNull();
      expect(result.queryByTestId('keys-live-region')).toBeNull();
      // The singleton `announce()` region carries it instead (States.test
      // pins the singleton itself; here we pin that say() routes through it).
      await waitFor(() => expect(node.textContent).toMatch(/Key copied/));
    } finally {
      Object.defineProperty(globalThis, 'document', {
        value: originalDocument,
        configurable: true,
      });
    }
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

describe('revealed-key chunk sizing', () => {
  const spacing = { lg: 16, md: 12, sm: 8 };

  it('chunks at the computed size and clamps to [8, 24] across widths and font scales', () => {
    // chrome = 16*2 + 12*4 + 36 + 8 = 124; mono advance = 0.6*13*scale.
    expect(revealedChunkSize(360, 1, spacing, 13)).toBe(24);
    expect(revealedChunkSize(360, 1.3, spacing, 13)).toBe(23);
    expect(revealedChunkSize(360, 2, spacing, 13)).toBe(15);
    expect(revealedChunkSize(320, 1, spacing, 13)).toBe(24);
    expect(revealedChunkSize(320, 2, spacing, 13)).toBe(12);
    expect(revealedChunkSize(240, 2, spacing, 13)).toBe(8);
    // Sheet width caps at 640 regardless of window.
    expect(revealedChunkSize(800, 1, spacing, 13)).toBe(24);
    // Degenerate font scales fall back to 1.
    expect(revealedChunkSize(360, 0, spacing, 13)).toBe(24);
    expect(revealedChunkSize(360, Number.NaN, spacing, 13)).toBe(24);
  });

  it('breaks the key into display-only lines of the given size', () => {
    expect(chunkKeyForDisplay('abcdef', 2)).toBe('ab\ncd\nef');
    expect(chunkKeyForDisplay('abcde', 24)).toBe('abcde');
  });
});

describe('iOS reveal focus', () => {
  const originalOS = Platform.OS;
  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
  });

  it('moves accessibility focus to the reveal warning once the secure gate mounts it', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    const focusSpy = jest
      .spyOn(AccessibilityInfo, 'setAccessibilityFocus')
      .mockImplementation(() => {});
    try {
      givenApi({ fetchApiKeys: [keyFixture({})], createApiKey: CREATED_KEY });
      const result = await renderScreen(<KeysScreen />);
      await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
      await fireEvent.press(result.getByTestId('create-key-button'));
      await userEvent.type(await result.findByTestId('create-key-name'), 'Fresh key');
      await fireEvent.press(result.getByTestId('create-key-submit'));
      // The reveal body only mounts after the Sheet's secure engage lands;
      // the pending-focus callback ref must fire the move at that mount.
      await waitFor(() => expect(result.getByTestId('created-key-masked')).toBeTruthy());
      await waitFor(() => expect(focusSpy).toHaveBeenCalled());
    } finally {
      focusSpy.mockRestore();
    }
  });
});

describe('web screen-capture honesty', () => {
  const originalOS = Platform.OS;
  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
  });

  it('never claims capture is blocked on web, where the guard resolves a noop', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    givenApi({ fetchApiKeys: [keyFixture({})], createApiKey: CREATED_KEY });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
    await fireEvent.press(result.getByTestId('create-key-button'));
    await userEvent.type(await result.findByTestId('create-key-name'), 'Fresh key');
    await fireEvent.press(result.getByTestId('create-key-submit'));
    await waitFor(() =>
      expect(result.getByText(/On web, screenshots are not blocked/)).toBeTruthy()
    );
    expect(
      result.queryByText('Screen capture is fully blocked while this key is on screen.')
    ).toBeNull();
  });
});

describe('clipboard copy continuations', () => {
  it('registers a late-landing copy for clearing but stays silent after the sheet closes', async () => {
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      givenApi({ fetchApiKeys: [keyFixture({})], createApiKey: CREATED_KEY });
      const result = await renderScreen(<KeysScreen />);
      await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
      await fireEvent.press(result.getByTestId('create-key-button'));
      await userEvent.type(await result.findByTestId('create-key-name'), 'Fresh key');
      await fireEvent.press(result.getByTestId('create-key-submit'));
      await waitFor(() => expect(result.getByText('Your new key')).toBeTruthy());

      let resolveCopy: (value: boolean) => void = () => {};
      clipboard.setStringAsync.mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            resolveCopy = resolve;
          })
      );
      clipboard.getStringAsync.mockResolvedValue('sk-or-v1-created-secret');

      jest.useFakeTimers();
      try {
        await fireEvent.press(result.getByText('Copy key'));
        await fireEvent.press(result.getByText("I've saved it"));
        resolveCopy(true);
        await act(async () => {
          await flushMicrotasks();
        });
        // No feedback spoken over the list for a sheet that is gone.
        expect(announceSpy).not.toHaveBeenCalledWith(expect.stringMatching(/Key copied/));
        // …but the secret really is on the clipboard, so the registry must
        // still clear it once its window lapses.
        await act(async () => {
          jest.advanceTimersByTime(60_000);
          await flushMicrotasks();
        });
        expect(clipboard.setStringAsync).toHaveBeenCalledWith('');
      } finally {
        jest.useRealTimers();
      }
    } finally {
      announceSpy.mockRestore();
    }
  });
});

describe('create name length cap', () => {
  it('caps the field and the submitted name at 256', async () => {
    givenApi({ fetchApiKeys: [keyFixture({})], createApiKey: CREATED_KEY });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
    await fireEvent.press(result.getByTestId('create-key-button'));
    const input = await result.findByTestId('create-key-name');
    expect(input.props.maxLength).toBe(KEY_NAME_MAX_LENGTH);
    await userEvent.type(input, 'x'.repeat(257));
    await fireEvent.press(result.getByTestId('create-key-submit'));
    await waitFor(() => expect(mockedOpenrouter.createApiKey).toHaveBeenCalled());
    const submitted = (mockedOpenrouter.createApiKey as jest.Mock).mock.calls[0]?.[0];
    expect(submitted.name).toBe('x'.repeat(256));
  });
});

describe('truncation qualifiers on zero-spend and filtered-empty', () => {
  function manyKeys(usage: number) {
    return Array.from({ length: 100 }, (_, i) =>
      keyFixture({ hash: `hash-${i}`, name: `Key ${i}`, usage, limit: 50, limit_remaining: 40 })
    );
  }

  it('qualifies the genuine-zero header phrase to the loaded keys at 100 rows', async () => {
    givenApi({ fetchApiKeys: manyKeys(0) });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText(/100\+ keys/)).toBeTruthy());
    expect(result.getByText(/no spend yet in loaded keys/)).toBeTruthy();
  });

  it('qualifies filtered-empty titles and bodies to the loaded keys when truncated', async () => {
    givenApi({ fetchApiKeys: manyKeys(1) });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText(/100\+ keys/)).toBeTruthy());

    await fireEvent.press(result.getByLabelText(/Uncapped, 0\+ keys/));
    await waitFor(() =>
      expect(result.getByText('No uncapped keys in the loaded keys')).toBeTruthy()
    );

    await userEvent.type(result.getByTestId('keys-search'), 'zzz-no-match');
    await waitFor(() =>
      expect(
        result.getByText('No uncapped keys match “zzz-no-match” in the loaded keys')
      ).toBeTruthy()
    );
    expect(result.getByText(/Results cover the loaded keys only/)).toBeTruthy();
  });
});

describe('retained-empty after a failed refresh', () => {
  it('softens "No API keys yet" to the last-read claim when the refresh fails', async () => {
    givenApi({ fetchApiKeys: [] });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('No API keys yet')).toBeTruthy());

    (mockedOpenrouter.fetchApiKeys as jest.Mock).mockRejectedValueOnce(
      new ApiError({ kind: 'server', message: 'Keys exploded on refetch.' })
    );
    const list = result.getByTestId('keys-list');
    const refreshControl = (
      list.props as { refreshControl?: { props: { onRefresh?: () => void } } }
    ).refreshControl;
    await act(async () => {
      refreshControl?.props.onRefresh?.();
    });
    await waitFor(() => expect(result.getByText('No keys in the last read')).toBeTruthy());
    expect(result.queryByText('No API keys yet')).toBeNull();
    // The Create CTA survives the softening.
    expect(result.getAllByText('Create key')).toHaveLength(1);
  });
});

describe('unnamed key rows', () => {
  it('leads the subtitle with the date instead of repeating the title label', async () => {
    const created = formatTimestamp('2026-01-01T00:00:00Z');
    givenApi({
      fetchApiKeys: [
        keyFixture({
          hash: 'hash-unnamed',
          name: null,
          label: 'sk-or-v1-unnamed…unnamed',
          usage: 10,
        }),
        keyFixture({
          hash: 'hash-named',
          name: 'Named key',
          label: 'sk-or-v1-named…named0',
          usage: 5,
        }),
      ],
    });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('sk-or-v1-unnamed…unnamed')).toBeTruthy());
    // The label appears once (as the title); the subtitle is the date alone.
    expect(result.getAllByText('sk-or-v1-unnamed…unnamed')).toHaveLength(1);
    expect(result.getByText(created)).toBeTruthy();
    // A named row keeps label · date (no duplication there).
    expect(result.getByText(`sk-or-v1-named…named0 · ${created}`)).toBeTruthy();
  });
});

describe('row trailing column, disabled tone and static meters', () => {
  it('rides ListRow trailingBelow (45% cap, top-pinned) and de-emphasises disabled spend', async () => {
    givenApi({
      fetchApiKeys: [
        keyFixture({ hash: 'hash-capped', name: 'Capped key', usage: 10, limit: 50 }),
        keyFixture({
          hash: 'hash-uncapped',
          name: 'Uncapped key',
          usage: 5,
          limit: null,
          limit_remaining: null,
        }),
        keyFixture({
          hash: 'hash-disabled',
          name: 'Disabled key',
          usage: 1,
          limit: 50,
          disabled: true,
        }),
      ],
    });
    const result = await renderScreen(
      <>
        <KeysScreen />
        <ThemeProbe />
      </>
    );
    await waitFor(() => expect(result.getByText('Capped key')).toBeTruthy());

    // No hand-built trailing column: value/detail/chip ride `ListRow`'s
    // shared trailing-value column (45% cap), and the row body pins to
    // the top (`alignItems: 'flex-start'` merged last) so the spend
    // value never zigzags vertically with the trailing height.
    expect(result.queryAllByTestId('key-row-trailing')).toHaveLength(0);
    const hostStyles = allHostStyles(result.root);
    const cappedColumns = hostStyles.filter((s) => s.maxWidth === '45%');
    expect(cappedColumns).toHaveLength(3);
    const topPinnedRows = hostStyles.filter(
      (s) => s.flexDirection === 'row' && s.alignItems === 'flex-start' && s.minHeight === 56
    );
    expect(topPinnedRows).toHaveLength(3);
    // Chip precedence in the stack: uncapped and disabled rows carry
    // their chip under the value; the capped row carries none.
    expect(result.getByText('No spend cap')).toBeTruthy();
    expect(result.getByText('Disabled')).toBeTruthy();

    // Disabled spend and title render in the secondary tone, live ones in
    // primary (host-observable via the flattened Text colours against the
    // theme). The title de-emphasis is tone-only via `titleTone`: the row
    // stays pressable and enabled.
    const textColor = (text: string) =>
      (StyleSheet.flatten(result.getByText(text).props.style as never) as Record<string, unknown>)
        .color;
    expect(capturedColors).not.toBeNull();
    expect(textColor('$10.00')).toBe(capturedColors?.text);
    expect(textColor('$5.00')).toBe(capturedColors?.text);
    expect(textColor('$1.00')).toBe(capturedColors?.textSecondary);
    expect(textColor('Capped key')).toBe(capturedColors?.text);
    expect(textColor('Disabled key')).toBe(capturedColors?.textSecondary);

    // Both capped rows still render their (static) meter tracks.
    expect(result.getAllByTestId('progress-track', { includeHiddenElements: true })).toHaveLength(
      2
    );
  });
});

describe('filter pills share one row', () => {
  it('lays the pills out as equal flex thirds with no wrap', async () => {
    givenApi({
      fetchApiKeys: [
        keyFixture({ hash: 'hash-a', name: 'Alpha key', usage: 10 }),
        keyFixture({ hash: 'hash-b', name: 'Beta key', usage: 5 }),
      ],
    });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());

    const pill = result.getByLabelText(/All, 2 keys/);
    const rawStyle = pill.props.style as unknown;
    const resolvedStyle =
      typeof rawStyle === 'function'
        ? (rawStyle as (state: { pressed: boolean }) => unknown)({ pressed: false })
        : rawStyle;
    const flat = StyleSheet.flatten(resolvedStyle as never) as Record<string, unknown>;
    expect(flat.flex).toBe(1);
    expect(flat.minWidth).toBe(0);

    const row = pill.parent;
    const rowFlat = StyleSheet.flatten(row?.props.style as never) as Record<string, unknown>;
    expect(rowFlat.flexDirection).toBe('row');
    expect(rowFlat.flexWrap).toBeUndefined();

    // The label wraps to two lines instead of ellipsising the count at
    // large type (the visible label must keep matching the spoken one).
    expect(result.getByText(/All · 2/).props.numberOfLines).toBe(2);
  });
});

describe('uncapped warning row affordance', () => {
  it('insets to the card text column and carries a trailing chevron', async () => {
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
    await waitFor(() => expect(result.getByText(/1 key uncapped — set a cap/)).toBeTruthy());

    const warningRow = result.getByLabelText(/uncapped — set a cap\. Show uncapped keys/);
    const rawStyle = warningRow.props.style as unknown;
    const resolvedStyle =
      typeof rawStyle === 'function'
        ? (
            rawStyle as (state: {
              pressed: boolean;
              hovered?: boolean;
              focused?: boolean;
            }) => unknown
          )({ pressed: false })
        : rawStyle;
    const flat = StyleSheet.flatten(resolvedStyle as never) as Record<string, unknown>;
    expect(flat.paddingHorizontal).toBe(Spacing.lg);
    // Warning glyph (a SymbolView) plus the trailing chevron glyph (the
    // static SVG stroke `Icon` dispatches unlabelled chevrons to), both
    // rendered.
    expect(countHostType(warningRow, 'ViewManagerAdapter_SymbolModule')).toBe(1);
    expect(countHostType(warningRow, 'RNSVGPath')).toBe(1);

    // Pressing the warning row applies the Uncapped filter.
    await fireEvent.press(warningRow);
    await waitFor(() => expect(result.getByText('Beta key')).toBeTruthy());
    expect(result.queryByText('Alpha key')).toBeNull();
    expect(result.getByLabelText(/Uncapped, 1 key/).props.accessibilityState).toMatchObject({
      selected: true,
      checked: true,
    });
  });
});

describe('settled screen does not re-render per credential probe', () => {
  it('commits zero times when isRevalidating flips around a foreground verify', async () => {
    let commits = 0;
    givenApi({ fetchApiKeys: [keyFixture({})] });
    const result = await renderScreen(
      <React.Profiler
        id="keys-screen"
        onRender={() => {
          commits += 1;
        }}
      >
        <KeysScreen />
      </React.Profiler>
    );
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
    await act(async () => {});
    commits = 0;
    await act(async () => {
      useCredentialStore.setState({ isRevalidating: true });
    });
    await act(async () => {
      useCredentialStore.setState({ isRevalidating: false });
    });
    expect(commits).toBe(0);
    expect(result.getByText('Alpha key')).toBeTruthy();
  });
});

describe('list expiry surface', () => {
  it('chips expired keys (never over Disabled), drops the Uncapped chip on expired-uncapped, and speaks expiry', async () => {
    givenApi({
      fetchApiKeys: [
        keyFixture({
          hash: 'hash-exp-capped',
          name: 'Expired capped',
          expires_at: '2020-01-01T00:00:00Z',
        }),
        keyFixture({
          hash: 'hash-exp-uncapped',
          name: 'Expired uncapped',
          limit: null,
          limit_remaining: null,
          expires_at: '2020-01-01T00:00:00Z',
        }),
        keyFixture({
          hash: 'hash-exp-disabled',
          name: 'Expired disabled',
          disabled: true,
          expires_at: '2020-01-01T00:00:00Z',
        }),
        keyFixture({
          hash: 'hash-soon',
          name: 'Soon key',
          expires_at: new Date(Date.now() + 5 * 86_400_000).toISOString(),
        }),
        keyFixture({ hash: 'hash-live', name: 'Live key' }),
      ],
    });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Expired capped')).toBeTruthy());

    // Capped-expired and uncapped-expired both wear "Expired"; the
    // disabled+expired row keeps precedence (Disabled), and the
    // expired-uncapped row loses its visual Uncapped chip to it.
    expect(result.getAllByText('Expired')).toHaveLength(2);
    expect(result.getByText('Disabled')).toBeTruthy();
    // Expiring-soon is visual here too, not spoken-only (the detail
    // screen chips the identical state).
    expect(result.getAllByText('Expiring soon')).toHaveLength(1);
    expect(result.queryByText('No spend cap')).toBeNull();

    // The spoken label always carries the expiry fact, soon included.
    expect(result.getByLabelText(/Expired capped, expired,/)).toBeTruthy();
    expect(result.getByLabelText(/Expired uncapped, expired,.*no spend cap/)).toBeTruthy();
    expect(result.getByLabelText(/Soon key, expiring soon,/)).toBeTruthy();
    expect(result.getByLabelText(/Live key,/)).toBeTruthy();
    expect(result.getByLabelText(/Live key/).props.accessibilityLabel).not.toMatch(/expir/);
  });
});

describe('capped percent printed once', () => {
  it('drops the ListRow percent detail (meter caption + spoken label still carry it)', async () => {
    givenApi({ fetchApiKeys: [keyFixture({})] });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());

    expect(result.queryByText('20% of cap', { includeHiddenElements: true })).toBeNull();
    expect(result.getAllByText('20%', { includeHiddenElements: true })).toHaveLength(1);
    expect(result.getByLabelText(/20% of a \$50\.00 cap/)).toBeTruthy();
  });
});

describe('create name code-point cap', () => {
  const ASTRAL = '\u{1F600}';

  it('caps by code points and drops unpaired surrogates', () => {
    // 255 ASCII + one astral char = 256 code points in 257 UTF-16 units:
    // a unit-based slice(0, 256) would split the pair into a lone surrogate.
    expect(capKeyNameForSubmit('a'.repeat(255) + ASTRAL)).toBe('a'.repeat(255) + ASTRAL);
    expect(capKeyNameForSubmit('a'.repeat(256) + ASTRAL)).toBe('a'.repeat(256));
    expect(capKeyNameForSubmit(ASTRAL.repeat(300))).toBe(ASTRAL.repeat(256));
    // Lone surrogates already in state (platform maxLength truncation)
    // are dropped, not counted toward the cap.
    expect(capKeyNameForSubmit('ab\uD83Dcd')).toBe('abcd');
    expect(capKeyNameForSubmit('\uDE00x')).toBe('x');
  });

  it('submits an astral-boundary name whole, with no lone surrogate', async () => {
    givenApi({ fetchApiKeys: [keyFixture({})], createApiKey: CREATED_KEY });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
    await fireEvent.press(result.getByTestId('create-key-button'));
    const input = await result.findByTestId('create-key-name');
    await userEvent.type(input, 'a'.repeat(255) + ASTRAL);
    await fireEvent.press(result.getByTestId('create-key-submit'));
    await waitFor(() => expect(mockedOpenrouter.createApiKey).toHaveBeenCalled());
    const submitted = (mockedOpenrouter.createApiKey as jest.Mock).mock.calls[0]?.[0];
    // The harness field truncates by UTF-16 units under maxLength, so the
    // submitted name is either the whole astral char at code point 256 or
    // the 255 ASCII chars with the split pair dropped by the submit cap —
    // either way it starts with the 255 a's, stays within 256 code
    // points, and never carries a lone surrogate to the server.
    expect(submitted.name.startsWith('a'.repeat(255))).toBe(true);
    expect([...submitted.name].length).toBeLessThanOrEqual(256);
    expect(
      [...submitted.name].every((ch) => {
        const cp = ch.codePointAt(0) ?? 0;
        return cp < 0xd800 || cp > 0xdfff;
      })
    ).toBe(true);
  });
});

describe('clear-search focus restoration', () => {
  const originalOS = Platform.OS;
  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
  });

  it('in-field Clear empties the query and returns focus to the search input', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    const focusSpy = jest
      .spyOn(AccessibilityInfo, 'setAccessibilityFocus')
      .mockImplementation(() => {});
    try {
      givenApi({ fetchApiKeys: [keyFixture({})] });
      const result = await renderScreen(<KeysScreen />);
      await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
      const search = result.getByTestId('keys-search');
      await userEvent.type(search, 'zzz-no-match');
      await waitFor(() => expect(result.getByText(/No keys match/)).toBeTruthy());

      focusSpy.mockClear();
      await fireEvent.press(result.getByLabelText('Clear search'));

      await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
      expect(result.getByTestId('keys-search').props.value).toBe('');
      // Focus landed back on the input (iOS accessibility focus), not nowhere.
      expect(focusSpy).toHaveBeenCalled();
    } finally {
      focusSpy.mockRestore();
    }
  });

  it('filtered-empty "Clear search and filters" restores the list', async () => {
    givenApi({ fetchApiKeys: [keyFixture({})] });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
    await userEvent.type(result.getByTestId('keys-search'), 'zzz-no-match');
    await waitFor(() => expect(result.getByText(/No keys match/)).toBeTruthy());

    await fireEvent.press(result.getByText('Clear search and filters'));

    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
    expect(result.getByTestId('keys-search').props.value).toBe('');
    expect(result.queryByText(/No keys match/)).toBeNull();
  });
});

describe('retained-empty while merely offline', () => {
  it('says offline — never that a refresh failed, and no pull instruction', async () => {
    givenApi({ fetchApiKeys: [] });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('No API keys yet')).toBeTruthy());

    onlineManager.setOnline(false);
    try {
      await waitFor(() =>
        expect(
          result.getByText(/You are offline\. The last successful read found no keys/)
        ).toBeTruthy()
      );
      expect(result.queryByText(/refreshing failed/)).toBeNull();
      expect(result.queryByText(/Pull to refresh/)).toBeNull();
    } finally {
      onlineManager.setOnline(true);
    }
  });
});

describe('pull-to-refresh gate and title on the list control', () => {
  // The FlatList's `refreshControl` element is now the `KeysRefreshControl`
  // descendant: it carries `refreshing`/`onRefresh`/`title` through, while
  // `enabled` and the spinner tints are decided inside it from Screen's
  // deadline-retired refresh-disabled context. So title/onRefresh are read
  // off the element the list was handed, and enabled/colors off the
  // native control it renders.
  function refreshControlProps(result: Awaited<ReturnType<typeof renderScreen>>) {
    const list = result.getByTestId('keys-list');
    return (list.props as { refreshControl?: { props: Record<string, unknown> } }).refreshControl
      ?.props;
  }

  function nativeRefreshControlProps(result: Awaited<ReturnType<typeof renderScreen>>) {
    // RNTL 14's `root` is a host-only tree (and UNSAFE_getByType is gone),
    // so the composite RefreshControl's props are read off its fiber: find
    // the native refresh host node, then walk its fiber `return` chain to
    // the RefreshControl fiber the activity suite's precedent walks.
    type FiberLike = {
      type?: unknown;
      return?: FiberLike | null;
      memoizedProps?: Record<string, unknown> | null;
    };
    let hostFiber: FiberLike | undefined;
    const walk = (node: unknown): void => {
      if (!node || typeof node !== 'object' || hostFiber) return;
      const current = node as {
        type?: unknown;
        children?: unknown;
        unstable_fiber?: FiberLike;
      };
      if (current.type === 'RCTRefreshControl' || current.type === 'AndroidSwipeRefreshLayout') {
        hostFiber = current.unstable_fiber;
        return;
      }
      if (Array.isArray(current.children)) current.children.forEach(walk);
    };
    walk(result.root);
    let fiber = hostFiber;
    while (fiber) {
      if (fiber.type === RefreshControl) return fiber.memoizedProps ?? undefined;
      fiber = fiber.return ?? undefined;
    }
    return undefined;
  }

  it('carries the last-updated title and stays enabled with no Retry-After running', async () => {
    givenApi({ fetchApiKeys: [keyFixture({})] });
    const result = await renderScreen(
      <>
        <KeysScreen />
        <ThemeProbe />
      </>
    );
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
    expect(String(refreshControlProps(result)?.title)).toMatch(/Updated/);
    const control = nativeRefreshControlProps(result);
    expect(control?.enabled).toBe(true);
    // The spinner never takes the brand accent: both tints are the
    // tertiary step, matching Screen's own control.
    const theme = capturedColors;
    if (!theme) throw new Error('theme probe did not capture the theme colors');
    expect(control?.tintColor).toBe(theme.textTertiary);
    expect(control?.colors).toEqual([theme.textTertiary]);
    expect(control?.colors).not.toContain(theme.accent);
  });

  it('disables the pull while a failed refetch’s Retry-After is still running', async () => {
    givenApi({ fetchApiKeys: [keyFixture({})] });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());

    (mockedOpenrouter.fetchApiKeys as jest.Mock).mockRejectedValueOnce(
      new ApiError({
        kind: 'server',
        message: 'Slow down.',
        retryAfterUntil: Date.now() + 60_000,
      })
    );
    const onRefresh = refreshControlProps(result)?.onRefresh as (() => void) | undefined;
    await act(async () => {
      onRefresh?.();
    });

    await waitFor(() => expect(nativeRefreshControlProps(result)?.enabled).toBe(false));
  });
});

describe('round-9 keys regressions', () => {
  it('reserves the revealed height scaled by fontScale (2x: 6 lines x 18dp x 2)', async () => {
    const originalWindow = Dimensions.get('window');
    const originalScreen = Dimensions.get('screen');
    const LONG_KEY = `sk-or-v1-${'a1b2c3d4'.repeat(9)}`;
    try {
      const win = { width: 360, height: 800, scale: 2, fontScale: 2 };
      Dimensions.set({ window: win, screen: win } as never);
      givenApi({
        fetchApiKeys: [keyFixture({})],
        createApiKey: { ...CREATED_KEY, key: LONG_KEY },
      });
      const result = await renderScreen(<KeysScreen />);
      await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
      await fireEvent.press(result.getByTestId('create-key-button'));
      await userEvent.type(await result.findByTestId('create-key-name'), 'Fresh key');
      await fireEvent.press(result.getByTestId('create-key-submit'));
      await waitFor(() => expect(result.getByText('Your new key')).toBeTruthy());

      const reservedHeight = (testID: string) =>
        (
          StyleSheet.flatten(result.getByTestId(testID).parent?.props.style as never) as Record<
            string,
            unknown
          >
        ).minHeight;
      // 81-char key at chunkSize 15 (360dp/2x) = 6 lines; 6 x 18 x 2 = 216.
      // An unscaled reserve would read 108 and jump ~108dp on Show.
      expect(reservedHeight('created-key-masked')).toBe(216);
      await fireEvent.press(result.getByLabelText('Show the key'));
      expect(reservedHeight('created-key-value')).toBe(216);
    } finally {
      Dimensions.set({ window: originalWindow, screen: originalScreen } as never);
    }
  });

  it('stretches the sheet action rows so wrapped partners share one height', async () => {
    givenApi({ fetchApiKeys: [keyFixture({})] });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
    await fireEvent.press(result.getByTestId('create-key-button'));
    await result.findByTestId('create-key-name');
    const styles = allHostStyles(result.root);
    expect(styles.some((s) => s.flexWrap === 'wrap' && s.alignItems === 'stretch')).toBe(true);
    expect(styles.some((s) => s.flexWrap === 'wrap' && s.alignItems === 'center')).toBe(false);
  });

  it('reserves the pinned block in the credential-pending skeleton, then lands the real one', async () => {
    let releaseList: (value: unknown) => void = () => {};
    givenApi({ fetchApiKeys: [keyFixture({})] });
    // Hold the first read open so the loaded-but-pending state is
    // observable: the pinned title/Create mount there, but the search row
    // keys off loaded keys — the skeleton bars must reserve its place or
    // the cards teleport twice (credential → loaded, loaded → data).
    (mockedOpenrouter.fetchApiKeys as jest.Mock).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseList = resolve;
        })
    );
    const result = await renderScreen(<KeysScreen />, { hydrated: false });
    await waitFor(() => expect(result.getByTestId('keys-pending-pinned')).toBeTruthy());
    expect(result.getByTestId('keys-search-skeleton')).toBeTruthy();
    expect(result.queryByTestId('create-key-button')).toBeNull();

    await act(async () => {
      useCredentialStore.setState({ hydrated: true });
    });
    expect(result.queryByTestId('keys-pending-pinned')).toBeNull();
    expect(result.getByTestId('keys-pinned-create')).toBeTruthy();
    expect(result.getByTestId('create-key-button')).toBeTruthy();
    expect(result.getByTestId('keys-search-skeleton')).toBeTruthy();
    expect(result.queryByTestId('keys-search')).toBeNull();

    await act(async () => {
      releaseList([keyFixture({})]);
    });
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
    expect(result.queryByTestId('keys-search-skeleton')).toBeNull();
    expect(result.getByTestId('keys-search')).toBeTruthy();
  });

  it('pluralises truncated "1+" counts in the pill label and the uncapped warning row', async () => {
    givenApi({
      fetchApiKeys: Array.from({ length: 100 }, (_, i) =>
        keyFixture({
          hash: `hash-${i}`,
          name: `Key ${i}`,
          usage: 1,
          limit: i === 0 ? null : 50,
          limit_remaining: i === 0 ? null : 40,
        })
      ),
    });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText(/100\+ keys/)).toBeTruthy());
    // Exactly 1 uncapped in the loaded (truncated) page: never "1+ key".
    expect(result.getByLabelText(/Uncapped, 1\+ keys/)).toBeTruthy();
    expect(result.getByText(/1\+ keys uncapped — set a cap/)).toBeTruthy();
    expect(
      result.getByLabelText(/1\+ keys uncapped — set a cap\. Show uncapped keys/)
    ).toBeTruthy();
  });

  it('does not match the "Unnamed key" fallback title when searching', async () => {
    givenApi({
      fetchApiKeys: [
        keyFixture({ hash: 'hash-unnamed', name: null, label: null, usage: 10 }),
        keyFixture({
          hash: 'hash-labelled',
          name: null,
          label: 'sk-or-v1-rotsecret…cret',
          usage: 5,
        }),
      ],
    });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Unnamed key')).toBeTruthy());

    await userEvent.type(result.getByTestId('keys-search'), 'unnamed');
    await waitFor(() => expect(result.getByText(/No keys match “unnamed”/)).toBeTruthy());
    expect(result.queryByText('Unnamed key')).toBeNull();

    await fireEvent.press(result.getByLabelText('Clear search'));
    await userEvent.type(result.getByTestId('keys-search'), 'rotsecret');
    await waitFor(() => expect(result.getByText('sk-or-v1-rotsecret…cret')).toBeTruthy());
  });

  it('qualifies the footer sort claim when spend is unreported', async () => {
    givenApi({
      fetchApiKeys: [
        keyFixture({ hash: 'hash-a', name: 'Alpha key', usage: 10 }),
        keyFixture({ hash: 'hash-b', name: 'Beta key', usage: null }),
      ],
    });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
    await waitFor(() =>
      expect(result.getByText(/Keys whose spend was not reported are listed last/)).toBeTruthy()
    );
  });

  it('mints once on a synchronous double activation before the pending commit (single-flight latch)', async () => {
    let releaseCreate: (value: typeof CREATED_KEY) => void = () => {};
    givenApi({ fetchApiKeys: [keyFixture({})] });
    (mockedOpenrouter.createApiKey as jest.Mock).mockImplementationOnce(
      () =>
        new Promise<typeof CREATED_KEY>((resolve) => {
          releaseCreate = resolve;
        })
    );
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
    await fireEvent.press(result.getByTestId('create-key-button'));
    await userEvent.type(await result.findByTestId('create-key-name'), 'Fresh key');

    // Capture the press handler as rendered enabled, then fire it twice
    // in one tick — the second activation lands before any disabled
    // commit could disarm the Button, so only the synchronous latch in
    // `handleCreate` can stop the duplicate mint. (The host node's
    // props carry no handler in RNTL 14, so walk its fiber to the
    // composite Pressable's memoized onPress — the same technique the
    // refresh-control suite below uses.)
    type FiberLike = {
      type?: unknown;
      return?: FiberLike | null;
      memoizedProps?: Record<string, unknown> | null;
    };
    let hostFiber: FiberLike | undefined;
    const walkHosts = (node: unknown): void => {
      if (!node || typeof node !== 'object' || hostFiber) return;
      const current = node as {
        props?: { testID?: unknown };
        children?: unknown;
        unstable_fiber?: FiberLike;
      };
      if (current.props?.testID === 'create-key-submit') {
        hostFiber = current.unstable_fiber;
        return;
      }
      if (Array.isArray(current.children)) current.children.forEach(walkHosts);
    };
    walkHosts(result.root);
    // The composite Pressable fiber is identified by its own props
    // (testID + onPress), not type identity — RN's forwardRef type
    // object is not `===` the imported `Pressable` under Jest.
    let onPress: (() => void) | undefined;
    for (let fiber: FiberLike | null | undefined = hostFiber; fiber; fiber = fiber.return) {
      const props = fiber.memoizedProps;
      if (props?.testID === 'create-key-submit' && typeof props.onPress === 'function') {
        onPress = props.onPress as () => void;
        break;
      }
    }
    expect(typeof onPress).toBe('function');
    await act(async () => {
      onPress?.();
      onPress?.();
    });
    // The mutation executes on a microtask after `mutate()` returns;
    // both activations already happened in the tick above, so by the
    // time the mock runs, a missing latch would show two calls here.
    await waitFor(() => expect(mockedOpenrouter.createApiKey).toHaveBeenCalledTimes(1));

    releaseCreate(CREATED_KEY);
    await waitFor(() => expect(result.getByText('Your new key')).toBeTruthy());
    expect(mockedOpenrouter.createApiKey).toHaveBeenCalledTimes(1);
  });

  it('omits the header spend segment when two huge usages overflow the total', async () => {
    givenApi({
      fetchApiKeys: [
        keyFixture({ hash: 'hash-a', name: 'Alpha key', usage: 1e308 }),
        keyFixture({ hash: 'hash-b', name: 'Beta key', usage: 1e308 }),
      ],
    });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
    const summary = result.getByText(/2 keys/);
    const text = String(summary.props.children);
    expect(text).toContain('2 keys');
    // Never the bare dash of formatMoney(Infinity): "— spent" / "—+ spent".
    expect(text).not.toContain('spent');
    expect(text).not.toContain('—');
    expect(result.queryByText(/—\+? spent/)).toBeNull();
  });

  it('announces "Key created" only after the capture gates pass, not during the engage', async () => {
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    let releaseCapture: () => void = () => {};
    screenCapture.preventScreenCaptureAsync.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseCapture = () => resolve();
        })
    );
    try {
      givenApi({ fetchApiKeys: [keyFixture({})], createApiKey: CREATED_KEY });
      const result = await renderScreen(<KeysScreen />);
      await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
      await fireEvent.press(result.getByTestId('create-key-button'));
      await userEvent.type(await result.findByTestId('create-key-name'), 'Fresh key');
      await fireEvent.press(result.getByTestId('create-key-submit'));
      await waitFor(() => expect(mockedOpenrouter.createApiKey).toHaveBeenCalledTimes(1));
      // Reveal not landed yet (capture engage in flight): silence.
      expect(announceSpy).not.toHaveBeenCalledWith(
        'Key created. It is shown once — it cannot be retrieved again.'
      );
      releaseCapture();
      await waitFor(() => expect(result.getByText('Your new key')).toBeTruthy());
      await waitFor(() =>
        expect(announceSpy).toHaveBeenCalledWith(
          'Key created. It is shown once — it cannot be retrieved again.'
        )
      );
    } finally {
      announceSpy.mockRestore();
    }
  });

  it('announces the load error on the skeleton→error transition (announceOnMount)', async () => {
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      givenApi({ fetchApiKeys: [keyFixture({})] });
      givenApiFailure('fetchApiKeys', new ApiError({ kind: 'server', message: 'Keys exploded.' }));
      const result = await renderScreen(<KeysScreen />);
      await waitFor(() => expect(result.getByText('Keys exploded.')).toBeTruthy());
      expect(announceSpy).toHaveBeenCalledWith('Keys exploded.');
    } finally {
      announceSpy.mockRestore();
    }
  });

  it('announces a rejected create and clears the latch so a retry can mint', async () => {
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      givenApi({ fetchApiKeys: [keyFixture({})], createApiKey: CREATED_KEY });
      (mockedOpenrouter.createApiKey as jest.Mock).mockRejectedValueOnce(
        new ApiError({ kind: 'forbidden', message: 'Create was forbidden.' })
      );
      const result = await renderScreen(<KeysScreen />);
      await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
      await fireEvent.press(result.getByTestId('create-key-button'));
      await userEvent.type(await result.findByTestId('create-key-name'), 'Fresh key');
      await fireEvent.press(result.getByTestId('create-key-submit'));
      await waitFor(() => expect(result.getByText('Create was forbidden.')).toBeTruthy());
      expect(announceSpy).toHaveBeenCalledWith('Create was forbidden.');

      // Latch cleared on error: a second submit mints for real.
      await fireEvent.press(result.getByTestId('create-key-submit'));
      await waitFor(() => expect(result.getByText('Your new key')).toBeTruthy());
      expect(mockedOpenrouter.createApiKey).toHaveBeenCalledTimes(2);
    } finally {
      announceSpy.mockRestore();
    }
  });

  it('mirrors checked in the filter pills’ accessibilityState (TalkBack radio)', async () => {
    givenApi({
      fetchApiKeys: [
        keyFixture({ hash: 'hash-a', name: 'Alpha key', usage: 10 }),
        keyFixture({ hash: 'hash-b', name: 'Beta key', usage: 5 }),
      ],
    });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
    expect(result.getByLabelText(/All, 2 keys/).props.accessibilityState).toMatchObject({
      selected: true,
      checked: true,
    });
    expect(result.getByLabelText(/Uncapped, 0 keys/).props.accessibilityState).toMatchObject({
      selected: false,
      checked: false,
    });
  });

  it('caps the search field at 512 and the cap field at 32, slice-enforced', async () => {
    givenApi({ fetchApiKeys: [keyFixture({})] });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());

    await fireEvent.press(result.getByTestId('create-key-button'));
    const cap = await result.findByTestId('create-key-cap');
    expect(cap.props.maxLength).toBe(32);
    await fireEvent.changeText(cap, '9'.repeat(50));
    expect(result.getByTestId('create-key-cap').props.value).toHaveLength(32);
    await fireEvent.press(result.getByText('Cancel'));

    const search = result.getByTestId('keys-search');
    expect(search.props.maxLength).toBe(512);
    await fireEvent.changeText(search, 'x'.repeat(600));
    expect(result.getByTestId('keys-search').props.value).toHaveLength(512);
  });

  it('makes the web reveal heading programmatically focusable for the latched focus move', async () => {
    const originalOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    try {
      givenApi({ fetchApiKeys: [keyFixture({})], createApiKey: CREATED_KEY });
      const result = await renderScreen(<KeysScreen />);
      await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
      await fireEvent.press(result.getByTestId('create-key-button'));
      await userEvent.type(await result.findByTestId('create-key-name'), 'Fresh key');
      await fireEvent.press(result.getByTestId('create-key-submit'));
      await waitFor(() => expect(result.getByTestId('created-key-masked')).toBeTruthy());
      // tabIndex -1 is what lets `deliverRevealFocus` DOM-focus the
      // heading (the harness has no DOM, so the focus() call itself is
      // not observable here; the iOS twin pins the a11y-focus half).
      expect(result.getByText('New key').props.tabIndex).toBe(-1);
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    }
  });

  it('restores the list on web filtered-empty clear (focus lands on the search input)', async () => {
    const originalOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    try {
      givenApi({ fetchApiKeys: [keyFixture({})] });
      const result = await renderScreen(<KeysScreen />);
      await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
      await userEvent.type(result.getByTestId('keys-search'), 'zzz-no-match');
      await waitFor(() => expect(result.getByText(/No keys match/)).toBeTruthy());
      await fireEvent.press(result.getByText('Clear search and filters'));
      await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
      expect(result.getByTestId('keys-search').props.value).toBe('');
      expect(result.queryByText(/No keys match/)).toBeNull();
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    }
  });
});

describe('sibling-wipe external clear (create sheet)', () => {
  it('kills the reveal and releases capture when a sibling tab wipes while it shows', async () => {
    givenApi({ fetchApiKeys: [keyFixture({})], createApiKey: CREATED_KEY });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
    await fireEvent.press(result.getByTestId('create-key-button'));
    await userEvent.type(await result.findByTestId('create-key-name'), 'Fresh key');
    await fireEvent.press(result.getByTestId('create-key-submit'));
    await waitFor(() => expect(result.getByTestId('created-key-masked')).toBeTruthy());

    await act(async () => {
      fireExternalClear();
    });

    await waitFor(() => expect(result.queryByText('Your new key')).toBeNull());
    expect(result.queryByTestId('created-key-masked')).toBeNull();
    expect(result.queryByText('Copy key')).toBeNull();
    await waitFor(() => expect(screenCapture.allowScreenCaptureAsync).toHaveBeenCalled());
  });

  it('does not resurrect the reveal when the wipe lands during the capture engage', async () => {
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    let releaseCapture: () => void = () => {};
    screenCapture.preventScreenCaptureAsync.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseCapture = () => resolve();
        })
    );
    try {
      givenApi({ fetchApiKeys: [keyFixture({})], createApiKey: CREATED_KEY });
      const result = await renderScreen(<KeysScreen />);
      await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
      await fireEvent.press(result.getByTestId('create-key-button'));
      await userEvent.type(await result.findByTestId('create-key-name'), 'Fresh key');
      await fireEvent.press(result.getByTestId('create-key-submit'));
      await waitFor(() => expect(mockedOpenrouter.createApiKey).toHaveBeenCalledTimes(1));

      await act(async () => {
        fireExternalClear();
      });
      releaseCapture();
      await waitFor(() => expect(screenCapture.allowScreenCaptureAsync).toHaveBeenCalled());

      // The gated continuation released the hold and showed nothing —
      // and never announced a reveal that the wipe suppressed.
      expect(result.queryByText('Your new key')).toBeNull();
      expect(result.queryByTestId('created-key-value')).toBeNull();
      expect(announceSpy).not.toHaveBeenCalledWith(
        'Key created. It is shown once — it cannot be retrieved again.'
      );
      expect(mockedOpenrouter.createApiKey).toHaveBeenCalledTimes(1);
    } finally {
      announceSpy.mockRestore();
    }
  });

  it('compare-clears a copy whose write lands after a sibling wipe', async () => {
    givenApi({ fetchApiKeys: [keyFixture({})], createApiKey: CREATED_KEY });
    const result = await renderScreen(<KeysScreen />);
    await waitFor(() => expect(result.getByText('Alpha key')).toBeTruthy());
    await fireEvent.press(result.getByTestId('create-key-button'));
    await userEvent.type(await result.findByTestId('create-key-name'), 'Fresh key');
    await fireEvent.press(result.getByTestId('create-key-submit'));
    await waitFor(() => expect(result.getByText('Your new key')).toBeTruthy());

    clipboard.getStringAsync.mockResolvedValue('sk-or-v1-created-secret');
    let resolveCopy: (value: boolean) => void = () => {};
    clipboard.setStringAsync.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          resolveCopy = resolve;
        })
    );
    await fireEvent.press(result.getByText('Copy key'));

    await act(async () => {
      fireExternalClear();
    });
    resolveCopy(true);

    // The late registration is immediately compare-cleared: the wipe's
    // "deleted when all local data deleted" survives this copy.
    await waitFor(() => expect(clipboard.setStringAsync).toHaveBeenCalledWith(''));
  });
});
