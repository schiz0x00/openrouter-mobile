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
import { AccessibilityInfo, Linking } from 'react-native';
import React from 'react';

import ModelDetailScreen from '../[id]';
import { ApiError } from '../../../lib/api/errors';
import {
  givenApi,
  givenApiFailure,
  mockedOpenrouter,
  renderScreen,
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
    // The provider headline and the stat tile both name the unit.
    expect(result.getAllByText('/ 1M blended (1M in + 1M out)').length).toBeGreaterThan(0);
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

    await waitFor(() => expect(result.getByText('Cheapest')).toBeTruthy());
    expect(result.queryByText('Joint cheapest')).toBeNull();
    // Consistent casing: the wire's lowercase `live` renders sentence case,
    // and stays green only because it is the live state.
    expect(result.getByText('Live')).toBeTruthy();
    expect(result.queryByText('live')).toBeNull();
  });

  it('renders Joint cheapest on every tied card and never a sole winner', async () => {
    const tied = [
      endpoint('Provider A', 'provider-a', 0.000001, 0.000002),
      endpoint('Provider B', 'provider-b', 0.000001, 0.000002),
      endpoint('Provider C', 'provider-c', 0.000002, 0.000004),
    ];
    const result = await renderModel(MODEL, tied);

    await waitFor(() => expect(result.getAllByText('Joint cheapest')).toHaveLength(2));
    expect(result.queryByText('Cheapest')).toBeNull();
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
    expect(result.getAllByText('Cheapest')).toHaveLength(1);
    expect(result.getByText(/Input \$0\.06 · Output not published/)).toBeTruthy();
    const texts: string[] = [];
    const collect = (node: unknown): void => {
      if (typeof node === 'string') texts.push(node);
      else if (Array.isArray(node)) node.forEach(collect);
      else if (node && typeof node === 'object') collect((node as { children?: unknown }).children);
    };
    collect(result.toJSON());
    expect(texts.indexOf('Priced Provider')).toBeLessThan(texts.indexOf('Half Provider'));
    const summary = result.getByLabelText(/Half Provider, route half/);
    expect(summary.props.accessibilityLabel).toContain('input $0.06,');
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
    expect(result.getByText('This endpoint publishes no per-token price.')).toBeTruthy();
    expect(result.queryByText('Cheapest')).toBeNull();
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

    await waitFor(() => expect(result.getByText('850 ms · 43 tok/s · FP8')).toBeTruthy());
    const summary = result.getByLabelText(/Meta Provider, route meta/);
    expect(summary.props.accessibilityLabel).toContain('latency 850 ms');
    expect(summary.props.accessibilityLabel).toContain('throughput 43 tok/s');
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

    await waitFor(() => expect(result.getByText('Limited to 32K context')).toBeTruthy());
    expect(result.getByText('Limited to 2.05K output')).toBeTruthy();
    expect(result.getByText('Implicit caching')).toBeTruthy();
    expect(result.getByText('Degraded')).toBeTruthy();
    expect(result.getByText('Offline')).toBeTruthy();
  });

  it('asserts override direction from effective prices, including same-rate', async () => {
    const withOverride = (overrides: object[]) =>
      endpoint('Override Provider', 'override', 0.00000006, 0.00000024, {
        pricing: { prompt: 0.00000006, completion: 0.00000024, overrides },
      });

    const higher = await renderModel(MODEL, [
      withOverride([{ prompt: 0.00000012, completion: 0.00000048, min_prompt_tokens: 128000 }]),
    ]);
    await waitFor(() => expect(higher.getByText('Higher rate above 128K tokens')).toBeTruthy());
    expect(higher.queryByText('Conditional pricing')).toBeNull();

    const lower = await renderModel(MODEL, [
      withOverride([{ prompt: 0.00000003, completion: 0.00000012, min_prompt_tokens: 128000 }]),
    ]);
    await waitFor(() => expect(lower.getByText('Lower rate above 128K tokens')).toBeTruthy());

    const timed = await renderModel(MODEL, [
      withOverride([{ prompt: 0.00000012, completion: 0.00000048, utc_start: 0, utc_end: 1600 }]),
    ]);
    await waitFor(() => expect(timed.getByText('Higher rate at certain times')).toBeTruthy());

    const same = await renderModel(MODEL, [
      withOverride([{ prompt: 0.00000006, completion: 0.00000024, min_prompt_tokens: 128000 }]),
    ]);
    await waitFor(() => expect(same.getByText('Same rate above 128K tokens')).toBeTruthy());
    expect(same.queryByText(/Higher rate/)).toBeNull();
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
    expect(result.getAllByText('temperature')).toHaveLength(1);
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
    // Header model freshness + providers-section freshness.
    expect(result.getAllByLabelText(/Show absolute time/).length).toBeGreaterThanOrEqual(2);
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
    expect(result.queryByText('Try again')).toBeNull();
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
    expect(result.getByText('reasoning:high')).toBeTruthy();
    expect(result.getByText('reasoning:low')).toBeTruthy();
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
      // the retry must read as busy/disabled rather than a live no-op tap.
      const retry = result.getByLabelText('Try again');
      expect(retry.props.accessibilityState).toMatchObject({ disabled: true, busy: true });
    } finally {
      onlineManager.setOnline(true);
    }
  });
});
