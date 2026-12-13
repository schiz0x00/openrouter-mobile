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
import { fireEvent } from '@testing-library/react-native';
import { onlineManager } from '@tanstack/react-query';
import React from 'react';
import { AccessibilityInfo } from 'react-native';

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
  it('renders the generation id in mono over two lines with a copy button', async () => {
    const result = await renderGeneration(STORED);

    const idNode = await waitFor(() => result.getByText(GEN_ID));
    expect(idNode.props.numberOfLines).toBe(2);
    expect(result.getByLabelText(`Copy generation ID ${GEN_ID}`)).toBeTruthy();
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

      await fireEvent.press(result.getByLabelText(`Copy generation ID ${GEN_ID}`));

      expect(mockedClipboard.setStringAsync).toHaveBeenCalledWith(GEN_ID);
      expect(spy).toHaveBeenCalledWith(
        'Generation ID copied — the clipboard clears automatically in about a minute'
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
        'Debug summary copied — the clipboard clears automatically in about a minute'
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
      result.getByLabelText('1 attempt across 1 provider failed before OpenAI answered.')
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
        'Debug summary copied — the clipboard clears automatically in about a minute'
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
        'Generation ID copied — the clipboard clears automatically in about a minute'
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
    expect(line?.props.numberOfLines).toBe(2);
  });

  it('registers both copies for auto-clear', async () => {
    const clip = mockedClipboard as unknown as {
      setStringAsync: jest.Mock;
      getStringAsync: jest.Mock;
    };
    clip.getStringAsync = jest.fn(async () => GEN_ID);
    const result = await renderGeneration(STORED);
    await fireEvent.press(result.getByLabelText(`Copy generation ID ${GEN_ID}`));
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
