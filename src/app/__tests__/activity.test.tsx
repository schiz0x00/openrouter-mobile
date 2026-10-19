/**
 * Activity screen — the generation lookup and the 30-day rollup.
 *
 * Two behaviours that only show up on the *second* interaction, which is why
 * neither had a test:
 *
 *   - "Open request" after a failed lookup. The id is unchanged, so setting the
 *     lookup state to it again changed nothing: no request, no spinner, the
 *     same error. A press with no effect is indistinguishable from a broken
 *     button, and the id is the one thing the user has not changed.
 *   - The "By day" strip versus the rows under it. The rollup can carry a row
 *     with no date, which the list renders ("Row without a date") while the
 *     count excluded it — a strip that says "1 day" above two rows.
 *
 * The rollup fixtures carry `requests` and `usage`, because an all-zero row set
 * is the *empty* state by `summarizeActivity`'s own definition and would test
 * nothing.
 */

import { fireEvent, userEvent } from '@testing-library/react-native';
import React from 'react';

import ActivityScreen from '../activity';
import { ApiError } from '../../lib/api/errors';
import {
  givenApi,
  givenApiFailure,
  renderScreen,
  resetApi,
  routerMock,
  waitFor,
} from '../../testing/screen';

const DATED = {
  date: '2026-10-01',
  model: 'openai/gpt-4o',
  model_permaslug: 'openai/gpt-4o',
  endpoint_id: 'openai/gpt-4o',
  provider_name: 'OpenAI',
  usage: 1.5,
  byok_usage_inference: 0,
  requests: 3,
  prompt_tokens: 100,
  completion_tokens: 50,
  reasoning_tokens: 0,
  workspace_id: null,
};

/** Same day's spend, but the rollup did not date the row. */
const UNDATED = { ...DATED, date: null, usage: 0.5, requests: 1 };

beforeEach(() => {
  resetApi();
  givenApi({ fetchActivity: [], fetchGeneration: null });
});

describe('the request lookup', () => {
  it('re-reads an unchanged id and opens it on the retried answer', async () => {
    givenApiFailure(
      'fetchGeneration',
      new ApiError({ kind: 'not_found', message: 'That generation id is not on this account.' })
    );
    const result = await renderScreen(<ActivityScreen />);

    const field = await waitFor(() => result.getByLabelText('Generation ID'));
    await userEvent.type(field, 'gen-1');
    await fireEvent.press(result.getByLabelText('Open request'));
    await waitFor(() =>
      expect(result.getByText('That generation id is not on this account.')).toBeTruthy()
    );
    expect(routerMock.push).not.toHaveBeenCalled();

    // The id is unchanged — the user's second press is "try that again", and
    // this time OpenRouter has it.
    givenApi({ fetchGeneration: { id: 'gen-1' } });
    await fireEvent.press(result.getByLabelText('Open request'));

    await waitFor(() =>
      expect(routerMock.push).toHaveBeenCalledWith({
        pathname: '/generation/[id]',
        params: { id: 'gen-1' },
      })
    );
  });
});

describe('the 30-day rollup', () => {
  it('counts the day rows it renders, and names an undated row', async () => {
    givenApi({ fetchActivity: [DATED, UNDATED] });
    const result = await renderScreen(<ActivityScreen />);

    // One dated day plus the undated row, not "1 day" above two rows.
    await waitFor(() => expect(result.getByText('1 day · 1 undated')).toBeTruthy());
    expect(result.getByText('Row without a date')).toBeTruthy();
    expect(result.queryByText('2 days')).toBeNull();
  });
});
