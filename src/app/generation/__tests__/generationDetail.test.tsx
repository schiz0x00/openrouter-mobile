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
import * as ScreenCapture from 'expo-screen-capture';
import { act, fireEvent } from '@testing-library/react-native';
import { onlineManager } from '@tanstack/react-query';
import React from 'react';
import {
  AccessibilityInfo,
  Dimensions,
  InteractionManager,
  Linking,
  Platform,
  StyleSheet,
} from 'react-native';

import GenerationDetailScreen from '../[id]';
import { ApiError } from '../../../lib/api/errors';
import { generationSchema } from '../../../lib/api/schemas';
import { useCredentialStore } from '../../../state/credential';
import { themes } from '../../../theme/tokens';
import {
  givenApi,
  givenApiFailure,
  mockedOpenrouter,
  renderScreen,
  routerMock,
  setIsFocused,
  setSearchParams,
  waitFor,
} from '../../../testing/screen';
import {
  clearCopiedSecretNow,
  resetClipboardSecretRegistry,
} from '../../../lib/storage/clipboardSecret';

jest.mock('expo-clipboard', () => ({
  setStringAsync: jest.fn(async () => true),
  getStringAsync: jest.fn(async () => ''),
}));

// The screen engages the shared ref-counted capture guard from `_layout`
// (#18); importing it registers NetInfo/SplashScreen wiring at module
// scope, so those native modules get the same lightweight doubles the
// root-layout suite uses.
jest.mock('expo-screen-capture', () => ({
  preventScreenCaptureAsync: jest.fn(async () => undefined),
  allowScreenCaptureAsync: jest.fn(async () => undefined),
  enableAppSwitcherProtectionAsync: jest.fn(async () => undefined),
  disableAppSwitcherProtectionAsync: jest.fn(async () => undefined),
}));
jest.mock('expo-splash-screen', () => ({
  preventAutoHideAsync: jest.fn(async () => undefined),
  hideAsync: jest.fn(async () => undefined),
}));
jest.mock('@react-native-community/netinfo', () => ({
  __esModule: true,
  default: {
    addEventListener: jest.fn(() => () => undefined),
    fetch: jest.fn(async () => ({ isConnected: true, isInternetReachable: true })),
  },
}));

const mockedClipboard = Clipboard as unknown as {
  setStringAsync: jest.Mock<Promise<boolean>, [string]>;
};

const mockedScreenCapture = ScreenCapture as unknown as {
  preventScreenCaptureAsync: jest.Mock<Promise<void>, []>;
  allowScreenCaptureAsync: jest.Mock<Promise<void>, []>;
  enableAppSwitcherProtectionAsync: jest.Mock<Promise<void>, []>;
  disableAppSwitcherProtectionAsync: jest.Mock<Promise<void>, []>;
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

type TestNode = {
  parent: TestNode | null;
  props: Record<string, unknown>;
  children?: unknown;
};

function ancestorsOf(node: { parent: unknown }): TestNode[] {
  const chain: TestNode[] = [];
  let current = node.parent as TestNode | null;
  while (current) {
    chain.push(current);
    current = current.parent as TestNode | null;
  }
  return chain;
}

/** The test window's font scale, sanitized the way the screens sanitize it. */
function windowFontScale(): number {
  const fontScale = Dimensions.get('window').fontScale;
  return Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
}

/** Every flattened numeric `height` style in a rendered tree, in order. */
function renderedHeights(result: { toJSON: () => unknown }): number[] {
  const heights: number[] = [];
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    const host = node as { props?: { style?: unknown }; children?: unknown };
    const style = host.props?.style
      ? (StyleSheet.flatten(host.props.style as never) as Record<string, unknown>)
      : null;
    if (typeof style?.height === 'number') heights.push(style.height);
    const children = host.children;
    if (Array.isArray(children)) children.forEach(walk);
  };
  walk(result.toJSON());
  return heights;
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
  it('renders the error section before the waterfall, with no empty stored-content heading', async () => {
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
    // Error-only payload: no bare "Stored content" heading over nothing —
    // the error section above owns the failure (#11).
    expect(contentAt).toBe(-1);
    expect(errorAt).toBeLessThan(waterfallAt);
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
          'You paid this much more than the provider charged OpenRouter — OpenRouter margin, after any cache discount.'
        )
      ).toBeTruthy()
    );
    expect(result.queryByText(/before any cache discount/)).toBeNull();
    // The full sentence is the rendered text (not just the accessibility
    // label), and no numberOfLines cap cuts it off at two lines.
    const note = result.getByText(
      'You paid this much more than the provider charged OpenRouter — OpenRouter margin, after any cache discount.'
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

    await fireEvent.press(result.getByLabelText('What OpenRouter documents'));

    await waitFor(() =>
      expect(result.getByText(/documents usage and total_cost as equal/)).toBeTruthy()
    );
    expect(result.queryByText(/`usage`/)).toBeNull();
    expect(result.queryByText(/`tool_calls`/)).toBeNull();
    expect(result.getByText(/Its wording may differ from the normalised value above/)).toBeTruthy();
    expect(result.queryByText(/tool_calls and stop map onto/)).toBeNull();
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
    const result = await renderGeneration(STORED);

    // The generation-ID copy: registered on copy, so a wipe clears it
    // while it is still the clipboard content.
    clip.getStringAsync.mockResolvedValue(GEN_ID);
    await fireEvent.press(result.getByLabelText('Copy generation ID'));
    await waitFor(() => expect(result.getByLabelText('Copy generation ID. Copied')).toBeTruthy());
    await expect(clearCopiedSecretNow()).resolves.toBe(true);
    expect(clip.setStringAsync).toHaveBeenCalledWith('');
    resetClipboardSecretRegistry();

    // The debug-summary copy registers through its own handler (a separate
    // `rememberCopiedText` call site): deleting that registration must
    // fail here, because the screen promises "debug summary copied —
    // clipboard clears automatically…" for this copy too. The clipboard
    // double must answer with the exact summary that was copied, which is
    // what `clearCopiedSecretNow` compares against the registration.
    clip.setStringAsync.mockClear();
    await fireEvent.press(result.getByLabelText('Copy debug summary'));
    await waitFor(() =>
      expect(result.getByLabelText('Copy debug summary. Debug summary copied')).toBeTruthy()
    );
    expect(clip.setStringAsync).toHaveBeenCalledWith(
      expect.stringContaining('generation debug summary')
    );
    const summary = clip.setStringAsync.mock.calls.at(-1)?.[0] as string;
    clip.getStringAsync.mockResolvedValue(summary);
    clip.setStringAsync.mockClear();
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

  it('treats a non-BYOK upstream $0 as the absent sentinel, not a measured charge (#6)', async () => {
    const gen = {
      ...GENERATION,
      total_cost: 0,
      usage: 0,
      upstream_inference_cost: 0,
      cache_discount: 0,
    };
    const result = await renderWith(gen, STORED);
    await waitFor(() =>
      expect(result.getByText('Not reported — only sent for BYOK requests.')).toBeTruthy()
    );
    expect(result.queryByText('Difference')).toBeNull();
    expect(result.queryByText('Charged cost and upstream cost are the same.')).toBeNull();
    expect(result.getByText('No cache discount applied.')).toBeTruthy();
  });

  it('invents no margin over a $0 sentinel upstream on a paid non-BYOK request (#6)', async () => {
    const gen = { ...GENERATION, upstream_inference_cost: 0 };
    const result = await renderWith(gen, STORED);
    await waitFor(() =>
      expect(result.getByText('Not reported — only sent for BYOK requests.')).toBeTruthy()
    );
    expect(result.queryByText('Difference')).toBeNull();
  });

  it('bills a BYOK upstream charge to the user’s own key, with no margin wording (#6)', async () => {
    const gen = { ...GENERATION, is_byok: true };
    const result = await renderWith(gen, STORED);
    await waitFor(() =>
      expect(result.getByText(/provider billed directly to your own provider key/)).toBeTruthy()
    );
    expect(result.getByText(/not billed by OpenRouter/)).toBeTruthy();
    expect(result.queryByText(/OpenRouter margin/)).toBeNull();
    expect(result.queryByText(/provider charged OpenRouter/)).toBeNull();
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
    expect(result.getByLabelText(/Prompt: Not reported/)).toBeTruthy();
    expect(result.queryByLabelText(/Prompt: Not reported tokens/)).toBeNull();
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
      () => expect(result.getByLabelText("Couldn't refresh the content")).toBeTruthy(),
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
    // The PartialNotice owns the failure (exact label — the retry's derived
    // name appends "— Retry"), and the header footnote no longer repeats it.
    await waitFor(() => expect(result.getByLabelText("Couldn't refresh")).toBeTruthy(), {
      timeout: 3000,
    });
    expect(result.getByLabelText("Couldn't refresh — Retry")).toBeTruthy();
    expect(result.queryByText(/Couldn't refresh · showing data from/)).toBeNull();
    // The notice's retry re-runs the read.
    const fetchGeneration = mockedOpenrouter.fetchGeneration as unknown as jest.Mock;
    const callsBefore = fetchGeneration.mock.calls.length;
    await fireEvent.press(result.getByLabelText("Couldn't refresh — Retry"));
    await waitFor(() => expect(fetchGeneration.mock.calls.length).toBeGreaterThan(callsBefore));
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
    // The stated format rule includes the length bound the id broke (#9).
    expect(result.getByText(/max 128 characters/)).toBeTruthy();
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
  it('mounts an 8-message first page with an honest count', async () => {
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
      expect(result.getByText(/Showing the first 8 of 41 messages/)).toBeTruthy()
    );
    expect(result.getByText('message-body-7')).toBeTruthy();
    expect(result.queryByText('message-body-8')).toBeNull();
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
        result.getByText(/Copies you make by long-pressing selectable text on this screen/)
      ).toBeTruthy()
    );
    expect(result.getByText(/any error or raw response, and routing ids below/)).toBeTruthy();
  });

  it('does not warn about capture protection when it engages', async () => {
    mockedScreenCapture.preventScreenCaptureAsync.mockImplementation(async () => undefined);
    const result = await renderGeneration(STORED);
    await waitFor(() => expect(result.getByText('Say hello')).toBeTruthy());
    // The shared guard actually engaged — the absence assertion alone passed
    // identically when protection never ran (#21).
    await waitFor(() => expect(mockedScreenCapture.preventScreenCaptureAsync).toHaveBeenCalled());
    expect(result.queryByText(/Screen capture could not be blocked/)).toBeNull();
  });

  it('warns and announces when capture protection cannot engage (#18/#21)', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    mockedScreenCapture.preventScreenCaptureAsync.mockRejectedValueOnce(new Error('unavailable'));
    try {
      const result = await renderGeneration(STORED);
      await waitFor(() =>
        expect(result.getByText(/Screen capture could not be blocked/)).toBeTruthy()
      );
      expect(spy).toHaveBeenCalledWith(
        'Screen capture could not be blocked on this device — stored content below can be captured.'
      );
    } finally {
      spy.mockRestore();
      mockedScreenCapture.preventScreenCaptureAsync.mockImplementation(async () => undefined);
    }
  });

  it('warns and announces when only the app-switcher engage fails, though screenshots block', async () => {
    // `acquireScreenCaptureProtection` still resolves here (screenshots are
    // blocked); only the iOS recents blur is missing. The screen must not
    // read that resolve as fully blocked — it settles the gate as
    // protection-unavailable so the existing header warning + announce
    // fire, while the payload itself still shows.
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    mockedScreenCapture.enableAppSwitcherProtectionAsync.mockRejectedValueOnce(
      new Error('unavailable')
    );
    try {
      const result = await renderGeneration(STORED);
      await waitFor(() =>
        expect(result.getByText(/Screen capture could not be blocked/)).toBeTruthy()
      );
      expect(spy).toHaveBeenCalledWith(
        'Screen capture could not be blocked on this device — stored content below can be captured.'
      );
      await waitFor(() => expect(result.getByText('Say hello')).toBeTruthy());
    } finally {
      spy.mockRestore();
      mockedScreenCapture.enableAppSwitcherProtectionAsync.mockImplementation(
        async () => undefined
      );
    }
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

      // The waterfall's first page is already on screen…
      expect(result.getByLabelText(/attempt 1 of 12, Prov0, status 502/)).toBeTruthy();
      expect(result.getByText(/rest load when the screen settles/)).toBeTruthy();
      // …but the stored-content payload, the waterfall overflow and the
      // below-fold cheap sections are not: their settled SectionHeaders
      // stand over skeleton placeholders until the reveal (#2).
      expect(result.queryByText('Say hello')).toBeNull();
      expect(result.queryByLabelText(/attempt 9 of 12/)).toBeNull();
      expect(result.getByText('Cost')).toBeTruthy();
      expect(result.queryByText('Charged to you')).toBeNull();
      expect(result.queryByText('Total tokens')).toBeNull();

      await act(async () => {
        reveal?.();
      });

      await waitFor(() => expect(result.getByText('Say hello')).toBeTruthy());
      await waitFor(() => expect(result.getByText('Charged to you')).toBeTruthy());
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
    await waitFor(() => expect(result.getByText('message-body-7')).toBeTruthy());
    expect(result.queryByText('message-body-8')).toBeNull();

    await fireEvent.press(result.getByTestId('show-more-messages'));

    await waitFor(() => expect(result.getByText('message-body-44')).toBeTruthy());
    expect(result.queryByTestId('show-more-messages')).toBeNull();
  });
});

describe('paused post-error retry is not idle', () => {
  it('shows the offline waiting state, announces it, and keeps retry disabled without a spinner', async () => {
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
      // One verdict (#1): the offline ErrorState already says it, so the
      // waiting caption is suppressed — the announcement still lands.
      expect(
        result.queryByText(
          'Waiting for connection — will retry automatically when you are back online.'
        )
      ).toBeNull();
      await waitFor(() =>
        expect(spy).toHaveBeenCalledWith(
          'Waiting for connection — will retry automatically when you are back online.'
        )
      );
      // The stale server error is no longer also standing as a second verdict.
      expect(result.queryByText('Boom.')).toBeNull();
      const retry = result.getByLabelText('Try again');
      // Paused, not busy: disabled so the tap cannot no-op, but no spinner
      // (`busy`/`loading`) over a read that is not running.
      expect(retry.props.accessibilityState).toMatchObject({ disabled: true, busy: false });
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
    // Unit composed into the value (#8): one spoken phrase, no orphan note.
    expect(result.getByText('1 fetch')).toBeTruthy();
    expect(result.queryByText('fetche')).toBeNull();
    expect(result.getByLabelText('Fetches: 1 fetch')).toBeTruthy();
    expect(result.getByText('1 result')).toBeTruthy();
    expect(result.getByText('1 item')).toBeTruthy();
    expect(result.getByText('2 items')).toBeTruthy();
  });
});

/* ------------------------------------------- round-6 regression pins -- */

describe('credential gates (#7)', () => {
  it('shows a retryable error while checking with a retained credential error', async () => {
    givenApi({ fetchGeneration: GENERATION, fetchGenerationContent: STORED });
    setSearchParams({ id: GEN_ID });
    const result = await renderScreen(<GenerationDetailScreen />);
    await act(async () => {
      useCredentialStore.setState({
        status: 'checking',
        profile: null,
        error: new ApiError({ kind: 'unknown', message: 'Secure store unavailable.' }),
      } as never);
    });
    await waitFor(() => expect(result.getByText('Secure store unavailable.')).toBeTruthy());
    expect(result.queryByText('Connect a key')).toBeNull();
  });

  it('holds a skeleton while the credential is still checking', async () => {
    givenApi({ fetchGeneration: GENERATION, fetchGenerationContent: STORED });
    setSearchParams({ id: GEN_ID });
    const result = await renderScreen(<GenerationDetailScreen />);
    await act(async () => {
      useCredentialStore.setState({ status: 'checking', profile: null, error: null } as never);
    });
    await waitFor(() => expect(result.getAllByLabelText('Loading').length).toBeGreaterThan(0));
    expect(result.queryByText('Connect a key')).toBeNull();
    expect(result.queryByText(/Connect an account/)).toBeNull();
  });

  it('uses the invalid headline and different-key copy for a rejected key', async () => {
    givenApi({ fetchGeneration: GENERATION, fetchGenerationContent: STORED });
    setSearchParams({ id: GEN_ID });
    const result = await renderScreen(<GenerationDetailScreen />);
    await act(async () => {
      useCredentialStore.setState({
        status: 'invalid',
        profile: null,
        error: new ApiError({ kind: 'unauthorized', message: 'Rejected.' }),
      } as never);
    });
    await waitFor(() => expect(result.getByText('That key was rejected')).toBeTruthy());
    expect(result.getByText(/Connect a different key to read this request/)).toBeTruthy();
  });
});

describe('malformed id recovery (#5)', () => {
  it('goes back when the stack can go back (no pushed Activity loop)', async () => {
    setSearchParams({ id: 'not-a-gen-id' });
    const result = await renderScreen(<GenerationDetailScreen />);
    await waitFor(() => expect(result.getByText('That is not a generation id')).toBeTruthy());
    await fireEvent.press(result.getByLabelText('Back to Activity'));
    expect(routerMock.back).toHaveBeenCalled();
    expect(routerMock.push).not.toHaveBeenCalledWith('/activity');
  });

  it('replaces to Activity on a cold start with nowhere to go back to', async () => {
    (routerMock.canGoBack as jest.Mock).mockReturnValueOnce(false);
    setSearchParams({ id: 'not-a-gen-id' });
    const result = await renderScreen(<GenerationDetailScreen />);
    await waitFor(() => expect(result.getByText('That is not a generation id')).toBeTruthy());
    await fireEvent.press(result.getByLabelText('Back to Activity'));
    expect(routerMock.replace).toHaveBeenCalledWith('/activity');
  });
});

describe('offline retained content (#1)', () => {
  it('keeps retained payload under one paused-refresh line, with no unread verdict', async () => {
    const result = await renderGeneration(STORED);
    await waitFor(() => expect(result.getByText('Say hello')).toBeTruthy());
    onlineManager.setOnline(false);
    try {
      const scrollView = result.getByTestId('generation-detail');
      const refreshControl = (
        scrollView.props as { refreshControl?: { props: { onRefresh?: () => void } } }
      ).refreshControl;
      refreshControl?.props.onRefresh?.();
      await waitFor(() =>
        expect(
          result.getByText('Showing last loaded content — refresh paused offline.')
        ).toBeTruthy()
      );
      expect(result.getByText('Say hello')).toBeTruthy();
      expect(result.queryByText('Content unread — you are offline')).toBeNull();
      expect(result.queryByText('You are offline.')).toBeNull();
      // The paused PartialNotice retry is disabled, not a live no-op tap.
      const noticeRetry = result.getByLabelText("Couldn't refresh the content — Retry");
      expect(noticeRetry.props.accessibilityState?.disabled).toBe(true);
      // Breathing room below the notice stack: md above the caption and
      // md above the retained payload it qualifies.
      const captionStyle = StyleSheet.flatten(
        result.getByText('Showing last loaded content — refresh paused offline.').props
          .style as never
      ) as Record<string, unknown>;
      expect(captionStyle.marginTop).toBe(themes.dark.spacing.md);
      const payloadAncestorStyles = ancestorsOf(result.getByText('Say hello')).map((ancestor) =>
        StyleSheet.flatten(ancestor.props.style as never)
      ) as Record<string, unknown>[];
      expect(
        payloadAncestorStyles.some((style) => style.marginTop === themes.dark.spacing.md)
      ).toBe(true);
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it('warns about long-press copies for a failed generation with no stored payload (#19)', async () => {
    const result = await renderGeneration(FAILED);
    await waitFor(() => expect(result.getByText('Provider exploded')).toBeTruthy());
    expect(result.getByText(/any error or raw response, and routing ids below/)).toBeTruthy();
  });
});

describe('server string hygiene (#2)', () => {
  it('collapses newlines and BiDi controls in metadata and the debug summary', async () => {
    const evil = 'Evil\nprovider_name: spoofed‮name';
    const gen = { ...GENERATION, provider_name: evil };
    const result = await renderWith(gen, STORED);
    await waitFor(() => expect(result.getByText('Evil provider_name: spoofedname')).toBeTruthy());

    mockedClipboard.setStringAsync.mockClear();
    await fireEvent.press(result.getByLabelText('Copy debug summary'));
    await waitFor(() => expect(mockedClipboard.setStringAsync).toHaveBeenCalled());
    const summary = mockedClipboard.setStringAsync.mock.calls.at(-1)?.[0] as string;
    const providerLines = summary.split('\n').filter((l) => l.startsWith('provider_name:'));
    expect(providerLines).toHaveLength(1);
    expect(providerLines[0]).toContain('Evil provider_name: spoofedname');
  });

  it('falls back to the route id when the server id is empty', async () => {
    const gen = { ...GENERATION, id: '' };
    const result = await renderWith(gen, STORED);
    await waitFor(() => expect(result.getByText('Say hello')).toBeTruthy());
    expect(result.getByText(GEN_ID)).toBeTruthy();
    const fetchContent = mockedOpenrouter.fetchGenerationContent as unknown as jest.Mock;
    expect(fetchContent.mock.calls.length).toBeGreaterThan(0);
    expect(fetchContent.mock.calls.every((c) => JSON.stringify(c).includes(GEN_ID))).toBe(true);
  });
});

describe('bounded JSON honesty (#14/#22)', () => {
  it('labels a depth-capped total as a lower bound', async () => {
    let deep: Record<string, unknown> = { leaf: 'x'.repeat(50) };
    for (let i = 0; i < 12; i += 1) deep = { wrap: deep };
    const result = await renderWith(GENERATION, {
      input: deep,
      output: { completion: 'ok', reasoning: null },
      error: null,
    });
    await waitFor(() => expect(result.getByText(/bounded rendering of at least/)).toBeTruthy());
  });

  it('counts lone surrogates at their JSON-escaped length', async () => {
    const blob = `${'A'.repeat(310)}\uD800${'\u0001'.repeat(5)}`;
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

describe('error section deferral and billing (#9/#12)', () => {
  it('gates retry history behind the heavy reveal but keeps the error head up front', async () => {
    let reveal: (() => void) | null = null;
    const spy = jest
      .spyOn(InteractionManager, 'runAfterInteractions')
      .mockImplementation((task) => {
        reveal = task as () => void;
        return { cancel: jest.fn() } as never;
      });
    try {
      const previous = Array.from({ length: 12 }, (_, i) => ({
        code: 500 + i,
        message: `err-${i}`,
        provider_name: `Prov${i}`,
        raw: null,
      }));
      const result = await renderWith(GENERATION, {
        ...FAILED,
        error: { ...FAILED.error, previous_errors: previous },
      });
      await waitFor(() => expect(result.getByText('Provider exploded')).toBeTruthy());
      expect(result.getByLabelText(/Earlier attempt 1/)).toBeTruthy();
      expect(result.queryByLabelText(/Earlier attempt 12/)).toBeNull();
      expect(result.getByText(/rest load when the screen settles/)).toBeTruthy();

      await act(async () => {
        reveal?.();
      });
      await waitFor(() => expect(result.getByLabelText(/Earlier attempt 12/)).toBeTruthy());
    } finally {
      spy.mockRestore();
    }
  });

  it('states the billed amount when the header charge is positive', async () => {
    const result = await renderWith(GENERATION, FAILED);
    await waitFor(() => expect(result.getByText(/Billed \$0\.01/)).toBeTruthy());
    expect(result.getByText(/provider time may already have been spent/)).toBeTruthy();
  });

  it('omits the billing sentence when no charge is shown', async () => {
    const gen = { ...GENERATION, total_cost: 0, usage: 0, upstream_inference_cost: null };
    const result = await renderWith(gen, FAILED);
    await waitFor(() => expect(result.getByText('Provider exploded')).toBeTruthy());
    expect(result.queryByText(/Billed \$|may still be billed/)).toBeNull();
    expect(result.getByText(/OpenAI, status 502/)).toBeTruthy();
  });
});

describe('count grammar (#10)', () => {
  it('keys the waterfall noun on the total, not the failed count', async () => {
    const gen = {
      ...GENERATION,
      provider_responses: [
        makeAttempt({ id: 'a1', status: 502, provider_name: 'A' }),
        makeAttempt({ id: 'a2', status: null, provider_name: 'B' }),
        makeAttempt({ id: 'a3', status: null, provider_name: 'C' }),
        makeAttempt({ id: 'a4', status: null, provider_name: 'D' }),
        makeAttempt({ id: 'a5', status: null, provider_name: 'E' }),
      ],
    };
    const result = await renderWith(gen, STORED);
    await waitFor(() =>
      expect(
        result.getByLabelText(
          'No attempt succeeded. 1 of 5 attempts reported failure; 4 had no reported status.'
        )
      ).toBeTruthy()
    );
  });

  it('speaks one token as "1 token"', async () => {
    const gen = { ...GENERATION, tokens_prompt: 1, tokens_completion: 2 };
    const result = await renderWith(gen, STORED);
    await waitFor(() => expect(result.getByLabelText('Prompt: 1 token')).toBeTruthy());
    expect(result.queryByLabelText('Prompt: 1 tokens')).toBeNull();
    // The visible unit pluralises too, not only the spoken label: the
    // prompt tile's detail is the singular 'token' (completion keeps
    // 'tokens', so an exact singular match can only be the prompt tile).
    expect(result.getAllByText('token')).toHaveLength(1);
    expect(result.getAllByText('tokens').length).toBeGreaterThan(0);
  });

  it('singularises the show-more hint and leaves an all-shown status (#10/#16)', async () => {
    // 8 first page + one 40-page leaves exactly 1 for the final press.
    const messages = Array.from({ length: 49 }, (_, i) => ({
      role: 'user',
      content: `message-body-${i}`,
    }));
    const result = await renderWith(GENERATION, {
      input: { messages },
      output: { completion: 'ok', reasoning: null },
      error: null,
    });
    await waitFor(() => expect(result.getByText('message-body-7')).toBeTruthy());
    await fireEvent.press(result.getByTestId('show-more-messages'));
    await waitFor(() => expect(result.getByText('message-body-47')).toBeTruthy());
    const hint = result.getByTestId('show-more-messages').props.accessibilityHint as string;
    expect(hint).toBe('Shows the next 1 message');

    await fireEvent.press(result.getByTestId('show-more-messages'));
    await waitFor(() => expect(result.getByText('All 49 messages shown.')).toBeTruthy());
  });
});

describe('copied check contrast (#0)', () => {
  it('tones the copied check with the on-accent ink on the primary button', async () => {
    const result = await renderGeneration(STORED);
    await fireEvent.press(result.getByLabelText('Copy debug summary'));
    await waitFor(() => expect(result.getByText('Copied')).toBeTruthy());

    // The unlabelled `check` in the Button's leading slot now dispatches
    // inside `Icon` to its static stroke path (no SymbolView tintColor
    // host), so the on-accent tone rides the SVG stroke instead —
    // react-native-svg folds it to an ARGB brush payload (the Icon.test
    // fillCarriesColour pattern), signed or unsigned.
    const CHECK_PATH = 'M4.5 12.5l5 5L19.5 6.5';
    const strokes: string[] = [];
    const walk = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      const props = (node as { props?: Record<string, unknown> }).props;
      if (props && props.d === CHECK_PATH && 'stroke' in props)
        strokes.push(JSON.stringify(props.stroke));
      const children = (node as { children?: unknown[] }).children;
      if (Array.isArray(children)) children.forEach(walk);
    };
    walk(result.root);
    const argbOf = (hex: string) => {
      const rgb = Number.parseInt(hex.slice(1), 16);
      const argb = (0xff000000 | rgb) >>> 0;
      return [String(argb), String(argb | 0)];
    };
    const inkCandidates = [
      ...argbOf(themes.dark.colors.onAccent),
      ...argbOf(themes.light.colors.onAccent),
    ];
    expect(strokes.length).toBeGreaterThan(0);
    expect(strokes.some((s) => inkCandidates.some((c) => s.includes(c)))).toBe(true);
  });
});

/* ------------------------------------------------------- round-7 pins -- */

describe('error message tone (#0)', () => {
  it('renders the recorded failure message in primary tone, not a danger wall', async () => {
    const result = await renderGeneration(FAILED);
    const message = await waitFor(() => result.getByText('Provider exploded'));
    // ui/Text consumes variant/tone into the base style, so assert on the
    // resolved ink: primary text colour, never the danger colour.
    const flat = StyleSheet.flatten(message.props.style as never) as Record<string, unknown>;
    expect([themes.dark.colors.text, themes.light.colors.text]).toContain(flat.color);
    expect([themes.dark.colors.danger, themes.light.colors.danger]).not.toContain(flat.color);
  });
});

describe('header honesty round 7 (#9/#12/#15)', () => {
  it('shows Not reported instead of a bare dash when created_at is missing', async () => {
    const result = await renderWith({ ...GENERATION, created_at: null }, STORED);
    await waitFor(() => expect(result.getByText('Say hello')).toBeTruthy());
    expect(result.queryByText('—')).toBeNull();
    expect(result.getAllByText('Not reported').length).toBeGreaterThan(0);
  });

  it('labels the service-tier chip and its spoken form', async () => {
    const result = await renderWith({ ...GENERATION, service_tier: 'priority' }, STORED);
    await waitFor(() => expect(result.getByText('Tier: priority')).toBeTruthy());
    expect(result.getByLabelText(/Tier priority/)).toBeTruthy();
  });

  it('describes the debug-summary exclusions exactly as built', async () => {
    const result = await renderGeneration(STORED);
    const hint = result.getByTestId('copy-debug-summary').props.accessibilityHint as string;
    expect(hint).toContain('(no stored content, external user id, user agent or referer)');
    expect(hint).not.toContain('personal identifiers excluded');
  });
});

describe('cost and token copy round 7 (#6/#7/#13/#28)', () => {
  it('does not blame BYOK exclusivity when a BYOK upstream cost simply was not sent', async () => {
    const gen = { ...GENERATION, is_byok: true, upstream_inference_cost: null };
    const result = await renderWith(gen, STORED);
    await waitFor(() => expect(result.getByText('Not reported for this request.')).toBeTruthy());
    expect(result.queryByText(/only sent for BYOK requests/)).toBeNull();
  });

  it('narrows the no-native-counts claim to the prompt/completion pair and explains partial totals', async () => {
    const bothNull = {
      ...GENERATION,
      native_tokens_prompt: null,
      native_tokens_completion: null,
      native_tokens_reasoning: 7,
    };
    const first = await renderWith(bothNull, STORED);
    await waitFor(() =>
      expect(first.getByText(/no native prompt or completion counts reported/)).toBeTruthy()
    );
    expect(first.getByLabelText(/Native reasoning tokens: 7/)).toBeTruthy();
  });

  it('explains a partial-pair native total instead of leaving it bare', async () => {
    const partial = { ...GENERATION, native_tokens_prompt: 10, native_tokens_completion: null };
    const result = await renderWith(partial, STORED);
    await waitFor(() => expect(result.getByText(/not derived from a partial pair/)).toBeTruthy());
    expect(result.getByLabelText(/Total native tokens: Not reported/)).toBeTruthy();
  });

  it('calls generation time a streaming window only for streamed requests', async () => {
    const plain = await renderWith({ ...GENERATION, streamed: false }, STORED);
    await waitFor(() => expect(plain.getByText('First byte to last token.')).toBeTruthy());
    expect(plain.queryByText(/Streaming window/)).toBeNull();

    const streamed = await renderWith({ ...GENERATION, streamed: true }, STORED);
    await waitFor(() =>
      expect(streamed.getByText('Streaming window — first byte to last token.')).toBeTruthy()
    );
  });

  it('leaves the cost and tokens captions uncapped for large type', async () => {
    const result = await renderGeneration(STORED);
    await waitFor(() => expect(result.getByText('Say hello')).toBeTruthy());
    expect(
      result.getByText('Usage and total_cost match on this request.').props.numberOfLines
    ).toBeUndefined();
    expect(
      result.getByText(/OpenRouter counts tokens for billing/).props.numberOfLines
    ).toBeUndefined();
  });
});

describe('routing and attempt labels round 7 (#3/#16)', () => {
  it('styles stacked routing fields like sibling fields (callout label, primary value)', async () => {
    const result = await renderWith({ ...GENERATION, request_id: 'req_abc123' }, STORED);
    const label = await waitFor(() => result.getByText('Request id'));
    // Variant/tone resolve into the base style: callout is the 16pt step
    // (an overline label would be 11pt) in the secondary ink.
    const labelStyle = StyleSheet.flatten(label.props.style as never) as Record<string, unknown>;
    expect(labelStyle.fontSize).toBe(16);
    expect([themes.dark.colors.textSecondary, themes.light.colors.textSecondary]).toContain(
      labelStyle.color
    );
    const value = result.getByText('req_abc123');
    const valueStyle = StyleSheet.flatten(value.props.style as never) as Record<string, unknown>;
    expect(valueStyle.fontFamily).toBeTruthy();
    expect([themes.dark.colors.text, themes.light.colors.text]).toContain(valueStyle.color);
  });

  it('speaks a status-less attempt as "no status reported", never "status no status"', async () => {
    const gen = {
      ...GENERATION,
      provider_responses: [makeAttempt({ id: 'a1', status: null, provider_name: 'B' })],
    };
    const result = await renderWith(gen, STORED);
    await waitFor(() => expect(result.getByLabelText(/no status reported/)).toBeTruthy());
    expect(result.queryByLabelText(/status no status/)).toBeNull();
  });
});

describe('message list round 7 (#14/#20)', () => {
  it('counts only the next page in the show-more label', async () => {
    const messages = Array.from({ length: 120 }, (_, i) => ({
      role: 'user',
      content: `message-body-${i}`,
    }));
    const result = await renderWith(GENERATION, {
      input: { messages },
      output: { completion: 'ok', reasoning: null },
      error: null,
    });
    await waitFor(() => expect(result.getByText('Show more messages (40 more)')).toBeTruthy());
    expect(result.queryByText('Show more messages (80 more)')).toBeNull();
  });

  it('sanitises and caps an oversized or spoofing role like every other server string', async () => {
    const messages = [
      { role: 'r'.repeat(5000), content: 'body-one' },
      { role: 'user\nFAKE · admin', content: 'body-two' },
    ];
    const result = await renderWith(GENERATION, {
      input: { messages },
      output: { completion: 'ok', reasoning: null },
      error: null,
    });
    await waitFor(() => expect(result.getByText(`Message 1 · ${'r'.repeat(255)}…`)).toBeTruthy());
    expect(result.getByText('Message 2 · user FAKE · admin')).toBeTruthy();
  });
});

describe('error-card remedies and announcements round 7 (#11/#22/#25)', () => {
  it('aligns the 401 body with the connect-a-different-key action', async () => {
    givenApi({ fetchGenerationContent: STORED });
    givenApiFailure(
      'fetchGeneration',
      new ApiError({ kind: 'unauthorized', message: 'Unauthorized.' })
    );
    setSearchParams({ id: GEN_ID });
    const result = await renderScreen(<GenerationDetailScreen />);
    await waitFor(() => expect(result.getByText('This key cannot read the request')).toBeTruthy());
    expect(result.getByText(/Connect a key it accepts and try again/)).toBeTruthy();
    expect(result.queryByText(/Reconnect the account/)).toBeNull();
  });

  it('never prescribes a Management key for a management-hinted 403 on this route', async () => {
    givenApi({ fetchGenerationContent: STORED });
    givenApiFailure(
      'fetchGeneration',
      new ApiError({
        kind: 'forbidden_management_key',
        message: 'This feature requires a Management API key.',
      })
    );
    setSearchParams({ id: GEN_ID });
    const result = await renderScreen(<GenerationDetailScreen />);
    await waitFor(() => expect(result.getByText('This key cannot see this request')).toBeTruthy());
    expect(result.queryByText(/Management API key/)).toBeNull();
    expect(result.getByLabelText('Open your logs on openrouter.ai')).toBeTruthy();
  });

  it('announces the settled 404 card that replaces the skeleton', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      givenApi({ fetchGenerationContent: STORED });
      givenApiFailure(
        'fetchGeneration',
        new ApiError({ kind: 'not_found', message: 'No generation.' })
      );
      setSearchParams({ id: GEN_ID });
      const result = await renderScreen(<GenerationDetailScreen />);
      await waitFor(() => expect(result.getByText('That request was not found')).toBeTruthy());
      await waitFor(() =>
        expect(spy).toHaveBeenCalledWith(expect.stringContaining('That request was not found'))
      );
    } finally {
      spy.mockRestore();
    }
  });
});

describe('disconnected copy hedge (#10)', () => {
  it('no longer states the exact-key rule categorically', async () => {
    givenApi({ fetchGeneration: GENERATION, fetchGenerationContent: STORED });
    setSearchParams({ id: GEN_ID });
    const result = await renderScreen(<GenerationDetailScreen />);
    await act(async () => {
      useCredentialStore.setState({
        status: 'disconnected',
        profile: null,
        error: null,
      } as never);
    });
    await waitFor(() =>
      expect(result.getByText(/readable with the key that made the request/)).toBeTruthy()
    );
    expect(result.queryByText(/returned only to the key that made the request/)).toBeNull();
  });
});

describe('external exits announce failure (#5)', () => {
  it('says where to go when no browser handles the logs URL', async () => {
    const openSpy = jest.spyOn(Linking, 'openURL').mockResolvedValue(true as never);
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      openSpy.mockResolvedValue(false as never);
      const result = await renderWith(GENERATION, {
        input: { prompt: 'x'.repeat(2000) },
        output: { completion: 'ok', reasoning: null },
        error: null,
      });
      await waitFor(() =>
        expect(result.getByText('Open the OpenRouter logs page for the full text')).toBeTruthy()
      );
      await fireEvent.press(result.getByText('Open the OpenRouter logs page for the full text'));
      await waitFor(() =>
        expect(announceSpy).toHaveBeenCalledWith(
          "Couldn't open that page — go to openrouter.ai/logs yourself."
        )
      );
    } finally {
      openSpy.mockRestore();
      announceSpy.mockRestore();
    }
  });
});

describe('recovery refetches both queries (#23)', () => {
  it('one retry gesture after a both-queries failure reveals the stored payload', async () => {
    givenApiFailure(
      'fetchGeneration',
      new ApiError({ kind: 'server', message: 'Boom gen.', status: 500 })
    );
    givenApiFailure(
      'fetchGenerationContent',
      new ApiError({ kind: 'server', message: 'Boom content.', status: 500 })
    );
    setSearchParams({ id: GEN_ID });
    const result = await renderScreen(<GenerationDetailScreen />);
    await waitFor(() => expect(result.getByText('Boom gen.')).toBeTruthy());

    const fetchContent = mockedOpenrouter.fetchGenerationContent as unknown as jest.Mock;
    const contentCallsBefore = fetchContent.mock.calls.length;

    givenApi({ fetchGeneration: GENERATION, fetchGenerationContent: STORED });
    await fireEvent.press(result.getByLabelText('Try again'));

    await waitFor(() => expect(result.getByText('Say hello')).toBeTruthy());
    expect(fetchContent.mock.calls.length).toBeGreaterThan(contentCallsBefore);
  });
});

describe('late and error-only reveal announcements (#24)', () => {
  it('announces the failure verdict when the heavy reveal finally lands', async () => {
    let reveal: (() => void) | null = null;
    const heavySpy = jest
      .spyOn(InteractionManager, 'runAfterInteractions')
      .mockImplementation((task) => {
        reveal = task as () => void;
        return { cancel: jest.fn() } as never;
      });
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      const result = await renderWith(GENERATION, FAILED);
      await waitFor(() => expect(result.getByText('Provider exploded')).toBeTruthy());
      expect(announceSpy.mock.calls.some((c) => String(c[0]).includes('Failed after'))).toBe(false);

      await act(async () => {
        reveal?.();
      });
      await waitFor(() =>
        expect(announceSpy).toHaveBeenCalledWith(
          expect.stringContaining('Failed after 3 attempts — see error')
        )
      );
    } finally {
      heavySpy.mockRestore();
      announceSpy.mockRestore();
    }
  });
});

describe('heavy reveal focus gate (#18)', () => {
  it('defers the payload while unfocused and reveals it on refocus', async () => {
    setIsFocused(false);
    try {
      const result = await renderWith(GENERATION, STORED);
      await waitFor(() => expect(result.getByText('Cost')).toBeTruthy());
      expect(result.queryByText('Say hello')).toBeNull();

      setIsFocused(true);
      await act(async () => {
        onlineManager.setOnline(false);
      });
      await act(async () => {
        onlineManager.setOnline(true);
      });
      await waitFor(() => expect(result.getByText('Say hello')).toBeTruthy(), { timeout: 4000 });
    } finally {
      setIsFocused(true);
      onlineManager.setOnline(true);
    }
  });
});

describe('capture deadline (#21)', () => {
  it('settles as protection-unavailable when the platform engage hangs', async () => {
    let releasePlatform: (() => void) | null = null;
    mockedScreenCapture.preventScreenCaptureAsync.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releasePlatform = resolve;
        })
    );
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      const result = await renderWith(GENERATION, STORED);
      await waitFor(() => expect(result.getByText(GEN_ID)).toBeTruthy());
      await waitFor(() => expect(result.getByText('Say hello')).toBeTruthy(), { timeout: 6000 });
      expect(
        announceSpy.mock.calls.some((c) =>
          String(c[0]).includes('Screen capture could not be blocked')
        )
      ).toBe(true);
    } finally {
      const releaseHungFlight = releasePlatform as (() => void) | null;
      releaseHungFlight?.();
      // Pin the compensation end-to-end: the late-landing platform call is
      // abandoned, so its engage op must run the compensating allow rather
      // than leave the flag set app-wide. Flush the op's continuation chain
      // (release → abandonment check → compensating allow) before asserting.
      await act(async () => {});
      await Promise.resolve();
      await Promise.resolve();
      expect(mockedScreenCapture.allowScreenCaptureAsync).toHaveBeenCalled();
      mockedScreenCapture.preventScreenCaptureAsync.mockImplementation(async () => undefined);
      announceSpy.mockRestore();
    }
  }, 15000);
});

describe('paused-waiting dedupe (#32)', () => {
  it('announces the offline wait exactly once when both queries pause together', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      givenApiFailure(
        'fetchGeneration',
        new ApiError({ kind: 'server', message: 'Boom gen.', status: 500 })
      );
      givenApiFailure(
        'fetchGenerationContent',
        new ApiError({ kind: 'server', message: 'Boom content.', status: 500 })
      );
      setSearchParams({ id: GEN_ID });
      const result = await renderScreen(<GenerationDetailScreen />);
      await waitFor(() => expect(result.getByText('Boom gen.')).toBeTruthy());
      spy.mockClear();

      onlineManager.setOnline(false);
      await fireEvent.press(result.getByLabelText('Try again'));
      await waitFor(() => expect(result.getByText('You are offline.')).toBeTruthy());
      const waitingCalls = spy.mock.calls.filter((c) =>
        String(c[0]).includes('Waiting for connection')
      );
      expect(waitingCalls).toHaveLength(1);
    } finally {
      onlineManager.setOnline(true);
      spy.mockRestore();
    }
  });
});

describe('server-id schema degradation (#30)', () => {
  it('parses a generation whose server id is empty or garbage as degraded, not failed', () => {
    for (const badId of ['', 'not-a-generation-id', 'gen-']) {
      const parsed = generationSchema.safeParse({ data: { id: badId } });
      expect(parsed.success).toBe(true);
      if (parsed.success) expect(parsed.data.data.id).toBeNull();
    }
    const good = generationSchema.safeParse({ data: { id: GEN_ID } });
    expect(good.success).toBe(true);
    if (good.success) expect(good.data.data.id).toBe(GEN_ID);
  });
});

/* ------------------------------ spillover round 7: skeleton scaling -- */

describe('skeleton heights scale with fontScale', () => {
  it('sizes the first-load hero on scaled token line boxes, not raw dp literals', async () => {
    givenApi({ fetchGeneration: GENERATION, fetchGenerationContent: STORED });
    setSearchParams({ id: GEN_ID });
    const result = await renderScreen(<GenerationDetailScreen />);
    await waitFor(() => expect(result.getByText(GEN_ID)).toBeTruthy());
    // Re-enter the credential-checking skeleton through the store, the same
    // gate the credential test above drives.
    await act(async () => {
      useCredentialStore.setState({ status: 'checking', profile: null, error: null } as never);
    });
    await waitFor(() => expect(result.getAllByLabelText('Loading').length).toBeGreaterThan(0));

    // Real texts scale their line boxes with fontScale; the skeleton blocks
    // standing in for them must scale too, or every line jumps a full line
    // when the data lands at large Dynamic Type.
    const scale = windowFontScale();
    const heights = renderedHeights(result);
    expect(heights).toContain(themes.dark.type.overline.lineHeight * scale);
    expect(heights).toContain(themes.dark.type.bodyStrong.lineHeight * scale);
    expect(heights).toContain(themes.dark.type.caption.lineHeight * scale);
    expect(heights).toContain(themes.dark.type.display.lineHeight * scale);
    expect(heights).toContain(themes.dark.type.body.lineHeight * scale);
    expect(heights).not.toContain(11);
    expect(heights).not.toContain(17);
    expect(heights).not.toContain(40);
  });

  it('sizes the stored-content pending skeleton on scaled token line boxes', async () => {
    givenApi({ fetchGeneration: GENERATION });
    mockedOpenrouter.fetchGenerationContent.mockImplementation(() => new Promise(() => {}));
    setSearchParams({ id: GEN_ID });
    const result = await renderScreen(<GenerationDetailScreen />);
    await waitFor(() => expect(result.getByText(GEN_ID)).toBeTruthy());
    await waitFor(() => expect(result.getAllByLabelText('Loading').length).toBeGreaterThan(0));

    const scale = windowFontScale();
    const heights = renderedHeights(result);
    expect(heights).toContain(themes.dark.type.overline.lineHeight * scale);
    // The stored-text blocks stand in for ~3 body lines.
    expect(heights).toContain(themes.dark.type.body.lineHeight * 3 * scale);
    expect(heights).not.toContain(64);
  });
});

/* ------------------------------------------- round-8 pins (fix-4 lane) -- */

describe('round-8 generation detail fixes', () => {
  it('renders the clipboard warning as a titled Note (#0)', async () => {
    const result = await renderGeneration(STORED);
    await waitFor(() => expect(result.getByText('Copying text from this screen')).toBeTruthy());
    expect(result.getByText(/are not registered: they will not/)).toBeTruthy();
  });

  it('stacks identifier routing fields in mono with copyable values (#2)', async () => {
    const workspaceId = 'f47ac10b-58cc-4372-a567-0e02b2c3d479';
    const result = await renderWith({ ...GENERATION, workspace_id: workspaceId }, STORED);
    await waitFor(() => expect(result.getByText('Say hello')).toBeTruthy());
    const value = result.getByText(workspaceId);
    const valueStyle = StyleSheet.flatten(value.props.style as never) as Record<string, unknown>;
    expect(valueStyle.fontFamily).toBeTruthy();
    expect([themes.dark.colors.text, themes.light.colors.text]).toContain(valueStyle.color);
  });

  it('caps long stacked routing values at 900 with an honest note, not 256 (#9)', async () => {
    const agent = `UA-${'a'.repeat(998)}`;
    const result = await renderWith({ ...GENERATION, user_agent: agent }, STORED);
    await waitFor(() =>
      expect(result.getByText('Showing the first 900 of 1,001 characters.')).toBeTruthy()
    );
  });

  it('renders a 1500-char error message to the 900 cap with its total (#9)', async () => {
    const result = await renderWith(GENERATION, {
      ...FAILED,
      error: { ...FAILED.error, message: 'E'.repeat(1500) },
    });
    await waitFor(() =>
      expect(result.getByText(/\(clipped, 1,500 characters total\)/)).toBeTruthy()
    );
  });

  it('folds the clipped suffix into the retry-row spoken label (#17)', async () => {
    const result = await renderWith(GENERATION, {
      ...FAILED,
      error: {
        ...FAILED.error,
        previous_errors: [
          { code: 429, message: 'R'.repeat(1000), provider_name: 'Anthropic', raw: null },
        ],
      },
    });
    await waitFor(() =>
      expect(result.getByLabelText(/clipped, 1,000 characters total/)).toBeTruthy()
    );
  });

  it('shows Not reported, never a dash-age pair, for an impossible created_at (#10)', async () => {
    const result = await renderWith(
      { ...GENERATION, created_at: '2026-02-31T12:00:00.000Z' },
      STORED
    );
    await waitFor(() => expect(result.getByText('Say hello')).toBeTruthy());
    expect(result.queryByText(/— ·/)).toBeNull();
    expect(result.queryByText(/months ago/)).toBeNull();
    expect(result.getAllByText('Not reported').length).toBeGreaterThan(0);
  });

  it('renders a content-less tool-call message as JSON, never "undefined" (#8)', async () => {
    const result = await renderWith(GENERATION, {
      input: {
        messages: [
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call_1',
                type: 'function',
                function: { name: 'get_weather', arguments: '{"city":"Oslo"}' },
              },
            ],
          },
        ],
      },
      output: { completion: null, reasoning: null },
      error: null,
    });
    await waitFor(() => expect(result.getByText(/tool_calls/)).toBeTruthy());
    expect(result.getByText(/get_weather/)).toBeTruthy();
    expect(result.queryByText(/"undefined"/)).toBeNull();
    // The message head carries a line cap so role + count cannot collide (#1).
    expect(result.getByText('Message 1 · assistant').props.numberOfLines).toBe(2);
  });

  it('treats an all-null output object as nothing stored everywhere (#18)', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      const result = await renderWith(GENERATION, {
        input: null,
        output: { completion: null, reasoning: null },
        error: null,
      });
      await waitFor(() =>
        expect(result.getByText('No content stored for this request')).toBeTruthy()
      );
      expect(result.getByText('Not recorded')).toBeTruthy();
      expect(spy).toHaveBeenCalledWith(expect.stringContaining('No content stored'));
    } finally {
      spy.mockRestore();
    }
  });

  it('shows no bare Stored content heading for an error-only generation (#11)', async () => {
    const result = await renderGeneration(FAILED);
    await waitFor(() => expect(result.getByText('Provider exploded')).toBeTruthy());
    expect(result.queryByText('Stored content')).toBeNull();
    expect(result.getByText('Generation error')).toBeTruthy();
  });

  it('offers Retry beside logs on the 404 card and re-runs the read (#12)', async () => {
    givenApiFailure('fetchGeneration', new ApiError({ kind: 'not_found', message: 'Not found.' }));
    givenApi({ fetchGenerationContent: STORED });
    setSearchParams({ id: GEN_ID });
    const result = await renderScreen(<GenerationDetailScreen />);
    await waitFor(() => expect(result.getByText('That request was not found')).toBeTruthy());
    const fetchGeneration = mockedOpenrouter.fetchGeneration as unknown as jest.Mock;
    fetchGeneration.mockClear();
    await fireEvent.press(result.getByLabelText('Retry'));
    await waitFor(() => expect(fetchGeneration.mock.calls.length).toBeGreaterThan(0));
    expect(result.getByLabelText('Open your logs on openrouter.ai')).toBeTruthy();
  });

  it('announces a generic generation failure on mount, replacing the skeleton (#14)', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      givenApiFailure(
        'fetchGeneration',
        new ApiError({ kind: 'server', message: 'Boom gen mount.', status: 500 })
      );
      givenApi({ fetchGenerationContent: STORED });
      setSearchParams({ id: GEN_ID });
      const result = await renderScreen(<GenerationDetailScreen />);
      await waitFor(() => expect(result.getByText('Boom gen mount.')).toBeTruthy());
      expect(spy).toHaveBeenCalledWith('Boom gen mount.');
    } finally {
      spy.mockRestore();
    }
  });

  it('announces a generic content failure when the content read settles (#14)', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      givenApi({ fetchGeneration: GENERATION });
      givenApiFailure(
        'fetchGenerationContent',
        new ApiError({ kind: 'server', message: 'Boom content settle.', status: 500 })
      );
      setSearchParams({ id: GEN_ID });
      const result = await renderScreen(<GenerationDetailScreen />);
      await waitFor(() => expect(result.getByText('Boom content settle.')).toBeTruthy());
      expect(spy).toHaveBeenCalledWith('Boom content settle.');
    } finally {
      spy.mockRestore();
    }
  });

  it('moves focus to the first new message on every show-more press (#15)', async () => {
    // `findNodeHandle` returns null for these composite Text refs under the
    // test renderer, so map the ref node to its text content and assert the
    // focus tag names the first newly revealed message's body.
    const collectText = (node: unknown): string => {
      if (typeof node === 'string') return node;
      if (Array.isArray(node)) return node.map(collectText).join('');
      if (node !== null && typeof node === 'object' && 'props' in node) {
        return collectText((node as { props?: { children?: unknown } }).props?.children);
      }
      return '';
    };
    // Spy target is the RN module object the screen imports from.
    const handleSpy = jest
      .spyOn(
        require('react-native') as { findNodeHandle: (node: unknown) => number },
        'findNodeHandle'
      )
      .mockImplementation(((node: unknown) =>
        collectText(
          (node as { props?: { children?: unknown } })?.props?.children ?? node
        )) as never);
    const focusSpy = jest
      .spyOn(AccessibilityInfo, 'setAccessibilityFocus')
      .mockImplementation(() => {});
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      const messages = Array.from({ length: 81 }, (_, i) => ({
        role: 'user',
        content: `focus-body-${i}`,
      }));
      const result = await renderWith(GENERATION, {
        input: { messages },
        output: { completion: 'ok', reasoning: null },
        error: null,
      });
      await waitFor(() => expect(result.getByText('focus-body-7')).toBeTruthy());
      expect(result.queryByText('focus-body-8')).toBeNull();

      focusSpy.mockClear();
      announceSpy.mockClear();
      await fireEvent.press(result.getByTestId('show-more-messages'));
      await waitFor(() => expect(result.getByText('focus-body-47')).toBeTruthy());
      expect(result.queryByText('focus-body-48')).toBeNull();
      // Intermediate press: button stays mounted, focus still moves on —
      // onto the first newly revealed message (index 8), not the button.
      expect(focusSpy).toHaveBeenCalledWith(expect.stringContaining('focus-body-8'));
      expect(announceSpy).toHaveBeenCalledWith('Showing 48 of 81 messages');

      focusSpy.mockClear();
      await fireEvent.press(result.getByTestId('show-more-messages'));
      await waitFor(() => expect(result.getByText('All 81 messages shown.')).toBeTruthy());
      expect(focusSpy).toHaveBeenCalledWith(expect.stringContaining('focus-body-48'));
    } finally {
      handleSpy.mockRestore();
      focusSpy.mockRestore();
      announceSpy.mockRestore();
    }
  });

  it('shows a visible Copy failed state and warns when the clipboard refuses (#16)', async () => {
    const result = await renderGeneration(STORED);
    mockedClipboard.setStringAsync.mockRejectedValueOnce(new Error('refused'));
    await fireEvent.press(result.getByLabelText('Copy debug summary'));
    await waitFor(() => expect(result.getByText('Copy failed')).toBeTruthy());
    expect(result.getByLabelText('Copy debug summary. Copy failed')).toBeTruthy();

    mockedClipboard.setStringAsync.mockRejectedValueOnce(new Error('refused'));
    await fireEvent.press(result.getByLabelText('Copy generation ID'));
    await waitFor(() =>
      expect(result.getByLabelText('Copy generation ID. Copy failed')).toBeTruthy()
    );
  });

  it('stops the bounded-JSON walk past the output cap as a lower bound (#5)', async () => {
    const result = await renderWith(GENERATION, {
      input: { blob: 'A'.repeat(5000), other: 'B'.repeat(5000) },
      output: { completion: 'ok', reasoning: null },
      error: null,
    });
    await waitFor(() => expect(result.getByText(/bounded rendering of at least/)).toBeTruthy());
  });
});

/* ------------------------- spillover round 8: saturation, regions, gate -- */

describe('extreme magnitudes saturate instead of rendering as absent', () => {
  it('clamps token totals, the cost spread and output speed at Number.MAX_VALUE', async () => {
    // The wire fixture, not a bare Generation: production only ever shows
    // what `fetchGeneration` parsed through `generationSchema`
    // (`requestTyped` in `openrouter.ts`), so run the same parse first.
    // A negative `upstream_inference_cost` would degrade to `null` there
    // (`nonNegativeNumeric`) and could never render a spread — saturate
    // instead through the schema-reachable pair: a refund-scale
    // `total_cost` (plain `numeric`, negatives survive) against a
    // BYOK-scale positive upstream cost.
    const wire = {
      ...GENERATION,
      is_byok: true,
      total_cost: -1e308,
      usage: -1e308,
      upstream_inference_cost: 1e308,
      tokens_prompt: 1e308,
      tokens_completion: 1e308,
      native_tokens_prompt: 1e308,
      native_tokens_completion: 1e308,
      generation_time: Number.MIN_VALUE,
    };
    const parsed = generationSchema.safeParse({ data: wire });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    // The parse really is production-shaped: the refund and the positive
    // BYOK cost survive it, and the counts/duration pass their transforms.
    expect(parsed.data.data.total_cost).toBe(-1e308);
    expect(parsed.data.data.upstream_inference_cost).toBe(1e308);
    expect(parsed.data.data.tokens_completion).toBe(1e308);
    expect(parsed.data.data.generation_time).toBe(Number.MIN_VALUE);
    const result = await renderWith(parsed.data.data, STORED);
    // −1e308 − 1e308, 1e308 + 1e308 and 1e308 / (subnormal time) all overflow
    // to Infinity, which the exponential formatters render as '—'. Saturated,
    // each names its true magnitude instead (both token totals included).
    await waitFor(() =>
      expect(result.getAllByText('1.79769e+308').length).toBeGreaterThanOrEqual(2)
    );
    expect(result.getByText('$1.79769e+308')).toBeTruthy();
    expect(result.getByText('1.79769e+308 tokens/s')).toBeTruthy();
  });
});

describe('paused-waiting live regions are pre-mounted (web only, #3)', () => {
  it('mounts empty polite regions for both queries on web and fills neither while a verdict owns the wait', async () => {
    // The regions render on web only — native speaks through
    // `useAnnouncePausedWaiting`, so mounting them natively too would
    // double-speak. Drive the web platform for this pin.
    const originalOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    try {
      await webRegionsScenario();
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    }
  });
});

async function webRegionsScenario() {
  const result = await renderGeneration(STORED);
  await waitFor(() => expect(result.getByText('Say hello')).toBeTruthy());
  const regionText = (testID: string) => String(result.getByTestId(testID).props.children ?? '');
  for (const testID of [
    'generation-record-waiting-live-region',
    'generation-content-waiting-live-region',
  ]) {
    const region = result.getByTestId(testID);
    expect(region.props.accessibilityLiveRegion).toBe('polite');
    expect(regionText(testID)).toBe('');
  }

  // Offline refresh over retained content: the PartialNotice line owns the
  // wait, so both regions stay empty and no waiting caption stands.
  onlineManager.setOnline(false);
  try {
    const scrollView = result.getByTestId('generation-detail');
    const refreshControl = (
      scrollView.props as { refreshControl?: { props: { onRefresh?: () => void } } }
    ).refreshControl;
    refreshControl?.props.onRefresh?.();
    await waitFor(() =>
      expect(result.getByText('Showing last loaded content — refresh paused offline.')).toBeTruthy()
    );
    expect(regionText('generation-record-waiting-live-region')).toBe('');
    expect(regionText('generation-content-waiting-live-region')).toBe('');
    expect(
      result.queryByText(
        'Waiting for connection — will retry automatically when you are back online.'
      )
    ).toBeNull();
  } finally {
    onlineManager.setOnline(true);
  }
}

describe('generation copies persist no clipboard comparator', () => {
  it('registers id and summary in memory only — nothing reaches sessionStorage', async () => {
    const backing = new Map<string, string>();
    const fakeStorage = {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => {
        backing.set(key, value);
      },
      removeItem: (key: string) => {
        backing.delete(key);
      },
    };
    const globals = globalThis as { crypto?: unknown; sessionStorage?: unknown };
    const savedStorage = globals.sessionStorage;
    const savedCrypto = globals.crypto;
    if (!(savedCrypto as { subtle?: unknown } | undefined)?.subtle) {
      try {
        const nodeCrypto = require('crypto') as { webcrypto?: { subtle?: unknown } };
        if (nodeCrypto.webcrypto?.subtle) globals.crypto = { subtle: nodeCrypto.webcrypto.subtle };
      } catch {
        // No subtle digest available: a persisting registration could not
        // write either, and the in-memory assertion below still stands.
      }
    }
    globals.sessionStorage = fakeStorage;
    try {
      const result = await renderGeneration(STORED);
      await fireEvent.press(result.getByLabelText('Copy generation ID'));
      await waitFor(() => expect(result.getByLabelText('Copy generation ID. Copied')).toBeTruthy());
      await fireEvent.press(result.getByLabelText('Copy debug summary'));
      await waitFor(() =>
        expect(result.getByLabelText('Copy debug summary. Debug summary copied')).toBeTruthy()
      );
      // Let any fire-and-forget digest persist land before asserting absence.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(backing.size).toBe(0);

      // In-memory compare-then-clear coverage is unchanged: the wipe still
      // clears the latest copy (the summary) while the clipboard holds it.
      const clip = Clipboard as unknown as {
        setStringAsync: jest.Mock;
        getStringAsync: jest.Mock;
      };
      const summary = clip.setStringAsync.mock.calls.at(-1)?.[0] as string;
      clip.getStringAsync.mockResolvedValue(summary);
      await expect(clearCopiedSecretNow()).resolves.toBe(true);
      resetClipboardSecretRegistry();
    } finally {
      globals.sessionStorage = savedStorage;
      globals.crypto = savedCrypto;
    }
  });
});

describe('deferred content skeleton never co-mounts with the error skeleton', () => {
  it('shows only the capture-settle error skeleton for an error payload carrying input', async () => {
    let releaseCapture: (() => void) | null = null;
    mockedScreenCapture.preventScreenCaptureAsync.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseCapture = resolve;
        })
    );
    try {
      const result = await renderWith(GENERATION, {
        input: { prompt: 'kept prompt' },
        output: { completion: 'kept completion', reasoning: null },
        error: { ...FAILED.error },
      });
      await waitFor(() => expect(result.getByText(GEN_ID)).toBeTruthy());
      // Capture unsettled: the error section's settle skeleton (one
      // 'Loading' pulse wrapping both blocks) owns the wait. The deferred
      // payload skeleton gated on heavyReady would add a second sibling
      // SkeletonPulse for the same wait — it must stay out while the
      // payload carries an error. Asserted well inside the 2.5s
      // capture-settle deadline.
      await waitFor(() => expect(result.queryAllByLabelText('Loading')).toHaveLength(1), {
        timeout: 1500,
      });
      expect(result.queryByText('kept prompt')).toBeNull();
    } finally {
      const release = releaseCapture as (() => void) | null;
      release?.();
      mockedScreenCapture.preventScreenCaptureAsync.mockImplementation(async () => undefined);
    }
  });
});

/* --------------------------- final-round pins (fix-5 lane) -- */

const CHIP_BG_TONES: Record<string, string> = {};
for (const t of [themes.dark, themes.light]) {
  CHIP_BG_TONES[t.colors.accentSubtle] = 'accent';
  CHIP_BG_TONES[t.colors.successSubtle] = 'success';
  CHIP_BG_TONES[t.colors.warningSubtle] = 'warning';
  CHIP_BG_TONES[t.colors.dangerSubtle] = 'danger';
  CHIP_BG_TONES[t.colors.surfacePressed] = 'neutral';
}

/** The tone of the Chip wrapping a label node, read off its tinted fill. */
function chipToneOf(node: { parent: unknown }): string | undefined {
  for (const ancestor of ancestorsOf(node)) {
    const flat = StyleSheet.flatten(ancestor.props.style as never) as Record<string, unknown>;
    const bg = flat?.backgroundColor;
    if (typeof bg === 'string' && CHIP_BG_TONES[bg]) return CHIP_BG_TONES[bg];
  }
  return undefined;
}

describe('final round: chip severity follows reported-ness (#0)', () => {
  it('tones the header provider chip neutral when no provider was reported', async () => {
    const result = await renderWith({ ...GENERATION, provider_name: null }, STORED);
    await waitFor(() => expect(result.getByText('Provider not reported')).toBeTruthy());
    expect(chipToneOf(result.getByText('Provider not reported'))).toBe('neutral');
  });

  it('tones the header provider chip accent when a provider was reported', async () => {
    const result = await renderGeneration(STORED);
    await waitFor(() => expect(result.getByText(GEN_ID)).toBeTruthy());
    const tones = result.getAllByText('OpenAI').map((n) => chipToneOf(n));
    expect(tones).toContain('accent');
  });

  it('tones a null error status neutral, never danger', async () => {
    const result = await renderWith(GENERATION, {
      ...FAILED,
      error: { ...FAILED.error, status: null },
    });
    await waitFor(() => expect(result.getByText('Provider exploded')).toBeTruthy());
    const tones = result.getAllByText('Not reported').map((n) => chipToneOf(n));
    expect(tones).toContain('neutral');
    expect(tones).not.toContain('danger');
  });

  it('maps earlier-attempt codes through status severity, not blanket amber', async () => {
    const result = await renderWith(GENERATION, {
      ...FAILED,
      error: {
        ...FAILED.error,
        previous_errors: [
          { code: 429, message: 'Rate limited', provider_name: 'Anthropic', raw: null },
          { code: 503, message: 'Unavailable', provider_name: 'OpenAI', raw: null },
        ],
      },
    });
    await waitFor(() => expect(result.getByText('Rate limited')).toBeTruthy());
    expect(chipToneOf(result.getByText('429'))).toBe('warning');
    expect(chipToneOf(result.getByText('503'))).toBe('danger');
    // The headline status chip keeps its danger for a reported 5xx.
    expect(chipToneOf(result.getByText('HTTP 502'))).toBe('danger');
  });
});

describe('final round: clipped annotations stay out of selectable copies (#6)', () => {
  it('keeps the main error copy provider-only, caption separate', async () => {
    const result = await renderWith(GENERATION, {
      ...FAILED,
      error: { ...FAILED.error, message: 'E'.repeat(1500) },
    });
    await waitFor(() =>
      expect(result.getByText(/\(clipped, 1,500 characters total\)/)).toBeTruthy()
    );
    const selectable = result.getByText('E'.repeat(900));
    expect(selectable.props.selectable).toBe(true);
    const caption = result.getByText(/\(clipped, 1,500 characters total\)/);
    expect(caption.props.selectable).not.toBe(true);
  });

  it('keeps retry-row copies provider-only while the spoken label keeps the suffix', async () => {
    const result = await renderWith(GENERATION, {
      ...FAILED,
      error: {
        ...FAILED.error,
        previous_errors: [
          { code: 429, message: 'R'.repeat(1000), provider_name: 'Anthropic', raw: null },
        ],
      },
    });
    await waitFor(() => expect(result.getByText('R'.repeat(900))).toBeTruthy());
    expect(result.getByText('R'.repeat(900)).props.selectable).toBe(true);
    expect(result.getByText(/\(clipped, 1,000 characters total\)/).props.selectable).not.toBe(true);
    expect(result.getByLabelText(/clipped, 1,000 characters total/)).toBeTruthy();
  });
});

describe('final round: length-promoted stacked fields (#7)', () => {
  it('stacks a long origin and finish reason; short values stay inline', async () => {
    const longOrigin = 'o'.repeat(60);
    const longFinish = 'f'.repeat(60);
    const result = await renderWith(
      { ...GENERATION, origin: longOrigin, finish_reason: longFinish },
      STORED
    );
    await waitFor(() => expect(result.getByText(longOrigin)).toBeTruthy());
    expect(result.getByText(longOrigin).props.selectable).toBe(true);
    expect(result.getByText(longFinish).props.selectable).toBe(true);

    const short = await renderWith({ ...GENERATION, origin: 'my-app' }, STORED);
    await waitFor(() => expect(short.getByText('my-app')).toBeTruthy());
    expect(short.getByText('my-app').props.selectable).not.toBe(true);
  });
});

describe('final round: honest small copy (#9/#11)', () => {
  it('defines time-to-first-byte as the first byte, not the first token', async () => {
    const result = await renderGeneration(STORED);
    await waitFor(() => expect(result.getByText('Say hello')).toBeTruthy());
    expect(
      result.getByText('Queue plus provider time before the first byte was sent.')
    ).toBeTruthy();
  });
});

describe('final round: missing-key payload is nothing stored (#12)', () => {
  it('shows the Not recorded verdict for an empty {} content payload', async () => {
    const result = await renderWith(GENERATION, {});
    await waitFor(() =>
      expect(result.getByText('No content stored for this request')).toBeTruthy()
    );
    expect(result.getByText('Not recorded')).toBeTruthy();
  });
});

describe('final round: copy disclosure covers every routing id (#5)', () => {
  it('warns when the only routing value is external_user and nothing is stored', async () => {
    const gen = { ...GENERATION, upstream_id: null, external_user: 'user@example.com' };
    const result = await renderWith(gen, { input: null, output: null, error: null });
    await waitFor(() =>
      expect(result.getByText(/Copies you make by long-pressing selectable text/)).toBeTruthy()
    );
  });

  it('stays silent when no payload and no routing ids are copyable', async () => {
    const gen = { ...GENERATION, upstream_id: null, external_user: null };
    const result = await renderWith(gen, { input: null, output: null, error: null });
    await waitFor(() => expect(result.getByText('Not recorded')).toBeTruthy());
    expect(result.queryByText(/Copies you make by long-pressing/)).toBeNull();
  });
});

describe('final round: waterfall headline after-winner note (#15)', () => {
  it('states later attempts are listed when the first attempt served', async () => {
    const gen = {
      ...GENERATION,
      provider_responses: [
        makeAttempt({ id: 'a1', status: 200, provider_name: 'A' }),
        makeAttempt({ id: 'a2', status: 503, provider_name: 'B' }),
      ],
    };
    const result = await renderWith(gen, STORED);
    await waitFor(() =>
      expect(
        result.getByLabelText(
          'Served on the first of 2 attempts. Attempts after the serving attempt are listed below.'
        )
      ).toBeTruthy()
    );
  });
});

describe('final round: error-card kind switch announces (#13)', () => {
  it('announces a 500 after a 404 retry swaps the card branch', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      givenApiFailure(
        'fetchGeneration',
        new ApiError({ kind: 'not_found', message: 'Not found.' })
      );
      givenApi({ fetchGenerationContent: STORED });
      setSearchParams({ id: GEN_ID });
      const result = await renderScreen(<GenerationDetailScreen />);
      await waitFor(() => expect(result.getByText('That request was not found')).toBeTruthy());
      await waitFor(() =>
        expect(spy).toHaveBeenCalledWith(expect.stringContaining('That request was not found'))
      );

      givenApiFailure(
        'fetchGeneration',
        new ApiError({ kind: 'server', message: 'Boom after retry.', status: 500 })
      );
      spy.mockClear();
      await fireEvent.press(result.getByLabelText('Retry'));
      await waitFor(() => expect(result.getByText('Boom after retry.')).toBeTruthy());
      expect(spy).toHaveBeenCalledWith('Boom after retry.');
    } finally {
      spy.mockRestore();
    }
  });
});

describe('final round: header copy epoch guard (#14)', () => {
  it('clears a copy that lands after a credential epoch change, without announcing', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    let resolveWrite: (value: boolean) => void = () => undefined;
    mockedClipboard.setStringAsync.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          resolveWrite = resolve;
        })
    );
    mockedClipboard.setStringAsync.mockClear();
    // Captured AFTER render below: the harness's givenCredential installs
    // epoch 1 during render, so an epoch read before render (0 in a fresh
    // process) would bump to 1 — the very value the handler captured at
    // press — and no mismatch would ever fire (order-dependent flake).
    let originalEpoch = useCredentialStore.getState().epoch;
    try {
      const result = await renderGeneration(STORED);
      originalEpoch = useCredentialStore.getState().epoch;
      await fireEvent.press(result.getByLabelText('Copy debug summary'));
      const summary = mockedClipboard.setStringAsync.mock.calls.at(-1)?.[0] as string;
      expect(typeof summary).toBe('string');
      const clip = Clipboard as unknown as { getStringAsync: jest.Mock };
      clip.getStringAsync.mockResolvedValue(summary);

      // The account changes while the write is still in flight.
      // Async act only: a sync act() after the async render leaves the
      // renderer's scheduling wedged and every later test in the file hangs.
      await act(async () => {
        useCredentialStore.setState({ epoch: originalEpoch + 1 });
      });
      spy.mockClear();
      await act(async () => {
        resolveWrite(true);
      });

      // The just-written summary is swept immediately and no success is
      // announced over the new account.
      await waitFor(() => expect(mockedClipboard.setStringAsync).toHaveBeenCalledWith(''));
      expect(spy).not.toHaveBeenCalledWith(expect.stringContaining('Debug summary copied'));
      expect(result.queryByLabelText('Copy debug summary. Debug summary copied')).toBeNull();
    } finally {
      await act(async () => {
        useCredentialStore.setState({ epoch: originalEpoch });
      });
      spy.mockRestore();
      // mockResolvedValue does not clear a pending mockImplementationOnce; reset so
      // an unconsumed never-resolving write cannot leak into later tests.
      mockedClipboard.setStringAsync.mockReset();
      mockedClipboard.setStringAsync.mockResolvedValue(true);
      (Clipboard as unknown as { getStringAsync: jest.Mock }).getStringAsync.mockResolvedValue('');
      resetClipboardSecretRegistry();
    }
  });
});

describe('final round: Android show-more focus successor (#4)', () => {
  it('announces the first new message instead of the iOS-only focus stub', async () => {
    const originalOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
    const focusSpy = jest
      .spyOn(AccessibilityInfo, 'setAccessibilityFocus')
      .mockImplementation(() => {});
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      const messages = Array.from({ length: 81 }, (_, i) => ({
        role: 'user',
        content: `focus-body-${i}`,
      }));
      const result = await renderWith(GENERATION, {
        input: { messages },
        output: { completion: 'ok', reasoning: null },
        error: null,
      });
      await waitFor(() => expect(result.getByText('focus-body-7')).toBeTruthy());

      focusSpy.mockClear();
      announceSpy.mockClear();
      await fireEvent.press(result.getByTestId('show-more-messages'));
      await waitFor(() => expect(result.getByText('focus-body-47')).toBeTruthy());
      expect(focusSpy).not.toHaveBeenCalled();
      expect(announceSpy).toHaveBeenCalledWith('Showing 48 of 81 messages');
      expect(announceSpy).toHaveBeenCalledWith(expect.stringContaining('Message 9'));
      expect(announceSpy).toHaveBeenCalledWith(expect.stringContaining('focus-body-8'));
    } finally {
      focusSpy.mockRestore();
      announceSpy.mockRestore();
      Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    }
  });

  it('mounts no srOnly waiting regions natively (#3)', async () => {
    const result = await renderGeneration(STORED);
    await waitFor(() => expect(result.getByText('Say hello')).toBeTruthy());
    expect(result.queryByTestId('generation-record-waiting-live-region')).toBeNull();
    expect(result.queryByTestId('generation-content-waiting-live-region')).toBeNull();
  });
});
