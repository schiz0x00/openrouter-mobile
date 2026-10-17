/**
 * Guardrails — the policy editor.
 *
 * Two things are defended here, both about the app not contradicting itself or
 * the account:
 *
 *   - **The ZDR toggle is read from the per-provider flags, not the deprecated
 *     master.** `enforce_zdr` is copied into all five `enforce_zdr_*` fields
 *     when the server receives it, so it goes stale the moment one provider
 *     diverges. The card renders the five, the form used to seed from the
 *     master — so the editor could show "Off" for a guardrail whose own chip
 *     said "Enforced for OpenAI", and a save would then write that back.
 *   - **`enforce_zdr` is only ever written when the user moved the toggle.** It
 *     is a five-field write wearing one name: sending it as a matter of routine
 *     meant saving a guardrail to fix its name re-set zero-data-retention for
 *     every provider on the account.
 *
 * A third case is here because it is the same class of error: a *removed*
 * zero-data-retention setting has to be expressible, and the form can only do
 * that by writing the master deliberately.
 */

import { fireEvent, userEvent } from '@testing-library/react-native';
import React from 'react';

import GuardrailsScreen from '../guardrails';
import {
  givenApi,
  mockedOpenrouter,
  renderScreen,
  resetApi,
  setSwitch,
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

/** Opens the editor for the one guardrail on the screen. */
async function openEditor() {
  const result = await renderScreen(<GuardrailsScreen />);
  // A generous timeout: this screen fans out to four queries before the first
  // card renders, and react-query resolves them in separate ticks. The default
  // one-second budget is the app's 20-second network timeout scaled down for
  // CI, so it is not a failure threshold this screen can meet.
  const card = await waitFor(() => result.getByText('Production'), { timeout: 5_000 });
  fireEvent.press(card);
  await waitFor(() => expect(result.getByLabelText('Guardrail name')).toBeTruthy(), {
    timeout: 5_000,
  });
  return result;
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

beforeEach(() => {
  resetApi();
  givenApi({
    fetchGuardrails: { data: [GUARDRAIL], totalCount: 1 },
    fetchGuardrailKeyAssignments: { data: [], totalCount: 0 },
    fetchGuardrailMemberAssignments: { data: [], totalCount: 0 },
    fetchApiKeys: [],
    fetchOrganizationMembers: [],
  });
});

describe('reading the ZDR setting', () => {
  it('seeds the toggle from the per-provider flags, not the deprecated master', async () => {
    // `enforce_zdr` is absent here, and OpenAI is on. A master-seeded form
    // would open showing "off" while the card beside it says "Enforced for
    // OpenAI" — and saving would write that disagreement back to the account.
    const result = await openEditor();
    expect(result.getByLabelText('Enforce zero data retention').props.value).toBe(false);
  });

  it('shows the master as on only when every provider is enforced', async () => {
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
    expect(result.getByLabelText('Enforce zero data retention').props.value).toBe(true);
  });
});

describe('saving a guardrail', () => {
  it('does not send the deprecated master when the toggle was not touched', async () => {
    // Sending it unconditionally overwrote every per-provider ZDR setting the
    // account had configured, just to fix a name.
    const result = await openEditor();
    const name = result.getByLabelText('Guardrail name');
    await userEvent.clear(name);
    await userEvent.type(name, 'Live traffic');
    fireEvent.press(result.getByText('Save changes'));

    await waitFor(() => expect(mockedOpenrouter.updateGuardrail).toHaveBeenCalled());
    expect(lastPatchBody()).not.toHaveProperty('enforce_zdr');
  });

  it('sends the master when the user deliberately turns ZDR on', async () => {
    const result = await openEditor();
    await setSwitch(result, 'Enforce zero data retention', true);
    fireEvent.press(result.getByText('Save changes'));

    await waitFor(() => expect(mockedOpenrouter.updateGuardrail).toHaveBeenCalled());
    expect(lastPatchBody()).toMatchObject({ enforce_zdr: true });
  });

  it('sends the master as false to turn ZDR off everywhere', async () => {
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
    await setSwitch(result, 'Enforce zero data retention', false);
    fireEvent.press(result.getByText('Save changes'));

    await waitFor(() => expect(mockedOpenrouter.updateGuardrail).toHaveBeenCalled());
    // The whole point of a master write: `false` is the only way to clear all
    // five, so the form must be able to express it.
    expect(lastPatchBody()).toMatchObject({ enforce_zdr: false });
  });
});

describe('an empty data-region list', () => {
  it('is sent as null, because [] would mean "no region at all"', async () => {
    // `allowed_data_regions: []` is a lockdown, not an unset. The inherited
    // state has to travel as null.
    const result = await openEditor();
    fireEvent.press(result.getByText('Save changes'));
    await waitFor(() => expect(mockedOpenrouter.updateGuardrail).toHaveBeenCalled());
    expect(lastPatchBody()).toMatchObject({ allowed_data_regions: null });
  });
});

describe('a regular key', () => {
  it('sees the gate and never reads the policy surface', async () => {
    const result = await renderScreen(<GuardrailsScreen />, { tier: 'regular' });
    await waitFor(() => expect(result.getByText('Requires a Management key')).toBeTruthy());
    expect(mockedOpenrouter.fetchGuardrails).not.toHaveBeenCalled();
  });
});
