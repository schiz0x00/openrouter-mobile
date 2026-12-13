/**
 * BYOK screen — the credential list and its delete confirmation.
 *
 * The screen's job is to not understate the blast radius of an upstream
 * provider key, so the assertions below are about claims rather than layout:
 *
 *   - `null` on `allowed_models`, `allowed_api_key_hashes` and
 *     `allowed_user_ids` is documented "no restriction", not "unknown". A row
 *     that shows nothing for it reads as an unremarkable credential, when it is
 *     the one any OpenRouter key can spend.
 *   - the header states the page it was given as a *page*. "/byok" reports
 *     `total_count`, so printing "1 credential" for an account with 40 hides
 *     the other 39 from the person deciding whether the account is contained.
 *   - a `DELETE` that the server refuses has to say so where it was fired
 *     from — the sheet — and must not follow the user to the next credential,
 *     which is a different key with a different consequence if deleted.
 *
 * The rows come from the `{ data, total_count }` list envelope, so these tests
 * also pin the shape the hook parses.
 */

import { fireEvent } from '@testing-library/react-native';
import React from 'react';

import ByokScreen from '../byok';
import { ApiError } from '../../lib/api/errors';
import { givenApi, givenApiFailure, renderScreen, resetApi, waitFor } from '../../testing/screen';

/** An unremarkable credential: no allowlists, so it is unrestricted. */
const OPENAI = {
  id: 'bk_1',
  provider: 'openai',
  label: 'sk-…9f2',
  name: 'Work laptop',
  workspace_id: null,
  disabled: false,
  is_fallback: false,
  is_required: false,
  is_byok_only: false,
  declared_zdr: false,
  allowed_models: null,
  allowed_api_key_hashes: null,
  allowed_user_ids: null,
  sort_order: 1,
  created_at: '2026-01-02T00:00:00.000Z',
};

const ANTHROPIC = {
  ...OPENAI,
  id: 'bk_2',
  provider: 'anthropic',
  name: 'CI runner',
  label: 'sk-ant-…77c',
  sort_order: 2,
};

beforeEach(() => {
  resetApi();
  givenApi({
    fetchByokCredentials: { data: [], totalCount: 0 },
    fetchProviders: [],
    fetchWorkspaces: [],
  });
});

/**
 * Presses the Delete button of the row at `index`.
 *
 * The rows are sorted by `sort_order`, so the index is stable: 0 is the openai
 * credential and 1 the anthropic one. Written as a helper rather than a bare
 * `getAllByText('Delete')[index]` so an index that no longer exists fails with
 * the list it looked in, instead of a press on `undefined`.
 */
async function pressDelete(result: { getAllByText: (text: string) => unknown[] }, index: number) {
  const buttons = result.getAllByText('Delete');
  const button = buttons[index];
  if (!button) throw new Error(`No Delete button at index ${index} (found ${buttons.length})`);
  await fireEvent.press(button as Parameters<typeof fireEvent.press>[0]);
}

describe('an account whose credentials page is short', () => {
  it('reports the page against the total the route returned', async () => {
    // 40 is what the account has; the page is not the account, and a header
    // that says "1 credential" is a false all-clear on the one screen that
    // enumerates what can act with somebody else's provider keys.
    givenApi({ fetchByokCredentials: { data: [OPENAI], totalCount: 40 } });
    const result = await renderScreen(<ByokScreen />);

    await waitFor(() => expect(result.getByText(/1 of 40 credentials/)).toBeTruthy());
  });

  it('counts the page when the page is the account', async () => {
    givenApi({ fetchByokCredentials: { data: [OPENAI, ANTHROPIC], totalCount: 2 } });
    const result = await renderScreen(<ByokScreen />);

    await waitFor(() =>
      expect(result.getByText('2 credentials · 2 providers · 2 unrestricted')).toBeTruthy()
    );
  });
});

describe('a credential with no allowlist', () => {
  it('says it is unrestricted rather than leaving the reader to infer it', async () => {
    givenApi({ fetchByokCredentials: { data: [OPENAI], totalCount: 1 } });
    const result = await renderScreen(<ByokScreen />);

    await waitFor(() => expect(result.getByText('No restrictions')).toBeTruthy());
    // The caption spells out what that means in terms of who can use it; the
    // chip alone would be a label with no consequence attached.
    expect(result.getByText('No restrictions — usable by any key, on any model')).toBeTruthy();
  });
});

describe('a delete the server refuses', () => {
  it('says so in the sheet, and does not follow the user to the next credential', async () => {
    givenApi({ fetchByokCredentials: { data: [OPENAI, ANTHROPIC], totalCount: 2 } });
    givenApiFailure(
      'deleteByokCredential',
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());

    // The rows are sorted by `sort_order`, so the first Delete belongs to the
    // openai credential and the second to the anthropic one.
    await pressDelete(result, 0);
    await waitFor(() => expect(result.getByText('Delete Work laptop?')).toBeTruthy());
    await fireEvent.press(result.getByText('Delete permanently'));

    // The sheet is the only place `remove.error` is rendered, and it stays
    // open on failure — so silence here would be a press that did nothing.
    await waitFor(() =>
      expect(result.getByText('OpenRouter returned a server error.')).toBeTruthy()
    );

    // Give up on this one. The sheet closes, the mutation record does not.
    await fireEvent.press(result.getByText('Keep it'));
    await waitFor(() => expect(result.queryByText('Delete Work laptop?')).toBeNull());

    // The rows are sorted by `sort_order`, so index 1 is the anthropic one.
    await pressDelete(result, 1);
    await waitFor(() => expect(result.getByText('Delete CI runner?')).toBeTruthy());
    // An error about the *previous* credential, above this one's confirmation,
    // is read as this one's — and this one is a different key.
    expect(result.queryByText('OpenRouter returned a server error.')).toBeNull();
  });
});

describe('a regular key', () => {
  it('sees the gate instead of a 403', async () => {
    givenApi({ fetchByokCredentials: { data: [OPENAI], totalCount: 1 } });
    const result = await renderScreen(<ByokScreen />, { tier: 'regular' });

    await waitFor(() =>
      expect(result.getByText('Bring-your-own-key needs a Management key')).toBeTruthy()
    );
  });
});
