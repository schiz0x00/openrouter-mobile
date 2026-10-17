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
  fireEvent.press(row);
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

    fireEvent.press(result.getByTestId('budget-request-clear-monthly'));
    await waitFor(() => expect(result.getByTestId('budget-clear-monthly')).toBeTruthy());
    fireEvent.press(result.getByTestId('budget-clear-monthly'));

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
    fireEvent.press(result.getByTestId('budget-save-monthly'));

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

describe('a regular key', () => {
  it('sees the gate instead of a 403', async () => {
    const result = await renderScreen(<WorkspacesScreen />, { tier: 'regular' });
    await waitFor(() => expect(result.getByText('Requires a Management key')).toBeTruthy());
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
