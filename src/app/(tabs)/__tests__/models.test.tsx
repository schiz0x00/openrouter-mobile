/**
 * Models tab tests: never-read vs empty-answer vs all-unusable vs no-match
 * states, search/sort/free filtering, row price labels, refresh, focus, large type.
 */

import { onlineManager } from '@tanstack/react-query';
import { act, fireEvent, userEvent } from '@testing-library/react-native';
import React from 'react';
import {
  AccessibilityInfo,
  Dimensions,
  FlatList,
  PixelRatio,
  Platform,
  RefreshControl,
  StyleSheet,
} from 'react-native';

import ModelsScreen, {
  blendedPerMillion,
  compareModels,
  isCatalogModelId,
  modelDisplayName,
  pillStyle,
  priceColumnWidthForFontScale,
  pricePerMillion,
  resolveIconsRetryEpoch,
  truncatedSearchEcho,
  usableCatalogModels,
  vendorOf,
} from '../models';
import { ScreenChromeProvider } from '../../../components/ui';
import { ApiError } from '../../../lib/api/errors';
import { useProviderIconsWithMeta } from '../../../hooks/queries';
import { clearAllLocalData } from '../../../lib/storage/clearAll';
import {
  markPublicRestoreSettled,
  markPublicRestoreStarted,
} from '../../../lib/storage/restoreSettled';
import { Spacing, darkTheme, lightTheme } from '../../../theme/tokens';
import {
  givenApi,
  givenApiFailure,
  mockedOpenrouter,
  renderScreen,
  resetApi,
  routerMock,
  setIsFocused,
  waitFor,
} from '../../../testing/screen';

// Counting mock: the screen must subscribe to provider icons once, not per row.
// `requireActual` keeps every other query hook (`useModels` included) real.
jest.mock('../../../hooks/queries', () => {
  const actual = jest.requireActual(
    '../../../hooks/queries'
  ) as typeof import('../../../hooks/queries');
  return { ...actual, useProviderIconsWithMeta: jest.fn(actual.useProviderIconsWithMeta) };
});

const mockedUseProviderIconsWithMeta = useProviderIconsWithMeta as jest.MockedFunction<
  typeof useProviderIconsWithMeta
>;

const MODEL = {
  id: 'openai/gpt-4o',
  canonical_slug: 'openai/gpt-4o',
  name: 'GPT-4o',
  created: 1_700_000_000,
  context_length: 128_000,
  pricing: { prompt: 0.0000025, completion: 0.00001 },
};

const VISION_FREE = {
  id: 'acme/vision-1:free',
  canonical_slug: 'acme/vision-1:free',
  name: 'Vision One Free',
  created: 1_700_000_100,
  context_length: 32_000,
  pricing: { prompt: 0, completion: 0 },
  architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
  supported_parameters: ['tools'],
};

const VISION_PRO = {
  id: 'acme/vision-pro',
  canonical_slug: 'acme/vision-pro',
  name: 'Vision Pro',
  created: 1_700_000_200,
  // No context window reported: the row must degrade to a vendor-only
  // subtitle instead of the dead-end "context unknown".
  context_length: null,
  pricing: { prompt: 0.000003, completion: 0.000015 },
  architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
  supported_parameters: ['tools'],
};

const TEXT_ONLY = {
  id: 'acme/text-1',
  canonical_slug: 'acme/text-1',
  name: 'Text One',
  created: 1_700_000_300,
  context_length: 8_000,
  pricing: { prompt: 0.000001, completion: 0.000002 },
  architecture: { input_modalities: ['text'], output_modalities: ['text'] },
  supported_parameters: [],
};

const CATALOG = [MODEL, VISION_FREE, VISION_PRO, TEXT_ONLY];

/** Render with the standard catalog and wait for its count line. */
async function renderCatalog() {
  givenApi({ fetchModels: CATALOG });
  const result = await renderScreen(<ModelsScreen />);
  await waitFor(() => expect(result.getByText(/4 models in the catalog/)).toBeTruthy());
  return result;
}

function setWebPlatform(): void {
  Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
}

function expectTryAgainState(
  result: Awaited<ReturnType<typeof renderScreen>>,
  state: { disabled: boolean; busy: boolean }
): void {
  expect(result.getByLabelText('Try again').props.accessibilityState).toMatchObject(state);
}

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

  it('shows no column header above the loading rows', async () => {
    // No column header above the skeletons until a read has answered.
    (mockedOpenrouter.fetchModels as jest.Mock).mockImplementation(() => new Promise(() => {}));
    const result = await renderScreen(<ModelsScreen />);

    expect(result.getByText('Loading the public catalog')).toBeTruthy();
    expect(result.queryByText(/Per 1M tokens/)).toBeNull();
    expect(result.getByLabelText('Loading the public catalog')).toBeTruthy();
    // Every skeleton row reserves the real row's chevron lane.
    expect(result.getAllByTestId('skeleton-chevron-placeholder')).toHaveLength(6);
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
    expect(result.queryByText('Clear search and filters')).toBeNull();
  });

  it('shows its Try again button busy while a refetch is in flight', async () => {
    givenApi({ fetchModels: [] });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText('The catalog came back empty')).toBeTruthy());

    // A hanging refetch: the button must read busy, not as a live button.
    (mockedOpenrouter.fetchModels as jest.Mock).mockImplementation(() => new Promise(() => {}));
    await act(async () => {
      fireEvent.press(result.getByLabelText('Try again'));
    });
    await waitFor(() =>
      expect(result.getByLabelText('Try again').props.accessibilityState).toMatchObject({
        busy: true,
      })
    );
  });

  it('disables its Try again button while the refetch is paused offline', async () => {
    givenApi({ fetchModels: [] });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText('The catalog came back empty')).toBeTruthy());

    // Offline the refetch pauses: disabled without a spinner (paused, not busy).
    onlineManager.setOnline(false);
    try {
      await act(async () => {
        fireEvent.press(result.getByLabelText('Try again'));
      });
      await waitFor(() => expectTryAgainState(result, { disabled: true, busy: false }));
    } finally {
      onlineManager.setOnline(true);
    }
    await act(async () => {});
  });

  it('disables its Try again button during a Retry-After cooldown, not only while paused', async () => {
    givenApi({ fetchModels: [] });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText('The catalog came back empty')).toBeTruthy());

    // A 429 naming a wait: the button reads disabled, not live-looking-but-dead.
    (mockedOpenrouter.fetchModels as jest.Mock).mockRejectedValue(
      new ApiError({
        kind: 'server',
        message: 'OpenRouter is busy.',
        retryAfterUntil: Date.now() + 60_000,
      })
    );
    await act(async () => {
      fireEvent.press(result.getByLabelText('Try again'));
    });
    await waitFor(() => expectTryAgainState(result, { disabled: true, busy: false }));
    expect(result.getByText('The catalog came back empty')).toBeTruthy();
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
    // The suggested capability must be an indexed token ("image" modality, not "vision").
    expect(result.getByText(/capability like “image” or “tools”/)).toBeTruthy();
    expect(result.queryByText(/capability like “vision”/)).toBeNull();

    // Clearing brings the catalog back.
    await fireEvent.press(result.getByText('Clear search and filters'));
    await waitFor(() => expect(result.getByText('GPT-4o')).toBeTruthy());
  });
});

describe('catalog search', () => {
  it('matches every whitespace token (AND), across capability fields', async () => {
    const result = await renderCatalog();

    // "image"/"tools" exist only in modalities/parameters; AND semantics keep the two.
    await userEvent.type(await result.findByTestId('models-search'), 'image tools');

    await waitFor(() => expect(result.getByText('Vision Pro')).toBeTruthy());
    expect(result.getByText('Vision One Free')).toBeTruthy();
    expect(result.queryByText('Text One')).toBeNull();
    expect(result.queryByText('GPT-4o')).toBeNull();
    expect(result.getByText(/2 of 4 models match/)).toBeTruthy();
  });

  it('applies every token of a 9-token search instead of silently dropping the ninth', async () => {
    givenApi({
      fetchModels: [
        {
          ...MODEL,
          id: 'acme/alphabet',
          canonical_slug: 'acme/alphabet',
          name: 'Alpha Bravo Charlie Delta Echo Foxtrot Golf Hotel India',
        },
      ],
    });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText(/1 model in the catalog/)).toBeTruthy());

    // The ninth token ("zzz") must exclude the model, not be silently dropped.
    await userEvent.type(
      await result.findByTestId('models-search'),
      'alpha bravo charlie delta echo foxtrot golf hotel zzz'
    );
    await waitFor(() => expect(result.getByText(/No models match/)).toBeTruthy());
    expect(result.queryByText(/Alpha Bravo/)).toBeNull();
  });

  it('survives non-array modalities/parameters from a seed instead of throwing while searching', async () => {
    // In-memory seeds bypass restore revalidation; spreading a number used to throw here.
    givenApi({
      fetchModels: [
        {
          ...VISION_PRO,
          architecture: { input_modalities: 42, output_modalities: ['text', 7] },
          supported_parameters: 'tools',
        } as never,
      ],
    });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText(/1 model in the catalog/)).toBeTruthy());

    // Only real string entries of real arrays index as search terms.
    await userEvent.type(await result.findByTestId('models-search'), 'text');
    await waitFor(() => expect(result.getByText('Vision Pro')).toBeTruthy());

    await fireEvent.press(result.getByLabelText('Clear search'));
    await userEvent.type(await result.findByTestId('models-search'), 'image');
    await waitFor(() => expect(result.getByText(/No models match “image”/)).toBeTruthy());
  });

  it('survives a non-string name from a seed while sorting and searching', async () => {
    // A numeric name reaches sort/render and search; neither may call .trim on it.
    givenApi({
      fetchModels: [{ ...MODEL, name: 42 as never }, VISION_PRO],
    });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText('openai/gpt-4o')).toBeTruthy());

    await userEvent.type(await result.findByTestId('models-search'), 'gpt');
    await waitFor(() => expect(result.getByText('openai/gpt-4o')).toBeTruthy());
    expect(result.queryByText('Vision Pro')).toBeNull();
  });

  it('matches multi-word queries against the id, not only as one substring', async () => {
    const result = await renderCatalog();

    // Tokenised AND matching makes "gpt 4o" findable.
    await userEvent.type(await result.findByTestId('models-search'), 'gpt 4o');

    await waitFor(() => expect(result.getByText('GPT-4o')).toBeTruthy());
    expect(result.queryByText('Vision Pro')).toBeNull();
    expect(result.getByText(/1 of 4 models matches/)).toBeTruthy();
  });
});

describe('free only', () => {
  it('hints the suffix filter, not a zero price', async () => {
    // The filter is the `:free` suffix alone; the hint must not promise a zero price.
    const result = await renderCatalog();

    const pill = result.getByLabelText('Free only');
    expect(pill.props.accessibilityHint).toBe('Show only free-variant models (:free)');
    expect(pill.props.accessibilityHint).not.toContain('priced at zero');
  });

  it('narrows the catalog to :free variants and back', async () => {
    const result = await renderCatalog();

    await fireEvent.press(result.getByLabelText('Free only'));

    await waitFor(() => expect(result.getByText('Vision One Free')).toBeTruthy());
    expect(result.queryByText('GPT-4o')).toBeNull();
    expect(result.queryByText('Vision Pro')).toBeNull();
    expect(result.getByText(/1 of 4 models matches/)).toBeTruthy();

    await fireEvent.press(result.getByLabelText('Free only'));

    await waitFor(() => expect(result.getByText('GPT-4o')).toBeTruthy());
    expect(result.getByText(/4 models in the catalog/)).toBeTruthy();
  });
});

describe('scrolling back to the top', () => {
  // The list ref is internal, so pin the scroll contract at its prototype.
  const prototype = FlatList.prototype as unknown as {
    scrollToOffset: (params: { offset: number; animated?: boolean }) => void;
  };
  let scrollSpy: jest.SpyInstance;

  beforeEach(() => {
    scrollSpy = jest.spyOn(prototype, 'scrollToOffset').mockImplementation(() => undefined);
  });

  afterEach(() => {
    scrollSpy.mockRestore();
  });

  it('scrolls to the top when the sort changes', async () => {
    const result = await renderCatalog();
    scrollSpy.mockClear();

    await fireEvent.press(result.getByLabelText('Price'));

    expect(scrollSpy).toHaveBeenCalledWith({ offset: 0, animated: false });
  });

  it('scrolls to the top when the search is cleared', async () => {
    const result = await renderCatalog();

    await userEvent.type(await result.findByTestId('models-search'), 'gpt');
    await waitFor(() => expect(result.getByText('GPT-4o')).toBeTruthy());
    scrollSpy.mockClear();

    await fireEvent.press(result.getByLabelText('Clear search'));

    expect(scrollSpy).toHaveBeenCalledWith({ offset: 0, animated: false });
    await waitFor(() => expect(result.getByText(/4 models in the catalog/)).toBeTruthy());
  });

  it('scrolls to the top when the settled search term narrows the results', async () => {
    // Settling on a term that shrinks the list must return the viewport to the matches.
    const result = await renderCatalog();
    scrollSpy.mockClear();

    await userEvent.type(await result.findByTestId('models-search'), 'vision');

    await waitFor(() => expect(result.getByText('Vision Pro')).toBeTruthy());
    expect(scrollSpy).toHaveBeenCalledWith({ offset: 0, animated: false });
  });

  it('scrolls to the top when the search is submitted', async () => {
    const result = await renderCatalog();
    scrollSpy.mockClear();

    await fireEvent(result.getByTestId('models-search'), 'submitEditing', {
      nativeEvent: { text: '' },
    });

    expect(scrollSpy).toHaveBeenCalledWith({ offset: 0, animated: false });
  });
});

describe('rows', () => {
  it('states the price unit once, in the column header — never per row', async () => {
    givenApi({ fetchModels: CATALOG });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText('GPT-4o')).toBeTruthy());

    // Exactly one "per 1M" in the whole tree: the section header.
    expect(result.getAllByText(/per 1M/i, { includeHiddenElements: true })).toHaveLength(1);
    // Rates are trimmed ($2.5 / $10), not banded account money ($2.50 / $10.00).
    expect(result.getByText('In $2.5')).toBeTruthy();
    expect(result.getByText('Out $10')).toBeTruthy();
  });

  it('shows a vendor-only subtitle when the context window is unknown', async () => {
    givenApi({ fetchModels: CATALOG });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText('Vision Pro')).toBeTruthy());

    expect(result.queryByText(/context unknown/)).toBeNull();
    // Vision Pro reports no context_length: its subtitle is the vendor alone.
    expect(result.getByText('acme')).toBeTruthy();
    // A known window still earns its place beside the vendor.
    expect(result.getByText(/128K context/)).toBeTruthy();
  });

  it('strips the tilde from ~-prefixed vendors in subtitles, keeping the ~/ edge intact', async () => {
    // vendorOf strips `~` (shared with detail titles); the `~/latest` edge stays intact.
    expect(vendorOf('~openai/gpt-4o')).toBe('openai');
    expect(vendorOf('~anthropic/claude')).toBe('anthropic');
    expect(vendorOf('openai/gpt-4o')).toBe('openai');
    expect(vendorOf('~/latest')).toBe('~/latest');

    givenApi({
      fetchModels: [{ ...MODEL, id: '~openai/gpt-4o', canonical_slug: '~openai/gpt-4o' }],
    });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText('GPT-4o')).toBeTruthy());
    expect(result.getByText(/openai · 128K context/)).toBeTruthy();
    expect(result.queryByText(/~openai/)).toBeNull();
  });

  it('shows the real pair for a :free id that is actually priced', async () => {
    givenApi({
      fetchModels: [
        {
          ...TEXT_ONLY,
          id: 'acme/priced-free:free',
          canonical_slug: 'acme/priced-free:free',
          name: 'Priced Free',
          pricing: { prompt: 0.000001, completion: 0.000002 },
        },
      ],
    });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText('Priced Free')).toBeTruthy());

    // Only a blended price of exactly zero makes a row "Free", not the suffix.
    expect(result.getByText('In $1')).toBeTruthy();
    expect(result.getByText('Out $2')).toBeTruthy();
    expect(result.queryByText('Free')).toBeNull();
  });

  it('shows Not priced, not Free, for a :free id with no published price', async () => {
    givenApi({
      fetchModels: [
        {
          ...TEXT_ONLY,
          id: 'acme/unpriced-free:free',
          canonical_slug: 'acme/unpriced-free:free',
          name: 'Unpriced Free',
          pricing: { prompt: null, completion: null },
        },
      ],
    });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText('Unpriced Free')).toBeTruthy());

    expect(result.getByText('Not priced')).toBeTruthy();
    expect(result.queryByText('Free')).toBeNull();
  });

  it('labels a zero-token row with a paid surcharge as free per token', async () => {
    givenApi({
      fetchModels: [
        {
          ...TEXT_ONLY,
          id: 'acme/surcharged:free',
          canonical_slug: 'acme/surcharged:free',
          name: 'Surcharged',
          pricing: { prompt: 0, completion: 0, web_search: 0.01 },
        },
      ],
    });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText('Surcharged')).toBeTruthy());

    expect(result.getByText('Free')).toBeTruthy();
    expect(result.getByText('per token')).toBeTruthy();
    expect(result.getByLabelText(/free per token/)).toBeTruthy();
  });

  it('qualifies a zero-base row with a priced override as free at base rate', async () => {
    givenApi({
      fetchModels: [
        {
          ...TEXT_ONLY,
          id: 'acme/overridden:free',
          canonical_slug: 'acme/overridden:free',
          name: 'Overridden',
          // Matching requests reprice above $0, so an unqualified "Free" would overclaim.
          pricing: {
            prompt: 0,
            completion: 0,
            overrides: [{ prompt: 0.00000012, completion: 0.00000048, min_prompt_tokens: 272000 }],
          },
        },
      ],
    });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText('Overridden')).toBeTruthy());

    expect(result.getByText('Free')).toBeTruthy();
    expect(result.getByText('at base rate')).toBeTruthy();
    expect(result.queryByText('per token')).toBeNull();
    expect(result.getByLabelText(/free at base rate/)).toBeTruthy();
  });

  it('accumulates both qualifiers when a surcharge and a priced override apply', async () => {
    givenApi({
      fetchModels: [
        {
          ...TEXT_ONLY,
          id: 'acme/both-qualified:free',
          canonical_slug: 'acme/both-qualified:free',
          name: 'Both Qualified',
          pricing: {
            prompt: 0,
            completion: 0,
            web_search: 0.01,
            // Conditional (token threshold): some requests really pay the $0 base.
            overrides: [{ prompt: 0.00000012, completion: 0.00000048, min_prompt_tokens: 272000 }],
          },
        },
      ],
    });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText('Both Qualified')).toBeTruthy());

    // Both qualifiers stack: token charges apply even at the base rate.
    expect(result.getByText('per token')).toBeTruthy();
    expect(result.getByText('at base rate')).toBeTruthy();
    expect(result.getByLabelText(/free per token at base rate/)).toBeTruthy();
  });

  it('drops the Free claim when the only priced override is unconditional', async () => {
    givenApi({
      fetchModels: [
        {
          ...TEXT_ONLY,
          id: 'acme/unconditional:free',
          canonical_slug: 'acme/unconditional:free',
          name: 'Unconditional Override',
          pricing: {
            prompt: 0,
            completion: 0,
            // No condition: reprices every request, so "Free at base rate" never occurs.
            overrides: [{ prompt: 0.00000012, completion: 0.00000048 }],
          },
        },
      ],
    });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText('Unconditional Override')).toBeTruthy());

    expect(result.getByText('Base rate $0')).toBeTruthy();
    expect(result.getByText('Priced override applies to all requests')).toBeTruthy();
    expect(result.queryByText('Free')).toBeNull();
    expect(result.queryByText('at base rate')).toBeNull();
    const row = result.getByLabelText(/base rate \$0 per 1M tokens, priced override applies/);
    expect(row.props.accessibilityLabel).not.toMatch(/free/i);
  });

  it('does not qualify Free for condition-only or negative-sentinel overrides', async () => {
    givenApi({
      fetchModels: [
        {
          ...TEXT_ONLY,
          id: 'acme/condition-only:free',
          canonical_slug: 'acme/condition-only:free',
          name: 'Condition Only',
          // Condition-only and the -1 sentinel carry no price.
          pricing: {
            prompt: 0,
            completion: 0,
            overrides: [{ prompt: -1, completion: null, min_prompt_tokens: 272000 }],
          },
        },
      ],
    });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText('Condition Only')).toBeTruthy());

    expect(result.getByText('Free')).toBeTruthy();
    expect(result.queryByText('at base rate')).toBeNull();
    expect(result.queryByText('per token')).toBeNull();
    expect(result.getByLabelText(/free$/)).toBeTruthy();
  });

  it('shows the known figure and a muted dash for the missing side of a half-published price', async () => {
    givenApi({
      fetchModels: [
        {
          ...TEXT_ONLY,
          pricing: { prompt: 0.0000025, completion: null },
        },
      ],
    });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText('Text One')).toBeTruthy());

    // Known side as callout, missing side as muted dash; full sentence in the spoken label.
    expect(result.getByText('In $2.5')).toBeTruthy();
    expect(result.getByText('Out —')).toBeTruthy();
    expect(result.queryByText('output not priced')).toBeNull();
    expect(result.queryByText('Incomplete price')).toBeNull();
    expect(result.getByLabelText(/output not priced/)).toBeTruthy();
  });

  it('names a missing input side the same way, when only output is priced', async () => {
    givenApi({
      fetchModels: [
        {
          ...TEXT_ONLY,
          pricing: { prompt: null, completion: 0.000002 },
        },
      ],
    });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText('Text One')).toBeTruthy());

    expect(result.getByText('Out $2')).toBeTruthy();
    expect(result.getByText('In —')).toBeTruthy();
    expect(result.queryByText('input not priced')).toBeNull();
    expect(result.queryByText('Incomplete price')).toBeNull();
    expect(result.getByLabelText(/input not priced/)).toBeTruthy();
  });

  it('drops rows whose id cannot be navigated to, and falls back to the id for blank names', async () => {
    givenApi({
      fetchModels: [
        MODEL,
        { ...MODEL, id: '', canonical_slug: '', name: 'Empty Id Row' },
        { ...MODEL, id: '   ', canonical_slug: 'blank', name: 'Blank Id Row' },
        { ...MODEL, id: 'acme//gap', canonical_slug: 'acme//gap', name: 'Gap Row' },
        { ...MODEL, id: 'acme/../x', canonical_slug: 'acme/../x', name: 'Traversal Row' },
        { ...MODEL, id: 'acme/./x', canonical_slug: 'acme/./x', name: 'Dot Row' },
        {
          ...MODEL,
          id: 'acme/blank-name',
          canonical_slug: 'acme/blank-name',
          name: '',
        },
        {
          ...MODEL,
          id: 'acme/spaces-name',
          canonical_slug: 'acme/spaces-name',
          name: '   ',
        },
      ],
    });
    const result = await renderScreen(<ModelsScreen />);

    // Only usable rows count in the header.
    await waitFor(() => expect(result.getByText(/3 models in the catalog/)).toBeTruthy());
    expect(result.getByText('GPT-4o')).toBeTruthy();
    for (const dropped of ['Empty Id Row', 'Blank Id Row', 'Gap Row', 'Traversal Row', 'Dot Row']) {
      expect(result.queryByText(dropped)).toBeNull();
    }
    // Blank names fall back to the id instead of rendering an empty title.
    expect(result.getByText('acme/blank-name')).toBeTruthy();
    expect(result.getByText('acme/spaces-name')).toBeTruthy();
  });
});

describe('filtered-empty copy with both filters active', () => {
  it('names Free only alongside the search term', async () => {
    const result = await renderCatalog();

    await fireEvent.press(result.getByLabelText('Free only'));
    await userEvent.type(await result.findByTestId('models-search'), 'gpt');

    await waitFor(() => expect(result.getByText('No free models match “gpt”')).toBeTruthy());
    // Copy must name clearing both search and Free only.
    expect(
      result.getByText(
        /Clearing both search and Free only \(button below\) shows the full catalog again/
      )
    ).toBeTruthy();
    expect(
      result.queryByText(/Turning Free only off or clearing search shows matches again/)
    ).toBeNull();
  });
});

describe('clear-search focus restoration', () => {
  it('returns focus to the search field when the clear button unmounts itself', async () => {
    const spy = jest.spyOn(AccessibilityInfo, 'setAccessibilityFocus').mockImplementation(() => {});
    try {
      const result = await renderCatalog();
      expect(result.getByPlaceholderText('Search models')).toBeTruthy();

      await userEvent.type(await result.findByTestId('models-search'), 'gpt');
      await waitFor(() => expect(result.getByText('GPT-4o')).toBeTruthy());

      await fireEvent.press(result.getByLabelText('Clear search'));

      await waitFor(() => expect(result.getByText(/4 models in the catalog/)).toBeTruthy());
      if (Platform.OS === 'ios') {
        expect(spy).toHaveBeenCalled();
      }
    } finally {
      spy.mockRestore();
    }
  });
});

describe('provider icons', () => {
  it('subscribes once per screen render, not once per row', async () => {
    const many = Array.from({ length: 6 }, (_, i) => ({
      ...MODEL,
      id: `acme/model-${i}`,
      canonical_slug: `acme/model-${i}`,
      name: `Model ${i}`,
    }));
    givenApi({ fetchModels: many });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText(/6 models in the catalog/)).toBeTruthy());
    await waitFor(() => expect(result.getByText('Model 5')).toBeTruthy());

    // Per-row subscription would multiply calls by row count; fewer than rows proves the hoist.
    const calls = mockedUseProviderIconsWithMeta.mock.calls.length;
    expect(calls).toBeGreaterThan(0);
    expect(calls).toBeLessThan(many.length);
  });
});

function flatStyleOf(
  node: { props: Record<string, unknown> } | undefined
): Record<string, unknown> {
  if (!node) return {};
  return (StyleSheet.flatten(node.props.style as never) ?? {}) as Record<string, unknown>;
}

describe('provider-icons retry epoch', () => {
  it('holds the epoch on an identical-map success and advances it on a map change or error recovery', () => {
    const icons = { openai: 'https://example/openai.svg' };
    const changedIcons = { openai: 'https://example/openai-v2.svg' };
    const prev = { icons, hasError: false, epoch: 100 };

    // Same map, newer stamp: hold. Changed map or error recovery: advance.
    expect(resolveIconsRetryEpoch(prev, { icons, hasError: false, epoch: 200 })).toBe(100);
    // A changed map can resolve different candidates: advance.
    expect(resolveIconsRetryEpoch(prev, { icons: changedIcons, hasError: false, epoch: 200 })).toBe(
      200
    );
    // Error → success with the same map re-enables transiently failed
    // URIs: advance.
    expect(
      resolveIconsRetryEpoch(
        { icons, hasError: true, epoch: 100 },
        { icons, hasError: false, epoch: 200 }
      )
    ).toBe(200);
    // Success → error is not a recovery: hold.
    expect(resolveIconsRetryEpoch(prev, { icons, hasError: true, epoch: 200 })).toBe(100);
  });
});

describe('result-count announcement', () => {
  it('announces the settled count after a typing pause', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      const result = await renderCatalog();

      await userEvent.type(await result.findByTestId('models-search'), 'vision');

      await waitFor(() => expect(spy).toHaveBeenCalledWith('2 of 4 models match'), {
        timeout: 3000,
      });
    } finally {
      spy.mockRestore();
    }
  });
});

describe('the pinned block and its freshness line', () => {
  it('mounts the ticking FreshnessNote, with the count as its own caption', async () => {
    // The note owns its tick, so the age escalates while the tab sits open.
    const result = await renderCatalog();

    // The note's accessible name is the visible age text.
    const freshness = result
      .getAllByRole('button')
      .find((node) => node.props.accessibilityHint === 'Show the exact time');
    expect(freshness).toBeTruthy();
    expect(freshness?.props.accessibilityLabel).toMatch(/Updated/);
    expect(result.getByText('4 models in the catalog')).toBeTruthy();
    // The count caption no longer carries the age fragment with it.
    expect(result.queryByText(/4 models in the catalog · Updated/)).toBeNull();
  });

  it('keeps the list out of automatic content-inset adjustment', async () => {
    // The pinned block, not this scroll view, clears the top inset.
    const result = await renderCatalog();

    expect(result.getByTestId('models-list').props.contentInsetAdjustmentBehavior).toBe('never');
  });

  it('pads the pinned block by the top inset the column did not spend (iOS native tabs)', async () => {
    // iOS native tabs: column pads 0, so the pinned block owes the full top inset (47pt).
    givenApi({ fetchModels: CATALOG });
    const result = await renderScreen(
      <ScreenChromeProvider chrome={{ kind: 'native-tabs' }}>
        <ModelsScreen />
      </ScreenChromeProvider>
    );
    await waitFor(() => expect(result.getByText(/4 models in the catalog/)).toBeTruthy());

    const pinned = flatStyleOf(result.getByTestId('models-pinned-controls'));
    // iOS: full inset + own step; elsewhere only the step (column already padded).
    expect(pinned.paddingTop).toBe(Platform.OS === 'ios' ? 47 + 8 : 8);
  });
});

describe('wide-screen width cap', () => {
  it('caps the list content and the pinned controls at 640, centred', async () => {
    const result = await renderCatalog();

    const content = StyleSheet.flatten(
      result.getByTestId('models-list').props.contentContainerStyle as never
    ) as Record<string, unknown>;
    expect(content.maxWidth).toBe(640);
    expect(content.width).toBe('100%');
    expect(content.alignSelf).toBe('center');

    const pinned = flatStyleOf(result.getByTestId('models-pinned-controls'));
    expect(pinned.maxWidth).toBe(640);
    expect(pinned.width).toBe('100%');
    expect(pinned.alignSelf).toBe('center');
  });
});

describe('web refresh on the scroll={false} branch', () => {
  const originalOS = Platform.OS;

  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
  });

  it('renders the Screen web Refresh button on web and pressing it refetches', async () => {
    setWebPlatform();
    const result = await renderCatalog();
    (mockedOpenrouter.fetchModels as jest.Mock).mockClear();

    // The web Refresh button names the data's age once a read has answered.
    expect(result.getByTestId('screen-web-refresh').props.accessibilityLabel).toMatch(
      /^Refresh, Updated /
    );

    await fireEvent.press(result.getByTestId('screen-web-refresh'));

    await waitFor(() => expect(mockedOpenrouter.fetchModels).toHaveBeenCalled());
  });
});

describe('sort comparators', () => {
  const base = { canonical_slug: 'x/y', created: 0, context_length: null } as unknown as Record<
    string,
    unknown
  >;
  const m = (over: Record<string, unknown>) => ({ ...base, ...over }) as never;
  it('context largest first, null last', () => {
    const big = m({ id: 'a/big', name: 'Big', context_length: 200_000 });
    const small = m({ id: 'a/small', name: 'Small', context_length: 8_000 });
    const none = m({ id: 'a/none', name: 'None', context_length: null });
    expect(
      [none, small, big]
        .sort((a, b) => compareModels(a, b, 'context'))
        .map((x: never) => (x as { id: string }).id)
    ).toEqual(['a/big', 'a/small', 'a/none']);
  });
  it('price cheapest first, unpriced last, name tiebreak', () => {
    // Numeric per-token rates, as the schema delivers them (strings would null out).
    const cheap = m({
      id: 'a/cheap',
      name: 'Cheap',
      pricing: { prompt: 0.000001, completion: 0.000001 },
    });
    const pricey = m({
      id: 'a/pricey',
      name: 'Pricey',
      pricing: { prompt: 0.00001, completion: 0.00001 },
    });
    const unpriced = m({
      id: 'a/unpriced',
      name: 'Unpriced',
      pricing: { prompt: null, completion: null },
    });
    expect(
      [unpriced, pricey, cheap]
        .sort((a, b) => compareModels(a, b, 'price'))
        .map((x: never) => (x as { id: string }).id)
    ).toEqual(['a/cheap', 'a/pricey', 'a/unpriced']);
  });
  it('price ties break by name, and half-priced rows sort last with the unpriced', () => {
    const beta = m({
      id: 'a/beta',
      name: 'Beta',
      pricing: { prompt: 0.000001, completion: 0.000001 },
    });
    const alpha = m({
      id: 'a/alpha',
      name: 'Alpha',
      pricing: { prompt: 0.000001, completion: 0.000001 },
    });
    const half = m({
      id: 'a/half',
      name: 'Half',
      pricing: { prompt: 0.0000001, completion: null },
    });
    expect(
      [beta, half, alpha]
        .sort((a, b) => compareModels(a, b, 'price'))
        .map((x: never) => (x as { id: string }).id)
    ).toEqual(['a/alpha', 'a/beta', 'a/half']);
  });
  it('overflowing per-million prices are null, never Infinity', () => {
    expect(pricePerMillion(1e303)).toBeNull();
    expect(
      blendedPerMillion(m({ pricing: { prompt: 1e302, completion: 1e302 } }) as never)
    ).toBeNull();
  });
  it('negative per-token prices are null, never a negative price', () => {
    // The -1 sentinel (or any negative) reads as unknown, never a negative price.
    expect(pricePerMillion(-1)).toBeNull();
    expect(pricePerMillion(-0.0000025)).toBeNull();
    expect(pricePerMillion(0)).toBe(0);
    expect(
      blendedPerMillion(m({ pricing: { prompt: -1, completion: 0.000002 } }) as never)
    ).toBeNull();
  });
  it('name A-Z and newest first', () => {
    const b = m({ id: 'a/b', name: 'Beta', created: 10 });
    const a = m({ id: 'a/a', name: 'Alpha', created: 20 });
    expect(compareModels(a, b, 'name')).toBeLessThan(0);
    expect(compareModels(a, b, 'newest')).toBeLessThan(0);
  });
});

describe('catalog row usability', () => {
  const row = (over: Record<string, unknown>) =>
    ({ canonical_slug: 'x/y', created: 0, context_length: null, ...over }) as never;

  it('accepts ordinary author/slug ids, dotted slugs and :free variants', () => {
    expect(isCatalogModelId('openai/gpt-4o')).toBe(true);
    expect(isCatalogModelId('amazon/nova-lite-1.0')).toBe(true);
    expect(isCatalogModelId('acme/model-1:free')).toBe(true);
    expect(isCatalogModelId('bare-id')).toBe(true);
  });

  it('rejects empty, whitespace, and empty/dot-segment ids like encodeModelId', () => {
    for (const bad of [
      '',
      '   ',
      ' openai/gpt-4o',
      'openai/gpt 4o',
      '/gpt-4o',
      'openai/',
      'openai//gpt-4o',
      'openai/./gpt-4o',
      'openai/../gpt-4o',
      '.',
      '..',
      'openai/gpt%204o',
      'openai\\gpt',
      'x'.repeat(257),
    ]) {
      expect(isCatalogModelId(bad)).toBe(false);
    }
  });

  it('rejects ids carrying invisible format characters, contiguous ranges included', () => {
    // Invisible format ranges (U+200B-200F, U+2060-206F) drop the row, like the fetch path.
    for (const bad of [
      'acme/mo​del',
      'acme/mo‌del',
      'acme/mo‍del',
      'acme/mo⁠del',
      'acme/mo⁤del',
      'acme/mo⁯del',
      '​acme/model',
    ]) {
      expect(isCatalogModelId(bad)).toBe(false);
    }
  });

  it('rejects non-string ids and drops null/number rows instead of throwing', () => {
    // Seeds bypass schema/restore validation: typeof guards run before any access.
    for (const bad of [undefined, null, 42, {}, []] as never[]) {
      expect(isCatalogModelId(bad)).toBe(false);
    }
    const kept = usableCatalogModels([
      row({ id: 'a/one' }),
      null,
      42,
      'a/two',
      undefined,
      row({ id: 'a/three' }),
    ] as never);
    expect(kept.map((x: { id: string }) => x.id)).toEqual(['a/one', 'a/three']);
  });

  it('filters unusable rows and keeps the usable ones in order', () => {
    const kept = usableCatalogModels([
      row({ id: 'a/one' }),
      row({ id: '' }),
      row({ id: 'a/../two' }),
      row({ id: 'a/three' }),
    ]);
    expect(kept.map((x: { id: string }) => x.id)).toEqual(['a/one', 'a/three']);
    expect(usableCatalogModels(undefined)).toEqual([]);
    expect(usableCatalogModels(null)).toEqual([]);
  });

  it('shows the trimmed name, or the id when the name is missing or blank', () => {
    expect(modelDisplayName(row({ id: 'a/one', name: ' One ' }))).toBe('One');
    expect(modelDisplayName(row({ id: 'a/one', name: '' }))).toBe('a/one');
    expect(modelDisplayName(row({ id: 'a/one', name: '   ' }))).toBe('a/one');
    expect(modelDisplayName(row({ id: 'a/one', name: null }))).toBe('a/one');
    expect(modelDisplayName(row({ id: 'a/one' }))).toBe('a/one');
  });

  it('treats a non-string name as absent instead of throwing on `.trim`', () => {
    // A non-string name has no .trim to call.
    expect(modelDisplayName(row({ id: 'a/one', name: 42 }))).toBe('a/one');
    expect(modelDisplayName(row({ id: 'a/one', name: { text: 'One' } }))).toBe('a/one');
  });

  it('rejects ids with unpaired surrogates, which throw URIError when encoded', () => {
    // A lone surrogate throws when percent-encoded; a well-formed pair stays accepted.
    expect(isCatalogModelId('a/\uD800')).toBe(false);
    expect(isCatalogModelId('a/\uDC00x')).toBe(false);
    expect(isCatalogModelId('a/\uD800x')).toBe(false);
    expect(isCatalogModelId('a/x\uDC00')).toBe(false);
    expect(isCatalogModelId('a/😀')).toBe(true);
    const kept = usableCatalogModels([row({ id: 'a/\uD800' }), row({ id: 'a/two' })]);
    expect(kept.map((x: { id: string }) => x.id)).toEqual(['a/two']);
  });

  it('dedupes duplicate valid ids first-wins instead of key-colliding', () => {
    // Duplicate ids would key-collide and inflate counts; first wins (like useModel's find).
    const kept = usableCatalogModels([
      row({ id: 'a/one', name: 'First' }),
      row({ id: 'a/one', name: 'Second' }),
      row({ id: 'a/two', name: 'Other' }),
      row({ id: 'a/one', name: 'Third' }),
    ]);
    expect(kept.map((x: { id: string }) => x.id)).toEqual(['a/one', 'a/two']);
    expect(kept[0]?.name).toBe('First');
  });
});

describe('catalog row navigation and the double-tap lock', () => {
  it('pushes the detail route once with the raw catalog id', async () => {
    givenApi({ fetchModels: [MODEL] });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText('GPT-4o')).toBeTruthy());

    await fireEvent.press(result.getByLabelText(/GPT-4o, openai/));

    expect(routerMock.push).toHaveBeenCalledTimes(1);
    expect(routerMock.push).toHaveBeenCalledWith({
      pathname: '/model/[id]',
      params: { id: 'openai/gpt-4o' },
    });
  });

  it('ignores a second synchronous tap and releases after the failsafe', async () => {
    givenApi({ fetchModels: [MODEL] });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText('GPT-4o')).toBeTruthy());
    const row = result.getByLabelText(/GPT-4o, openai/);

    // Real timers deliberately: fake clocks leak into later waitFors in this file.
    await fireEvent.press(row);
    await fireEvent.press(row);
    expect(routerMock.push).toHaveBeenCalledTimes(1);

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1600));
    });
    await fireEvent.press(row);
    expect(routerMock.push).toHaveBeenCalledTimes(2);
  });

  it('pushes the catalog id, not the display name, for a blank-name row', async () => {
    givenApi({
      fetchModels: [
        { ...MODEL, id: 'acme/blank-name', canonical_slug: 'acme/blank-name', name: '' },
      ],
    });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText('acme/blank-name')).toBeTruthy());

    await fireEvent.press(result.getByLabelText(/acme\/blank-name, acme ·/));

    expect(routerMock.push).toHaveBeenCalledWith({
      pathname: '/model/[id]',
      params: { id: 'acme/blank-name' },
    });
  });
});

describe('offline first load', () => {
  it('shows the offline error with an honest caption instead of an endless loading skeleton', async () => {
    givenApi({ fetchModels: CATALOG });
    onlineManager.setOnline(false);
    try {
      const result = await renderScreen(<ModelsScreen />);

      await waitFor(() => expect(result.getByText('You are offline.')).toBeTruthy());
      expect(result.getByText('Offline — the catalog has not loaded')).toBeTruthy();
      expect(result.queryByText('Loading the public catalog')).toBeNull();
      expect(result.queryByLabelText('Loading the public catalog')).toBeNull();
      // Paused, not busy: disabled without a spinner.
      const retry = result.getByLabelText('Try again');
      expect(retry.props.accessibilityState).toMatchObject({ disabled: true });
      expect(retry.props.accessibilityState.busy).not.toBe(true);
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it('keeps a settled real error when connectivity drops instead of swapping in synthetic offline', async () => {
    givenApiFailure(
      'fetchModels',
      new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' })
    );
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() =>
      expect(result.getByText('OpenRouter returned a server error.')).toBeTruthy()
    );

    onlineManager.setOnline(false);
    try {
      await act(async () => {});
      expect(result.getByText('OpenRouter returned a server error.')).toBeTruthy();
      expect(result.queryByText('You are offline.')).toBeNull();
    } finally {
      onlineManager.setOnline(true);
    }
  });
});

describe('cold launch while the persisted restore is in flight', () => {
  it('shows the skeleton instead of flashing offline until the restore settles', async () => {
    givenApi({ fetchModels: CATALOG });
    // Restore in flight: pending + offline + no data must not read as "nothing stored".
    markPublicRestoreStarted();
    onlineManager.setOnline(false);
    try {
      const result = await renderScreen(<ModelsScreen />);

      await waitFor(() => expect(result.getByLabelText('Loading the public catalog')).toBeTruthy());
      expect(result.queryByText('You are offline.')).toBeNull();
      expect(result.queryByText('Offline — the catalog has not loaded')).toBeNull();

      // Restore settles empty: now the offline error is honest.
      await act(async () => {
        markPublicRestoreSettled();
      });
      await waitFor(() => expect(result.getByText('You are offline.')).toBeTruthy());
    } finally {
      onlineManager.setOnline(true);
      markPublicRestoreSettled();
    }
    await act(async () => {});
  });
});

describe('offline-safe pull-to-refresh', () => {
  function refreshControlOf(result: Awaited<ReturnType<typeof renderScreen>>) {
    return (
      result.getByTestId('models-list').props as {
        refreshControl: { props: { onRefresh: () => void; refreshing: boolean } };
      }
    ).refreshControl.props;
  }

  it('releases the latch while offline instead of spinning forever', async () => {
    givenApi({ fetchModels: CATALOG, fetchProviderIcons: [] });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText(/4 models in the catalog/)).toBeTruthy());

    // Offline refetch promises never settle; the latch must release anyway.
    onlineManager.setOnline(false);
    try {
      refreshControlOf(result).onRefresh();
      await waitFor(() => expect(refreshControlOf(result).refreshing).toBe(false));
    } finally {
      onlineManager.setOnline(true);
    }
    await act(async () => {});
  });

  it('invalidates the provider-icons query so failed logos can recover on pull', async () => {
    givenApi({ fetchModels: CATALOG, fetchProviderIcons: [] });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText(/4 models in the catalog/)).toBeTruthy());
    (mockedOpenrouter.fetchProviderIcons as jest.Mock).mockClear();

    await act(async () => {
      refreshControlOf(result).onRefresh();
    });

    await waitFor(() => expect(mockedOpenrouter.fetchProviderIcons).toHaveBeenCalled());
  });

  it('tints the pull spinner textTertiary in both tints and disables it inside a Retry-After wait', async () => {
    // The control renders inside Screen to read its deadline-retired disabled state;
    // a future retryAfterUntil must arrive as enabled:false, tinted textTertiary.
    givenApiFailure(
      'fetchModels',
      new ApiError({
        kind: 'server',
        message: 'OpenRouter is busy.',
        retryAfterUntil: Date.now() + 60_000,
      })
    );
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText('OpenRouter is busy.')).toBeTruthy());

    await waitFor(() => {
      // No by-type query in RNTL: walk the list's fiber subtree for the RefreshControl.
      type FiberLike = {
        type?: unknown;
        child?: FiberLike | null;
        sibling?: FiberLike | null;
        memoizedProps?: Record<string, unknown> | null;
      };
      const listFiber = result.getByTestId('models-list')
        .unstable_fiber as unknown as FiberLike | null;
      let controlProps: Record<string, unknown> | null = null;
      const stack: FiberLike[] = listFiber ? [listFiber] : [];
      while (stack.length > 0) {
        const fiber = stack.pop() as FiberLike;
        if (fiber.type === RefreshControl) {
          controlProps = fiber.memoizedProps ?? null;
          break;
        }
        if (fiber.sibling) stack.push(fiber.sibling);
        if (fiber.child) stack.push(fiber.child);
      }
      expect(controlProps).toBeTruthy();
      const props = controlProps as {
        tintColor?: string;
        colors?: string[];
        enabled?: boolean;
      };
      expect(props.enabled).toBe(false);
      expect(props.colors).toHaveLength(1);
      expect(props.colors?.[0]).toBe(props.tintColor);
      expect([darkTheme.colors.textTertiary, lightTheme.colors.textTertiary]).toContain(
        props.colors?.[0]
      );
      expect([darkTheme.colors.accent, lightTheme.colors.accent]).not.toContain(props.colors?.[0]);
    });
  });
});

describe('row spoken price labels', () => {
  it('announces the correct missing side, free state and unit per row', async () => {
    givenApi({
      fetchModels: [
        {
          ...TEXT_ONLY,
          id: 'acme/unknown-1',
          canonical_slug: 'acme/unknown-1',
          name: 'Unknown One',
          pricing: { prompt: null, completion: null },
        },
        {
          ...TEXT_ONLY,
          id: 'acme/half-in',
          canonical_slug: 'acme/half-in',
          name: 'Half In',
          pricing: { prompt: 0.0000025, completion: null },
        },
        {
          ...TEXT_ONLY,
          id: 'acme/half-out',
          canonical_slug: 'acme/half-out',
          name: 'Half Out',
          pricing: { prompt: null, completion: 0.000002 },
        },
        MODEL,
        VISION_FREE,
      ],
    });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText('Unknown One')).toBeTruthy());

    expect(
      result.getByLabelText(/Unknown One, acme · 8K context, price not published/)
    ).toBeTruthy();
    expect(
      result.getByLabelText(
        /Half In, acme · 8K context, input \$2\.5, output not priced, per 1M tokens/
      )
    ).toBeTruthy();
    expect(
      result.getByLabelText(
        /Half Out, acme · 8K context, input not priced, output \$2 per 1M tokens/
      )
    ).toBeTruthy();
    expect(
      result.getByLabelText(
        /GPT-4o, openai · 128K context, input \$2\.5, output \$10, per 1M tokens/
      )
    ).toBeTruthy();
    expect(result.getByLabelText(/Vision One Free, acme · 32K context, free$/)).toBeTruthy();
  });

  it('shows a single Free in the price column for a plain free row', async () => {
    givenApi({ fetchModels: [VISION_FREE] });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText('Vision One Free')).toBeTruthy());

    expect(result.getByText('Free')).toBeTruthy();
    expect(result.queryByText('In $0')).toBeNull();
    expect(result.queryByText('Out $0')).toBeNull();
  });
});

describe('empty catalog vs unusable catalog vs no match', () => {
  it('keeps catalog-empty copy when the route answered empty, even with a search typed', async () => {
    givenApi({ fetchModels: [] });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText('The catalog came back empty')).toBeTruthy());

    await userEvent.type(await result.findByTestId('models-search'), 'zzz');

    expect(result.getByText('The catalog came back empty')).toBeTruthy();
    expect(result.queryByText(/No models match/)).toBeNull();
    expect(result.queryByText('Clear search and filters')).toBeNull();
  });

  it('names the all-unusable answer instead of claiming the server returned nothing', async () => {
    givenApi({
      fetchModels: [
        { ...MODEL, id: '', canonical_slug: '', name: 'Empty Id Row' },
        { ...MODEL, id: 'acme//gap', canonical_slug: 'acme//gap', name: 'Gap Row' },
      ],
    });
    const result = await renderScreen(<ModelsScreen />);

    await waitFor(() => expect(result.getByText('No usable models in the catalog')).toBeTruthy());
    expect(result.getByText(/could not use/)).toBeTruthy();
    expect(result.getByText('0 usable models in the catalog')).toBeTruthy();
    expect(result.queryByText('The catalog came back empty')).toBeNull();
    expect(result.queryByText('0 models in the catalog')).toBeNull();
  });

  it('disables the unusable-catalog Try again while paused offline, busy while fetching', async () => {
    givenApi({
      fetchModels: [{ ...MODEL, id: '', canonical_slug: '', name: 'Empty Id Row' }],
    });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText('No usable models in the catalog')).toBeTruthy());

    onlineManager.setOnline(false);
    try {
      await act(async () => {
        fireEvent.press(result.getByLabelText('Try again'));
      });
      await waitFor(() => expectTryAgainState(result, { disabled: true, busy: false }));
    } finally {
      onlineManager.setOnline(true);
    }
    await act(async () => {});
  });
});

describe('sort hints state the real treatment of unpriced rows', () => {
  it('qualifies price, newest and context hints', async () => {
    const result = await renderCatalog();

    expect(result.getByLabelText('Price').props.accessibilityHint).toContain(
      'without a complete price last'
    );
    // The metric is the blended 1M-in + 1M-out sum the comparator uses.
    expect(result.getByLabelText('Price').props.accessibilityHint).toContain(
      'blended price per million tokens (1M in + 1M out), cheapest first'
    );
    expect(result.getByLabelText('Newest').props.accessibilityHint).toContain(
      'without a date last'
    );
    expect(result.getByLabelText('Context').props.accessibilityHint).toContain(
      'without a known context last'
    );
  });
});

describe('pill treatment and wrapping', () => {
  it('presses unselected pills to the sunken-level wash and darkens a selected pill on press/hover', () => {
    // Pressed-on-sunken is the visible step on a sunken rest (light theme).
    const flat = (style: ReturnType<typeof pillStyle>) =>
      StyleSheet.flatten(style as never) as Record<string, unknown>;

    const unselectedPressed = flat(pillStyle(lightTheme, false, true));
    expect(unselectedPressed.backgroundColor).toBe(lightTheme.colors.surfacePressedSunken);
    const unselectedHovered = flat(pillStyle(lightTheme, false, false, true));
    expect(unselectedHovered.backgroundColor).toBe(lightTheme.colors.surfacePressedSunken);

    // Selected: fill stays, border darkens to accentPressed on press and hover.
    const selectedHovered = flat(pillStyle(lightTheme, true, false, true));
    expect(selectedHovered.backgroundColor).toBe(lightTheme.colors.selectedSubtle);
    expect(selectedHovered.borderColor).toBe(lightTheme.colors.accentPressed);
    const selectedPressed = flat(pillStyle(lightTheme, true, true));
    expect(selectedPressed.backgroundColor).toBe(lightTheme.colors.selectedSubtle);
    expect(selectedPressed.borderColor).toBe(lightTheme.colors.accentPressed);
    // At rest the selected border is the accent, untouched.
    expect(flat(pillStyle(lightTheme, true, false)).borderColor).toBe(lightTheme.colors.accent);
  });

  it('reserves a visible 1.5pt border on every pill, selected or not', async () => {
    const result = await renderCatalog();

    // The host element carries the Pressable style resolved at rest.
    const selected = flatStyleOf(result.getByLabelText('Name'));
    const resting = flatStyleOf(result.getByLabelText('Price'));
    expect(selected.borderWidth).toBe(1.5);
    expect(resting.borderWidth).toBe(1.5);
    // Unselected keeps borderStrong, selected the accent; no opacity dim.
    expect(resting.borderColor).not.toBe(selected.borderColor);
    expect(selected.backgroundColor).not.toBe(resting.backgroundColor);
    expect(selected.opacity).toBeUndefined();
    expect(resting.opacity).toBeUndefined();
  });

  it('lets the sort row wrap instead of clipping Newest behind Free only', async () => {
    const result = await renderCatalog();

    const group = result.getByLabelText('Sort models');
    expect(flatStyleOf(group).flexWrap).toBe('wrap');
    expect(result.getByLabelText('Newest')).toBeTruthy();
  });

  it('stacks Free only beneath a full-width sort row instead of sharing its line', async () => {
    const result = await renderCatalog();

    const group = result.getByLabelText('Sort models');
    // Full width, so all four sort chips share one line at default type.
    expect(flatStyleOf(group).alignSelf).toBe('stretch');
    const controls = group.parent;
    expect(controls).toBeTruthy();
    // Column (no row direction), left-aligned: Free only no longer floats
    // vertically centred against two wrapped lines of sort chips.
    expect(flatStyleOf(controls!).flexDirection).toBeUndefined();
    expect(flatStyleOf(controls!).alignItems).toBe('flex-start');
  });

  it('states the price unit once, on one line, in the column header', async () => {
    const result = await renderCatalog();

    const header = await result.findByTestId('models-column-header', {
      includeHiddenElements: true,
    });
    const unit = result.getByText('Per 1M tokens', { includeHiddenElements: true });
    expect(unit.props.numberOfLines).toBe(1);
    expect(header).toBeTruthy();
    expect(result.queryByText('In · per 1M', { includeHiddenElements: true })).toBeNull();
  });
});

describe('web keyboard support for sort radios and the free-only checkbox', () => {
  const originalOS = Platform.OS;

  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
  });

  it('roves the tab stop, exposes aria-checked, and moves selection with arrows/Home/End/Space', async () => {
    setWebPlatform();
    const result = await renderCatalog();

    const name = result.getByRole('radio', { name: 'Name' });
    const price = result.getByRole('radio', { name: 'Price' });
    expect(name.props.tabIndex).toBe(0);
    expect(price.props.tabIndex).toBe(-1);
    // This renderer surfaces aria-checked via accessibilityState.checked.
    const ariaChecked = (node: { props: Record<string, unknown> }) =>
      node.props['aria-checked'] ??
      (node.props.accessibilityState as { checked?: boolean } | undefined)?.checked;
    expect(ariaChecked(name)).toBe(true);
    expect(ariaChecked(price)).toBe(false);

    const key = (node: unknown, k: string) =>
      fireEvent(node as never, 'onKeyDown', { key: k, repeat: false, preventDefault: jest.fn() });
    const checked = (label: string) => ariaChecked(result.getByRole('radio', { name: label }));

    await key(name, 'ArrowRight');
    await waitFor(() => expect(checked('Context')).toBe(true));
    await key(result.getByRole('radio', { name: 'Context' }), 'End');
    await waitFor(() => expect(checked('Newest')).toBe(true));
    await key(result.getByRole('radio', { name: 'Newest' }), 'ArrowRight');
    await waitFor(() => expect(checked('Name')).toBe(true));
    await key(price, ' ');
    await waitFor(() => expect(checked('Price')).toBe(true));

    const free = result.getByLabelText('Free only');
    expect(free.props.tabIndex).toBe(0);
    expect(ariaChecked(free)).toBe(false);
    await key(free, ' ');
    await waitFor(() => expect(result.queryByText('GPT-4o')).toBeNull());
    expect(result.getByText('Vision One Free')).toBeTruthy();
  });
});

describe('freshness placeholder reserves the rendered box', () => {
  const originalOS = Platform.OS;

  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
  });

  it('reserves 44dp on web so the swap to FreshnessNote does not shove the controls', async () => {
    setWebPlatform();
    (mockedOpenrouter.fetchModels as jest.Mock).mockImplementation(() => new Promise(() => {}));
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByTestId('models-freshness-placeholder')).toBeTruthy());
    expect(flatStyleOf(result.getByTestId('models-freshness-placeholder')).minHeight).toBe(44);
  });
});

describe('column header', () => {
  it('is hidden from assistive technology and labels the fixed price column', async () => {
    givenApi({ fetchModels: CATALOG });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText('GPT-4o')).toBeTruthy());

    const header = result.getByTestId('models-column-header', { includeHiddenElements: true });
    expect(header.props.accessibilityElementsHidden).toBe(true);
    expect(result.getByText('Per 1M tokens', { includeHiddenElements: true })).toBeTruthy();
    const priceHeader = header.children[1] as unknown as { props: Record<string, unknown> };
    // At least the figures' column width; the one-line label may run left of it.
    expect(flatStyleOf(priceHeader).minWidth).toBe(
      priceColumnWidthForFontScale(PixelRatio.getFontScale())
    );
    // The label's right edge aligns over the figures, not the gutter:
    // it compensates for the chevron lane (16dp chevron + `md` row gap)
    // the rows' figures stop short of the gutter by (#2).
    expect(flatStyleOf(priceHeader).marginEnd).toBe(Spacing.lg + Spacing.md);
  });
});

describe('large Dynamic Type', () => {
  it('caps the scaled price column at 150dp so the name column survives AX3+', () => {
    // Scales at/above 1.3x, capped at 150dp so the name column survives.
    expect(priceColumnWidthForFontScale(1.2)).toBe(92);
    expect(priceColumnWidthForFontScale(1.3)).toBe(120);
    expect(priceColumnWidthForFontScale(1.5)).toBe(138);
    expect(priceColumnWidthForFontScale(2)).toBe(150);
    expect(priceColumnWidthForFontScale(3)).toBe(150);
  });

  it('scales the price column and uncaps the name at large type sizes', async () => {
    // A mid-session fontScale change must resize the column without remounting.
    const changeHandlers: ((event: {
      window: { width: number; height: number; scale: number; fontScale: number };
      screen: { width: number; height: number; scale: number; fontScale: number };
    }) => void)[] = [];
    const dimensionsSpy = jest.spyOn(Dimensions, 'addEventListener').mockImplementation(((
      type: string,
      handler: never
    ) => {
      if (type === 'change') changeHandlers.push(handler);
      return { remove: jest.fn() };
    }) as never);
    try {
      givenApi({ fetchModels: CATALOG });
      const result = await renderScreen(<ModelsScreen />);
      await waitFor(() => expect(result.getByText('GPT-4o')).toBeTruthy());
      expect(changeHandlers.length).toBeGreaterThan(0);

      const frame = { width: 360, height: 740, scale: 2, fontScale: 1.5 };
      await act(async () => {
        for (const handler of changeHandlers) handler({ window: frame, screen: frame });
      });

      expect(flatStyleOf(result.getAllByTestId('model-price-column')[0]).width).toBe(138);
      // The price column reserves the two-line pair height.
      expect(flatStyleOf(result.getAllByTestId('model-price-column')[0]).minHeight).toBeGreaterThan(
        0
      );
      expect(result.getByText('GPT-4o').props.numberOfLines).toBeUndefined();
    } finally {
      dimensionsSpy.mockRestore();
    }
  });
});

describe('local state does not outlive a wipe', () => {
  it('clears the typed search and filters when Delete-all runs', async () => {
    const result = await renderCatalog();

    await userEvent.type(await result.findByTestId('models-search'), 'gpt');
    await waitFor(() => expect(result.getByText('GPT-4o')).toBeTruthy());
    await fireEvent.press(result.getByLabelText('Free only'));
    await waitFor(() => expect(result.getByText('No free models match “gpt”')).toBeTruthy());

    // The reset reorders to the full catalog, so it must land at the top.
    const prototype = FlatList.prototype as unknown as {
      scrollToOffset: (params: { offset: number; animated?: boolean }) => void;
    };
    const scrollSpy = jest.spyOn(prototype, 'scrollToOffset').mockImplementation(() => undefined);
    try {
      await act(async () => {
        await clearAllLocalData();
      });
      expect(scrollSpy).toHaveBeenCalledWith({ offset: 0, animated: false });
    } finally {
      scrollSpy.mockRestore();
    }

    expect(result.getByTestId('models-search').props.value).toBe('');
    expect(result.getByLabelText('Free only').props.accessibilityState).toMatchObject({
      checked: false,
    });
    await waitFor(() => expect(result.getByText(/4 models in the catalog/)).toBeTruthy());
  });
});

describe('a blurred Models tab', () => {
  it('does not pay for the default name sort while hidden', async () => {
    // NativeTabs mounts at launch: blurred, the list falls back to raw catalog order.
    givenApi({ fetchModels: [VISION_PRO, MODEL, TEXT_ONLY] });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText(/3 models in the catalog/)).toBeTruthy());
    const rowNames = () =>
      result.getAllByText(/^(Vision Pro|GPT-4o|Text One)$/).map((node) => node.props.children);
    await waitFor(() => expect(rowNames()).toEqual(['GPT-4o', 'Text One', 'Vision Pro']));

    setIsFocused(false);
    try {
      onlineManager.setOnline(false);
      await act(async () => {});
      await waitFor(() => expect(rowNames()).toEqual(['Vision Pro', 'GPT-4o', 'Text One']));
    } finally {
      setIsFocused(true);
      onlineManager.setOnline(true);
    }
  });
});

describe('returning from the detail screen', () => {
  it('restores accessibility focus to the row that was opened', async () => {
    givenApi({ fetchModels: CATALOG });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText('GPT-4o')).toBeTruthy());

    await fireEvent.press(result.getByLabelText(/GPT-4o, openai/));
    expect(routerMock.push).toHaveBeenCalledTimes(1);

    const spy = jest.spyOn(AccessibilityInfo, 'setAccessibilityFocus').mockImplementation(() => {});
    try {
      // Blur then regain focus (paired with the online toggle the screen observes).
      setIsFocused(false);
      onlineManager.setOnline(false);
      await act(async () => {});
      spy.mockClear();

      setIsFocused(true);
      onlineManager.setOnline(true);
      await act(async () => {});

      if (Platform.OS === 'ios') {
        expect(spy).toHaveBeenCalled();
      }
    } finally {
      spy.mockRestore();
      setIsFocused(true);
      onlineManager.setOnline(true);
    }
  });
});

describe('web catalog row keyboard navigation', () => {
  const originalOS = Platform.OS;

  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
  });

  const key = (node: unknown, k: string) =>
    fireEvent(node as never, 'onKeyDown', { key: k, repeat: false, preventDefault: jest.fn() });
  const tabIndexOf = (result: Awaited<ReturnType<typeof renderScreen>>, label: RegExp) =>
    result.getByLabelText(label).props.tabIndex;

  it('moves the roving anchor with ArrowDown, End and Home between mounted rows', async () => {
    setWebPlatform();
    const result = await renderCatalog();

    // Name order; only the anchor row is a tab stop.
    expect(tabIndexOf(result, /GPT-4o, openai/)).toBe(0);
    expect(tabIndexOf(result, /Text One, acme/)).toBe(-1);

    await key(result.getByLabelText(/GPT-4o, openai/), 'ArrowDown');
    await waitFor(() => expect(tabIndexOf(result, /Text One, acme/)).toBe(0));
    expect(tabIndexOf(result, /GPT-4o, openai/)).toBe(-1);

    await key(result.getByLabelText(/Text One, acme/), 'End');
    await waitFor(() => expect(tabIndexOf(result, /Vision Pro, acme/)).toBe(0));

    await key(result.getByLabelText(/Vision Pro, acme/), 'Home');
    await waitFor(() => expect(tabIndexOf(result, /GPT-4o, openai/)).toBe(0));
    expect(tabIndexOf(result, /Vision Pro, acme/)).toBe(-1);
  });

  it('parks an End target past the window instead of committing the anchor early, and falls back on the measured row height', async () => {
    setWebPlatform();
    const prototype = FlatList.prototype as unknown as {
      scrollToIndex: (params: { index: number; animated?: boolean }) => void;
      scrollToOffset: (params: { offset: number; animated?: boolean }) => void;
      scrollToEnd: (params?: { animated?: boolean }) => void;
    };
    const scrollToIndexSpy = jest
      .spyOn(prototype, 'scrollToIndex')
      .mockImplementation(() => undefined);
    const scrollToOffsetSpy = jest
      .spyOn(prototype, 'scrollToOffset')
      .mockImplementation(() => undefined);
    const scrollToEndSpy = jest.spyOn(prototype, 'scrollToEnd').mockImplementation(() => undefined);
    try {
      givenApi({
        fetchModels: Array.from({ length: 30 }, (_, i) => ({
          ...MODEL,
          id: `acme/model-${i}`,
          canonical_slug: `acme/model-${i}`,
          name: `Model ${i}`,
        })),
      });
      const result = await renderScreen(<ModelsScreen />);
      await waitFor(() => expect(result.getByText(/30 models in the catalog/)).toBeTruthy());
      scrollToIndexSpy.mockClear();

      const firstRow = result.getByLabelText(/Model 0, acme/);
      expect(firstRow.props.tabIndex).toBe(0);
      await key(firstRow, 'End');

      // Past the window: park + scroll; do not move the anchor to an unmounted row.
      expect(scrollToIndexSpy).toHaveBeenCalledWith({ index: 29, animated: false });
      expect(result.getByLabelText(/Model 0, acme/).props.tabIndex).toBe(0);

      // Last-index fallback scrolls to the end. The handler must NOT re-call
      // scrollToIndex: it fires synchronously inside that call (re-entry loop).
      scrollToEndSpy.mockClear();
      scrollToIndexSpy.mockClear();
      await fireEvent(result.getByTestId('models-list'), 'onScrollToIndexFailed', {
        index: 29,
        highestMeasuredFrameIndex: 11,
        averageItemLength: 96,
      });
      expect(scrollToEndSpy).toHaveBeenCalledWith({ animated: false });
      expect(scrollToIndexSpy).not.toHaveBeenCalled();

      // Mid-list failure uses the measured average row height.
      scrollToOffsetSpy.mockClear();
      await fireEvent(result.getByTestId('models-list'), 'onScrollToIndexFailed', {
        index: 20,
        highestMeasuredFrameIndex: 11,
        averageItemLength: 96,
      });
      expect(scrollToOffsetSpy).toHaveBeenCalledWith({ offset: 20 * 96, animated: false });
      expect(scrollToIndexSpy).not.toHaveBeenCalled();
    } finally {
      scrollToIndexSpy.mockRestore();
      scrollToOffsetSpy.mockRestore();
      scrollToEndSpy.mockRestore();
    }
  });

  it('moves the roving anchor onto the row focus returns to from the detail screen', async () => {
    setWebPlatform();
    givenApi({ fetchModels: CATALOG });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText('GPT-4o')).toBeTruthy());
    expect(tabIndexOf(result, /GPT-4o, openai/)).toBe(0);

    await fireEvent.press(result.getByLabelText(/Text One, acme/));
    expect(routerMock.push).toHaveBeenCalledTimes(1);

    setIsFocused(false);
    onlineManager.setOnline(false);
    await act(async () => {});
    setIsFocused(true);
    onlineManager.setOnline(true);
    await act(async () => {});

    // The returned row is now the tab stop, so Tab continues from it.
    await waitFor(() => expect(tabIndexOf(result, /Text One, acme/)).toBe(0));
    expect(tabIndexOf(result, /GPT-4o, openai/)).toBe(-1);
    setIsFocused(true);
    onlineManager.setOnline(true);
  });
});

describe('catalog row focus ring', () => {
  const originalOS = Platform.OS;

  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
  });

  it('insets the web focus outline so the full ring survives at the viewport edges', async () => {
    setWebPlatform();
    givenApi({ fetchModels: CATALOG });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText('GPT-4o')).toBeTruthy());

    // Full-bleed rows: an outset ring loses its sides off-screen. Read the style
    // function off the composite fiber and call it focused, as RNW does.
    const row = result.getByLabelText(/GPT-4o, openai/);
    type FiberLike = {
      memoizedProps?: Record<string, unknown> | null;
      return?: FiberLike | null;
    };
    // Holder object: a bare let would narrow to null at the call below.
    const styleHolder: {
      fn: ((state: { pressed: boolean; hovered?: boolean; focused?: boolean }) => unknown) | null;
    } = { fn: null };
    let fiber = (row as unknown as { unstable_fiber?: FiberLike | null }).unstable_fiber ?? null;
    while (fiber) {
      const props = fiber.memoizedProps;
      if (
        props &&
        typeof props.style === 'function' &&
        typeof props.accessibilityLabel === 'string' &&
        props.accessibilityLabel.startsWith('GPT-4o')
      ) {
        styleHolder.fn = props.style as typeof styleHolder.fn;
        break;
      }
      fiber = fiber.return ?? null;
    }
    expect(styleHolder.fn).toBeTruthy();
    const flattened = StyleSheet.flatten(
      styleHolder.fn?.({ pressed: false, hovered: false, focused: true }) as never
    ) as Record<string, unknown>;
    expect(flattened.outlineWidth).toBe(2);
    expect(flattened.outlineOffset).toBe(-2);
  });
});

describe('catalog row disclosure and sort checked state', () => {
  it('renders the static-svg disclosure chevron on navigable rows', async () => {
    givenApi({ fetchModels: CATALOG });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText('GPT-4o')).toBeTruthy());
    // Walk the rendered tree for the static-SVG chevron stroke host.
    const root = (result as unknown as { root?: unknown }).root;
    expect(root).toBeTruthy();
    let pathCount = 0;
    const walk = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      const candidate = node as { type?: unknown; children?: unknown };
      if (candidate.type === 'RNSVGPath') pathCount += 1;
      const children = candidate.children;
      if (Array.isArray(children)) children.forEach(walk);
    };
    walk(root);
    expect(pathCount).toBeGreaterThan(0);

    // The chevron takes the logo's first-line offset (marginTop xxs).
    let chevronMarginTop: unknown;
    const walkStyles = (node: unknown, ancestorStyles: unknown[]): void => {
      if (!node || typeof node !== 'object') return;
      const candidate = node as {
        type?: unknown;
        props?: Record<string, unknown>;
        children?: unknown;
      };
      if (candidate.type === 'RNSVGPath') {
        for (const style of ancestorStyles) {
          const flattened = StyleSheet.flatten(style as never) as Record<string, unknown> | null;
          if (flattened && typeof flattened.marginTop === 'number') {
            chevronMarginTop = flattened.marginTop;
          }
        }
        return;
      }
      const nextAncestors = candidate.props?.style
        ? [...ancestorStyles, candidate.props.style]
        : ancestorStyles;
      if (Array.isArray(candidate.children)) {
        candidate.children.forEach((child) => walkStyles(child, nextAncestors));
      }
    };
    walkStyles(root, []);
    expect(chevronMarginTop).toBe(Spacing.xxs);
  });

  it('announces the selected sort as checked, not merely selected', async () => {
    givenApi({ fetchModels: CATALOG });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText('GPT-4o')).toBeTruthy());
    expect(result.getByLabelText('Name').props.accessibilityState).toMatchObject({
      selected: true,
      checked: true,
    });
    expect(result.getByLabelText('Price').props.accessibilityState).toMatchObject({
      selected: false,
      checked: false,
    });
  });

  it('bounds the search input and truncates a long no-match echo', async () => {
    const result = await renderCatalog();
    expect(result.getByTestId('models-search').props.maxLength).toBe(256);

    const long = 'z'.repeat(120);
    await fireEvent.changeText(result.getByTestId('models-search'), long);
    await waitFor(() => expect(result.getByText(/No models match/)).toBeTruthy());
    expect(result.queryByText(new RegExp(long))).toBeNull();
    expect(truncatedSearchEcho(long).endsWith('…')).toBe(true);
    expect(truncatedSearchEcho(long).length).toBeLessThanOrEqual(80);

    // Astral input: slicing by UTF-16 unit would leave a lone surrogate.
    const astral = `${'a'.repeat(78)}😀${'b'.repeat(20)}`;
    const echo = truncatedSearchEcho(astral);
    expect(echo.endsWith('…')).toBe(true);
    expect(echo).toContain('😀');
    const hasLoneSurrogate = (value: string) =>
      /(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(value);
    expect(hasLoneSurrogate(echo)).toBe(false);
    // Short astral input is echoed whole, never truncated mid-pair.
    expect(truncatedSearchEcho('😀😀')).toBe('😀😀');
  });

  it('offers a Try again remedy for a non-retryable first-load parse failure', async () => {
    givenApiFailure(
      'fetchModels',
      new ApiError({ kind: 'parse', message: 'The catalog could not be read.' })
    );
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText('The catalog could not be read.')).toBeTruthy());
    // Parse is non-retryable, so the screen's remedyAction carries the button.
    expect(result.getByLabelText('Try again')).toBeTruthy();
  });
});
