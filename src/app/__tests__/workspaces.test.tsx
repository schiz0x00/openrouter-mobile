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
 *     row must not offer an editor, because the `PUT` cannot address it.
 *   - `limit_usd: 0` on the way back must read as "no cap", not as "$0.00",
 *     which reads as a cap that has been hit.
 *   - the card must not state a cap count at all before the budgets read that
 *     produces it has answered, or after it failed: "No caps" is a claim about
 *     a containment control, and an unread one is not an uncapped one.
 *   - a field that cannot be parsed as an amount must say so, because the Save
 *     button beside it is disabled and a disabled button explains nothing.
 *   - a failed removal must not be rendered above the *next* interval's editor;
 *     the mutation objects outlive the editor that shows their errors.
 *
 * The list itself is rendered from the per-workspace budgets query, so these
 * tests also cover the envelope that query parses — a route that answers
 * `{ data: [...] }` and a schema that once expected a bare array.
 */

import { fireEvent, userEvent } from '@testing-library/react-native';
import React from 'react';

import WorkspacesScreen from '../workspaces';
import { ApiError } from '../../lib/api/errors';
import {
  givenApi,
  givenApiFailure,
  mockedOpenrouter,
  renderScreen,
  resetApi,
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

/** Opens the inline editor for one interval row. */
async function openEditor(rowLabel: string) {
  const result = await renderScreen(<WorkspacesScreen />);
  const row = await waitFor(() => result.getByTestId(`budget-${rowLabel.toLowerCase()}`));
  // The row, not the title text: `ListRow` puts its press handler and its
  // accessibility label on the container.
  await fireEvent.press(row);
  // The editor replaces the row in the same commit, so this is a render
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
    await waitFor(() => expect(result.getByText('$500.00')).toBeTruthy());
  });

  it('says the spend against the cap is not shown, rather than implying a percentage', async () => {
    givenApi({ fetchWorkspaceBudgets: [MONTHLY_CAP] });
    const result = await renderScreen(<WorkspacesScreen />);
    // The budgets route returns the cap and nothing else, so any percentage
    // here would be a number the app does not have.
    await waitFor(() => expect(result.getByText(/Spend not shown/)).toBeTruthy());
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

  it('does not offer the editor for a lifetime budget', async () => {
    // `reset_interval: null` is a real budget, and `PUT` cannot address it, so
    // an editor for it would be a control that cannot work.
    givenApi({
      fetchWorkspaceBudgets: [{ ...MONTHLY_CAP, reset_interval: null, limit_usd: 5000 }],
    });
    const result = await renderScreen(<WorkspacesScreen />);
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

  it('refuses zero and points at Remove cap, because the route does', async () => {
    // `$0` is the value `PUT` rejects, so accepting it here would only move
    // the failure from a clear message to a server error.
    const result = await openEditor('Monthly');
    const field = result.getByTestId('budget-input-monthly');
    await userEvent.clear(field);
    await userEvent.type(field, '0');

    await waitFor(() =>
      expect(result.getByText(/A cap has to be above \$0\. Use Remove cap/)).toBeTruthy()
    );
    expect(mockedOpenrouter.upsertWorkspaceBudget).not.toHaveBeenCalled();
  });
});

describe('a zero cap reported by the server', () => {
  it('reads as no cap, not as a cap that has been hit', async () => {
    // `$0.00` would be the most expensive possible misreading of a cleared
    // budget on a containment screen.
    givenApi({ fetchWorkspaceBudgets: [{ ...MONTHLY_CAP, limit_usd: 0 }] });
    const result = await renderScreen(<WorkspacesScreen />);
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
  it('says the read is in flight instead of answering "No caps"', async () => {
    const deferred: { resolve?: (value: unknown) => void } = {};
    (mockedOpenrouter.fetchWorkspaceBudgets as jest.Mock).mockImplementation(
      () =>
        new Promise((resolve) => {
          deferred.resolve = resolve;
        })
    );

    const result = await renderScreen(<WorkspacesScreen />);
    await waitFor(() => expect(result.getByText('Checking caps…')).toBeTruthy());
    expect(result.queryByText('No caps')).toBeNull();
    expect(result.queryByText(/No cap is set on this workspace/)).toBeNull();
    expect(result.getByText(/nothing on this card says whether a cap is set/)).toBeTruthy();

    deferred.resolve?.([]);
  });

  it('says so when the read failed, instead of reading as an all-clear', async () => {
    givenApiFailure(
      'fetchWorkspaceBudgets',
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    const result = await renderScreen(<WorkspacesScreen />);

    await waitFor(() => expect(result.getByText('Caps unread')).toBeTruthy());
    expect(result.getByText('Unread')).toBeTruthy();
    expect(result.queryByText('No caps')).toBeNull();
    expect(result.queryByText(/No cap is set on this workspace/)).toBeNull();
    expect(result.getByText(/This is a missing read, not an all-clear/)).toBeTruthy();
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

    // Leave the failure where it happened — "Keep cap" is the way back out of
    // the panel, which stays up because the cap is still there — then open
    // another interval and check the stale failure has not followed it.
    await fireEvent.press(result.getByText('Keep cap'));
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

describe('a failing budgets read', () => {
  it('surfaces the error instead of rendering an uncapped workspace', async () => {
    // A parse or transport failure here must never read as "no caps set" —
    // that is the same false all-clear as an uncapped workspace.
    givenApiFailure(
      'fetchWorkspaceBudgets',
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    const result = await renderScreen(<WorkspacesScreen />);
    await waitFor(() =>
      expect(result.getByText('OpenRouter returned a server error.')).toBeTruthy()
    );
  });
});
