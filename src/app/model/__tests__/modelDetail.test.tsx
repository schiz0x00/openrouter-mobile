/**
 * Model detail — the fixes that make the screen answer "should I route to
 * this, and through whom" without lying in the small print:
 *
 *   - uptime never renders `%%` (the formatter owns the `%` suffix);
 *   - every blended figure carries its unit, and every per-1M rate goes
 *     through the trimmed price formatter (`$0.06`, not `$0.0600`);
 *   - the parsed description renders under the header, and is omitted whole
 *     when the API sends none;
 *   - provider cards are capped at twelve expanded, with a disclosure row
 *     naming what is withheld, and a price tie renders `Joint cheapest`
 *     instead of crowning the alphabetically-first slug;
 *   - pull-to-refresh refetches BOTH queries the screen renders from;
 *   - benchmarks shed their repeated group prefix, carry `/100`, and sort
 *     strongest first.
 */

import * as Clipboard from 'expo-clipboard';
import { act, fireEvent } from '@testing-library/react-native';
import { onlineManager } from '@tanstack/react-query';
import { AccessibilityInfo, Dimensions, Linking, Platform, StyleSheet } from 'react-native';
import React from 'react';

import ModelDetailScreen from '../[id]';
import { themes } from '../../../theme/tokens';
import { ApiError } from '../../../lib/api/errors';
import {
  givenApi,
  givenApiFailure,
  mockedOpenrouter,
  renderScreen,
  setIsFocused,
  setSearchParams,
  waitFor,
} from '../../../testing/screen';

jest.mock('expo-clipboard', () => ({
  setStringAsync: jest.fn(async () => true),
}));

const mockedClipboard = Clipboard as unknown as {
  setStringAsync: jest.Mock<Promise<boolean>, [string]>;
};

const MODEL = {
  id: 'amazon/nova-lite-1.0',
  canonical_slug: 'amazon/nova-lite-1.0',
  name: 'Nova Lite 1.0',
  created: 1_700_000_000,
  description: 'A fast small model for everyday generation.',
  context_length: 128_000,
  architecture: {
    modality: 'text->text',
    input_modalities: ['text'],
    output_modalities: ['text'],
    tokenizer: null,
    instruct_type: null,
  },
  // Per-token decimals: $0.06 / $0.24 per 1M, $0.3 blended.
  pricing: { prompt: 0.00000006, completion: 0.00000024 },
  top_provider: { context_length: 128_000, max_completion_tokens: 4096, is_moderated: false },
  supported_parameters: ['temperature'],
  knowledge_cutoff: null,
  expiration_date: null,
  benchmarks: {
    artificial_analysis: { intelligence_index: 38, coding_index: 52, math_index: 44 },
  },
  reasoning: null,
};

/** One endpoint row; prices are per-token decimals like the wire sends. */
function endpoint(
  name: string,
  tag: string,
  promptPerToken: number,
  completionPerToken: number,
  extra: Record<string, unknown> = {}
) {
  return {
    name,
    provider_name: name,
    tag,
    model_id: MODEL.id,
    context_length: 128_000,
    max_completion_tokens: 4096,
    pricing: { prompt: promptPerToken, completion: completionPerToken },
    quantization: null,
    supports_tool_choice: true,
    supports_implicit_caching: false,
    status: 'live',
    uptime_last_30m: 91.7,
    uptime_last_1d: null,
    latency_last_30m: null,
    throughput_last_30m: null,
    ...extra,
  };
}

/** The standard one-cheap-provider cast. */
const ENDPOINTS = [endpoint('Amazon Bedrock', 'amazon-bedrock', 0.00000006, 0.00000024)];

/**
 * Provider-card chips and the In/Out footnote are visual-only now: their
 * facts live in the card's spoken head summary, and the chip row is hidden
 * from assistive tech so a card stays two stops. RNTL's default queries
 * skip AT-hidden elements, so assertions about the *visible* chip text
 * opt back in explicitly.
 */
const VIS = { includeHiddenElements: true } as const;

/**
 * Pin the window font scale the shared `useDisplayFontScale` store seeds
 * from on first subscribe (#1) — a PixelRatio spy no longer
 * reaches this screen, which deleted both of its one-shot reads. Restore
 * with `spy.mockRestore()` in the test's `finally`, like the Controls
 * suite's Segmented tests.
 */
function givenFontScale(fontScale: number) {
  return jest
    .spyOn(Dimensions, 'get')
    .mockImplementation(() => ({ width: 360, height: 800, scale: 2, fontScale }) as never);
}

async function renderModel(model: object = MODEL, endpoints: object[] = ENDPOINTS) {
  givenApi({
    fetchModel: model,
    fetchModelEndpoints: endpoints,
    fetchProviderIcons: [],
  });
  setSearchParams({ id: MODEL.id });
  const result = await renderScreen(<ModelDetailScreen />);
  await waitFor(() => expect(result.getByText('Providers')).toBeTruthy());
  return result;
}

describe('the model detail header', () => {
  it('shows the routing id once and not the duplicated hero name', async () => {
    const result = await renderModel();

    await waitFor(() => expect(result.getByText(MODEL.id)).toBeTruthy());
    // The stack stub renders no title text, so a name on screen could only
    // be the old duplicated 30pt hero — which is gone.
    expect(result.queryByText('Nova Lite 1.0')).toBeNull();
  });

  it('copies the model id on press without clearing the clipboard', async () => {
    mockedClipboard.setStringAsync.mockClear();
    const result = await renderModel();

    await fireEvent.press(result.getByLabelText(`Copy model ID ${MODEL.id}`));

    expect(mockedClipboard.setStringAsync).toHaveBeenCalledWith(MODEL.id);
    await waitFor(() => expect(result.getByText('Copied')).toBeTruthy());
    // Public identifiers are never auto-cleared (unlike a secret key).
    expect(mockedClipboard.setStringAsync).toHaveBeenCalledTimes(1);
  });

  it('renders the description under the header', async () => {
    const result = await renderModel();
    await waitFor(() =>
      expect(result.getByText('A fast small model for everyday generation.')).toBeTruthy()
    );
  });

  it('omits the description entirely when the API sends none', async () => {
    const result = await renderModel({ ...MODEL, description: null });
    await waitFor(() => expect(result.getByText(MODEL.id)).toBeTruthy());
    expect(result.queryByText('A fast small model for everyday generation.')).toBeNull();
  });
});

describe('model detail pricing and uptime', () => {
  it('renders per-1M rates trimmed, with the blended unit spelled out', async () => {
    const result = await renderModel();

    await waitFor(() => expect(result.getByText('$0.06')).toBeTruthy());
    expect(result.getAllByText('$0.24').length).toBeGreaterThan(0);
    expect(result.getAllByText('$0.3').length).toBeGreaterThan(0);
    expect(result.queryByText('$0.0600')).toBeNull();
    expect(result.queryByText('$0.2400')).toBeNull();
    // The provider headline names the unit in a short caption, and the
    // In/Out figures it sums sit directly under it in the same column.
    expect(result.getAllByText('/ 1M blended').length).toBeGreaterThan(0);
    expect(result.queryByText('/ 1M blended (1M in + 1M out)')).toBeNull();
    expect(result.getByText('In $0.06')).toBeTruthy();
    expect(result.getByText('Out $0.24')).toBeTruthy();
    expect(result.getByText('1M in + 1M out')).toBeTruthy();
  });

  it('reads a sub-1 percent-scale uptime as that percent, not a fraction', async () => {
    const result = await renderModel(MODEL, [
      endpoint('Down', 'down', 0.00000006, 0.00000024, {
        uptime_last_30m: 0.99,
        uptime_last_1d: 87,
      }),
    ]);
    await waitFor(() => expect(result.getByText(/1.0% up · last 30 min/)).toBeTruthy());
    expect(result.queryByText('99% up · 30m')).toBeNull();
  });

  it('never renders a double percent, and states uptime with its window', async () => {
    const result = await renderModel();

    await waitFor(() => expect(result.getByText('91.7% up · last 30 min')).toBeTruthy());
    expect(result.queryByText(/%%/)).toBeNull();
  });

  it('only mentions the web-search flat fee when a web_search price exists', async () => {
    const without = await renderModel();
    await waitFor(() => expect(without.getByText('$0.06')).toBeTruthy());
    expect(without.queryByText(/Web search is a flat fee per call\./)).toBeNull();

    const withWebSearch = await renderModel({
      ...MODEL,
      pricing: { prompt: 0.00000006, completion: 0.00000024, web_search: 0.01 },
    });
    await waitFor(() =>
      expect(withWebSearch.getByText(/Web search is a flat fee per call\./)).toBeTruthy()
    );
    expect(withWebSearch.getByText('Web search, per call')).toBeTruthy();
    expect(withWebSearch.getByText('$0.01')).toBeTruthy();
  });

  it('omits Not stated rows and names the gaps once in a caption', async () => {
    const sparse = {
      ...MODEL,
      context_length: null,
      top_provider: null,
      architecture: {
        modality: 'text->text',
        input_modalities: [],
        output_modalities: [],
        tokenizer: null,
        instruct_type: null,
      },
    };
    const result = await renderModel(sparse);

    await waitFor(() => expect(result.getByText(/Not stated —/)).toBeTruthy());
    expect(result.queryByText('Not stated')).toBeNull();
    expect(result.getByText(/context window, max output tokens, input, output/)).toBeTruthy();
  });
});

describe('model detail providers', () => {
  it('awards Cheapest to a sole lowest price, with tags in one neutral voice', async () => {
    const result = await renderModel();

    await waitFor(() => expect(result.getByText('Cheapest', VIS)).toBeTruthy());
    expect(result.queryByText('Joint cheapest', VIS)).toBeNull();
    // Consistent casing: the wire's lowercase `live` renders sentence case,
    // and stays green only because it is the live state.
    expect(result.getByText('Live', VIS)).toBeTruthy();
    expect(result.queryByText('live', VIS)).toBeNull();
  });

  it('renders Joint cheapest on every tied card and never a sole winner', async () => {
    const tied = [
      endpoint('Provider A', 'provider-a', 0.000001, 0.000002),
      endpoint('Provider B', 'provider-b', 0.000001, 0.000002),
      endpoint('Provider C', 'provider-c', 0.000002, 0.000004),
    ];
    const result = await renderModel(MODEL, tied);

    await waitFor(() => expect(result.getAllByText('Joint cheapest', VIS)).toHaveLength(2));
    expect(result.queryByText('Cheapest', VIS)).toBeNull();
  });

  it('caps expanded provider cards at twelve behind a disclosure row', async () => {
    const many = Array.from({ length: 14 }, (_, i) =>
      endpoint(`Provider ${i + 1}`, `provider-${i + 1}`, 0.000001 * (i + 1), 0.000002 * (i + 1))
    );
    const result = await renderModel(MODEL, many);

    await waitFor(() => expect(result.getByText('Provider 1')).toBeTruthy());
    expect(result.getByText('Provider 12')).toBeTruthy();
    expect(result.queryByText('Provider 13')).toBeNull();
    expect(result.queryByText('Provider 14')).toBeNull();

    await fireEvent.press(result.getByText('Show 2 more providers'));

    await waitFor(() => expect(result.getByText('Provider 13')).toBeTruthy());
    expect(result.getByText('Provider 14')).toBeTruthy();
  });

  it('refetches both the model and its endpoints on pull-to-refresh', async () => {
    const result = await renderModel();
    await waitFor(() => expect(result.getByText('Amazon Bedrock')).toBeTruthy());

    const fetchModel = mockedOpenrouter.fetchModel as unknown as jest.Mock;
    const fetchEndpoints = mockedOpenrouter.fetchModelEndpoints as unknown as jest.Mock;
    const modelCalls = fetchModel.mock.calls.length;
    const endpointCalls = fetchEndpoints.mock.calls.length;
    expect(modelCalls).toBeGreaterThan(0);
    expect(endpointCalls).toBeGreaterThan(0);

    // The pull gesture's whole effect is the RefreshControl handler Screen
    // mounts on its ScrollView (`refreshControl` prop): invoking it is the
    // gesture, without simulating touch physics RNTL cannot express.
    const scrollView = result.getByTestId('model-detail-screen');
    const refreshControl = (
      scrollView.props as {
        refreshControl?: { props: { onRefresh?: () => void } };
      }
    ).refreshControl;
    expect(typeof refreshControl?.props.onRefresh).toBe('function');
    refreshControl?.props.onRefresh?.();

    await waitFor(() => {
      expect(fetchModel.mock.calls.length).toBe(modelCalls + 1);
      expect(fetchEndpoints.mock.calls.length).toBe(endpointCalls + 1);
    });
  });
});

describe('model detail benchmarks', () => {
  it('strips the repeated prefix, suffixes /100, and sorts strongest first', async () => {
    const result = await renderModel();

    await waitFor(() => expect(result.getByText('Artificial Analysis benchmarks')).toBeTruthy());
    expect(result.queryByText(/Artificial Analysis ·/)).toBeNull();

    const values = result
      .getAllByText(/\/100$/)
      .map((node) => String((node.props as { children?: unknown }).children));
    expect(values).toEqual(['52/100', '44/100', '38/100']);
    expect(result.getByText('Coding index')).toBeTruthy();
    expect(result.getByText('Intelligence index')).toBeTruthy();
  });

  it('renders a Design Arena ELO on its own scale — no /100, no full bar, no cross-scale sort', async () => {
    // Design Arena deliberately FIRST in the payload and its ELO (1150) far
    // above every AA value: a raw cross-scale sort would promote it to the
    // top with a clamped-full `/100` bar, which is exactly the false claim
    // this pins against.
    const mixed = {
      ...MODEL,
      benchmarks: {
        design_arena: { elo: 1150 },
        artificial_analysis: { intelligence_index: 38, coding_index: 52 },
      },
    };
    const result = await renderModel(mixed);

    await waitFor(() => expect(result.getByText('Design Arena · ELO')).toBeTruthy());

    // Plain value on its own scale: grouped integer, never compact, no suffix.
    expect(result.getByText('1,150')).toBeTruthy();
    expect(result.queryByText('1.15K/100')).toBeNull();
    expect(result.queryByText(/1\.15K/)).toBeNull();
    const eloRow = result.getByLabelText('Design Arena · ELO: 1,150');
    expect(eloRow.props.accessibilityLabel).not.toContain('out of 100');

    // No benchmark bar anywhere on the ELO row: walk its subtree and check
    // no fill claims a 0..100 width (`100%` would be the clamped-full bar).
    const widths: string[] = [];
    const collect = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      const record = node as { props?: { style?: unknown }; children?: unknown };
      const style = record.props?.style;
      const flat = Array.isArray(style)
        ? Object.assign({}, ...style.map((s) => (typeof s === 'object' ? s : {})))
        : style;
      const width = (flat as { width?: unknown } | undefined)?.width;
      if (typeof width === 'string') widths.push(width);
      if (Array.isArray(record.children)) record.children.forEach(collect);
      else if (record.children && typeof record.children === 'object') collect(record.children);
    };
    collect(eloRow);
    expect(widths).not.toContain('100%');
    expect(widths).toEqual([]);

    // AA indices still sort strongest-first among themselves, and the ELO
    // is not promoted above them by its raw magnitude: the /100 values
    // render (in order) before the ELO value in the tree.
    const texts: string[] = [];
    const collectText = (node: unknown): void => {
      if (typeof node === 'string') texts.push(node);
      else if (Array.isArray(node)) node.forEach(collectText);
      else if (node && typeof node === 'object')
        collectText((node as { children?: unknown }).children);
    };
    collectText(result.toJSON());
    expect(texts.indexOf('52/100')).toBeLessThan(texts.indexOf('1,150'));
    expect(texts.indexOf('38/100')).toBeLessThan(texts.indexOf('1,150'));
    const percentValues = texts.filter((t) => /\/100$/.test(t));
    expect(percentValues).toEqual(['52/100', '38/100']);
  });
});

describe('model detail provider copy accessibility', () => {
  it('keeps Copy provider tag outside the merged card summary as its own stop', async () => {
    const result = await renderModel();

    await waitFor(() => expect(result.getByText('Amazon Bedrock')).toBeTruthy());

    // The merged spoken summary still exists over the non-interactive head…
    const summary = result.getByLabelText(/Amazon Bedrock, route amazon-bedrock/);
    expect(summary.props.accessible).toBe(true);

    // …and the copy button is a separate, activatable stop that is NOT a
    // descendant of that accessible summary element.
    const copy = result.getByLabelText('Copy provider tag amazon-bedrock');
    expect(copy.props.accessibilityRole).toBe('button');
    let ancestor: typeof copy | null = copy.parent;
    while (ancestor) {
      const label = ancestor.props.accessibilityLabel;
      if (typeof label === 'string') expect(label).not.toMatch(/Amazon Bedrock, route/);
      ancestor = ancestor.parent;
    }

    mockedClipboard.setStringAsync.mockClear();
    await fireEvent.press(copy);
    expect(mockedClipboard.setStringAsync).toHaveBeenCalledWith('amazon-bedrock');
  });
});

describe('model detail description', () => {
  it('renders a long description in full with no line cap', async () => {
    const long =
      'Sentence one about routing. Sentence two about latency. Sentence three about cost. ' +
      'Sentence four about coverage. Sentence five about fallbacks. Sentence six about limits.';
    const result = await renderModel({ ...MODEL, description: long });

    const node = await waitFor(() => result.getByText(long));
    expect(node.props.numberOfLines).toBeUndefined();
  });
});

describe('pricing overrides and free pricing', () => {
  const withOverrides = (overrides: object[]) => ({
    ...MODEL,
    pricing: {
      prompt: 0.00000006,
      completion: 0.00000024,
      overrides,
    },
  });

  it('renders a midnight-start UTC window instead of the vague fallback', async () => {
    const result = await renderModel(
      withOverrides([{ prompt: 0.00000003, completion: 0.00000012, utc_start: 0, utc_end: 1600 }])
    );
    await waitFor(() => expect(result.getByText(/From 00:00 to 16:00 UTC/)).toBeTruthy());
    expect(result.queryByText(/During part of the UTC day/)).toBeNull();
  });

  it('renders a window ending at midnight with the next-day wrap', async () => {
    const result = await renderModel(
      withOverrides([{ prompt: 0.00000003, completion: 0.00000012, utc_start: 1600, utc_end: 0 }])
    );
    await waitFor(() =>
      expect(result.getByText(/From 16:00 to 00:00 UTC the next day/)).toBeTruthy()
    );
  });

  it('names the lowest token threshold, not the first in array order', async () => {
    const result = await renderModel(
      withOverrides([
        { prompt: 0.0000001, completion: 0.0000002, min_prompt_tokens: 272000 },
        { prompt: 0.00000008, completion: 0.00000016, min_prompt_tokens: 128000 },
      ])
    );
    await waitFor(() => expect(result.getByText(/at or below 128K prompt tokens/)).toBeTruthy());
    expect(result.queryByText(/at or below 272K/)).toBeNull();
  });

  it('shows a single Free stat for a zero-priced variant, not three $0 stats', async () => {
    const result = await renderModel({
      ...MODEL,
      id: 'vendor/model:free',
      pricing: { prompt: 0, completion: 0 },
    });
    await waitFor(() => expect(result.getAllByText('Free').length).toBeGreaterThan(0));
    expect(result.getByText('No charge per token on this variant')).toBeTruthy();
    expect(result.queryByText('Blended')).toBeNull();
  });
});

describe('model page deep links (item 4)', () => {
  it('links the no-providers state to the verified model page', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    try {
      const result = await renderModel(MODEL, []);
      await waitFor(() => expect(result.getByText('No providers published')).toBeTruthy());
      await fireEvent.press(result.getByText('View this model on openrouter.ai'));
      expect(openURL).toHaveBeenCalledWith('https://openrouter.ai/amazon/nova-lite-1.0');
    } finally {
      openURL.mockRestore();
    }
  });

  it('links benchmark overflow to the model page', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    try {
      const many = {
        ...MODEL,
        benchmarks: {
          artificial_analysis: Object.fromEntries(
            Array.from({ length: 13 }, (_, i) => [`index_${i}`, 50 - i])
          ),
        },
      };
      const result = await renderModel(many);
      await fireEvent.press(result.getByText('View this model on openrouter.ai'));
      expect(openURL).toHaveBeenCalledWith('https://openrouter.ai/amazon/nova-lite-1.0');
    } finally {
      openURL.mockRestore();
    }
  });
});

describe('provider variants: half-priced, unpriced, windows, meta', () => {
  it('sorts a prompt-only endpoint last as Incomplete price, never Cheapest', async () => {
    const priced = endpoint('Priced Provider', 'priced', 0.00000006, 0.00000024);
    const half = endpoint('Half Provider', 'half', 0, 0, {
      pricing: { prompt: 0.00000006, completion: null },
    });
    const result = await renderModel(MODEL, [half, priced]);

    await waitFor(() => expect(result.getByText('Incomplete price')).toBeTruthy());
    expect(result.getAllByText('Cheapest', VIS)).toHaveLength(1);
    // Both cards price input at $0.06; only the half-priced one also
    // carries the unpublished-output line and the bare unit caption.
    expect(result.getAllByText('In $0.06')).toHaveLength(2);
    expect(result.getByText('Out not published')).toBeTruthy();
    expect(result.getByText('per 1M tokens')).toBeTruthy();
    const texts: string[] = [];
    const collect = (node: unknown): void => {
      if (typeof node === 'string') texts.push(node);
      else if (Array.isArray(node)) node.forEach(collect);
      else if (node && typeof node === 'object') collect((node as { children?: unknown }).children);
    };
    collect(result.toJSON());
    expect(texts.indexOf('Priced Provider')).toBeLessThan(texts.indexOf('Half Provider'));
    const summary = result.getByLabelText(/Half Provider, route half/);
    expect(summary.props.accessibilityLabel).toContain('input $0.06 per 1M tokens');
    // The spoken label must not claim no price was published when the input
    // fragment that follows announces one: the missing piece is the
    // *combined* price only.
    expect(summary.props.accessibilityLabel).toContain('combined price not published');
    expect(summary.props.accessibilityLabel).not.toContain(', price not published,');
  });

  it('renders a both-null (-1 sentinel) endpoint as Not priced with no Cheapest', async () => {
    const unpriced = endpoint('Unpriced Provider', 'unpriced', 0, 0, {
      pricing: { prompt: '-1', completion: '-1' },
    });
    const result = await renderModel(MODEL, [unpriced]);

    await waitFor(() => expect(result.getByText('Not priced')).toBeTruthy());
    expect(result.queryByText('This endpoint publishes no per-token price.', VIS)).toBeNull();
    expect(result.queryByText('In not published')).toBeNull();
    expect(result.queryByText('Cheapest', VIS)).toBeNull();
    const summary = result.getByLabelText(/Unpriced Provider, route unpriced/);
    expect(summary.props.accessibilityLabel).toContain('price not published');
    expect(summary.props.accessibilityLabel).not.toContain('combined price not published');
  });

  it('falls back to the 1-day uptime window, spelled out, and clamps over 100', async () => {
    const result = await renderModel(MODEL, [
      endpoint('Daily Only', 'daily', 0.00000006, 0.00000024, {
        uptime_last_30m: null,
        uptime_last_1d: 99.1,
      }),
      endpoint('Over Hundred', 'over', 0.00000007, 0.00000025, { uptime_last_30m: 150 }),
    ]);

    await waitFor(() => expect(result.getByText('99.1% up · last day')).toBeTruthy());
    expect(result.getByText('100.0% up · last 30 min')).toBeTruthy();
    expect(result.queryByText(/30m$/)).toBeNull();
    const daily = result.getByLabelText(/Daily Only, route daily/);
    expect(daily.props.accessibilityLabel).toContain('over the last day');
    expect(daily.props.accessibilityLabel).not.toContain('up · 1d');
  });

  it('shows latency, throughput and quantization sighted and spoken', async () => {
    const result = await renderModel(MODEL, [
      endpoint('Meta Provider', 'meta', 0.00000006, 0.00000024, {
        latency_last_30m: 850,
        throughput_last_30m: 42.5,
        quantization: 'FP8',
      }),
    ]);

    // One trailing window for both 30-minute samples (they are
    // `*_last_30m` fields, like the explicitly-windowed uptime beside them).
    await waitFor(() =>
      expect(result.getByText('850 ms · 43 tok/s · last 30 min · FP8')).toBeTruthy()
    );
    const summary = result.getByLabelText(/Meta Provider, route meta/);
    expect(summary.props.accessibilityLabel).toContain('latency 850 ms over the last 30 minutes');
    expect(summary.props.accessibilityLabel).toContain(
      'throughput 43 tok/s over the last 30 minutes'
    );
    expect(summary.props.accessibilityLabel).toContain('FP8');
  });

  it('calls out limited context/output, implicit caching and degraded/offline status', async () => {
    const result = await renderModel(MODEL, [
      endpoint('Small Provider', 'small', 0.00000006, 0.00000024, {
        context_length: 32000,
        max_completion_tokens: 2048,
        supports_implicit_caching: true,
        status: 'degraded',
      }),
      endpoint('Down Provider', 'downprov', 0.00000007, 0.00000025, { status: 'offline' }),
    ]);

    await waitFor(() => expect(result.getByText('Limited to 32K context', VIS)).toBeTruthy());
    expect(result.getByText('Limited to 2.05K output', VIS)).toBeTruthy();
    expect(result.getByText('Implicit caching', VIS)).toBeTruthy();
    expect(result.getByText('Degraded', VIS)).toBeTruthy();
    expect(result.getByText('Offline', VIS)).toBeTruthy();
  });

  it('asserts override direction from effective prices, including same-rate', async () => {
    const withOverride = (overrides: object[]) =>
      endpoint('Override Provider', 'override', 0.00000006, 0.00000024, {
        pricing: { prompt: 0.00000006, completion: 0.00000024, overrides },
      });

    const higher = await renderModel(MODEL, [
      withOverride([{ prompt: 0.00000012, completion: 0.00000048, min_prompt_tokens: 128000 }]),
    ]);
    await waitFor(() =>
      expect(higher.getByText('Higher rate above 128K tokens', VIS)).toBeTruthy()
    );
    expect(higher.queryByText('Conditional pricing', VIS)).toBeNull();

    const lower = await renderModel(MODEL, [
      withOverride([{ prompt: 0.00000003, completion: 0.00000012, min_prompt_tokens: 128000 }]),
    ]);
    await waitFor(() => expect(lower.getByText('Lower rate above 128K tokens', VIS)).toBeTruthy());

    const timed = await renderModel(MODEL, [
      withOverride([{ prompt: 0.00000012, completion: 0.00000048, utc_start: 0, utc_end: 1600 }]),
    ]);
    await waitFor(() => expect(timed.getByText('Higher rate at certain times', VIS)).toBeTruthy());

    const same = await renderModel(MODEL, [
      withOverride([{ prompt: 0.00000006, completion: 0.00000024, min_prompt_tokens: 128000 }]),
    ]);
    await waitFor(() => expect(same.getByText('Same rate above 128K tokens', VIS)).toBeTruthy());
    expect(same.queryByText(/Higher rate/, VIS)).toBeNull();
  });

  it('captions a cheaper threshold override as lower, and notes a one-sided override', async () => {
    const cheaper = await renderModel({
      ...MODEL,
      pricing: {
        prompt: 0.00000006,
        completion: 0.00000024,
        overrides: [{ prompt: 0.00000008, completion: 0.00000016, min_prompt_tokens: 128000 }],
      },
    });
    await waitFor(() => expect(cheaper.getByText(/a lower rate applies above it/)).toBeTruthy());
    expect(cheaper.queryByText(/a higher rate applies above it/)).toBeNull();

    const oneSided = await renderModel({
      ...MODEL,
      pricing: {
        prompt: 0.00000006,
        completion: 0.00000024,
        overrides: [{ prompt: 0.00000003, completion: null, min_prompt_tokens: 128000 }],
      },
    });
    await waitFor(() => expect(oneSided.getByText('in $0.03 · out at base rate')).toBeTruthy());
  });

  it('falls back to Unnamed provider for blank names/tags and dedupes params', async () => {
    const blank = (tag: string) =>
      endpoint('', tag, 0.00000006, 0.00000024, { provider_name: '  ', name: '' });
    const result = await renderModel(
      { ...MODEL, supported_parameters: ['temperature', 'temperature', 'top_p'] },
      [blank(''), blank('  ')]
    );

    await waitFor(() => expect(result.getAllByText('Unnamed provider')).toHaveLength(2));
    expect(result.queryByLabelText(/Copy provider tag/)).toBeNull();
    // The chips are visual-only inside one AT stop now, so the visible
    // duplicate is asserted with the hidden-elements opt-in…
    expect(result.getAllByText('temperature', VIS)).toHaveLength(1);
    // …and the single spoken stop carries the deduped list.
    expect(result.getByLabelText('Supported parameters: temperature, top_p')).toBeTruthy();
  });

  it('singularises Show 1 more provider', async () => {
    const many = Array.from({ length: 13 }, (_, i) =>
      endpoint(`Provider ${i + 1}`, `provider-${i + 1}`, 0.000001 * (i + 1), 0.000002 * (i + 1))
    );
    const result = await renderModel(MODEL, many);

    await waitFor(() => expect(result.getByText('Show 1 more provider')).toBeTruthy());
    await fireEvent.press(result.getByText('Show 1 more provider'));
    await waitFor(() => expect(result.getByText('Provider 13')).toBeTruthy());
  });

  it('shows a providers freshness line of its own', async () => {
    const result = await renderModel();
    await waitFor(() => expect(result.getByText('Amazon Bedrock')).toBeTruthy());
    // Header model freshness + providers-section freshness. The toggle's
    // label is the visible line now (label-in-name); the action rides in
    // the hint, so match on the hint-bearing buttons.
    const freshnessToggles = result
      .getAllByRole('button')
      .filter((node) => String(node.props.accessibilityHint ?? '').includes('Show the exact time'));
    expect(freshnessToggles.length).toBeGreaterThanOrEqual(2);
  });
});

describe('public 404s are not key-blaming errors', () => {
  it('renders the not-in-catalog empty state for a model 404', async () => {
    givenApi({ fetchModelEndpoints: ENDPOINTS, fetchProviderIcons: [] });
    givenApiFailure(
      'fetchModel',
      new ApiError({ kind: 'not_found', message: 'model not found for this key' })
    );
    setSearchParams({ id: MODEL.id });
    const result = await renderScreen(<ModelDetailScreen />);

    await waitFor(() => expect(result.getByText('This model is not in the catalog')).toBeTruthy());
    expect(result.getByText(new RegExp(MODEL.id.replace('/', '\\/')))).toBeTruthy();
    // A settled server 404 can be re-asked in place (unlike the malformed-id
    // surface, which stays bare): Try again plus a pull-to-refresh handler.
    const fetchModel = mockedOpenrouter.fetchModel as unknown as jest.Mock;
    const calls = fetchModel.mock.calls.length;
    await fireEvent.press(result.getByLabelText('Try again'));
    await waitFor(() => expect(fetchModel.mock.calls.length).toBe(calls + 1));
    const scrollView = result.getByTestId('model-detail-screen');
    const refreshControl = (
      scrollView.props as { refreshControl?: { props: { onRefresh?: () => void } } }
    ).refreshControl;
    expect(typeof refreshControl?.props.onRefresh).toBe('function');
  });

  it('renders the no-providers surface (with link) for an endpoints 404', async () => {
    givenApi({ fetchModel: MODEL, fetchProviderIcons: [] });
    givenApiFailure(
      'fetchModelEndpoints',
      new ApiError({ kind: 'not_found', message: 'endpoints not found for this key' })
    );
    setSearchParams({ id: MODEL.id });
    const result = await renderScreen(<ModelDetailScreen />);

    await waitFor(() => expect(result.getByText('No providers published')).toBeTruthy());
    expect(result.getByText('View this model on openrouter.ai')).toBeTruthy();
  });
});

describe('capability rows with present values', () => {
  const RICH = {
    ...MODEL,
    knowledge_cutoff: '2026-02-16',
    expiration_date: '2999-01-01',
    architecture: {
      modality: 'text->text',
      input_modalities: ['text'],
      output_modalities: ['text'],
      tokenizer: 'cl100k',
      instruct_type: 'chat',
    },
    top_provider: { context_length: 128000, max_completion_tokens: 4096, is_moderated: true },
    reasoning: { mandatory: true, default_effort: 'medium', supported_efforts: ['low', 'high'] },
  };

  it('renders cutoff, expiration, tokenizer, moderation, reasoning and efforts', async () => {
    const result = await renderModel(RICH);

    await waitFor(() => expect(result.getByText('Feb 16, 2026')).toBeTruthy());
    expect(result.getByText('May be removed after Jan 1, 2999')).toBeTruthy();
    expect(result.queryByText(/Retiring/)).toBeNull();
    expect(result.getByText('Knowledge cutoff')).toBeTruthy();
    expect(result.getByText('cl100k')).toBeTruthy();
    expect(result.getByText('chat')).toBeTruthy();
    expect(result.getByText('Yes')).toBeTruthy();
    expect(result.getByText('Always on — cannot be turned off')).toBeTruthy();
    expect(result.getByText('medium')).toBeTruthy();
    // Reasoning efforts render as supported-parameter chips: AT-hidden
    // inside the single spoken stop, visible-only here.
    expect(result.getByText('reasoning:high', VIS)).toBeTruthy();
    expect(result.getByText('reasoning:low', VIS)).toBeTruthy();
    expect(result.getByLabelText(/Supported parameters:.*reasoning:high/)).toBeTruthy();
  });

  it('omits an object-shaped tokenizer instead of crashing on a non-string child', async () => {
    const result = await renderModel({
      ...RICH,
      architecture: {
        modality: 'text->text',
        input_modalities: ['text'],
        output_modalities: ['text'],
        tokenizer: { name: 'cl100k' },
        instruct_type: 'chat',
      },
    });

    await waitFor(() => expect(result.getByText('Providers')).toBeTruthy());
    expect(result.queryByText('Tokenizer')).toBeNull();
    expect(result.queryByLabelText(/Tokenizer:/)).toBeNull();
    expect(result.queryByText(/\[object Object\]/)).toBeNull();
    // The neighbouring string facts still render.
    expect(result.getByText('chat')).toBeTruthy();
  });

  it('omits numeric instruct type and default effort instead of rendering them raw', async () => {
    const result = await renderModel({
      ...RICH,
      architecture: {
        modality: 'text->text',
        input_modalities: ['text'],
        output_modalities: ['text'],
        tokenizer: 'cl100k',
        instruct_type: 7,
      },
      reasoning: { mandatory: false, default_effort: 42, supported_efforts: [] },
    });

    await waitFor(() => expect(result.getByText('Providers')).toBeTruthy());
    expect(result.queryByText('Instruct type')).toBeNull();
    expect(result.queryByLabelText(/Instruct type:/)).toBeNull();
    expect(result.queryByText('Default effort')).toBeNull();
    expect(result.queryByLabelText(/Default effort:/)).toBeNull();
    // The neighbouring string facts still render.
    expect(result.getByText('cl100k')).toBeTruthy();
  });

  it('renders Moderated No, a passed removal date, and omits garbage dates', async () => {
    const unmoderated = await renderModel({
      ...RICH,
      top_provider: { context_length: 128000, max_completion_tokens: 4096, is_moderated: false },
    });
    await waitFor(() => expect(unmoderated.getByText('No')).toBeTruthy());

    const past = await renderModel({ ...RICH, expiration_date: '2000-01-01' });
    await waitFor(() => expect(past.getByText('Removal date Jan 1, 2000 has passed')).toBeTruthy());

    const garbage = await renderModel({
      ...RICH,
      knowledge_cutoff: 'unknown',
      expiration_date: 'unknown',
      created: 99999999999999,
    });
    await waitFor(() => expect(garbage.getByText('Providers')).toBeTruthy());
    expect(garbage.queryByText('Knowledge cutoff')).toBeNull();
    expect(garbage.queryByText(/May be removed/)).toBeNull();
    expect(garbage.queryByText(/Added/)).toBeNull();
  });
});

describe('benchmark parsing guards', () => {
  it('skips whitespace, non-decimal and out-of-range AA values instead of fabricating 0/100', async () => {
    const result = await renderModel({
      ...MODEL,
      benchmarks: {
        artificial_analysis: {
          coding_index: ' ',
          intelligence_index: 150,
          math_index: '0x10',
          agentic_index: '72',
          mmlu_pro: 'abc',
        },
      },
    });

    await waitFor(() => expect(result.getByText('72/100')).toBeTruthy());
    expect(result.queryByText('Coding index')).toBeNull();
    expect(result.queryByText('Intelligence index')).toBeNull();
    expect(result.queryByText('Math index')).toBeNull();
    expect(result.queryByText(/150\/100/)).toBeNull();
    expect(result.queryByText('0/100')).toBeNull();
  });

  it('maps Design Arena array groups to ELO rows and words overflow as results', async () => {
    const result = await renderModel({
      ...MODEL,
      benchmarks: {
        design_arena: [
          { arena: 'website', category: 'web', elo: 1150 },
          { arena: 'poster', elo: '1200' },
        ],
      },
    });

    await waitFor(() => expect(result.getByText('Design Arena · website ELO')).toBeTruthy());
    expect(result.getByText('1,150')).toBeTruthy();
    expect(result.getByText('Design Arena · poster ELO')).toBeTruthy();
    expect(result.getByText('1,200')).toBeTruthy();

    const overflow = await renderModel({
      ...MODEL,
      benchmarks: {
        artificial_analysis: Object.fromEntries(
          Array.from({ length: 13 }, (_, i) => [`index_${i}`, 50 - i])
        ),
      },
    });
    await waitFor(() => expect(overflow.getByText(/1 further result not shown/)).toBeTruthy());
    expect(overflow.queryByText(/further indices/)).toBeNull();
  });
});

describe('copy failure and timer paths', () => {
  it('announces failure and never swaps to Copied when the write resolves false', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      mockedClipboard.setStringAsync.mockResolvedValueOnce(false);
      const result = await renderModel();
      await fireEvent.press(result.getByLabelText(`Copy model ID ${MODEL.id}`));
      await waitFor(() =>
        expect(spy).toHaveBeenCalledWith('Copy failed — the clipboard refused the copy')
      );
      expect(result.queryByText('Copied')).toBeNull();
    } finally {
      spy.mockRestore();
      mockedClipboard.setStringAsync.mockResolvedValue(true);
    }
  });

  it('announces failure and never swaps to Copied when the write rejects', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      mockedClipboard.setStringAsync.mockRejectedValueOnce(new Error('denied'));
      const result = await renderModel();
      await fireEvent.press(result.getByLabelText(`Copy model ID ${MODEL.id}`));
      await waitFor(() =>
        expect(spy).toHaveBeenCalledWith('Copy failed — the clipboard refused the copy')
      );
      expect(result.queryByText('Copied')).toBeNull();
    } finally {
      spy.mockRestore();
      mockedClipboard.setStringAsync.mockResolvedValue(true);
    }
  });

  it('clears the Copied swap after 2s with exactly one clipboard write', async () => {
    const result = await renderModel();
    mockedClipboard.setStringAsync.mockClear();
    jest.useFakeTimers();
    try {
      await fireEvent.press(result.getByLabelText(`Copy model ID ${MODEL.id}`));
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(result.getByText('Copied')).toBeTruthy();
      await act(async () => {
        jest.advanceTimersByTime(2001);
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(result.queryByText('Copied')).toBeNull();
      expect(result.getByText(MODEL.id)).toBeTruthy();
      expect(mockedClipboard.setStringAsync).toHaveBeenCalledTimes(1);
      expect(mockedClipboard.setStringAsync).toHaveBeenCalledWith(MODEL.id);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('deep-linked model id validation and decoding', () => {
  it('decodes a still-encoded id once before fetching', async () => {
    givenApi({ fetchModel: MODEL, fetchModelEndpoints: ENDPOINTS, fetchProviderIcons: [] });
    setSearchParams({ id: 'amazon%2Fnova-lite-1.0' });
    const result = await renderScreen(<ModelDetailScreen />);
    await waitFor(() => expect(result.getByText('Providers')).toBeTruthy());

    const fetchModel = mockedOpenrouter.fetchModel as unknown as jest.Mock;
    const args = fetchModel.mock.calls.map((call) => call[0]);
    expect(args).toContain('amazon/nova-lite-1.0');
    expect(args).not.toContain('amazon%2Fnova-lite-1.0');
  });

  it('rejects a malformed id generically: no fetch with it, no raw echo', async () => {
    givenApi({ fetchModel: MODEL, fetchModelEndpoints: ENDPOINTS, fetchProviderIcons: [] });
    setSearchParams({ id: 'bad id\twith control' });
    const result = await renderScreen(<ModelDetailScreen />);

    await waitFor(() => expect(result.getByText('This model is not in the catalog')).toBeTruthy());
    expect(result.queryByText(/bad id/)).toBeNull();
    const fetchModel = mockedOpenrouter.fetchModel as unknown as jest.Mock;
    expect(fetchModel.mock.calls.map((call) => call[0])).not.toContain('bad id\twith control');
    expect(result.queryByText('Try again')).toBeNull();
  });
});

describe('offline first load', () => {
  it('shows the offline error instead of a skeleton when the read is paused', async () => {
    givenApi({ fetchModel: MODEL, fetchModelEndpoints: ENDPOINTS, fetchProviderIcons: [] });
    setSearchParams({ id: MODEL.id });
    onlineManager.setOnline(false);
    try {
      const result = await renderScreen(<ModelDetailScreen />);
      await waitFor(() => expect(result.getByText('You are offline.')).toBeTruthy());
      expect(result.queryAllByLabelText('Loading')).toHaveLength(0);
      // A paused (offline) refetch is not fetching, but it is still pending:
      // the retry must read as disabled rather than a live no-op tap — and
      // not busy: paused is split from busy so no spinner fakes "working"
      // while TanStack holds the read.
      const retry = result.getByLabelText('Try again');
      expect(retry.props.accessibilityState).toMatchObject({ disabled: true, busy: false });
    } finally {
      onlineManager.setOnline(true);
    }
  });
});

/** Invokes the Screen pull-to-refresh handler (the gesture RNTL cannot fake). */
function pullToRefresh(result: Awaited<ReturnType<typeof renderModel>>): void {
  const scrollView = result.getByTestId('model-detail-screen');
  const refreshControl = (
    scrollView.props as { refreshControl?: { props: { onRefresh?: () => void } } }
  ).refreshControl;
  refreshControl?.props.onRefresh?.();
}

describe('copyable targets: glyph, hitSlop, race guards', () => {
  it('reaches 44pt on native via hitSlop, with a rounded pressed/focused wash', async () => {
    const result = await renderModel();
    const copy = result.getByLabelText(`Copy model ID ${MODEL.id}`);
    // Native (the test platform): no reserved 44pt box — the slopcarry it.
    if (Platform.OS !== 'web') {
      expect(copy.props.hitSlop).toEqual({ top: 13, bottom: 13 });
    }
    // The host node's style is pre-resolved at rest: no reserved 44pt box,
    // and the radius the pressed/focused washes paint inside is already on
    // the base style (RNTL 14 exposes no composite style callback).
    const styleAtRest = StyleSheet.flatten(copy.props.style as never) as Record<string, unknown>;
    expect(styleAtRest.minHeight).toBeUndefined();
    expect(styleAtRest.borderRadius).toBe(themes.dark.radius.sm);
    // A trailing copy glyph rides beside the text (text + icon children).
    const children = copy.props.children as unknown[];
    expect(Array.isArray(children) && children.length).toBeGreaterThanOrEqual(2);
  });

  it('ignores a clipboard write that resolves after unmount', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    let resolveCopy: (value: boolean) => void = () => {};
    mockedClipboard.setStringAsync.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          resolveCopy = resolve;
        })
    );
    try {
      const result = await renderModel();
      await fireEvent.press(result.getByLabelText(`Copy model ID ${MODEL.id}`));
      await result.unmount();
      await act(async () => {
        resolveCopy(true);
      });
      expect(spy).not.toHaveBeenCalledWith('Copied to clipboard');
    } finally {
      spy.mockRestore();
      mockedClipboard.setStringAsync.mockResolvedValue(true);
    }
  });

  it('copies the validated requested id, never an unsafe server id verbatim', async () => {
    mockedClipboard.setStringAsync.mockClear();
    const result = await renderModel({ ...MODEL, id: 'vendor/bad slug with spaces' });
    await fireEvent.press(result.getByLabelText(`Copy model ID ${MODEL.id}`));
    expect(mockedClipboard.setStringAsync).toHaveBeenCalledWith(MODEL.id);
    expect(mockedClipboard.setStringAsync).not.toHaveBeenCalledWith('vendor/bad slug with spaces');
  });
});

describe('freshness lines are scoped', () => {
  it('labels the header line model and the providers line providers', async () => {
    const result = await renderModel();
    await waitFor(() => expect(result.getByText('Amazon Bedrock')).toBeTruthy());
    // Label-in-name: the accessible name is the visible freshness line;
    // "Show the exact time" lives in the hint now.
    const labels = result
      .getAllByRole('button')
      .filter((node) => String(node.props.accessibilityHint ?? '').includes('Show the exact time'))
      .map((node) => String(node.props.accessibilityLabel));
    expect(labels.some((label) => label.includes('· model'))).toBe(true);
    expect(labels.some((label) => label.includes('· providers'))).toBe(true);
    expect(labels.some((label) => label.includes('· model · providers'))).toBe(false);
  });
});

describe('base model (canonical slug) line', () => {
  it('labels it Base model, allows two lines, and copies it like the id', async () => {
    mockedClipboard.setStringAsync.mockClear();
    const result = await renderModel({ ...MODEL, canonical_slug: 'amazon/nova-lite-1.0-v2' });
    await waitFor(() => expect(result.getByText(/Base model:/)).toBeTruthy());
    expect(result.queryByText(/canonical:/)).toBeNull();
    await fireEvent.press(result.getByLabelText('Copy base model ID amazon/nova-lite-1.0-v2'));
    expect(mockedClipboard.setStringAsync).toHaveBeenCalledWith('amazon/nova-lite-1.0-v2');
  });
});

describe('provider status tones', () => {
  it('never paints negated or degraded compounds with the healthy green', async () => {
    const withStatus = (name: string, tag: string, status: string, cents: number) =>
      endpoint(name, tag, 0.00000006 * cents, 0.00000024 * cents, { status });
    const result = await renderModel(MODEL, [
      withStatus('Negated', 'negated', 'not operational', 1),
      withStatus('Degraded Live', 'deglive', 'live (degraded)', 2),
      withStatus('Default Live', 'deflive', 'Live (default)', 3),
      withStatus('Awake Provider', 'awake', 'alive', 4),
      withStatus('Gone', 'gone', 'not live', 5),
    ]);
    await waitFor(() => expect(result.getByText('Negated')).toBeTruthy());
    // Chip tone is ink: each tone paints its label in a token fg colour.
    // Assert the rendered colour resolves to that tone's fg in either theme.
    const fgOf = (label: string): string => {
      const flat = StyleSheet.flatten(result.getByText(label, VIS).props.style as never) as Record<
        string,
        unknown
      >;
      return String(flat.color);
    };
    const inTone = (label: string, tone: 'success' | 'warning' | 'danger' | 'textSecondary') =>
      [themes.dark, themes.light].some((theme) => fgOf(label) === theme.colors[tone]);
    expect(inTone('Not operational', 'danger')).toBe(true);
    expect(inTone('Live (degraded)', 'warning')).toBe(true);
    expect(inTone('Live (default)', 'success')).toBe(true);
    expect(inTone('Alive', 'textSecondary')).toBe(true);
    expect(inTone('Not live', 'danger')).toBe(true);
  });
});

describe('provider spoken summary carries the chip facts', () => {
  it('speaks status, output limit, caching, tool choice and override; chips are AT-hidden', async () => {
    const result = await renderModel(MODEL, [
      endpoint('Facts Provider', 'facts', 0.00000006, 0.00000024, {
        status: 'degraded',
        max_completion_tokens: 2048,
        supports_implicit_caching: true,
        supports_tool_choice: true,
        pricing: {
          prompt: 0.00000006,
          completion: 0.00000024,
          overrides: [{ prompt: 0.00000012, completion: 0.00000048, min_prompt_tokens: 128000 }],
        },
      }),
    ]);
    await waitFor(() => expect(result.getByText('Facts Provider')).toBeTruthy());
    const summary = result.getByLabelText(/Facts Provider, route facts/);
    const label = String(summary.props.accessibilityLabel);
    expect(label).toContain('Degraded');
    expect(label).toContain('limited to 2.05K output tokens');
    expect(label).toContain('implicit caching');
    expect(label).toContain('tool choice');
    expect(label).toContain('Higher rate above 128K tokens');

    // The visible chips are not AT stops: the default query cannot see them…
    expect(result.queryByText('Implicit caching')).toBeNull();
    // …but they are still on screen, inside an AT-hidden subtree.
    const chipText = result.getByText('Implicit caching', VIS);
    let ancestor: typeof chipText | null = chipText.parent;
    let hidden = false;
    while (ancestor) {
      if (ancestor.props.accessibilityElementsHidden === true) hidden = true;
      ancestor = ancestor.parent;
    }
    expect(hidden).toBe(true);
  });
});

describe('free signals and tier-neutral copy', () => {
  it('calls a $0 non-:free model free but not a free variant', async () => {
    const result = await renderModel({ ...MODEL, pricing: { prompt: 0, completion: 0 } });
    await waitFor(() => expect(result.getByText('Pricing — per 1M tokens')).toBeTruthy());
    expect(result.queryByText(/\(free variant\)/)).toBeNull();
    expect(result.getByText('No charge per token')).toBeTruthy();
    expect(result.queryByText('No charge per token on this variant')).toBeNull();
  });

  it('never addresses the ungated reader as an account holder', async () => {
    const result = await renderModel();
    await waitFor(() => expect(result.getByText('Amazon Bedrock')).toBeTruthy());
    expect(result.queryByText(/your account rate/)).toBeNull();
    expect(result.queryByText(/your routing settings/)).toBeNull();
  });
});

describe('no-providers surface: empty vs 404, with retry', () => {
  it('empty list: agrees grammatically and re-asks endpoints on Try again', async () => {
    const result = await renderModel(MODEL, []);
    await waitFor(() => expect(result.getByText('No providers published')).toBeTruthy());
    expect(result.getByText(/returned no endpoint list/)).toBeTruthy();
    expect(result.getByText(/its pricing are on the model page/)).toBeTruthy();
    expect(result.queryByText(/its pricing is on the model page/)).toBeNull();

    const fetchEndpoints = mockedOpenrouter.fetchModelEndpoints as unknown as jest.Mock;
    const calls = fetchEndpoints.mock.calls.length;
    await fireEvent.press(result.getByLabelText('Try again'));
    await waitFor(() => expect(fetchEndpoints.mock.calls.length).toBe(calls + 1));
  });

  it('404: says the endpoint list could not be found, never that it was empty', async () => {
    givenApi({ fetchModel: MODEL, fetchProviderIcons: [] });
    givenApiFailure(
      'fetchModelEndpoints',
      new ApiError({ kind: 'not_found', message: 'endpoints not found' })
    );
    setSearchParams({ id: MODEL.id });
    const result = await renderScreen(<ModelDetailScreen />);
    await waitFor(() => expect(result.getByText('No providers published')).toBeTruthy());
    expect(result.getByText(/could not find this model's endpoint list/)).toBeTruthy();
    expect(result.queryByText(/returned no endpoint list/)).toBeNull();
    expect(result.getByLabelText('Try again')).toBeTruthy();
  });
});

describe('settled 404s outrank retained data', () => {
  it('model succeeds then 404s on refresh: designed not-found replaces stale detail', async () => {
    const result = await renderModel();
    await waitFor(() => expect(result.getByText('Amazon Bedrock')).toBeTruthy());
    (mockedOpenrouter.fetchModel as unknown as jest.Mock).mockRejectedValueOnce(
      new ApiError({ kind: 'not_found', message: 'model gone' })
    );
    pullToRefresh(result);
    await waitFor(() => expect(result.getByText('This model is not in the catalog')).toBeTruthy());
    expect(result.queryByText(/Pricing — per 1M tokens/)).toBeNull();
  });

  it('endpoints succeed then 404 on refresh: no-providers surface replaces cached cards', async () => {
    const result = await renderModel();
    await waitFor(() => expect(result.getByText('Amazon Bedrock')).toBeTruthy());
    (mockedOpenrouter.fetchModelEndpoints as unknown as jest.Mock).mockRejectedValueOnce(
      new ApiError({ kind: 'not_found', message: 'endpoints gone' })
    );
    pullToRefresh(result);
    await waitFor(() => expect(result.getByText('No providers published')).toBeTruthy());
    expect(result.getByText(/could not find this model's endpoint list/)).toBeTruthy();
    expect(result.queryByText('Amazon Bedrock')).toBeNull();
  });

  it('endpoints succeed then fail soft: cached cards remain behind ONE refresh notice', async () => {
    const result = await renderModel();
    await waitFor(() => expect(result.getByText('Amazon Bedrock')).toBeTruthy());
    (mockedOpenrouter.fetchModelEndpoints as unknown as jest.Mock).mockRejectedValueOnce(
      new ApiError({ kind: 'server', message: 'boom' })
    );
    pullToRefresh(result);
    await waitFor(() => expect(result.getByText("Couldn't refresh")).toBeTruthy());
    // Cached cards stay, with the single PartialNotice (the providers
    // freshness line goes neutral rather than repeating the failure).
    expect(result.getByText('Amazon Bedrock')).toBeTruthy();
    expect(result.getAllByText("Couldn't refresh")).toHaveLength(1);
    expect(result.getByLabelText(/Retry$/)).toBeTruthy();
  });
});

describe('provider reveal past the 36 cap', () => {
  it('steps 12 → 24 → 36 across frames, then swaps the button for the external link', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    try {
      const many = Array.from({ length: 40 }, (_, i) =>
        endpoint(`Provider ${i + 1}`, `provider-${i + 1}`, 0.000001 * (i + 1), 0.000002 * (i + 1))
      );
      const result = await renderModel(MODEL, many);
      await waitFor(() => expect(result.getByText('Provider 12')).toBeTruthy());
      expect(result.queryByText('Provider 13')).toBeNull();

      await fireEvent.press(result.getByText('Show 12 more providers'));
      await waitFor(() => expect(result.getByText('Provider 24')).toBeTruthy());
      expect(result.queryByText('Provider 25')).toBeNull();

      await fireEvent.press(result.getByText('Show 12 more providers'));
      await waitFor(() => expect(result.getByText('Provider 36')).toBeTruthy());
      expect(result.queryByText('Provider 37')).toBeNull();

      const link = result.getByLabelText('Show all providers on openrouter.ai');
      expect(link.props.accessibilityHint).toBe('Opens openrouter.ai in browser');
      await fireEvent.press(link);
      expect(openURL).toHaveBeenCalledWith('https://openrouter.ai/amazon/nova-lite-1.0');
    } finally {
      openURL.mockRestore();
    }
  });
});

describe('external links never fail silently', () => {
  it('announces when no browser handles the model page', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(false);
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      const result = await renderModel(MODEL, []);
      await waitFor(() => expect(result.getByText('No providers published')).toBeTruthy());
      await fireEvent.press(result.getByText('View this model on openrouter.ai'));
      await waitFor(() =>
        expect(spy).toHaveBeenCalledWith(
          "Couldn't open that page — go to openrouter.ai/amazon/nova-lite-1.0 yourself."
        )
      );
    } finally {
      openURL.mockRestore();
      spy.mockRestore();
    }
  });

  it('omits the link entirely when no page URL can be built for the id', async () => {
    const result = await renderModel({ ...MODEL, id: 'vendor/bad slug' }, []);
    await waitFor(() => expect(result.getByText('No providers published')).toBeTruthy());
    expect(result.queryByLabelText('View this model on openrouter.ai')).toBeNull();
    expect(result.getByLabelText('Try again')).toBeTruthy();
  });
});

describe('benchmark array groups carry their own scale', () => {
  it('reads an Artificial Analysis array as 0..100 indices, dropping out-of-range', async () => {
    const result = await renderModel({
      ...MODEL,
      benchmarks: {
        artificial_analysis: [
          { name: 'intelligence_index', value: 72 },
          { name: 'coding_index', value: 150 },
          { metric: 'math_index', value: 44 },
        ],
      },
    });
    await waitFor(() => expect(result.getByText('72/100')).toBeTruthy());
    expect(result.getByText('Intelligence index')).toBeTruthy();
    expect(result.queryByText(/ELO/)).toBeNull();
    expect(result.queryByText(/150\/100/)).toBeNull();
    const values = result
      .getAllByText(/\/100$/)
      .map((node) => String((node.props as { children?: unknown }).children));
    expect(values).toEqual(['72/100', '44/100']);
  });
});

describe('condition-less pricing overrides', () => {
  it('shows a priced unconditional override as applying to all requests', async () => {
    const result = await renderModel({
      ...MODEL,
      pricing: {
        prompt: 0.00000006,
        completion: 0.00000024,
        // Nulls as the schema delivers them: every condition vacuous.
        overrides: [
          {
            prompt: 0.00000012,
            completion: 0.00000048,
            min_prompt_tokens: null,
            utc_start: null,
            utc_end: null,
            utc_days: [],
          },
        ],
      },
    });
    await waitFor(() => expect(result.getByText('All requests')).toBeTruthy());
    expect(result.getByText(/in \$0\.12 · out \$0\.48/)).toBeTruthy();
  });
});

describe('midnight-start override chip', () => {
  it('reads utc_start=0 as a time window even with a token threshold', async () => {
    const result = await renderModel(MODEL, [
      endpoint('Timed', 'timed', 0.00000006, 0.00000024, {
        pricing: {
          prompt: 0.00000006,
          completion: 0.00000024,
          overrides: [
            { prompt: 0.00000012, completion: 0.00000048, min_prompt_tokens: 128000, utc_start: 0 },
          ],
        },
      }),
    ]);
    await waitFor(() => expect(result.getByText('Higher rate at certain times', VIS)).toBeTruthy());
    expect(result.queryByText(/Higher rate above 128K tokens/, VIS)).toBeNull();
  });
});

describe('provider icons are gated on the endpoints arriving', () => {
  it('does not fire the all-providers icons read while endpoints are pending', async () => {
    // Gated on endpoints, not the model record: a catalog-seeded model is
    // defined on frame one, so a model gate never delayed anything on the
    // tap-through path — the third request still fired during the push.
    let resolveEndpoints: (value: typeof ENDPOINTS) => void = () => {};
    (mockedOpenrouter.fetchModelEndpoints as unknown as jest.Mock).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveEndpoints = resolve as (value: typeof ENDPOINTS) => void;
        })
    );
    givenApi({ fetchModel: MODEL, fetchProviderIcons: [] });
    setSearchParams({ id: MODEL.id });
    const fetchIcons = mockedOpenrouter.fetchProviderIcons as unknown as jest.Mock;
    fetchIcons.mockClear();
    const result = await renderScreen(<ModelDetailScreen />);
    await waitFor(() => expect(result.getByText('Pricing — per 1M tokens')).toBeTruthy());
    expect(fetchIcons).not.toHaveBeenCalled();

    await act(async () => {
      resolveEndpoints(ENDPOINTS);
    });
    await waitFor(() => expect(result.getByText('Amazon Bedrock')).toBeTruthy());
    expect(fetchIcons).toHaveBeenCalled();
  });
});

describe('spillover fixes: free tones, price guards, weekday dedupe, refresh latch', () => {
  it('paints the header Free chip and the Free stat in the one success tone', async () => {
    const result = await renderModel({
      ...MODEL,
      id: 'vendor/model:free',
      pricing: { prompt: 0, completion: 0 },
    });
    await waitFor(() => expect(result.getAllByText('Free').length).toBeGreaterThan(0));
    // Header chip + pricing-card stat: the same fact, coloured one way.
    expect(result.getAllByText('Free')).toHaveLength(2);
    for (const node of result.getAllByText('Free')) {
      const flat = StyleSheet.flatten(node.props.style as never) as Record<string, unknown>;
      expect([themes.dark, themes.light].some((t) => String(flat.color) === t.colors.success)).toBe(
        true
      );
    }
  });

  it('renders a negative sentinel price as Not priced, never −$1,000,000', async () => {
    const result = await renderModel({ ...MODEL, pricing: { prompt: -1, completion: -1 } });
    await waitFor(() => expect(result.getAllByText('Not priced').length).toBeGreaterThan(0));
    expect(result.queryByText(/-\$1,000,000/)).toBeNull();
    expect(result.queryByText(/-1,000,000/)).toBeNull();
  });

  it('counts distinct valid weekdays before claiming Every day', async () => {
    const everyDay = await renderModel({
      ...MODEL,
      pricing: {
        prompt: 0.00000006,
        completion: 0.00000024,
        overrides: [
          {
            prompt: 0.0000001,
            completion: 0.0000002,
            min_prompt_tokens: null,
            utc_start: null,
            utc_end: null,
            utc_days: [
              'monday',
              'Monday',
              ' monday ',
              'tuesday',
              'wednesday',
              'thursday',
              'friday',
              'saturday',
              'sunday',
              '',
            ],
          },
        ],
      },
    });
    await waitFor(() => expect(everyDay.getByText('Every day')).toBeTruthy());

    // Seven entries but only six distinct days: a list, not "every day".
    const sixDays = await renderModel({
      ...MODEL,
      pricing: {
        prompt: 0.00000006,
        completion: 0.00000024,
        overrides: [
          {
            prompt: 0.0000001,
            completion: 0.0000002,
            min_prompt_tokens: null,
            utc_start: null,
            utc_end: null,
            utc_days: [
              'monday',
              'monday',
              'tuesday',
              'wednesday',
              'thursday',
              'friday',
              'saturday',
            ],
          },
        ],
      },
    });
    await waitFor(() =>
      expect(
        sixDays.getByText('On Monday, Tuesday, Wednesday, Thursday, Friday, Saturday')
      ).toBeTruthy()
    );
    expect(sixDays.queryByText('Every day')).toBeNull();
  });

  it('latches pull-to-refresh: a second pull while in flight is a no-op', async () => {
    const result = await renderModel();
    await waitFor(() => expect(result.getByText('Amazon Bedrock')).toBeTruthy());
    const fetchModel = mockedOpenrouter.fetchModel as unknown as jest.Mock;
    const before = fetchModel.mock.calls.length;

    const scrollView = result.getByTestId('model-detail-screen');
    const onRefresh = (
      scrollView.props as { refreshControl?: { props: { onRefresh?: () => void } } }
    ).refreshControl?.props.onRefresh;
    expect(typeof onRefresh).toBe('function');
    onRefresh?.();
    onRefresh?.();

    await waitFor(() => expect(fetchModel.mock.calls.length).toBe(before + 1));
    // Give any unlatched second refetch a chance to land, then re-check.
    await act(async () => {});
    expect(fetchModel.mock.calls.length).toBe(before + 1);
  });

  it('scales the pricing stat cells at large Dynamic Type sizes', async () => {
    const spy = givenFontScale(2);
    try {
      const result = await renderModel();
      await waitFor(() => expect(result.getByText('Blended')).toBeTruthy());
      const hasScaledBasis = (node: { props: { style?: unknown }; parent?: unknown }) => {
        let current: typeof node | null = node;
        for (let depth = 0; depth < 8 && current; depth += 1) {
          const flat = StyleSheet.flatten(current.props.style as never) as Record<string, unknown>;
          if (flat?.flexBasis === Math.ceil(88 * 2)) return true;
          current = (current.parent as typeof node | null) ?? null;
        }
        return false;
      };
      const scaled = result.getAllByText(/\$0\.3/).some((node) => hasScaledBasis(node as never));
      expect(scaled).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('provider price column and header order (layout fixes)', () => {
  it('anchors the logo to the first line and fixes the price column width', async () => {
    // Pin the base width: the jest env's default font scale is 2, which
    // legitimately scales the column (asserted separately at 2x below).
    const scaleSpy = givenFontScale(1);
    const result = await renderModel();
    await waitFor(() => expect(result.getByText('Amazon Bedrock')).toBeTruthy());
    const summary = result.getByLabelText(/Amazon Bedrock, route amazon-bedrock/);
    const head = (summary.children as unknown[])[0] as {
      props: { style: unknown };
      children: unknown[];
    };
    const headStyle = StyleSheet.flatten(head.props.style as never) as Record<string, unknown>;
    expect(headStyle.alignItems).toBe('flex-start');
    // The price column is the head's third child: fixed, shrink-proof width
    // so the caption can no longer wrap variably by provider name.
    const priceColumn = head.children[2] as { props: { style: unknown } };
    const priceStyle = StyleSheet.flatten(priceColumn.props.style as never) as Record<
      string,
      unknown
    >;
    expect(priceStyle.flexShrink).toBe(0);
    expect(priceStyle.width).toBe(116);
    // Blended stays prominent, In/Out sit directly under it, and the old
    // bottom footnote is gone.
    expect(result.getByText('/ 1M blended')).toBeTruthy();
    expect(result.getByText('In $0.06')).toBeTruthy();
    expect(result.queryByText(/In \$0\.06 · Out/)).toBeNull();
    // The header no longer repeats the id's vendor prefix as a stray line.
    expect(result.queryByText('amazon')).toBeNull();
    scaleSpy.mockRestore();
  });

  it('renders benchmarks above the providers section', async () => {
    const result = await renderModel();
    await waitFor(() => expect(result.getByText('Artificial Analysis benchmarks')).toBeTruthy());
    const texts: string[] = [];
    const collect = (node: unknown): void => {
      if (typeof node === 'string') texts.push(node);
      else if (Array.isArray(node)) node.forEach(collect);
      else if (node && typeof node === 'object') collect((node as { children?: unknown }).children);
    };
    collect(result.toJSON());
    expect(texts.indexOf('Pricing — per 1M tokens')).toBeLessThan(
      texts.indexOf('Artificial Analysis benchmarks')
    );
    expect(texts.indexOf('Artificial Analysis benchmarks')).toBeLessThan(
      texts.indexOf('Providers')
    );
  });

  it('paints a passed removal date danger and an upcoming one warning', async () => {
    const fgOf = (result: Awaited<ReturnType<typeof renderModel>>, label: string): string => {
      const flat = StyleSheet.flatten(result.getByText(label).props.style as never) as Record<
        string,
        unknown
      >;
      return String(flat.color);
    };
    const past = await renderModel({ ...MODEL, expiration_date: '2000-01-01' });
    await waitFor(() => expect(past.getByText(/has passed/)).toBeTruthy());
    const pastColor = fgOf(past, 'Removal date Jan 1, 2000 has passed');
    expect([themes.dark, themes.light].some((t) => pastColor === t.colors.danger)).toBe(true);

    const future = await renderModel({ ...MODEL, expiration_date: '2999-01-01' });
    await waitFor(() => expect(future.getByText(/May be removed after/)).toBeTruthy());
    const futureColor = fgOf(future, 'May be removed after Jan 1, 2999');
    expect([themes.dark, themes.light].some((t) => futureColor === t.colors.warning)).toBe(true);
    expect([themes.dark, themes.light].some((t) => futureColor === t.colors.danger)).toBe(false);
  });

  it('does not call an unpriced :free id a free variant in the pricing title', async () => {
    const result = await renderModel({
      ...MODEL,
      id: 'vendor/model:free',
      pricing: { prompt: -1, completion: -1 },
    });
    await waitFor(() => expect(result.getByText('Pricing — per 1M tokens')).toBeTruthy());
    expect(result.queryByText(/\(free variant\)/)).toBeNull();
    expect(result.getAllByText('Not priced').length).toBeGreaterThan(0);
  });
});

describe('free claims qualify priced conditional overrides', () => {
  it('qualifies the Free chip and stat when a token override reprices above $0 base', async () => {
    const result = await renderModel({
      ...MODEL,
      id: 'vendor/model:free',
      pricing: {
        prompt: 0,
        completion: 0,
        overrides: [{ prompt: 0.00000012, completion: 0.00000048, min_prompt_tokens: 272000 }],
      },
    });
    await waitFor(() => expect(result.getByText('Free at base rate')).toBeTruthy());
    expect(result.getByText('No charge per token at base rate on this variant')).toBeTruthy();
    expect(result.queryByText('No charge per token on this variant')).toBeNull();
    expect(result.getByText('in $0.12 · out $0.48')).toBeTruthy();
  });

  it('shows a cache-read-only override above a zero base and qualifies Free per token', async () => {
    const result = await renderModel({
      ...MODEL,
      pricing: {
        prompt: 0,
        completion: 0,
        input_cache_read: 0.00000001,
        overrides: [{ input_cache_read: 0.00000002, min_prompt_tokens: 272000 }],
      },
    });
    await waitFor(() => expect(result.getByText('Free per token at base rate')).toBeTruthy());
    expect(result.getByText('No charge per token at base rate')).toBeTruthy();
    expect(result.getByText(/Cache read: \$0\.02/)).toBeTruthy();
  });

  it('renders a cache-read-only override against a priced base rate', async () => {
    const result = await renderModel({
      ...MODEL,
      pricing: {
        prompt: 0.00000006,
        completion: 0.00000024,
        input_cache_read: 0.0000001,
        overrides: [{ input_cache_read: 0.0000002, min_prompt_tokens: 272000 }],
      },
    });
    await waitFor(() => expect(result.getByText(/Cache read: \$0\.2/)).toBeTruthy());
    expect(result.getByText(/Above 272K prompt tokens/)).toBeTruthy();
  });

  it('never chips a cache-only provider override as Same rate', async () => {
    const result = await renderModel(MODEL, [
      endpoint('Cache Provider', 'cachep', 0.00000006, 0.00000024, {
        pricing: {
          prompt: 0.00000006,
          completion: 0.00000024,
          input_cache_read: 0.00000001,
          overrides: [{ input_cache_read: 0.00000002, min_prompt_tokens: 128000 }],
        },
      }),
    ]);
    await waitFor(() =>
      expect(result.getByText('Higher rate above 128K tokens', VIS)).toBeTruthy()
    );
    expect(result.queryByText(/Same rate/, VIS)).toBeNull();
  });
});

describe('mixed benchmark attribution, sanitisation and bounds', () => {
  it('prefixes AA rows in a mixed set under the generic header', async () => {
    const result = await renderModel({
      ...MODEL,
      benchmarks: {
        design_arena: { elo: 1150 },
        artificial_analysis: { coding_index: 52 },
      },
    });
    await waitFor(() =>
      expect(result.getByText('Artificial Analysis · Coding index')).toBeTruthy()
    );
    expect(result.getByText('Benchmarks')).toBeTruthy();
    expect(result.queryByText('Artificial Analysis benchmarks')).toBeNull();
    expect(result.getByText('Design Arena · ELO')).toBeTruthy();
  });

  it('strips BiDi/format controls from group, metric and arena strings', async () => {
    const RLO = String.fromCharCode(0x202e);
    const LRI = String.fromCharCode(0x2066);
    const result = await renderModel({
      ...MODEL,
      benchmarks: {
        [`design_arena${RLO}`]: [{ arena: `web${RLO}site`, elo: 1150 }],
        artificial_analysis: { coding_index: 52 },
        [`evil${LRI}group`]: { [`met${RLO}ric`]: 10 },
      },
    });
    await waitFor(() => expect(result.getByText('Design Arena · website ELO')).toBeTruthy());
    expect(result.getByText('Artificial Analysis · Coding index')).toBeTruthy();
    expect(result.getByText('Evilgroup · Metric')).toBeTruthy();
    const strings: string[] = [];
    const collect = (node: unknown): void => {
      if (typeof node === 'string') strings.push(node);
      else if (Array.isArray(node)) node.forEach(collect);
      else if (node && typeof node === 'object') collect((node as { children?: unknown }).children);
    };
    collect(result.toJSON());
    expect(strings.some((t) => t.includes(RLO) || t.includes(LRI))).toBe(false);
  });

  it('bounds materialised benchmark rows for pathological payloads', async () => {
    const result = await renderModel({
      ...MODEL,
      benchmarks: {
        artificial_analysis: Object.fromEntries(
          Array.from({ length: 100 }, (_, i) => [`index_${i}`, 90 - (i % 40)])
        ),
      },
    });
    // Rows cap at 3x the render limit (36): 24 further results not shown,
    // however many the payload carried.
    await waitFor(() => expect(result.getByText(/24 further results not shown/)).toBeTruthy());
  });
});

describe('description sanitisation and cap', () => {
  it('strips BiDi overrides from the rendered description', async () => {
    const RLO = String.fromCharCode(0x202e);
    const result = await renderModel({
      ...MODEL,
      description: `Price is $5${RLO} today, honestly.`,
    });
    await waitFor(() => expect(result.getByText('Price is $5 today, honestly.')).toBeTruthy());
    const strings: string[] = [];
    const collect = (node: unknown): void => {
      if (typeof node === 'string') strings.push(node);
      else if (Array.isArray(node)) node.forEach(collect);
      else if (node && typeof node === 'object') collect((node as { children?: unknown }).children);
    };
    collect(result.toJSON());
    expect(strings.some((t) => t.includes(RLO))).toBe(false);
  });

  it('caps the rendered description at 8192 code points', async () => {
    const result = await renderModel({ ...MODEL, description: 'x'.repeat(9000) });
    const node = await waitFor(() => result.getByText('x'.repeat(8192)));
    expect(String((node.props as { children?: unknown }).children)).toHaveLength(8192);
  });
});

describe('first-fetch endpoints failures surface the real error', () => {
  it('renders ErrorState (not the empty surface) on a first-load 500', async () => {
    givenApi({ fetchModel: MODEL, fetchProviderIcons: [] });
    givenApiFailure(
      'fetchModelEndpoints',
      new ApiError({ kind: 'server', message: 'boom from upstream' })
    );
    setSearchParams({ id: MODEL.id });
    const result = await renderScreen(<ModelDetailScreen />);
    await waitFor(() => expect(result.getByText('boom from upstream')).toBeTruthy());
    // Never the false claim that the server answered with an empty list.
    expect(result.queryByText('No providers published')).toBeNull();
    expect(result.getByLabelText('Try again')).toBeTruthy();
  });

  it('renders ErrorState with the retry held by Retry-After on a first-load 429', async () => {
    givenApi({ fetchModel: MODEL, fetchProviderIcons: [] });
    givenApiFailure(
      'fetchModelEndpoints',
      new ApiError({ kind: 'rate_limited', message: 'slow down', retryAfterMs: 90_000 })
    );
    setSearchParams({ id: MODEL.id });
    const result = await renderScreen(<ModelDetailScreen />);
    await waitFor(() => expect(result.getByText('slow down')).toBeTruthy());
    expect(result.queryByText('No providers published')).toBeNull();
    const retry = result.getByLabelText(/Try again/);
    expect(retry.props.accessibilityState).toMatchObject({ disabled: true });
  });

  it('offers Try again on the retained-data settled-404 surface too', async () => {
    const result = await renderModel();
    await waitFor(() => expect(result.getByText('Amazon Bedrock')).toBeTruthy());
    (mockedOpenrouter.fetchModel as unknown as jest.Mock).mockRejectedValueOnce(
      new ApiError({ kind: 'not_found', message: 'model gone' })
    );
    pullToRefresh(result);
    await waitFor(() => expect(result.getByText('This model is not in the catalog')).toBeTruthy());
    expect(result.getByLabelText('Try again')).toBeTruthy();
  });
});

describe('providers PartialNotice retry busy state', () => {
  it('disables Retry while its refetch is in flight, then clears on success', async () => {
    const result = await renderModel();
    await waitFor(() => expect(result.getByText('Amazon Bedrock')).toBeTruthy());
    (mockedOpenrouter.fetchModelEndpoints as unknown as jest.Mock).mockRejectedValueOnce(
      new ApiError({ kind: 'server', message: 'boom' })
    );
    pullToRefresh(result);
    await waitFor(() => expect(result.getByText("Couldn't refresh")).toBeTruthy());
    const retryBefore = result.getByLabelText(/Retry/);
    expect(retryBefore.props.accessibilityState?.disabled).not.toBe(true);

    let resolveEndpoints: (value: typeof ENDPOINTS) => void = () => {};
    (mockedOpenrouter.fetchModelEndpoints as unknown as jest.Mock).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveEndpoints = resolve as (value: typeof ENDPOINTS) => void;
        })
    );
    await fireEvent.press(result.getByLabelText(/Retry/));
    await waitFor(() =>
      expect(result.getByLabelText(/Retry/).props.accessibilityState).toMatchObject({
        disabled: true,
      })
    );

    await act(async () => {
      resolveEndpoints(ENDPOINTS);
    });
    await waitFor(() => expect(result.queryByLabelText(/Retry/)).toBeNull());
    expect(result.getByText('Amazon Bedrock')).toBeTruthy();
  });
});

describe('copyable keyed remount clears the Copied swap', () => {
  // The mechanism pinned here is the callers' `key={value}`: a value
  // change remounts CopyableText and resets its state. (A value-change
  // effect inside the component was dead code under keyed callers — every
  // caller keys by value — and was removed; this test would pass with or
  // without it, so it now names the remount contract it actually pins.)
  it('does not stick on Copied when the base slug changes inside the feedback window', async () => {
    mockedClipboard.setStringAsync.mockClear();
    mockedClipboard.setStringAsync.mockResolvedValue(true);
    const modelA = { ...MODEL, canonical_slug: 'amazon/nova-lite-1.0-v2' };
    givenApi({ fetchModel: modelA, fetchModelEndpoints: ENDPOINTS, fetchProviderIcons: [] });
    setSearchParams({ id: MODEL.id });
    const result = await renderScreen(<ModelDetailScreen />);
    await waitFor(() =>
      expect(result.getByLabelText('Copy base model ID amazon/nova-lite-1.0-v2')).toBeTruthy()
    );
    await fireEvent.press(result.getByLabelText('Copy base model ID amazon/nova-lite-1.0-v2'));
    await waitFor(() => expect(result.getByText('Copied')).toBeTruthy());

    // A late refresh lands a different canonical slug while the 2s Copied
    // window is still open: the control must show the new identifier, not
    // claim the new value was copied (the clipboard holds the old one).
    (mockedOpenrouter.fetchModel as unknown as jest.Mock).mockResolvedValueOnce({
      ...MODEL,
      canonical_slug: 'amazon/nova-lite-1.0-v3',
    });
    pullToRefresh(result);
    await waitFor(() =>
      expect(result.getByLabelText('Copy base model ID amazon/nova-lite-1.0-v3')).toBeTruthy()
    );
    expect(result.queryByText('Copied')).toBeNull();
    expect(result.getByText('amazon/nova-lite-1.0-v3')).toBeTruthy();
  });
});

describe('provider reveal focus moves on every platform', () => {
  const manyProviders = () =>
    Array.from({ length: 13 }, (_, i) =>
      endpoint(`Provider ${i + 1}`, `provider-${i + 1}`, 0.000001 * (i + 1), 0.000002 * (i + 1))
    );

  it('moves accessibility focus to the first new card on iOS', async () => {
    const focusSpy = jest
      .spyOn(AccessibilityInfo, 'setAccessibilityFocus')
      .mockImplementation(() => {});
    try {
      const result = await renderModel(MODEL, manyProviders());
      await waitFor(() => expect(result.getByText('Provider 12')).toBeTruthy());
      await fireEvent.press(result.getByText('Show 1 more provider'));
      await waitFor(() => expect(result.getByText('Provider 13')).toBeTruthy());
      await waitFor(() => expect(focusSpy).toHaveBeenCalled());
    } finally {
      focusSpy.mockRestore();
    }
  });

  it('announces instead of the Android focus stub, on reveal and on collapse', async () => {
    const originalOS = Platform.OS;
    (Platform as { OS: string }).OS = 'android';
    const focusSpy = jest
      .spyOn(AccessibilityInfo, 'setAccessibilityFocus')
      .mockImplementation(() => {});
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      const result = await renderModel(MODEL, manyProviders());
      await waitFor(() => expect(result.getByText('Provider 12')).toBeTruthy());
      await fireEvent.press(result.getByText('Show 1 more provider'));
      await waitFor(() => expect(result.getByText('Provider 13')).toBeTruthy());
      await waitFor(() => expect(announceSpy).toHaveBeenCalledWith('Showing 13 of 13 providers'));
      expect(focusSpy).not.toHaveBeenCalled();

      announceSpy.mockClear();
      await fireEvent.press(result.getByText('Show fewer providers'));
      await waitFor(() => expect(announceSpy).toHaveBeenCalledWith('Showing 12 of 13 providers'));
      await waitFor(() => expect(result.queryByText('Provider 13')).toBeNull());
    } finally {
      focusSpy.mockRestore();
      announceSpy.mockRestore();
      (Platform as { OS: string }).OS = originalOS;
    }
  });
});

describe('gauntlet round 8: caption direction folds surcharges (#0)', () => {
  it('never captions a cache-only repricing at base token rates as the same rate', async () => {
    // Mirrors the provider-chip test ('never chips a cache-only provider
    // override as Same rate') at model level: token rates unchanged above
    // the threshold, cache-read doubles — the caption must not claim the
    // same rate applies, directly above the override row showing otherwise.
    const result = await renderModel({
      ...MODEL,
      pricing: {
        prompt: 0.00000006,
        completion: 0.00000024,
        input_cache_read: 0.00000001,
        overrides: [
          {
            prompt: 0.00000006,
            completion: 0.00000024,
            input_cache_read: 0.00000002,
            min_prompt_tokens: 128000,
          },
        ],
      },
    });
    await waitFor(() => expect(result.getByText(/Cache read: \$0\.02/)).toBeTruthy());
    expect(result.getByText(/a different rate may apply above it/)).toBeTruthy();
    expect(result.queryByText(/the same rate applies above it/)).toBeNull();
  });

  it('adds a request fee is not the same rate either', async () => {
    const result = await renderModel({
      ...MODEL,
      pricing: {
        prompt: 0.00000006,
        completion: 0.00000024,
        overrides: [
          {
            prompt: 0.00000006,
            completion: 0.00000024,
            request: 0.01,
            min_prompt_tokens: 128000,
          },
        ],
      },
    });
    await waitFor(() =>
      expect(result.getByText(/a different rate may apply above it/)).toBeTruthy()
    );
    expect(result.queryByText(/the same rate applies above it/)).toBeNull();
  });

  it('drops the Base rate prefix when an unconditional override reprices everything', async () => {
    const result = await renderModel({
      ...MODEL,
      pricing: {
        prompt: 0.00000006,
        completion: 0.00000024,
        overrides: [
          {
            prompt: 0.00000012,
            completion: 0.00000048,
            min_prompt_tokens: 128000,
            utc_start: null,
            utc_end: null,
            utc_days: [],
          },
          // Nulls as the schema delivers them: every condition vacuous.
          {
            prompt: 0.00000009,
            completion: 0.00000036,
            min_prompt_tokens: null,
            utc_start: null,
            utc_end: null,
            utc_days: [],
          },
        ],
      },
    });
    await waitFor(() => expect(result.getByText(/All requests/)).toBeTruthy());
    expect(result.queryByText(/Base rate, for requests at or below/)).toBeNull();
  });

  it('drops the Base rate prefix when the base itself is not priced', async () => {
    const result = await renderModel({
      ...MODEL,
      pricing: {
        prompt: -1,
        completion: -1,
        overrides: [{ prompt: 0.00000012, completion: 0.00000048, min_prompt_tokens: 128000 }],
      },
    });
    await waitFor(() => expect(result.getAllByText('Not priced').length).toBeGreaterThan(0));
    expect(result.queryByText(/Base rate, for requests at or below/)).toBeNull();
  });
});

describe('gauntlet round 8: endpoint max output vs the model maximum (#1)', () => {
  it('does not call an endpoint limited when its max equals the model maximum', async () => {
    // Default fixture endpoint (4096) equals MODEL top_provider (4096): the
    // Capabilities card already states the figure, so no card may imply a
    // restriction that does not exist.
    const result = await renderModel();
    await waitFor(() => expect(result.getByText('Amazon Bedrock')).toBeTruthy());
    expect(result.queryByText(/Limited to .* output/, VIS)).toBeNull();
    const summary = result.getByLabelText(/Amazon Bedrock, route amazon-bedrock/);
    expect(String(summary.props.accessibilityLabel)).not.toContain('limited to');
    expect(String(summary.props.accessibilityLabel)).not.toContain('max output');
  });

  it('states the cap neutrally when the model maximum is unknown', async () => {
    const result = await renderModel({ ...MODEL, top_provider: null });
    await waitFor(() => expect(result.getByText('Amazon Bedrock')).toBeTruthy());
    expect(result.getByText('Max output 4.1K', VIS)).toBeTruthy();
    expect(result.queryByText(/Limited to .* output/, VIS)).toBeNull();
    const summary = result.getByLabelText(/Amazon Bedrock, route amazon-bedrock/);
    expect(String(summary.props.accessibilityLabel)).toContain('max output 4.1K tokens');
    expect(String(summary.props.accessibilityLabel)).not.toContain('limited to');
  });
});

describe('gauntlet round 8: cheapest tie at display precision (#10)', () => {
  it('chips both 1-ulp-apart $3 blends as Joint cheapest', async () => {
    // 0.1 + 2.9 blends to 3.0000000000000004 in float; 1.5 + 1.5 to exactly
    // 3. Both display "$3" — strict equality crowned the second row sole
    // Cheapest and chipped nothing on its twin.
    const result = await renderModel(MODEL, [
      endpoint('Split A', 'split-a', 0.0000001, 0.0000029),
      endpoint('Split B', 'split-b', 0.0000015, 0.0000015),
    ]);
    await waitFor(() => expect(result.getAllByText('Joint cheapest', VIS)).toHaveLength(2));
    expect(result.queryByText('Cheapest', VIS)).toBeNull();
  });
});

describe('gauntlet round 8: chipless provider cards carry no phantom chip gap (#5)', () => {
  it('mounts no chip wrap on a card that earns no chips', async () => {
    const result = await renderModel(MODEL, [
      endpoint('Cheap', 'cheap', 0.00000006, 0.00000024),
      endpoint('Bare', '', 0.00000007, 0.00000025, {
        status: null,
        supports_tool_choice: null,
        tag: null,
      }),
    ]);
    await waitFor(() => expect(result.getByText('Bare')).toBeTruthy());
    const summary = result.getByLabelText(/Bare,/);
    // The card body (flex column with gap) wraps the spoken head; with no
    // tag and no chips the head is its only child — the always-mounted
    // empty chip wrap used to add a phantom 8dp gap after it.
    const body = summary.parent as unknown as { children?: unknown[] };
    expect(body.children).toHaveLength(1);
  });
});

describe('gauntlet round 8: price column cap at AX sizes (#4)', () => {
  it('caps the scaled provider price column instead of growing without bound', async () => {
    const scaleSpy = givenFontScale(3);
    try {
      const result = await renderModel();
      await waitFor(() => expect(result.getByText('Amazon Bedrock')).toBeTruthy());
      const summary = result.getByLabelText(/Amazon Bedrock, route amazon-bedrock/);
      const head = (summary.children as unknown[])[0] as {
        props: { style: unknown };
        children: unknown[];
      };
      const priceColumn = head.children[2] as { props: { style: unknown } };
      const priceStyle = StyleSheet.flatten(priceColumn.props.style as never) as Record<
        string,
        unknown
      >;
      // 116 * 3 = 348 uncapped would crush the name column; the cap is 168.
      expect(priceStyle.width).toBe(168);
    } finally {
      scaleSpy.mockRestore();
    }
  });
});

describe('gauntlet round 8: providers intro only with providers (#7)', () => {
  it('does not claim cheapest-first sorting above the empty surface', async () => {
    const result = await renderModel(MODEL, []);
    await waitFor(() => expect(result.getByText('No providers published')).toBeTruthy());
    expect(result.queryByText(/Sorted cheapest first/)).toBeNull();
  });
});

describe('gauntlet round 8: external-link copy matches the link (#8)', () => {
  it('suppresses the model-page sentence when no page URL exists', async () => {
    const result = await renderModel({ ...MODEL, id: 'bad id model' }, []);
    await waitFor(() => expect(result.getByText('No providers published')).toBeTruthy());
    expect(result.queryByText(/on the model page at openrouter\.ai/)).toBeNull();
    expect(result.queryByText('View this model on openrouter.ai')).toBeNull();
  });

  it('falls back to Show fewer at the 36 cap when no page URL exists', async () => {
    const many = Array.from({ length: 40 }, (_, i) =>
      endpoint(`Provider ${i + 1}`, `provider-${i + 1}`, 0.000001 * (i + 1), 0.000002 * (i + 1))
    );
    const result = await renderModel({ ...MODEL, id: 'bad id model' }, many);
    await waitFor(() => expect(result.getByText('Provider 12')).toBeTruthy());
    await fireEvent.press(result.getByText('Show 12 more providers'));
    await waitFor(() => expect(result.getByText('Provider 24')).toBeTruthy());
    await fireEvent.press(result.getByText('Show 12 more providers'));
    await waitFor(() => expect(result.getByText('Provider 36')).toBeTruthy());
    // No live link target: the dead "Show all providers" link must not
    // render — collapsing back is offered instead.
    expect(result.queryByLabelText('Show all providers on openrouter.ai')).toBeNull();
    expect(result.getByText('Show fewer providers')).toBeTruthy();
  });
});

describe('gauntlet round 8: Retry-After gates refresh paths (#3, #11)', () => {
  it('refuses a second pull while the endpoints wait still runs', async () => {
    const result = await renderModel();
    await waitFor(() => expect(result.getByText('Amazon Bedrock')).toBeTruthy());
    const fetchEndpoints = mockedOpenrouter.fetchModelEndpoints as unknown as jest.Mock;
    (mockedOpenrouter.fetchModelEndpoints as unknown as jest.Mock).mockRejectedValueOnce(
      new ApiError({ kind: 'rate_limited', message: 'slow down', retryAfterMs: 90_000 })
    );
    pullToRefresh(result);
    await waitFor(() => expect(result.getByText("Couldn't refresh")).toBeTruthy());

    const calls = fetchEndpoints.mock.calls.length;
    pullToRefresh(result);
    await act(async () => {});
    expect(fetchEndpoints.mock.calls.length).toBe(calls);

    // The PartialNotice retry is disabled for the same wait.
    expect(result.getByLabelText(/Retry/).props.accessibilityState).toMatchObject({
      disabled: true,
    });
  });

  it('disables the empty-surface Try again while its wait runs', async () => {
    const result = await renderModel(MODEL, []);
    await waitFor(() => expect(result.getByText('No providers published')).toBeTruthy());
    const tryAgain = result.getByLabelText('Try again');
    expect(tryAgain.props.accessibilityState?.disabled).not.toBe(true);

    (mockedOpenrouter.fetchModelEndpoints as unknown as jest.Mock).mockRejectedValueOnce(
      new ApiError({ kind: 'rate_limited', message: 'slow down', retryAfterMs: 90_000 })
    );
    await fireEvent.press(tryAgain);
    await waitFor(() =>
      expect(result.getByLabelText(/Retry/).props.accessibilityState).toMatchObject({
        disabled: true,
      })
    );
    expect(result.getByLabelText('Try again').props.accessibilityState).toMatchObject({
      disabled: true,
    });
  });
});

describe('gauntlet round 8: benchmark metric strip covers the full class (#12)', () => {
  it('strips word-joiner and tag characters from metric keys', async () => {
    const WJ = String.fromCharCode(0x2060);
    const TAG_A = String.fromCodePoint(0xe0041);
    const result = await renderModel({
      ...MODEL,
      benchmarks: {
        artificial_analysis: { [`mmlu${WJ}${TAG_A}xx`]: 50 },
      },
    });
    await waitFor(() => expect(result.getByText('Mmluxx')).toBeTruthy());
    const strings: string[] = [];
    const collect = (node: unknown): void => {
      if (typeof node === 'string') strings.push(node);
      else if (Array.isArray(node)) node.forEach(collect);
      else if (node && typeof node === 'object') collect((node as { children?: unknown }).children);
    };
    collect(result.toJSON());
    expect(strings.some((t) => t.includes(WJ) || t.includes(TAG_A))).toBe(false);
  });
});

describe('spillover: a mid-session Dynamic Type change resizes columns (#1)', () => {
  it('resizes the stat cells and price column on a live fontScale change, without a remount', async () => {
    // The root reads the shared `useDisplayFontScale` store, whose single
    // refcounted Dimensions subscription is captured here — firing the
    // captured handlers is the OS enlarged-type-in-Settings event. The old
    // one-shot PixelRatio reads kept the mount scale forever.
    const scaleSpy = givenFontScale(1);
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
      const result = await renderModel();
      await waitFor(() => expect(result.getByText('Amazon Bedrock')).toBeTruthy());
      expect(changeHandlers.length).toBeGreaterThan(0);
      const priceWidth = () => {
        const summary = result.getByLabelText(/Amazon Bedrock, route amazon-bedrock/);
        const head = (summary.children as unknown[])[0] as {
          props: { style: unknown };
          children: unknown[];
        };
        const priceColumn = head.children[2] as { props: { style: unknown } };
        return (StyleSheet.flatten(priceColumn.props.style as never) as Record<string, unknown>)
          .width;
      };
      const hasScaledBasis = (node: { props: { style?: unknown }; parent?: unknown }) => {
        let current: typeof node | null = node;
        for (let depth = 0; depth < 8 && current; depth += 1) {
          const flat = StyleSheet.flatten(current.props.style as never) as Record<string, unknown>;
          if (flat?.flexBasis === Math.ceil(88 * 2)) return true;
          current = (current.parent as typeof node | null) ?? null;
        }
        return false;
      };
      // At 1x the column is the base width and the stat cells carry no
      // scaled basis.
      expect(priceWidth()).toBe(116);
      expect(result.getAllByText(/\$0\.3/).some((node) => hasScaledBasis(node as never))).toBe(
        false
      );

      const frame = { width: 360, height: 740, scale: 2, fontScale: 2 };
      await act(async () => {
        for (const handler of changeHandlers) handler({ window: frame, screen: frame });
      });

      // 116 × 2 capped at 168; the stat-cell basis grows to 88 × 2 — on this
      // same mount, no remount or reload.
      expect(priceWidth()).toBe(168);
      expect(result.getAllByText(/\$0\.3/).some((node) => hasScaledBasis(node as never))).toBe(
        true
      );
    } finally {
      scaleSpy.mockRestore();
      dimensionsSpy.mockRestore();
    }
  });
});

describe('spillover: non-retryable first-load failures still offer a remedy (#14)', () => {
  it('carries a manual Try again on a parse-failed model first load, and it re-asks', async () => {
    givenApi({ fetchModelEndpoints: ENDPOINTS, fetchProviderIcons: [] });
    givenApiFailure(
      'fetchModel',
      new ApiError({ kind: 'parse', message: 'garbled model response' })
    );
    setSearchParams({ id: MODEL.id });
    const result = await renderScreen(<ModelDetailScreen />);

    await waitFor(() => expect(result.getByText('garbled model response')).toBeTruthy());
    // `ErrorState` renders no button of its own for a non-retryable kind, so
    // the remedy must be the ONE Try again on screen — not zero, not two.
    expect(result.getAllByLabelText('Try again')).toHaveLength(1);
    const fetchModel = mockedOpenrouter.fetchModel as unknown as jest.Mock;
    const calls = fetchModel.mock.calls.length;
    await fireEvent.press(result.getByLabelText('Try again'));
    await waitFor(() => expect(fetchModel.mock.calls.length).toBeGreaterThan(calls));
  });

  it('carries a manual Try again on a parse-failed endpoints first load, and it re-asks', async () => {
    givenApi({ fetchModel: MODEL, fetchProviderIcons: [] });
    givenApiFailure(
      'fetchModelEndpoints',
      new ApiError({ kind: 'parse', message: 'garbled endpoints response' })
    );
    setSearchParams({ id: MODEL.id });
    const result = await renderScreen(<ModelDetailScreen />);

    await waitFor(() => expect(result.getByText('garbled endpoints response')).toBeTruthy());
    expect(result.queryByText('No providers published')).toBeNull();
    expect(result.getAllByLabelText('Try again')).toHaveLength(1);
    const fetchModelEndpoints = mockedOpenrouter.fetchModelEndpoints as unknown as jest.Mock;
    const calls = fetchModelEndpoints.mock.calls.length;
    await fireEvent.press(result.getByLabelText('Try again'));
    await waitFor(() => expect(fetchModelEndpoints.mock.calls.length).toBeGreaterThan(calls));
  });

  it('keeps exactly one (ErrorState-owned) Try again on a retryable model first load', async () => {
    givenApi({ fetchModelEndpoints: ENDPOINTS, fetchProviderIcons: [] });
    givenApiFailure('fetchModel', new ApiError({ kind: 'server', message: 'boom from upstream' }));
    setSearchParams({ id: MODEL.id });
    const result = await renderScreen(<ModelDetailScreen />);

    await waitFor(() => expect(result.getByText('boom from upstream')).toBeTruthy());
    // Retryable: the remedy stands down and ErrorState's own filled retry
    // is the single button — a second one would read as two remedies.
    expect(result.getAllByLabelText('Try again')).toHaveLength(1);
  });
});

describe('gauntlet round 9 (#0): Retry-After expiry re-enables detail retries with no interaction', () => {
  // Blurred on purpose: it removes every other re-render source at the
  // deadline (the query layer's auto-refetch timer and the PartialNotice
  // countdown are both focus-gated, in production too), so only the
  // root's own wake can re-enable Try again — a focused advance would be
  // masked by the auto-refetch settling and clearing the error through an
  // ordinary re-render. The PartialNotice `disabledUntil` self-enable is
  // pinned at the primitive in the States suite; here the detail-level
  // contract is that neither control stays frozen past the deadline.
  async function givenEmptySurface429() {
    const result = await renderModel(MODEL, []);
    await waitFor(() => expect(result.getByText('No providers published')).toBeTruthy());
    const fetchEndpoints = mockedOpenrouter.fetchModelEndpoints as unknown as jest.Mock;
    (mockedOpenrouter.fetchModelEndpoints as unknown as jest.Mock).mockRejectedValueOnce(
      new ApiError({ kind: 'rate_limited', message: 'slow down', retryAfterMs: 90_000 })
    );
    jest.useFakeTimers();
    await fireEvent.press(result.getByLabelText('Try again'));
    for (let i = 0; i < 6; i += 1) {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
    }
    expect(result.getByText("Couldn't refresh")).toBeTruthy();
    expect(result.getByLabelText('Try again').props.accessibilityState).toMatchObject({
      disabled: true,
    });
    return { result, fetchEndpoints };
  }

  it('re-enables Try again at the deadline on the root wake alone, with no new fetch', async () => {
    setIsFocused(false);
    try {
      const { result, fetchEndpoints } = await givenEmptySurface429();
      const callsDuringWait = fetchEndpoints.mock.calls.length;
      await act(async () => {
        jest.advanceTimersByTime(90_000);
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(result.getByLabelText('Try again').props.accessibilityState?.disabled).not.toBe(true);
      expect(fetchEndpoints.mock.calls.length).toBe(callsDuringWait);
    } finally {
      jest.useRealTimers();
      setIsFocused(true);
    }
  });
});

describe('gauntlet round 9 (#1): first-load errors announce on native', () => {
  it('announces a model first-load error that replaces the skeleton', async () => {
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      givenApi({ fetchModelEndpoints: ENDPOINTS, fetchProviderIcons: [] });
      givenApiFailure(
        'fetchModel',
        new ApiError({ kind: 'server', message: 'boom from upstream' })
      );
      setSearchParams({ id: MODEL.id });
      const result = await renderScreen(<ModelDetailScreen />);
      await waitFor(() => expect(result.getByText('boom from upstream')).toBeTruthy());
      expect(spy).toHaveBeenCalledWith('boom from upstream');
    } finally {
      spy.mockRestore();
    }
  });

  it('announces a failed refresh behind retained providers (PartialNotice transition)', async () => {
    const result = await renderModel();
    await waitFor(() => expect(result.getByText('Amazon Bedrock')).toBeTruthy());
    const spy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      (mockedOpenrouter.fetchModelEndpoints as unknown as jest.Mock).mockRejectedValueOnce(
        new ApiError({ kind: 'server', message: 'boom' })
      );
      pullToRefresh(result);
      await waitFor(() => expect(result.getByText("Couldn't refresh")).toBeTruthy());
      expect(spy).toHaveBeenCalledWith("Couldn't refresh");
    } finally {
      spy.mockRestore();
    }
  });
});

describe('gauntlet round 9 (#2): cross-entry conditional pricing is not condition-blind', () => {
  it('defeats the strong base-rate caption when a separate clock entry reprices every size', async () => {
    const result = await renderModel({
      ...MODEL,
      pricing: {
        prompt: 0.00000006,
        completion: 0.00000024,
        overrides: [
          { prompt: 0.00000012, completion: 0.00000048, min_prompt_tokens: 128000 },
          { prompt: 0.00000003, completion: 0.00000012, utc_start: 0, utc_end: 1600 },
        ],
      },
    });
    await waitFor(() => expect(result.getByText(/when no other condition applies/)).toBeTruthy());
    expect(result.queryByText(/a higher rate applies above it/)).toBeNull();
    expect(
      result.queryByText(/Base rate, for requests at or below 128K prompt tokens; /)
    ).toBeNull();
  });

  it('chips a mixed threshold+clock provider neutrally instead of naming one condition', async () => {
    const result = await renderModel(MODEL, [
      endpoint('Mixed Override', 'mixed', 0.00000006, 0.00000024, {
        pricing: {
          prompt: 0.00000006,
          completion: 0.00000024,
          overrides: [
            { prompt: 0.00000012, completion: 0.00000048, min_prompt_tokens: 128000 },
            { prompt: 0.00000003, completion: 0.00000012, utc_start: 0, utc_end: 1600 },
          ],
        },
      }),
    ]);
    await waitFor(() =>
      expect(result.getByText('Different rate (conditional pricing)', VIS)).toBeTruthy()
    );
    expect(result.queryByText('Different rate above 128K tokens', VIS)).toBeNull();
    expect(result.queryByText('Higher rate above 128K tokens', VIS)).toBeNull();
  });
});

describe('gauntlet round 9 (#3): large type uncaps provider and benchmark labels', () => {
  // Separate its: the shared font-scale store seeds on first subscribe, so
  // a second scale inside the same still-mounted tree would not re-seed
  // (the mid-session-change case is pinned by the spillover suite above).
  it('keeps the 2-line caps at 1x', async () => {
    const scaleSpy = givenFontScale(1);
    try {
      const result = await renderModel();
      await waitFor(() => expect(result.getByText('Amazon Bedrock')).toBeTruthy());
      expect(result.getByText('Amazon Bedrock').props.numberOfLines).toBe(2);
      expect(result.getByText('Intelligence index').props.numberOfLines).toBe(2);
    } finally {
      scaleSpy.mockRestore();
    }
  });

  it('lifts the provider name/meta and benchmark label caps at 2x', async () => {
    const scaleSpy = givenFontScale(2);
    try {
      const result = await renderModel(MODEL, [
        endpoint('A Very Long Provider Name Indeed', 'longprov', 0.00000006, 0.00000024, {
          latency_last_30m: 850,
          throughput_last_30m: 42.5,
          quantization: 'FP8',
        }),
      ]);
      await waitFor(() =>
        expect(result.getByText('A Very Long Provider Name Indeed')).toBeTruthy()
      );
      expect(
        result.getByText('A Very Long Provider Name Indeed').props.numberOfLines
      ).toBeUndefined();
      expect(
        result.getByText('850 ms · 43 tok/s · last 30 min · FP8').props.numberOfLines
      ).toBeUndefined();
      expect(result.getByText('Intelligence index').props.numberOfLines).toBeUndefined();
    } finally {
      scaleSpy.mockRestore();
    }
  });
});

describe('gauntlet round 9 (#4): early branches wire pull-to-refresh', () => {
  it('wires onRefresh on the offline first-load branch', async () => {
    givenApi({ fetchModel: MODEL, fetchModelEndpoints: ENDPOINTS, fetchProviderIcons: [] });
    setSearchParams({ id: MODEL.id });
    onlineManager.setOnline(false);
    try {
      const result = await renderScreen(<ModelDetailScreen />);
      await waitFor(() => expect(result.getByText('You are offline.')).toBeTruthy());
      const scrollView = result.getByTestId('model-detail-screen');
      const refreshControl = (
        scrollView.props as { refreshControl?: { props: { onRefresh?: () => void } } }
      ).refreshControl;
      expect(typeof refreshControl?.props.onRefresh).toBe('function');
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it('wires onRefresh on the skeleton branch', async () => {
    givenApi({ fetchModelEndpoints: ENDPOINTS, fetchProviderIcons: [] });
    (mockedOpenrouter.fetchModel as unknown as jest.Mock).mockImplementation(
      () => new Promise(() => {})
    );
    setSearchParams({ id: MODEL.id });
    const result = await renderScreen(<ModelDetailScreen />);
    await waitFor(() => expect(result.getByTestId('model-detail-screen')).toBeTruthy());
    const scrollView = result.getByTestId('model-detail-screen');
    const refreshControl = (
      scrollView.props as {
        refreshControl?: { props: { onRefresh?: () => void; refreshing?: boolean } };
      }
    ).refreshControl;
    expect(typeof refreshControl?.props.onRefresh).toBe('function');
    // `refreshing` is wired too (a boolean latch prop forwarded into the
    // RefreshControl); the bare branch rendered no control at all. A
    // fetch-count assert would be wrong here: the first read is still in
    // flight, so a pull correctly dedupes onto it instead of re-calling.
    expect(typeof refreshControl?.props.refreshing).toBe('boolean');
    refreshControl?.props.onRefresh?.();
    await act(async () => {});
  });
});

describe('gauntlet round 9 (#5): web reveal focus lands on a named group', () => {
  it('gives the web head target role=group + tabIndex -1 so its label is honoured', async () => {
    const originalOS = Platform.OS;
    (Platform as { OS: string }).OS = 'web';
    try {
      const many = Array.from({ length: 13 }, (_, i) =>
        endpoint(`Provider ${i + 1}`, `provider-${i + 1}`, 0.000001 * (i + 1), 0.000002 * (i + 1))
      );
      const result = await renderModel(MODEL, many);
      await waitFor(() => expect(result.getByText('Provider 12')).toBeTruthy());
      await fireEvent.press(result.getByText('Show 1 more provider'));
      await waitFor(() => expect(result.getByText('Provider 13')).toBeTruthy());
      const head = result.getByLabelText(/Provider 13, route provider-13/);
      expect(head.props.role).toBe('group');
      expect(head.props.tabIndex).toBe(-1);
      expect(String(head.props.accessibilityLabel)).toContain('Provider 13');
    } finally {
      (Platform as { OS: string }).OS = originalOS;
    }
  });
});

describe('gauntlet round 9 (#6): identical external links carry distinct names', () => {
  it('names the params, benchmarks and providers links distinctly, visible label unchanged', async () => {
    const result = await renderModel(
      {
        ...MODEL,
        supported_parameters: Array.from({ length: 30 }, (_, i) => `param_${i}`),
        benchmarks: {
          artificial_analysis: Object.fromEntries(
            Array.from({ length: 13 }, (_, i) => [`metric_${i}`, 90 - i])
          ),
        },
      },
      []
    );
    await waitFor(() => expect(result.getByText('No providers published')).toBeTruthy());
    expect(
      result.getByLabelText('View this model on openrouter.ai - full supported parameters')
    ).toBeTruthy();
    expect(result.getByLabelText('View this model on openrouter.ai - all benchmarks')).toBeTruthy();
    expect(
      result.getByLabelText('View this model on openrouter.ai - provider list and pricing')
    ).toBeTruthy();
    expect(result.getAllByText('View this model on openrouter.ai')).toHaveLength(3);
  });
});
