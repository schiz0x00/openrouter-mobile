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

import { act, fireEvent } from '@testing-library/react-native';
import { onlineManager } from '@tanstack/react-query';
import React from 'react';
import { AccessibilityInfo, Linking, Modal, Platform, StyleSheet } from 'react-native';
import * as ScreenCapture from 'expo-screen-capture';
import * as Clipboard from 'expo-clipboard';

import { useCredentialStore } from '../../state/credential';

import ByokScreen from '../byok';
import { ApiError } from '../../lib/api/errors';
import { clearCopiedSecretNow } from '../../lib/storage/clipboardSecret';
import {
  givenApi,
  givenApiFailure,
  harnessQueryClients,
  mockedOpenrouter,
  renderScreen,
  resetApi,
  routerMock,
  waitFor,
} from '../../testing/screen';

jest.mock('expo-screen-capture', () => ({
  preventScreenCaptureAsync: jest.fn(async () => undefined),
  allowScreenCaptureAsync: jest.fn(async () => undefined),
  // The create `Sheet`'s `secure` primitive engages app-switcher protection
  // alongside capture prevention while the provider key is revealed.
  enableAppSwitcherProtectionAsync: jest.fn(async () => undefined),
  disableAppSwitcherProtectionAsync: jest.fn(async () => undefined),
}));

jest.mock('expo-clipboard', () => ({
  getStringAsync: jest.fn(async () => ''),
  setStringAsync: jest.fn(async () => true),
}));
const clipboardMock = Clipboard as unknown as {
  getStringAsync: jest.Mock<Promise<string>, []>;
  setStringAsync: jest.Mock<Promise<boolean>, [string]>;
};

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

/** A credential restricted on every axis that matters to the row label. */
const RESTRICTED = {
  ...OPENAI,
  allowed_models: ['openai/gpt-5', 'anthropic/claude-sonnet-4'],
  allowed_api_key_hashes: ['a1b2…'],
  allowed_user_ids: null,
};

const PROVIDER_CATALOGUE = [
  { slug: 'openai', name: 'OpenAI' },
  { slug: 'anthropic', name: 'Anthropic' },
];

const WORKSPACE = { id: 'ws_1', name: 'Alpha workspace', slug: 'alpha' };

beforeEach(() => {
  clipboardMock.getStringAsync.mockReset();
  clipboardMock.getStringAsync.mockImplementation(async () => '');
  clipboardMock.setStringAsync.mockReset();
  clipboardMock.setStringAsync.mockImplementation(async () => true);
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

type ScreenResult = Awaited<ReturnType<typeof renderScreen>>;

/** Opens the create sheet and lands on the credential form for OpenAI. */
async function openCreateForm(result: ScreenResult) {
  await fireEvent.press(result.getByText('Add a credential'));
  await waitFor(() => expect(result.getByText('Choose a provider')).toBeTruthy());
  await fireEvent.press(result.getByText('OpenAI'));
  await waitFor(() => expect(result.getByTestId('byok-secret')).toBeTruthy());
}

async function typeSecret(result: ScreenResult, secret = 'sk-proj-test') {
  await fireEvent.changeText(result.getByTestId('byok-secret'), secret);
}

type TreeNode = { props?: Record<string, unknown>; children?: unknown[]; type?: unknown };

/** Depth-first walk of the test-renderer tree (the removed findAllByType API). */
function walk(node: unknown, visit: (node: TreeNode) => void): void {
  if (!node || typeof node !== 'object') return;
  const current = node as TreeNode;
  visit(current);
  (Array.isArray(current.children) ? current.children : []).forEach((child) => walk(child, visit));
}

/** Simulates Android hardware back on whichever sheet Modal is visible. */
async function pressHardwareBack(result: ScreenResult) {
  let onRequestClose: (() => void) | undefined;
  walk(result.root, (node) => {
    if (onRequestClose || !node.props) return;
    const candidate = node.props.onRequestClose;
    if (
      typeof candidate === 'function' &&
      (node.type === Modal || node.props.testID === 'byok-create-sheet')
    ) {
      onRequestClose = candidate as () => void;
    }
  });
  if (!onRequestClose) throw new Error('No visible Modal to send hardware back to');
  const handler: () => void = onRequestClose;
  await act(async () => {
    handler();
  });
}

function submitDisabled(result: ScreenResult): boolean {
  const state = (
    result.getByLabelText('Add credential').props as {
      accessibilityState?: { disabled?: boolean };
    }
  ).accessibilityState;
  return state?.disabled === true;
}

describe('an account whose credentials page is short', () => {
  it('reports the page against the total the route returned', async () => {
    // 40 is what the account has; the page is not the account, and a header
    // that says "1 credential" is a false all-clear on the one screen that
    // enumerates what can act with somebody else's provider keys.
    givenApi({ fetchByokCredentials: { data: [OPENAI], totalCount: 40 } });
    const result = await renderScreen(<ByokScreen />);

    // Anchored to the header line: the shortfall Notice ("Showing 1 of 40
    // credentials") also matches the unanchored pattern and there are two.
    await waitFor(() => expect(result.getByText(/^1 of 40 credentials ·/)).toBeTruthy());
    expect(result.getByText('Showing 1 of 40 credentials')).toBeTruthy();
    expect(result.getByText('Load more credentials')).toBeTruthy();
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

    // No standalone "No restrictions" chip (#2): the caption alone carries
    // the fact and its scope consequence, so an exact-text chip is absent.
    await waitFor(() =>
      expect(
        result.getByText(
          'No restrictions — usable by any key that can reach this scope, any user, on any model'
        )
      ).toBeTruthy()
    );
    expect(result.queryByText('No restrictions')).toBeNull();
    // The caption spells out what that means in terms of who can use it; a
    // chip alone would be a label with no consequence attached.
    expect(
      result.getByText(
        'No restrictions — usable by any key that can reach this scope, any user, on any model'
      )
    ).toBeTruthy();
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
    await waitFor(() =>
      expect(result.getByText('Delete Work laptop · openai · sk-…9f2 · Global?')).toBeTruthy()
    );
    // An ordinary credential (no Required / BYOK-only flag) falls back to
    // OpenRouter credit on removal — it must not claim failures (#4).
    expect(result.getByText('Requests will route via OpenRouter credit')).toBeTruthy();
    expect(result.queryByText('Requests will start failing, not switching')).toBeNull();
    await fireEvent.press(result.getByText('Delete permanently'));

    // The sheet is the only place `remove.error` is rendered, and it stays
    // open on failure — so silence here would be a press that did nothing.
    await waitFor(() =>
      expect(result.getByText('OpenRouter returned a server error.')).toBeTruthy()
    );

    // Give up on this one. The sheet closes, the mutation record does not.
    await fireEvent.press(result.getByText('Keep it'));
    await waitFor(() =>
      expect(result.queryByText('Delete Work laptop · openai · sk-…9f2 · Global?')).toBeNull()
    );

    // The rows are sorted by `sort_order`, so index 1 is the anthropic one.
    await pressDelete(result, 1);
    await waitFor(() =>
      expect(result.getByText('Delete CI runner · anthropic · sk-ant-…77c · Global?')).toBeTruthy()
    );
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

describe('a toggle the server refuses', () => {
  it('surfaces the rollback instead of silently flipping the row back', async () => {
    givenApi({
      fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
      updateByokCredential: { ...OPENAI, disabled: true },
    });
    givenApiFailure(
      'updateByokCredential',
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());

    await fireEvent.press(result.getByText('Disable'));

    // The optimistic flip rolls back, and the failure is said out loud above
    // the list — a Disable that silently undoes itself on a leaked provider
    // key reads as a dead tap.
    await waitFor(() => expect(result.getByText("Couldn't change this credential")).toBeTruthy());
    expect(
      result.getByText(
        /OpenRouter returned a server error\. This screen still shows the previous state, but the change could not be confirmed\./
      )
    ).toBeTruthy();
    expect(result.getByText('Disable')).toBeTruthy();
    expect(result.queryByText('Enable')).toBeNull();

    // Retry replays the same toggle (still failing here), and a fresh toggle
    // attempt clears the stale error instead of leaving it above the list.
    await fireEvent.press(result.getByLabelText('Retry'));
    await waitFor(() =>
      expect(
        (mockedOpenrouter.updateByokCredential as jest.Mock).mock.calls.length
      ).toBeGreaterThanOrEqual(2)
    );
    givenApi({ updateByokCredential: { ...OPENAI, disabled: true } });
    await fireEvent.press(result.getByText('Disable'));
    await waitFor(() => expect(result.queryByText("Couldn't change this credential")).toBeNull());
  });

  it('disables every row toggle while one toggle is in flight', async () => {
    // Stateful server rows (the delete-pagination pattern below): the
    // resolved update mutates the store the fetch reads, so the post-settle
    // refetch echoes `disabled: true` instead of flipping the row back to
    // the static fixture — which previously pinned the wrong final state
    // ("both read Disable") and would have masked a broken success-path
    // cache write.
    const serverRows = [{ ...OPENAI }, { ...ANTHROPIC }];
    (mockedOpenrouter.fetchByokCredentials as jest.Mock).mockImplementation(async () => ({
      data: serverRows.map((row) => ({ ...row })),
      totalCount: serverRows.length,
    }));
    let resolveUpdate: (value: unknown) => void = () => {};
    (mockedOpenrouter.updateByokCredential as jest.Mock).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveUpdate = resolve as (value: unknown) => void;
        })
    );
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('CI runner')).toBeTruthy());

    await fireEvent.press(result.getAllByText('Disable')[0] as never);

    const stateOf = (label: RegExp) =>
      (result.getByLabelText(label).props as { accessibilityState?: { disabled?: boolean } })
        .accessibilityState?.disabled;
    // Single flight (#16): while the first toggle runs, EVERY row's toggle
    // is disabled — a second mutate() on the shared observer would detach
    // the first and swallow its rollback. Labels are per-credential now,
    // so match by prefix.
    await waitFor(() => expect(stateOf(/^Enable /)).toBe(true));
    expect(stateOf(/^Disable /)).toBe(true);
    await fireEvent.press(result.getByLabelText(/^Disable CI runner/));
    expect((mockedOpenrouter.updateByokCredential as jest.Mock).mock.calls).toHaveLength(1);

    await act(async () => {
      const first = serverRows[0];
      if (first) first.disabled = true;
      resolveUpdate({ ...OPENAI, disabled: true });
    });
    // Settled: the toggled row persists reading "Enable" against the
    // stateful server echo, the other row still reads "Disable", and
    // neither toggle is busy any more.
    await waitFor(() => expect(result.getByLabelText(/^Enable Work laptop/)).toBeTruthy());
    expect(result.getByLabelText(/^Disable CI runner/)).toBeTruthy();
    // The server response is authoritative on settle (refetchType: 'none'):
    // one row reads Enable, the other Disable — never both Disable.
    expect(result.getAllByLabelText(/^Disable /)).toHaveLength(1);
    expect(result.getByLabelText(/^Enable /)).toBeTruthy();
    expect(result.queryByLabelText(/^Disable Work laptop/)).toBeNull();
    expect(result.queryByLabelText(/^Enable CI runner/)).toBeNull();
    // The Enable label appears with the optimistic flip, before the toggle
    // settles — so the not-busy check waits for the settle itself.
    await waitFor(() => {
      for (const node of [
        result.getByLabelText(/^Enable Work laptop/),
        result.getByLabelText(/^Disable CI runner/),
      ]) {
        expect(
          (node.props as { accessibilityState?: { disabled?: boolean } }).accessibilityState
            ?.disabled
        ).toBe(false);
      }
    });
  });

  it('leaves a successfully disabled row reading Enable after settle and refresh', async () => {
    // The success-path pin (#69): the update mutates the server store and
    // the fetch returns it, so neither the hook's `onSuccess` cache write
    // nor the post-settle refetch can be masked by a static fixture that
    // still says `disabled: false`. A regression in either would flip the
    // row back to "Disable" here.
    const serverRows = [{ ...OPENAI }, { ...ANTHROPIC }];
    (mockedOpenrouter.fetchByokCredentials as jest.Mock).mockImplementation(async () => ({
      data: serverRows.map((row) => ({ ...row })),
      totalCount: serverRows.length,
    }));
    (mockedOpenrouter.updateByokCredential as jest.Mock).mockImplementation(
      async (id: string, input: { disabled?: boolean }) => {
        const row = serverRows.find((candidate) => candidate.id === id);
        if (row && typeof input?.disabled === 'boolean') row.disabled = input.disabled;
        return row ? { ...row } : { ...OPENAI, disabled: input?.disabled ?? false };
      }
    );
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());

    await fireEvent.press(result.getByLabelText(/Disable Work laptop/));

    // Settled success: this row now reads Enable (and is no longer busy),
    // the untouched row still reads Disable.
    await waitFor(() => expect(result.getByLabelText(/^Enable Work laptop/)).toBeTruthy());
    expect(serverRows[0]?.disabled).toBe(true);
    expect(serverRows[1]?.disabled).toBe(false);
    expect(result.getByLabelText(/^Disable CI runner/)).toBeTruthy();
    expect(result.queryByLabelText(/^Disable Work laptop/)).toBeNull();
    await waitFor(() =>
      expect(
        (
          result.getByLabelText(/^Enable Work laptop/).props as {
            accessibilityState?: { disabled?: boolean };
          }
        ).accessibilityState?.disabled
      ).toBe(false)
    );

    // A pull-to-refresh refetch echoes the mutated server row: the toggle
    // persists through it rather than reverting to the pre-toggle state.
    const refreshControl = result.getByTestId('byok-list').props.refreshControl as {
      props: { onRefresh: () => void };
    };
    const callsBefore = (mockedOpenrouter.fetchByokCredentials as jest.Mock).mock.calls.length;
    await act(async () => {
      refreshControl.props.onRefresh();
    });
    await waitFor(() =>
      expect(
        (mockedOpenrouter.fetchByokCredentials as jest.Mock).mock.calls.length
      ).toBeGreaterThan(callsBefore)
    );
    expect(result.getByLabelText(/^Enable Work laptop/)).toBeTruthy();
    expect(result.getByLabelText(/^Disable CI runner/)).toBeTruthy();
  });
});

describe('creating a credential', () => {
  it('carries the header role on the screen title', async () => {
    givenApi({
      fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
      fetchProviders: PROVIDER_CATALOGUE,
    });
    const result = await renderScreen(<ByokScreen />);
    const title = await result.findByText('BYOK credentials');
    expect(title.props.accessibilityRole).toBe('header');
  });

  it('announces the settled provider-filter count after a typing pause', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      givenApi({
        fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
        fetchProviders: PROVIDER_CATALOGUE,
      });
      const result = await renderScreen(<ByokScreen />);
      await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());

      await fireEvent.press(result.getByText('Add a credential'));
      await waitFor(() => expect(result.getByText('Choose a provider')).toBeTruthy());
      // Opening the picker with an empty search announces nothing — the
      // full-catalogue count is not news.
      expect(spy).not.toHaveBeenCalledWith(expect.stringContaining('providers match'));

      await fireEvent.changeText(result.getByLabelText('Search providers'), 'open');
      await waitFor(() => expect(spy).toHaveBeenCalledWith('1 of 2 providers matches'), {
        timeout: 3000,
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('warns before submit that the new credential has no allowlists', async () => {
    givenApi({
      fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
      fetchProviders: PROVIDER_CATALOGUE,
      createByokCredential: OPENAI,
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());

    await openCreateForm(result);

    // Present on the final step, above the actions, before anything is sent.
    expect(result.getByText('No allowlists on this credential')).toBeTruthy();
    expect(
      result.getByText(
        /created with no allowlists — any key on this account can use it, for any user, on any model/
      )
    ).toBeTruthy();
    expect(result.getByText('Set allowlists at openrouter.ai/settings/integrations')).toBeTruthy();

    await typeSecret(result);
    expect(submitDisabled(result)).toBe(false);
    await fireEvent.press(result.getByLabelText('Add credential'));
    await waitFor(() => expect(result.queryByTestId('byok-secret')).toBeNull());
    expect((mockedOpenrouter.createByokCredential as jest.Mock).mock.calls[0][0]).toMatchObject({
      provider: 'openai',
      key: 'sk-proj-test',
    });
  });

  it('sends all three Behaviour flags when their switches are on', async () => {
    givenApi({
      fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
      fetchProviders: PROVIDER_CATALOGUE,
      createByokCredential: OPENAI,
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());

    await openCreateForm(result);
    await typeSecret(result);

    // The three Behaviour switches, by their merged label+detail names.
    // The setters previously never executed in this suite (Fallback was
    // only read mid-submit, for its disabled state), and every create
    // assertion used a subset omitting the flags — so a swapped
    // `is_fallback`/`is_required`/`is_byok_only` body field, or a
    // mis-wired ToggleRow, shipped green while changing routing.
    for (const label of [/^Fallback,/, /^Required,/, /^BYOK only,/]) {
      const toggle = result.getByLabelText(label);
      expect(toggle.props.accessibilityState).toMatchObject({ checked: false });
      await fireEvent.press(toggle);
      await waitFor(() =>
        expect(result.getByLabelText(label).props.accessibilityState).toMatchObject({
          checked: true,
        })
      );
    }

    await fireEvent.press(result.getByLabelText('Add credential'));
    await waitFor(() => expect(result.queryByTestId('byok-secret')).toBeNull());
    // The FULL create call object, not a subset: all three flags true.
    expect((mockedOpenrouter.createByokCredential as jest.Mock).mock.calls[0][0]).toEqual({
      provider: 'openai',
      key: 'sk-proj-test',
      name: undefined,
      workspace_id: undefined,
      is_fallback: true,
      is_required: true,
      is_byok_only: true,
    });
  });

  it('keeps the global scope submittable while workspaces are still loading', async () => {
    givenApi({
      fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
      fetchProviders: PROVIDER_CATALOGUE,
    });
    (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockImplementation(() => new Promise(() => {}));
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());

    await openCreateForm(result);
    await typeSecret(result);

    expect(result.getByText('Reading workspaces…')).toBeTruthy();
    expect(result.queryByText(/This account has no workspaces/)).toBeNull();
    // Global needs no roster (#18): the submit stays enabled, and the
    // Workspace segment renders disabled-with-reason until the roster lands.
    expect(submitDisabled(result)).toBe(false);
    const workspaceOption = result.getByLabelText('Workspace');
    expect(workspaceOption.props.accessibilityState).toMatchObject({ disabled: true });
    expect(workspaceOption.props.accessibilityHint).toBe('Workspaces have not loaded yet');
    await fireEvent.press(workspaceOption);
    expect(submitDisabled(result)).toBe(false);
    expect(result.queryByText(/Choose the workspace/)).toBeNull();
  });

  it('allows a global submit with a retry when workspaces fail to load', async () => {
    givenApi({
      fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
      fetchProviders: PROVIDER_CATALOGUE,
    });
    givenApiFailure(
      'fetchWorkspaces',
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());

    await openCreateForm(result);
    await typeSecret(result);

    await waitFor(() =>
      expect(result.getByText('OpenRouter returned a server error.')).toBeTruthy()
    );
    expect(result.queryByText(/This account has no workspaces/)).toBeNull();
    // The roster failure blocks only a workspace-scoped submit (#18): the
    // default global credential sends no workspace_id and goes through.
    expect(submitDisabled(result)).toBe(false);
    await fireEvent.press(result.getByLabelText('Add credential'));
    await waitFor(() => expect(result.queryByTestId('byok-secret')).toBeNull());
    expect((mockedOpenrouter.createByokCredential as jest.Mock).mock.calls[0][0]).toMatchObject({
      provider: 'openai',
      key: 'sk-proj-test',
    });
    expect(
      (mockedOpenrouter.createByokCredential as jest.Mock).mock.calls[0][0].workspace_id
    ).toBeUndefined();
  });

  it('confirms discarding a typed key, and hardware back steps back first', async () => {
    givenApi({
      fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
      fetchProviders: PROVIDER_CATALOGUE,
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());

    await openCreateForm(result);
    await typeSecret(result);

    // Scrim tap on a dirty form confirms instead of discarding the pasted key.
    // The scrim is hidden from assistive technology by design, so the query
    // has to opt into hidden elements to reach it.
    await fireEvent.press(
      result.getByTestId('byok-create-sheet-scrim', { includeHiddenElements: true })
    );
    await waitFor(() =>
      expect(result.getByText('Discard changes to this credential?')).toBeTruthy()
    );
    await fireEvent.press(result.getByText('Keep editing'));
    await waitFor(() =>
      expect(result.queryByText('Discard changes to this credential?')).toBeNull()
    );
    expect((result.getByTestId('byok-secret').props as { value?: string }).value).toBe(
      'sk-proj-test'
    );

    // Hardware back on the form step returns to the provider picker with the
    // typed key retained; a second back (through the picker) asks to discard.
    await pressHardwareBack(result);
    await waitFor(() => expect(result.getByText('Choose a provider')).toBeTruthy());
    await fireEvent.press(result.getByText('OpenAI'));
    await waitFor(() => expect(result.getByTestId('byok-secret')).toBeTruthy());
    expect((result.getByTestId('byok-secret').props as { value?: string }).value).toBe(
      'sk-proj-test'
    );

    await pressHardwareBack(result);
    await pressHardwareBack(result);
    await waitFor(() =>
      expect(result.getByText('Discard changes to this credential?')).toBeTruthy()
    );
    await fireEvent.press(result.getByText('Discard changes'));
    await waitFor(() => expect(result.queryByTestId('byok-secret')).toBeNull());
  });
});

describe('a restricted credential row', () => {
  it('puts the allowlist lines in the row accessibility label', async () => {
    givenApi({ fetchByokCredentials: { data: [RESTRICTED], totalCount: 1 } });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());

    // The visible restriction text sits inside the grouped identity node, so
    // it must be in the label or a screen-reader user can never reach it.
    expect(result.getByLabelText(/Models: 2 allowed/)).toBeTruthy();
    expect(
      result.getByLabelText(/allowed models: openai\/gpt-5, anthropic\/claude-sonnet-4/)
    ).toBeTruthy();
    expect(result.getByLabelText(/added /)).toBeTruthy();
  });
});

describe('loading more pages', () => {
  it('appends the next page and only then drops the shortfall qualification', async () => {
    (mockedOpenrouter.fetchByokCredentials as jest.Mock).mockImplementation(
      async (params?: { offset?: number }) =>
        params?.offset ? { data: [ANTHROPIC], totalCount: 2 } : { data: [OPENAI], totalCount: 2 }
    );
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());

    expect(result.getByText('Showing 1 of 2 credentials')).toBeTruthy();
    expect(result.queryByText('CI runner')).toBeNull();

    await fireEvent.press(result.getByText('Load more credentials'));
    await waitFor(() => expect(result.getByText('CI runner')).toBeTruthy());

    expect(result.queryByText('Showing 1 of 2 credentials')).toBeNull();
    expect(result.getByText('2 credentials · 2 providers · 2 unrestricted')).toBeTruthy();
    const calls = (mockedOpenrouter.fetchByokCredentials as jest.Mock).mock.calls;
    expect(
      calls.some(
        (call) =>
          (call[0] as { offset?: number; limit?: number } | undefined)?.offset === 1 &&
          (call[0] as { limit?: number } | undefined)?.limit === 25
      )
    ).toBe(true);
  });
});

describe('a delete that already converged server-side', () => {
  it('closes the sheet and drops the row instead of reporting failure', async () => {
    givenApi({ fetchByokCredentials: { data: [OPENAI, ANTHROPIC], totalCount: 2 } });
    // A lost success response surfaces as not_found on a retry: the record is
    // already gone, so the delete converged.
    givenApiFailure(
      'deleteByokCredential',
      new ApiError({ kind: 'not_found', message: 'The credential was not found.' })
    );
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());

    await pressDelete(result, 0);
    await waitFor(() =>
      expect(result.getByText('Delete Work laptop · openai · sk-…9f2 · Global?')).toBeTruthy()
    );
    await fireEvent.press(result.getByText('Delete permanently'));

    // Same cleanup as success: sheet closed, no error for a deletion that
    // happened.
    await waitFor(() =>
      expect(result.queryByText('Delete Work laptop · openai · sk-…9f2 · Global?')).toBeNull()
    );
    expect(result.queryByText('The credential was not found.')).toBeNull();
  });

  it('keeps Keep it disabled while a delete is pending, so the failure stays visible', async () => {
    givenApi({ fetchByokCredentials: { data: [OPENAI], totalCount: 1 } });
    let rejectDelete: (reason: unknown) => void = () => {};
    (mockedOpenrouter.deleteByokCredential as jest.Mock).mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectDelete = reject as (reason: unknown) => void;
        })
    );
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());

    await pressDelete(result, 0);
    await waitFor(() =>
      expect(result.getByText('Delete Work laptop · openai · sk-…9f2 · Global?')).toBeTruthy()
    );
    await fireEvent.press(result.getByText('Delete permanently'));

    await waitFor(() =>
      expect(result.getByLabelText('Keep it').props.accessibilityState).toMatchObject({
        disabled: true,
      })
    );
    await fireEvent.press(result.getByLabelText('Keep it'));
    expect(result.getByText('Delete Work laptop · openai · sk-…9f2 · Global?')).toBeTruthy();

    await act(async () => {
      rejectDelete(
        new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
      );
    });
    // The failure renders in the still-open sheet, ready to retry.
    await waitFor(() =>
      expect(result.getByText('OpenRouter returned a server error.')).toBeTruthy()
    );
  });
});

describe('pagination state after a mutation', () => {
  it('drops the stale fetched total after deleting a Load-more row', async () => {
    let serverTotal = 2;
    (mockedOpenrouter.fetchByokCredentials as jest.Mock).mockImplementation(
      async (params?: { offset?: number }) =>
        params?.offset
          ? { data: [ANTHROPIC], totalCount: serverTotal }
          : { data: [OPENAI], totalCount: serverTotal }
    );
    (mockedOpenrouter.deleteByokCredential as jest.Mock).mockImplementation(async () => {
      serverTotal = 1;
      return {};
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());

    await fireEvent.press(result.getByText('Load more credentials'));
    await waitFor(() => expect(result.getByText('CI runner')).toBeTruthy());

    await pressDelete(result, 1);
    await waitFor(() =>
      expect(result.getByText('Delete CI runner · anthropic · sk-ant-…77c · Global?')).toBeTruthy()
    );
    await fireEvent.press(result.getByText('Delete permanently'));

    // The refetched first page (total 1) is sole authority: no phantom
    // "1 of 2" shortfall and no dead Load-more fetching an empty page.
    await waitFor(() =>
      expect(result.getByText('1 credential · 1 provider · 1 unrestricted')).toBeTruthy()
    );
    expect(result.queryByText('Load more credentials')).toBeNull();
    expect(result.queryByText(/of 2 credentials/)).toBeNull();
  });

  it('does not claim exhaustion on an empty page while the total says more exist (#6)', async () => {
    (mockedOpenrouter.fetchByokCredentials as jest.Mock).mockImplementation(
      async (params?: { offset?: number }) =>
        params?.offset ? { data: [], totalCount: 2 } : { data: [OPENAI], totalCount: 2 }
    );
    givenApi({ fetchProviders: PROVIDER_CATALOGUE, createByokCredential: ANTHROPIC });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());

    await fireEvent.press(result.getByText('Load more credentials'));
    // Empty page + totalCount 2 with 1 loaded: exhaustion is NOT established
    // (known total 2 > loaded 1) — Load more stalls honestly instead of
    // replacing itself with "no further" while the shortfall says more exist.
    await waitFor(() =>
      expect(
        result.getByText("Load more didn't return new credentials — refresh to reconcile.")
      ).toBeTruthy()
    );
    expect(result.queryByText('OpenRouter returned no further credentials.')).toBeNull();
    expect(result.getByText('Load more credentials')).toBeTruthy();

    await openCreateForm(result);
    await typeSecret(result);
    await fireEvent.press(result.getByLabelText('Add credential'));
    await waitFor(() => expect(result.queryByTestId('byok-secret')).toBeNull());

    // The create reconciles pagination, so Load more is offered again
    // instead of stranding the shortfall.
    await waitFor(() => expect(result.getByText('Load more credentials')).toBeTruthy());
    expect(result.queryByText('OpenRouter returned no further credentials.')).toBeNull();
  });
});

describe('creating while a create is in flight', () => {
  it('blocks stepping back to the provider picker mid-submit', async () => {
    givenApi({
      fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
      fetchProviders: PROVIDER_CATALOGUE,
    });
    let resolveCreate: (value: unknown) => void = () => {};
    (mockedOpenrouter.createByokCredential as jest.Mock).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCreate = resolve as (value: unknown) => void;
        })
    );
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());

    await openCreateForm(result);
    await typeSecret(result);
    await fireEvent.press(result.getByLabelText('Add credential'));

    const providerButton = () => result.getByLabelText(/Tap to change/);
    await waitFor(() =>
      expect(providerButton().props.accessibilityState).toMatchObject({ disabled: true })
    );
    expect(result.getByLabelText(/Fallback/).props.accessibilityState).toMatchObject({
      disabled: true,
    });

    // Stepping back is blocked: the typed secret stays on the form step with
    // its provider, rather than landing on a picker where a different
    // provider could be chosen under the retained secret.
    await fireEvent.press(providerButton());
    expect(result.getByTestId('byok-secret')).toBeTruthy();
    expect(result.queryByText('Choose a provider')).toBeNull();

    await act(async () => {
      resolveCreate(OPENAI);
    });
    await waitFor(() => expect(result.queryByTestId('byok-secret')).toBeNull());
  });
});

describe('provider filter pills are radios with counts (item 33)', () => {
  it('renders counted radios and announces the settled filtered count', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      givenApi({
        fetchByokCredentials: { data: [OPENAI, ANTHROPIC], totalCount: 2 },
        fetchProviders: PROVIDER_CATALOGUE,
      });
      const result = await renderScreen(<ByokScreen />);
      await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
      // Pill display names ride the secondary providers read, which can
      // land a beat after the credentials (slug fallback meanwhile).
      await waitFor(() => expect(result.getByText('OpenAI · 1')).toBeTruthy());

      const radios = result.getAllByRole('radio');
      const labels = radios.map((r) => r.props.accessibilityLabel);
      expect(labels).toContain('All providers, 2 credentials');
      expect(labels).toContain('OpenAI, 1 credential');
      expect(labels).toContain('Anthropic, 1 credential');
      expect(result.getByText('OpenAI · 1')).toBeTruthy();

      await fireEvent.press(result.getByText('Anthropic · 1'));
      await waitFor(() => expect(result.queryByText('Work laptop')).toBeNull());
      expect(result.getByText('CI runner')).toBeTruthy();
      await waitFor(() => expect(spy).toHaveBeenCalledWith('1 of 2 credentials shown'), {
        timeout: 3000,
      });
    } finally {
      spy.mockRestore();
    }
  });
});

describe('empty state carries the sole add CTA (item 3)', () => {
  it('renders exactly one Add a credential button when empty', async () => {
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('No provider credentials')).toBeTruthy());
    expect(result.getAllByText('Add a credential')).toHaveLength(1);
  });
});

describe('capture protection unavailable', () => {
  it('reveals anyway when prevention fails, and changes the hint to say so', async () => {
    const prevent = ScreenCapture.preventScreenCaptureAsync as jest.Mock;
    prevent.mockRejectedValueOnce(new Error('unavailable'));
    givenApi({ fetchProviders: PROVIDER_CATALOGUE });
    const result = await renderScreen(<ByokScreen />);
    await openCreateForm(result);
    await typeSecret(result);
    await fireEvent.press(result.getByLabelText('Show the provider key'));
    await waitFor(() =>
      expect(
        result.getByText(/Screen-capture protection is unavailable/, {
          includeHiddenElements: true,
        })
      ).toBeTruthy()
    );
    expect(result.getByLabelText('Hide the provider key')).toBeTruthy();
  });

  it('marks the create sheet secure while the provider key is revealed', async () => {
    // `secure={form.reveal}` on the create Sheet: the primitive remounts the
    // Android dialog `FLAG_SECURE` and engages app-switcher protection, so
    // the already-open dialog window is protected — not only the activity
    // window `toggleReveal`'s own prevent sets a flag on.
    const enable = ScreenCapture.enableAppSwitcherProtectionAsync as unknown as jest.Mock;
    enable.mockClear();
    givenApi({ fetchProviders: PROVIDER_CATALOGUE });
    const result = await renderScreen(<ByokScreen />);
    await openCreateForm(result);
    await typeSecret(result);
    expect(enable).not.toHaveBeenCalled();

    await fireEvent.press(result.getByLabelText('Show the provider key'));
    await waitFor(() => expect(result.getByLabelText('Hide the provider key')).toBeTruthy());
    await waitFor(() => expect(enable).toHaveBeenCalled());
  });

  it('restores focus to the secret field after the reveal toggle (#0)', async () => {
    // The Sheet's secure gate blanks the body and remounts the Modal on
    // reveal, recreating the secret TextInput — without a restore, a user
    // who tapped Show mid-typing loses keyboard focus (and the caret) to
    // the body. The toggle snapshots the focused field and the post-commit
    // effect refocuses the recreated input.
    const focusSpy = jest
      .spyOn(AccessibilityInfo, 'setAccessibilityFocus')
      .mockImplementation(() => {});
    try {
      givenApi({ fetchProviders: PROVIDER_CATALOGUE });
      const result = await renderScreen(<ByokScreen />);
      await openCreateForm(result);
      await typeSecret(result);
      await fireEvent(result.getByTestId('byok-secret'), 'onFocus');
      focusSpy.mockClear();

      await fireEvent.press(result.getByLabelText('Show the provider key'));
      await waitFor(() => expect(result.getByLabelText('Hide the provider key')).toBeTruthy());
      await waitFor(() => expect(focusSpy).toHaveBeenCalled());
    } finally {
      focusSpy.mockRestore();
    }
  });
});

describe('the workspace-scope error waits for a submit attempt (#4)', () => {
  it('stays quiet on scope selection, then appears as an alert by the heading and is announced', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      givenApi({
        fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
        fetchProviders: PROVIDER_CATALOGUE,
        fetchWorkspaces: [WORKSPACE],
      });
      const result = await renderScreen(<ByokScreen />);
      await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
      await openCreateForm(result);
      await typeSecret(result);
      // Wait for the roster: only then is the Workspace scope selectable.
      await waitFor(() =>
        expect(
          result.getByText('Global means every workspace on the account can use this key.')
        ).toBeTruthy()
      );

      await fireEvent.press(result.getByLabelText('Workspace'));
      await waitFor(() => expect(result.getByText('Alpha workspace')).toBeTruthy());
      // Picking the scope is not yet an error — the picker is right there.
      expect(result.queryByText(/Choose the workspace/)).toBeNull();

      await fireEvent.press(result.getByLabelText('Add credential'));
      await waitFor(() => expect(result.getByText(/Choose the workspace/)).toBeTruthy());
      expect(result.getByText(/Choose the workspace/).props.accessibilityRole).toBe('alert');
      expect(spy).toHaveBeenCalledWith('Choose the workspace this credential is scoped to.');
      expect(mockedOpenrouter.createByokCredential).not.toHaveBeenCalled();

      // Picking a workspace clears the deferred error.
      await fireEvent.press(result.getByText('Alpha workspace'));
      await waitFor(() => expect(result.queryByText(/Choose the workspace/)).toBeNull());
    } finally {
      spy.mockRestore();
    }
  });
});

describe('the delete sheet restates the credential scope (#38)', () => {
  it('states the global blast radius in the sheet body', async () => {
    givenApi({ fetchByokCredentials: { data: [OPENAI], totalCount: 1 } });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());

    await pressDelete(result, 0);
    await waitFor(() =>
      expect(result.getByText('Global — every workspace can currently use it')).toBeTruthy()
    );
  });

  it('names the single workspace for a workspace-scoped credential', async () => {
    givenApi({
      fetchByokCredentials: { data: [{ ...OPENAI, workspace_id: 'ws_1' }], totalCount: 1 },
      fetchWorkspaces: [WORKSPACE],
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());

    await pressDelete(result, 0);
    await waitFor(() =>
      expect(
        result.getByText('Alpha workspace — only this workspace can currently use it')
      ).toBeTruthy()
    );
  });
});

describe('offline pull-to-refresh (item 16)', () => {
  function refreshControlOf(result: ScreenResult) {
    // The RefreshControl rides the FlatList now (`Screen scroll={false}`
    // renders no ScrollView of its own), not the screen root.
    return (
      result.getByTestId('byok-list').props as {
        refreshControl?: { props: { onRefresh?: () => void; refreshing?: boolean } };
      }
    ).refreshControl;
  }

  it('clears the refresh spinner while offline and the paused read resumes on reconnect', async () => {
    givenApi({ fetchByokCredentials: { data: [OPENAI], totalCount: 1 } });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());

    // Offline, `handleRefresh`'s refetches pause and never settle; the
    // spinner must clear via `settleOrPaused` instead of spinning until
    // reconnect — and the paused read must then resume on its own.
    onlineManager.setOnline(false);
    try {
      await act(async () => {
        refreshControlOf(result)?.props.onRefresh?.();
      });
      await waitFor(() => expect(refreshControlOf(result)?.props.refreshing).toBe(false));
      (mockedOpenrouter.fetchByokCredentials as jest.Mock).mockClear();
    } finally {
      onlineManager.setOnline(true);
    }

    await waitFor(() => expect(mockedOpenrouter.fetchByokCredentials).toHaveBeenCalled());
  });
});

describe('the credential list is virtualized', () => {
  it('renders rows in a FlatList under a non-scrolling Screen, and pull-to-refresh refetches', async () => {
    givenApi({ fetchByokCredentials: { data: [OPENAI, ANTHROPIC], totalCount: 2 } });
    const result = await renderScreen(<ByokScreen />);

    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    const list = result.getByTestId('byok-list');
    // The screen root is a plain View (`scroll={false}`, so Screen renders no
    // ScrollView of its own) and the rows render through the `byok-list`
    // FlatList inside it — not every credential mounted through a map.
    expect(result.getByTestId('byok-screen').type).toBe('View');
    expect(list.type).toBe('RCTScrollView');
    expect(result.getByText('CI runner')).toBeTruthy();

    const refreshControl = list.props.refreshControl as {
      props: { onRefresh: () => void };
    };
    const callsBefore = (mockedOpenrouter.fetchByokCredentials as jest.Mock).mock.calls.length;
    await act(async () => {
      refreshControl.props.onRefresh();
    });
    await waitFor(() =>
      expect(
        (mockedOpenrouter.fetchByokCredentials as jest.Mock).mock.calls.length
      ).toBeGreaterThan(callsBefore)
    );
  });

  it('sends the no-key Connect button to Connect with the management intent', async () => {
    // `/byok` is Management-key-only, so the gate's Connect button must say
    // so: Connect reads `intent` to lead with the Management-key entry
    // instead of the regular-key flow this screen cannot use.
    const result = await renderScreen(<ByokScreen />, { tier: null });
    await waitFor(() => expect(result.getByText('No account connected')).toBeTruthy());

    await fireEvent.press(result.getByText('Connect a key'));
    expect(routerMock.push).toHaveBeenCalledWith({
      pathname: '/connect',
      params: { intent: 'management' },
    });
  });
});

describe('web refresh on the scroll={false} branch (item 18)', () => {
  const originalOS = Platform.OS;

  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
  });

  it('renders the Screen web Refresh button on web and pressing it refetches', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    givenApi({ fetchByokCredentials: { data: [OPENAI], totalCount: 1 } });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    (mockedOpenrouter.fetchByokCredentials as jest.Mock).mockClear();

    await fireEvent.press(result.getByTestId('screen-web-refresh'));

    await waitFor(() => expect(mockedOpenrouter.fetchByokCredentials).toHaveBeenCalled());
  });
});

describe('row memoization', () => {
  // `CredentialRow` is memoized on the promise that opening the create sheet
  // or another row's toggle settling does not re-render every card. The
  // callbacks it receives used to depend on the whole mutation result
  // objects — fresh identities every render — so the memo never bailed and
  // the whole visible window re-rendered behind the sheet animation.
  //
  // The pin is the other row's Disable button host press closure: it is
  // recreated iff that row's Button re-renders, so identity across the
  // action is "the row did not render".

  async function renderTwoRows() {
    givenApi({
      fetchByokCredentials: { data: [OPENAI, ANTHROPIC], totalCount: 2 },
      fetchProviders: PROVIDER_CATALOGUE,
      updateByokCredential: { ...OPENAI, disabled: true },
    });
    const result = await renderScreen(<ByokScreen />);
    // Wait for the provider catalogue to land (titles resolve from slugs) so
    // the captured row is past its last legitimate re-render.
    await waitFor(() => expect(result.getByLabelText(/Disable CI runner, Anthropic/)).toBeTruthy());
    return result;
  }

  it('does not re-render the other row when the create sheet opens', async () => {
    const result = await renderTwoRows();
    const disableBefore = result.getByLabelText(/Disable CI runner, Anthropic/).props.onPress;

    await fireEvent.press(result.getByText('Add a credential'));
    await waitFor(() => expect(result.getByText('Choose a provider')).toBeTruthy());

    expect(result.getByLabelText(/Disable CI runner, Anthropic/).props.onPress).toBe(disableBefore);
  });

  it('does not re-render the other row when one row toggles', async () => {
    const result = await renderTwoRows();
    const disableBefore = result.getByLabelText(/Disable CI runner, Anthropic/).props.onPress;

    await fireEvent.press(result.getByLabelText(/Disable Work laptop/));
    // The toggle runs its whole optimistic-flip/settle cycle behind the
    // two pending flips; the settled cache write leaves the toggled row
    // reading "Enable" while the untouched row still reads "Disable".
    await waitFor(() => expect(mockedOpenrouter.updateByokCredential).toHaveBeenCalled());
    await waitFor(() => expect(result.getByLabelText(/^Enable Work laptop/)).toBeTruthy());
    expect(result.getAllByLabelText(/^Disable /)).toHaveLength(1);

    expect(result.getByLabelText(/Disable CI runner, Anthropic/).props.onPress).toBe(disableBefore);
  });
});

describe('a required credential delete warns about failures (#4/#8)', () => {
  it('keeps the failing warning for a Required credential', async () => {
    givenApi({
      fetchByokCredentials: {
        data: [{ ...OPENAI, is_required: true }],
        totalCount: 1,
      },
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await pressDelete(result, 0);
    await waitFor(() =>
      expect(result.getByText('Requests will start failing, not switching')).toBeTruthy()
    );
    expect(result.getByText(/will error rather than quietly falling back/)).toBeTruthy();
  });

  it('disambiguates two unnamed same-provider credentials by mask', async () => {
    givenApi({
      fetchByokCredentials: {
        data: [
          { ...OPENAI, name: null, label: 'sk-…1111' },
          { ...OPENAI, id: 'bk_3', name: null, label: 'sk-…2222', sort_order: 2 },
        ],
        totalCount: 2,
      },
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getAllByText('Delete')).toHaveLength(2));
    await pressDelete(result, 1);
    await waitFor(() =>
      expect(result.getByText('Delete openai · sk-…2222 · Global?')).toBeTruthy()
    );
  });
});

describe('provider change drops the typed secret (#19)', () => {
  it('clears the secret when a different provider is picked', async () => {
    givenApi({
      fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
      fetchProviders: PROVIDER_CATALOGUE,
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await openCreateForm(result);
    await typeSecret(result, 'sk-openai-secret');
    await fireEvent.press(result.getByLabelText(/Tap to change/));
    await waitFor(() => expect(result.getByText('Anthropic')).toBeTruthy());
    await fireEvent.press(result.getByText('Anthropic'));
    await waitFor(() => expect(result.getByTestId('byok-secret')).toBeTruthy());
    expect((result.getByTestId('byok-secret').props as { value?: string }).value).toBe('');
  });
});

describe('a pasted secret leaves the clipboard on submit (#30)', () => {
  it('clears the clipboard copy when it still equals the submitted secret', async () => {
    clipboardMock.getStringAsync.mockImplementation(async () => 'sk-proj-test');
    givenApi({
      fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
      fetchProviders: PROVIDER_CATALOGUE,
      createByokCredential: OPENAI,
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await openCreateForm(result);
    await typeSecret(result);
    await fireEvent.press(result.getByLabelText('Add credential'));
    await waitFor(() => expect(clipboardMock.setStringAsync).toHaveBeenCalledWith(''));
  });
});

describe('epoch remount isolation (#31)', () => {
  it('drops loaded-extra pages when the credential epoch changes', async () => {
    // Ported from the guardrails twin: pages appended by Load more live in
    // screen state, which the in-flight epoch guard cannot reach — only
    // the epoch-keyed remount drops them. Without it, account A's pages
    // render under account B.
    (mockedOpenrouter.fetchByokCredentials as jest.Mock).mockImplementation(
      async (params?: { offset?: number }) =>
        params?.offset ? { data: [ANTHROPIC], totalCount: 2 } : { data: [OPENAI], totalCount: 2 }
    );
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more credentials'));
    await waitFor(() => expect(result.getByText('CI runner')).toBeTruthy());

    (mockedOpenrouter.fetchByokCredentials as jest.Mock).mockResolvedValue({
      data: [{ ...OPENAI, id: 'bk_9', name: 'Other account credential' }],
      totalCount: 1,
    });
    await act(async () => {
      useCredentialStore.setState({ epoch: 2 });
    });

    await waitFor(() => expect(result.getByText('Other account credential')).toBeTruthy());
    expect(result.queryByText('CI runner')).toBeNull();
    expect(result.queryByText('Work laptop')).toBeNull();
  });

  it('does not append an in-flight Load-more page that lands after an epoch swap', async () => {
    let resolvePageTwo: (value: unknown) => void = () => {};
    const pageTwo = new Promise((resolve) => {
      resolvePageTwo = resolve as (value: unknown) => void;
    });
    (mockedOpenrouter.fetchByokCredentials as jest.Mock).mockImplementation(
      async (params?: { offset?: number }) => {
        if (params?.offset) return pageTwo;
        return { data: [OPENAI], totalCount: 2 };
      }
    );
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more credentials'));

    (mockedOpenrouter.fetchByokCredentials as jest.Mock).mockResolvedValue({
      data: [{ ...OPENAI, id: 'bk_9', name: 'Other account credential' }],
      totalCount: 1,
    });
    await act(async () => {
      useCredentialStore.setState({ epoch: 3 });
    });
    await waitFor(() => expect(result.getByText('Other account credential')).toBeTruthy());

    await act(async () => {
      resolvePageTwo({ data: [ANTHROPIC], totalCount: 2 });
    });
    expect(result.queryByText('CI runner')).toBeNull();
  });
});

describe('a fully-duplicate Load-more page stalls honestly (#7)', () => {
  it('does not claim "no further" rows while the total says more exist', async () => {
    (mockedOpenrouter.fetchByokCredentials as jest.Mock).mockImplementation(
      async (params?: { offset?: number }) =>
        params?.offset ? { data: [OPENAI], totalCount: 2 } : { data: [OPENAI], totalCount: 2 }
    );
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more credentials'));
    await waitFor(() =>
      expect(
        result.getByText("Load more didn't return new credentials — refresh to reconcile.")
      ).toBeTruthy()
    );
    expect(result.queryByText('OpenRouter returned no further credentials.')).toBeNull();
    expect(result.getByText('Load more credentials')).toBeTruthy();
  });
});

describe('a failed pull-to-refresh keeps loaded pages (#23)', () => {
  it('restores Load-more extras when the refetch does not land', async () => {
    (mockedOpenrouter.fetchByokCredentials as jest.Mock).mockImplementation(
      async (params?: { offset?: number }) =>
        params?.offset ? { data: [ANTHROPIC], totalCount: 2 } : { data: [OPENAI], totalCount: 2 }
    );
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more credentials'));
    await waitFor(() => expect(result.getByText('CI runner')).toBeTruthy());

    givenApiFailure(
      'fetchByokCredentials',
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    const list = result.getByTestId('byok-list');
    const refreshControl = list.props.refreshControl as {
      props: { onRefresh: () => void };
    };
    await act(async () => {
      refreshControl.props.onRefresh();
    });

    // The refetch failed, so the already-loaded second page survives
    // instead of collapsing back to a lone first page.
    await waitFor(() => expect(result.getByText('CI runner')).toBeTruthy());
    expect(result.getByText('Work laptop')).toBeTruthy();
  });
});

describe('an extra-page toggle failure reconciles instead of asserting (#6)', () => {
  it('drops the extras and softens the copy when the row cannot be reconciled locally', async () => {
    (mockedOpenrouter.fetchByokCredentials as jest.Mock).mockImplementation(
      async (params?: { offset?: number }) =>
        params?.offset ? { data: [ANTHROPIC], totalCount: 2 } : { data: [OPENAI], totalCount: 2 }
    );
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more credentials'));
    await waitFor(() => expect(result.getByText('CI runner')).toBeTruthy());

    givenApiFailure(
      'updateByokCredential',
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    await fireEvent.press(result.getAllByText('Disable')[1] as never);

    // Row-gone pinned copy (#10): no previous state is on screen to point
    // at — the credential was dropped with the extras.
    await waitFor(() => expect(result.getByText(/no longer shown/)).toBeTruthy());
    expect(result.queryByText(/still shows the previous state/)).toBeNull();
    // The extra row is dropped so it converges via refetch/Load more,
    // rather than holding a locally-rolled-back state as truth.
    await waitFor(() => expect(result.queryByText('CI runner')).toBeNull());
    expect(result.getByLabelText('Retry')).toBeTruthy();
  });

  it('restores the row on Retry and only then applies the toggle (#10)', async () => {
    (mockedOpenrouter.fetchByokCredentials as jest.Mock).mockImplementation(
      async (params?: { offset?: number }) =>
        params?.offset ? { data: [ANTHROPIC], totalCount: 2 } : { data: [OPENAI], totalCount: 2 }
    );
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more credentials'));
    await waitFor(() => expect(result.getByText('CI runner')).toBeTruthy());

    givenApiFailure(
      'updateByokCredential',
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    await fireEvent.press(result.getAllByText('Disable')[1] as never);
    await waitFor(() => expect(result.queryByText('CI runner')).toBeNull());
    expect(result.getByText(/no longer shown/)).toBeTruthy();

    // Retry now succeeds: the restore walk re-fetches the extra page, the
    // row reappears, and the replayed toggle leaves it reading Enable.
    (mockedOpenrouter.updateByokCredential as jest.Mock).mockResolvedValue({
      ...ANTHROPIC,
      disabled: true,
    });
    await fireEvent.press(result.getByLabelText('Retry'));
    await waitFor(() => expect(result.getByLabelText(/^Enable CI runner/)).toBeTruthy());
    expect(result.queryByText(/no longer shown/)).toBeNull();
  });
});

describe('production-pass pins', () => {
  const STRONG_BORDERS = ['#2A3336', '#C9C9CE'];
  const SELECTED_FILLS = ['#1C2A0B', '#EEF3DB'];

  function flattenedStyle(nodeStyle: unknown, state: object = { pressed: false }): object {
    const resolved =
      typeof nodeStyle === 'function' ? (nodeStyle as (s: object) => unknown)(state) : nodeStyle;
    return StyleSheet.flatten((resolved ?? {}) as never) as Record<string, unknown>;
  }

  function walkStyles(root: unknown): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [];
    walk(root, (node) => {
      const style = (node.props as { style?: unknown } | undefined)?.style;
      if (style) {
        try {
          out.push(flattenedStyle(style) as Record<string, unknown>);
        } catch {
          // Style functions needing richer state are skipped.
        }
      }
    });
    return out;
  }

  it('keeps sheet action bases at the Keys widths so 360dp stays one line (#0)', async () => {
    givenApi({
      fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
      fetchProviders: PROVIDER_CATALOGUE,
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await openCreateForm(result);
    // Scoped to the two sheet actions themselves: each Button's `style`
    // (the `flexBasis`) lands on its scaling wrapper — the box the parent
    // lays out — reached by climbing from the labelled host Pressable.
    // The old whole-tree walk passed on any unrelated node's 112/168
    // anywhere in the tree, and its `toMatchObject({})` Cancel matcher
    // matched every object, so a regressed sheet basis shipped green.
    const flexBasisOf = (label: string): unknown => {
      let node: unknown = result.getByLabelText(label);
      while (node && typeof node === 'object') {
        const style = (node as { props?: { style?: unknown } }).props?.style;
        if (style) {
          try {
            const basis = (flattenedStyle(style) as Record<string, unknown>).flexBasis;
            if (typeof basis === 'number') return basis;
          } catch {
            // A style function needing richer press state: keep climbing.
          }
        }
        node = (node as { parent?: unknown }).parent;
      }
      return undefined;
    };
    expect(flexBasisOf('Cancel')).toBe(112);
    expect(flexBasisOf('Add credential')).toBe(168);
  });

  it('replaces the form with the discard confirmation instead of stacking (#1)', async () => {
    givenApi({
      fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
      fetchProviders: PROVIDER_CATALOGUE,
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await openCreateForm(result);
    await typeSecret(result);

    await fireEvent.press(
      result.getByTestId('byok-create-sheet-scrim', { includeHiddenElements: true })
    );
    await waitFor(() =>
      expect(result.getByText('Discard changes to this credential?')).toBeTruthy()
    );
    // The form is unmounted while confirming: no live Add, no editable field.
    expect(result.queryByTestId('byok-secret')).toBeNull();
    expect(result.queryByLabelText('Add credential')).toBeNull();

    await fireEvent.press(result.getByText('Keep editing'));
    await waitFor(() => expect(result.getByTestId('byok-secret')).toBeTruthy());
    expect((result.getByTestId('byok-secret').props as { value?: string }).value).toBe(
      'sk-proj-test'
    );
  });

  it('drops the Select word from provider rows and borders the picker well (#2/#5)', async () => {
    givenApi({
      fetchByokCredentials: { data: [OPENAI, ANTHROPIC], totalCount: 2 },
      fetchProviders: PROVIDER_CATALOGUE,
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());

    // Filter pill: the unselected pill carries the strong border.
    const unselected = result.getByLabelText('OpenAI, 1 credential');
    const pillStyle = flattenedStyle((unselected.props as { style?: unknown }).style) as Record<
      string,
      unknown
    >;
    expect(STRONG_BORDERS).toContain(pillStyle.borderColor);

    await fireEvent.press(result.getByText('Add a credential'));
    await waitFor(() => expect(result.getByText('Choose a provider')).toBeTruthy());
    // Chevron alone affords picking; no competing "Select" tap word.
    expect(result.queryByText('Select')).toBeNull();
    const wellStyles = walkStyles(result.root);
    expect(
      wellStyles.some(
        (style) => STRONG_BORDERS.includes(style.borderColor as string) && style.borderWidth != null
      )
    ).toBe(true);
  });

  it('shows card-shaped skeletons while the first page loads (#3)', async () => {
    (mockedOpenrouter.fetchByokCredentials as jest.Mock).mockImplementation(
      () => new Promise(() => {})
    );
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getAllByTestId('byok-card-skeleton')).toHaveLength(2));
    const first = result.getAllByTestId('byok-card-skeleton')[0];
    if (!first) throw new Error('No card skeleton rendered');
    const style = flattenedStyle((first.props as { style?: unknown }).style) as Record<
      string,
      unknown
    >;
    expect(Number(style.minHeight)).toBeGreaterThanOrEqual(200);
  });

  it('expands the full allowed-models list sighted (#6)', async () => {
    givenApi({
      fetchByokCredentials: {
        data: [
          {
            ...RESTRICTED,
            allowed_models: ['m/one', 'm/two', 'm/three', 'm/four'],
          },
        ],
        totalCount: 1,
      },
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('+2 more')).toBeTruthy());
    expect(result.queryByText(/m\/four/)).toBeNull();
    await fireEvent.press(result.getByText('+2 more'));
    await waitFor(() => expect(result.getByText('Show less')).toBeTruthy());
    expect(
      result.getByText(/m\/one, m\/two, m\/three, m\/four/, { includeHiddenElements: true })
    ).toBeTruthy();
  });

  it('does not assert a zero count when the first load fails uncached (#7)', async () => {
    givenApiFailure(
      'fetchByokCredentials',
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() =>
      expect(result.getByText('OpenRouter returned a server error.')).toBeTruthy()
    );
    expect(result.queryByText(/^0 credentials/)).toBeNull();
    expect(
      result.getByText('Could not load credentials — the account total is not known yet')
    ).toBeTruthy();
  });

  it('disables the Workspace scope on a loaded-empty roster (#8)', async () => {
    givenApi({
      fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
      fetchProviders: PROVIDER_CATALOGUE,
      fetchWorkspaces: [],
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await openCreateForm(result);
    await waitFor(() => expect(result.getByText(/This account has no workspaces/)).toBeTruthy());
    const workspaceOption = result.getByLabelText('Workspace');
    expect(workspaceOption.props.accessibilityState).toMatchObject({ disabled: true });
    expect(workspaceOption.props.accessibilityHint).toBe('This account has no workspaces');
  });

  it('blocks submit when the picked workspace is deleted from the roster (#8)', async () => {
    const beta = { id: 'ws_2', name: 'Beta workspace', slug: 'beta' };
    givenApi({
      fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
      fetchProviders: PROVIDER_CATALOGUE,
      fetchWorkspaces: [WORKSPACE],
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await openCreateForm(result);
    await typeSecret(result);
    await waitFor(() => expect(result.getByLabelText('Workspace')).toBeTruthy());
    await fireEvent.press(result.getByLabelText('Workspace'));
    await waitFor(() => expect(result.getByText('Alpha workspace')).toBeTruthy());
    await fireEvent.press(result.getByText('Alpha workspace'));
    await waitFor(() => expect(result.getByText('Selected')).toBeTruthy());

    // The roster refetches while the sheet is open; ws_1 is gone.
    (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockResolvedValue([beta]);
    const client = harnessQueryClients[harnessQueryClients.length - 1];
    await act(async () => {
      await client?.refetchQueries({ queryKey: ['workspaces', 'management', 1], exact: true });
    });
    await waitFor(() => expect(result.getByText('Beta workspace')).toBeTruthy());
    expect(result.queryByText('Alpha workspace')).toBeNull();

    // The dead id must not submit: Add surfaces the choice error instead.
    await fireEvent.press(result.getByLabelText('Add credential'));
    await waitFor(() => expect(result.getByText(/Choose the workspace/)).toBeTruthy());
    expect(mockedOpenrouter.createByokCredential).not.toHaveBeenCalled();

    await fireEvent.press(result.getByText('Beta workspace'));
    await waitFor(() => expect(result.queryByText(/Choose the workspace/)).toBeNull());
  });

  it('submits a workspace-scoped create with workspace_id (#27)', async () => {
    givenApi({
      fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
      fetchProviders: PROVIDER_CATALOGUE,
      fetchWorkspaces: [WORKSPACE],
      createByokCredential: { ...OPENAI, workspace_id: 'ws_1' },
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await openCreateForm(result);
    await typeSecret(result);
    await waitFor(() =>
      expect(
        result.getByText('Global means every workspace on the account can use this key.')
      ).toBeTruthy()
    );
    await fireEvent.press(result.getByLabelText('Workspace'));
    await waitFor(() => expect(result.getByText('Alpha workspace')).toBeTruthy());
    await fireEvent.press(result.getByText('Alpha workspace'));
    await waitFor(() => expect(result.getByText('Selected')).toBeTruthy());
    // Selected workspace row carries the selected fill (#5).
    const radio = result
      .getAllByRole('radio')
      .find(
        (node) =>
          (node.props as { accessibilityLabel?: string }).accessibilityLabel ===
          'Alpha workspace, alpha'
      );
    expect(radio).toBeTruthy();
    const radioStyle = flattenedStyle((radio?.props as { style?: unknown }).style) as Record<
      string,
      unknown
    >;
    expect(SELECTED_FILLS).toContain(radioStyle.backgroundColor);

    await fireEvent.press(result.getByLabelText('Add credential'));
    await waitFor(() => expect(result.queryByTestId('byok-secret')).toBeNull());
    expect((mockedOpenrouter.createByokCredential as jest.Mock).mock.calls[0][0]).toMatchObject({
      provider: 'openai',
      key: 'sk-proj-test',
      workspace_id: 'ws_1',
    });
  });

  it('tones workspace picker rows disabled while the create is in flight (#20)', async () => {
    givenApi({
      fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
      fetchProviders: PROVIDER_CATALOGUE,
      fetchWorkspaces: [WORKSPACE],
    });
    let resolveCreate: (value: unknown) => void = () => {};
    (mockedOpenrouter.createByokCredential as jest.Mock).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCreate = resolve as (value: unknown) => void;
        })
    );
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await openCreateForm(result);
    await typeSecret(result);
    await fireEvent.press(result.getByLabelText('Workspace'));
    await waitFor(() => expect(result.getByText('Alpha workspace')).toBeTruthy());
    await fireEvent.press(result.getByText('Alpha workspace'));
    await waitFor(() => expect(result.getByText('Selected')).toBeTruthy());
    await fireEvent.press(result.getByLabelText('Add credential'));
    await waitFor(() =>
      expect(result.getByLabelText('Cancel').props.accessibilityState).toMatchObject({
        disabled: true,
      })
    );
    // While the mutation is in flight the row is functionally disabled
    // (the radio announces it) and must now read disabled too: disabled-tone
    // title/value and no selected wash, instead of staying full-strength
    // and tappable-looking. The tones are visual only — the inner row
    // carries no `disabled`, so no second accessibility stop appears.
    const DISABLED_TEXT = ['#636F70', '#83838B'];
    const titleStyle = flattenedStyle(
      (result.getByText('Alpha workspace').props as { style?: unknown }).style
    ) as Record<string, unknown>;
    expect(DISABLED_TEXT).toContain(titleStyle.color);
    const valueStyle = flattenedStyle(
      (result.getByText('Selected').props as { style?: unknown }).style
    ) as Record<string, unknown>;
    expect(DISABLED_TEXT).toContain(valueStyle.color);
    const radio = result
      .getAllByRole('radio')
      .find(
        (node) =>
          (node.props as { accessibilityLabel?: string }).accessibilityLabel ===
          'Alpha workspace, alpha'
      );
    expect(radio?.props.accessibilityState).toMatchObject({ selected: true, disabled: true });
    const radioStyle = flattenedStyle((radio?.props as { style?: unknown }).style) as Record<
      string,
      unknown
    >;
    expect(SELECTED_FILLS).not.toContain(radioStyle.backgroundColor);
    await act(async () => {
      resolveCreate(OPENAI);
    });
    await waitFor(() => expect(result.queryByTestId('byok-secret')).toBeNull());
  });

  it('states disabled scope and no-routing consequence in the delete sheet (#9)', async () => {
    givenApi({
      fetchByokCredentials: { data: [{ ...OPENAI, disabled: true }], totalCount: 1 },
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await pressDelete(result, 0);
    await waitFor(() =>
      expect(result.getByText('Disabled — no workspace can currently use it')).toBeTruthy()
    );
    expect(result.getByText('Deleting a disabled credential changes no routing')).toBeTruthy();
    expect(result.queryByText('Requests will route via OpenRouter credit')).toBeNull();
  });

  it('uses singular grammar in the qualified unrestricted title (#11)', async () => {
    givenApi({ fetchByokCredentials: { data: [OPENAI], totalCount: 40 } });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() =>
      expect(result.getByText('1 of the credentials shown has no allowlist')).toBeTruthy()
    );
  });

  it('latches secondary reads behind the credentials settle (#12)', async () => {
    let resolveCredentials: (value: unknown) => void = () => {};
    (mockedOpenrouter.fetchByokCredentials as jest.Mock).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCredentials = resolve as (value: unknown) => void;
        })
    );
    (mockedOpenrouter.fetchProviders as jest.Mock).mockClear();
    (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockClear();
    const result = await renderScreen(<ByokScreen />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(mockedOpenrouter.fetchProviders).not.toHaveBeenCalled();
    expect(mockedOpenrouter.fetchWorkspaces).not.toHaveBeenCalled();

    await act(async () => {
      resolveCredentials({ data: [OPENAI], totalCount: 1 });
    });
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await waitFor(() => expect(mockedOpenrouter.fetchProviders).toHaveBeenCalled());
  });

  it('stamps merged freshness from the older extras fetch (#13)', async () => {
    (mockedOpenrouter.fetchByokCredentials as jest.Mock).mockImplementation(
      async (params?: { offset?: number }) =>
        params?.offset ? { data: [ANTHROPIC], totalCount: 2 } : { data: [OPENAI], totalCount: 2 }
    );
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more credentials'));
    await waitFor(() => expect(result.getByText('CI runner')).toBeTruthy());
    expect(result.queryByText(/some rows loaded earlier/)).toBeNull();

    // Let the extras clock tick behind, then refetch page 1 alone (the
    // foreground-refetch shape that used to advance the stamp over extras).
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    const client = harnessQueryClients[harnessQueryClients.length - 1];
    await act(async () => {
      await client?.refetchQueries({ queryKey: ['byok', 'management', 1], exact: true });
    });
    await waitFor(() => expect(result.getByText(/some rows loaded earlier/)).toBeTruthy());
    expect(result.getByText('CI runner')).toBeTruthy();
  });

  it('clears pinned toggle failure when the credential is deleted (#14)', async () => {
    const serverRows = [{ ...OPENAI }];
    (mockedOpenrouter.fetchByokCredentials as jest.Mock).mockImplementation(async () => ({
      data: serverRows.map((row) => ({ ...row })),
      totalCount: serverRows.length,
    }));
    (mockedOpenrouter.deleteByokCredential as jest.Mock).mockImplementation(async () => {
      serverRows.length = 0;
      return {};
    });
    givenApiFailure(
      'updateByokCredential',
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await fireEvent.press(result.getByText('Disable'));
    await waitFor(() => expect(result.getByText("Couldn't change this credential")).toBeTruthy());

    await pressDelete(result, 0);
    await waitFor(() => expect(result.getByText('Delete permanently')).toBeTruthy());
    await fireEvent.press(result.getByText('Delete permanently'));
    await waitFor(() => expect(result.queryByText('Work laptop')).toBeNull());
    expect(result.queryByText("Couldn't change this credential")).toBeNull();
  });

  it('resets the provider picker cap on close (#15)', async () => {
    const catalogue = Array.from({ length: 25 }, (_, index) => ({
      slug: `p${index}`,
      name: `Provider ${index}`,
    }));
    givenApi({
      fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
      fetchProviders: catalogue,
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());

    await fireEvent.press(result.getByText('Add a credential'));
    await waitFor(() => expect(result.getByText('Choose a provider')).toBeTruthy());
    await fireEvent.press(result.getByText('Show more providers (5 more)'));
    await waitFor(() => expect(result.queryByText(/Show more providers/)).toBeNull());

    await pressHardwareBack(result);
    await waitFor(() => expect(result.queryByText('Choose a provider')).toBeNull());
    await fireEvent.press(result.getByText('Add a credential'));
    await waitFor(() => expect(result.getByText('Choose a provider')).toBeTruthy());
    expect(result.getByText('Show more providers (5 more)')).toBeTruthy();
  });

  it('caps the workspace picker at the provider page size until Show more (#14)', async () => {
    const roster = Array.from({ length: 25 }, (_, index) => ({
      id: `ws_${index + 1}`,
      name: `Workspace ${index + 1}`,
      slug: `workspace-${index + 1}`,
    }));
    givenApi({
      fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
      fetchProviders: PROVIDER_CATALOGUE,
      fetchWorkspaces: roster,
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await openCreateForm(result);
    await fireEvent.press(result.getByLabelText('Workspace'));
    await waitFor(() => expect(result.getByText('Workspace 1')).toBeTruthy());
    // Only the first page-size slice mounts; the rest sit behind Show more
    // instead of remounting every row per form keystroke.
    expect(result.getByText('Workspace 20')).toBeTruthy();
    expect(result.queryByText('Workspace 21')).toBeNull();
    expect(result.queryByText('Workspace 25')).toBeNull();

    await fireEvent.press(result.getByText('Show more workspaces (5 more)'));
    await waitFor(() => expect(result.getByText('Workspace 25')).toBeTruthy());
    expect(result.queryByText(/Show more workspaces/)).toBeNull();
  });

  it('caps the workspace picker at 100 mounted rows and names the remainder (#9)', async () => {
    const roster = Array.from({ length: 130 }, (_, index) => ({
      id: `ws_${index + 1}`,
      name: `Workspace ${index + 1}`,
      slug: `workspace-${index + 1}`,
    }));
    givenApi({
      fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
      fetchProviders: PROVIDER_CATALOGUE,
      fetchWorkspaces: roster,
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await openCreateForm(result);
    await fireEvent.press(result.getByLabelText('Workspace'));
    await waitFor(() => expect(result.getByText('Workspace 1')).toBeTruthy());

    // Page 20 → 40 → 60 → 80 → 100 (the cap): the mount count never exceeds
    // the window, and the remainder is named instead of paged further.
    for (let page = 0; page < 4; page += 1) {
      await fireEvent.press(result.getByText(/Show more workspaces/));
    }
    await waitFor(() => expect(result.getByText('Workspace 100')).toBeTruthy());
    expect(result.queryByText('Workspace 101')).toBeNull();
    expect(result.queryByText(/Show more workspaces/)).toBeNull();
    expect(result.getByText('30 more — refine search.')).toBeTruthy();

    // The caption is now followable (#3): a real workspace search filters
    // the full roster before slicing, so row 101 is reachable and pickable
    // (and announces checked on Android via `checked:selected`, #14).
    await fireEvent.changeText(result.getByLabelText('Search workspaces'), 'Workspace 101');
    await waitFor(() => expect(result.getByText('Workspace 101')).toBeTruthy());
    await fireEvent.press(result.getByText('Workspace 101'));
    await waitFor(() =>
      expect(
        result.getByRole('radio', { name: 'Workspace 101, workspace-101' }).props.accessibilityState
      ).toMatchObject({ selected: true, checked: true })
    );
  });

  it('renders the checking-error retry instead of the Management gate (#16)', async () => {
    givenApi({ fetchByokCredentials: { data: [OPENAI], totalCount: 1 } });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await act(async () => {
      useCredentialStore.setState({
        status: 'checking',
        profile: null,
        hydrated: true,
        error: new ApiError({ kind: 'server', message: 'Credential check failed.' }),
      });
    });
    await waitFor(() => expect(result.getByText('Credential check failed.')).toBeTruthy());
    expect(result.getByLabelText('Try again')).toBeTruthy();
    expect(result.queryByText(/needs a Management key/)).toBeNull();
  });

  it('shows a cached providers refetch failure as a PartialNotice (#18)', async () => {
    givenApi({
      fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
      fetchProviders: PROVIDER_CATALOGUE,
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText(/OpenAI · sk-/)).toBeTruthy());
    (mockedOpenrouter.fetchProviders as jest.Mock).mockRejectedValue(
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    const client = harnessQueryClients[harnessQueryClients.length - 1];
    await act(async () => {
      await client?.refetchQueries({ queryKey: ['providers', 'public'], exact: true });
    });
    await waitFor(() =>
      expect(
        result.getByText('Provider names failed to refresh — showing cached names')
      ).toBeTruthy()
    );
    expect(result.getByText(/OpenAI · sk-/)).toBeTruthy();
  });

  it('distinguishes three simultaneous PartialNotice retries by name (#15)', async () => {
    givenApi({
      fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
      fetchProviders: PROVIDER_CATALOGUE,
      fetchWorkspaces: [WORKSPACE],
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText(/OpenAI · sk-/)).toBeTruthy());

    // Fail every cached read's refetch: credentials, workspace names and
    // provider names each keep their cached data and raise one notice.
    const failure = new ApiError({
      kind: 'server',
      message: 'OpenRouter returned a server error.',
    });
    (mockedOpenrouter.fetchByokCredentials as jest.Mock).mockRejectedValue(failure);
    (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockRejectedValue(failure);
    (mockedOpenrouter.fetchProviders as jest.Mock).mockRejectedValue(failure);
    const client = harnessQueryClients[harnessQueryClients.length - 1];
    await act(async () => {
      await client?.refetchQueries({ queryKey: ['byok', 'management', 1], exact: true });
      await client?.refetchQueries({ queryKey: ['workspaces', 'management', 1], exact: true });
      await client?.refetchQueries({ queryKey: ['providers', 'public'], exact: true });
    });

    // One "Retry" per read, but rotor/buttons lists must never present
    // three identical buttons that re-run three different reads.
    await waitFor(() => expect(result.getByLabelText('Retry credentials')).toBeTruthy());
    expect(result.getByLabelText('Retry workspace names')).toBeTruthy();
    expect(result.getByLabelText('Retry provider names')).toBeTruthy();
    // Cached content survives all three failures.
    expect(result.getByText(/OpenAI · sk-/)).toBeTruthy();

    // Each retry is wired to its own read (#22): pressing it gains exactly
    // that fetcher a call and leaves its siblings untouched. Counts are
    // reset immediately before each press so the deliberate refetch
    // failures above (which raised the notices) do not pollute the check.
    // The mocks still reject, so each notice survives to be pressed again.
    const fetchers = {
      'Retry credentials': mockedOpenrouter.fetchByokCredentials as jest.Mock,
      'Retry workspace names': mockedOpenrouter.fetchWorkspaces as jest.Mock,
      'Retry provider names': mockedOpenrouter.fetchProviders as jest.Mock,
    };
    for (const [label, fetcher] of Object.entries(fetchers)) {
      for (const mock of Object.values(fetchers)) mock.mockClear();
      await fireEvent.press(result.getByLabelText(label));
      await waitFor(() => expect(fetcher).toHaveBeenCalled());
      for (const [otherLabel, other] of Object.entries(fetchers)) {
        if (otherLabel !== label) expect(other).not.toHaveBeenCalled();
      }
    }
  });

  it('blocks Add and warns after an ambiguous create failure (#19)', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      givenApi({
        fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
        fetchProviders: PROVIDER_CATALOGUE,
      });
      givenApiFailure(
        'createByokCredential',
        new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
      );
      const result = await renderScreen(<ByokScreen />);
      await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
      await openCreateForm(result);
      await typeSecret(result);
      await fireEvent.press(result.getByLabelText('Add credential'));
      await waitFor(() =>
        expect(result.getByText('This credential may already have been created')).toBeTruthy()
      );
      expect(submitDisabled(result)).toBe(true);
      expect(spy).toHaveBeenCalledWith(expect.stringContaining('may already have been created'));
    } finally {
      spy.mockRestore();
    }
  });

  it('gates Add on the server-named Retry-After wait (#20)', async () => {
    givenApi({
      fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
      fetchProviders: PROVIDER_CATALOGUE,
    });
    (mockedOpenrouter.createByokCredential as jest.Mock).mockImplementation(async () => {
      throw new ApiError({
        kind: 'rate_limited',
        message: 'Slow down.',
        retryAfterMs: 1200,
      });
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await openCreateForm(result);
    await typeSecret(result);
    await fireEvent.press(result.getByLabelText('Add credential'));
    await waitFor(() => expect(result.getByText('Slow down.')).toBeTruthy());
    expect(submitDisabled(result)).toBe(true);
    await waitFor(() => expect(submitDisabled(result)).toBe(false), { timeout: 5000 });
  });

  it('bounded the secret at the state layer with a too-long error (#26)', async () => {
    givenApi({
      fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
      fetchProviders: PROVIDER_CATALOGUE,
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await openCreateForm(result);
    await fireEvent.changeText(result.getByTestId('byok-secret'), 'x'.repeat(9000));
    const field = result.getByTestId('byok-secret');
    expect(((field.props as { value?: string }).value ?? '').length).toBe(8192);
    expect(
      result.getByText(/too long to be a provider key/, { includeHiddenElements: true })
    ).toBeTruthy();
    expect(submitDisabled(result)).toBe(true);
  });

  it('clears a pasted secret from the clipboard across an epoch remount (#25)', async () => {
    clipboardMock.getStringAsync.mockImplementation(async () => 'sk-proj-test');
    givenApi({
      fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
      fetchProviders: PROVIDER_CATALOGUE,
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await openCreateForm(result);
    await typeSecret(result);

    (mockedOpenrouter.fetchByokCredentials as jest.Mock).mockResolvedValue({
      data: [{ ...OPENAI, id: 'bk_9', name: 'Other account credential' }],
      totalCount: 1,
    });
    await act(async () => {
      useCredentialStore.setState({ epoch: 9 });
    });
    await waitFor(() => expect(result.getByText('Other account credential')).toBeTruthy());
    // The unmount cleanup / registry wipe blanks the stranded paste.
    await waitFor(() => expect(clipboardMock.setStringAsync).toHaveBeenCalledWith(''));
    await expect(clearCopiedSecretNow()).resolves.toBe(true);
  });

  it('disables Cancel while a create is in flight and announces blocked back (#23)', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      givenApi({
        fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
        fetchProviders: PROVIDER_CATALOGUE,
      });
      let resolveCreate: (value: unknown) => void = () => {};
      (mockedOpenrouter.createByokCredential as jest.Mock).mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveCreate = resolve as (value: unknown) => void;
          })
      );
      const result = await renderScreen(<ByokScreen />);
      await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
      await openCreateForm(result);
      await typeSecret(result);
      await fireEvent.press(result.getByLabelText('Add credential'));
      await waitFor(() =>
        expect(result.getByLabelText('Cancel').props.accessibilityState).toMatchObject({
          disabled: true,
        })
      );
      await pressHardwareBack(result);
      expect(spy).toHaveBeenCalledWith('Please wait — still being sent');
      await act(async () => {
        resolveCreate(OPENAI);
      });
      await waitFor(() => expect(result.queryByTestId('byok-secret')).toBeNull());
    } finally {
      spy.mockRestore();
    }
  });

  it('moves focus into the form step after picking a provider (#24)', async () => {
    const focusSpy = jest
      .spyOn(AccessibilityInfo, 'setAccessibilityFocus')
      .mockImplementation(() => {});
    try {
      givenApi({
        fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
        fetchProviders: PROVIDER_CATALOGUE,
      });
      const result = await renderScreen(<ByokScreen />);
      await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
      await fireEvent.press(result.getByText('Add a credential'));
      await waitFor(() => expect(result.getByText('Choose a provider')).toBeTruthy());
      focusSpy.mockClear();
      if (Platform.OS === 'ios') {
        await fireEvent.press(result.getByText('OpenAI'));
        await waitFor(() => expect(result.getByTestId('byok-secret')).toBeTruthy());
        await waitFor(() => expect(focusSpy).toHaveBeenCalled());
      }
    } finally {
      focusSpy.mockRestore();
    }
  });
});

describe('web announcements and paused retries', () => {
  const originalOS = Platform.OS;
  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    onlineManager.setOnline(true);
  });

  it('exposes aria-checked and one roving tab stop on filter pills (#21)', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    givenApi({
      fetchByokCredentials: { data: [OPENAI, ANTHROPIC], totalCount: 2 },
      fetchProviders: PROVIDER_CATALOGUE,
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    // Strict `aria-checked` reads only (#21): the old helper fell back to
    // `accessibilityState.selected` (FilterPill sets no `checked`), so
    // dropping the hand-wired web spread — which RNW needs because it drops
    // `accessibilityState` from the DOM — kept this green. This renderer
    // strips `aria-*` before the host node, so read the prop where the
    // spread actually lands: the composite Pressable's props, reached by
    // walking the fiber chain (the `Button.test.tsx` flatPressableStyle
    // pattern). The assertions below require the literal true/false prop.
    const all = result.getByRole('radio', { name: 'All providers, 2 credentials' });
    const openai = result.getByRole('radio', { name: 'OpenAI, 1 credential' });
    const ariaChecked = (node: { props: Record<string, unknown> }): unknown => {
      type Fiber = {
        type?: unknown;
        memoizedProps?: Record<string, unknown>;
        return?: Fiber | null;
      };
      let fiber = (node as unknown as { unstable_fiber?: Fiber }).unstable_fiber;
      while (fiber) {
        if (
          typeof fiber.type === 'function' &&
          (fiber.type as { name?: string }).name === 'Pressable' &&
          fiber.memoizedProps != null &&
          'aria-checked' in fiber.memoizedProps
        ) {
          return fiber.memoizedProps['aria-checked'];
        }
        fiber = fiber.return ?? undefined;
      }
      return undefined;
    };
    expect(all.props.tabIndex).toBe(0);
    expect(openai.props.tabIndex).toBe(-1);
    expect(ariaChecked(all)).toBe(true);
    expect(ariaChecked(openai)).toBe(false);

    const key = (node: unknown, k: string) =>
      fireEvent(node as never, 'onKeyDown', { key: k, repeat: false, preventDefault: jest.fn() });
    await key(all, 'ArrowRight');
    // Pills sort by display name: Anthropic follows All.
    await waitFor(() =>
      expect(ariaChecked(result.getByRole('radio', { name: 'Anthropic, 1 credential' }))).toBe(true)
    );
    expect(result.queryByText('Work laptop')).toBeNull();
    await key(result.getByRole('radio', { name: 'All providers, 2 credentials' }), ' ');
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
  });

  it('routes confirmations through the shared web announcer only (#17)', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    // The shared `announce()` owns the web singleton region and never calls
    // `announceForAccessibility` on web — so a screen-local region (the old
    // `byok-live-region`, mounted twice) would double/triple-speak. Pin:
    // no local live region is mounted, and the native announcer is not
    // called for the confirmation on web.
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      const serverRows = [{ ...OPENAI }];
      (mockedOpenrouter.fetchByokCredentials as jest.Mock).mockImplementation(async () => ({
        data: serverRows.map((row) => ({ ...row })),
        totalCount: serverRows.length,
      }));
      (mockedOpenrouter.deleteByokCredential as jest.Mock).mockImplementation(async () => {
        serverRows.length = 0;
        return {};
      });
      const result = await renderScreen(<ByokScreen />);
      await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
      await pressDelete(result, 0);
      await waitFor(() => expect(result.getByText('Delete permanently')).toBeTruthy());
      await fireEvent.press(result.getByText('Delete permanently'));
      await waitFor(() => expect(result.queryByText('Work laptop')).toBeNull());
      expect(result.queryByTestId('byok-live-region')).toBeNull();
      expect(spy).not.toHaveBeenCalledWith('Deleted Work laptop');
    } finally {
      spy.mockRestore();
    }
  });

  it('disables (but does not spin) the offline retry while paused (#16)', async () => {
    (mockedOpenrouter.fetchByokCredentials as jest.Mock).mockImplementation(
      () => new Promise(() => {})
    );
    onlineManager.setOnline(false);
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('You are offline.')).toBeTruthy());
    // Paused contract: retry disabled, no in-flight spinner (`busy` false)
    // — spinning forever in airplane mode read as "progressing" (#16).
    await waitFor(() =>
      expect(result.getByLabelText('Try again').props.accessibilityState).toMatchObject({
        disabled: true,
      })
    );
    expect(
      (result.getByLabelText('Try again').props.accessibilityState as { busy?: boolean }).busy
    ).not.toBe(true);
  });
});

describe('gauntlet round 7 pins (fix-3)', () => {
  const STRONG_BORDERS = ['#2A3336', '#C9C9CE'];
  const GOOGLE = {
    ...OPENAI,
    id: 'bk_3',
    provider: 'google',
    name: 'Cloud runner',
    label: 'sk-goog-…11',
    sort_order: 3,
  };

  function flatStyle(nodeStyle: unknown, state: object = { pressed: false }): object {
    const resolved =
      typeof nodeStyle === 'function' ? (nodeStyle as (s: object) => unknown)(state) : nodeStyle;
    return StyleSheet.flatten((resolved ?? {}) as never) as Record<string, unknown>;
  }

  function allStyles(root: unknown): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [];
    walk(root, (node) => {
      const style = (node.props as { style?: unknown } | undefined)?.style;
      if (style) {
        try {
          out.push(
            flatStyle(style, { pressed: false, hovered: false, focused: false }) as Record<
              string,
              unknown
            >
          );
        } catch {
          // Style functions needing richer state are skipped.
        }
      }
    });
    return out;
  }

  it('keeps the allowed-models expander outside the accessible identity node at 44pt (#0)', async () => {
    givenApi({
      fetchByokCredentials: {
        data: [{ ...RESTRICTED, allowed_models: ['m/one', 'm/two', 'm/three', 'm/four'] }],
        totalCount: 1,
      },
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('+2 more')).toBeTruthy());

    const expander = result.getByLabelText('Show all 4 allowed models');
    // No ancestor may be the grouped identity node (the one whose label
    // carries the full allowed-models list): inside it the expander
    // collapses into the parent stop on iOS. Start at the parent — the
    // expander's own host is legitimately `accessible`.
    let insideIdentityNode = false;
    let cursor: unknown = (expander as { parent?: unknown }).parent;
    while (cursor && typeof cursor === 'object') {
      const props = (cursor as { props?: Record<string, unknown> }).props;
      if (
        props?.accessible === true &&
        typeof props.accessibilityLabel === 'string' &&
        props.accessibilityLabel.includes('allowed models:')
      )
        insideIdentityNode = true;
      cursor = (cursor as { parent?: unknown }).parent;
    }
    expect(insideIdentityNode).toBe(false);
    // 44pt box (the host style is already resolved by Pressable, so the
    // pressed/hover/focus branches are pinned by the FilterPill-parity
    // callback in code, not observable post-resolve here).
    expect(
      flatStyle(expander.props.style, { pressed: false, hovered: false, focused: false })
    ).toMatchObject({ minHeight: 44 });
    // Behaviour is unchanged: expanding still reveals the full list.
    await fireEvent.press(expander);
    await waitFor(() => expect(result.getByText('Show less')).toBeTruthy());
  });

  it('uses borderStrong on the provider button, clips picker washes, and words BYOK-only per credential (#1/#3/#9)', async () => {
    givenApi({
      fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
      fetchProviders: PROVIDER_CATALOGUE,
      fetchWorkspaces: [WORKSPACE],
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await fireEvent.press(result.getByText('Add a credential'));
    await waitFor(() => expect(result.getByText('Choose a provider')).toBeTruthy());
    // Provider picker Surface clips row fills to its rounded corners.
    expect(allStyles(result.root).some((style) => style.overflow === 'hidden')).toBe(true);

    await fireEvent.press(result.getByText('OpenAI'));
    await waitFor(() => expect(result.getByTestId('byok-secret')).toBeTruthy());
    const providerButton = result.getByLabelText(/Tap to change/);
    const buttonStyle = flatStyle(providerButton.props.style, {
      pressed: false,
      hovered: false,
      focused: false,
    }) as { borderColor?: string };
    expect(STRONG_BORDERS).toContain(buttonStyle.borderColor);

    // BYOK-only detail is about THIS credential's requests, not the provider.
    // (The visible detail sits in an accessibility-hidden container, so pin
    // it via the switch's merged label — label + detail.)
    expect(
      result.getByLabelText(/BYOK only, Requests routed to this credential must be backed by/)
    ).toBeTruthy();
    expect(result.queryByLabelText(/This provider serves only requests/)).toBeNull();

    // Workspace picker Surface clips too.
    await waitFor(() => expect(result.getByLabelText('Workspace')).toBeTruthy());
    await fireEvent.press(result.getByLabelText('Workspace'));
    await waitFor(() => expect(result.getByText('Alpha workspace')).toBeTruthy());
    expect(allStyles(result.root).some((style) => style.overflow === 'hidden')).toBe(true);
  });

  it('reserves the workspace trailing slot and mounts no duplicate inner stop (#4/#18)', async () => {
    givenApi({
      fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
      fetchProviders: PROVIDER_CATALOGUE,
      fetchWorkspaces: [WORKSPACE, { id: 'ws_2', name: 'Beta workspace', slug: 'beta' }],
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await openCreateForm(result);
    await waitFor(() => expect(result.getByLabelText('Workspace')).toBeTruthy());
    await fireEvent.press(result.getByLabelText('Workspace'));
    await waitFor(() => expect(result.getByText('Beta workspace')).toBeTruthy());

    // Every unselected row carries the reserved 16pt trailing placeholder
    // in its subtree, so selecting a row cannot reflow title/value sideways.
    for (const label of ['Alpha workspace, alpha', 'Beta workspace, beta'] as const) {
      const radio = result.getByLabelText(label);
      let hasReservedSlot = false;
      walk(radio, (node) => {
        const style = (node.props as { style?: unknown } | undefined)?.style;
        if (style && typeof style === 'object') {
          const flat = StyleSheet.flatten(style as never) as Record<string, unknown>;
          if (flat.width === 16 && flat.height === 16) hasReservedSlot = true;
        }
      });
      expect(hasReservedSlot).toBe(true);
    }
    // No second accessible element inside the radio rows.
    expect(result.queryAllByLabelText(/, not selected$/)).toHaveLength(0);
    expect(result.queryAllByLabelText(/, selected$/)).toHaveLength(0);
    const radioNames = result
      .getAllByRole('radio')
      .map((node) => (node.props as { accessibilityLabel?: string }).accessibilityLabel);
    // Same-named workspaces stay distinguishable to SR by slug (#12).
    expect(radioNames).toContain('Alpha workspace, alpha');
    expect(radioNames).toContain('Beta workspace, beta');
  });

  it('claims only reported order in the header and states the runtime fallback rule in the footer (#5)', async () => {
    givenApi({
      fetchByokCredentials: {
        data: [{ ...OPENAI, sort_order: null }, ANTHROPIC],
        totalCount: 2,
      },
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    expect(
      result.getByText('Credentials by reported order — some order not reported')
    ).toBeTruthy();
    expect(result.queryByText('In the order OpenRouter tries them')).toBeNull();
    expect(
      result.getByText(/At runtime OpenRouter tries non-fallback credentials before fallback/)
    ).toBeTruthy();
    expect(result.queryByText(/the order OpenRouter tries credentials in, with/)).toBeNull();
  });

  it('hedges the delete-sheet routing prediction when required flags are unreported (#7)', async () => {
    givenApi({
      fetchByokCredentials: {
        data: [{ ...OPENAI, is_required: null, is_byok_only: null }],
        totalCount: 1,
      },
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await pressDelete(result, 0);
    await waitFor(() =>
      expect(result.getByText("We can't tell how requests will be routed")).toBeTruthy()
    );
    expect(result.queryByText('Requests will route via OpenRouter credit')).toBeNull();
    expect(result.queryByText('Requests will start failing, not switching')).toBeNull();
  });

  it('patches an extra-page row with the server record on toggle success (#14)', async () => {
    (mockedOpenrouter.fetchByokCredentials as jest.Mock).mockImplementation(
      async (params?: { offset?: number }) =>
        params?.offset ? { data: [ANTHROPIC], totalCount: 2 } : { data: [OPENAI], totalCount: 2 }
    );
    (mockedOpenrouter.updateByokCredential as jest.Mock).mockResolvedValue({
      ...ANTHROPIC,
      disabled: true,
      name: 'Server renamed',
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more credentials'));
    await waitFor(() => expect(result.getByText('CI runner')).toBeTruthy());

    await fireEvent.press(result.getAllByText('Disable')[1] as never);
    // The authoritative record (new name included) replaces the optimistic
    // guess; the row now reads Enable instead of Disable.
    await waitFor(() => expect(result.getByText('Server renamed')).toBeTruthy());
    expect(result.queryByText('CI runner')).toBeNull();
    expect(result.getAllByText('Enable')).toHaveLength(1);
  });

  it('registers a same-length replacement paste for clipboard wipe coverage (#20)', async () => {
    givenApi({
      fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
      fetchProviders: PROVIDER_CATALOGUE,
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await openCreateForm(result);
    const firstKey = 'sk-aaaa-secret-1111';
    const secondKey = 'sk-bbbb-secret-2222';
    expect(secondKey).toHaveLength(firstKey.length);
    await typeSecret(result, firstKey);
    // Select-all + paste the corrected key: equal length, delta 0 — the old
    // growth->1 registration test missed exactly this replacement. A real
    // paste means the clipboard holds the new value at paste time (#17):
    // the sheet confirms the genuine re-paste against the clipboard async.
    clipboardMock.getStringAsync.mockImplementation(async () => secondKey);
    await fireEvent.changeText(result.getByTestId('byok-secret'), secondKey);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    clipboardMock.setStringAsync.mockClear();
    await expect(clearCopiedSecretNow()).resolves.toBe(true);
    expect(clipboardMock.setStringAsync).toHaveBeenCalledWith('');
  });

  it('restores refresh extras when a mutation writes the cache during a failing refresh (#13)', async () => {
    let refreshPhase = false;
    let rejectRefreshFetch: (error: unknown) => void = () => {};
    (mockedOpenrouter.fetchByokCredentials as jest.Mock).mockImplementation(
      async (params?: { offset?: number }, signal?: AbortSignal) => {
        if (params?.offset) return { data: [ANTHROPIC], totalCount: 2 };
        if (refreshPhase)
          return new Promise((_, reject) => {
            rejectRefreshFetch = reject;
            // A real fetch honours the abort signal — the toggle's
            // `cancelQueries` aborts the in-flight refetch before its
            // optimistic write, which is the ordering the fix relies on.
            signal?.addEventListener?.('abort', () => reject(new Error('aborted')));
          });
        return { data: [OPENAI], totalCount: 2 };
      }
    );
    (mockedOpenrouter.updateByokCredential as jest.Mock).mockResolvedValue({
      ...OPENAI,
      disabled: true,
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more credentials'));
    await waitFor(() => expect(result.getByText('CI runner')).toBeTruthy());

    refreshPhase = true;
    const refreshControl = () =>
      result.getByTestId('byok-list').props.refreshControl as {
        props: { onRefresh: () => void; refreshing?: boolean };
      };
    await act(async () => {
      refreshControl().props.onRefresh();
    });
    // Toggle the first-page row while the refresh fetch is still in flight:
    // the mutation writes the list cache (advancing its clock) — the old
    // succeeded test read that as "refresh landed".
    await fireEvent.press(result.getAllByText('Disable')[0] as never);
    await waitFor(() => expect(result.getAllByText('Enable')).toHaveLength(1));

    await act(async () => {
      rejectRefreshFetch(
        new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
      );
    });
    await waitFor(() => expect(refreshControl().props.refreshing).toBe(false));
    // The refetch itself failed, so the snapshot must be restored despite
    // the mutation's cache write.
    expect(result.getByText('CI runner')).toBeTruthy();
    expect(result.getByText('Work laptop')).toBeTruthy();
  });

  it('keeps Retry pinned (disabled while walking) when the restore walk fails (#15)', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      (mockedOpenrouter.fetchByokCredentials as jest.Mock).mockImplementation(
        async (params?: { offset?: number }) =>
          params?.offset ? { data: [ANTHROPIC], totalCount: 2 } : { data: [OPENAI], totalCount: 2 }
      );
      const result = await renderScreen(<ByokScreen />);
      await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
      await fireEvent.press(result.getByText('Load more credentials'));
      await waitFor(() => expect(result.getByText('CI runner')).toBeTruthy());

      givenApiFailure(
        'updateByokCredential',
        new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
      );
      await fireEvent.press(result.getAllByText('Disable')[1] as never);
      await waitFor(() => expect(result.queryByText('CI runner')).toBeNull());
      expect(result.getByText(/no longer shown/)).toBeTruthy();

      // The restore walk now fails mid-flight (deferred so the disabled
      // state can be observed before rejecting).
      let rejectWalk: (error: unknown) => void = () => {};
      (mockedOpenrouter.fetchByokCredentials as jest.Mock).mockImplementation(
        async (params?: { offset?: number }) => {
          if (params?.offset)
            return new Promise((_, reject) => {
              rejectWalk = reject;
            });
          return { data: [OPENAI], totalCount: 2 };
        }
      );
      spy.mockClear();
      await fireEvent.press(result.getByLabelText('Retry'));
      await waitFor(() =>
        expect(result.getByLabelText('Retry').props.accessibilityState).toMatchObject({
          disabled: true,
        })
      );
      await act(async () => {
        rejectWalk(
          new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
        );
      });
      // Reload failure announced; the not-found outcome is NOT claimed and
      // the pinned Retry survives, re-enabled for another attempt.
      await waitFor(() =>
        expect(spy).toHaveBeenCalledWith(expect.stringContaining("Couldn't reload that credential"))
      );
      expect(spy).not.toHaveBeenCalledWith(expect.stringContaining('no longer on the account'));
      await waitFor(() =>
        expect(result.getByLabelText('Retry').props.accessibilityState).not.toMatchObject({
          disabled: true,
        })
      );
      expect(result.getByText(/no longer shown/)).toBeTruthy();
    } finally {
      spy.mockRestore();
    }
  });

  it('announces the count and focuses the restored toggle after a successful row-gone retry (#19)', async () => {
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    const focusSpy = jest
      .spyOn(AccessibilityInfo, 'setAccessibilityFocus')
      .mockImplementation(() => {});
    try {
      (mockedOpenrouter.fetchByokCredentials as jest.Mock).mockImplementation(
        async (params?: { offset?: number }) =>
          params?.offset ? { data: [ANTHROPIC], totalCount: 2 } : { data: [OPENAI], totalCount: 2 }
      );
      const result = await renderScreen(<ByokScreen />);
      await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
      await fireEvent.press(result.getByText('Load more credentials'));
      await waitFor(() => expect(result.getByText('CI runner')).toBeTruthy());

      givenApiFailure(
        'updateByokCredential',
        new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
      );
      await fireEvent.press(result.getAllByText('Disable')[1] as never);
      await waitFor(() => expect(result.queryByText('CI runner')).toBeNull());

      (mockedOpenrouter.updateByokCredential as jest.Mock).mockResolvedValue({
        ...ANTHROPIC,
        disabled: true,
      });
      announceSpy.mockClear();
      focusSpy.mockClear();
      await fireEvent.press(result.getByLabelText('Retry'));
      await waitFor(() => expect(result.getAllByText('Enable')).toHaveLength(1));
      await waitFor(() => expect(announceSpy).toHaveBeenCalledWith('2 credentials shown'));
      if (Platform.OS === 'ios') expect(focusSpy).toHaveBeenCalled();
    } finally {
      announceSpy.mockRestore();
      focusSpy.mockRestore();
    }
  });

  it('auto-clears an orphaned filter, announces the count and lands focus on the All pill (#10/#19)', async () => {
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    const focusSpy = jest
      .spyOn(AccessibilityInfo, 'setAccessibilityFocus')
      .mockImplementation(() => {});
    try {
      givenApi({
        fetchByokCredentials: { data: [OPENAI, ANTHROPIC, GOOGLE], totalCount: 3 },
        fetchProviders: PROVIDER_CATALOGUE,
      });
      const result = await renderScreen(<ByokScreen />);
      await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
      await fireEvent.press(result.getByText('Anthropic · 1'));
      await waitFor(() => expect(result.queryByText('Work laptop')).toBeNull());

      // The filtered provider vanishes elsewhere; OpenAI + Google remain, so
      // the pill row (and its All pill) stays mounted with nothing visible.
      (mockedOpenrouter.fetchByokCredentials as jest.Mock).mockResolvedValue({
        data: [OPENAI, GOOGLE],
        totalCount: 2,
      });
      const client = harnessQueryClients[harnessQueryClients.length - 1];
      await act(async () => {
        await client?.refetchQueries({ queryKey: ['byok', 'management', 1], exact: true });
      });
      // The orphaned filter clears itself (#10): the selected provider is
      // gone, so the list returns to unfiltered with the landing
      // announcement and focus on the always-mounted All pill — there is
      // no filtered-empty state left for a manual Clear filter to rescue.
      announceSpy.mockClear();
      focusSpy.mockClear();
      await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
      await waitFor(() => expect(announceSpy).toHaveBeenCalledWith('2 credentials shown'));
      if (Platform.OS === 'ios') expect(focusSpy).toHaveBeenCalled();
    } finally {
      announceSpy.mockRestore();
      focusSpy.mockRestore();
    }
  });

  it('auto-clears the orphaned filter silently when the rail unmounts (#8/#10)', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      givenApi({
        fetchByokCredentials: { data: [OPENAI, ANTHROPIC], totalCount: 2 },
        fetchProviders: PROVIDER_CATALOGUE,
      });
      const result = await renderScreen(<ByokScreen />);
      await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
      await fireEvent.press(result.getByText('Anthropic · 1'));
      await waitFor(() => expect(result.queryByText('Work laptop')).toBeNull());

      // Account shrinks to the single remaining credential while filtered.
      (mockedOpenrouter.fetchByokCredentials as jest.Mock).mockResolvedValue({
        data: [OPENAI],
        totalCount: 1,
      });
      spy.mockClear();
      const client = harnessQueryClients[harnessQueryClients.length - 1];
      await act(async () => {
        await client?.refetchQueries({ queryKey: ['byok', 'management', 1], exact: true });
      });
      // Only one provider remains, so the rail unmounts and the landing is
      // not armed (#10): the orphaned filter clears, the unfiltered list
      // returns, and no stale "0 shown" announcement (in either grammar)
      // fires for a filter that no longer exists.
      await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
      expect(spy).not.toHaveBeenCalledWith('0 of 1 credentials shown');
      expect(spy).not.toHaveBeenCalledWith('0 of 1 credential shown');
    } finally {
      spy.mockRestore();
    }
  });

  it('announces when no browser can open the BYOK settings link (#21)', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockRejectedValue(new Error('no browser'));
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      givenApi({ fetchByokCredentials: { data: [OPENAI], totalCount: 1 } });
      const result = await renderScreen(<ByokScreen />);
      await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
      await fireEvent.press(result.getByText('Open BYOK settings'));
      await waitFor(() =>
        expect(spy).toHaveBeenCalledWith(
          "Couldn't open that page — go to openrouter.ai/settings/integrations yourself."
        )
      );
    } finally {
      openURL.mockRestore();
      spy.mockRestore();
    }
  });
});

describe('gauntlet round 8 pins (fix-1)', () => {
  it('suppresses the intro notice when the loaded list is empty (#0)', async () => {
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('No provider credentials')).toBeTruthy());
    // The educational block sits above the FlatList empty slot; with
    // nothing visible it burying the recovery CTA below the fold was the
    // defect — the empty state itself stays.
    expect(result.queryByText('Your provider keys, held by OpenRouter')).toBeNull();
    expect(result.queryByText(/Providers include OpenAI, Anthropic and Google/)).toBeNull();
  });

  it('does not describe a disabled unrestricted credential as currently usable (#4)', async () => {
    givenApi({
      fetchByokCredentials: { data: [{ ...OPENAI, disabled: true }], totalCount: 1 },
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() =>
      expect(
        result.getByText('No allowlists — currently disabled, so no key can use it until enabled')
      ).toBeTruthy()
    );
    // The aggregate header warning must not claim the disabled credential
    // "can be spent by any key"; it qualifies the disabled state instead.
    expect(result.queryByText(/can be spent by any key/)).toBeNull();
    expect(result.getByText(/currently disabled, so no key can spend/)).toBeTruthy();
  });

  it('keeps allowlist sizes for a disabled restricted credential, prefixed (#4)', async () => {
    givenApi({
      fetchByokCredentials: { data: [{ ...RESTRICTED, disabled: true }], totalCount: 1 },
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() =>
      expect(
        result.getByText(
          'Currently disabled — Models: 2 allowed · OpenRouter keys: 1 allowed · Users: any'
        )
      ).toBeTruthy()
    );
  });

  it('de-emphasizes a disabled credential title like the Keys screen (#2)', async () => {
    givenApi({
      fetchByokCredentials: {
        data: [OPENAI, { ...ANTHROPIC, disabled: true }],
        totalCount: 2,
      },
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('CI runner')).toBeTruthy());
    const colorOf = (text: string) =>
      (StyleSheet.flatten(result.getByText(text).props.style as never) as { color?: string }).color;
    expect(colorOf('CI runner')).not.toBe(colorOf('Work laptop'));
    expect(result.getByText('Disabled')).toBeTruthy();
  });

  it('announces reported order, never try position, in the row label (#20)', async () => {
    givenApi({ fetchByokCredentials: { data: [OPENAI], totalCount: 1 } });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    expect(result.getByLabelText(/reported order 1/)).toBeTruthy();
    expect(result.queryByLabelText(/try position/)).toBeNull();
    expect(result.queryByLabelText(/try order/)).toBeNull();
  });

  it('moves the scope consequence below the Segmented, selection-aware (#1)', async () => {
    givenApi({
      fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
      fetchProviders: PROVIDER_CATALOGUE,
      fetchWorkspaces: [WORKSPACE],
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await openCreateForm(result);
    await typeSecret(result);
    await waitFor(() =>
      expect(
        result.getByText('Global means every workspace on the account can use this key.')
      ).toBeTruthy()
    );
    await fireEvent.press(result.getByLabelText('Workspace'));
    await waitFor(() =>
      expect(
        result.getByText(
          'Workspace scope means only the workspace you pick below can use this key.'
        )
      ).toBeTruthy()
    );
    expect(
      result.queryByText('Global means every workspace on the account can use this key.')
    ).toBeNull();
  });

  it('blanks the first-pasted secret on submit after a one-character correction (#17)', async () => {
    clipboardMock.getStringAsync.mockImplementation(async () => 'sk-firstpaste');
    givenApi({
      fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
      fetchProviders: PROVIDER_CATALOGUE,
      createByokCredential: OPENAI,
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await openCreateForm(result);
    await typeSecret(result, 'sk-firstpaste');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // Correct one character by typing: the field now holds the corrected
    // value, but the system clipboard still holds the first paste.
    await fireEvent.changeText(result.getByTestId('byok-secret'), 'sk-firstpastf');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    clipboardMock.setStringAsync.mockClear();
    await fireEvent.press(result.getByLabelText('Add credential'));
    await waitFor(() => expect(clipboardMock.setStringAsync).toHaveBeenCalledWith(''));
  });

  it('announces shown/hidden on reveal even without field focus (#13)', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      givenApi({ fetchProviders: PROVIDER_CATALOGUE });
      const result = await renderScreen(<ByokScreen />);
      await openCreateForm(result);
      await typeSecret(result);
      spy.mockClear();
      // No field focus/blur precedes this press (the SR eye-button path).
      await fireEvent.press(result.getByLabelText('Show the provider key'));
      await waitFor(() => expect(spy).toHaveBeenCalledWith('Provider key shown'));
      await fireEvent.press(result.getByLabelText('Hide the provider key'));
      await waitFor(() => expect(spy).toHaveBeenCalledWith('Provider key hidden'));
    } finally {
      spy.mockRestore();
    }
  });

  it('does not flip reveal when a rejecting capture await was superseded by typing (#18)', async () => {
    const prevent = ScreenCapture.preventScreenCaptureAsync as jest.Mock;
    let rejectPrevent: (error: unknown) => void = () => {};
    prevent.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectPrevent = reject as (error: unknown) => void;
        })
    );
    givenApi({ fetchProviders: PROVIDER_CATALOGUE });
    const result = await renderScreen(<ByokScreen />);
    await openCreateForm(result);
    await typeSecret(result);
    // Dispatch the press without awaiting the handler's async tail (the
    // connect suite's deferred-engage pattern): fireEvent returns after
    // dispatch while toggleReveal still awaits the engage.
    await fireEvent.press(result.getByLabelText('Show the provider key'));
    // Typing during the engage masks + releases — the exact signal the
    // catch branch must respect instead of flipping reveal back on.
    await fireEvent.changeText(result.getByTestId('byok-secret'), 'sk-proj-test2');
    await act(async () => {
      rejectPrevent(new Error('unavailable'));
    });
    expect(result.getByLabelText('Show the provider key')).toBeTruthy();
    expect(result.queryByLabelText('Hide the provider key')).toBeNull();
    prevent.mockImplementation(async () => undefined);
  });

  it('announces the choices when hardware back hits the discard confirmation (#16)', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      givenApi({
        fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
        fetchProviders: PROVIDER_CATALOGUE,
      });
      const result = await renderScreen(<ByokScreen />);
      await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
      await openCreateForm(result);
      await typeSecret(result);
      await fireEvent.press(
        result.getByTestId('byok-create-sheet-scrim', { includeHiddenElements: true })
      );
      await waitFor(() =>
        expect(result.getByText('Discard changes to this credential?')).toBeTruthy()
      );
      spy.mockClear();
      await pressHardwareBack(result);
      expect(spy).toHaveBeenCalledWith('Choose Keep editing or Discard changes');
      // The swallow itself is unchanged: the confirmation is still up.
      expect(result.getByText('Discard changes to this credential?')).toBeTruthy();
    } finally {
      spy.mockRestore();
    }
  });

  it('leaves the secret field without a truncating maxLength (#21)', async () => {
    givenApi({ fetchProviders: PROVIDER_CATALOGUE });
    const result = await renderScreen(<ByokScreen />);
    await openCreateForm(result);
    expect(
      (result.getByTestId('byok-secret').props as { maxLength?: number }).maxLength
    ).toBeUndefined();
  });

  it('disables Load more while the toggle-restore walk runs (#7)', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      (mockedOpenrouter.fetchByokCredentials as jest.Mock).mockImplementation(
        async (params?: { offset?: number }) =>
          params?.offset ? { data: [ANTHROPIC], totalCount: 2 } : { data: [OPENAI], totalCount: 2 }
      );
      const result = await renderScreen(<ByokScreen />);
      await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
      await fireEvent.press(result.getByText('Load more credentials'));
      await waitFor(() => expect(result.getByText('CI runner')).toBeTruthy());
      givenApiFailure(
        'updateByokCredential',
        new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
      );
      await fireEvent.press(result.getAllByText('Disable')[1] as never);
      await waitFor(() => expect(result.queryByText('CI runner')).toBeNull());

      let rejectWalk: (error: unknown) => void = () => {};
      (mockedOpenrouter.fetchByokCredentials as jest.Mock).mockImplementation(
        async (params?: { offset?: number }) => {
          if (params?.offset)
            return new Promise((_, reject) => {
              rejectWalk = reject;
            });
          return { data: [OPENAI], totalCount: 2 };
        }
      );
      await fireEvent.press(result.getByLabelText('Retry'));
      await waitFor(() =>
        expect(
          result.getByLabelText('Load more credentials').props.accessibilityState
        ).toMatchObject({
          disabled: true,
        })
      );
      await act(async () => {
        rejectWalk(
          new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
        );
      });
      await waitFor(() =>
        expect(spy).toHaveBeenCalledWith(expect.stringContaining("Couldn't reload that credential"))
      );
    } finally {
      spy.mockRestore();
    }
  });
});

describe('gauntlet round 8 web pins (fix-1)', () => {
  const originalOS = Platform.OS;
  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
  });

  it('warns on web where a capture-protection resolve is a noop (#18/#24)', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    givenApi({ fetchProviders: PROVIDER_CATALOGUE });
    const result = await renderScreen(<ByokScreen />);
    await openCreateForm(result);
    await typeSecret(result);
    await fireEvent.press(result.getByLabelText('Show the provider key'));
    await waitFor(() =>
      expect(
        result.getByText(/Screen-capture protection is unavailable/, {
          includeHiddenElements: true,
        })
      ).toBeTruthy()
    );
  });

  it('gives provider rows one roving tab stop; arrows move focus only (#15)', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    givenApi({ fetchProviders: PROVIDER_CATALOGUE });
    const result = await renderScreen(<ByokScreen />);
    await fireEvent.press(result.getByText('Add a credential'));
    await waitFor(() => expect(result.getByText('Choose a provider')).toBeTruthy());
    const openaiRow = result.getByRole('button', { name: 'OpenAI, openai' });
    const anthropicRow = result.getByRole('button', { name: 'Anthropic, anthropic' });
    // Rows sort by display name: Anthropic is first and holds the tab stop.
    expect(anthropicRow.props.tabIndex).toBe(0);
    expect(openaiRow.props.tabIndex).toBe(-1);
    // Arrow navigation must not pick a provider (no form yet)...
    await fireEvent(anthropicRow as never, 'onKeyDown', {
      key: 'ArrowDown',
      repeat: false,
      preventDefault: jest.fn(),
    });
    expect(result.queryByTestId('byok-secret')).toBeNull();
    // ...but Space activates the focused row.
    await fireEvent(anthropicRow as never, 'onKeyDown', {
      key: ' ',
      repeat: false,
      preventDefault: jest.fn(),
    });
    await waitFor(() => expect(result.getByTestId('byok-secret')).toBeTruthy());
  });
});

describe('gauntlet round 9 pins (fix-0)', () => {
  const flat = (style: unknown): Record<string, unknown> =>
    (StyleSheet.flatten(style as never) ?? {}) as Record<string, unknown>;

  function refreshControlOf(result: ScreenResult) {
    return (
      result.getByTestId('byok-list').props as {
        refreshControl?: { props: { onRefresh?: () => void; refreshing?: boolean } };
      }
    ).refreshControl;
  }

  it('gates the ordering heading and footnote on a list existing (#1)', async () => {
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('No provider credentials')).toBeTruthy());
    expect(result.queryByText('Credentials by reported order')).toBeNull();
    expect(result.queryByText(/Sorted by reported sort order/)).toBeNull();
    // The settings button stays reachable from the empty state.
    expect(result.getByText('Open BYOK settings')).toBeTruthy();
  });

  it('keeps the ordering chrome off the no-cache error state (#1)', async () => {
    givenApiFailure(
      'fetchByokCredentials',
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() =>
      expect(result.getByText('OpenRouter returned a server error.')).toBeTruthy()
    );
    expect(result.queryByText('Credentials by reported order')).toBeNull();
    expect(result.queryByText(/Sorted by reported sort order/)).toBeNull();
  });

  it('drops the phantom flags gap and separates the Added line (#2)', async () => {
    givenApi({ fetchByokCredentials: { data: [OPENAI], totalCount: 1 } });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    // A plain credential has no flags: its flags row carries no bottom pad.
    let plainPaddingBottom: unknown;
    walk(result.root, (node) => {
      if (!node.props?.style) return;
      const style = flat(node.props.style);
      if (style.gap === 6 && 'paddingBottom' in style) {
        plainPaddingBottom = style.paddingBottom;
      }
    });
    expect(plainPaddingBottom).toBe(0);
    const addedStyle = flat(result.getByText(/Added /).props.style);
    expect(Number(addedStyle.marginTop)).toBeGreaterThan(2);
  });

  it('words the shortfall qualifier grammatically in summary and pill labels (#4)', async () => {
    givenApi({
      fetchByokCredentials: {
        data: [{ ...OPENAI, disabled: true }, ANTHROPIC],
        totalCount: 40,
      },
      fetchProviders: PROVIDER_CATALOGUE,
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() =>
      expect(
        result.getByText(
          '2 of 40 credentials · 2 providers shown · 1 disabled shown · 2 unrestricted shown'
        )
      ).toBeTruthy()
    );
    await waitFor(() => expect(result.getByText('OpenAI · 1')).toBeTruthy());
    const labels = result.getAllByRole('radio').map((r) => r.props.accessibilityLabel);
    expect(labels).toContain('All providers, 2 credentials shown, of 40 total');
    expect(labels).toContain('OpenAI, 1 credential shown, of 40 total');
    // TalkBack checked state rides alongside selected (#14).
    const all = result.getByRole('radio', {
      name: 'All providers, 2 credentials shown, of 40 total',
    });
    expect(all.props.accessibilityState).toMatchObject({ selected: true, checked: true });
  });

  it('caps the provider picker at 100 rows and names the remainder (#7)', async () => {
    // Zero-padded names: the picker sorts by display name, so unpadded
    // numbers would interleave ("Provider 101" beside "Provider 10").
    const catalogue = Array.from({ length: 130 }, (_, index) => ({
      slug: `p${String(index + 1).padStart(3, '0')}`,
      name: `Provider ${String(index + 1).padStart(3, '0')}`,
    }));
    givenApi({
      fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
      fetchProviders: catalogue,
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await fireEvent.press(result.getByText('Add a credential'));
    await waitFor(() => expect(result.getByText('Choose a provider')).toBeTruthy());
    for (let page = 0; page < 4; page += 1) {
      await fireEvent.press(result.getByText(/Show more providers/));
    }
    await waitFor(() => expect(result.getByText('Provider 100')).toBeTruthy());
    expect(result.queryByText('Provider 101')).toBeNull();
    expect(result.queryByText(/Show more providers/)).toBeNull();
    expect(result.getByText('30 more — refine search.')).toBeTruthy();
    // The provider picker has a real search, so the remainder is reachable.
    await fireEvent.changeText(result.getByLabelText('Search providers'), 'Provider 129');
    await waitFor(() => expect(result.getByText('Provider 129')).toBeTruthy());
    expect(result.queryByText('Provider 100')).toBeNull();
  });

  it('stale-gates secondary refetches on pull-to-refresh (#8)', async () => {
    givenApi({
      fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
      fetchProviders: PROVIDER_CATALOGUE,
      fetchWorkspaces: [WORKSPACE],
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    (mockedOpenrouter.fetchProviders as jest.Mock).mockClear();
    (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockClear();
    await act(async () => {
      refreshControlOf(result)?.props.onRefresh?.();
    });
    await waitFor(() => expect(refreshControlOf(result)?.props.refreshing).toBe(false));
    // Both secondaries were fetched seconds ago — inside their staleTime,
    // so the pull re-reads only the headline credentials.
    expect(mockedOpenrouter.fetchProviders).not.toHaveBeenCalled();
    expect(mockedOpenrouter.fetchWorkspaces).not.toHaveBeenCalled();
  });

  it('refuses Load more while a pull-to-refresh is in flight (#10)', async () => {
    let refreshPhase = false;
    let resolveRefresh: (value: unknown) => void = () => {};
    (mockedOpenrouter.fetchByokCredentials as jest.Mock).mockImplementation(
      async (params?: { offset?: number }) => {
        if (params?.offset) return { data: [ANTHROPIC], totalCount: 2 };
        if (refreshPhase)
          return new Promise((resolve) => {
            resolveRefresh = resolve as (value: unknown) => void;
          });
        return { data: [OPENAI], totalCount: 2 };
      }
    );
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    refreshPhase = true;
    const onRefresh = refreshControlOf(result)?.props.onRefresh;
    await act(async () => {
      onRefresh?.();
    });
    await waitFor(() =>
      expect(result.getByLabelText('Load more credentials').props.accessibilityState).toMatchObject(
        { disabled: true }
      )
    );
    await fireEvent.press(result.getByText('Load more credentials'));
    await act(async () => {
      resolveRefresh({ data: [OPENAI], totalCount: 2 });
    });
    await waitFor(() => expect(refreshControlOf(result)?.props.refreshing).toBe(false));
    // The mid-refresh Load more never appended its page past the refresh
    // drop: no missing-middle gap, no stalled state.
    expect(result.queryByText('CI runner')).toBeNull();
    expect(result.getByText('Load more credentials')).toBeTruthy();
  });

  it('disables Delete on other rows while a toggle is in flight (#11)', async () => {
    givenApi({ fetchByokCredentials: { data: [OPENAI, ANTHROPIC], totalCount: 2 } });
    (mockedOpenrouter.updateByokCredential as jest.Mock).mockImplementation(
      () => new Promise(() => {})
    );
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('CI runner')).toBeTruthy());
    await fireEvent.press(result.getAllByText('Disable')[0] as never);
    await waitFor(() =>
      expect(result.getByLabelText(/Delete CI runner/).props.accessibilityState).toMatchObject({
        disabled: true,
      })
    );
  });

  it('terminates the restore walk on a fully-duplicate page (#12)', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      (mockedOpenrouter.fetchByokCredentials as jest.Mock).mockImplementation(
        async (params?: { offset?: number }) =>
          params?.offset ? { data: [ANTHROPIC], totalCount: 2 } : { data: [OPENAI], totalCount: 2 }
      );
      const result = await renderScreen(<ByokScreen />);
      await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
      await fireEvent.press(result.getByText('Load more credentials'));
      await waitFor(() => expect(result.getByText('CI runner')).toBeTruthy());
      givenApiFailure(
        'updateByokCredential',
        new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
      );
      await fireEvent.press(result.getAllByText('Disable')[1] as never);
      await waitFor(() => expect(result.queryByText('CI runner')).toBeNull());
      // The server ignores offset and reports no total: every walk page is
      // the already-known first page. The walk must stop, not loop.
      (mockedOpenrouter.fetchByokCredentials as jest.Mock).mockImplementation(async () => ({
        data: [{ ...OPENAI }],
        totalCount: null,
      }));
      (mockedOpenrouter.fetchByokCredentials as jest.Mock).mockClear();
      await fireEvent.press(result.getByLabelText('Retry'));
      await waitFor(() =>
        expect(spy).toHaveBeenCalledWith(expect.stringContaining("Couldn't reload that credential"))
      );
      expect((mockedOpenrouter.fetchByokCredentials as jest.Mock).mock.calls.length).toBeLessThan(
        5
      );
      // The failure + Retry survive for another attempt.
      expect(result.getByLabelText('Retry')).toBeTruthy();
    } finally {
      spy.mockRestore();
    }
  });

  it('expands a truncated two-long-id allowlist from the rendered line count (#0)', async () => {
    const longA = 'google/gemini-2.5-flash-lite-preview-06-17';
    const longB = 'google/gemini-2.5-flash-preview-06-17-extra-long';
    givenApi({
      fetchByokCredentials: {
        data: [{ ...RESTRICTED, allowed_models: [longA, longB] }],
        totalCount: 1,
      },
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    // Count-based gate alone shows no expander for a 2-item list...
    expect(result.queryByText('Show all')).toBeNull();
    // ...until layout reports the collapsed preview really truncated.
    const preview = result.getByText(`${longA}, ${longB}`, { includeHiddenElements: true });
    await fireEvent(preview as never, 'onTextLayout', {
      nativeEvent: { lines: [{}, {}, {}] },
    });
    await waitFor(() => expect(result.getByText('Show all')).toBeTruthy());
    await fireEvent.press(result.getByText('Show all'));
    await waitFor(() => expect(result.getByText('Show less')).toBeTruthy());
  });

  it('focuses the workspace radiogroup on a workspace-required submit (#16)', async () => {
    const spy = jest.spyOn(AccessibilityInfo, 'setAccessibilityFocus').mockImplementation(() => {});
    try {
      givenApi({
        fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
        fetchProviders: PROVIDER_CATALOGUE,
        fetchWorkspaces: [WORKSPACE],
      });
      const result = await renderScreen(<ByokScreen />);
      await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
      await openCreateForm(result);
      await typeSecret(result);
      await waitFor(() =>
        expect(
          result.getByText('Global means every workspace on the account can use this key.')
        ).toBeTruthy()
      );
      await fireEvent.press(result.getByLabelText('Workspace'));
      await waitFor(() => expect(result.getByText('Alpha workspace')).toBeTruthy());
      spy.mockClear();
      await fireEvent.press(result.getByLabelText('Add credential'));
      await waitFor(() => expect(result.getByText(/Choose the workspace/)).toBeTruthy());
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('announces the Keep-editing return from the discard confirmation (#17)', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      givenApi({
        fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
        fetchProviders: PROVIDER_CATALOGUE,
      });
      const result = await renderScreen(<ByokScreen />);
      await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
      await openCreateForm(result);
      await typeSecret(result);
      await fireEvent.press(
        result.getByTestId('byok-create-sheet-scrim', { includeHiddenElements: true })
      );
      await waitFor(() =>
        expect(result.getByText('Discard changes to this credential?')).toBeTruthy()
      );
      spy.mockClear();
      await fireEvent.press(result.getByText('Keep editing'));
      await waitFor(() =>
        expect(result.queryByText('Discard changes to this credential?')).toBeNull()
      );
      expect(spy).toHaveBeenCalledWith('Credential form');
    } finally {
      spy.mockRestore();
    }
  });

  it('hints why Add is disabled when the secret is simply empty (#18)', async () => {
    givenApi({
      fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
      fetchProviders: PROVIDER_CATALOGUE,
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await openCreateForm(result);
    expect(result.getByLabelText('Add credential').props.accessibilityHint).toBe(
      'Paste the provider key first'
    );
  });

  it('gives the iOS clipboard hint a subject for the sync clause (#5)', async () => {
    givenApi({
      fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
      fetchProviders: PROVIDER_CATALOGUE,
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await openCreateForm(result);
    const hint = result.getByText(
      /but the copy may sync to nearby devices via Universal Clipboard before then/,
      {
        includeHiddenElements: true,
      }
    );
    expect(hint).toBeTruthy();
    expect(
      result.queryByText(/in about a minute, may sync/, { includeHiddenElements: true })
    ).toBeNull();
  });

  it('registers the actual clipboard content for a segment paste (#20)', async () => {
    givenApi({
      fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
      fetchProviders: PROVIDER_CATALOGUE,
      createByokCredential: ANTHROPIC,
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await openCreateForm(result);
    // A typed prefix, then a pasted segment: the field value is the
    // concatenation, but the clipboard holds only the segment.
    clipboardMock.getStringAsync.mockImplementation(async () => 'sk-secretsegment');
    await fireEvent.changeText(result.getByTestId('byok-secret'), 'prefix-');
    await fireEvent.changeText(result.getByTestId('byok-secret'), 'prefix-sk-secretsegment');
    await waitFor(() =>
      expect(result.getByLabelText('Add credential').props.accessibilityState).toMatchObject({
        disabled: false,
      })
    );
    clipboardMock.setStringAsync.mockClear();
    await fireEvent.press(result.getByLabelText('Add credential'));
    await waitFor(() => expect(result.queryByTestId('byok-secret')).toBeNull());
    // Cleared via the first-pasted (actual clipboard) value, not the
    // submitted concatenation the clipboard never held.
    expect(clipboardMock.setStringAsync).toHaveBeenCalledWith('');
  });

  it('registers the actual clipboard content for a truncated oversized paste (#20)', async () => {
    givenApi({
      fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
      fetchProviders: PROVIDER_CATALOGUE,
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await openCreateForm(result);
    const blob = `sk-${'x'.repeat(9000)}`;
    clipboardMock.getStringAsync.mockImplementation(async () => blob);
    await fireEvent.changeText(result.getByTestId('byok-secret'), blob);
    // Let the async paste confirmation land, then discard the form: the
    // clear must recognize the full clipboard blob (field holds only its
    // 8192-char prefix) and blank it.
    await act(async () => {
      await Promise.resolve();
    });
    clipboardMock.setStringAsync.mockClear();
    await fireEvent.press(result.getByLabelText('Cancel'));
    await waitFor(() => expect(result.getByText('Discard changes')).toBeTruthy());
    await fireEvent.press(result.getByText('Discard changes'));
    await waitFor(() => expect(result.queryByTestId('byok-secret')).toBeNull());
    expect(clipboardMock.setStringAsync).toHaveBeenCalledWith('');
  });

  it('mounts provider rows with the static chevron, not a font-loaded glyph (#22)', async () => {
    givenApi({
      fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
      fetchProviders: PROVIDER_CATALOGUE,
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await fireEvent.press(result.getByText('Add a credential'));
    await waitFor(() => expect(result.getByText('Choose a provider')).toBeTruthy());
    // The static chevron's stroke path is in the mounted tree (a SymbolView
    // font-load glyph would render no such path).
    let chevrons = 0;
    walk(result.root, (node) => {
      if (node.props?.d === 'M9 4.5L16.5 12L9 19.5') chevrons += 1;
    });
    expect(chevrons).toBeGreaterThan(0);
  });

  it('keeps provider selection correct after a search narrows the slice (#6)', async () => {
    givenApi({
      fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
      fetchProviders: PROVIDER_CATALOGUE,
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await fireEvent.press(result.getByText('Add a credential'));
    await waitFor(() => expect(result.getByText('Choose a provider')).toBeTruthy());
    await fireEvent.changeText(result.getByLabelText('Search providers'), 'anth');
    await waitFor(() => expect(result.queryByText('OpenAI')).toBeNull());
    await fireEvent.press(result.getByText('Anthropic'));
    await waitFor(() => expect(result.getByTestId('byok-secret')).toBeTruthy());
  });

  it('gates pull-to-refresh inside the server Retry-After wait (#13)', async () => {
    givenApi({ fetchByokCredentials: { data: [OPENAI, ANTHROPIC], totalCount: 2 } });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('CI runner')).toBeTruthy());
    givenApiFailure(
      'fetchByokCredentials',
      new ApiError({ kind: 'rate_limited', message: 'Slow down.', retryAfterMs: 60_000 })
    );
    await act(async () => {
      refreshControlOf(result)?.props.onRefresh?.();
    });
    await waitFor(() => expect(refreshControlOf(result)?.props.refreshing).toBe(false));
    // While the wait runs the retry's name spells it ("…try again in …")
    // and it is disabled — the `disabledUntil` wiring on the notice.
    await waitFor(() => expect(result.getByLabelText(/Retry credentials/)).toBeTruthy());
    expect(result.getByLabelText(/Retry credentials/).props.accessibilityState).toMatchObject({
      disabled: true,
    });
    (mockedOpenrouter.fetchByokCredentials as jest.Mock).mockClear();
    await act(async () => {
      refreshControlOf(result)?.props.onRefresh?.();
    });
    // The second pull is refused in-handler: no fresh 429 is earned.
    expect(mockedOpenrouter.fetchByokCredentials).not.toHaveBeenCalled();
  });
});

describe('gauntlet round 9 web pins (fix-0)', () => {
  const originalOS = Platform.OS;
  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
  });

  it('puts tabIndex -1 on the screen-title focus host (#15)', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    givenApi({ fetchByokCredentials: { data: [OPENAI], totalCount: 1 } });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    let found = false;
    walk(result.root, (node) => {
      if (node.props?.tabIndex === -1 && node.props?.accessibilityRole === 'header') {
        found = true;
      }
    });
    expect(found).toBe(true);
  });

  it('discloses the web sessionStorage hash in the secret hint (#21)', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    givenApi({
      fetchByokCredentials: { data: [OPENAI], totalCount: 1 },
      fetchProviders: PROVIDER_CATALOGUE,
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    await openCreateForm(result);
    expect(
      result.getByText(/one-way SHA-256 hash of the pasted key in sessionStorage/, {
        includeHiddenElements: true,
      })
    ).toBeTruthy();
  });

  it('spreads aria-expanded on the allowed-models expander (#19)', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    givenApi({
      fetchByokCredentials: {
        data: [{ ...RESTRICTED, allowed_models: ['m/one', 'm/two', 'm/three', 'm/four'] }],
        totalCount: 1,
      },
    });
    const result = await renderScreen(<ByokScreen />);
    await waitFor(() => expect(result.getByText('Work laptop')).toBeTruthy());
    const ariaExpanded = (node: { props: Record<string, unknown> }): unknown => {
      type Fiber = {
        type?: unknown;
        memoizedProps?: Record<string, unknown>;
        return?: Fiber | null;
      };
      let fiber = (node as unknown as { unstable_fiber?: Fiber }).unstable_fiber;
      while (fiber) {
        if (
          typeof fiber.type === 'function' &&
          (fiber.type as { name?: string }).name === 'Pressable' &&
          fiber.memoizedProps != null &&
          'aria-expanded' in fiber.memoizedProps
        ) {
          return fiber.memoizedProps['aria-expanded'];
        }
        fiber = fiber.return ?? undefined;
      }
      return undefined;
    };
    const expander = result.getByLabelText('Show all 4 allowed models');
    expect(ariaExpanded(expander)).toBe(false);
    await fireEvent.press(expander);
    await waitFor(() =>
      expect(ariaExpanded(result.getByLabelText('Show fewer allowed models'))).toBe(true)
    );
  });
});
