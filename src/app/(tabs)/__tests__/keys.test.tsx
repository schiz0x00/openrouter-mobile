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
import React from 'react';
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
import {
  givenApi,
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
}));

const clipboard = Clipboard as unknown as {
  setStringAsync: jest.Mock<Promise<boolean>, [string]>;
  getStringAsync: jest.Mock<Promise<string>, []>;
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
    // Exactly one meter track: the capped key's. The uncapped row has none.
    expect(result.getAllByTestId('progress-track')).toHaveLength(1);
    expect(result.getByText('$10.00 of $50.00')).toBeTruthy();
    expect(result.queryByText('No spend cap')).toBeNull();
    expect(result.getByText('Uncapped')).toBeTruthy();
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
    expect(result.getByLabelText(/Show absolute time/)).toBeTruthy();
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
    expect(result.getByLabelText('Cap it').props.accessibilityState.selected).toBe(true);
    expect(result.getByLabelText('No limit').props.accessibilityState.selected).toBe(false);
    expect(result.getByLabelText('Monthly').props.accessibilityState.selected).toBe(true);

    await userEvent.type(result.getByTestId('create-key-name'), 'Fresh key');
    await fireEvent.press(result.getByTestId('create-key-submit'));

    await waitFor(() =>
      expect(mockedOpenrouter.createApiKey).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Fresh key',
          limit: 25,
          limit_reset: 'monthly',
          expires_at: null,
        })
      )
    );
  });

  it('attaches the whole-balance warning to the No limit selection', async () => {
    const result = await openCreateSheet();

    await fireEvent.press(result.getByLabelText('No limit'));
    expect(result.getByText('This key can spend the entire balance')).toBeTruthy();
    expect(result.queryByTestId('create-key-cap')).toBeNull();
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
    expect(result.getByLabelText('The new API key').props.value).toBe('sk-or-v1-created-secret');
    return result;
  }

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
    expect(result.getByLabelText('The new API key').props.value).toBe('sk-or-v1-created-secret');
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
    expect(capMeterCaption(keyFixture({ usage: 10, limit: null }))).toBe('No spend cap');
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

    await fireEvent.press(result.getByTestId('screen-web-refresh'));

    await waitFor(() => expect(mockedOpenrouter.fetchApiKeys).toHaveBeenCalled());
  });
});
