/**
 * Key detail screen — the one link off the app that has to name a single key.
 *
 * Spec §7.2 (Keys) and §4.2 (sign out) both land on the same requirement: this
 * app cannot revoke a key at the account level, so it owes the user a deep link
 * to `https://openrouter.ai/keys/<hash>`. The helper for that
 * (`openRouterKeyUrl`) existed, documented as "what spec §7.2 calls for", and
 * was wired to nothing — the screen sent users to the account's key *list*
 * instead, which on a page of keys is a hunt for the one that was just named.
 *
 * The hash is taken from the record when the record carries one and from the
 * route param otherwise: the per-hash route answers with the same object the
 * list does, but a key matched out of the list page always has a `hash` (it is
 * the route parameter that put the screen here).
 */

import { fireEvent } from '@testing-library/react-native';
import React from 'react';
import { Linking } from 'react-native';

import KeyDetailScreen from '../[hash]';
import {
  givenApi,
  givenCredential,
  renderScreen,
  setSearchParams,
  waitFor,
} from '../../../testing/screen';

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

const LINK_ROW = 'Open this key on openrouter.ai';

describe('the key detail screen', () => {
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
