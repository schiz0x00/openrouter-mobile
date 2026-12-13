/**
 * Workspaces screen — the spend caps.
 *
 * The behaviour defended here is the cap *editor*, because it is the one place
 * this app writes a containment control and every failure mode here is silent:
 *
 *   - "Remove cap" must call `DELETE /budgets/{interval}`. It used to call
 *     `PUT limit_usd: 0`, which the route documents as invalid ("must be
 *     greater than 0") — so the button labelled "Remove cap" left the cap
 *     exactly where it was.
 *   - Setting a cap must call the `PUT`, and must not be able to send 0: `$0`
 *     is the value the route refuses, so the field rejects it and points at
 *     Remove cap instead.
 *   - A *lifetime* budget (`reset_interval: null`) is real and read-only. Its
 *     row must not offer an editor, because the `PUT` cannot address it — and
 *     it counts as a cap everywhere: a lifetime-only workspace is never
 *     described as having no cap.
 *   - `limit_usd: 0` on the way back must read as "no cap", not as "$0.00",
 *     which reads as a cap that has been hit.
 *   - Cards rest collapsed and fetch budgets only on first expand; before
 *     that read the header says "Caps not read" rather than guessing, and
 *     while it is in flight or failed it must not answer "No caps" either.
 *   - The editor lives in a `Sheet`: its errors render inside the sheet,
 *     Cancel/Keep-cap are disabled while a write is pending, a dirty amount
 *     asks before it is discarded, and Remove cap does not exist at all
 *     when there is no cap to remove.
 *   - When the server-reported total runs past the page held, a shortfall
 *     notice says so and the counts are labelled "of those shown"; a null
 *     total asserts nothing.
 *   - a field that cannot be parsed as an amount must say so, because the Save
 *     button beside it is disabled and a disabled button explains nothing.
 *   - a failed removal must not be rendered above the *next* interval's editor;
 *     the mutation objects outlive the editor that shows their errors.
 *
 * The list itself is rendered from the per-workspace budgets query, so these
 * tests also cover the envelope that query parses — a route that answers
 * `{ data: [...] }` and a schema that once expected a bare array.
 */

import { act, fireEvent, userEvent } from '@testing-library/react-native';
import React from 'react';
import { Platform } from 'react-native';

import WorkspacesScreen from '../workspaces';
import { ApiError } from '../../lib/api/errors';
import { clearAllLocalData } from '../../lib/storage/clearAll';
import {
  givenApi,
  givenApiFailure,
  givenCredential,
  mockedOpenrouter,
  renderScreen,
  resetApi,
  routerMock,
  waitFor,
} from '../../testing/screen';

const WORKSPACE = {
  id: 'w1',
  name: 'Production',
  slug: 'production',
  include_byok_in_budgets: true,
  is_observability_io_logging_enabled: true,
  io_logging_sampling_rate: 1,
  created_at: '2026-01-02T00:00:00.000Z',
  updated_at: '2026-02-03T00:00:00.000Z',
};

const MONTHLY_CAP = {
  id: 'b1',
  workspace_id: 'w1',
  limit_usd: 500,
  reset_interval: 'monthly' as const,
  created_at: '2026-01-02T00:00:00.000Z',
  updated_at: '2026-01-02T00:00:00.000Z',
};

beforeEach(() => {
  resetApi();
  givenApi({
    fetchWorkspaces: [WORKSPACE],
    fetchWorkspaceBudgets: [],
  });
});

/** Expands the (only) workspace card, which rests collapsed. */
async function expandCard(result: Awaited<ReturnType<typeof renderScreen>>, workspaceId = 'w1') {
  await waitFor(() => result.getByTestId(`workspace-expand-${workspaceId}`));
  await fireEvent.press(result.getByTestId(`workspace-expand-${workspaceId}`));
}

/** Opens the Sheet editor for one interval row. */
async function openEditor(rowLabel: string) {
  const result = await renderScreen(<WorkspacesScreen />);
  await expandCard(result);
  const row = await waitFor(() => result.getByTestId(`budget-${rowLabel.toLowerCase()}`));
  // The row, not the title text: `ListRow` puts its press handler and its
  // accessibility label on the container.
  await fireEvent.press(row);
  // The Sheet replaces the row in the same commit, so this is a render
  // boundary rather than a network one — but it is still a render, and
  // asserting before it lands is a race the test would lose intermittently.
  await waitFor(() =>
    expect(result.getByTestId(`budget-input-${rowLabel.toLowerCase()}`)).toBeTruthy()
  );
  return result;
}

describe('a workspace with a monthly cap', () => {
  it('renders the cap the server reported', async () => {
    givenApi({ fetchWorkspaceBudgets: [MONTHLY_CAP] });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() => expect(result.getByText('$500.00')).toBeTruthy());
  });

  it('says the spend against the cap is not shown, rather than implying a percentage', async () => {
    givenApi({ fetchWorkspaceBudgets: [MONTHLY_CAP] });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    // The budgets route returns the cap and nothing else, so any percentage
    // here would be a number the app does not have.
    await waitFor(() => expect(result.getByText(/Spend not shown/)).toBeTruthy());
  });
});

describe('collapsed cards', () => {
  it('rest collapsed, fetch budgets only on expand, and keep the read after collapsing again', async () => {
    givenApi({ fetchWorkspaceBudgets: [MONTHLY_CAP] });
    const result = await renderScreen(<WorkspacesScreen />);

    // Collapsed: no budgets request spent, no rows or flags mounted, and no
    // in-body duplicate of the stack title.
    await waitFor(() => expect(result.getByTestId('workspace-expand-w1')).toBeTruthy());
    expect(mockedOpenrouter.fetchWorkspaceBudgets).not.toHaveBeenCalled();
    expect(result.queryByTestId('budget-monthly')).toBeNull();
    expect(result.queryByText('BYOK spend in budgets')).toBeNull();
    expect(result.queryByText('Workspaces')).toBeNull();
    expect(result.getByText('Caps not read')).toBeTruthy();

    await expandCard(result);
    await waitFor(() => expect(result.getByTestId('budget-monthly')).toBeTruthy());
    expect(mockedOpenrouter.fetchWorkspaceBudgets).toHaveBeenCalledTimes(1);
    expect(result.getByText('1 capped')).toBeTruthy();

    // Collapsing hides the body but keeps the read: the header still knows,
    // and no second request is spent on re-expand.
    await expandCard(result);
    await waitFor(() => expect(result.queryByTestId('budget-monthly')).toBeNull());
    expect(mockedOpenrouter.fetchWorkspaceBudgets).toHaveBeenCalledTimes(1);
    expect(result.getByText('1 capped')).toBeTruthy();
  });
});

describe('a workspace with only a lifetime cap', () => {
  it('is described as capped, never as having no cap', async () => {
    // A lifetime budget never refills, but it is still the containment
    // control on this workspace. Counting only resetting intervals made the
    // header say "No caps" over its own lifetime row.
    givenApi({
      fetchWorkspaceBudgets: [{ ...MONTHLY_CAP, reset_interval: null, limit_usd: 5000 }],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);

    await waitFor(() => expect(result.getByText('1 capped · incl. lifetime')).toBeTruthy());
    expect(result.queryByText('No caps')).toBeNull();
    expect(result.queryByText(/No cap is set on this workspace/)).toBeNull();
    expect(result.getByText(/reports the cap, not the spend against it/)).toBeTruthy();
    expect(result.getByText('$5K')).toBeTruthy();
  });
});

describe('clearing a cap', () => {
  it('calls DELETE on the budget route, never a PUT of zero', async () => {
    // The load-bearing assertion. `PUT limit_usd: 0` is a request the route
    // documents as invalid, so the control that says it removes a cap would
    // have left the cap in place.
    givenApi({ fetchWorkspaceBudgets: [MONTHLY_CAP] });
    const result = await openEditor('Monthly');

    await fireEvent.press(result.getByTestId('budget-request-clear-monthly'));
    await waitFor(() => expect(result.getByTestId('budget-clear-monthly')).toBeTruthy());
    await fireEvent.press(result.getByTestId('budget-clear-monthly'));

    await waitFor(() => {
      expect(mockedOpenrouter.deleteWorkspaceBudget).toHaveBeenCalledWith('w1', 'monthly');
    });
    expect(mockedOpenrouter.upsertWorkspaceBudget).not.toHaveBeenCalled();
  });

  it('does not offer Remove cap at all when there is no cap to remove', async () => {
    // A disabled destructive button over an absent cap reads as a broken
    // control; the button simply is not there.
    const result = await openEditor('Monthly');
    expect(result.queryByTestId('budget-request-clear-monthly')).toBeNull();
  });

  it('does not offer the editor for a lifetime budget', async () => {
    // `reset_interval: null` is a real budget, and `PUT` cannot address it, so
    // an editor for it would be a control that cannot work.
    givenApi({
      fetchWorkspaceBudgets: [{ ...MONTHLY_CAP, reset_interval: null, limit_usd: 5000 }],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    const row = await waitFor(() => result.getByTestId('budget-lifetime'));
    // The reason is carried in the row's accessibility hint rather than as
    // visible text, so the observable is the row being disabled — a row that
    // could be opened would hand the user an editor the route cannot honour.
    expect(row.props.accessibilityState).toMatchObject({ disabled: true });
    expect(result.queryByTestId('budget-input-lifetime')).toBeNull();
  });
});

describe('setting a cap', () => {
  it('PUTs the amount the user typed', async () => {
    const result = await openEditor('Monthly');
    const field = result.getByTestId('budget-input-monthly');
    await userEvent.clear(field);
    await userEvent.type(field, '250');
    await fireEvent.press(result.getByTestId('budget-save-monthly'));

    await waitFor(() => {
      expect(mockedOpenrouter.upsertWorkspaceBudget).toHaveBeenCalledWith('w1', 'monthly', 250);
    });
  });

  it('refuses zero, because the route does', async () => {
    // `$0` is the value `PUT` rejects, so accepting it here would only move
    // the failure from a clear message to a server error.
    const result = await openEditor('Monthly');
    const field = result.getByTestId('budget-input-monthly');
    await userEvent.clear(field);
    await userEvent.type(field, '0');

    await waitFor(() => expect(result.getByText(/A cap has to be above \$0\./)).toBeTruthy());
    expect(mockedOpenrouter.upsertWorkspaceBudget).not.toHaveBeenCalled();
  });

  it('shows a failed save inside the sheet and rolls the row back', async () => {
    // The error used to vanish with the editor that rendered it. Now the
    // sheet stays open on failure, the error is in it, and the optimistic
    // patch is rolled back so the row behind still shows the old cap.
    givenApi({ fetchWorkspaceBudgets: [MONTHLY_CAP] });
    givenApiFailure(
      'upsertWorkspaceBudget',
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    const result = await openEditor('Monthly');
    const field = result.getByTestId('budget-input-monthly');
    await userEvent.clear(field);
    await userEvent.type(field, '250');
    await fireEvent.press(result.getByTestId('budget-save-monthly'));

    await waitFor(() =>
      expect(result.getByText('OpenRouter returned a server error.')).toBeTruthy()
    );
    expect(result.getByTestId('budget-input-monthly')).toBeTruthy();

    await fireEvent.press(result.getByTestId('budget-cancel-monthly'));
    await waitFor(() => expect(result.getByText(/Discard changes\?/)).toBeTruthy());
    await fireEvent.press(result.getByTestId('budget-discard-monthly'));
    await waitFor(() => expect(result.getByText('$500.00')).toBeTruthy());
  });

  it('disables Cancel while the save is in flight', async () => {
    // Cancelling mid-flight used to unmount the only place the mutation
    // error rendered, so a failed save the user tried to abandon vanished.
    const deferred: { resolve?: (value: unknown) => void } = {};
    (mockedOpenrouter.upsertWorkspaceBudget as jest.Mock).mockImplementation(
      () =>
        new Promise((resolve) => {
          deferred.resolve = resolve;
        })
    );
    const result = await openEditor('Monthly');
    const field = result.getByTestId('budget-input-monthly');
    await userEvent.clear(field);
    await userEvent.type(field, '250');
    await fireEvent.press(result.getByTestId('budget-save-monthly'));

    await waitFor(() =>
      expect(result.getByLabelText('Cancel').props.accessibilityState).toMatchObject({
        disabled: true,
      })
    );

    deferred.resolve?.({ ...MONTHLY_CAP, limit_usd: 250 });
  });

  it('disables Keep cap while the removal is in flight', async () => {
    const deferred: { resolve?: (value: unknown) => void } = {};
    (mockedOpenrouter.deleteWorkspaceBudget as jest.Mock).mockImplementation(
      () =>
        new Promise((resolve) => {
          deferred.resolve = resolve;
        })
    );
    givenApi({ fetchWorkspaceBudgets: [MONTHLY_CAP] });
    const result = await openEditor('Monthly');
    await fireEvent.press(result.getByTestId('budget-request-clear-monthly'));
    await waitFor(() => expect(result.getByTestId('budget-clear-monthly')).toBeTruthy());
    await fireEvent.press(result.getByTestId('budget-clear-monthly'));

    await waitFor(() =>
      expect(result.getByLabelText('Keep cap').props.accessibilityState).toMatchObject({
        disabled: true,
      })
    );

    deferred.resolve?.(undefined);
  });

  it('asks before discarding a typed amount, and cancelling the prompt keeps editing', async () => {
    const result = await openEditor('Monthly');
    const field = result.getByTestId('budget-input-monthly');
    await userEvent.type(field, '250');

    await fireEvent.press(result.getByTestId('budget-cancel-monthly'));
    await waitFor(() => expect(result.getByText(/Discard changes\?/)).toBeTruthy());
    // The prompt replaces the form while it is up; the typed amount behind
    // it is untouched, as the Keep-editing assertion below proves.
    expect(result.queryByTestId('budget-input-monthly')).toBeNull();

    await fireEvent.press(result.getByTestId('budget-keep-editing-monthly'));
    await waitFor(() => expect(result.queryByText(/Discard changes\?/)).toBeNull());
    expect(result.getByTestId('budget-input-monthly').props.value).toBe('250');

    await fireEvent.press(result.getByTestId('budget-cancel-monthly'));
    await waitFor(() => expect(result.getByText(/Discard changes\?/)).toBeTruthy());
    await fireEvent.press(result.getByTestId('budget-discard-monthly'));
    await waitFor(() => expect(result.queryByTestId('budget-input-monthly')).toBeNull());
  });
});

describe('a wipe landing while a budget save is in flight', () => {
  it('does not roll the pre-wipe rows back into the cache when the save then fails', async () => {
    // The optimistic patch/rollback here is screen-level, outside the
    // mutation hooks' wipe guard — so it captures the generation itself. A
    // save still in flight when `clearAllLocalData` bumps the generation
    // (the harness owns the client, so the wipe is called without one: the
    // generation bump is synchronous either way, and is the guard under
    // test) must not write the pre-wipe rows back on failure — that is the
    // resurrection the wipe exists to prevent, through the one write path
    // the hook guard does not cover.
    givenApi({ fetchWorkspaceBudgets: [MONTHLY_CAP] });
    let rejectSave: ((error: unknown) => void) | undefined;
    (mockedOpenrouter.upsertWorkspaceBudget as jest.Mock).mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectSave = reject;
        })
    );
    const result = await openEditor('Monthly');
    const field = result.getByTestId('budget-input-monthly');
    await userEvent.clear(field);
    await userEvent.type(field, '250');
    await fireEvent.press(result.getByTestId('budget-save-monthly'));
    await waitFor(() =>
      expect(mockedOpenrouter.upsertWorkspaceBudget).toHaveBeenCalledWith('w1', 'monthly', 250)
    );

    await clearAllLocalData();
    rejectSave?.(new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' }));
    await waitFor(() =>
      expect(result.getByText('OpenRouter returned a server error.')).toBeTruthy()
    );

    // No discard prompt here, unlike the un-wiped failed-save flow: the
    // editor seeds its "original" amount from the cached row, and the
    // guarded rollback never restored that row — so the typed $250 now
    // matches the seed and Cancel simply closes.
    await fireEvent.press(result.getByTestId('budget-cancel-monthly'));
    await waitFor(() => expect(result.queryByTestId('budget-input-monthly')).toBeNull());

    // The rollback was superseded by the wipe, so the cache was NOT restored
    // to the pre-wipe $500.00 rows: the optimistic $250.00 patch is what
    // remains (in the real flow the wipe's own cache clear has emptied it —
    // either way, nothing pre-wipe was written back).
    await waitFor(() => expect(result.getByText('$250.00')).toBeTruthy());
    expect(result.queryByText('$500.00')).toBeNull();
  });
});

describe('a zero cap reported by the server', () => {
  it('reads as no cap, not as a cap that has been hit', async () => {
    // `$0.00` would be the most expensive possible misreading of a cleared
    // budget on a containment screen.
    givenApi({ fetchWorkspaceBudgets: [{ ...MONTHLY_CAP, limit_usd: 0 }] });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    // Every uncapped interval reads "No limit", so this asserts on the count
    // rather than a single match — and on the *absence* of a zero-dollar cap,
    // which is the specific misreading being defended.
    await waitFor(() => expect(result.getAllByText('No limit')).toHaveLength(3));
    expect(result.queryByText('$0.00')).toBeNull();
  });
});

/**
 * "No caps" is the strongest claim this card can make: it says nothing here
 * constrains the workspace's spend. It is only true once a read has said so,
 * and the card used to make it while the budgets request was still in flight —
 * and permanently after that request failed. The caps read is per workspace and
 * separate from the list read, so both states are reachable on a normal cold
 * start, which is exactly when a reader is deciding whether to trust the screen.
 */
describe('a workspace whose caps have not been read', () => {
  it('says the read has not happened, then that it is in flight, instead of answering "No caps"', async () => {
    const deferred: { resolve?: (value: unknown) => void } = {};
    (mockedOpenrouter.fetchWorkspaceBudgets as jest.Mock).mockImplementation(
      () =>
        new Promise((resolve) => {
          deferred.resolve = resolve;
        })
    );

    const result = await renderScreen(<WorkspacesScreen />);
    await waitFor(() => expect(result.getByText('Caps not read')).toBeTruthy());
    expect(mockedOpenrouter.fetchWorkspaceBudgets).not.toHaveBeenCalled();
    expect(result.queryByText('No caps')).toBeNull();

    await expandCard(result);
    await waitFor(() => expect(result.getByText('Checking caps…')).toBeTruthy());
    expect(mockedOpenrouter.fetchWorkspaceBudgets).toHaveBeenCalledTimes(1);
    expect(result.queryByText('No caps')).toBeNull();
    expect(result.queryByText(/No cap is set on this workspace/)).toBeNull();
    expect(result.getByText(/nothing on this card says whether a cap is set/)).toBeTruthy();

    deferred.resolve?.([]);
    await waitFor(() => expect(result.getByText('No caps')).toBeTruthy());
  });

  it('says so when the read failed, instead of reading as an all-clear', async () => {
    givenApiFailure(
      'fetchWorkspaceBudgets',
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);

    await waitFor(() => expect(result.getByText('Caps unread')).toBeTruthy());
    expect(result.getByText('Unread')).toBeTruthy();
    expect(result.queryByText('No caps')).toBeNull();
    expect(result.queryByText(/No cap is set on this workspace/)).toBeNull();
    expect(result.getByText(/This is a missing read, not an all-clear/)).toBeTruthy();
  });
});

describe('a paged workspace list', () => {
  it('shows a shortfall notice and labels its counts "of those shown"', async () => {
    givenApi({
      fetchWorkspaces: { data: [WORKSPACE], totalCount: 3 },
      fetchWorkspaceBudgets: [],
    });
    const result = await renderScreen(<WorkspacesScreen />);

    await waitFor(() => expect(result.getByText(/Showing 1 of 3 workspaces/)).toBeTruthy());
    // Both the summary line and the notice body carry the qualifier.
    expect(result.getAllByText(/of those shown/).length).toBeGreaterThan(0);
  });

  it('asserts no total when the route reports none', async () => {
    givenApi({
      fetchWorkspaces: { data: [WORKSPACE], totalCount: null },
      fetchWorkspaceBudgets: [],
    });
    const result = await renderScreen(<WorkspacesScreen />);

    await waitFor(() => expect(result.getByText('1 workspace')).toBeTruthy());
    expect(result.queryByText(/Showing 1 of/)).toBeNull();
    expect(result.queryByText(/of those shown/)).toBeNull();
  });
});

describe('a cap field that cannot be read as an amount', () => {
  it('says why Save is disabled rather than going silent', async () => {
    // `parseAmountInput` refuses anything that is not a single amount, and the
    // old check only ran on a *parsed* value: unparseable input left the button
    // disabled with nothing on screen to explain it.
    const result = await openEditor('Monthly');
    const field = result.getByTestId('budget-input-monthly');
    await userEvent.clear(field);
    await userEvent.type(field, 'abc');

    await waitFor(() => expect(result.getByText(/That is not an amount/)).toBeTruthy());
    expect(mockedOpenrouter.upsertWorkspaceBudget).not.toHaveBeenCalled();
  });
});

describe('a failed removal', () => {
  it('says the removal failed instead of going silent, and does not leak into the next interval', async () => {
    // Two defects in one flow. The `DELETE` is fired from the confirmation
    // panel, and that panel used to render no error at all — a refused removal
    // looked exactly like a press that did nothing. And the editor renders
    // `upsert.error ?? remove.error` from mutation objects that outlive it, so
    // the same failure then came back above a different, untouched interval.
    givenApi({ fetchWorkspaceBudgets: [MONTHLY_CAP] });
    givenApiFailure(
      'deleteWorkspaceBudget',
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    const result = await openEditor('Monthly');

    await fireEvent.press(result.getByTestId('budget-request-clear-monthly'));
    await waitFor(() => expect(result.getByTestId('budget-clear-monthly')).toBeTruthy());
    await fireEvent.press(result.getByTestId('budget-clear-monthly'));
    await waitFor(() =>
      expect(result.getByText('OpenRouter returned a server error.')).toBeTruthy()
    );

    // Leave the failure where it happened — "Keep cap" is the way back to the
    // untouched form, which stays up because the cap is still there — close
    // the sheet, then open another interval and check the stale failure has
    // not followed it.
    await fireEvent.press(result.getByTestId('budget-keep-monthly'));
    await waitFor(() => expect(result.getByTestId('budget-input-monthly')).toBeTruthy());
    await fireEvent.press(result.getByTestId('budget-cancel-monthly'));
    await waitFor(() => expect(result.queryByTestId('budget-input-monthly')).toBeNull());

    const daily = await waitFor(() => result.getByTestId('budget-daily'));
    await fireEvent.press(daily);
    await waitFor(() => expect(result.getByTestId('budget-input-daily')).toBeTruthy());

    expect(result.queryByText('OpenRouter returned a server error.')).toBeNull();
  });
});

describe('a regular key', () => {
  it('sees the gate instead of a 403', async () => {
    const result = await renderScreen(<WorkspacesScreen />, { tier: 'regular' });
    await waitFor(() => expect(result.getByText('Workspaces need a Management key')).toBeTruthy());
    expect(mockedOpenrouter.fetchWorkspaces).not.toHaveBeenCalled();
  });
});

describe('an unknown future reset cadence', () => {
  it('renders it read-only, verbatim, and counts it as a cap', async () => {
    // The schema parses `reset_interval` as an open enum, so a cadence this
    // app does not know ('yearly') arrives intact. It used to render no row
    // at all and the card reported "No caps" about a set containment control.
    givenApi({
      fetchWorkspaceBudgets: [{ ...MONTHLY_CAP, reset_interval: 'yearly', limit_usd: 900 }],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);

    await waitFor(() => expect(result.getByText('yearly')).toBeTruthy());
    expect(result.getByText('$900.00')).toBeTruthy();
    expect(result.getByText(/cannot be changed here/)).toBeTruthy();
    // Counted in the header, and the card carries the Capped chip.
    expect(result.getByText('1 capped')).toBeTruthy();
    expect(result.queryByText('No caps')).toBeNull();

    // Read-only: tapping the row opens no editor (the PUT cannot address it).
    await fireEvent.press(result.getByText('yearly'));
    expect(result.queryByTestId('budget-input-daily')).toBeNull();
  });

  it('shows an uncapped unknown cadence as Open without counting it', async () => {
    givenApi({
      fetchWorkspaceBudgets: [{ ...MONTHLY_CAP, reset_interval: 'yearly', limit_usd: 0 }],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);

    await waitFor(() => expect(result.getByText('yearly')).toBeTruthy());
    // The known intervals are Open too; the yearly row joins them as Open
    // and, being uncapped, does not count toward the header.
    expect(result.getAllByText('Open').length).toBeGreaterThan(0);
    expect(result.getByText('No caps')).toBeTruthy();
  });
});

describe('a failing budgets read', () => {
  it('surfaces the error instead of rendering an uncapped workspace', async () => {
    // A parse or transport failure here must never read as "no caps set" —
    // that is the same false all-clear as an uncapped workspace.
    givenApiFailure(
      'fetchWorkspaceBudgets',
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result);
    await waitFor(() =>
      expect(result.getByText('OpenRouter returned a server error.')).toBeTruthy()
    );
  });
});

describe('retained empty list on failed refetch (item 24)', () => {
  it('keeps No workspaces instead of a full ErrorState', async () => {
    givenApi({ fetchWorkspaces: { data: [], totalCount: 0 } });
    const result = await renderScreen(<WorkspacesScreen />);
    await waitFor(() => expect(result.getByText('No workspaces')).toBeTruthy());
    // The empty state carries the workspaces deep-link.
    expect(result.getByText('Workspaces at openrouter.ai/workspaces')).toBeTruthy();

    (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockRejectedValueOnce(
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    const list = result.getByTestId('workspaces-list');
    const refreshControl = list.props.refreshControl as { props: { onRefresh: () => void } };
    await act(async () => {
      refreshControl.props.onRefresh();
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(result.getByText('No workspaces')).toBeTruthy();
    expect(result.queryByText('OpenRouter returned a server error.')).toBeNull();
  });
});

describe('the no-account state', () => {
  it('passes management intent to Connect, because this screen gates on a Management key', async () => {
    const result = await renderScreen(<WorkspacesScreen />, { tier: null });
    await waitFor(() => expect(result.getByText('No account connected')).toBeTruthy());
    await fireEvent.press(result.getByText('Connect a key'));
    expect(routerMock.push).toHaveBeenCalledWith({
      pathname: '/connect',
      params: { intent: 'management' },
    });
  });
});

describe('the screen-level budget editor', () => {
  it('opens the one editor for the workspace whose row was tapped, and writes to that workspace', async () => {
    // The editor used to be mounted inside every card. Hoisted to the screen
    // it is driven by the selected workspace id, so opening Staging's editor
    // must seed from — and PUT to — Staging, never the first card.
    const second = { ...WORKSPACE, id: 'w2', name: 'Staging', slug: 'staging' };
    givenApi({
      fetchWorkspaces: { data: [WORKSPACE, second], totalCount: 2 },
      fetchWorkspaceBudgets: [],
    });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result, 'w2');
    const row = await waitFor(() => result.getByTestId('budget-monthly'));
    await fireEvent.press(row);
    await waitFor(() => expect(result.getByTestId('budget-input-monthly')).toBeTruthy());
    expect(result.getAllByTestId('budget-input-monthly')).toHaveLength(1);

    const field = result.getByTestId('budget-input-monthly');
    await userEvent.type(field, '250');
    await fireEvent.press(result.getByTestId('budget-save-monthly'));
    await waitFor(() => {
      expect(mockedOpenrouter.upsertWorkspaceBudget).toHaveBeenCalledWith('w2', 'monthly', 250);
    });
    expect(mockedOpenrouter.upsertWorkspaceBudget).not.toHaveBeenCalledWith(
      'w1',
      expect.anything(),
      expect.anything()
    );
  });
});

describe('load more paging', () => {
  it('appends the next page and drops the shortfall when the total is reached', async () => {
    const second = { ...WORKSPACE, id: 'w2', name: 'Staging', slug: 'staging' };
    (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockImplementation(
      async (params: { offset?: number }) =>
        params && typeof params === 'object' && 'offset' in params && params.offset === 1
          ? { data: [second], totalCount: 2 }
          : { data: [WORKSPACE], totalCount: 2 }
    );
    const result = await renderScreen(<WorkspacesScreen />);
    await waitFor(() => expect(result.getByText('Load more workspaces')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more workspaces'));
    await waitFor(() => expect(result.getByText('Staging')).toBeTruthy());
    expect(result.queryByText('Load more workspaces')).toBeNull();
  });

  it('drops the extra page on a credential epoch change instead of leaking account A rows into account B', async () => {
    // The extra-page state (`extraWorkspaces` and friends) is screen-local and
    // was only reset by a manual refresh, so a credential swap merged the
    // previous account's page-2 rows into the new account's list. The epoch-
    // keyed remount drops it all; this pins that the leaked "Staging" row
    // cannot survive the swap.
    const second = { ...WORKSPACE, id: 'w2', name: 'Staging', slug: 'staging' };
    const otherAccount = { ...WORKSPACE, id: 'w9', name: 'Other Account Workspace', slug: 'other' };
    (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockImplementation(
      async (params: { offset?: number }) =>
        params && typeof params === 'object' && 'offset' in params && params.offset === 1
          ? { data: [second], totalCount: 2 }
          : { data: [WORKSPACE], totalCount: 2 }
    );
    const result = await renderScreen(<WorkspacesScreen />);
    await waitFor(() => expect(result.getByText('Load more workspaces')).toBeTruthy());
    await fireEvent.press(result.getByText('Load more workspaces'));
    await waitFor(() => expect(result.getByText('Staging')).toBeTruthy());

    // The swapped-in account answers its first page with a different workspace.
    (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockImplementation(async () => ({
      data: [otherAccount],
      totalCount: 1,
    }));
    await act(async () => {
      givenCredential('management', 2);
    });

    await waitFor(() => expect(result.getByText('Other Account Workspace')).toBeTruthy());
    expect(result.queryByText('Staging')).toBeNull();
    expect(result.queryByText('Production')).toBeNull();
    expect(result.queryByText('Load more workspaces')).toBeNull();
  });
});

describe('web refresh on the scroll={false} branch (item 18)', () => {
  const originalOS = Platform.OS;

  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
  });

  it('renders the Screen web Refresh button on web and pressing it refetches', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    givenApi({ fetchWorkspaces: [WORKSPACE] });
    const result = await renderScreen(<WorkspacesScreen />);
    await waitFor(() => expect(result.getByText('Production')).toBeTruthy());
    (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockClear();

    await fireEvent.press(result.getByTestId('screen-web-refresh'));

    await waitFor(() => expect(mockedOpenrouter.fetchWorkspaces).toHaveBeenCalled());
  });
});

describe('the hoisted budget editor', () => {
  const STAGING = { ...WORKSPACE, id: 'w2', name: 'Staging', slug: 'staging' };

  it('keeps the workspace name it was opened with if the workspace leaves the list', async () => {
    // The sheet derives its subtitle and body copy from the editing target.
    // Deriving the name live from the refetchable list blanked it ("The most
    //  can spend…") when a background refetch removed the workspace while
    // the sheet was open, even though Save still targeted that workspace id.
    givenApi({ fetchWorkspaces: [WORKSPACE, STAGING] });
    const result = await renderScreen(<WorkspacesScreen />);
    await expandCard(result, 'w1');
    await fireEvent.press(await waitFor(() => result.getByTestId('budget-daily')));
    await waitFor(() => expect(result.getByTestId('budget-input-daily')).toBeTruthy());
    expect(result.getByText(/The most Production can spend/)).toBeTruthy();

    // A refetch (reconnect/focus/pull) now returns a list without w1 — e.g.
    // deleted at openrouter.ai by another client while the sheet was open.
    (mockedOpenrouter.fetchWorkspaces as jest.Mock).mockResolvedValue([STAGING]);
    const list = result.getByTestId('workspaces-list');
    await act(async () => {
      list.props.refreshControl.props.onRefresh();
    });
    await waitFor(() => expect(result.getByText('Staging')).toBeTruthy());

    // The sheet is still open, still naming Production, never blank.
    expect(result.getByTestId('budget-input-daily')).toBeTruthy();
    expect(result.getByText(/The most Production can spend/)).toBeTruthy();
    expect(result.queryByText(/The most  can spend/)).toBeNull();
  });

  it('does not re-render other cards when the editor opens or its budgets settle', async () => {
    // Opening the editor flips screen state (editingTarget) and subscribes
    // the screen to the edited workspace's budgets; neither may re-render
    // the other visible cards. The pin is w2's expand-toggle host press
    // closure: recreated iff that card's Pressable re-renders.
    givenApi({ fetchWorkspaces: [WORKSPACE, STAGING] });
    const result = await renderScreen(<WorkspacesScreen />);
    await waitFor(() => expect(result.getByTestId('workspace-expand-w2')).toBeTruthy());
    const expandBefore = result.getByTestId('workspace-expand-w2').props.onPress;

    await expandCard(result, 'w1');
    await fireEvent.press(await waitFor(() => result.getByTestId('budget-daily')));
    await waitFor(() => expect(result.getByTestId('budget-input-daily')).toBeTruthy());

    expect(result.getByTestId('workspace-expand-w2').props.onPress).toBe(expandBefore);
  });
});
