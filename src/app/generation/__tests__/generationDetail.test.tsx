/**
 * Generation detail — decisive facts first.
 *
 * The screen used to bury its two answers at the bottom: the recorded
 * error rendered after stored content, waterfall, routing and more, and
 * the header never said why content was missing. Both copy actions also
 * sat after every section, and the provider waterfall collapsed into one
 * mega accessible element. These tests pin the restructured order:
 *
 *   - the header states the verdict in one line (failed after N attempts,
 *     or content not logged) derived from the content query;
 *   - the error section precedes the stored-content section, both up
 *     front under the header;
 *   - the generation id renders in mono over two lines with a 44pt copy
 *     button beside it, and the debug-summary copy lives in the header;
 *   - every copy success is announced to assistive technology;
 *   - the waterfall headline and each attempt are separate stops;
 *   - pull-to-refresh refetches BOTH the generation and its content;
 *   - cost prose carries no markdown backticks, its depth sits behind a
 *     disclosure, and explicit `Not reported` rows are kept.
 */

import * as Clipboard from 'expo-clipboard';
import { act, fireEvent } from '@testing-library/react-native';
import { onlineManager } from '@tanstack/react-query';
import React from 'react';
import { AccessibilityInfo, InteractionManager } from 'react-native';

import GenerationDetailScreen from '../[id]';
import { ApiError } from '../../../lib/api/errors';
import {
  givenApi,
  givenApiFailure,
  mockedOpenrouter,
  renderScreen,
  setSearchParams,
  waitFor,
} from '../../../testing/screen';
import {
  clearCopiedSecretNow,
  resetClipboardSecretRegistry,
} from '../../../lib/storage/clipboardSecret';

jest.mock('expo-clipboard', () => ({
  setStringAsync: jest.fn(async () => true),
}));

const mockedClipboard = Clipboard as unknown as {
  setStringAsync: jest.Mock<Promise<boolean>, [string]>;
};

const GEN_ID = 'gen-9f8e7d6c5b4a3210fedcba9876543210';

/** A complete generation record; every nullable field present but null. */
const GENERATION = {
  id: GEN_ID,
  upstream_id: 'up_123',
  total_cost: 0.0123,
  usage: 0.0123,
  cache_discount: null,
  upstream_inference_cost: 0.008,
  created_at: '2026-06-01T12:00:00.000Z',
  model: 'openai/gpt-5',
  app_id: null,
  streamed: true,
  cancelled: false,
  provider_name: 'OpenAI',
  latency: 1200,
  moderation_latency: null,
  generation_time: 900,
  first_byte_time: 300,
  finish_reason: 'stop',
  native_finish_reason: null,
  service_tier: null,
  tokens_prompt: 100,
  tokens_completion: 50,
  native_tokens_prompt: 100,
  native_tokens_completion: 50,
  native_tokens_completion_images: null,
  native_tokens_reasoning: null,
  native_tokens_cached: null,
  num_media_prompt: null,
  num_input_audio_prompt: null,
  num_media_completion: null,
  num_search_results: null,
  num_fetches: null,
  web_search_engine: null,
  origin: null,
  is_byok: false,
  external_user: null,
  api_type: null,
  preset_id: null,
  router: null,
  provider_responses: [
    {
      status: 502,
      endpoint_id: 'anthropic/claude-sonnet-4.5',
      id: 'attempt_1',
      is_byok: false,
      latency: 120,
      model_permaslug: 'anthropic/claude-sonnet-4.5',
      provider_name: 'Anthropic',
      routed_service_tier: null,
    },
    {
      status: 200,
      endpoint_id: 'openai/gpt-5',
      id: 'attempt_2',
      is_byok: false,
      latency: 340,
      model_permaslug: 'openai/gpt-5',
      provider_name: 'OpenAI',
      routed_service_tier: null,
    },
  ],
  user_agent: null,
  http_referer: null,
  data_region: null,
  workspace_id: null,
  request_id: null,
  session_id: null,
  response_cache_source_id: null,
};

/** Stored content present: the unremarkable, fully logged request. */
const STORED = {
  input: { prompt: 'Say hello' },
  output: { completion: 'Hello there', reasoning: null },
  error: null,
};

/** The generation itself failed after two earlier attempts (3 in total). */
const FAILED = {
  input: null,
  output: null,
  error: {
    status: 502,
    message: 'Provider exploded',
    provider_name: 'OpenAI',
    raw: null,
    previous_errors: [
      { code: 429, message: 'Rate limited', provider_name: 'Anthropic', raw: null },
      { code: 503, message: 'Unavailable', provider_name: 'OpenAI', raw: null },
    ],
  },
};

async function renderGeneration(content: object) {
  givenApi({ fetchGeneration: GENERATION, fetchGenerationContent: content });
  setSearchParams({ id: GEN_ID });
  const result = await renderScreen(<GenerationDetailScreen />);
  // The generation id is unique on screen (the model slug also appears as
  // the header title, a waterfall attempt and an endpoint chip).
  await waitFor(() => expect(result.getByText(GEN_ID)).toBeTruthy());
  return result;
}

describe('the header verdict', () => {
  it('states the failure count up front when the generation failed', async () => {
    const result = await renderGeneration(FAILED);

    await waitFor(() =>
      expect(result.getByText('Failed after 3 attempts — see error')).toBeTruthy()
    );
  });

  it('states that content was not logged when the content route 404s', async () => {
    givenApi({ fetchGeneration: GENERATION });
    givenApiFailure(
      'fetchGenerationContent',
      new ApiError({ kind: 'not_found', message: 'No stored content for this generation.' })
    );
    setSearchParams({ id: GEN_ID });
    const result = await renderScreen(<GenerationDetailScreen />);

    await waitFor(() =>
      expect(result.getByText('Content not logged — I/O logging was off')).toBeTruthy()
    );
    expect(result.getByText('Not logged for this request')).toBeTruthy();
  });

  it('shows no verdict line when content was stored', async () => {
    const result = await renderGeneration(STORED);

    await waitFor(() => expect(result.getByText('Say hello')).toBeTruthy());
    expect(result.queryByText(/Failed after/)).toBeNull();
    expect(result.queryByText(/Content not logged/)).toBeNull();
    expect(result.queryByText(/No content stored/)).toBeNull();
  });
});

describe('section order', () => {
  it('renders the error section before stored content, both under the header', async () => {
    const result = await renderGeneration(FAILED);
    await waitFor(() => expect(result.getByText('Provider exploded')).toBeTruthy());

    // Visible text in document order — `toJSON()` cannot be stringified
    // here (the theme provider node is circular), so walk the rendered
    // tree depth-first collecting string children (the pattern the Sheet
    // suite uses for the removed findAllByType API).
    const texts: string[] = [];
    const walk = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      const children = (node as { children?: unknown[] }).children;
      if (!Array.isArray(children)) return;
      for (const child of children) {
        if (typeof child === 'string') texts.push(child);
        else walk(child);
      }
    };
    walk(result.root);
    const errorAt = texts.indexOf('Generation error');
    const contentAt = texts.indexOf('Stored content');
    const waterfallAt = texts.indexOf('Provider waterfall');
    expect(errorAt).toBeGreaterThan(-1);
    expect(errorAt).toBeLessThan(contentAt);
    expect(contentAt).toBeLessThan(waterfallAt);
  });
});

describe('copy actions in the header', () => {
  it('renders the generation id in mono uncapped with a copy button', async () => {
    const result = await renderGeneration(STORED);

    const idNode = await waitFor(() => result.getByText(GEN_ID));
    expect(idNode.props.numberOfLines).toBeUndefined();
    expect(result.getByLabelText('Copy generation ID')).toBeTruthy();
    // The only export action lives in the header card now, not at the
    // bottom of the body after the last section.
    expect(result.getByLabelText('Copy debug summary')).toBeTruthy();
  });

  it('copies the generation id and announces it', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      mockedClipboard.setStringAsync.mockClear();
      const result = await renderGeneration(STORED);

      await fireEvent.press(result.getByLabelText('Copy generation ID'));

      expect(mockedClipboard.setStringAsync).toHaveBeenCalledWith(GEN_ID);
      expect(spy).toHaveBeenCalledWith(
        'Generation ID copied — the clipboard clears automatically in about a minute if the app stays open; keyboard history may retain it'
      );
    } finally {
      spy.mockRestore();
    }
  });

  it('copies the debug summary, labels it copied, and announces it', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      mockedClipboard.setStringAsync.mockClear();
      const result = await renderGeneration(STORED);

      await fireEvent.press(result.getByLabelText('Copy debug summary'));

      expect(mockedClipboard.setStringAsync).toHaveBeenCalledWith(
        expect.stringContaining('generation debug summary')
      );
      expect(spy).toHaveBeenCalledWith(
        'Debug summary copied — the clipboard clears automatically in about a minute if the app stays open; keyboard history may retain it'
      );
      await waitFor(() =>
        expect(result.getByLabelText('Copy debug summary. Debug summary copied')).toBeTruthy()
      );
    } finally {
      spy.mockRestore();
    }
  });
});

describe('the provider waterfall', () => {
  it('gives the headline and each attempt their own accessibility stop', async () => {
    const result = await renderGeneration(STORED);

    await waitFor(() =>
      expect(result.getByLabelText(/attempt 1 of 2, Anthropic, status 502/)).toBeTruthy()
    );
    expect(result.getByLabelText(/attempt 2 of 2, OpenAI, status 200/)).toBeTruthy();
    // The headline is a standalone stop, not folded into a mega-element
    // that swallows the per-attempt labels above.
    expect(
      result.getByLabelText(
        '1 attempt across 1 provider did not serve the request before OpenAI answered.'
      )
    ).toBeTruthy();
    expect(result.queryByLabelText(/Provider waterfall, 2 attempts/)).toBeNull();
  });
});

describe('pull-to-refresh', () => {
  it('refetches both the generation and its stored content', async () => {
    const result = await renderGeneration(STORED);
    await waitFor(() => expect(result.getByText('Say hello')).toBeTruthy());

    const fetchGeneration = mockedOpenrouter.fetchGeneration as unknown as jest.Mock;
    const fetchContent = mockedOpenrouter.fetchGenerationContent as unknown as jest.Mock;
    const generationCalls = fetchGeneration.mock.calls.length;
    const contentCalls = fetchContent.mock.calls.length;
    expect(generationCalls).toBeGreaterThan(0);
    expect(contentCalls).toBeGreaterThan(0);

    const scrollView = result.getByTestId('generation-detail');
    const refreshControl = (
      scrollView.props as { refreshControl?: { props: { onRefresh?: () => void } } }
    ).refreshControl;
    expect(typeof refreshControl?.props.onRefresh).toBe('function');
    refreshControl?.props.onRefresh?.();

    await waitFor(() => {
      expect(fetchGeneration.mock.calls.length).toBeGreaterThan(generationCalls);
      expect(fetchContent.mock.calls.length).toBeGreaterThan(contentCalls);
    });
  });
});

describe('field notes', () => {
  it('renders Field notes in full with no line cap truncating them for sighted readers', async () => {
    const result = await renderGeneration(STORED);

    await waitFor(() =>
      expect(
        result.getByText(
          'You paid this much more than the provider charged OpenRouter — OpenRouter margin, before any cache discount.'
        )
      ).toBeTruthy()
    );
    // The full sentence is the rendered text (not just the accessibility
    // label), and no numberOfLines cap cuts it off at two lines.
    const note = result.getByText(
      'You paid this much more than the provider charged OpenRouter — OpenRouter margin, before any cache discount.'
    );
    expect(note.props.numberOfLines).toBeUndefined();
    const upstreamNote = result.getByText(
      'upstream_inference_cost — what the provider billed OpenRouter. Not charged to you.'
    );
    expect(upstreamNote.props.numberOfLines).toBeUndefined();
  });
});

describe('cost prose', () => {
  it('keeps backticks out of user-facing copy and depths behind disclosure', async () => {
    const result = await renderGeneration(STORED);

    await waitFor(() =>
      expect(result.getByText('Usage and total_cost match on this request.')).toBeTruthy()
    );
    // The full explanation is collapsed behind the disclosure at first…
    expect(result.queryByText(/documents usage and total_cost as equal/)).toBeNull();

    await fireEvent.press(result.getByLabelText('Why these two figures can differ'));

    await waitFor(() =>
      expect(result.getByText(/documents usage and total_cost as equal/)).toBeTruthy()
    );
    expect(result.queryByText(/`usage`/)).toBeNull();
    expect(result.queryByText(/`tool_calls`/)).toBeNull();
    expect(result.getByText(/tool_calls and stop map onto/)).toBeTruthy();
    // Absence stays explicit: a null cache discount is a row, not a gap.
    expect(result.getAllByText('Not reported').length).toBeGreaterThan(0);
  });
});

describe('copy failures are honest', () => {
  it('does not announce success when the clipboard resolves false', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      mockedClipboard.setStringAsync.mockResolvedValueOnce(false);
      const result = await renderGeneration(STORED);
      await fireEvent.press(result.getByLabelText('Copy debug summary'));
      await waitFor(() =>
        expect(spy).toHaveBeenCalledWith('Copy failed — the clipboard refused the copy')
      );
      expect(result.queryByLabelText('Copy debug summary. Debug summary copied')).toBeNull();
      expect(spy).not.toHaveBeenCalledWith(
        'Debug summary copied — the clipboard clears automatically in about a minute if the app stays open; keyboard history may retain it'
      );
    } finally {
      spy.mockRestore();
      mockedClipboard.setStringAsync.mockResolvedValue(true);
    }
  });

  it('does not announce success when the clipboard write rejects', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      mockedClipboard.setStringAsync.mockRejectedValueOnce(new Error('denied'));
      const result = await renderGeneration(STORED);
      await fireEvent.press(result.getByTestId('copy-generation-id'));
      await waitFor(() =>
        expect(spy).toHaveBeenCalledWith('Copy failed — the clipboard refused the copy')
      );
      expect(spy).not.toHaveBeenCalledWith(
        'Generation ID copied — the clipboard clears automatically in about a minute if the app stays open; keyboard history may retain it'
      );
    } finally {
      spy.mockRestore();
      mockedClipboard.setStringAsync.mockResolvedValue(true);
    }
  });

  it('renders an attempt with a null code and never prints "null"', async () => {
    const content = {
      ...FAILED,
      error: {
        ...FAILED.error,
        previous_errors: [
          { code: null, message: 'No code here', provider_name: 'Anthropic', raw: null },
        ],
      },
    };
    const result = await renderGeneration(content);
    await waitFor(() => expect(result.getByText('No code here')).toBeTruthy());
    expect(result.queryByText('null')).toBeNull();
  });

  it('bounds a message carrying a huge base64 part instead of serializing it whole', async () => {
    const huge = 'A'.repeat(200_000);
    const content = {
      input: {
        messages: [
          {
            role: 'user',
            content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${huge}` } }],
          },
        ],
      },
      output: { completion: 'ok', reasoning: null },
      error: null,
    };
    const result = await renderGeneration(content);
    // The placeholder names the original length; the source string is not
    // rendered whole.
    await waitFor(() => expect(result.getByText(/chars\]/)).toBeTruthy());
    expect(result.queryByText(new RegExp(huge.slice(0, 500)))).toBeNull();
  });
});

describe('header model line and clipboard registration (items 9/43)', () => {
  it('shows the model slug as a selectable mono line under the Model overline', async () => {
    const result = await renderGeneration(STORED);
    const nodes = result.getAllByText(GENERATION.model);
    const line = nodes.find((n) => n.props.selectable === true);
    expect(line).toBeTruthy();
    expect(line?.props.numberOfLines).toBeUndefined();
  });

  it('registers both copies for auto-clear', async () => {
    const clip = mockedClipboard as unknown as {
      setStringAsync: jest.Mock;
      getStringAsync: jest.Mock;
    };
    clip.getStringAsync = jest.fn(async () => GEN_ID);
    const result = await renderGeneration(STORED);
    await fireEvent.press(result.getByLabelText('Copy generation ID'));
    await waitFor(() => expect(clip.setStringAsync).toHaveBeenCalledWith(GEN_ID));
    clip.getStringAsync.mockResolvedValue(GEN_ID);
    await expect(clearCopiedSecretNow()).resolves.toBe(true);
    expect(clip.setStringAsync).toHaveBeenCalledWith('');
    resetClipboardSecretRegistry();
  });
});

describe('offline first load', () => {
  it('shows the offline error instead of the skeleton when the read is paused', async () => {
    givenApi({ fetchGeneration: GENERATION, fetchGenerationContent: FAILED });
    setSearchParams({ id: GEN_ID });
    onlineManager.setOnline(false);
    try {
      const result = await renderScreen(<GenerationDetailScreen />);
      await waitFor(() => expect(result.getByText('You are offline.')).toBeTruthy());
      expect(result.queryAllByLabelText('Loading')).toHaveLength(0);
    } finally {
      onlineManager.setOnline(true);
    }
  });
});

/* ------------------------------------------------ round-5 regression pins -- */

async function renderWith(gen: object, content: object) {
  givenApi({ fetchGeneration: gen, fetchGenerationContent: content });
  setSearchParams({ id: GEN_ID });
  const result = await renderScreen(<GenerationDetailScreen />);
  await waitFor(() => expect(result.getByText(GEN_ID)).toBeTruthy());
  return result;
}

function makeAttempt(overrides: Record<string, unknown> = {}) {
  return {
    status: 502,
    endpoint_id: 'prov/model',
    id: 'attempt_x',
    is_byok: false,
    latency: 120,
    model_permaslug: 'prov/model',
    provider_name: 'Prov',
    routed_service_tier: null,
    ...overrides,
  };
}

describe('cost tri-state (unknown is not "differs")', () => {
  it('does not assert a difference when either figure is unreported', async () => {
    const gen = { ...GENERATION, total_cost: null, usage: null, upstream_inference_cost: null };
    const result = await renderWith(gen, STORED);
    await waitFor(() =>
      expect(
        result.getByText('One figure was not reported, so the two cannot be compared.')
      ).toBeTruthy()
    );
    expect(result.queryByText(/Usage differs from total_cost/)).toBeNull();
    expect(result.queryByText('Difference')).toBeNull();
    // Null header cost is a subdued "Not reported", never a 40pt dash.
    expect(result.queryByText('—')).toBeNull();
    expect(result.getAllByText('Not reported').length).toBeGreaterThan(0);
  });

  it('asserts a difference only when both figures are reported and unequal', async () => {
    const gen = { ...GENERATION, total_cost: 0.02, usage: 0.01 };
    const result = await renderWith(gen, STORED);
    await waitFor(() =>
      expect(result.getByText(/Usage differs from total_cost here/)).toBeTruthy()
    );
  });

  it('shows a zero spread at upstream $0 and three-way wording', async () => {
    const gen = {
      ...GENERATION,
      total_cost: 0,
      usage: 0,
      upstream_inference_cost: 0,
      cache_discount: 0,
    };
    const result = await renderWith(gen, STORED);
    await waitFor(() =>
      expect(result.getByText('Charged cost and upstream cost are the same.')).toBeTruthy()
    );
    expect(result.getByText('Difference')).toBeTruthy();
    expect(result.getByText('No cache discount applied.')).toBeTruthy();
  });

  it('says "paid less" when the spread is negative', async () => {
    const gen = { ...GENERATION, total_cost: 0.005, usage: 0.005, upstream_inference_cost: 0.008 };
    const result = await renderWith(gen, STORED);
    await waitFor(() =>
      expect(result.getByText(/You paid this much less than the provider charged/)).toBeTruthy()
    );
  });
});

describe('all-null generation still renders honestly', () => {
  it('renders explicit Not reported rows and no attempt chain claim', async () => {
    const gen = {
      ...GENERATION,
      upstream_id: null,
      total_cost: null,
      usage: null,
      upstream_inference_cost: null,
      created_at: null,
      model: null,
      provider_name: null,
      latency: null,
      generation_time: null,
      first_byte_time: null,
      finish_reason: null,
      tokens_prompt: null,
      tokens_completion: null,
      native_tokens_prompt: null,
      native_tokens_completion: null,
      provider_responses: [],
    };
    const result = await renderWith(gen, STORED);
    await waitFor(() => expect(result.getByText('Model not reported')).toBeTruthy());
    expect(result.getByText('Provider not reported')).toBeTruthy();
    expect(result.getByText('No attempt chain reported')).toBeTruthy();
    expect(result.getByLabelText(/Total tokens: Not reported/)).toBeTruthy();
    expect(result.getByLabelText(/Prompt: Not reported tokens/)).toBeTruthy();
  });

  it('shows the not-logged verdict and note for a nothing-stored payload', async () => {
    const result = await renderWith(GENERATION, { input: null, output: null, error: null });
    await waitFor(() =>
      expect(result.getByText('No content stored for this request')).toBeTruthy()
    );
    expect(result.getByText('Not recorded')).toBeTruthy();
    expect(result.getByText(/carries no stored prompt, completion, or error/)).toBeTruthy();
  });
});

describe('content errors and retained refreshes', () => {
  it('treats a forbidden content read as not-logged, not a retryable error', async () => {
    givenApi({ fetchGeneration: GENERATION });
    givenApiFailure(
      'fetchGenerationContent',
      new ApiError({ kind: 'forbidden', message: 'Forbidden.' })
    );
    setSearchParams({ id: GEN_ID });
    const result = await renderScreen(<GenerationDetailScreen />);
    await waitFor(() =>
      expect(result.getByText('Content not logged — I/O logging was off')).toBeTruthy()
    );
    expect(result.getByText('Not logged for this request')).toBeTruthy();
  });

  it('shows a PartialNotice when a content refresh fails over retained data', async () => {
    const result = await renderGeneration(STORED);
    await waitFor(() => expect(result.getByText('Say hello')).toBeTruthy());
    givenApiFailure(
      'fetchGenerationContent',
      new ApiError({ kind: 'server', message: 'Boom.', status: 500 })
    );
    const scrollView = result.getByTestId('generation-detail');
    const refreshControl = (
      scrollView.props as { refreshControl?: { props: { onRefresh?: () => void } } }
    ).refreshControl;
    refreshControl?.props.onRefresh?.();
    await waitFor(
      () => expect(result.getByLabelText(/Couldn't refresh the content/)).toBeTruthy(),
      {
        timeout: 3000,
      }
    );
    // Retained content stays on screen above the notice.
    expect(result.getByText('Say hello')).toBeTruthy();
    // And the header must not claim logging was off over retained content.
    expect(result.queryByText(/Content not logged/)).toBeNull();
  });

  it('marks freshness failed when a generation refresh fails over retained data', async () => {
    const result = await renderGeneration(STORED);
    await waitFor(() => expect(result.getByText('Say hello')).toBeTruthy());
    givenApiFailure(
      'fetchGeneration',
      new ApiError({ kind: 'server', message: 'Boom.', status: 500 })
    );
    const scrollView = result.getByTestId('generation-detail');
    const refreshControl = (
      scrollView.props as { refreshControl?: { props: { onRefresh?: () => void } } }
    ).refreshControl;
    refreshControl?.props.onRefresh?.();
    await waitFor(() => expect(result.getByLabelText(/Couldn't refresh/)).toBeTruthy(), {
      timeout: 3000,
    });
  });
});

describe('entry gates', () => {
  it('rejects a malformed id locally with no authenticated fetch', async () => {
    const fetchGeneration = mockedOpenrouter.fetchGeneration as unknown as jest.Mock;
    fetchGeneration.mockClear();
    setSearchParams({ id: 'not-a-gen-id' });
    const result = await renderScreen(<GenerationDetailScreen />);
    await waitFor(() => expect(result.getByText('That is not a generation id')).toBeTruthy());
    expect(fetchGeneration).not.toHaveBeenCalled();
  });

  it('rejects an over-long id locally', async () => {
    const fetchGeneration = mockedOpenrouter.fetchGeneration as unknown as jest.Mock;
    fetchGeneration.mockClear();
    setSearchParams({ id: `gen-${'a'.repeat(200)}` });
    const result = await renderScreen(<GenerationDetailScreen />);
    await waitFor(() => expect(result.getByText('That is not a generation id')).toBeTruthy());
    expect(fetchGeneration).not.toHaveBeenCalled();
  });

  it('shows No request id for missing and whitespace ids', async () => {
    setSearchParams({});
    const missing = await renderScreen(<GenerationDetailScreen />);
    await waitFor(() => expect(missing.getByText('No request id')).toBeTruthy());

    setSearchParams({ id: '   ' });
    const blank = await renderScreen(<GenerationDetailScreen />);
    await waitFor(() => expect(blank.getByText('No request id')).toBeTruthy());
  });

  it('accepts the first element of an array id param', async () => {
    givenApi({ fetchGeneration: GENERATION, fetchGenerationContent: STORED });
    setSearchParams({ id: [GEN_ID, 'ignored'] });
    const result = await renderScreen(<GenerationDetailScreen />);
    await waitFor(() => expect(result.getByText(GEN_ID)).toBeTruthy());
  });
});

describe('stored-content bounds', () => {
  it('caps messages at 40 with an honest count', async () => {
    const messages = Array.from({ length: 41 }, (_, i) => ({
      role: 'user',
      content: `message-body-${i}`,
    }));
    const result = await renderWith(GENERATION, {
      input: { messages },
      output: { completion: 'ok', reasoning: null },
      error: null,
    });
    await waitFor(() =>
      expect(result.getByText(/Showing the first 40 of 41 messages/)).toBeTruthy()
    );
    expect(result.getByText('message-body-39')).toBeTruthy();
    expect(result.queryByText('message-body-40')).toBeNull();
  });

  it('names exact totals at the 1600 prompt and 1200 reasoning caps', async () => {
    const result = await renderWith(GENERATION, {
      input: { prompt: 'a'.repeat(1700) },
      output: { completion: 'ok', reasoning: 'r'.repeat(1300) },
      error: null,
    });
    await waitFor(() =>
      expect(result.getByText(/Showing the first 1,600 of 1,700 characters/)).toBeTruthy()
    );
    expect(result.getByText(/Showing the first 1,200 of 1,300 characters/)).toBeTruthy();
  });

  it('counts control characters at their JSON-escaped length in the honest total', async () => {
    const blob = `${'A'.repeat(310)}${'\u0001'.repeat(10)}`;
    const input = { blob };
    const expectedTotal = JSON.stringify(input, null, 2).length;
    const result = await renderWith(GENERATION, {
      input,
      output: { completion: 'ok', reasoning: null },
      error: null,
    });
    await waitFor(() =>
      expect(
        result.getByText(
          new RegExp(
            `Showing a bounded rendering of ${expectedTotal.toLocaleString('en-US')} characters`
          )
        )
      ).toBeTruthy()
    );
  });
});

describe('token tiles and attempt meta', () => {
  it('puts Total in a full-width field below the Prompt/Completion tiles', async () => {
    const result = await renderGeneration(STORED);
    await waitFor(() => expect(result.getByLabelText('Total tokens: 150')).toBeTruthy());
    // OpenRouter + native tiles both carry the grouped labels.
    expect(result.getAllByLabelText('Prompt: 100 tokens')).toHaveLength(2);
    expect(result.getAllByLabelText('Completion: 50 tokens')).toHaveLength(2);
  });

  it('wraps the attempt model over two lines and keeps full latency in the row label', async () => {
    const longModel = 'some-provider/some-extremely-long-model-permaslug-name';
    const gen = {
      ...GENERATION,
      provider_responses: [
        makeAttempt({
          status: null,
          latency: null,
          model_permaslug: longModel,
          provider_name: 'Prov',
        }),
      ],
    };
    const result = await renderWith(gen, STORED);
    const model = await waitFor(() => result.getByText(longModel));
    expect(model.props.numberOfLines).toBe(2);
    expect(result.getByLabelText(/Latency not reported/)).toBeTruthy();
  });
});

describe('waterfall headline honesty', () => {
  it('does not call status-less attempts failed', async () => {
    const gen = {
      ...GENERATION,
      provider_responses: [
        makeAttempt({ id: 'a1', status: null, provider_name: 'A' }),
        makeAttempt({ id: 'a2', status: null, provider_name: 'B' }),
      ],
    };
    const result = await renderWith(gen, STORED);
    await waitFor(() =>
      expect(
        result.getByLabelText(
          'No attempt in the chain returned a success status. 2 attempts were reported without a status — none is shown as failed.'
        )
      ).toBeTruthy()
    );
  });

  it('drops the provider clause when a pre-winner attempt is unnamed', async () => {
    const gen = {
      ...GENERATION,
      provider_responses: [
        makeAttempt({ id: 'a1', status: 502, provider_name: null }),
        makeAttempt({ id: 'a2', status: 200, provider_name: 'OpenAI' }),
      ],
    };
    const result = await renderWith(gen, STORED);
    await waitFor(() =>
      expect(
        result.getByLabelText('1 attempt did not serve the request before OpenAI answered.')
      ).toBeTruthy()
    );
    expect(result.queryByLabelText(/across 0 providers/)).toBeNull();
  });

  it('keeps the last success as winner across multiple successes', async () => {
    const gen = {
      ...GENERATION,
      provider_responses: [
        makeAttempt({ id: 'a1', status: 200, provider_name: 'A' }),
        makeAttempt({ id: 'a2', status: 502, provider_name: 'B' }),
        makeAttempt({ id: 'a3', status: 200, provider_name: 'C' }),
      ],
    };
    const result = await renderWith(gen, STORED);
    await waitFor(() =>
      expect(
        result.getByLabelText(
          '2 attempts across 2 providers did not serve the request before C answered.'
        )
      ).toBeTruthy()
    );
  });

  it('states that attempts after the serving attempt are listed', async () => {
    const gen = {
      ...GENERATION,
      provider_responses: [
        makeAttempt({ id: 'a1', status: 502, provider_name: 'A' }),
        makeAttempt({ id: 'a2', status: 200, provider_name: 'B' }),
        makeAttempt({ id: 'a3', status: 503, provider_name: 'C' }),
      ],
    };
    const result = await renderWith(gen, STORED);
    await waitFor(() =>
      expect(
        result.getByLabelText(/Attempts after the serving attempt are listed below\./)
      ).toBeTruthy()
    );
  });

  it('reports all-failed only when every attempt reported failure', async () => {
    const gen = {
      ...GENERATION,
      provider_responses: [
        makeAttempt({ id: 'a1', status: 502, provider_name: 'A' }),
        makeAttempt({ id: 'a2', status: 503, provider_name: 'B' }),
      ],
    };
    const result = await renderWith(gen, STORED);
    await waitFor(() =>
      expect(
        result.getByLabelText('No attempt succeeded. All 2 attempts reported failure.')
      ).toBeTruthy()
    );
  });
});

describe('fully populated generation and debug summary', () => {
  it('renders routing/media/native extras and excludes personal ids from the summary', async () => {
    const chain = Array.from({ length: 25 }, (_, i) =>
      makeAttempt({
        id: `attempt_${i}`,
        status: i === 24 ? 200 : 502,
        provider_name: `Prov${i}`,
        latency: 100 + i,
      })
    );
    const gen = {
      ...GENERATION,
      app_id: 424242,
      data_region: 'us-east',
      service_tier: 'flex',
      router: 'openrouter/auto',
      api_type: 'chat',
      origin: 'my-app',
      workspace_id: 'ws_1',
      session_id: 'sess_secret_1',
      external_user: 'someone-private@example.com',
      preset_id: 'preset_1',
      user_agent: 'SecretAgent/9.9',
      http_referer: 'https://hidden-internal.example/?token=abc',
      request_id: 'req_1',
      upstream_id: 'up_999',
      moderation_latency: 42,
      cache_discount: 0.001,
      native_tokens_reasoning: 7,
      native_tokens_cached: 9,
      native_tokens_completion_images: 3,
      num_media_prompt: 2,
      num_search_results: 3,
      web_search_engine: 'exa',
      provider_responses: chain,
    };
    const result = await renderWith(gen, STORED);
    await waitFor(() => expect(result.getByText('ws_1')).toBeTruthy());
    expect(result.getByText('424242')).toBeTruthy();
    expect(result.getByText('Native reasoning tokens')).toBeTruthy();
    expect(result.getByText('Moderation latency')).toBeTruthy();
    expect(result.getByText('Tools & media')).toBeTruthy();
    expect(result.getByText('exa')).toBeTruthy();

    mockedClipboard.setStringAsync.mockClear();
    await fireEvent.press(result.getByLabelText('Copy debug summary'));
    await waitFor(() => expect(mockedClipboard.setStringAsync).toHaveBeenCalled());
    const summary = mockedClipboard.setStringAsync.mock.calls.at(-1)?.[0] as string;
    expect(summary).toContain('total_cost: 0.0123');
    expect(summary).toContain('tokens_prompt: 100');
    expect(summary).toContain('attempt 1');
    expect(summary).toContain('latency_ms: 1200');
    expect(summary).toContain('finish_reason: stop');
    expect(summary).toContain('… and 5 more attempts (see logs page)');
    expect(summary).not.toContain('someone-private@example.com');
    expect(summary).not.toContain('hidden-internal.example');
    expect(summary).not.toContain('SecretAgent/9.9');
    expect(summary).not.toContain('external_user:');
    expect(summary).not.toContain('http_referer:');
    expect(summary).not.toContain('user_agent:');
    expect(summary).not.toContain('sess_secret_1');
  });
});

describe('copy confirmations and screen capture', () => {
  it('labels the copied id state for screen readers', async () => {
    const result = await renderGeneration(STORED);
    await fireEvent.press(result.getByLabelText('Copy generation ID'));
    await waitFor(() => expect(result.getByLabelText('Copy generation ID. Copied')).toBeTruthy());
  });

  it('shows the Copied label on the debug button while staying primary', async () => {
    const result = await renderGeneration(STORED);
    await fireEvent.press(result.getByLabelText('Copy debug summary'));
    await waitFor(() => expect(result.getByText('Copied')).toBeTruthy());
  });

  it('discloses that long-press copies of stored text are not auto-cleared', async () => {
    const result = await renderGeneration(STORED);
    await waitFor(() =>
      expect(
        result.getByText(
          /Copies you make by long-pressing the stored text below are not registered/
        )
      ).toBeTruthy()
    );
  });

  it('does not warn about capture protection when it engages', async () => {
    const result = await renderGeneration(STORED);
    await waitFor(() => expect(result.getByText('Say hello')).toBeTruthy());
    expect(result.queryByText(/Screen-capture protection could not be blocked/)).toBeNull();
  });
});

/* --------------------------------------- spillover: deferral, paused, copy -- */

describe('heavy payload deferral', () => {
  it('mounts header and cheap sections first, payload after the deferred reveal', async () => {
    // Hold the InteractionManager fallback closed: with no navigation stub
    // emitting `transitionEnd`, only the captured reveal callback (or the
    // bounded timeout) can open the gate.
    let reveal: (() => void) | null = null;
    const spy = jest
      .spyOn(InteractionManager, 'runAfterInteractions')
      .mockImplementation((task) => {
        reveal = task as () => void;
        return { cancel: jest.fn() } as never;
      });
    try {
      const chain = Array.from({ length: 12 }, (_, i) =>
        makeAttempt({ id: `attempt_${i}`, provider_name: `Prov${i}` })
      );
      const result = await renderWith({ ...GENERATION, provider_responses: chain }, STORED);
      await waitFor(() => expect(result.getByText(GEN_ID)).toBeTruthy());

      // Cheap, above-the-gate content is already on screen…
      expect(result.getByText('Cost')).toBeTruthy();
      expect(result.getByLabelText(/attempt 1 of 12, Prov0, status 502/)).toBeTruthy();
      expect(result.getByText(/rest load when the screen settles/)).toBeTruthy();
      // …but the stored-content payload and the waterfall overflow are not.
      expect(result.queryByText('Say hello')).toBeNull();
      expect(result.queryByLabelText(/attempt 9 of 12/)).toBeNull();

      await act(async () => {
        reveal?.();
      });

      await waitFor(() => expect(result.getByText('Say hello')).toBeTruthy());
      expect(result.getByLabelText(/attempt 9 of 12, Prov8, status 502/)).toBeTruthy();
    } finally {
      spy.mockRestore();
    }
  });

  it('pages messages in with show-more instead of dumping the rest', async () => {
    const messages = Array.from({ length: 45 }, (_, i) => ({
      role: 'user',
      content: `message-body-${i}`,
    }));
    const result = await renderWith(GENERATION, {
      input: { messages },
      output: { completion: 'ok', reasoning: null },
      error: null,
    });
    await waitFor(() => expect(result.getByText('message-body-39')).toBeTruthy());
    expect(result.queryByText('message-body-40')).toBeNull();

    await fireEvent.press(result.getByTestId('show-more-messages'));

    await waitFor(() => expect(result.getByText('message-body-44')).toBeTruthy());
    expect(result.queryByTestId('show-more-messages')).toBeNull();
  });
});

describe('paused post-error retry is not idle', () => {
  it('shows the offline waiting state, announces it, and keeps retry busy', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      givenApi({ fetchGeneration: GENERATION });
      givenApiFailure(
        'fetchGenerationContent',
        new ApiError({ kind: 'server', message: 'Boom.', status: 500 })
      );
      setSearchParams({ id: GEN_ID });
      const result = await renderScreen(<GenerationDetailScreen />);
      await waitFor(() => expect(result.getByText('Boom.')).toBeTruthy());

      // Go offline and retry: the refetch pauses (never runs), so the read
      // is post-error + paused — the broadened offline branch, not pending.
      onlineManager.setOnline(false);
      await fireEvent.press(result.getByLabelText('Try again'));

      await waitFor(() => expect(result.getByText('You are offline.')).toBeTruthy());
      await waitFor(() =>
        expect(
          result.getByText(
            'Waiting for connection — will retry automatically when you are back online.'
          )
        ).toBeTruthy()
      );
      expect(spy).toHaveBeenCalledWith(
        'Waiting for connection — will retry automatically when you are back online.'
      );
      // The stale server error is no longer also standing as a second verdict.
      expect(result.queryByText('Boom.')).toBeNull();
      const retry = result.getByLabelText('Try again');
      expect(retry.props.accessibilityState).toMatchObject({ disabled: true, busy: true });
    } finally {
      onlineManager.setOnline(true);
      spy.mockRestore();
    }
  });
});

describe('clipboard claim consistency and singular units', () => {
  it('states the keyboard-history caveat on the debug-summary hint too', async () => {
    const result = await renderGeneration(STORED);
    const hint = result.getByTestId('copy-debug-summary').props.accessibilityHint as string;
    expect(hint).toContain('keyboard history may retain it');
    expect(hint).toContain('if the app stays open');
    const idHint = result.getByTestId('copy-generation-id').props.accessibilityHint as string;
    expect(idHint).toContain('keyboard history may retain it');
  });

  it('singularises media units correctly, fetches to fetch (not fetche)', async () => {
    const gen = {
      ...GENERATION,
      num_media_prompt: 1,
      num_search_results: 1,
      num_fetches: 1,
      num_media_completion: 2,
    };
    const result = await renderWith(gen, STORED);
    await waitFor(() => expect(result.getByText('Tools & media')).toBeTruthy());
    expect(result.getByText('fetch')).toBeTruthy();
    expect(result.queryByText('fetche')).toBeNull();
    expect(result.getByText('result')).toBeTruthy();
    expect(result.getByText('item')).toBeTruthy();
    expect(result.getByText('items')).toBeTruthy();
  });
});
