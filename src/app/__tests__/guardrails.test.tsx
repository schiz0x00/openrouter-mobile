/**
 * Guardrails — the policy editor, counts and assignments.
 *
 * The contracts defended here, all of them ways this screen used to
 * contradict itself or the account:
 *
 *   - **Counts come from one bulk read, detail only on expand.** Collapsed
 *     cards must fire zero per-guardrail assignment (and roster) requests;
 *     the subject count is known only once the bulk read has answered both
 *     sides, and the section chip shows the server total, not the page
 *     length.
 *   - **ZDR is written per provider, changed fields only.** The deprecated
 *     master `enforce_zdr` is never sent — it would overwrite every
 *     per-provider field the request did not name — and unchanged
 *     per-provider fields are omitted, so saving a name fix cannot rewrite
 *     the account's zero-data-retention settings.
 *   - **`include_byok_in_budgets` is sent only when touched**, preserving
 *     the null (unset) reading instead of writing the toggle's default.
 *   - **The create sheet resets on every open**, and closing a dirty editor
 *     asks before discarding.
 *   - **Unassign asks first**, naming the subject; the assignment picker
 *     closes and clears only on success, with its error rendered inside.
 */

import { onlineManager } from '@tanstack/react-query';
import { act, fireEvent, userEvent } from '@testing-library/react-native';
import { AccessibilityInfo, BackHandler, Platform } from 'react-native';
import React from 'react';

import { Stack } from 'expo-router';

import GuardrailsScreen from '../guardrails';
import { ApiError } from '../../lib/api/errors';
import { useCredentialStore } from '../../state/credential';
import {
  givenApi,
  givenApiFailure,
  findHeading,
  harnessQueryClients,
  mockedOpenrouter,
  renderScreen,
  resetApi,
  routerMock,
  waitFor,
} from '../../testing/screen';

const GUARDRAIL = {
  id: 'g1',
  name: 'Production',
  description: 'Live traffic',
  include_byok_in_budgets: true,
  enforce_zdr_openai: true,
  enforce_zdr_anthropic: false,
  created_at: '2026-01-02T00:00:00.000Z',
};

const ZDR_FIELDS = [
  'enforce_zdr',
  'enforce_zdr_openai',
  'enforce_zdr_anthropic',
  'enforce_zdr_google',
  'enforce_zdr_xai',
  'enforce_zdr_other',
] as const;

/** Opens the editor for the one guardrail on the screen. */
async function openEditor() {
  const result = await renderScreen(<GuardrailsScreen />);
  // A generous timeout: this screen fans out to several queries before the
  // first card renders, and react-query resolves them in separate ticks.
  await waitFor(() => result.getByText('Production'), { timeout: 5_000 });
  await fireEvent.press(result.getByText('Edit'));
  await waitFor(() => expect(result.getByLabelText('Guardrail name')).toBeTruthy(), {
    timeout: 5_000,
  });
  return result;
}

/** Renders the screen and expands the one card on it. */
async function showAssignments() {
  const result = await renderScreen(<GuardrailsScreen />);
  await waitFor(() => result.getByText('Production'), { timeout: 5_000 });
  await fireEvent.press(result.getByText('Show details'));
  return result;
}

function harnessClient() {
  const client = harnessQueryClients[harnessQueryClients.length - 1];
  if (!client) throw new Error('no harness query client mounted');
  return client;
}

/**
 * Backdates a cache entry's clock past every 5-minute stale window.
 * `setQueryData` cannot do this (it stamps `dataUpdatedAt` with now), so
 * the refresh tests drive the query's own `setState` — the only way to
 * make `secondaryStale` in production's pull-to-refresh read an old
 * entry. Throws when the entry is absent, so a wrong key fails loudly
 * instead of failing open into the masked assertion this exists to fix.
 */
function backdateQueryClock(queryKey: readonly (string | number)[], ageMs = 10 * 60_000) {
  const query = harnessClient().getQueryCache().find({ queryKey, exact: true });
  if (!query) throw new Error(`no cache entry to backdate for ${queryKey.join('/')}`);
  query.setState({ dataUpdatedAt: Date.now() - ageMs });
  return query;
}

/** Pull-to-refresh, settled: resolves only once the refresh spinner drops. */
async function pullToRefresh(result: Awaited<ReturnType<typeof renderScreen>>) {
  const control = () =>
    (
      result.getByTestId('guardrails-list').props as {
        refreshControl?: { props: { onRefresh?: () => void; refreshing?: boolean } };
      }
    ).refreshControl;
  await act(async () => {
    control()?.props.onRefresh?.();
  });
  await waitFor(() => expect(control()?.props.refreshing).toBe(false));
  return control;
}

/**
 * The body of the most recent `PATCH /guardrails/{id}`.
 *
 * `updateGuardrail(id, input)` is the endpoint function, so the mock records
 * `(id, body)` — the write body is argument 1, not a nested `input` field.
 */
function lastPatchBody(): Record<string, unknown> {
  const calls = (mockedOpenrouter.updateGuardrail as jest.Mock).mock.calls;
  const last = calls[calls.length - 1];
  return (last?.[1] ?? {}) as Record<string, unknown>;
}

/** Indexing that fails loudly instead of pressing `undefined`. */
function nth<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (!item) throw new Error(`no element at index ${index}`);
  return item;
}

beforeEach(() => {
  resetApi();
  givenApi({
    fetchGuardrails: { data: [GUARDRAIL], totalCount: 1 },
    fetchAllGuardrailKeyAssignments: { data: [], totalCount: 0 },
    fetchAllGuardrailMemberAssignments: { data: [], totalCount: 0 },
    fetchAllKeyAssignments: { data: [], totalCount: 0 },
    fetchAllMemberAssignments: { data: [], totalCount: 0 },
    fetchApiKeys: [],
    fetchOrganizationMembers: [],
    fetchWorkspaces: [],
  });
  // The real route echoes the patched record; the harness default (null)
  // would patch a null row into the cached list. Merge defined body fields
  // over the fixture, exactly as a PATCH response would read.
  (mockedOpenrouter.updateGuardrail as jest.Mock).mockImplementation(
    async (id: string, body: Record<string, unknown>) => {
      const record: Record<string, unknown> = { ...GUARDRAIL, id };
      for (const [key, value] of Object.entries(body ?? {})) {
        if (value !== undefined) record[key] = value;
      }
      return record;
    }
  );
});

describe('bulk assignment counts', () => {
  it('fires zero assignment-detail or roster requests while collapsed, bulk once', async () => {
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => result.getByText('Production'), { timeout: 5_000 });
    // Wait until the bulk count has actually landed on the card, so "not
    // called yet" cannot pass by racing an early render.
    await waitFor(() => expect(result.getByLabelText(/no assignments/)).toBeTruthy());

    // No per-guardrail detail (the old 2N storm) and no rosters: the picker
    // data is only needed once a card expands. Production detail reads go
    // through the `fetchAll*` walkers, so both surfaces are pinned silent
    // here — a hook regressed to single-page reads must fail this too.
    expect(mockedOpenrouter.fetchAllGuardrailKeyAssignments).not.toHaveBeenCalled();
    expect(mockedOpenrouter.fetchAllGuardrailMemberAssignments).not.toHaveBeenCalled();
    expect(mockedOpenrouter.fetchGuardrailKeyAssignments).not.toHaveBeenCalled();
    expect(mockedOpenrouter.fetchGuardrailMemberAssignments).not.toHaveBeenCalled();
    expect(mockedOpenrouter.fetchApiKeys).not.toHaveBeenCalled();
    expect(mockedOpenrouter.fetchOrganizationMembers).not.toHaveBeenCalled();
    // The bulk reads happen exactly once for the whole screen.
    expect(mockedOpenrouter.fetchAllKeyAssignments).toHaveBeenCalledTimes(1);
    expect(mockedOpenrouter.fetchAllMemberAssignments).toHaveBeenCalledTimes(1);
  });

  it('states no subject count until both bulk sides have answered', async () => {
    const deferred: { resolve?: (value: unknown) => void } = {};
    (mockedOpenrouter.fetchAllMemberAssignments as jest.Mock).mockImplementation(
      () =>
        new Promise((resolve) => {
          deferred.resolve = resolve;
        })
    );

    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => result.getByText('Production'), { timeout: 5_000 });

    // The keys side has answered; the members side has not. A half-read sum
    // (keys + 0) would understate who this policy governs, so the card says
    // the assignments are unknown rather than stating a number.
    await waitFor(() => expect(result.getByLabelText(/assignments unknown/)).toBeTruthy());

    deferred.resolve?.({
      data: [
        {
          id: 'a1',
          guardrail_id: 'g1',
          user_id: 'user_2abc',
          organization_id: 'org_1',
          assigned_by: null,
          created_at: null,
        },
      ],
      totalCount: 1,
    });

    await waitFor(() => expect(result.getByLabelText(/1 member/)).toBeTruthy());
  });

  it('shows the server total in the section chip, with a shortfall note', async () => {
    // Stubbed at the production surface — `useGuardrailAssignments` reads
    // `fetchAllGuardrailKeyAssignments`, whose walked result is exactly
    // `{data, totalCount}`. This payload models mid-walk drift reaching
    // the UI: the walk collected one row while the server total it
    //reports stands at 3 (rows removed/added between pages), so the chip
    // must trust the server total and the note must admit the shortfall
    // instead of claiming "1 assigned". The walk's own paging/drift
    // handling is pinned in `openrouterPaging.test.ts`; stubbing the
    // single-page fetcher here (the old shape) never entered production
    // code at all and passed only through the harness's delegation mock.
    givenApi({
      fetchAllGuardrailKeyAssignments: {
        data: [
          {
            id: 'a1',
            guardrail_id: 'g1',
            key_hash: 'k1',
            key_name: 'Alpha',
            key_label: null,
            assigned_by: null,
            created_at: null,
          },
        ],
        totalCount: 3,
      },
    });

    const result = await showAssignments();

    await waitFor(() => expect(result.getByText('3 assigned')).toBeTruthy());
    expect(result.queryByText('1 assigned')).toBeNull();
    expect(result.getByText(/Showing 1 of 3 assigned/)).toBeTruthy();
    // The detail came through the production `fetchAll*` walk, never the
    // single-page fetcher — the regression this suite exists to catch.
    expect(
      (mockedOpenrouter.fetchAllGuardrailKeyAssignments as jest.Mock).mock.calls.map(
        (call: unknown[]) => call[0]
      )
    ).toEqual(['g1']);
    expect(mockedOpenrouter.fetchGuardrailKeyAssignments).not.toHaveBeenCalled();
  });
});

describe('reading the ZDR setting', () => {
  it('seeds each toggle from its own per-provider flag', async () => {
    // OpenAI is on, Anthropic is explicitly off, the rest are unset. A
    // master-seeded form could not represent this at all.
    const result = await openEditor();
    expect(result.getByTestId('zdr-openai').props.accessibilityState).toMatchObject({
      checked: true,
    });
    expect(result.getByTestId('zdr-anthropic').props.accessibilityState).toMatchObject({
      checked: false,
    });
    expect(result.getByTestId('zdr-google').props.accessibilityState).toMatchObject({
      checked: false,
    });
    // The section is labelled by what it can actually promise.
    expect(result.getByText('ZDR where supported')).toBeTruthy();
    // Each switch announces what it controls, not just the provider name —
    // the shared heading above is not part of a switch stop's announcement.
    expect(result.getByTestId('zdr-openai').props.accessibilityLabel).toBe(
      'Zero data retention for OpenAI where supported'
    );
    expect(result.getByTestId('zdr-other').props.accessibilityLabel).toBe(
      'Zero data retention for Other providers where supported'
    );
  });

  it('shows every provider on when all five flags are enforced', async () => {
    givenApi({
      fetchGuardrails: {
        data: [
          {
            ...GUARDRAIL,
            enforce_zdr_openai: true,
            enforce_zdr_anthropic: true,
            enforce_zdr_google: true,
            enforce_zdr_xai: true,
            enforce_zdr_other: true,
          },
        ],
        totalCount: 1,
      },
    });
    const result = await openEditor();
    for (const testID of ['zdr-openai', 'zdr-anthropic', 'zdr-google', 'zdr-xai', 'zdr-other']) {
      expect(result.getByTestId(testID).props.accessibilityState).toMatchObject({
        checked: true,
      });
    }
  });
});

describe('saving a guardrail', () => {
  it('sends no ZDR field at all when no provider toggle was touched', async () => {
    // Sending any of them unconditionally would overwrite the account's
    // per-provider settings just to fix a name.
    const result = await openEditor();
    const name = result.getByLabelText('Guardrail name');
    await userEvent.clear(name);
    await userEvent.type(name, 'Live traffic');
    await fireEvent.press(result.getByText('Save changes'));

    await waitFor(() => expect(mockedOpenrouter.updateGuardrail).toHaveBeenCalled());
    const body = lastPatchBody();
    for (const field of ZDR_FIELDS) expect(body).not.toHaveProperty(field);
  });

  it('sends only the changed per-provider field when one toggle moves', async () => {
    const result = await openEditor();
    await fireEvent.press(result.getByTestId('zdr-openai'));
    await fireEvent.press(result.getByText('Save changes'));

    await waitFor(() => expect(mockedOpenrouter.updateGuardrail).toHaveBeenCalled());
    const body = lastPatchBody();
    expect(body).toMatchObject({ enforce_zdr_openai: false });
    // Never the master alongside a per-provider field, and never the
    // providers the user did not touch.
    expect(body).not.toHaveProperty('enforce_zdr');
    expect(body).not.toHaveProperty('enforce_zdr_anthropic');
    expect(body).not.toHaveProperty('enforce_zdr_google');
    expect(body).not.toHaveProperty('enforce_zdr_xai');
    expect(body).not.toHaveProperty('enforce_zdr_other');
  });

  it('sends only that field when a provider is turned on', async () => {
    const result = await openEditor();
    await fireEvent.press(result.getByTestId('zdr-anthropic'));
    await fireEvent.press(result.getByText('Save changes'));

    await waitFor(() => expect(mockedOpenrouter.updateGuardrail).toHaveBeenCalled());
    const body = lastPatchBody();
    expect(body).toMatchObject({ enforce_zdr_anthropic: true });
    expect(body).not.toHaveProperty('enforce_zdr');
    expect(body).not.toHaveProperty('enforce_zdr_openai');
  });

  it('"set all providers" submits the changed fields, never the master', async () => {
    const result = await openEditor();
    await fireEvent.press(result.getByText('Set all providers'));
    await fireEvent.press(result.getByText('Save changes'));

    await waitFor(() => expect(mockedOpenrouter.updateGuardrail).toHaveBeenCalled());
    const body = lastPatchBody();
    expect(body).not.toHaveProperty('enforce_zdr');
    // OpenAI was already on, so it is unchanged and omitted; the other four
    // flip on and travel as their own fields.
    expect(body).not.toHaveProperty('enforce_zdr_openai');
    expect(body).toMatchObject({
      enforce_zdr_anthropic: true,
      enforce_zdr_google: true,
      enforce_zdr_xai: true,
      enforce_zdr_other: true,
    });
  });

  it('omits include_byok_in_budgets until its toggle is touched', async () => {
    const result = await openEditor();
    await fireEvent.press(result.getByText('Save changes'));

    await waitFor(() => expect(mockedOpenrouter.updateGuardrail).toHaveBeenCalled());
    // Untouched preserves the server's value — including a null (unset)
    // reading, which a boolean toggle must never silently overwrite.
    expect(lastPatchBody()).not.toHaveProperty('include_byok_in_budgets');
  });

  it('sends include_byok_in_budgets once its toggle moves', async () => {
    const result = await openEditor();
    await fireEvent.press(result.getByTestId('include-byok-in-budgets'));
    await fireEvent.press(result.getByText('Save changes'));

    await waitFor(() => expect(mockedOpenrouter.updateGuardrail).toHaveBeenCalled());
    // Seeded true (the fixture counts BYOK spend), so one tap sends false.
    expect(lastPatchBody()).toMatchObject({ include_byok_in_budgets: false });
  });
});

describe('an empty data-region list', () => {
  it('is omitted when untouched, preserving the server null', async () => {
    // The fixture carries no `allowed_data_regions` (null = unset/default).
    // An untouched save must not rewrite it — the field is sent only when the
    // selection actually changed from its seed.
    const result = await openEditor();
    await fireEvent.press(result.getByText('Save changes'));
    await waitFor(() => expect(mockedOpenrouter.updateGuardrail).toHaveBeenCalled());
    expect(lastPatchBody()).not.toHaveProperty('allowed_data_regions');
  });

  it('sends the regions picked on the chips', async () => {
    const result = await openEditor();
    await fireEvent.press(result.getByText('US'));
    await fireEvent.press(result.getByText('Save changes'));
    await waitFor(() => expect(mockedOpenrouter.updateGuardrail).toHaveBeenCalled());
    expect(lastPatchBody()).toMatchObject({ allowed_data_regions: ['us'] });
  });

  it('preserves a [] lockdown on an unrelated rename, and says so', async () => {
    // `allowed_data_regions: []` created on the web permits nothing. The
    // editor used to collapse it into null ("default applies") and PATCH null
    // on any save, silently lifting the lockdown.
    givenApi({
      fetchGuardrails: { data: [{ ...GUARDRAIL, allowed_data_regions: [] }], totalCount: 1 },
    });
    const result = await openEditor();
    expect(result.getByText(/No region permitted — nothing is permitted/)).toBeTruthy();
    expect(result.queryByText(/OpenRouter’s default applies/)).toBeNull();

    const name = result.getByLabelText('Guardrail name');
    await userEvent.clear(name);
    await userEvent.type(name, 'Renamed lockdown');
    await fireEvent.press(result.getByText('Save changes'));
    await waitFor(() => expect(mockedOpenrouter.updateGuardrail).toHaveBeenCalled());
    expect(lastPatchBody()).not.toHaveProperty('allowed_data_regions');
  });

  it('keeps the lockdown after net-zero toggling on a [] seed', async () => {
    givenApi({
      fetchGuardrails: { data: [{ ...GUARDRAIL, allowed_data_regions: [] }], totalCount: 1 },
    });
    const result = await openEditor();
    await fireEvent.press(result.getByText('US'));
    await fireEvent.press(result.getByText('US'));
    await fireEvent.press(result.getByText('Save changes'));
    await waitFor(() => expect(mockedOpenrouter.updateGuardrail).toHaveBeenCalled());
    // Fail-closed: toggling on and back off is no change, so [] is preserved
    // by omission rather than converted to the permissive null.
    expect(lastPatchBody()).not.toHaveProperty('allowed_data_regions');
  });

  it('sends null only on an explicit clear of a non-empty selection', async () => {
    givenApi({
      fetchGuardrails: {
        data: [{ ...GUARDRAIL, allowed_data_regions: ['us'] }],
        totalCount: 1,
      },
    });
    const result = await openEditor();
    await fireEvent.press(result.getByText('US'));
    // An explicit clear is a deliberate return to the default, and says so.
    expect(result.getByText(/No region selected — OpenRouter’s default applies/)).toBeTruthy();
    await fireEvent.press(result.getByText('Save changes'));
    await waitFor(() => expect(mockedOpenrouter.updateGuardrail).toHaveBeenCalled());
    expect(lastPatchBody()).toMatchObject({ allowed_data_regions: null });
  });

  it('announces chip and cap-mode selection to assistive technology', async () => {
    givenApi({
      fetchGuardrails: {
        data: [{ ...GUARDRAIL, allowed_data_regions: ['us'] }],
        totalCount: 1,
      },
    });
    const result = await openEditor();
    expect(result.getByLabelText('Data region US').props.accessibilityState).toMatchObject({
      selected: true,
    });
    expect(result.getByLabelText('Data region Europe').props.accessibilityState).toMatchObject({
      selected: false,
    });
    // The fixture is uncapped, so "No limit" is the selected cap mode.
    expect(result.getByLabelText('No limit').props.accessibilityState).toMatchObject({
      selected: true,
    });
    expect(result.getByLabelText('Cap it').props.accessibilityState).toMatchObject({
      selected: false,
    });
  });
});

describe('an unknown future reset cadence', () => {
  const YEARLY = { ...GUARDRAIL, limit_usd: 100, reset_interval: 'yearly' };

  it('shows the cadence verbatim, read-only, and omits the cap pair on save', async () => {
    givenApi({ fetchGuardrails: { data: [YEARLY], totalCount: 1 } });
    const result = await openEditor();
    expect(result.getByText(/Reset period: yearly/)).toBeTruthy();
    expect(result.getByText(/cannot be changed here/)).toBeTruthy();
    expect(
      (result.getByLabelText('Cap amount (USD)').props as { editable?: boolean }).editable
    ).toBe(false);

    // An unrelated rename must not rewrite the unknown cadence to lifetime.
    const name = result.getByLabelText('Guardrail name');
    await userEvent.clear(name);
    await userEvent.type(name, 'Still yearly');
    await fireEvent.press(result.getByText('Save changes'));
    await waitFor(() => expect(mockedOpenrouter.updateGuardrail).toHaveBeenCalled());
    const body = lastPatchBody();
    expect(body).not.toHaveProperty('limit_usd');
    expect(body).not.toHaveProperty('reset_interval');
  });

  it('sends the null pair only on a deliberate switch to No limit', async () => {
    givenApi({ fetchGuardrails: { data: [YEARLY], totalCount: 1 } });
    const result = await openEditor();
    await fireEvent.press(result.getByText('No limit'));
    await fireEvent.press(result.getByText('Save changes'));
    await waitFor(() => expect(mockedOpenrouter.updateGuardrail).toHaveBeenCalled());
    expect(lastPatchBody()).toMatchObject({ limit_usd: null, reset_interval: null });
  });
});

describe('editor fields', () => {
  it('labels the description field for assistive technology', async () => {
    const result = await openEditor();
    expect(result.getByLabelText('Guardrail description')).toBeTruthy();
  });

  it('shows web-managed fields read-only, with the web-editor notice', async () => {
    const result = await openEditor();
    expect(result.getByText(/Allowed models/)).toBeTruthy();
    expect(result.getByText('Managed on the web')).toBeTruthy();
    // No action inside the notice: the old 'Open key settings' button
    // routed to the Keys page, which does not edit these lists (#6).
    expect(result.queryByText('Open key settings')).toBeNull();
  });

  it('does not show the name error on a fresh create sheet until touched', async () => {
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => result.getByText('Production'), { timeout: 5_000 });
    await fireEvent.press(nth(result.getAllByText('Create guardrail'), 0));
    const name = await waitFor(() => result.getByLabelText('Guardrail name'), {
      timeout: 5_000,
    });
    expect(
      result.queryByText('A guardrail needs a name.', { includeHiddenElements: true })
    ).toBeNull();

    await userEvent.type(name, 'x');
    await userEvent.clear(name);
    // Field errors are accessibility-hidden copies natively (the input's
    // hint carries the same words), so queries opt into hidden elements.
    await waitFor(() =>
      expect(
        result.getByText('A guardrail needs a name.', { includeHiddenElements: true })
      ).toBeTruthy()
    );
  });
});

describe('a half-read assignment list', () => {
  it('marks the gap instead of claiming the guardrail governs nothing', async () => {
    // §6.9's partial row: render what loaded, mark the gap inline. The key
    // assignments read fails while the members read and the policy itself
    // load, and the failure used to be indistinguishable from a policy with no
    // subjects: `assigned` falls back to `[]`, so the section announced
    // "Nothing assigned. This guardrail is not restricting anything." about a
    // list it had never read. That is the opposite of the truth, on the one
    // screen where an unenforced policy is the dangerous answer.
    givenApiFailure('fetchAllGuardrailKeyAssignments', new Error('offline'));
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => result.getByText('Production'), { timeout: 5_000 });

    await fireEvent.press(result.getByText('Show details'));

    await waitFor(() => expect(result.getByText(/key list failed to load/i)).toBeTruthy(), {
      timeout: 5_000,
    });
    // Exactly one: the members half really is empty, and says so — scoped to
    // its own section, since the keys side above may still govern (#5).
    expect(result.getAllByText('Nothing assigned here.')).toHaveLength(1);
    // The failed side's chip claims no count; the bulk-backed card summary
    // (both bulk sides answered) still states its server count.
    expect(result.getByText('Not read')).toBeTruthy();
    expect(result.getByLabelText(/no assignments/)).toBeTruthy();
  });
});

describe('the create sheet', () => {
  it('opens blank the second time, with no stale field or error', async () => {
    // A failed first attempt leaves typed fields and an error behind. The
    // second open must start clean — the old constant-key sheet reopened
    // pre-filled with both.
    givenApiFailure('createGuardrail', new Error('create exploded'));
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => result.getByText('Production'), { timeout: 5_000 });

    await fireEvent.press(nth(result.getAllByText('Create guardrail'), 0));
    const name = await waitFor(() => result.getByLabelText('Guardrail name'), {
      timeout: 5_000,
    });
    await userEvent.type(name, 'Second policy');
    const submitButtons = result.getAllByText('Create guardrail');
    await fireEvent.press(nth(submitButtons, submitButtons.length - 1));
    await waitFor(() => expect(result.getByText('create exploded')).toBeTruthy());

    // Close without saving (dirty, so the discard confirm gates it), reopen.
    await fireEvent.press(result.getByText('Cancel'));
    await fireEvent.press(result.getByTestId('discard-changes'));

    await fireEvent.press(nth(result.getAllByText('Create guardrail'), 0));
    const reopenedName = await waitFor(() => result.getByLabelText('Guardrail name'), {
      timeout: 5_000,
    });
    expect(reopenedName.props.value).toBe('');
    expect(result.queryByText('create exploded')).toBeNull();
  });
});

describe('dirty guard', () => {
  it('asks before discarding edits, and resumes editing on request', async () => {
    const result = await openEditor();
    const name = result.getByLabelText('Guardrail name');
    await userEvent.clear(name);
    await userEvent.type(name, 'Changed mind');

    await fireEvent.press(result.getByText('Cancel'));
    await waitFor(() => expect(result.getByText('Discard changes?')).toBeTruthy());
    expect(mockedOpenrouter.updateGuardrail).not.toHaveBeenCalled();
    // The confirmation REPLACES the sheet body (#1): the form is unmounted
    // beneath it, so Save cannot submit from under the prompt.
    expect(result.queryByLabelText('Guardrail name')).toBeNull();
    expect(result.queryByText('Save changes')).toBeNull();

    // Keep editing resumes with the typed value intact.
    await fireEvent.press(result.getByTestId('keep-editing'));
    await waitFor(() => expect(result.queryByText('Discard changes?')).toBeNull());
    expect(result.getByLabelText('Guardrail name').props.value).toBe('Changed mind');

    // Discard closes; reopening the editor reseeds from the server record.
    await fireEvent.press(result.getByText('Cancel'));
    await fireEvent.press(result.getByTestId('discard-changes'));
    await fireEvent.press(result.getByText('Edit'));
    const reopened = await waitFor(() => result.getByLabelText('Guardrail name'), {
      timeout: 5_000,
    });
    expect(reopened.props.value).toBe('Production');
  });

  it('closes without asking when nothing changed', async () => {
    const result = await openEditor();
    await fireEvent.press(result.getByText('Cancel'));
    expect(result.queryByText('Discard changes?')).toBeNull();
  });
});

describe('unassigning a subject', () => {
  it('requires an inline confirm naming the subject before mutating', async () => {
    givenApi({
      fetchAllGuardrailKeyAssignments: {
        data: [
          {
            id: 'a1',
            guardrail_id: 'g1',
            key_hash: 'k1',
            key_name: 'Alpha',
            key_label: null,
            assigned_by: null,
            created_at: null,
          },
        ],
        totalCount: 1,
      },
      fetchApiKeys: [{ hash: 'k1', name: 'Alpha', label: null }],
    });

    const result = await showAssignments();
    await waitFor(() => result.getByText('Alpha'), { timeout: 5_000 });

    // First tap only arms the confirmation — removing a subject instantly
    // un-restricts it, so one mistap must not be enough.
    await fireEvent.press(result.getByTestId('unassign-k1'));
    expect(mockedOpenrouter.unassignKeysFromGuardrail).not.toHaveBeenCalled();
    expect(result.getByText(/Stop governing Alpha\?/)).toBeTruthy();
    expect(result.getByText(/no longer be restricted by Production/)).toBeTruthy();

    // Keep stands the removal down, still without mutating.
    await fireEvent.press(result.getByTestId('keep-k1'));
    await waitFor(() => expect(result.queryByText(/Stop governing Alpha\?/)).toBeNull());
    expect(mockedOpenrouter.unassignKeysFromGuardrail).not.toHaveBeenCalled();

    // Re-arm and confirm: now the mutation fires for exactly that subject.
    await fireEvent.press(result.getByTestId('unassign-k1'));
    await fireEvent.press(result.getByTestId('confirm-unassign-k1'));
    await waitFor(() =>
      expect(mockedOpenrouter.unassignKeysFromGuardrail).toHaveBeenCalledWith(
        'g1',
        ['k1'],
        expect.anything()
      )
    );
  });
});

describe('the assignment picker', () => {
  const TWO_KEYS = [
    { hash: 'k1', name: 'Alpha', label: null },
    { hash: 'k2', name: 'Beta', label: null },
  ];

  it('keeps the picker and the selection when the assign fails', async () => {
    givenApi({ fetchApiKeys: TWO_KEYS });
    givenApiFailure('assignKeysToGuardrail', new Error('assign exploded'));

    const result = await showAssignments();
    await waitFor(() => result.getByText('Assign keys'), { timeout: 5_000 });
    await fireEvent.press(result.getByText('Assign keys'));
    await waitFor(() => expect(result.getByText('Alpha')).toBeTruthy(), { timeout: 5_000 });
    await fireEvent.press(result.getByText('Alpha'));
    await fireEvent.press(result.getByText('Assign 1 key'));

    // The error renders inside the still-open picker, picks intact — not
    // discarded-and-closed with the failure buried at the section's foot.
    await waitFor(() => expect(result.getByText('assign exploded')).toBeTruthy());
    expect(result.getByText('Assign 1 key')).toBeTruthy();
    expect(result.getByText('Alpha')).toBeTruthy();
  });

  it('retains an assign outcome when the card collapses mid-flight (#12)', async () => {
    givenApi({ fetchApiKeys: TWO_KEYS });
    let rejectAssign: (error: Error) => void = () => {};
    (mockedOpenrouter.assignKeysToGuardrail as jest.Mock).mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectAssign = reject as (error: Error) => void;
        })
    );

    const result = await showAssignments();
    await waitFor(() => result.getByText('Assign keys'), { timeout: 5_000 });
    await fireEvent.press(result.getByText('Assign keys'));
    await waitFor(() => expect(result.getByText('Alpha')).toBeTruthy(), { timeout: 5_000 });
    await fireEvent.press(result.getByText('Alpha'));
    await fireEvent.press(result.getByText('Assign 1 key'));
    await waitFor(() =>
      expect(mockedOpenrouter.assignKeysToGuardrail).toHaveBeenCalledWith(
        'g1',
        ['k1'],
        expect.anything()
      )
    );

    // Collapse while the mutation is in flight: the section unmounts, but
    // the screen-level mutation must still land its outcome.
    await fireEvent.press(result.getByText('Hide details'));
    await act(async () => {
      rejectAssign(new Error('assign exploded'));
    });

    await fireEvent.press(result.getByText('Show details'));
    // The retained error renders on remount, and the half-made pick is
    // still there — no blind duplicate Assign invited by a silent loss.
    await waitFor(() => expect(result.getByText('assign exploded')).toBeTruthy(), {
      timeout: 5_000,
    });
    expect(result.getByText('Assign 1 key')).toBeTruthy();
  });

  it('closes on success and shows the subject by name, not hash', async () => {
    givenApi({ fetchApiKeys: TWO_KEYS });
    // First detail read: nothing assigned. The post-assign refetch echoes
    // the server row, with its name — as it would against the real API.
    (mockedOpenrouter.fetchAllGuardrailKeyAssignments as jest.Mock)
      .mockResolvedValueOnce({ data: [], totalCount: 0 })
      .mockResolvedValue({
        data: [
          {
            id: 'a1',
            guardrail_id: 'g1',
            key_hash: 'k1',
            key_name: 'Alpha',
            key_label: null,
            assigned_by: null,
            created_at: null,
          },
        ],
        totalCount: 1,
      });

    const result = await showAssignments();
    await waitFor(() => result.getByText('Assign keys'), { timeout: 5_000 });
    await fireEvent.press(result.getByText('Assign keys'));
    await waitFor(() => expect(result.getByText('Alpha')).toBeTruthy(), { timeout: 5_000 });
    await fireEvent.press(result.getByText('Alpha'));
    await fireEvent.press(result.getByText('Assign 1 key'));

    await waitFor(() =>
      expect(mockedOpenrouter.assignKeysToGuardrail).toHaveBeenCalledWith(
        'g1',
        ['k1'],
        expect.anything()
      )
    );
    // Picker closed (its Assign action is gone, the opener is back) and the
    // optimistic row reads "Alpha" — never the raw hash it was picked by.
    await waitFor(() => expect(result.queryByText(/Assign 1 key/)).toBeNull());
    expect(result.getByText('Assign keys')).toBeTruthy();
    expect(result.getByText('Alpha')).toBeTruthy();
    expect(result.queryByText('k1')).toBeNull();
  });

  it('caps the initial render, reveals more on request, and searches by label', async () => {
    const manyKeys = Array.from({ length: 25 }, (_, i) => ({
      hash: `k${i}`,
      name: `Key ${i}`,
      label: null,
    }));
    givenApi({ fetchApiKeys: manyKeys });

    const result = await showAssignments();
    await waitFor(() => result.getByText('Assign keys'), { timeout: 5_000 });
    await fireEvent.press(result.getByText('Assign keys'));

    // First page only: the 21st candidate is not mounted until asked for.
    await waitFor(() => expect(result.getByText('Key 0')).toBeTruthy());
    expect(result.queryByText('Key 20')).toBeNull();
    await fireEvent.press(result.getByText(/Show more keys \(5 more\)/));
    await waitFor(() => expect(result.getByText('Key 24')).toBeTruthy());

    // Search narrows by label immediately.
    const search = result.getByLabelText('Search keys');
    await userEvent.type(search, 'Key 24');
    // The clear control names its own search field, not a generic "Clear
    // text" shared with the members picker.
    expect(result.getByLabelText('Clear keys search')).toBeTruthy();
    await waitFor(() => expect(result.queryByText('Key 0')).toBeNull());
    expect(result.getByText('Key 24')).toBeTruthy();
  });
});

describe('a regular key', () => {
  it('sees the gate and never reads the policy surface', async () => {
    const result = await renderScreen(<GuardrailsScreen />, { tier: 'regular' });
    await waitFor(() => expect(result.getByText('Guardrails need a Management key')).toBeTruthy());
    expect(mockedOpenrouter.fetchGuardrails).not.toHaveBeenCalled();
  });
});

/**
 * Who and what a guardrail governs.
 *
 * The count chip is read on its own because it is the strongest claim on the
 * card: "0 assigned" says the policy is inert. The list behind it is a separate
 * request per subject type, so there is a real window — and a real failure mode
 * — in which the list is empty for a reason that is not "there is none".
 */
describe('what a guardrail governs', () => {
  it('does not call the policy empty while the assignments are still loading', async () => {
    const deferred: { resolve?: (value: unknown) => void } = {};
    const pending = () =>
      new Promise((resolve) => {
        deferred.resolve = resolve;
      });
    (mockedOpenrouter.fetchAllGuardrailKeyAssignments as jest.Mock).mockImplementation(pending);
    (mockedOpenrouter.fetchAllGuardrailMemberAssignments as jest.Mock).mockImplementation(pending);

    const result = await showAssignments();

    // Both chips say what the read is doing...
    await waitFor(() => expect(result.getAllByText('Reading…')).toHaveLength(2));
    // Each loading region names itself, so the two pulses are not identical
    // stops in heading/rotor navigation.
    expect(result.getByLabelText('Loading assigned keys')).toBeTruthy();
    expect(result.getByLabelText('Loading assigned members')).toBeTruthy();
    // ...and neither the number nor the verdict is stated about a list nobody
    // has read yet. "0 assigned. This guardrail is not restricting anything."
    // is the one sentence this screen must never say by accident.
    expect(result.queryByText('0 assigned')).toBeNull();
    expect(result.queryByText(/Nothing assigned/)).toBeNull();

    deferred.resolve?.({ data: [], totalCount: 0 });
  });

  it('names an assigned member from the roster, not by their raw id', async () => {
    // The assignment carries a `user_id` and nothing else, and the picker
    // directly below lists the same people by name. An id the reader cannot
    // match to a person makes "who does this govern?" unanswerable on the
    // screen that asks it.
    givenApi({
      fetchOrganizationMembers: [
        { id: 'user_2abc', first_name: 'Dana', last_name: 'Okafor', email: 'dana@example.com' },
      ],
      fetchAllGuardrailMemberAssignments: {
        data: [
          {
            id: 'a1',
            guardrail_id: 'g1',
            user_id: 'user_2abc',
            organization_id: 'org_1',
            assigned_by: 'user_1owner',
            created_at: '2026-01-03T00:00:00.000Z',
          },
        ],
        totalCount: 1,
      },
    });

    const result = await showAssignments();
    // No picker press here: expanding the card already enables the roster
    // read, and the assigned row names Dana from it directly. Pressing
    // "Assign members" instead raced that read — the opener renders while
    // the roster is pending, then unmounts once it lands and finds the
    // sole member already assigned, so the press target vanished under
    // load (the button's absence post-roster is the correct behaviour).
    await waitFor(() => expect(result.getByText('Dana Okafor')).toBeTruthy(), {
      timeout: 5_000,
    });
    expect(result.queryByText('user_2abc')).toBeNull();
    // `assigned_by` resolves through the roster or is dropped — never the raw id.
    expect(result.queryByText(/user_1owner/)).toBeNull();
  });

  it('says when the list is one page of the account, not the whole of it', async () => {
    // `/guardrails` is paged and this screen reads one page, so the header can
    // state a total while the body renders fewer cards. Every policy it omits
    // is still enforced.
    givenApi({ fetchGuardrails: { data: [GUARDRAIL], totalCount: 42 } });

    const result = await renderScreen(<GuardrailsScreen />);

    await waitFor(() => expect(result.getByText('Showing 1 of 42 guardrails')).toBeTruthy());
    // The section heading must not contradict the notice directly above it.
    expect(result.getByText('Guardrails shown')).toBeTruthy();
    expect(result.queryByText('All guardrails')).toBeNull();
    expect(result.getByText(/are enforced exactly as the ones shown/)).toBeTruthy();
    // The header mixes the server total with page-only ZDR/capped counts, so
    // those segments must carry the same "of those shown" qualifier the
    // notice states — otherwise they read as account-wide.
    expect(result.getByText(/with ZDR on for at least one provider of those shown/)).toBeTruthy();
    expect(result.getByText(/The counts above are of those shown/)).toBeTruthy();
  });
});

describe('deleting a guardrail', () => {
  it('renders no phantom delete error for a __proto__ guardrail id (#13)', async () => {
    givenApi({ fetchGuardrails: { data: [{ ...GUARDRAIL, id: '__proto__' }], totalCount: 1 } });
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByText('Production')).toBeTruthy(), { timeout: 5_000 });
    await fireEvent.press(result.getByLabelText('Delete Production'));
    await waitFor(() => expect(result.getByText('Delete permanently')).toBeTruthy());
    // No error has been attempted, so no ErrorState may render inside the
    // confirmation — on a plain-object map the inherited Object.prototype
    // read as this card's deleteError before any attempt.
    expect(result.queryByText(/Object/)).toBeNull();
  });

  it('keeps Keep it disabled while the delete is in flight, so a failure stays visible', async () => {
    let resolveDelete: (value: unknown) => void = () => {};
    (mockedOpenrouter.deleteGuardrail as jest.Mock).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveDelete = resolve as (value: unknown) => void;
        })
    );
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => result.getByText('Production'), { timeout: 5_000 });

    await fireEvent.press(result.getByText('Delete guardrail'));
    await waitFor(() => expect(result.getByText(/Delete Production\?/)).toBeTruthy());
    await fireEvent.press(result.getByText('Delete permanently'));

    await waitFor(() =>
      expect(result.getByLabelText('Keep it').props.accessibilityState).toMatchObject({
        disabled: true,
      })
    );
    // Tapping Keep mid-flight must not dismiss the surface that renders the
    // (eventual) failure.
    await fireEvent.press(result.getByLabelText('Keep it'));
    expect(result.getByText(/Delete Production\?/)).toBeTruthy();

    await act(async () => {
      resolveDelete({});
    });
  });
});

describe('guardrail card edit affordance (item 5)', () => {
  it('labels the constructive action beside Show details', async () => {
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => result.getByText('Production'), { timeout: 5_000 });
    expect(result.getByText('Edit')).toBeTruthy();
    await fireEvent.press(result.getByText('Edit'));
    await waitFor(() => expect(result.getByLabelText('Guardrail name')).toBeTruthy(), {
      timeout: 5_000,
    });
  });
});

describe('empty state carries the sole create CTA (item 3)', () => {
  it('renders exactly one Create guardrail button when empty', async () => {
    givenApi({ fetchGuardrails: { data: [], totalCount: 0 } });
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByText('No guardrails')).toBeTruthy());
    expect(result.getAllByText('Create guardrail')).toHaveLength(1);
    expect(
      result.getByText(
        /no guardrail restricts them — workspace budgets and each key's own cap can still limit spend/
      )
    ).toBeTruthy();
    expect(result.queryByText(/limited only by its own spend cap/)).toBeNull();
  });
});

describe('the member assignment picker (screen level)', () => {
  it('assigns a member through the member mutation, not the key one', async () => {
    givenApi({
      fetchAllOrganizationMembers: {
        data: [{ id: 'u1', first_name: 'Mia', last_name: 'Member', email: 'mia@example.com' }],
        totalCount: 1,
      },
      fetchAllGuardrailMemberAssignments: { data: [], totalCount: 0 },
    });
    const result = await showAssignments();
    await waitFor(() => result.getByText('Assign members'), { timeout: 5_000 });
    await fireEvent.press(result.getByText('Assign members'));
    await waitFor(() => expect(result.getByText('Mia Member')).toBeTruthy(), { timeout: 5_000 });
    await fireEvent.press(result.getByText('Mia Member'));
    await fireEvent.press(result.getByText('Assign 1 member'));
    await waitFor(() =>
      expect(mockedOpenrouter.assignMembersToGuardrail).toHaveBeenCalledWith(
        'g1',
        ['u1'],
        expect.anything()
      )
    );
    expect(mockedOpenrouter.assignKeysToGuardrail).not.toHaveBeenCalled();
  });

  it('unassigns a member only after the inline confirm naming them', async () => {
    givenApi({
      fetchAllOrganizationMembers: {
        // Bea is the second, unassigned member: with Mia as the sole roster
        // entry the "Assign members" opener unmounts as soon as the roster
        // lands (nobody left to assign), so a press raced the read and
        // intermittently found no target. Her presence keeps the opener
        // mounted post-roster, which is also the production shape this
        // flow needs — an opener that exists only while loading.
        data: [
          { id: 'u1', first_name: 'Mia', last_name: 'Member', email: 'mia@example.com' },
          { id: 'u2', first_name: 'Bea', last_name: 'Member', email: 'bea@example.com' },
        ],
        totalCount: 2,
      },
      fetchAllGuardrailMemberAssignments: {
        data: [
          {
            id: 'a1',
            guardrail_id: 'g1',
            user_id: 'u1',
            organization_id: null,
            assigned_by: null,
            created_at: null,
          },
        ],
        totalCount: 1,
      },
    });
    const result = await showAssignments();
    // Opening the picker loads the roster the assigned row names itself from.
    // Wait for the opener (mirroring the assign test above) rather than
    // pressing it synchronously out of the roster-pending window.
    await waitFor(() => result.getByText('Assign members'), { timeout: 5_000 });
    await fireEvent.press(result.getByText('Assign members'));
    await waitFor(() => result.getByText('Mia Member'), { timeout: 5_000 });
    await fireEvent.press(result.getByTestId('unassign-u1'));
    expect(mockedOpenrouter.unassignMembersFromGuardrail).not.toHaveBeenCalled();
    await fireEvent.press(result.getByTestId('confirm-unassign-u1'));
    await waitFor(() =>
      expect(mockedOpenrouter.unassignMembersFromGuardrail).toHaveBeenCalledWith(
        'g1',
        ['u1'],
        expect.anything()
      )
    );
  });
});

describe('load more paging', () => {
  it('appends the next page of guardrails and drops the shortfall', async () => {
    const second = { ...GUARDRAIL, id: 'g2', name: 'Staging policy' };
    (mockedOpenrouter.fetchGuardrails as jest.Mock).mockImplementation(
      async (params: { offset?: number }) =>
        params?.offset === 1
          ? { data: [second], totalCount: 2 }
          : { data: [GUARDRAIL], totalCount: 2 }
    );
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByText('Load more guardrails')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more guardrails'));
    await waitFor(() => expect(result.getByText('Staging policy')).toBeTruthy());
    expect(result.queryByText('Load more guardrails')).toBeNull();
  });

  it('drops loaded-extra pages when the credential epoch changes', async () => {
    // The cross-account leak: pages appended by Load more live in screen
    // state (`extraGuardrails`), which the in-flight epoch guard cannot
    // reach — it only stops a page *landing* after the swap. Without the
    // epoch-keyed remount, account A's second page rendered under account
    // B's header after a credential swap.
    const second = { ...GUARDRAIL, id: 'g2', name: 'Staging policy' };
    (mockedOpenrouter.fetchGuardrails as jest.Mock).mockImplementation(
      async (params: { offset?: number }) =>
        params?.offset === 1
          ? { data: [second], totalCount: 2 }
          : { data: [GUARDRAIL], totalCount: 2 }
    );
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByText('Load more guardrails')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more guardrails'));
    await waitFor(() => expect(result.getByText('Staging policy')).toBeTruthy());

    // Credential swap: the new account's first page is a different guardrail.
    (mockedOpenrouter.fetchGuardrails as jest.Mock).mockResolvedValue({
      data: [{ ...GUARDRAIL, id: 'g9', name: 'Other account policy' }],
      totalCount: 1,
    });
    await act(async () => {
      useCredentialStore.setState({ epoch: 2 });
    });

    await waitFor(() => expect(result.getByText('Other account policy')).toBeTruthy());
    expect(result.queryByText('Staging policy')).toBeNull();
    expect(result.queryByText('Production')).toBeNull();
  });

  it('does not append an in-flight page that lands after a pull-to-refresh (#17)', async () => {
    // A Load-more page in flight when PTR bumps the pagination generation
    // must not append onto the refreshed list when it finally lands — the
    // refreshed first page is the sole authority again.
    const second = { ...GUARDRAIL, id: 'g2', name: 'Staging policy' };
    let resolvePageTwo: (value: unknown) => void = () => {};
    const pageTwo = new Promise((resolve) => {
      resolvePageTwo = resolve as (value: unknown) => void;
    });
    (mockedOpenrouter.fetchGuardrails as jest.Mock).mockImplementation(
      async (params: { offset?: number }) =>
        params?.offset ? pageTwo : { data: [GUARDRAIL], totalCount: 2 }
    );
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByText('Load more guardrails')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more guardrails'));

    const refreshControl = result.getByTestId('guardrails-list').props.refreshControl as {
      props: { onRefresh: () => void };
    };
    await act(async () => {
      refreshControl.props.onRefresh();
    });

    await act(async () => {
      resolvePageTwo({ data: [second], totalCount: 2 });
    });
    expect(result.queryByText('Staging policy')).toBeNull();
    expect(result.getByText('Production')).toBeTruthy();
  });

  it('keeps loaded pages when a pull-to-refresh does not land (#23/#9)', async () => {
    const second = { ...GUARDRAIL, id: 'g2', name: 'Staging policy' };
    (mockedOpenrouter.fetchGuardrails as jest.Mock).mockImplementation(
      async (params: { offset?: number }) =>
        params?.offset ? { data: [second], totalCount: 2 } : { data: [GUARDRAIL], totalCount: 2 }
    );
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByText('Load more guardrails')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more guardrails'));
    await waitFor(() => expect(result.getByText('Staging policy')).toBeTruthy());

    givenApiFailure(
      'fetchGuardrails',
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    const refreshControl = result.getByTestId('guardrails-list').props.refreshControl as {
      props: { onRefresh: () => void };
    };
    await act(async () => {
      refreshControl.props.onRefresh();
    });

    // The refetch failed, so the already-loaded second page survives
    // instead of collapsing back to a lone first page. (Extras are never
    // cleared up front now — #9 — so there is nothing to restore.)
    await waitFor(() => expect(result.getByText('Staging policy')).toBeTruthy());
    expect(result.getByText('Production')).toBeTruthy();
  });

  it('keeps loaded pages through a refresh flight and drops them on success, single-flighted (#9)', async () => {
    const second = { ...GUARDRAIL, id: 'g2', name: 'Staging policy' };
    let resolveRefetch: (value: unknown) => void = () => {};
    const refetchPage = new Promise((resolve) => {
      resolveRefetch = resolve as (value: unknown) => void;
    });
    let firstPageCalls = 0;
    (mockedOpenrouter.fetchGuardrails as jest.Mock).mockImplementation(
      async (params: { offset?: number }) => {
        if (params?.offset) return { data: [second], totalCount: 2 };
        firstPageCalls += 1;
        // The mount fetch resolves immediately; the pull-to-refresh refetch
        // hangs until the test resolves it.
        return firstPageCalls === 1 ? { data: [GUARDRAIL], totalCount: 2 } : refetchPage;
      }
    );
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByText('Load more guardrails')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more guardrails'));
    await waitFor(() => expect(result.getByText('Staging policy')).toBeTruthy());

    const refreshControlOf = () =>
      result.getByTestId('guardrails-list').props.refreshControl as {
        props: { onRefresh: () => void };
      };
    await act(async () => {
      refreshControlOf().props.onRefresh();
    });
    // A second press while the first refresh is in flight is a no-op.
    await act(async () => {
      refreshControlOf().props.onRefresh();
    });
    // The loaded extra page is NOT cleared up front (#9): 'Staging policy'
    // stays on screen for the whole flight instead of collapsing to page 1
    // (and instead of a blind snapshot restore on failure ever being able
    // to resurrect a row deleted mid-flight).
    expect(result.getByText('Staging policy')).toBeTruthy();
    expect(firstPageCalls).toBe(2);

    await act(async () => {
      resolveRefetch({ data: [GUARDRAIL], totalCount: 2 });
    });
    // Success makes the refreshed first page the sole authority: the extra
    // page drops and Load more offers the shortfall again.
    await waitFor(() => expect(result.queryByText('Staging policy')).toBeNull());
    expect(result.getByText('Production')).toBeTruthy();
    expect(result.getByText('Load more guardrails')).toBeTruthy();
  });
});

describe('a fully-duplicate Load-more page stalls honestly (#7)', () => {
  it('does not claim "no further" rows while the total says more exist', async () => {
    (mockedOpenrouter.fetchGuardrails as jest.Mock).mockImplementation(
      async (params: { offset?: number }) =>
        params?.offset ? { data: [GUARDRAIL], totalCount: 2 } : { data: [GUARDRAIL], totalCount: 2 }
    );
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByText('Production')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more guardrails'));
    await waitFor(() =>
      expect(
        result.getByText("Load more didn't return new guardrails — refresh to reconcile.")
      ).toBeTruthy()
    );
    expect(result.queryByText('OpenRouter returned no further guardrails.')).toBeNull();
    expect(result.getByText('Load more guardrails')).toBeTruthy();
    expect(result.getByText('Refresh guardrails')).toBeTruthy();
  });
});

describe('an empty Load-more page consults the total (#6)', () => {
  it('stalls instead of claiming exhaustion while the total says more exist', async () => {
    // The old empty-page branch set exhausted without consulting the total
    // fetched moments earlier, stranding the shortfall behind a false
    // "no further guardrails" (the BYOK fix, applied identically).
    (mockedOpenrouter.fetchGuardrails as jest.Mock).mockImplementation(
      async (params: { offset?: number }) =>
        params?.offset ? { data: [], totalCount: 2 } : { data: [GUARDRAIL], totalCount: 2 }
    );
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByText('Production')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more guardrails'));
    await waitFor(() =>
      expect(
        result.getByText("Load more didn't return new guardrails — refresh to reconcile.")
      ).toBeTruthy()
    );
    expect(result.queryByText('OpenRouter returned no further guardrails.')).toBeNull();
    expect(result.getByText('Load more guardrails')).toBeTruthy();
    expect(result.getByText('Refresh guardrails')).toBeTruthy();
  });

  it('exhausts when the known total is covered by what is loaded', async () => {
    // The load-more page reports total 1 (rows were deleted concurrently,
    // so the shorter total is the truth for this fetch): 1 loaded covers
    // it, so exhaustion is honest. The first page's older total (2) keeps
    // the footer mounted via the shortfall, which is what makes the
    // exhausted line visible at all.
    (mockedOpenrouter.fetchGuardrails as jest.Mock).mockImplementation(
      async (params: { offset?: number }) =>
        params?.offset ? { data: [], totalCount: 1 } : { data: [GUARDRAIL], totalCount: 2 }
    );
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByText('Production')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more guardrails'));
    await waitFor(() =>
      expect(result.getByText('OpenRouter returned no further guardrails.')).toBeTruthy()
    );
    expect(result.queryByText('Load more guardrails')).toBeNull();
  });

  it('stalls on an empty page that reports no total while a fetched total says more exist', async () => {
    // knownTotal falls back to the previously fetched total: after a
    // successful page fetch sets fetchedTotal=3, an empty page carrying
    // no total must stall against it (2 loaded < 3), not exhaust.
    const second = { ...GUARDRAIL, id: 'g2', name: 'Staging policy' };
    (mockedOpenrouter.fetchGuardrails as jest.Mock).mockImplementation(
      async (params: { offset?: number }) => {
        if (!params?.offset) return { data: [GUARDRAIL], totalCount: 3 };
        if (params.offset === 1) return { data: [second], totalCount: 3 };
        return { data: [], totalCount: null };
      }
    );
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByText('Production')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more guardrails'));
    await waitFor(() => expect(result.getByText('Staging policy')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more guardrails'));
    await waitFor(() =>
      expect(
        result.getByText("Load more didn't return new guardrails — refresh to reconcile.")
      ).toBeTruthy()
    );
    expect(result.queryByText('OpenRouter returned no further guardrails.')).toBeNull();
  });
});

describe('screen-level rosters and expanded-only detail reads', () => {
  it('reads each roster once for the screen and detail only for the expanded card', async () => {
    givenApi({
      fetchGuardrails: {
        data: [GUARDRAIL, { ...GUARDRAIL, id: 'g2', name: 'Staging policy' }],
        totalCount: 2,
      },
      // One assignable key, so the expanded section shows its add control.
      fetchApiKeys: [{ hash: 'k1', name: 'Alpha', label: null }],
    });
    const result = await renderScreen(<GuardrailsScreen />);
    // The second card mounts a batch tick after the first (FlatList
    // windowing); waiting on the first card brings both in.
    await waitFor(() => expect(result.getByText('Production')).toBeTruthy(), { timeout: 5_000 });
    expect(result.getByText('Staging policy')).toBeTruthy();

    await fireEvent.press(nth(result.getAllByText('Show details'), 0));
    await waitFor(() => expect(result.getByText('Assign keys')).toBeTruthy(), { timeout: 5_000 });

    // Expanding to *view* assignments loads the MEMBERS roster (#6): member
    // rows carry only a user_id, so the roster join is their functional name
    // source in this view. The KEYS roster stays picker data — assigned key
    // rows carry key_name — and does not fire until a picker opens.
    expect(mockedOpenrouter.fetchOrganizationMembers).toHaveBeenCalledTimes(1);
    expect(mockedOpenrouter.fetchApiKeys).not.toHaveBeenCalled();

    // Opening the picker loads the keys roster once for the screen; the
    // members roster is not fetched a second time.
    await fireEvent.press(result.getByText('Assign keys'));
    await waitFor(() => expect(result.getByText('Alpha')).toBeTruthy(), { timeout: 5_000 });
    expect(mockedOpenrouter.fetchApiKeys).toHaveBeenCalledTimes(1);
    expect(mockedOpenrouter.fetchOrganizationMembers).toHaveBeenCalledTimes(1);
    // Detail reads fired only for the expanded guardrail — never for g2,
    // whose card is still collapsed. Asserted on the production
    // `fetchAll*` surface: the single-page fetchers must stay silent, or
    // the picker would subtract one page only (see the page-2 regression
    // test below).
    const keyDetailIds = (
      mockedOpenrouter.fetchAllGuardrailKeyAssignments as jest.Mock
    ).mock.calls.map((call: unknown[]) => call[0]);
    const memberDetailIds = (
      mockedOpenrouter.fetchAllGuardrailMemberAssignments as jest.Mock
    ).mock.calls.map((call: unknown[]) => call[0]);
    expect(keyDetailIds).toEqual(['g1']);
    expect(memberDetailIds).toEqual(['g1']);
    expect(mockedOpenrouter.fetchGuardrailKeyAssignments).not.toHaveBeenCalled();
    expect(mockedOpenrouter.fetchGuardrailMemberAssignments).not.toHaveBeenCalled();
    expect(result.getAllByText('Show details')).toHaveLength(1);
  });

  it('does not offer a page-2 assignee in the picker (fetchAll walk regression)', async () => {
    // The original bug: `useGuardrailAssignments` read ONE page, so a key
    // assigned on page 2 was missing from the subtraction set and the
    // picker re-offered it for assignment. Production now reads the
    // `fetchAll*` walk (all pages). Model that contract faithfully: the
    // single-page stub returns page 1 only (k1), while the `fetchAll*`
    // stub returns the walked result over both pages (k1 + k2) — exactly
    // what `collectAssignmentPages` hands the hook when page 2 holds k2
    // (the walk itself is pinned in `openrouterPaging.test.ts`). If the
    // hook regresses to the single-page read, Bravo appears as a picker
    // candidate and the `fetchAll*` assertions below fail.
    givenApi({
      fetchApiKeys: [
        { hash: 'k1', name: 'Alpha', label: null },
        { hash: 'k2', name: 'Bravo', label: null },
        { hash: 'k3', name: 'Charlie', label: null },
      ],
      fetchGuardrailKeyAssignments: {
        data: [
          {
            id: 'a1',
            guardrail_id: 'g1',
            key_hash: 'k1',
            key_name: 'Alpha',
            key_label: null,
            assigned_by: null,
            created_at: null,
          },
        ],
        totalCount: 2,
      },
      fetchAllGuardrailKeyAssignments: {
        data: [
          {
            id: 'a1',
            guardrail_id: 'g1',
            key_hash: 'k1',
            key_name: 'Alpha',
            key_label: null,
            assigned_by: null,
            created_at: null,
          },
          {
            id: 'a2',
            guardrail_id: 'g1',
            key_hash: 'k2',
            key_name: 'Bravo',
            key_label: null,
            assigned_by: null,
            created_at: null,
          },
        ],
        totalCount: 2,
      },
    });

    const result = await showAssignments();
    // Both walked assignees render in the assigned list — Bravo only
    // exists past page 1, so this alone proves the walk fed the section.
    await waitFor(() => expect(result.getByText('Bravo')).toBeTruthy(), { timeout: 5_000 });

    await fireEvent.press(result.getByText('Assign keys'));
    // The picker offers only the genuinely unassigned key (Charlie) as a
    // checkbox candidate; Bravo (page 2) must NOT be re-offered.
    await waitFor(() => expect(result.getAllByRole('checkbox').length).toBeGreaterThan(0));
    const candidateLabels = result
      .getAllByRole('checkbox')
      .map((node) => node.props.accessibilityLabel as string);
    expect(candidateLabels.some((label) => label.includes('Charlie'))).toBe(true);
    expect(candidateLabels.some((label) => label.includes('Bravo'))).toBe(false);
    expect(candidateLabels.some((label) => label.includes('Alpha'))).toBe(false);

    expect(mockedOpenrouter.fetchAllGuardrailKeyAssignments).toHaveBeenCalled();
    expect(mockedOpenrouter.fetchGuardrailKeyAssignments).not.toHaveBeenCalled();
  });
});

describe('no-key connect intent', () => {
  it('navigates to Connect with intent=management', async () => {
    const result = await renderScreen(<GuardrailsScreen />, { tier: null });
    await waitFor(() => expect(result.getByText('No account connected')).toBeTruthy(), {
      timeout: 5_000,
    });
    await fireEvent.press(result.getByText('Connect a key'));
    expect(routerMock.push).toHaveBeenCalledWith({
      pathname: '/connect',
      params: { intent: 'management' },
    });
  });
});

describe('the shared delete mutation', () => {
  it('disables every other card while a delete is in flight, and keeps the failure per guardrail', async () => {
    // One screen-level delete mutation serves every card. A second mutate()
    // while one is in flight would detach the observer from the first
    // mutation and overwrite its per-call options — the first delete's
    // success/failure callbacks would silently never fire. So while A is
    // pending, B's trigger must be disabled, and A's failure is retained
    // against A's id (not sliced from mutation variables B overwrites).
    const second = { ...GUARDRAIL, id: 'g2', name: 'Staging policy' };
    givenApi({ fetchGuardrails: { data: [GUARDRAIL, second], totalCount: 2 } });
    const pending: {
      resolve: (value: unknown) => void;
      reject: (error: unknown) => void;
    }[] = [];
    (mockedOpenrouter.deleteGuardrail as jest.Mock).mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          pending.push({ resolve, reject });
        })
    );

    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByText('Production')).toBeTruthy(), { timeout: 5_000 });
    await waitFor(() => expect(result.getByText('Staging policy')).toBeTruthy());

    await fireEvent.press(nth(result.getAllByText('Delete guardrail'), 0));
    await waitFor(() => expect(result.getByText(/Delete Production\?/)).toBeTruthy());
    await fireEvent.press(result.getByText('Delete permanently'));
    await waitFor(() =>
      expect(result.getByLabelText('Keep it').props.accessibilityState).toMatchObject({
        disabled: true,
      })
    );

    // B's Delete trigger is disabled while A's delete is in flight, and
    // pressing it starts nothing. (Addressed by its exact label: A's open
    // confirmation header also carries a "Delete …?" label.)
    expect(result.getByLabelText('Delete Staging policy').props.accessibilityState).toMatchObject({
      disabled: true,
    });
    await fireEvent.press(result.getByLabelText('Delete Staging policy'));
    expect(mockedOpenrouter.deleteGuardrail).toHaveBeenCalledTimes(1);
    expect(mockedOpenrouter.deleteGuardrail).toHaveBeenCalledWith('g1', expect.anything());

    // A's failure lands on A's still-open confirmation.
    await act(async () => {
      nth(pending, 0).reject(new ApiError({ kind: 'unknown', message: 'delete exploded' }));
    });
    await waitFor(() => expect(result.getByText('delete exploded')).toBeTruthy());
    expect(result.getByText(/Delete Production\?/)).toBeTruthy();

    // The confirmation is a modal Sheet (#0): B's trigger is not reachable
    // until A's decision is closed with Keep it. A's failure stays retained
    // in screen state (cleared on reopen — pinned in the delete-guards
    // suite), and B's later delete must not overwrite it.
    await fireEvent.press(result.getByLabelText('Keep it'));
    await waitFor(() => expect(result.queryByText(/Delete Production\?/)).toBeNull());
    await fireEvent.press(nth(result.getAllByText('Delete guardrail'), 1));
    await waitFor(() => expect(result.getByText(/Delete Staging policy\?/)).toBeTruthy());
    await fireEvent.press(result.getByText('Delete permanently'));
    await waitFor(() => expect(mockedOpenrouter.deleteGuardrail).toHaveBeenCalledTimes(2));
    expect(mockedOpenrouter.deleteGuardrail).toHaveBeenLastCalledWith('g2', expect.anything());
    await act(async () => {
      nth(pending, 1).resolve({});
    });
    await waitFor(() => expect(result.queryByText(/Delete Staging policy\?/)).toBeNull());
    expect(result.getByText('Production')).toBeTruthy();
    // A's retained error is not showing anywhere (its Sheet is closed), and
    // reopening A clears it rather than replaying B-era state (#17).
    expect(result.queryByText('delete exploded')).toBeNull();
    await fireEvent.press(result.getByLabelText('Delete Production'));
    await waitFor(() => expect(result.getByText(/Delete Production\?/)).toBeTruthy());
    expect(result.queryByText('delete exploded')).toBeNull();
  });
});

describe('hoisted picker and confirmation state', () => {
  it('keeps picker selection and search when the expanded section unmounts and remounts', async () => {
    // Collapsing unmounts GuardrailExpandedAssignments outright; the windowed
    // list does the same to a card scrolled off-screen. Picker state held in
    // the section reset on remount — selections and typed search vanished.
    // Screen-owned state survives both.
    givenApi({
      fetchApiKeys: [
        { hash: 'k1', name: 'Alpha', label: null },
        { hash: 'k2', name: 'Beta', label: null },
      ],
    });
    const result = await showAssignments();
    await waitFor(() => expect(result.getByText('Assign keys')).toBeTruthy(), { timeout: 5_000 });
    await fireEvent.press(result.getByText('Assign keys'));
    await waitFor(() => expect(result.getByText('Alpha')).toBeTruthy(), { timeout: 5_000 });
    await fireEvent.press(result.getByText('Alpha'));
    const search = result.getByLabelText('Search keys');
    await fireEvent.changeText(search, 'Alp');
    await waitFor(() =>
      expect(result.getByLabelText('Alpha').props.accessibilityState).toMatchObject({
        checked: true,
      })
    );

    await fireEvent.press(result.getByText('Hide details'));
    await waitFor(() => expect(result.queryByText('Assign keys')).toBeNull());
    await fireEvent.press(result.getByText('Show details'));

    // Picker still open, search retained, selection retained.
    await waitFor(() => expect(result.getByLabelText('Search keys')).toBeTruthy());
    expect(result.getByLabelText('Search keys').props.value).toBe('Alp');
    expect(result.getByLabelText('Alpha').props.accessibilityState).toMatchObject({
      checked: true,
    });
    expect(result.getByText('Assign 1 key')).toBeTruthy();
  });

  it('keeps an open delete confirmation across a roster landing', async () => {
    // The confirmation is screen state keyed by guardrail id, not card-local
    // state a windowed-list remount would reset to closed.
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByText('Production')).toBeTruthy(), { timeout: 5_000 });
    await fireEvent.press(result.getByText('Delete guardrail'));
    await waitFor(() => expect(result.getByText(/Delete Production\?/)).toBeTruthy());

    // Expanding the card brings the rosters in — a re-render of the whole
    // screen — and the confirmation must still be open afterwards.
    await fireEvent.press(result.getByText('Show details'));
    await waitFor(() => expect(result.getByText(/Delete Production\?/)).toBeTruthy());
    await fireEvent.press(result.getByText('Hide details'));
    await waitFor(() => expect(result.getByText(/Delete Production\?/)).toBeTruthy());
  });
});

describe('guardrail card memoization', () => {
  it('does not re-render a collapsed card when another card expands and the rosters land', async () => {
    // The card is memoized on the promise that its props only change when its
    // own facts change. Roster arrays broadcast to collapsed cards (and
    // retry callbacks rebuilt from whole query objects every render) broke
    // that: expanding one card re-rendered the whole visible window.
    const second = { ...GUARDRAIL, id: 'g2', name: 'Staging policy' };
    givenApi({
      fetchGuardrails: { data: [GUARDRAIL, second], totalCount: 2 },
      fetchApiKeys: [{ hash: 'k1', name: 'Alpha', label: null }],
    });
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getAllByLabelText(/no assignments/)).toHaveLength(2), {
      timeout: 5_000,
    });

    // The Edit button's host press closure is recreated iff its Button
    // re-renders, so identity here pins "the second card did not render".
    const editBefore = nth(result.getAllByLabelText(/Edit /), 1).props.onPress;

    await fireEvent.press(nth(result.getAllByLabelText(/Show details for/), 0));
    await waitFor(() => expect(result.getByText('Assign keys')).toBeTruthy(), { timeout: 5_000 });

    expect(nth(result.getAllByLabelText(/Edit /), 1).props.onPress).toBe(editBefore);
  });
});

describe('expand toggle accessibility', () => {
  it('exposes expanded state and a hint that follows the action', async () => {
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByText('Production')).toBeTruthy(), { timeout: 5_000 });

    const collapsed = result.getByLabelText(/Show details for Production/);
    expect(collapsed.props.accessibilityState).toMatchObject({ expanded: false });
    expect(collapsed.props.accessibilityHint).toBe(
      'Shows the policy details and lists the keys and members this guardrail applies to'
    );

    await fireEvent.press(collapsed);
    const expandedButton = await waitFor(() =>
      result.getByLabelText(/Hide details for Production/)
    );
    expect(expandedButton.props.accessibilityState).toMatchObject({ expanded: true });
    expect(expandedButton.props.accessibilityHint).toBe(
      'Hides the policy details and the keys and members this guardrail applies to'
    );
  });
});

describe('keyboard behaviour', () => {
  it('dismisses the keyboard on drag and adjusts insets for the picker search field', async () => {
    // Screen's ScrollView grew the bottom inset for the keyboard; the
    // windowed list must do the same for its inline search field, and every
    // sibling virtualized list dismisses on drag.
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByText('Production')).toBeTruthy(), { timeout: 5_000 });
    const list = result.getByTestId('guardrails-list');
    expect(list.props.keyboardDismissMode).toBe('on-drag');
    expect(list.props.automaticallyAdjustKeyboardInsets).toBe(true);
  });
});

describe('discard confirmation hardening', () => {
  it('a second close press while confirming never discards, and Save hides', async () => {
    const result = await openEditor();
    const name = result.getByLabelText('Guardrail name');
    await userEvent.clear(name);
    await userEvent.type(name, 'Unsaved rename');

    // First close attempt (the sheet X) arms the confirmation.
    await fireEvent.press(result.getByLabelText('Close'));
    await waitFor(() => expect(result.getByText('Discard changes?')).toBeTruthy());
    // While confirming, the contradictory Save action is gone.
    expect(result.queryByText('Save changes')).toBeNull();

    // A second close/back press must be a no-op — only the explicit Discard
    // button may close a dirty editor.
    await fireEvent.press(result.getByLabelText('Close'));
    // The confirmation replaces the body (#1): the form is unmounted
    // beneath it, not merely hiding its Save button.
    expect(result.queryByLabelText('Guardrail name')).toBeNull();
    expect(result.getByText('Discard changes?')).toBeTruthy();
    expect(mockedOpenrouter.updateGuardrail).not.toHaveBeenCalled();

    await fireEvent.press(result.getByTestId('discard-changes'));
    await waitFor(() => expect(result.queryByText('Discard changes?')).toBeNull());
  });

  it('locks the whole form while a save is in flight', async () => {
    (mockedOpenrouter.updateGuardrail as jest.Mock).mockImplementation(() => new Promise(() => {}));
    const result = await openEditor();
    const name = result.getByLabelText('Guardrail name');
    await userEvent.clear(name);
    await userEvent.type(name, 'In flight');
    await fireEvent.press(result.getByText('Save changes'));

    await waitFor(() =>
      expect(
        (result.getByLabelText('Guardrail name').props as { editable?: boolean }).editable
      ).toBe(false)
    );
    expect(result.getByTestId('zdr-openai').props.accessibilityState).toMatchObject({
      disabled: true,
    });
    expect(result.getByTestId('include-byok-in-budgets').props.accessibilityState).toMatchObject({
      disabled: true,
    });
    expect(result.getByLabelText('Cap it').props.accessibilityState).toMatchObject({
      disabled: true,
    });
    expect(result.getByLabelText('Data region US').props.accessibilityState).toMatchObject({
      disabled: true,
    });
  });

  it('shows the cap error on the cap field, and Save stays pressable to reveal it', async () => {
    const result = await openEditor();
    await fireEvent.press(result.getByText('Cap it'));
    await waitFor(() =>
      expect(
        result.getByText('Enter a cap above $0, or choose No limit.', {
          includeHiddenElements: true,
        })
      ).toBeTruthy()
    );
    // Validation no longer disables Save (#23): pressing it marks the field
    // touched and announces — it never silently does nothing, and it never
    // mutates with an invalid cap.
    expect(result.getByLabelText('Save changes').props.accessibilityState).toMatchObject({
      disabled: false,
    });
    await fireEvent.press(result.getByText('Save changes'));
    expect(mockedOpenrouter.updateGuardrail).not.toHaveBeenCalled();
    expect(
      result.getByText('Enter a cap above $0, or choose No limit.', {
        includeHiddenElements: true,
      })
    ).toBeTruthy();
  });
});

describe('card facts: cap period, split counts, unset BYOK', () => {
  it('states the reset period and the key/member split, never "subjects"', async () => {
    givenApi({
      fetchGuardrails: {
        data: [{ ...GUARDRAIL, limit_usd: 100, reset_interval: 'daily' }],
        totalCount: 1,
      },
      fetchAllKeyAssignments: {
        data: [{ id: 'a1', guardrail_id: 'g1', key_hash: 'k1' }],
        totalCount: 1,
      },
      fetchAllMemberAssignments: {
        data: [{ id: 'a2', guardrail_id: 'g1', user_id: 'u1' }],
        totalCount: 1,
      },
    });
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByLabelText(/daily cap/)).toBeTruthy());
    expect(result.getByLabelText(/1 key · 1 member/)).toBeTruthy();
    expect(result.queryByLabelText(/subjects/)).toBeNull();
  });

  it('unifies unset BYOK copy on card and editor, and drops the stale detail once touched', async () => {
    givenApi({
      fetchGuardrails: {
        data: [{ ...GUARDRAIL, include_byok_in_budgets: null, limit_usd: null }],
        totalCount: 1,
      },
    });
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByText('Production')).toBeTruthy());
    await fireEvent.press(result.getByText('Show details'));
    await waitFor(() =>
      expect(result.getByText('Not set — the account default applies.')).toBeTruthy()
    );
    expect(result.getByText('No cap set')).toBeTruthy();
    expect(result.queryByText(/did not report/)).toBeNull();
    expect(result.queryByText('Not reported')).toBeNull();

    await fireEvent.press(result.getByLabelText('Edit Production'));
    const toggle = result.getByTestId('include-byok-in-budgets');
    expect(toggle.props.accessibilityState).toMatchObject({ checked: false });
    expect(toggle.props.accessibilityLabel).toContain('default applies until you turn this on');
    await fireEvent.press(toggle);
    expect(result.getByTestId('include-byok-in-budgets').props.accessibilityState).toMatchObject({
      checked: true,
    });
    // The unset detail must not read alongside the now-checked switch.
    expect(result.getByTestId('include-byok-in-budgets').props.accessibilityLabel).not.toContain(
      'until you turn this on'
    );
    // Toggling back off is unset again (#7): the switch reads off, but the
    // detail returns with it — submit omits the field rather than writing an
    // explicit false the user never chose, so the visible state must say so.
    await fireEvent.press(result.getByTestId('include-byok-in-budgets'));
    expect(result.getByTestId('include-byok-in-budgets').props.accessibilityState).toMatchObject({
      checked: false,
    });
    expect(result.getByTestId('include-byok-in-budgets').props.accessibilityLabel).toContain(
      'default applies until you turn this on'
    );
  });

  it('does not claim "not restricted" above an exclusions list', async () => {
    givenApi({
      fetchGuardrails: {
        data: [{ ...GUARDRAIL, allowed_models: null, ignored_models: ['model-x'] }],
        totalCount: 1,
      },
    });
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByText('Production')).toBeTruthy());
    await fireEvent.press(result.getByText('Show details'));
    await waitFor(() =>
      expect(result.getByText(/OpenRouter default, with exclusions: model-x/)).toBeTruthy()
    );
    expect(result.queryByText(/not restricted here\. Excluded/)).toBeNull();
  });

  it('qualifies the empty-assignment claim for a workspace default and names it on delete', async () => {
    givenApi({
      fetchGuardrails: {
        data: [{ ...GUARDRAIL, workspace_id: 'w1' }],
        totalCount: 1,
      },
      fetchWorkspaces: [{ id: 'w1', name: 'Team workspace', default_guardrail_id: 'g1' }],
    });
    const result = await showAssignments();
    await waitFor(() => expect(result.getAllByText(/Nothing assigned directly/)).toHaveLength(2));
    expect(result.getAllByText(/default guardrail for Team workspace/).length).toBeGreaterThan(0);
    expect(result.queryByText(/not restricting anything/)).toBeNull();

    await fireEvent.press(result.getByLabelText('Delete Production'));
    await waitFor(() =>
      expect(result.getByText(/removes the default policy for that workspace/)).toBeTruthy()
    );
  });
});

describe('editor seeds: unknown regions and exotic caps', () => {
  it('renders a seeded unknown region as a selected removable chip', async () => {
    givenApi({
      fetchGuardrails: {
        data: [{ ...GUARDRAIL, allowed_data_regions: ['apac'] }],
        totalCount: 1,
      },
    });
    const result = await openEditor();
    expect(result.getByLabelText('Data region apac').props.accessibilityState).toMatchObject({
      selected: true,
    });
    expect(result.getByText(/not listed above: apac/)).toBeTruthy();
  });

  it('expands an exponent-form stored cap into editable decimal text', async () => {
    givenApi({
      fetchGuardrails: {
        data: [{ ...GUARDRAIL, limit_usd: 0.0000001, reset_interval: 'daily' }],
        totalCount: 1,
      },
    });
    const result = await openEditor();
    expect(result.getByLabelText('Cap amount (USD)').props.value).toBe('0.0000001');

    const name = result.getByLabelText('Guardrail name');
    await userEvent.clear(name);
    await userEvent.type(name, 'Sub cent');
    await fireEvent.press(result.getByText('Save changes'));
    await waitFor(() => expect(mockedOpenrouter.updateGuardrail).toHaveBeenCalled());
    // Rename-only: the unchanged cap pair is omitted (#13), so the stored
    // exponent-form cap is never rewritten from this snapshot either way.
    expect(lastPatchBody()).not.toHaveProperty('limit_usd');
    expect(lastPatchBody()).not.toHaveProperty('reset_interval');
    expect(lastPatchBody().name).toBe('Sub cent');
  });

  it('keeps a negative stored cap saveable, omitting the cap pair while untouched', async () => {
    givenApi({
      fetchGuardrails: {
        data: [{ ...GUARDRAIL, limit_usd: -5, reset_interval: 'daily' }],
        totalCount: 1,
      },
    });
    const result = await openEditor();
    expect(result.getByLabelText('Cap amount (USD)').props.value).toBe('-5');

    const name = result.getByLabelText('Guardrail name');
    await userEvent.clear(name);
    await userEvent.type(name, 'Still saveable');
    await fireEvent.press(result.getByText('Save changes'));
    await waitFor(() => expect(mockedOpenrouter.updateGuardrail).toHaveBeenCalled());
    expect(lastPatchBody()).not.toHaveProperty('limit_usd');
    expect(lastPatchBody()).not.toHaveProperty('reset_interval');
  });
});

describe('assignment list bounds and picker search', () => {
  it('caps rendered assigned rows behind Show more', async () => {
    givenApi({
      fetchAllGuardrailKeyAssignments: {
        data: Array.from({ length: 25 }, (_, i) => ({
          id: `a${i}`,
          guardrail_id: 'g1',
          key_hash: `keyhash${i}`,
          key_name: `Key ${i}`,
          key_label: null,
          assigned_by: null,
          created_at: null,
        })),
        totalCount: 25,
      },
    });
    const result = await showAssignments();
    await waitFor(() => expect(result.getByText('Key 0')).toBeTruthy());
    expect(result.queryByText('Key 20')).toBeNull();

    await fireEvent.press(result.getByText(/Show more assigned keys \(5 more\)/));
    await waitFor(() => expect(result.getByText('Key 24')).toBeTruthy());
  });

  it('searches picker candidates by hash fragment, with section-noun copy', async () => {
    givenApi({
      fetchApiKeys: [{ hash: 'abcdefghijklmnop', name: 'Alpha', label: null }],
    });
    const result = await showAssignments();
    await fireEvent.press(result.getByText('Assign keys'));
    await waitFor(() => expect(result.getByText('Alpha')).toBeTruthy(), { timeout: 5_000 });

    const search = result.getByLabelText('Search keys');
    await fireEvent.changeText(search, 'cdefgh');
    await waitFor(() => expect(result.getByText('Alpha')).toBeTruthy());

    await fireEvent.changeText(search, 'zzzz');
    await waitFor(() => expect(result.getByText(/No keys match “zzzz”/)).toBeTruthy());
  });
});

describe('load-more rows reconcile after edit and delete', () => {
  const second = { ...GUARDRAIL, id: 'g2', name: 'Staging policy' };
  function pagedApi() {
    (mockedOpenrouter.fetchGuardrails as jest.Mock).mockImplementation(
      async (params: { offset?: number }) =>
        params?.offset === 1
          ? { data: [second], totalCount: 2 }
          : { data: [GUARDRAIL], totalCount: 2 }
    );
  }

  it('patches a load-more row in place after editing it', async () => {
    pagedApi();
    givenApi({ updateGuardrail: { ...second, name: 'Renamed extra' } });
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByText('Load more guardrails')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more guardrails'));
    await waitFor(() => expect(result.getByText('Staging policy')).toBeTruthy());

    await fireEvent.press(result.getByLabelText('Edit Staging policy'));
    const name = await waitFor(() => result.getByLabelText('Guardrail name'), {
      timeout: 5_000,
    });
    await userEvent.clear(name);
    await userEvent.type(name, 'Renamed extra');
    await fireEvent.press(result.getByText('Save changes'));

    await waitFor(() => expect(result.getByText('Renamed extra')).toBeTruthy());
    expect(result.queryByText('Staging policy')).toBeNull();
  });

  it('removes a load-more row from the list when it is deleted', async () => {
    pagedApi();
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByText('Load more guardrails')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more guardrails'));
    await waitFor(() => expect(result.getByText('Staging policy')).toBeTruthy());

    await fireEvent.press(result.getByLabelText('Delete Staging policy'));
    await fireEvent.press(result.getByText('Delete permanently'));

    await waitFor(() => expect(result.queryByText('Staging policy')).toBeNull());
  });
});

describe('pull-to-refresh while offline', () => {
  it('clears the refresh spinner instead of hanging on paused refetches', async () => {
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByText('Production')).toBeTruthy(), { timeout: 5_000 });

    const refreshControlOf = () =>
      (
        result.getByTestId('guardrails-list').props as {
          refreshControl?: { props: { onRefresh?: () => void; refreshing?: boolean } };
        }
      ).refreshControl;

    onlineManager.setOnline(false);
    try {
      await act(async () => {
        refreshControlOf()?.props.onRefresh?.();
      });
      await waitFor(() => expect(refreshControlOf()?.props.refreshing).toBe(false));
    } finally {
      onlineManager.setOnline(true);
    }
  });
});

describe('collapsed card: summary subtitle, description line, policy behind details', () => {
  it('always shows the summary sighted, with the description as its own line (#1/#2)', async () => {
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByText('Production')).toBeTruthy(), { timeout: 5_000 });
    // Description renders as its own line under the header…
    expect(result.getByText('Live traffic')).toBeTruthy();
    // …and the summary (ZDR · assignments; the cap lives in the value column,
    // #2) is the subtitle, not demoted by the description.
    expect(result.getByText(/ZDR for OpenAI · no assignments/)).toBeTruthy();
    expect(result.queryByText(/No spend cap ·/)).toBeNull();
    // The cap value speaks the shared label (#2), never the old ad-hoc word.
    expect(result.getByText('No spend cap')).toBeTruthy();
    expect(result.queryByText('Uncapped')).toBeNull();
    // The header stop carries name, cap and summary only (#14): the
    // description is not interpolated into it, because it already renders
    // as the next stop below the header row.
    expect(result.getByLabelText(/Production, No spend cap/)).toBeTruthy();
    expect(result.queryByLabelText(/Live traffic/)).toBeNull();
    // Collapsed means collapsed: no policy fact rows are mounted yet.
    expect(result.queryByText('Models')).toBeNull();
    expect(result.queryByText('Zero data retention')).toBeNull();
    expect(result.queryByText('BYOK spend in this cap')).toBeNull();

    await fireEvent.press(result.getByText('Show details'));
    await waitFor(() => expect(result.getByText('Models')).toBeTruthy());
    expect(result.getByText('Zero data retention')).toBeTruthy();
  });

  it('presents a negative stored cap as unavailable, never as a working cap (#18)', async () => {
    givenApi({
      fetchGuardrails: {
        data: [{ ...GUARDRAIL, limit_usd: -5, reset_interval: 'daily' }],
        totalCount: 1,
      },
    });
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByText('Cap unavailable')).toBeTruthy());
    expect(result.queryByText(/-\$5/)).toBeNull();
    expect(result.queryByText(/1 capped/)).toBeNull();
    expect(result.getByLabelText(/Cap unavailable/)).toBeTruthy();
  });
});

describe('editor cap stack, reset lock and unknown-region caption', () => {
  it('labels the reset picker with overline and caption, echo in the amount footer (#0)', async () => {
    const result = await openEditor();
    await fireEvent.press(result.getByText('Cap it'));
    const cap = result.getByLabelText('Cap amount (USD)');
    await userEvent.type(cap, '25');
    await waitFor(() => expect(result.getByText('= $25.00')).toBeTruthy());
    expect(result.getByText('Reset period')).toBeTruthy();
    // Seed reset is none (fixture is uncapped): the lifetime consequence.
    expect(result.getByText('The cap does not refill automatically.')).toBeTruthy();
    await fireEvent.press(result.getByText('Weekly'));
    await waitFor(() =>
      expect(result.getByText('How often the cap refills to its full amount.')).toBeTruthy()
    );
  });

  it('locks the reset picker while a negative stored cap stands verbatim (#18)', async () => {
    givenApi({
      fetchGuardrails: {
        data: [{ ...GUARDRAIL, limit_usd: -5, reset_interval: 'daily' }],
        totalCount: 1,
      },
    });
    const result = await openEditor();
    expect(result.getByText(/cannot travel on its own/)).toBeTruthy();
    expect(result.getByLabelText('Daily').props.accessibilityState).toMatchObject({
      disabled: true,
    });
    // Retyping a valid cap unlocks the picker again.
    const cap = result.getByLabelText('Cap amount (USD)');
    await userEvent.clear(cap);
    await userEvent.type(cap, '10');
    await waitFor(() =>
      expect(result.getByLabelText('Daily').props.accessibilityState).toMatchObject({
        disabled: false,
      })
    );
  });

  it('names only the still-selected unknown regions in the caption (#8)', async () => {
    givenApi({
      fetchGuardrails: {
        data: [{ ...GUARDRAIL, allowed_data_regions: ['apac', 'latam'] }],
        totalCount: 1,
      },
    });
    const result = await openEditor();
    expect(result.getByText(/Also permits regions not listed above: apac, latam\./)).toBeTruthy();
    await fireEvent.press(result.getByText('apac'));
    await waitFor(() =>
      expect(result.getByText(/Also permits region not listed above: latam\./)).toBeTruthy()
    );
    expect(result.queryByText(/regions not listed above: apac/)).toBeNull();
  });
});

describe('stale-snapshot submit: only changed fields travel (#13)', () => {
  it('sends no description or cap pair on a rename-only save', async () => {
    givenApi({
      fetchGuardrails: {
        data: [{ ...GUARDRAIL, limit_usd: 100, reset_interval: 'daily' }],
        totalCount: 1,
      },
    });
    const result = await openEditor();
    const name = result.getByLabelText('Guardrail name');
    await userEvent.clear(name);
    await userEvent.type(name, 'Renamed only');
    await fireEvent.press(result.getByText('Save changes'));
    await waitFor(() => expect(mockedOpenrouter.updateGuardrail).toHaveBeenCalled());
    const body = lastPatchBody();
    expect(body.name).toBe('Renamed only');
    expect(body).not.toHaveProperty('description');
    expect(body).not.toHaveProperty('limit_usd');
    expect(body).not.toHaveProperty('reset_interval');
  });

  it('sends the cap pair (and nothing else) when only the cap amount changes', async () => {
    givenApi({
      fetchGuardrails: {
        data: [{ ...GUARDRAIL, limit_usd: 100, reset_interval: 'daily' }],
        totalCount: 1,
      },
    });
    const result = await openEditor();
    const cap = result.getByLabelText('Cap amount (USD)');
    await userEvent.clear(cap);
    await userEvent.type(cap, '10');
    await fireEvent.press(result.getByText('Save changes'));
    await waitFor(() => expect(mockedOpenrouter.updateGuardrail).toHaveBeenCalled());
    const body = lastPatchBody();
    expect(body).toMatchObject({ limit_usd: 10, reset_interval: 'daily' });
    expect(body).not.toHaveProperty('name');
    expect(body).not.toHaveProperty('description');
  });
});

describe('successful create (#25)', () => {
  /** A stateful list stub: the created record joins the first page on refetch. */
  function stubStatefulList() {
    let created: Record<string, unknown> | null = null;
    (mockedOpenrouter.fetchGuardrails as jest.Mock).mockImplementation(
      async (params: { offset?: number }) =>
        params?.offset
          ? { data: [], totalCount: created ? 2 : 1 }
          : {
              data: created ? [GUARDRAIL, created] : [GUARDRAIL],
              totalCount: created ? 2 : 1,
            }
    );
    (mockedOpenrouter.createGuardrail as jest.Mock).mockImplementation(
      async (body: Record<string, unknown>) => {
        created = {
          id: 'g-new',
          created_at: '2026-02-01T00:00:00.000Z',
          ...body,
        };
        return created;
      }
    );
    return () => created;
  }

  it('creates with the exact body, closes the sheet, and renders the new card', async () => {
    stubStatefulList();
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByText('Production')).toBeTruthy(), { timeout: 5_000 });
    await fireEvent.press(nth(result.getAllByText('Create guardrail'), 0));

    const name = await waitFor(() => result.getByLabelText('Guardrail name'), {
      timeout: 5_000,
    });
    await userEvent.type(name, 'New policy');
    await userEvent.type(result.getByLabelText('Guardrail description'), 'Fresh desc');
    await fireEvent.press(result.getByTestId('zdr-anthropic'));
    await fireEvent.press(result.getByText('US'));
    await fireEvent.press(result.getByText('Cap it'));
    await userEvent.type(result.getByLabelText('Cap amount (USD)'), '25');
    await fireEvent.press(result.getByText('Weekly'));
    const submit = result.getAllByText('Create guardrail');
    await fireEvent.press(nth(submit, submit.length - 1));

    await waitFor(() =>
      expect(mockedOpenrouter.createGuardrail).toHaveBeenCalledWith({
        name: 'New policy',
        description: 'Fresh desc',
        limit_usd: 25,
        reset_interval: 'weekly',
        enforce_zdr_anthropic: true,
        allowed_data_regions: ['us'],
      })
    );
    const body = ((mockedOpenrouter.createGuardrail as jest.Mock).mock.calls[0][0] ?? {}) as Record<
      string,
      unknown
    >;
    expect(body).not.toHaveProperty('enforce_zdr');
    expect(body).not.toHaveProperty('include_byok_in_budgets');

    // Sheet closed; the new card renders from the refetched page, with its
    // description on its own line.
    await waitFor(() => expect(result.getByText('New policy')).toBeTruthy(), { timeout: 5_000 });
    await waitFor(() => expect(result.getByText('Fresh desc')).toBeTruthy());
    expect(result.queryByLabelText('Guardrail name')).toBeNull();
  });

  it('creates an unlimited, description-less guardrail with the null pair', async () => {
    stubStatefulList();
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByText('Production')).toBeTruthy(), { timeout: 5_000 });
    await fireEvent.press(nth(result.getAllByText('Create guardrail'), 0));
    const name = await waitFor(() => result.getByLabelText('Guardrail name'), {
      timeout: 5_000,
    });
    await userEvent.type(name, 'Bare policy');
    const submit = result.getAllByText('Create guardrail');
    await fireEvent.press(nth(submit, submit.length - 1));

    await waitFor(() => expect(mockedOpenrouter.createGuardrail).toHaveBeenCalled());
    const body = ((mockedOpenrouter.createGuardrail as jest.Mock).mock.calls[0][0] ?? {}) as Record<
      string,
      unknown
    >;
    expect(body).toEqual({
      name: 'Bare policy',
      description: null,
      limit_usd: null,
      reset_interval: null,
    });
    await waitFor(() => expect(result.getByText('Bare policy')).toBeTruthy(), { timeout: 5_000 });
  });

  it('reveals the name error on submit instead of a silently dead button (#23)', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      const result = await renderScreen(<GuardrailsScreen />);
      await waitFor(() => expect(result.getByText('Production')).toBeTruthy(), { timeout: 5_000 });
      await fireEvent.press(nth(result.getAllByText('Create guardrail'), 0));
      await waitFor(() => result.getByLabelText('Guardrail name'), { timeout: 5_000 });
      // Fresh sheet: no error is shown yet, and the button is pressable.
      expect(
        result.queryByText('A guardrail needs a name.', { includeHiddenElements: true })
      ).toBeNull();
      const submitButtons = result.getAllByLabelText('Create guardrail');
      expect(nth(submitButtons, submitButtons.length - 1).props.accessibilityState).toMatchObject({
        disabled: false,
      });
      await fireEvent.press(nth(submitButtons, submitButtons.length - 1));
      await waitFor(() =>
        expect(
          result.getByText('A guardrail needs a name.', { includeHiddenElements: true })
        ).toBeTruthy()
      );
      expect(mockedOpenrouter.createGuardrail).not.toHaveBeenCalled();
      expect(spy).toHaveBeenCalledWith('A guardrail needs a name.');
    } finally {
      spy.mockRestore();
    }
  });
});

describe('assignment feedback, locking and windows (#14/#16/#19/#20)', () => {
  it('announces the server delta, not the pick count, on assign', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      givenApi({
        fetchApiKeys: [{ hash: 'k1', name: 'Alpha', label: null }],
        // The server says nothing changed (already governed).
        assignKeysToGuardrail: 0,
      });
      const result = await showAssignments();
      await fireEvent.press(result.getByText('Assign keys'));
      await waitFor(() => expect(result.getByText('Alpha')).toBeTruthy(), { timeout: 5_000 });
      await fireEvent.press(result.getByText('Alpha'));
      await fireEvent.press(result.getByText('Assign 1 key'));
      await waitFor(() =>
        expect(spy).toHaveBeenCalledWith(
          expect.stringContaining('Assignment saved — counts refreshing')
        )
      );
      expect(spy).not.toHaveBeenCalledWith(expect.stringContaining('Assigned 1 key'));
    } finally {
      spy.mockRestore();
    }
  });

  it('clears a failed assign error when a later unassign starts', async () => {
    givenApi({
      fetchApiKeys: [
        { hash: 'k1', name: 'Alpha', label: null },
        { hash: 'k2', name: 'Beta', label: null },
      ],
      fetchAllGuardrailKeyAssignments: {
        data: [
          {
            id: 'a1',
            guardrail_id: 'g1',
            key_hash: 'k1',
            key_name: 'Alpha',
            key_label: null,
            assigned_by: null,
            created_at: null,
          },
        ],
        totalCount: 1,
      },
    });
    givenApiFailure('assignKeysToGuardrail', new Error('assign exploded'));
    const result = await showAssignments();
    await waitFor(() => expect(result.getByText('Alpha')).toBeTruthy(), { timeout: 5_000 });
    await fireEvent.press(result.getByText('Assign keys'));
    await waitFor(() => expect(result.getByText('Beta')).toBeTruthy(), { timeout: 5_000 });
    await fireEvent.press(result.getByText('Beta'));
    await fireEvent.press(result.getByText('Assign 1 key'));
    await waitFor(() => expect(result.getByText('assign exploded')).toBeTruthy());

    await fireEvent.press(result.getByText('Cancel'));
    await fireEvent.press(result.getByTestId('unassign-k1'));
    await fireEvent.press(result.getByTestId('confirm-unassign-k1'));
    await waitFor(() =>
      expect(mockedOpenrouter.unassignKeysFromGuardrail).toHaveBeenCalledWith(
        'g1',
        ['k1'],
        expect.anything()
      )
    );
    // The stale assign error is gone — it was reset when the unassign began,
    // not left displayed (or masking a later unassign failure) forever.
    await waitFor(() => expect(result.queryByText('assign exploded')).toBeNull());
  });

  it('clears retained assignment failures when a pull-to-refresh lands (#11)', async () => {
    givenApi({
      fetchApiKeys: [
        { hash: 'k1', name: 'Alpha', label: null },
        { hash: 'k2', name: 'Beta', label: null },
      ],
    });
    givenApiFailure('assignKeysToGuardrail', new Error('assign exploded'));
    const result = await showAssignments();
    await waitFor(() => expect(result.getByText('Assign keys')).toBeTruthy(), { timeout: 5_000 });
    await fireEvent.press(result.getByText('Assign keys'));
    await waitFor(() => expect(result.getByText('Beta')).toBeTruthy(), { timeout: 5_000 });
    await fireEvent.press(result.getByText('Beta'));
    await fireEvent.press(result.getByText('Assign 1 key'));
    await waitFor(() => expect(result.getByText('assign exploded')).toBeTruthy());
    await fireEvent.press(result.getByText('Cancel'));
    // The retained failure is still showing in the section after the picker
    // closes — refresh has not happened yet.
    expect(result.getByText('assign exploded')).toBeTruthy();

    // Land the refresh on a later cache clock than the mount fetch, then
    // pull-to-refresh: the re-read assignment state supersedes the retained
    // failure, so it must not render over the fresh rows (#11). The
    // assignment re-read must genuinely re-issue here — the cache is
    // seconds fresh, inside the stale gate — because a retained failure is
    // only cleared for pairs the refresh actually re-read (#9).
    await new Promise((resolve) => setTimeout(resolve, 10));
    const assignmentReadsBefore = (mockedOpenrouter.fetchAllGuardrailKeyAssignments as jest.Mock)
      .mock.calls.length;
    const refreshControl = result.getByTestId('guardrails-list').props.refreshControl as {
      props: { onRefresh: () => void };
    };
    await act(async () => {
      refreshControl.props.onRefresh();
    });
    await waitFor(() =>
      expect(
        (mockedOpenrouter.fetchAllGuardrailKeyAssignments as jest.Mock).mock.calls.length
      ).toBeGreaterThan(assignmentReadsBefore)
    );
    await waitFor(() => expect(result.queryByText('assign exploded')).toBeNull());
  });

  it('locks search, candidates and Cancel while an assign is in flight', async () => {
    (mockedOpenrouter.assignKeysToGuardrail as jest.Mock).mockImplementation(
      () => new Promise(() => {})
    );
    givenApi({
      fetchApiKeys: [
        { hash: 'k1', name: 'Alpha', label: null },
        { hash: 'k2', name: 'Beta', label: null },
      ],
    });
    const result = await showAssignments();
    await fireEvent.press(result.getByText('Assign keys'));
    await waitFor(() => expect(result.getByText('Alpha')).toBeTruthy(), { timeout: 5_000 });
    await fireEvent.press(result.getByText('Alpha'));
    await fireEvent.press(result.getByText('Assign 1 key'));

    await waitFor(() =>
      expect((result.getByLabelText('Search keys').props as { editable?: boolean }).editable).toBe(
        false
      )
    );
    expect(result.getByLabelText('Beta').props.accessibilityState).toMatchObject({
      disabled: true,
    });
    expect(result.getByLabelText('Cancel').props.accessibilityState).toMatchObject({
      disabled: true,
    });
  });

  it('says names are unavailable when the roster failed, not "Loading…" forever', async () => {
    givenApiFailure('fetchApiKeys', new Error('keys roster exploded'));
    const result = await showAssignments();
    await waitFor(() => expect(result.getByText('Assign keys')).toBeTruthy(), { timeout: 5_000 });
    await fireEvent.press(result.getByText('Assign keys'));
    await waitFor(() => expect(result.getByText(/Names unavailable/)).toBeTruthy(), {
      timeout: 5_000,
    });
    expect(result.queryByText('Loading…')).toBeNull();
  });

  it('keeps a just-assigned 26th row visible behind an already-open window', async () => {
    const rows = Array.from({ length: 26 }, (_, i) => ({
      id: `a${i}`,
      guardrail_id: 'g1',
      key_hash: `keyhash${i}`,
      key_name: `Key ${i}`,
      key_label: null,
      assigned_by: null,
      created_at: null,
    }));
    let assigned = rows.slice(0, 25);
    (mockedOpenrouter.fetchAllGuardrailKeyAssignments as jest.Mock).mockImplementation(
      async () => ({
        data: assigned,
        totalCount: assigned.length,
      })
    );
    (mockedOpenrouter.assignKeysToGuardrail as jest.Mock).mockImplementation(async () => {
      assigned = rows;
      return 1;
    });
    givenApi({
      fetchApiKeys: Array.from({ length: 26 }, (_, i) => ({
        hash: `keyhash${i}`,
        name: `Key ${i}`,
        label: null,
      })),
    });
    const result = await showAssignments();
    await waitFor(() => expect(result.getByText('Key 0')).toBeTruthy(), { timeout: 5_000 });
    await fireEvent.press(result.getByText(/Show more assigned keys \(5 more\)/));
    await waitFor(() => expect(result.getByText('Key 24')).toBeTruthy());

    await fireEvent.press(result.getByText('Assign keys'));
    await waitFor(() => expect(result.getByText('Key 25')).toBeTruthy(), { timeout: 5_000 });
    await fireEvent.press(result.getByText('Key 25'));
    await fireEvent.press(result.getByText('Assign 1 key'));

    // The picker closes on success and row 26 is simply there — the window
    // did not snap back to 20 and hide it behind "Show more".
    await waitFor(() => expect(result.queryByText(/Assign 1 key/)).toBeNull());
    expect(result.getByText('Key 25')).toBeTruthy();
  });

  it('scopes the empty verdict to its own section and never titles a member by raw id (#5/#6)', async () => {
    givenApi({
      fetchAllGuardrailMemberAssignments: {
        data: [
          {
            id: 'a1',
            guardrail_id: 'g1',
            user_id: 'user_2abc',
            organization_id: 'org_1',
            assigned_by: null,
            created_at: null,
          },
        ],
        totalCount: 1,
      },
      // No members roster fixture: the assigned member cannot be named yet.
      fetchOrganizationMembers: [],
    });
    const result = await showAssignments();
    await waitFor(
      () =>
        expect(
          (mockedOpenrouter.fetchAllGuardrailMemberAssignments as jest.Mock).mock.calls.length
        ).toBeGreaterThan(0),
      { timeout: 3000 }
    );
    await waitFor(
      () => expect(result.getAllByText('Nothing assigned here.').length).toBeGreaterThan(0),
      { timeout: 3000 }
    );
    // Keys side is genuinely empty: a section-scoped sentence, while the
    // members side below still lists its governed member.
    await waitFor(() => expect(result.getByText('Unknown member')).toBeTruthy(), {
      timeout: 5_000,
    });
    expect(result.getAllByText('Nothing assigned here.')).toHaveLength(1);
    expect(result.queryByText(/is not restricting anything/)).toBeNull();
    expect(result.queryByText('user_2abc')).toBeNull();
  });
});

describe('delete guards: pending lock and stale error (#15/#17)', () => {
  it('disables Edit and Show details on the card whose delete is in flight', async () => {
    let resolveDelete: (value: unknown) => void = () => {};
    (mockedOpenrouter.deleteGuardrail as jest.Mock).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveDelete = resolve as (value: unknown) => void;
        })
    );
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByText('Production')).toBeTruthy(), { timeout: 5_000 });
    await fireEvent.press(result.getByText('Delete guardrail'));
    await waitFor(() => expect(result.getByText(/Delete Production\?/)).toBeTruthy());
    await fireEvent.press(result.getByText('Delete permanently'));

    await waitFor(() =>
      expect(result.getByLabelText('Edit Production').props.accessibilityState).toMatchObject({
        disabled: true,
      })
    );
    expect(
      result.getByLabelText(/Show details for Production/).props.accessibilityState
    ).toMatchObject({
      disabled: true,
    });
    await act(async () => {
      resolveDelete({});
    });
  });

  it('clears the previous delete error when the confirmation reopens', async () => {
    givenApiFailure(
      'deleteGuardrail',
      new ApiError({ kind: 'unknown', message: 'delete exploded' })
    );
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByText('Production')).toBeTruthy(), { timeout: 5_000 });
    await fireEvent.press(result.getByText('Delete guardrail'));
    await fireEvent.press(result.getByText('Delete permanently'));
    await waitFor(() => expect(result.getByText('delete exploded')).toBeTruthy());

    await fireEvent.press(result.getByLabelText('Keep it'));
    await waitFor(() => expect(result.queryByText(/Delete Production\?/)).toBeNull());
    await fireEvent.press(result.getByLabelText('Delete Production'));
    await waitFor(() => expect(result.getByText(/Delete Production\?/)).toBeTruthy());
    // Nothing has been tried yet on this attempt — no stale error on show.
    expect(result.queryByText('delete exploded')).toBeNull();
  });
});

describe('memoization pins (#9/#10/#11)', () => {
  it('does not recreate candidate rows when the picker search changes', async () => {
    givenApi({
      fetchApiKeys: [
        { hash: 'k1', name: 'Alpha', label: null },
        { hash: 'k2', name: 'Beta', label: null },
      ],
    });
    const result = await showAssignments();
    await fireEvent.press(result.getByText('Assign keys'));
    await waitFor(() => expect(result.getByText('Alpha')).toBeTruthy(), { timeout: 5_000 });
    const before = result.getByLabelText('Alpha').props.onPress;
    // Both names contain "a": both rows stay mounted, neither may re-render.
    await fireEvent.changeText(result.getByLabelText('Search keys'), 'a');
    await waitFor(() => expect(result.getByText('Beta')).toBeTruthy());
    expect(result.getByLabelText('Alpha').props.onPress).toBe(before);
  });

  it('does not re-render the ZDR toggles when the name field changes', async () => {
    const result = await openEditor();
    const before = result.getByTestId('zdr-openai').props.onPress;
    const name = result.getByLabelText('Guardrail name');
    await userEvent.type(name, 'x');
    expect(result.getByTestId('zdr-openai').props.onPress).toBe(before);
  });

  it('does not re-render a sibling card when another card saves', async () => {
    const second = { ...GUARDRAIL, id: 'g2', name: 'Staging policy' };
    givenApi({ fetchGuardrails: { data: [GUARDRAIL, second], totalCount: 2 } });
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getAllByLabelText(/no assignments/)).toHaveLength(2), {
      timeout: 5_000,
    });
    const siblingEditBefore = nth(result.getAllByLabelText(/Edit /), 1).props.onPress;

    await fireEvent.press(nth(result.getAllByLabelText(/Edit /), 0));
    const name = await waitFor(() => result.getByLabelText('Guardrail name'), {
      timeout: 5_000,
    });
    await userEvent.clear(name);
    await userEvent.type(name, 'Production renamed');
    await fireEvent.press(result.getByText('Save changes'));
    await waitFor(() => expect(result.getByText('Production renamed')).toBeTruthy());

    // The list data changed (g1 patched), which used to recreate
    // handleDelete and with it every card's onDelete prop.
    expect(nth(result.getAllByLabelText(/Edit /), 1).props.onPress).toBe(siblingEditBefore);
  });
});

describe('policy rows: grouped stops and capped previews (#12/#21/#24)', () => {
  it('caps the visible list, keeps the full enumeration for AT, and groups each row', async () => {
    givenApi({
      fetchGuardrails: {
        data: [
          {
            ...GUARDRAIL,
            allowed_models: Array.from({ length: 10 }, (_, i) => `model-${i}`),
            content_filter_builtins: [{ slug: 'email', action: 'redact', scan_scope: null }],
          },
        ],
        totalCount: 1,
      },
    });
    const result = await showAssignments();
    await waitFor(() => expect(result.getByText(/and 7 more/)).toBeTruthy(), { timeout: 5_000 });
    // Sighted: first three plus the count. The 10th id is not a visible node.
    expect(result.getByText(/model-0, model-1, model-2, and 7 more/)).toBeTruthy();
    expect(result.queryByText(/model-9/)).toBeNull();
    // Screen reader: one composed stop per row, full list included.
    expect(
      result.getByLabelText(/^Models, model-0, model-1, model-2, model-3.*model-9/)
    ).toBeTruthy();
    expect(result.getByLabelText(/^Zero data retention, ZDR on for OpenAI, 1 of 5/)).toBeTruthy();
    expect(result.getByLabelText(/^BYOK spend in this cap,/)).toBeTruthy();
    expect(result.getByLabelText(/^Email addresses, Redact/)).toBeTruthy();
    // Section titles are headings for rotor/headings navigation.
    expect(findHeading(result, 'Keys')).toBeTruthy();
    expect(findHeading(result, 'Members')).toBeTruthy();
    expect(findHeading(result, 'Content filters')).toBeTruthy();
  });

  it('shows a Guardrails heading in the credential-pending branch', async () => {
    const result = await renderScreen(<GuardrailsScreen />, { hydrated: false });
    await waitFor(() => expect(findHeading(result, 'Guardrails')).toBeTruthy(), {
      timeout: 5_000,
    });
  });

  it('renders the checking-error retry instead of the Management gate (#22)', async () => {
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByText('Production')).toBeTruthy(), { timeout: 5_000 });
    const verify = jest.fn(async () => 'verified' as const);
    await act(async () => {
      useCredentialStore.setState({
        status: 'checking',
        profile: null,
        hydrated: true,
        error: new ApiError({ kind: 'server', message: 'Credential check failed.' }),
        verify,
      });
    });
    await waitFor(() => expect(result.getByText('Credential check failed.')).toBeTruthy());
    expect(result.getByLabelText('Try again')).toBeTruthy();
    expect(result.queryByText(/needs a Management key/)).toBeNull();
    await fireEvent.press(result.getByLabelText('Try again'));
    expect(verify).toHaveBeenCalled();
  });
});

describe('byok-parity spillover (#3/#7/#13/#14/#15/#18/#19/#20/#21/#24)', () => {
  it('shows card-shaped skeletons while the first page is pending (#3)', async () => {
    (mockedOpenrouter.fetchGuardrails as jest.Mock).mockImplementation(() => new Promise(() => {}));
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getAllByTestId('guardrail-card-skeleton')).toHaveLength(2), {
      timeout: 5_000,
    });
  });

  it('states the unknown total in the pinned summary when the first load fails (#7)', async () => {
    givenApiFailure(
      'fetchGuardrails',
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() =>
      expect(
        result.getByText('Could not load guardrails — the account total is not known yet')
      ).toBeTruthy()
    );
  });

  it('stamps merged freshness from the older extras fetch (#13)', async () => {
    const second = { ...GUARDRAIL, id: 'g2', name: 'Staging policy' };
    (mockedOpenrouter.fetchGuardrails as jest.Mock).mockImplementation(
      async (params?: { offset?: number }) =>
        params?.offset ? { data: [second], totalCount: 2 } : { data: [GUARDRAIL], totalCount: 2 }
    );
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByText('Load more guardrails')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more guardrails'));
    await waitFor(() => expect(result.getByText('Staging policy')).toBeTruthy());
    expect(result.queryByText(/some rows loaded earlier/)).toBeNull();

    // Let the extras clock tick behind, then refetch page 1 alone (the
    // foreground-refetch shape that used to advance the stamp over extras).
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    const client = harnessQueryClients[harnessQueryClients.length - 1];
    await act(async () => {
      await client?.refetchQueries({ queryKey: ['guardrails', 'management', 1], exact: true });
    });
    await waitFor(() => expect(result.getByText(/some rows loaded earlier/)).toBeTruthy());
    expect(result.getByText('Staging policy')).toBeTruthy();
  });

  it('names a cached workspace-name refetch failure in the notice (#18/#15)', async () => {
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByText('Production')).toBeTruthy(), { timeout: 5_000 });
    (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockImplementation(async () => {
      throw new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' });
    });
    const client = harnessQueryClients[harnessQueryClients.length - 1];
    await act(async () => {
      await client?.refetchQueries({ queryKey: ['workspaces', 'management', 1], exact: true });
    });
    await waitFor(() =>
      expect(
        result.getByText('Workspace names failed to refresh — showing cached names')
      ).toBeTruthy()
    );
    expect(result.getByLabelText('Retry workspace names')).toBeTruthy();
  });

  it('labels the counts and refresh retries distinctly and wires each to its own read (#15/#22)', async () => {
    givenApiFailure('fetchAllKeyAssignments', new Error('counts exploded'));
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByText('Production')).toBeTruthy(), { timeout: 5_000 });
    await waitFor(() => expect(result.getByLabelText('Retry assignment count')).toBeTruthy());

    // A failed refetch over cached rows names its own retry too.
    (mockedOpenrouter.fetchGuardrails as jest.Mock).mockImplementation(async () => {
      throw new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' });
    });
    const client = harnessQueryClients[harnessQueryClients.length - 1];
    await act(async () => {
      await client?.refetchQueries({ queryKey: ['guardrails', 'management', 1], exact: true });
    });
    await waitFor(() => expect(result.getByLabelText('Retry guardrails')).toBeTruthy());
    expect(result.getByText('Production')).toBeTruthy();

    // And the workspace-names read over its cached roster.
    (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockImplementation(async () => {
      throw new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' });
    });
    await act(async () => {
      await client?.refetchQueries({ queryKey: ['workspaces', 'management', 1], exact: true });
    });
    await waitFor(() => expect(result.getByLabelText('Retry workspace names')).toBeTruthy());

    // Each retry is wired to its own read (#22): pressing it gains exactly
    // that fetcher a call and leaves its siblings untouched — a swapped
    // onRetry (counts retry refetching workspaces, say) passed the label
    // assertions above green. Counts are reset immediately before each
    // press so the deliberate failures above (which raised the notices) do
    // not pollute the check. The mocks still reject, so each notice
    // survives to be pressed again.
    const fetchers = {
      'Retry assignment count': mockedOpenrouter.fetchAllKeyAssignments as jest.Mock,
      'Retry workspace names': mockedOpenrouter.fetchWorkspaces as jest.Mock,
      'Retry guardrails': mockedOpenrouter.fetchGuardrails as jest.Mock,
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

  it('blocks Create and warns after an ambiguous create failure (#19)', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      givenApiFailure(
        'createGuardrail',
        new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
      );
      const result = await renderScreen(<GuardrailsScreen />);
      await waitFor(() => expect(result.getByText('Production')).toBeTruthy(), { timeout: 5_000 });
      await fireEvent.press(nth(result.getAllByText('Create guardrail'), 0));
      const name = await waitFor(() => result.getByLabelText('Guardrail name'), {
        timeout: 5_000,
      });
      await userEvent.type(name, 'Second policy');
      const submitButtons = result.getAllByLabelText('Create guardrail');
      await fireEvent.press(nth(submitButtons, submitButtons.length - 1));
      await waitFor(() =>
        expect(result.getByText('This guardrail may already have been created')).toBeTruthy()
      );
      expect(
        nth(
          result.getAllByLabelText('Create guardrail'),
          result.getAllByLabelText('Create guardrail').length - 1
        ).props.accessibilityState
      ).toMatchObject({ disabled: true });
      expect(spy).toHaveBeenCalledWith(expect.stringContaining('may already have been created'));
    } finally {
      spy.mockRestore();
    }
  });

  it('gates Create on the server-named Retry-After wait (#20)', async () => {
    (mockedOpenrouter.createGuardrail as jest.Mock).mockImplementation(async () => {
      throw new ApiError({
        kind: 'rate_limited',
        message: 'Slow down.',
        retryAfterMs: 1200,
      });
    });
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByText('Production')).toBeTruthy(), { timeout: 5_000 });
    await fireEvent.press(nth(result.getAllByText('Create guardrail'), 0));
    const name = await waitFor(() => result.getByLabelText('Guardrail name'), {
      timeout: 5_000,
    });
    await userEvent.type(name, 'Second policy');
    const submitButtons = result.getAllByLabelText('Create guardrail');
    await fireEvent.press(nth(submitButtons, submitButtons.length - 1));
    await waitFor(() => expect(result.getByText('Slow down.')).toBeTruthy());
    const submitDisabled = () =>
      nth(
        result.getAllByLabelText('Create guardrail'),
        result.getAllByLabelText('Create guardrail').length - 1
      ).props.accessibilityState?.disabled === true;
    expect(submitDisabled()).toBe(true);
    await waitFor(() => expect(submitDisabled()).toBe(false), { timeout: 5_000 });
    // Real-clock test: a 1.2s server wait plus typing, so the default 5s
    // budget flaked under full-suite parallel load.
  }, 15_000);

  it('exposes aria-checked, Space toggle and one roving tab stop on candidate rows (#21)', async () => {
    const originalOS = Platform.OS;
    try {
      Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
      givenApi({
        fetchApiKeys: [
          { hash: 'k1', name: 'Alpha', label: null },
          { hash: 'k2', name: 'Beta', label: null },
        ],
      });
      const result = await showAssignments();
      await fireEvent.press(result.getByText('Assign keys'));
      await waitFor(() => expect(result.getByText('Alpha')).toBeTruthy(), { timeout: 5_000 });

      const alpha = result.getByRole('checkbox', { name: 'Alpha' });
      const beta = result.getByRole('checkbox', { name: 'Beta' });
      // Strict `aria-checked` reads only (#21), mirroring the byok suite:
      // the old helper fell back to `accessibilityState.checked`, and
      // CandidateRow sets that alongside the hand-wired web spread — so
      // dropping the spread (which RNW needs because it drops
      // `accessibilityState` from the DOM) kept this green. This renderer
      // strips `aria-*` before the host node, so read the prop where the
      // spread actually lands: the composite Pressable's props, reached by
      // walking the fiber chain (the byok/`Button.test.tsx`
      // flatPressableStyle pattern). The assertions below require the
      // literal true/false prop.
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
      expect(alpha.props.tabIndex).toBe(0);
      expect(beta.props.tabIndex).toBe(-1);
      expect(ariaChecked(alpha)).toBe(false);

      const key = (node: unknown, k: string) =>
        fireEvent(node as never, 'onKeyDown', { key: k, repeat: false, preventDefault: jest.fn() });
      await key(alpha, ' ');
      await waitFor(() =>
        expect(ariaChecked(result.getByRole('checkbox', { name: 'Alpha' }))).toBe(true)
      );
      // Arrows move focus only: Beta stays unchecked.
      await key(result.getByRole('checkbox', { name: 'Alpha' }), 'ArrowDown');
      expect(ariaChecked(result.getByRole('checkbox', { name: 'Beta' }))).toBe(false);
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    }
  });

  it('moves focus into the delete Sheet, back to the trigger on Keep it, and to the title after a successful delete (#0/#13/#24)', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'setAccessibilityFocus')
      .mockImplementation(() => undefined);
    try {
      const result = await renderScreen(<GuardrailsScreen />);
      await waitFor(() => expect(result.getByText('Production')).toBeTruthy(), { timeout: 5_000 });

      // Capture the presenting delete Sheet's Modal handlers (the editor
      // test's pattern): onShow focuses the Sheet header, onDismiss runs
      // the Sheet's return-focus chain.
      type TreeNode = { props?: Record<string, unknown>; children?: unknown[] };
      const presentedModal = () => {
        const holder: { node: TreeNode | null } = { node: null };
        const walk = (node: unknown): void => {
          if (!node || typeof node !== 'object' || holder.node) return;
          const current = node as TreeNode;
          if (
            current.props?.visible === true &&
            typeof current.props?.onDismiss === 'function' &&
            typeof current.props?.onShow === 'function' &&
            'animationType' in (current.props ?? {})
          ) {
            holder.node = current;
            return;
          }
          (Array.isArray(current.children) ? current.children : []).forEach(walk);
        };
        walk(result.root);
        return holder.node;
      };

      await fireEvent.press(result.getByLabelText('Delete Production'));
      await waitFor(() => expect(result.getByText('Delete Production?')).toBeTruthy());
      // The Sheet header is the focusable "Delete …?" stop; the consequence
      // copy (#3, neutral for a policy that may govern nobody) is body text.
      expect(result.getByLabelText('Delete Production?')).toBeTruthy();
      expect(result.getByText(/Any keys or members governed by this policy/)).toBeTruthy();

      const modal = presentedModal();
      expect(modal).toBeTruthy();
      spy.mockClear();
      await act(async () => {
        (modal!.props!.onShow as () => void)();
      });
      expect(spy).toHaveBeenCalled();

      // The Sheet fiber (climbed from the Modal fiber while open, the
      // `unstable_fiber` pattern the workspaces suite uses) stays mounted
      // across the close, so its memoizedProps after Keep it are the
      // LATEST render's — the exact `returnFocus` the production
      // dismissal handler (fired after slide-out, from that render)
      // announces from (#15). Instance `.props` are stale snapshots, the
      // jest Modal fiber is deleted on invisible, and firing the closure
      // captured while open fakes the production path — that stale
      // closure still held the label.
      type FiberLike = {
        memoizedProps?: Record<string, unknown> | null;
        return?: FiberLike | null;
      };
      const modalFiber = (modal as unknown as { unstable_fiber?: FiberLike }).unstable_fiber;
      expect(modalFiber).toBeTruthy();
      let sheetFiber: FiberLike | null = null;
      for (let fiber: FiberLike | null = modalFiber ?? null; fiber; fiber = fiber.return ?? null) {
        if (
          fiber.memoizedProps?.testID === 'delete-guardrail-sheet' &&
          'returnFocus' in fiber.memoizedProps
        ) {
          sheetFiber = fiber;
          break;
        }
      }
      expect(sheetFiber).toBeTruthy();
      const latestInvokerLabel = () =>
        (sheetFiber!.memoizedProps!.returnFocus as { label?: string }).label;
      const fireDismiss = modal!.props!.onDismiss as () => void;

      // Keep it: dismissal returns focus to the Delete trigger (#13).
      await fireEvent.press(result.getByLabelText('Keep it'));
      await waitFor(() => expect(result.queryByText('Delete Production?')).toBeNull());
      // The pending-id clear must not have erased the invoker label the
      // latest render hands the dismissal handler (#15): a label derived
      // from the pending guardrail reads undefined here.
      expect(latestInvokerLabel()).toBe('Delete Production');
      spy.mockClear();
      await act(async () => {
        fireDismiss();
      });
      expect(spy).toHaveBeenCalled();

      // Successful delete: the invoker card is gone, so dismissal falls
      // back to the pinned screen title instead of stranding focus (#13).
      await fireEvent.press(result.getByLabelText('Delete Production'));
      await waitFor(() => expect(result.getByText('Delete Production?')).toBeTruthy());
      const modal2 = presentedModal();
      expect(modal2).toBeTruthy();

      await fireEvent.press(result.getByText('Delete permanently'));
      // The mock's refetched page still lists the guardrail, but the Sheet
      // decision is over and the invoker registration was pruned (#11/#13).
      await waitFor(() => expect(result.queryByText('Delete Production?')).toBeNull());
      expect(latestInvokerLabel()).toBe('Delete Production');
      spy.mockClear();
      await act(async () => {
        (modal2!.props!.onDismiss as () => void)();
      });
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('returns focus on Android from the visible flip alone, without any Modal onDismiss (#13)', async () => {
    // Android is the primary target, but RN never dispatches Modal
    // `onDismiss` there (iOS-only), so the delete Sheet synthesises its
    // dismissal completion from the `visible` true→false edge after the
    // slide settles (~300ms). The iOS-shaped test above fires the Modal
    // prop by hand and would never notice that synthesis dying; this
    // variant never touches the Modal prop — it only presses buttons and
    // waits for the settle.
    const originalOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    const focusSpy = jest
      .spyOn(AccessibilityInfo, 'setAccessibilityFocus')
      .mockImplementation(() => undefined);
    try {
      const result = await renderScreen(<GuardrailsScreen />);
      await waitFor(() => expect(result.getByText('Production')).toBeTruthy(), { timeout: 5_000 });

      await fireEvent.press(result.getByLabelText('Delete Production'));
      await waitFor(() => expect(result.getByText('Delete Production?')).toBeTruthy());

      // Keep it: the synthesised completion runs Sheet's return-focus,
      // which on Android announces the invoker's label (the
      // `setAccessibilityFocus` stub is never called there).
      announceSpy.mockClear();
      focusSpy.mockClear();
      await fireEvent.press(result.getByLabelText('Keep it'));
      await waitFor(() => expect(result.queryByText('Delete Production?')).toBeNull());
      await waitFor(() => expect(announceSpy).toHaveBeenCalledWith('Delete Production'));
      expect(focusSpy).not.toHaveBeenCalled();

      // Successful delete: the invoker registration is pruned, so the
      // completion takes the screen-title fallback instead of announcing
      // the stale invoker label. That fallback is silent on Android by
      // design (`focusAccessibilityNode` no-ops there), so the pin is the
      // absence of any invoker announcement/focus after the slide settle.
      await fireEvent.press(result.getByLabelText('Delete Production'));
      await waitFor(() => expect(result.getByText('Delete Production?')).toBeTruthy());
      announceSpy.mockClear();
      focusSpy.mockClear();
      await fireEvent.press(result.getByText('Delete permanently'));
      await waitFor(() => expect(result.queryByText('Delete Production?')).toBeNull());
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 450));
      });
      expect(announceSpy).not.toHaveBeenCalledWith('Delete Production');
      expect(focusSpy).not.toHaveBeenCalled();
    } finally {
      announceSpy.mockRestore();
      focusSpy.mockRestore();
      Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    }
  });

  it('returns focus to the Edit invoker when the editor dismisses (#24)', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'setAccessibilityFocus')
      .mockImplementation(() => undefined);
    try {
      const result = await openEditor();
      // Capture the presenting Modal's onDismiss (Sheet.test pattern): the
      // edit sheet is the one presented while the editor is open.
      type TreeNode = { props?: Record<string, unknown>; children?: unknown[] };
      const holder: { node: TreeNode | null } = { node: null };
      const walk = (node: unknown): void => {
        if (!node || typeof node !== 'object' || holder.node) return;
        const current = node as TreeNode;
        if (
          current.props?.visible === true &&
          typeof current.props?.onDismiss === 'function' &&
          'animationType' in (current.props ?? {})
        ) {
          holder.node = current;
          return;
        }
        (Array.isArray(current.children) ? current.children : []).forEach(walk);
      };
      walk(result.root);
      expect(holder.node).toBeTruthy();
      const fireDismiss = holder.node!.props!.onDismiss as () => void;

      await fireEvent.press(result.getByText('Cancel'));
      spy.mockClear();
      await act(async () => {
        fireDismiss();
      });
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe('round-8: sheets, picker flags, windows, refresh and copy', () => {
  it('keeps keyboard dismissal off while an expanded picker is open, and restores it when the card collapses (#1/#12)', async () => {
    givenApi({
      fetchApiKeys: [{ hash: 'k1', name: 'Alpha', label: null }],
    });
    const result = await showAssignments();
    const list = () => result.getByTestId('guardrails-list');
    expect(list().props.keyboardDismissMode).toBe('on-drag');

    await fireEvent.press(result.getByText('Assign keys'));
    await waitFor(() => expect(result.getByText('Alpha')).toBeTruthy(), { timeout: 5_000 });
    // Typing in the picker search: dragging the list must not dismiss the
    // keyboard and drop focus mid-search.
    expect(list().props.keyboardDismissMode).toBe('none');

    // Collapsing retains the open picker (by design) but unmounts its UI:
    // dismissal returns, or it would stay disabled for the screen's life.
    await fireEvent.press(result.getByText('Hide details'));
    expect(list().props.keyboardDismissMode).toBe('on-drag');
  });

  it('does not refetch the keys roster on pull-to-refresh for a collapsed card’s retained picker (#12)', async () => {
    givenApi({
      fetchApiKeys: [{ hash: 'k1', name: 'Alpha', label: null }],
    });
    const result = await showAssignments();
    await fireEvent.press(result.getByText('Assign keys'));
    await waitFor(() => expect(result.getByText('Alpha')).toBeTruthy(), { timeout: 5_000 });
    await fireEvent.press(result.getByText('Hide details'));

    // Unmask the picker gate: production joins the roster refetch only
    // when `anyExpandedKeysPickerOpen && secondaryStale(keysAccessorKey)`.
    // The roster was fetched seconds ago, so without backdating its
    // clock the stale conjunct alone yields "not called" and a regressed
    // picker gate would keep this test green. Backdated past the 5-minute
    // window, the stale conjunct is true and only the picker gate (the
    // card is collapsed) can hold the refetch back.
    backdateQueryClock(['keys', 'list-all', 'management', 1]);
    (mockedOpenrouter.fetchApiKeys as jest.Mock).mockClear();
    (mockedOpenrouter.fetchGuardrails as jest.Mock).mockClear();
    await pullToRefresh(result);
    expect(mockedOpenrouter.fetchGuardrails).toHaveBeenCalled();
    expect(mockedOpenrouter.fetchApiKeys).not.toHaveBeenCalled();
  });

  it('refetches the keys roster on pull-to-refresh while an expanded picker is open and stale (#12)', async () => {
    givenApi({
      fetchApiKeys: [{ hash: 'k1', name: 'Alpha', label: null }],
    });
    const result = await showAssignments();
    await fireEvent.press(result.getByText('Assign keys'));
    await waitFor(() => expect(result.getByText('Alpha')).toBeTruthy(), { timeout: 5_000 });

    // The expanded counterpart of the collapsed pin above: with the
    // picker open and the roster clock backdated stale, BOTH conjuncts
    // of the production gate are true, so the pull must re-walk the
    // roster — a gate regressed to always-false (either conjunct) fails
    // here where the collapsed pin alone could not catch it.
    backdateQueryClock(['keys', 'list-all', 'management', 1]);
    (mockedOpenrouter.fetchApiKeys as jest.Mock).mockClear();
    (mockedOpenrouter.fetchGuardrails as jest.Mock).mockClear();
    await pullToRefresh(result);
    expect(mockedOpenrouter.fetchGuardrails).toHaveBeenCalled();
    expect(mockedOpenrouter.fetchApiKeys).toHaveBeenCalled();
  });

  it('does not re-walk stale-gated secondary reads on a fresh pull-to-refresh (#10)', async () => {
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByText('Production')).toBeTruthy(), { timeout: 5_000 });
    // Let the secondary reads land so their cache clocks are fresh.
    await waitFor(() => expect(result.getByLabelText(/no assignments/)).toBeTruthy());

    (mockedOpenrouter.fetchGuardrails as jest.Mock).mockClear();
    (mockedOpenrouter.fetchAllKeyAssignments as jest.Mock).mockClear();
    (mockedOpenrouter.fetchAllMemberAssignments as jest.Mock).mockClear();
    (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockClear();
    const refreshControl = (
      result.getByTestId('guardrails-list').props as {
        refreshControl?: { props: { onRefresh?: () => void } };
      }
    ).refreshControl;
    await act(async () => {
      refreshControl?.props.onRefresh?.();
    });
    // The headline list is the explicit gesture: always refetched.
    await waitFor(() => expect(mockedOpenrouter.fetchGuardrails).toHaveBeenCalled());
    // Counts/workspaces were fetched seconds ago (5-minute staleTime):
    // the pull must not re-spend their account-wide walks.
    expect(mockedOpenrouter.fetchAllKeyAssignments).not.toHaveBeenCalled();
    expect(mockedOpenrouter.fetchAllMemberAssignments).not.toHaveBeenCalled();
    expect(mockedOpenrouter.fetchWorkspaces).not.toHaveBeenCalled();
  });

  it('refetches every stale-gated secondary read on pull-to-refresh once its cache clock is backdated (#10)', async () => {
    givenApi({
      fetchApiKeys: [{ hash: 'k1', name: 'Alpha', label: null }],
      fetchOrganizationMembers: [
        { id: 'user_2abc', first_name: 'Dana', last_name: 'Okafor', email: 'dana@example.com' },
      ],
    });
    const result = await showAssignments();
    await fireEvent.press(result.getByText('Assign keys'));
    await waitFor(() => expect(result.getByText('Alpha')).toBeTruthy(), { timeout: 5_000 });

    // Every secondary read production's refresh can join, by its exact
    // cache key: bulk counts, workspaces, both rosters (the keys roster
    // is picker-gated and the picker is open), and both per-guardrail
    // assignment walks for the expanded card.
    const secondaryKeys = [
      ['guardrailAssignmentCounts', 'management', 1],
      ['workspaces', 'management', 1],
      ['keys', 'list-all', 'management', 1],
      ['organization', 'members-all', 'management', 1],
      ['guardrails', 'g1', 'assignments', 'management', 1],
      ['guardrails', 'g1', 'assignments', 'management', 'members', 1],
    ] as const;
    const secondaryFetchers = [
      mockedOpenrouter.fetchAllKeyAssignments,
      mockedOpenrouter.fetchAllMemberAssignments,
      mockedOpenrouter.fetchWorkspaces,
      mockedOpenrouter.fetchApiKeys,
      mockedOpenrouter.fetchOrganizationMembers,
      mockedOpenrouter.fetchAllGuardrailKeyAssignments,
      mockedOpenrouter.fetchAllGuardrailMemberAssignments,
    ] as jest.Mock[];
    // Each read must have actually landed before either phase means
    // anything: a clock still at 0 is "never fetched", which the gate
    // treats as stale regardless of the test's intent.
    for (const key of secondaryKeys) {
      await waitFor(() => expect(harnessClient().getQueryState(key)?.status).toBe('success'), {
        timeout: 5_000,
      });
    }
    const clearFetchers = () => {
      (mockedOpenrouter.fetchGuardrails as jest.Mock).mockClear();
      for (const fetcher of secondaryFetchers) fetcher.mockClear();
    };

    // Fresh phase: every secondary gate holds — including the roster and
    // assignment gates the older fresh test (counts/workspaces only)
    // never asserted. A gate regressed to always-true fails here.
    clearFetchers();
    await pullToRefresh(result);
    expect(mockedOpenrouter.fetchGuardrails).toHaveBeenCalled();
    for (const fetcher of secondaryFetchers) expect(fetcher).not.toHaveBeenCalled();

    // Stale phase: backdate every secondary clock past its 5-minute
    // window (`setQueryData` cannot backdate; it stamps now). Now a
    // `secondaryStale` regressed to always-false — which passed both
    // refresh tests above — fails on every read it wrongly skips.
    for (const key of secondaryKeys) backdateQueryClock(key);
    clearFetchers();
    await pullToRefresh(result);
    expect(mockedOpenrouter.fetchGuardrails).toHaveBeenCalled();
    for (const fetcher of secondaryFetchers) expect(fetcher).toHaveBeenCalled();
  });

  it('restores refresh extras when a mutation writes the cache during a failing refresh (#13)', async () => {
    // The guardrails twin of the BYOK pin: the refresh verdict is judged
    // from the tracked refetch's own result, not the cache clock a
    // concurrent mutation write also advances.
    const second = { ...GUARDRAIL, id: 'g2', name: 'Staging policy' };
    let refreshPhase = false;
    const pendingRefresh: { reject?: (error: unknown) => void } = {};
    (mockedOpenrouter.fetchGuardrails as jest.Mock).mockImplementation(
      async (params?: { offset?: number }, signal?: AbortSignal) => {
        if (params?.offset) return { data: [second], totalCount: 2 };
        if (refreshPhase)
          return new Promise((_, reject) => {
            pendingRefresh.reject = reject;
            // A real fetch honours the abort signal, as in the BYOK pin.
            signal?.addEventListener?.('abort', () => reject(new Error('aborted')));
          });
        return { data: [GUARDRAIL], totalCount: 2 };
      }
    );
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByText('Load more guardrails')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more guardrails'));
    await waitFor(() => expect(result.getByText('Staging policy')).toBeTruthy());

    refreshPhase = true;
    const refreshControl = () =>
      result.getByTestId('guardrails-list').props.refreshControl as {
        props: { onRefresh: () => void; refreshing?: boolean };
      };
    await act(async () => {
      refreshControl().props.onRefresh();
    });
    await waitFor(() => expect(pendingRefresh.reject).toBeTruthy());

    // Rename through the real editor while the refresh fetch is still in
    // flight: the update mutation's onSuccess writes the list cache
    // (`setQueryData`), advancing its clock — the old cache-clock
    // verdict read that as "refresh landed" and dropped the extras.
    await fireEvent.press(result.getAllByText('Edit')[0] as never);
    const name = await waitFor(() => result.getByLabelText('Guardrail name'), {
      timeout: 5_000,
    });
    await userEvent.clear(name);
    await userEvent.type(name, 'Renamed during refresh');
    await fireEvent.press(result.getByText('Save changes'));
    await waitFor(() => expect(result.getByText('Renamed during refresh')).toBeTruthy());

    await act(async () => {
      pendingRefresh.reject?.(
        new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
      );
    });
    await waitFor(() => expect(refreshControl().props.refreshing).toBe(false));
    // The refetch itself failed, so the loaded extras survive despite
    // the mutation's cache write during the window.
    expect(result.getByText('Staging policy')).toBeTruthy();
    expect(result.getByText('Renamed during refresh')).toBeTruthy();
  });

  it('keeps one Stack.Screen options identity across renders (#7)', async () => {
    // The expo-router stub's Screen renders null and records nothing, so
    // patch the (shared mock) component for this test only and record the
    // options objects it receives: an inline literal would mint a fresh
    // identity per render, re-dispatching navigation.setOptions each time.
    const stack = Stack as unknown as {
      Screen: (props: { options?: unknown }) => null;
    };
    const recorded: unknown[] = [];
    const originalScreen = stack.Screen;
    function RecordingScreen(props: { options?: unknown }) {
      recorded.push(props.options);
      return null;
    }
    stack.Screen = RecordingScreen;
    const guardrailOptions = () =>
      recorded.filter(
        (options) => (options as { title?: string } | undefined)?.title === 'Guardrails'
      );
    try {
      const result = await renderScreen(<GuardrailsScreen />);
      await waitFor(() => expect(result.getByText('Production')).toBeTruthy(), { timeout: 5_000 });
      const before = guardrailOptions();
      expect(before.length).toBeGreaterThan(0);
      await fireEvent.press(result.getByText('Show details'));
      await waitFor(() => expect(result.getByText('Hide details')).toBeTruthy());
      expect(guardrailOptions().some((options) => before.includes(options))).toBe(true);
    } finally {
      stack.Screen = originalScreen;
    }
  });

  it('names an unnamed assigned/candidate key "Unnamed key", never its hash (#4)', async () => {
    givenApi({
      fetchAllGuardrailKeyAssignments: {
        data: [
          {
            id: 'a1',
            guardrail_id: 'g1',
            key_hash: 'longassignedhash123',
            key_name: null,
            key_label: null,
            assigned_by: null,
            created_at: null,
          },
        ],
        totalCount: 1,
      },
      fetchApiKeys: [{ hash: 'candidatehash999', name: null, label: null }],
    });
    const result = await showAssignments();
    await waitFor(() => expect(result.getByText('Unnamed key')).toBeTruthy(), { timeout: 5_000 });
    expect(result.queryByText('longassignedhash123')).toBeNull();

    await fireEvent.press(result.getByText('Assign keys'));
    await waitFor(() => expect(result.getAllByText('Unnamed key').length).toBeGreaterThan(1), {
      timeout: 5_000,
    });
    expect(result.queryByText('candidatehash999')).toBeNull();
  });

  it('joins exclusions with a separator, and suppresses them on an empty allow-list (#5)', async () => {
    givenApi({
      fetchGuardrails: {
        data: [{ ...GUARDRAIL, allowed_models: ['a', 'b', 'c', 'd'], ignored_models: ['x'] }],
        totalCount: 1,
      },
    });
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByText('Production')).toBeTruthy(), { timeout: 5_000 });
    await fireEvent.press(result.getByText('Show details'));
    await waitFor(() => expect(result.getByText('a, b, c, and 1 more · Excluded: x')).toBeTruthy());
    expect(result.getByLabelText(/Models, a, b, c, d · Excluded: x/)).toBeTruthy();
  });

  it('states no exclusions when the allow-list permits nothing (#5)', async () => {
    givenApi({
      fetchGuardrails: {
        data: [{ ...GUARDRAIL, allowed_models: [], ignored_models: ['x'] }],
        totalCount: 1,
      },
    });
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByText('Production')).toBeTruthy(), { timeout: 5_000 });
    await fireEvent.press(result.getByText('Show details'));
    await waitFor(() => expect(result.getByText('Empty — nothing permitted.')).toBeTruthy());
    expect(result.queryByText(/Excluded/)).toBeNull();
  });

  it('omits the Created line when the server reports no creation date (#6)', async () => {
    givenApi({
      fetchGuardrails: { data: [{ ...GUARDRAIL, created_at: null }], totalCount: 1 },
    });
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByText('Production')).toBeTruthy(), { timeout: 5_000 });
    expect(result.queryByText('Created —')).toBeNull();
    expect(result.queryAllByText(/Created /)).toHaveLength(0);
  });

  it('states the editor subtitle without claiming governed subjects exist (#3)', async () => {
    const result = await openEditor();
    expect(
      result.getByText(
        'Saved changes apply on OpenRouter to any keys or members this guardrail governs'
      )
    ).toBeTruthy();
    expect(
      result.queryByText('Changes apply to every key and member this guardrail governs')
    ).toBeNull();
  });

  it('shows the workspace id fragment only while the workspace name is unresolved (#2)', async () => {
    givenApi({
      fetchGuardrails: {
        data: [{ ...GUARDRAIL, workspace_id: 'w1abcd1234567890' }],
        totalCount: 1,
      },
      fetchWorkspaces: [
        { id: 'w1abcd1234567890', name: 'Team workspace', default_guardrail_id: null },
      ],
    });
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByText('Production')).toBeTruthy(), { timeout: 5_000 });
    await waitFor(() => expect(result.getByText('Team workspace')).toBeTruthy());
    expect(result.queryByText('w1abcd12')).toBeNull();
  });

  it('shows the workspace id fragment beside "Unknown workspace" (#2)', async () => {
    givenApi({
      fetchGuardrails: {
        data: [{ ...GUARDRAIL, workspace_id: 'w1abcd1234567890' }],
        totalCount: 1,
      },
      fetchWorkspaces: [],
    });
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByText('Production')).toBeTruthy(), { timeout: 5_000 });
    await waitFor(() => expect(result.getByText('Unknown workspace')).toBeTruthy());
    expect(result.getByText('w1abcd12')).toBeTruthy();
  });

  it('caps the candidate window and says to refine the search beyond it (#9)', async () => {
    givenApi({
      fetchApiKeys: Array.from({ length: 130 }, (_, i) => ({
        hash: `hash${i}`,
        name: `Key ${i}`,
        label: null,
      })),
    });
    const result = await showAssignments();
    await fireEvent.press(result.getByText('Assign keys'));
    await waitFor(() => expect(result.getByText('Key 0')).toBeTruthy(), { timeout: 5_000 });

    for (const more of [110, 90, 70, 50]) {
      await fireEvent.press(result.getByText(new RegExp(`Show more keys \\(${more} more\\)`)));
    }
    await waitFor(() => expect(result.getByText('30 more — refine search.')).toBeTruthy());
    expect(result.queryByText(/Show more keys/)).toBeNull();
    expect(result.getByText('Key 99')).toBeTruthy();
    expect(result.queryByText('Key 100')).toBeNull();
  });

  it('resets the candidate window on collapse so re-expand does not remount it whole (#9)', async () => {
    givenApi({
      fetchApiKeys: Array.from({ length: 50 }, (_, i) => ({
        hash: `hash${i}`,
        name: `Key ${i}`,
        label: null,
      })),
    });
    const result = await showAssignments();
    await fireEvent.press(result.getByText('Assign keys'));
    await waitFor(() => expect(result.getByText('Key 0')).toBeTruthy(), { timeout: 5_000 });
    await fireEvent.press(result.getByText(/Show more keys \(30 more\)/));
    await waitFor(() => expect(result.getByText('Key 39')).toBeTruthy());
    expect(result.queryByText('Key 40')).toBeNull();

    await fireEvent.press(result.getByText('Hide details'));
    await fireEvent.press(result.getByText('Show details'));
    // Picker (and search/selection) retained, window back to the first page.
    await waitFor(() => expect(result.getByText('Key 19')).toBeTruthy(), { timeout: 5_000 });
    expect(result.queryByText('Key 39')).toBeNull();
  });
});

describe('round-9: honest totals, cap label, picker back, assigned search', () => {
  it('presents a null server total as shown rows, never as the account total (#5)', async () => {
    givenApi({ fetchGuardrails: { data: [GUARDRAIL], totalCount: null } });
    const result = await renderScreen(<GuardrailsScreen />);
    await waitFor(() => expect(result.getByText('Production')).toBeTruthy(), { timeout: 5_000 });
    expect(result.getByText('Guardrails shown')).toBeTruthy();
    expect(result.queryByText('All guardrails')).toBeNull();
    expect(result.getByText(/1 shown/)).toBeTruthy();
    expect(result.getByText(/with ZDR on for at least one provider of those shown/)).toBeTruthy();
    // No invented page-full Load more: neither fetch sends a limit.
    expect(result.queryByText('Load more guardrails')).toBeNull();
  });

  it('agrees the BYOK row with the header on a negative stored cap (#7)', async () => {
    givenApi({
      fetchGuardrails: {
        data: [{ ...GUARDRAIL, limit_usd: -5, reset_interval: 'daily' }],
        totalCount: 1,
      },
    });
    const result = await showAssignments();
    // Header value and the expanded BYOK row both read 'Cap unavailable';
    // the row must not claim 'No cap set' on the same card.
    await waitFor(() =>
      expect(result.getAllByText('Cap unavailable').length).toBeGreaterThanOrEqual(2)
    );
    expect(result.queryByText('No cap set')).toBeNull();
  });

  it('explains the missing Assign control when the account has no keys (#8)', async () => {
    const result = await showAssignments();
    await fireEvent.press(result.getByText('Assign keys'));
    await waitFor(() => expect(result.getByLabelText('Search keys')).toBeTruthy(), {
      timeout: 5_000,
    });
    await fireEvent.press(result.getByText('Cancel'));
    await waitFor(() =>
      expect(
        result.getByText('The account has no keys, so there is nothing to assign.')
      ).toBeTruthy()
    );
    expect(result.queryByText('Assign keys')).toBeNull();
  });

  it('names section headings by their guardrail for rotor navigation (#12)', async () => {
    const result = await showAssignments();
    await waitFor(() => expect(result.getByLabelText('Keys for Production')).toBeTruthy());
    expect(result.getByLabelText('Members for Production')).toBeTruthy();
  });

  it('searches past the assigned-row cap so subject 101 can be removed (#14)', async () => {
    givenApi({
      fetchAllGuardrailKeyAssignments: {
        data: Array.from({ length: 105 }, (_, i) => ({
          id: `a${i}`,
          guardrail_id: 'g1',
          key_hash: `keyhash${i}`,
          key_name: `Key ${i}`,
          key_label: null,
          assigned_by: null,
          created_at: null,
        })),
        totalCount: 105,
      },
    });
    const result = await showAssignments();
    await waitFor(() => expect(result.getByText('Key 0')).toBeTruthy(), { timeout: 5_000 });
    for (let page = 0; page < 4; page += 1) {
      await fireEvent.press(result.getByText(/Show more assigned keys/));
    }
    await waitFor(() => expect(result.getByText('Key 99')).toBeTruthy());
    expect(result.queryByText('Key 100')).toBeNull();
    expect(result.getByText(/5 more assigned — showing the first 100/)).toBeTruthy();

    const search = result.getByLabelText('Search assigned keys');
    await fireEvent.changeText(search, 'Key 104');
    await waitFor(() => expect(result.getByText('Key 104')).toBeTruthy());
    await fireEvent.press(result.getByTestId('unassign-keyhash104'));
    await fireEvent.press(result.getByTestId('confirm-unassign-keyhash104'));
    await waitFor(() =>
      expect(mockedOpenrouter.unassignKeysFromGuardrail).toHaveBeenCalledWith(
        'g1',
        ['keyhash104'],
        expect.anything()
      )
    );
  });

  it('closes the assignment picker on hardware back instead of navigating away (#13)', async () => {
    givenApi({
      fetchApiKeys: [{ hash: 'k1', name: 'Alpha', label: null }],
    });
    const result = await showAssignments();
    const addSpy = jest.spyOn(BackHandler, 'addEventListener');
    try {
      await fireEvent.press(result.getByText('Assign keys'));
      await waitFor(() => expect(result.getByText('Alpha')).toBeTruthy(), { timeout: 5_000 });
      expect(result.getByLabelText('Search keys')).toBeTruthy();
      expect(addSpy).toHaveBeenCalledWith('hardwareBackPress', expect.any(Function));
      const handler = nth(addSpy.mock.calls, addSpy.mock.calls.length - 1)[1] as () => boolean;
      let consumed = false;
      await act(async () => {
        consumed = handler();
      });
      expect(consumed).toBe(true);
      await waitFor(() => expect(result.queryByLabelText('Search keys')).toBeNull());
      expect(result.getByText('Assign keys')).toBeTruthy();
    } finally {
      addSpy.mockRestore();
    }
  });

  it('raises the subtitle line budget for a full three-entry preview (#2)', async () => {
    const models = [
      'alpha-provider-model-one-extra-long',
      'beta-provider-model-two-extra-long',
      'gamma-provider-model-three-long',
    ];
    givenApi({
      fetchGuardrails: {
        data: [{ ...GUARDRAIL, allowed_models: models, ignored_models: [] }],
        totalCount: 1,
      },
    });
    const result = await showAssignments();
    const joined = models.join(', ');
    await waitFor(() => expect(result.getByText(joined)).toBeTruthy(), { timeout: 5_000 });
    expect(
      (result.getByText(joined).props as { numberOfLines?: number }).numberOfLines
    ).toBeGreaterThan(2);
  });

  it('labels the cap amount visibly and reserves both caption slots while typing (#0/#1)', async () => {
    const result = await openEditor();
    await fireEvent.press(result.getByText('Cap it'));
    // The amount field carries a VISIBLE label (voice-control label-in-name),
    // not only an accessibilityLabel — getByText matches only rendered text.
    expect(result.getByText('Cap amount (USD)', { includeHiddenElements: true })).toBeTruthy();
    // Choosing Cap it with an empty amount shows the error in the field's
    // caption slot right away (the touched-on-mode behaviour the cap-error
    // test above pins); the one-line hint is the slot's other occupant.
    expect(
      result.getByText('Enter a cap above $0, or choose No limit.', {
        includeHiddenElements: true,
      })
    ).toBeTruthy();
    expect(
      result.queryByText('Rejected once the cap is reached.', {
        includeHiddenElements: true,
      })
    ).toBeNull();
    const cap = result.getByLabelText('Cap amount (USD)');
    await userEvent.type(cap, '25');
    // A valid amount swaps the hint into the same slot: TextField captures
    // the mounted hint's height as the slot's reserve, so a later error
    // re-mounts into reserved space instead of shoving the reset picker
    // down. Without any hint the reserve could never capture (#1).
    await waitFor(() =>
      expect(
        result.getByText('Rejected once the cap is reached.', {
          includeHiddenElements: true,
        })
      ).toBeTruthy()
    );
    const echo = result.getByText('= $25.00');
    // The parsed echo rides an always-mounted footer at caption height, so
    // the first valid digit does not grow the field by a line.
    const echoStyle = echo.props.style as
      { minHeight?: number } | ({ minHeight?: number } | null | undefined)[];
    const minHeight = Array.isArray(echoStyle)
      ? echoStyle.reduce<number | undefined>((acc, entry) => entry?.minHeight ?? acc, undefined)
      : echoStyle.minHeight;
    expect(minHeight).toBeGreaterThan(0);
    // Clearing the amount swaps the error into the hint's reserved slot:
    // the error renders and the hint leaves (same TextField slot).
    await userEvent.clear(cap);
    await waitFor(() =>
      expect(
        result.getByText('Enter a cap above $0, or choose No limit.', {
          includeHiddenElements: true,
        })
      ).toBeTruthy()
    );
    expect(
      result.queryByText('Rejected once the cap is reached.', {
        includeHiddenElements: true,
      })
    ).toBeNull();
  });

  it('disables the members retry while the roster refetches, not only while paused (#10)', async () => {
    // The members assignments read has failed (so the section's
    // PartialNotice shows its retry) while the members ROSTER is still in
    // flight: online, fetching, fetchStatus 'fetching' — not paused. The
    // card shell wired membersRosterBusy to the PAUSED flag (round 7), so
    // this window rendered the retry enabled and a tap restarted the
    // account-wide roster walk mid-flight; the keys twin was wired right.
    givenApiFailure('fetchAllGuardrailMemberAssignments', new Error('offline'));
    (mockedOpenrouter.fetchAllOrganizationMembers as jest.Mock).mockImplementation(
      () => new Promise(() => {})
    );
    const result = await showAssignments();
    await waitFor(() => expect(result.getByText(/member list failed to load/i)).toBeTruthy(), {
      timeout: 5_000,
    });
    const retry = result.getByLabelText(/member list failed to load — Retry/i);
    expect(retry.props.accessibilityState).toMatchObject({ disabled: true });
  });
});
