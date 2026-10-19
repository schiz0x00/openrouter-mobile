/**
 * Models tab — the public catalog.
 *
 * The screen has two "nothing to show" states that read completely differently
 * to a user, and they used to be the same one:
 *
 *   - **Nothing was read.** A failed first request left the header claiming
 *     "0 models in the catalog" directly above the error — a statement about
 *     the catalog made by a request that never came back, and the one number on
 *     the screen a reader would take as fact.
 *   - **A search matched nothing.** The empty state told them to clear the
 *     search, which is a real fix because they did search.
 *
 * An empty *answer* from the route is a third state and gets its own copy
 * rather than borrowing the search wording plus a button that clears a filter
 * nobody applied.
 */

import { fireEvent, userEvent } from '@testing-library/react-native';
import React from 'react';

import ModelsScreen from '../models';
import { ApiError } from '../../../lib/api/errors';
import {
  givenApi,
  givenApiFailure,
  renderScreen,
  resetApi,
  waitFor,
} from '../../../testing/screen';

const MODEL = {
  id: 'openai/gpt-4o',
  canonical_slug: 'openai/gpt-4o',
  name: 'GPT-4o',
  created: 1_700_000_000,
  context_length: 128_000,
  pricing: { prompt: 0.0000025, completion: 0.00001 },
};

beforeEach(() => {
  resetApi();
  givenApi({ fetchModels: [] });
});

describe('a catalog that was never read', () => {
  it('does not claim the catalog is empty', async () => {
    givenApiFailure(
      'fetchModels',
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    const result = await renderScreen(<ModelsScreen />);

    await waitFor(() => expect(result.getByText('The catalog did not load')).toBeTruthy());
    expect(result.queryByText('0 models in the catalog')).toBeNull();
    expect(result.getByText('OpenRouter returned a server error.')).toBeTruthy();
  });
});

describe('a catalog that answered with nothing', () => {
  it('says the route answered empty, not that a search matched nothing', async () => {
    givenApi({ fetchModels: [] });
    const result = await renderScreen(<ModelsScreen />);

    await waitFor(() => expect(result.getByText('The catalog came back empty')).toBeTruthy());
    // Zero *is* a real answer, so the count line is allowed to state it.
    expect(result.getByText(/0 models in the catalog/)).toBeTruthy();
    expect(result.queryByText(/No models match/)).toBeNull();
    expect(result.queryByText('Clear search')).toBeNull();
  });
});

describe('a search that matched nothing', () => {
  it('names the search and offers to clear it', async () => {
    givenApi({ fetchModels: [MODEL] });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText(/1 model in the catalog/)).toBeTruthy());

    await userEvent.type(await result.findByTestId('models-search'), 'zzz');

    await waitFor(() => expect(result.getByText('No models match “zzz”')).toBeTruthy());
    expect(result.queryByText('The catalog came back empty')).toBeNull();

    // Clearing the search brings the catalog back rather than leaving the
    // empty state up: the fix the empty state offers has to work.
    await fireEvent.press(result.getByText('Clear search'));
    await waitFor(() => expect(result.getByText('GPT-4o')).toBeTruthy());
  });
});
