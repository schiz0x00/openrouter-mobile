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

import { fireEvent, userEvent } from '@testing-library/react-native';
import React from 'react';
import { AccessibilityInfo, FlatList, Platform, StyleSheet } from 'react-native';

import ModelsScreen from '../models';
import { ScreenChromeProvider } from '../../../components/ui';
import { ApiError } from '../../../lib/api/errors';
import { useProviderIcons } from '../../../hooks/queries';
import {
  givenApi,
  givenApiFailure,
  mockedOpenrouter,
  renderScreen,
  resetApi,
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
  return { ...actual, useProviderIcons: jest.fn(actual.useProviderIcons) };
});

const mockedUseProviderIcons = useProviderIcons as jest.MockedFunction<typeof useProviderIcons>;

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

    // Exactly one "per 1M tokens" in the whole tree: the section header.
    expect(result.getAllByText(/per 1M tokens/i)).toHaveLength(1);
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

    expect(result.getByText(/Free per token/)).toBeTruthy();
  });

  it('names the missing side of a half-published price instead of a dash pair', async () => {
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

    expect(result.getByText('Incomplete price')).toBeTruthy();
    expect(result.getByText('output not priced')).toBeTruthy();
    // The detail screen's wording is the list's too (#25): never a
    // dash-priced pair like "In —" for the missing side.
    expect(result.queryByText('In —')).toBeNull();
    expect(result.queryByText('Out —')).toBeNull();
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

    expect(result.getByText('Incomplete price')).toBeTruthy();
    expect(result.getByText('input not priced')).toBeTruthy();
    expect(result.queryByText('In —')).toBeNull();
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
    expect(result.getByText(/Turning Free only off/)).toBeTruthy();
  });
});

describe('clear-search focus restoration', () => {
  it('returns focus to the search field when the clear button unmounts itself', async () => {
    const spy = jest.spyOn(AccessibilityInfo, 'setAccessibilityFocus').mockImplementation(() => {});
    try {
      givenApi({ fetchModels: CATALOG });
      const result = await renderScreen(<ModelsScreen />);
      await waitFor(() => expect(result.getByText(/4 models in the catalog/)).toBeTruthy());
      expect(result.getByPlaceholderText('Search name, id, vendor or capability')).toBeTruthy();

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
    const calls = mockedUseProviderIcons.mock.calls.length;
    expect(calls).toBeGreaterThan(0);
    expect(calls).toBeLessThan(many.length);
  });
});

function flatStyleOf(node: { props: Record<string, unknown> }): Record<string, unknown> {
  return (StyleSheet.flatten(node.props.style as never) ?? {}) as Record<string, unknown>;
}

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

    expect(result.getByLabelText(/Show absolute time/)).toBeTruthy();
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
});
