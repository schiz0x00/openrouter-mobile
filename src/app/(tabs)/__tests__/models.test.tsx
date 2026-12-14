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
 *
 * The Wave-2 contracts pinned below: whitespace-AND search over name/id/
 * vendor/modalities/parameters, the free-only filter, scroll-to-top on sort
 * and search clear/submit, the unit stated once (not per row), trimmed price
 * formatting, vendor-only subtitles when the context is unknown, one
 * provider-icons subscription for the whole list, and the debounced
 * result-count announcement.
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
  pillStyle,
  priceColumnWidthForFontScale,
  resolveIconsRetryEpoch,
  truncatedSearchEcho,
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

// Wrap the real hook in a counting mock: the screen must subscribe to the
// provider icons itself exactly once per render and hand the map to every
// row, never letting each VendorLogo subscribe on its own (performance#6).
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
    // While no read has answered (`countLine === null`) the In/Out column
    // header must not label empty space above the skeletons — it appears
    // only once there are real rows for it to label (#4 models half).
    (mockedOpenrouter.fetchModels as jest.Mock).mockImplementation(() => new Promise(() => {}));
    const result = await renderScreen(<ModelsScreen />);

    expect(result.getByText('Loading the public catalog')).toBeTruthy();
    expect(result.queryByText(/Per 1M tokens/)).toBeNull();
    expect(result.getByLabelText('Loading the public catalog')).toBeTruthy();
    // Every skeleton row reserves the real row's chevron lane (#2), so
    // the price block does not jump 28dp left when the data lands.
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

    // A hanging refetch: the button must read as working (busy), not as a
    // live button a second tap could fire into the in-flight refresh guard.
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

    // Offline the refetch pauses (`fetchStatus: 'paused'`, not fetching):
    // a live-looking button would invite a tap that goes nowhere, so it
    // disables without a spinner — paused, not busy.
    onlineManager.setOnline(false);
    try {
      await act(async () => {
        fireEvent.press(result.getByLabelText('Try again'));
      });
      await waitFor(() =>
        expect(result.getByLabelText('Try again').props.accessibilityState).toMatchObject({
          disabled: true,
          busy: false,
        })
      );
    } finally {
      onlineManager.setOnline(true);
    }
    await act(async () => {});
  });

  it('disables its Try again button during a Retry-After cooldown, not only while paused', async () => {
    givenApi({ fetchModels: [] });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText('The catalog came back empty')).toBeTruthy());

    // The retained empty answer refetches into a 429 naming a wait:
    // `handleRefresh` refuses silently for the duration, so the button
    // must read disabled rather than live-looking-but-dead (#5).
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
    await waitFor(() =>
      expect(result.getByLabelText('Try again').props.accessibilityState).toMatchObject({
        disabled: true,
        busy: false,
      })
    );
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
    // The suggested capability must be a token the index actually holds:
    // the image modality indexes as "image", never "vision" (a name
    // substring only), so advising "vision" sent readers to zero results.
    expect(result.getByText(/capability like “image” or “tools”/)).toBeTruthy();
    expect(result.queryByText(/capability like “vision”/)).toBeNull();

    // Clearing the search brings the catalog back rather than leaving the
    // empty state up: the fix the empty state offers has to work.
    await fireEvent.press(result.getByText('Clear search and filters'));
    await waitFor(() => expect(result.getByText('GPT-4o')).toBeTruthy());
  });
});

describe('catalog search', () => {
  it('matches every whitespace token (AND), across capability fields', async () => {
    givenApi({ fetchModels: CATALOG });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText(/4 models in the catalog/)).toBeTruthy());

    // "vision" alone is a name substring; "image" exists only in the
    // modalities and "tools" only in supported_parameters. AND semantics
    // over all of them leaves exactly the two vision-capable models.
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

    // The first eight tokens all match this model; the ninth ("zzz")
    // must exclude it. The old `.slice(0, 8)` dropped the ninth and
    // showed the model under a count line claiming a full match (#13).
    await userEvent.type(
      await result.findByTestId('models-search'),
      'alpha bravo charlie delta echo foxtrot golf hotel zzz'
    );
    await waitFor(() => expect(result.getByText(/No models match/)).toBeTruthy());
    expect(result.queryByText(/Alpha Bravo/)).toBeNull();
  });

  it('survives non-array modalities/parameters from a seed instead of throwing while searching', async () => {
    // Defence-in-depth: restore revalidation stops these shapes from disk,
    // but in-memory writers bypass it. Spreading a number used to throw
    // inside `searchHaystack` on the first keystroke that built the index.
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

    // The surviving string entry (`text`, output) still indexes; the
    // non-array/non-string entries simply contribute no search terms.
    await userEvent.type(await result.findByTestId('models-search'), 'text');
    await waitFor(() => expect(result.getByText('Vision Pro')).toBeTruthy());

    await fireEvent.press(result.getByLabelText('Clear search'));
    await userEvent.type(await result.findByTestId('models-search'), 'image');
    await waitFor(() => expect(result.getByText(/No models match “image”/)).toBeTruthy());
  });

  it('survives a non-string name from a seed while sorting and searching', async () => {
    // `usableCatalogModels` validates only the id, so a numeric name
    // reaches both `modelDisplayName` (sort/render) and `searchHaystack`
    // (first search keystroke) — neither may call `.trim` on it.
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
    givenApi({ fetchModels: CATALOG });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText(/4 models in the catalog/)).toBeTruthy());

    // "gpt 4o" is not a substring of "GPT-4o" or "openai/gpt-4o"; tokenised
    // AND matching is what makes it findable.
    await userEvent.type(await result.findByTestId('models-search'), 'gpt 4o');

    await waitFor(() => expect(result.getByText('GPT-4o')).toBeTruthy());
    expect(result.queryByText('Vision Pro')).toBeNull();
    expect(result.getByText(/1 of 4 models matches/)).toBeTruthy();
  });
});

describe('free only', () => {
  it('hints the suffix filter, not a zero price', async () => {
    // The filter is `isFreeVariant(m.id)` alone — it never inspects price,
    // so a priced `:free` row stays listed (and shows its real price).
    // The hint must not promise "priced at zero".
    givenApi({ fetchModels: CATALOG });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText(/4 models in the catalog/)).toBeTruthy());

    const pill = result.getByLabelText('Free only');
    expect(pill.props.accessibilityHint).toBe('Show only free-variant models (:free)');
    expect(pill.props.accessibilityHint).not.toContain('priced at zero');
  });

  it('narrows the catalog to :free variants and back', async () => {
    givenApi({ fetchModels: CATALOG });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText(/4 models in the catalog/)).toBeTruthy());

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
  // The list ref is internal to the screen, so the scroll contract is pinned
  // at the prototype its ref points through: a sort change, a search clear
  // and a search submit must each call it with the top offset, unanimated.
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
    givenApi({ fetchModels: CATALOG });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText(/4 models in the catalog/)).toBeTruthy());
    scrollSpy.mockClear();

    await fireEvent.press(result.getByLabelText('Price'));

    expect(scrollSpy).toHaveBeenCalledWith({ offset: 0, animated: false });
  });

  it('scrolls to the top when the search is cleared', async () => {
    givenApi({ fetchModels: CATALOG });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText(/4 models in the catalog/)).toBeTruthy());

    await userEvent.type(await result.findByTestId('models-search'), 'gpt');
    await waitFor(() => expect(result.getByText('GPT-4o')).toBeTruthy());
    scrollSpy.mockClear();

    await fireEvent.press(result.getByLabelText('Clear search'));

    expect(scrollSpy).toHaveBeenCalledWith({ offset: 0, animated: false });
    await waitFor(() => expect(result.getByText(/4 models in the catalog/)).toBeTruthy());
  });

  it('scrolls to the top when the settled search term narrows the results', async () => {
    // The search field is pinned, so it can be typed in at any scroll depth.
    // Settling on a term that shrinks the list must return the viewport to
    // the first matches — not strand it clamped at the bottom of the
    // shrunken list, above the footer and below every match.
    givenApi({ fetchModels: CATALOG });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText(/4 models in the catalog/)).toBeTruthy());
    scrollSpy.mockClear();

    await userEvent.type(await result.findByTestId('models-search'), 'vision');

    await waitFor(() => expect(result.getByText('Vision Pro')).toBeTruthy());
    expect(scrollSpy).toHaveBeenCalledWith({ offset: 0, animated: false });
  });

  it('scrolls to the top when the search is submitted', async () => {
    givenApi({ fetchModels: CATALOG });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText(/4 models in the catalog/)).toBeTruthy());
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
    // Rates are trimmed (`$2.5 / $10`), not banded account money
    // (`$2.50 / $10.00`) — visual#45.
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
    // `vendorOf` is shared with the detail screen's nav titles; the logo
    // lookup already strips `~`, and this was the one consumer that did
    // not, rendering a raw `~/…` (#7).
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

    // The suffix alone never makes a row "Free" — only a blended price of
    // exactly zero does.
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
          // Mirrors the detail screen's zero-base + priced-override fixture:
          // matching requests reprice above $0, so an unqualified "Free"
          // would overclaim.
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
            // Conditional (a token threshold), so some requests really do
            // pay the $0 base rate and both qualifiers are true (#9).
            overrides: [{ prompt: 0.00000012, completion: 0.00000048, min_prompt_tokens: 272000 }],
          },
        },
      ],
    });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText('Both Qualified')).toBeTruthy());

    // List/detail agreement (#7): token-adjacent charges apply even at the
    // base rate, so both qualifiers stack (per token / at base rate).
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
            // No condition at all: this reprices *every* request, so no
            // request pays the $0 base rate and "Free at base rate" would
            // advertise a free tier that never occurs (#9).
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
          // `min_prompt_tokens` alone names when, not what; `prompt: -1` is
          // the not-priced sentinel. Neither carries a price.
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

    // The known side's published figure is the callout line; the missing
    // side is the muted one-line caption — no "Incomplete price" heading
    // hiding the one number the route did publish, and no wrapped
    // "output not priced" caption spiking the row taller than its
    // neighbours. The spelled-out sentence lives in the spoken label.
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

    // Only the three usable rows count — the header never claims the six
    // dropped ones (#16 list half).
    await waitFor(() => expect(result.getByText(/3 models in the catalog/)).toBeTruthy());
    expect(result.getByText('GPT-4o')).toBeTruthy();
    for (const dropped of ['Empty Id Row', 'Blank Id Row', 'Gap Row', 'Traversal Row', 'Dot Row']) {
      expect(result.queryByText(dropped)).toBeNull();
    }
    // A blank published name falls back to the id instead of rendering an
    // empty row title.
    expect(result.getByText('acme/blank-name')).toBeTruthy();
    expect(result.getByText('acme/spaces-name')).toBeTruthy();
  });
});

describe('filtered-empty copy with both filters active', () => {
  it('names Free only alongside the search term', async () => {
    givenApi({ fetchModels: CATALOG });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText(/4 models in the catalog/)).toBeTruthy());

    await fireEvent.press(result.getByLabelText('Free only'));
    await userEvent.type(await result.findByTestId('models-search'), 'gpt');

    await waitFor(() => expect(result.getByText('No free models match “gpt”')).toBeTruthy());
    // Neither remedy alone suffices when the term matches nothing in the
    // full catalog, so the copy must name clearing both (#8).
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
      givenApi({ fetchModels: CATALOG });
      const result = await renderScreen(<ModelsScreen />);
      await waitFor(() => expect(result.getByText(/4 models in the catalog/)).toBeTruthy());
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

    // The screen renders a handful of times while its two queries settle;
    // per-row subscription would multiply that by six rows. Fewer calls
    // than rows is the separation the hoist exists for.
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

describe('provider-icons retry epoch (#1)', () => {
  it('holds the epoch on an identical-map success and advances it on a map change or error recovery', () => {
    const icons = { openai: 'https://example/openai.svg' };
    const changedIcons = { openai: 'https://example/openai-v2.svg' };
    const prev = { icons, hasError: false, epoch: 100 };

    // Steady-state pull: same map identity, newer stamp — the rows must
    // not see a new retryKey, or every cell re-renders on every pull.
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
      givenApi({ fetchModels: CATALOG });
      const result = await renderScreen(<ModelsScreen />);
      await waitFor(() => expect(result.getByText(/4 models in the catalog/)).toBeTruthy());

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
    // The age used to be a static `formatLastUpdated` fragment of the title
    // caption, frozen at "just now" for the session. The note owns its own
    // tick, so mounting it (separate from the count caption) is what lets
    // the age escalate while the tab sits open.
    givenApi({ fetchModels: CATALOG });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText(/4 models in the catalog/)).toBeTruthy());

    // The note's accessible name is the visible age text (label-in-name);
    // the absolute-time toggle rides in its hint.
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
    // The pinned block above the list (not this scroll view) is what must
    // clear the iOS top inset under Screen's chrome contract; an automatic
    // inset here would leave a dead band under the pinned controls.
    givenApi({ fetchModels: CATALOG });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText(/4 models in the catalog/)).toBeTruthy());

    expect(result.getByTestId('models-list').props.contentInsetAdjustmentBehavior).toBe('never');
  });

  it('pads the pinned block by the top inset the column did not spend (iOS native tabs)', async () => {
    // On iOS native tabs Screen pads the column by 0 and credits the inset
    // to the first scroll view. The pinned block is not a scroll view, so
    // without this padding it would render under the status bar. The
    // harness safe area reports a 47pt top inset.
    givenApi({ fetchModels: CATALOG });
    const result = await renderScreen(
      <ScreenChromeProvider chrome={{ kind: 'native-tabs' }}>
        <ModelsScreen />
      </ScreenChromeProvider>
    );
    await waitFor(() => expect(result.getByText(/4 models in the catalog/)).toBeTruthy());

    const pinned = flatStyleOf(result.getByTestId('models-pinned-controls'));
    // iOS: full 47pt inset + the block's own 8pt top step. Other platforms
    // already have the column padded by Screen, so only the step applies.
    expect(pinned.paddingTop).toBe(Platform.OS === 'ios' ? 47 + 8 : 8);
  });
});

describe('wide-screen width cap', () => {
  it('caps the list content and the pinned controls at 640, centred', async () => {
    givenApi({ fetchModels: CATALOG });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText(/4 models in the catalog/)).toBeTruthy());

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

describe('web refresh on the scroll={false} branch (item 18)', () => {
  const originalOS = Platform.OS;

  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
  });

  it('renders the Screen web Refresh button on web and pressing it refetches', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    givenApi({ fetchModels: CATALOG });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText(/4 models in the catalog/)).toBeTruthy());
    (mockedOpenrouter.fetchModels as jest.Mock).mockClear();

    // The web Refresh button names the data's age (`refreshTitle` from
    // `dataUpdatedAt`) once a read has answered, so it announces
    // "Refresh, Updated …" rather than a bare, dateless "Refresh".
    expect(result.getByTestId('screen-web-refresh').props.accessibilityLabel).toMatch(
      /^Refresh, Updated /
    );

    await fireEvent.press(result.getByTestId('screen-web-refresh'));

    await waitFor(() => expect(mockedOpenrouter.fetchModels).toHaveBeenCalled());
  });
});

describe('sort comparators (#176)', () => {
  const { compareModels } = jest.requireActual('../models') as typeof import('../models');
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
    // Numeric per-token rates, as the schema's price transform delivers them
    // (string rates would be `null` to `pricePerMillion` and every row would
    // tie at Infinity, passing the order for the wrong reason).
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
    const { pricePerMillion, blendedPerMillion } = jest.requireActual(
      '../models'
    ) as typeof import('../models');
    expect(pricePerMillion(1e303)).toBeNull();
    expect(
      blendedPerMillion(m({ pricing: { prompt: 1e302, completion: 1e302 } }) as never)
    ).toBeNull();
  });
  it('negative per-token prices are null, never a negative price', () => {
    const { pricePerMillion, blendedPerMillion } = jest.requireActual(
      '../models'
    ) as typeof import('../models');
    // The `-1` "not priced" sentinel (or any bogus negative) reaching the
    // list via a seed/other writer must read as unknown, mirroring the
    // detail screen's `safePricePerMillion` — never −$1,000,000 per 1M.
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

describe('catalog row usability (#16 list half)', () => {
  const { isCatalogModelId, modelDisplayName, usableCatalogModels } = jest.requireActual(
    '../models'
  ) as typeof import('../models');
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
    // Mirrors `isSafeIdentifier`: U+200B–U+200F and U+2060–U+206F are whole
    // ranges, so a zero-width space / joiner or a word joiner drops the row
    // here exactly as the fetch path rejects it — not only the BiDi members
    // (U+200E/U+200F, U+2066–U+2069) the old literal set named.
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
    // In-memory seeds and other writers bypass the schema and restore
    // revalidation: `typeof` guards run before any `.split`/`.id` access.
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
    // A numeric/object name from a seed or another writer: optional
    // chaining does not guard a missing method on a non-string receiver.
    expect(modelDisplayName(row({ id: 'a/one', name: 42 }))).toBe('a/one');
    expect(modelDisplayName(row({ id: 'a/one', name: { text: 'One' } }))).toBe('a/one');
  });

  it('rejects ids with unpaired surrogates, which throw URIError when encoded', () => {
    // A lone surrogate passes every character-class check but makes
    // `encodeURIComponent` throw — the tap handler and the detail page
    // URL both build one. A well-formed pair (an astral character) is a
    // legitimate id character and stays accepted.
    expect(isCatalogModelId('a/\uD800')).toBe(false);
    expect(isCatalogModelId('a/\uDC00x')).toBe(false);
    expect(isCatalogModelId('a/\uD800x')).toBe(false);
    expect(isCatalogModelId('a/x\uDC00')).toBe(false);
    expect(isCatalogModelId('a/😀')).toBe(true);
    const kept = usableCatalogModels([row({ id: 'a/\uD800' }), row({ id: 'a/two' })]);
    expect(kept.map((x: { id: string }) => x.id)).toEqual(['a/two']);
  });

  it('dedupes duplicate valid ids first-wins instead of key-colliding', () => {
    // Live server drift or a schema-valid restored payload can repeat an
    // id: duplicates would collide as FlatList keys, inflate the count
    // and overwrite the first twin's search haystack. First wins, which
    // is also the twin `useModel`'s `find()` would seed the detail with.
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

    // The lock is set synchronously before the push the first tap drives, so
    // the impatient second tap (the duplicate-detail defect) cannot push.
    // Real timers, deliberately: fake clocks in this harness leak into
    // later `waitFor` polls in the same file.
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
      // Paused, not fetching: the retry is disabled *without* a spinner —
      // `paused`, not `busy`, so AT is not told indefinitely that work is
      // running when the read is in fact parked until connectivity returns.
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

describe('cold launch while the persisted restore is in flight (#4)', () => {
  it('shows the skeleton instead of flashing offline until the restore settles', async () => {
    givenApi({ fetchModels: CATALOG });
    // The boot restore is in flight (its fire-and-forget promise has not
    // landed): pending + offline + no data must not yet read as "nothing
    // was ever stored".
    markPublicRestoreStarted();
    onlineManager.setOnline(false);
    try {
      const result = await renderScreen(<ModelsScreen />);

      await waitFor(() => expect(result.getByLabelText('Loading the public catalog')).toBeTruthy());
      expect(result.queryByText('You are offline.')).toBeNull();
      expect(result.queryByText('Offline — the catalog has not loaded')).toBeNull();

      // Restore settles having found nothing stored: now the offline
      // error is the honest state.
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

    // Offline, TanStack pauses the refetches and their promises never settle
    // until reconnect. The latch must release anyway (`settleOrPaused`) —
    // without it `refreshing` stays true for the whole airplane-mode
    // session; with `isRefetching` alone it never rose at all.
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
    // The native control is rendered by the `ModelsRefreshControl`
    // descendant inside `Screen`, reading the deadline-retired disabled
    // state `Screen` publishes there — this screen's own component sits
    // outside that provider and cannot read it (the unification this
    // pins). A catalog error carrying a future `retryAfterUntil` must
    // therefore arrive at the control as `enabled: false`, and the
    // Android `colors` tint must match the iOS `tintColor` — `textTertiary`,
    // never the brand accent (a bright spinner on a user-triggered refresh
    // reads as an error state).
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
      // RNTL 14 exposes no by-type query; walk the list's fiber subtree
      // (FlatList -> VirtualizedList -> ScrollView -> the descendant
      // control) for the rendered RefreshControl's memoized props — the
      // same fiber-walk shape the Activity suite uses for its ref capture.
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
      await waitFor(() =>
        expect(result.getByLabelText('Try again').props.accessibilityState).toMatchObject({
          disabled: true,
          busy: false,
        })
      );
    } finally {
      onlineManager.setOnline(true);
    }
    await act(async () => {});
  });
});

describe('sort hints state the real treatment of unpriced rows', () => {
  it('qualifies price, newest and context hints', async () => {
    givenApi({ fetchModels: CATALOG });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText(/4 models in the catalog/)).toBeTruthy());

    expect(result.getByLabelText('Price').props.accessibilityHint).toContain(
      'without a complete price last'
    );
    // The sort metric is the blended 1M-in + 1M-out sum the comparator
    // actually uses — neither column alone is monotonic (#10).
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
  it('presses unselected pills to the sunken-level wash and darkens a selected pill on press/hover (#3)', () => {
    // Light theme is where the old pairing failed: `surfacePressed` on a
    // `surfaceSunken` rest is 1.04:1 — invisible. The pressed-on-sunken
    // token is the visible step, mirroring the shared Segmented.
    const flat = (style: ReturnType<typeof pillStyle>) =>
      StyleSheet.flatten(style as never) as Record<string, unknown>;

    const unselectedPressed = flat(pillStyle(lightTheme, false, true));
    expect(unselectedPressed.backgroundColor).toBe(lightTheme.colors.surfacePressedSunken);
    const unselectedHovered = flat(pillStyle(lightTheme, false, false, true));
    expect(unselectedHovered.backgroundColor).toBe(lightTheme.colors.surfacePressedSunken);

    // Selected: the fill stays `selectedSubtle` and the border darkens to
    // `accentPressed` on press *and* hover — the old `!selected` gate made
    // hovering the active pill change nothing on web.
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
    givenApi({ fetchModels: CATALOG });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText(/4 models in the catalog/)).toBeTruthy());

    // The host element carries the Pressable style resolved at rest.
    const selected = flatStyleOf(result.getByLabelText('Name'));
    const resting = flatStyleOf(result.getByLabelText('Price'));
    expect(selected.borderWidth).toBe(1.5);
    expect(resting.borderWidth).toBe(1.5);
    // Unselected keeps a real boundary colour (borderStrong), selected the
    // accent — never the old hairline `border`, and no opacity dim.
    expect(resting.borderColor).not.toBe(selected.borderColor);
    expect(selected.backgroundColor).not.toBe(resting.backgroundColor);
    expect(selected.opacity).toBeUndefined();
    expect(resting.opacity).toBeUndefined();
  });

  it('lets the sort row wrap instead of clipping Newest behind Free only', async () => {
    givenApi({ fetchModels: CATALOG });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText(/4 models in the catalog/)).toBeTruthy());

    const group = result.getByLabelText('Sort models');
    expect(flatStyleOf(group).flexWrap).toBe('wrap');
    expect(result.getByLabelText('Newest')).toBeTruthy();
  });
});

describe('web keyboard support for sort radios and the free-only checkbox', () => {
  const originalOS = Platform.OS;

  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
  });

  it('roves the tab stop, exposes aria-checked, and moves selection with arrows/Home/End/Space', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    givenApi({ fetchModels: CATALOG });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText(/4 models in the catalog/)).toBeTruthy());

    const name = result.getByRole('radio', { name: 'Name' });
    const price = result.getByRole('radio', { name: 'Price' });
    expect(name.props.tabIndex).toBe(0);
    expect(price.props.tabIndex).toBe(-1);
    // `aria-checked` is set on web; this renderer surfaces it through
    // `accessibilityState.checked` (the Segmented suite asserts the same).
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
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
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
    expect(result.getByText('In · per 1M', { includeHiddenElements: true })).toBeTruthy();
    const priceHeader = header.children[1] as unknown as { props: Record<string, unknown> };
    expect(flatStyleOf(priceHeader).width).toBe(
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
    // Below the large-type threshold the column is the flat base width;
    // at/above it the width scales — but capped, so at 2x–3x the figures
    // wrap inside 150dp instead of the column swallowing the name column
    // on a narrow phone (the detail screen's 168 cap, catalog-sized).
    expect(priceColumnWidthForFontScale(1.2)).toBe(92);
    expect(priceColumnWidthForFontScale(1.3)).toBe(120);
    expect(priceColumnWidthForFontScale(1.5)).toBe(138);
    expect(priceColumnWidthForFontScale(2)).toBe(150);
    expect(priceColumnWidthForFontScale(3)).toBe(150);
  });

  it('scales the price column and uncaps the name at large type sizes', async () => {
    // Live subscription (#1): a mid-session fontScale change must resize
    // the column without remounting — one-shot PixelRatio reads never did.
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
      // #6: the price column reserves the two-line pair height so the first
      // figure baseline does not drift by pricing state.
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
    givenApi({ fetchModels: CATALOG });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText(/4 models in the catalog/)).toBeTruthy());

    await userEvent.type(await result.findByTestId('models-search'), 'gpt');
    await waitFor(() => expect(result.getByText('GPT-4o')).toBeTruthy());
    await fireEvent.press(result.getByLabelText('Free only'));
    await waitFor(() => expect(result.getByText('No free models match “gpt”')).toBeTruthy());

    // The reset restores the full name-sorted catalog — a reorder like
    // every other one on this screen — so it must land at the top rather
    // than strand the reader at their old offset in the new order.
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
    // `NativeTabs` mounts this screen at launch: sorting ~458 rows for a
    // tab nobody is looking at spends the startup burst on invisible work.
    // Load focused first (a blurred mount defers the read itself via
    // `useTabWarm`), confirm the name sort, then blur: the list falls
    // back to raw catalog (API) order instead of re-deriving a sort.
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
      // Blur (the pushed detail covers the tab), then regain focus. The
      // harness has no focus subscription, so each flip is paired with the
      // online toggle re-render the screen already observes.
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

describe('web catalog row keyboard navigation (#0/#14)', () => {
  const originalOS = Platform.OS;

  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
  });

  const key = (node: unknown, k: string) =>
    fireEvent(node as never, 'onKeyDown', { key: k, repeat: false, preventDefault: jest.fn() });
  const tabIndexOf = (result: Awaited<ReturnType<typeof renderScreen>>, label: RegExp) =>
    result.getByLabelText(label).props.tabIndex;

  it('moves the roving anchor with ArrowDown, End and Home between mounted rows', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    givenApi({ fetchModels: CATALOG });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText(/4 models in the catalog/)).toBeTruthy());

    // Name order: GPT-4o, Text One, Vision One Free, Vision Pro. Only the
    // anchor row is a tab stop.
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
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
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

      // The target is past the rendered window: park + scroll to it, and
      // do NOT move the anchor (no mounted row may lose the tab stop to
      // a row that is not there yet) — the old code committed the anchor
      // and fired one 80ms timer into the void (#0).
      expect(scrollToIndexSpy).toHaveBeenCalledWith({ index: 29, animated: false });
      expect(result.getByLabelText(/Model 0, acme/).props.tabIndex).toBe(0);

      // The list cannot reach index 29 yet: the last-index fallback goes
      // to the end, not to index × a hard-coded 64dp. And the handler must
      // NOT re-call `scrollToIndex`: VirtualizedList fires it synchronously
      // from inside that very call, so scrolling again from in here
      // re-enters the failure callback before returning — an unbounded
      // sync loop the mocked scroll methods above would otherwise hide
      // (production web path, #0).
      scrollToEndSpy.mockClear();
      scrollToIndexSpy.mockClear();
      await fireEvent(result.getByTestId('models-list'), 'onScrollToIndexFailed', {
        index: 29,
        highestMeasuredFrameIndex: 11,
        averageItemLength: 96,
      });
      expect(scrollToEndSpy).toHaveBeenCalledWith({ animated: false });
      expect(scrollToIndexSpy).not.toHaveBeenCalled();

      // A mid-list failure uses the measured average row height the
      // list reported, not the discarded-information 64dp estimate.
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
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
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

    // The returned row is now the tab stop (#14): forward Tab from it
    // stays in the list order from the row just read, instead of the
    // stop remaining stranded on the stale first-row anchor.
    await waitFor(() => expect(tabIndexOf(result, /Text One, acme/)).toBe(0));
    expect(tabIndexOf(result, /GPT-4o, openai/)).toBe(-1);
    setIsFocused(true);
    onlineManager.setOnline(true);
  });
});

describe('catalog row focus ring (#6)', () => {
  const originalOS = Platform.OS;

  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
  });

  it('insets the web focus outline so the full ring survives at the viewport edges', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    givenApi({ fetchModels: CATALOG });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText('GPT-4o')).toBeTruthy());

    // Full-bleed rows sit at the viewport edge, so an outset ring loses
    // its left/right sides off-screen — only top/bottom bars showed.
    // The host tree only shows the Pressable's style function already
    // called (at rest), so read the function off the composite fiber
    // above the row host (the fiber-walk shape the Retry-After suite
    // uses) and call it in its focused state, the way RNW does.
    const row = result.getByLabelText(/GPT-4o, openai/);
    type FiberLike = {
      memoizedProps?: Record<string, unknown> | null;
      return?: FiberLike | null;
    };
    // Holder object, not a bare `let`: the loop assignment would narrow a
    // plain variable back to its `null` initializer at the call below.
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

    // The chevron takes the logo's optical first-line offset (`marginTop:
    // xxs`), so it aligns with the name's first line rather than sitting
    // flush to the row's top padding (#2).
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
    givenApi({ fetchModels: CATALOG });
    const result = await renderScreen(<ModelsScreen />);
    await waitFor(() => expect(result.getByText(/4 models in the catalog/)).toBeTruthy());
    expect(result.getByTestId('models-search').props.maxLength).toBe(256);

    const long = 'z'.repeat(120);
    await fireEvent.changeText(result.getByTestId('models-search'), long);
    await waitFor(() => expect(result.getByText(/No models match/)).toBeTruthy());
    expect(result.queryByText(new RegExp(long))).toBeNull();
    expect(truncatedSearchEcho(long).endsWith('…')).toBe(true);
    expect(truncatedSearchEcho(long).length).toBeLessThanOrEqual(80);

    // Astral characters: 78 ASCII + one emoji (2 UTF-16 units, 1 code
    // point) + padding passes 80 — a unit slice at 79 would keep only
    // the emoji's high surrogate, a lone surrogate in the title (#15).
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
    // ErrorState renders its own button only when retryable; the parse kind
    // is not, so the screen's remedyAction must carry the in-flow remedy.
    expect(result.getByLabelText('Try again')).toBeTruthy();
  });
});
