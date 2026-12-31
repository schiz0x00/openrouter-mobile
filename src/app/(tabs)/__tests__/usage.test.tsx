/**
 * Usage tab tests. The core contract pinned here is which analytics query
 * shape the screen sends: rankings must omit `granularity` (else the cap
 * applies per bucket, not per period), while the trend keeps it.
 */
import { focusManager, onlineManager } from '@tanstack/react-query';
import { act, fireEvent, screen } from '@testing-library/react-native';
import React from 'react';
import { AccessibilityInfo, StyleSheet } from 'react-native';

import UsageScreen from '@/app/(tabs)/usage';
import { ApiError } from '@/lib/api/errors';
import { buildTimeRange, formatBucketLabel } from '@/lib/format/dates';
import { useAnalyticsRangeStore } from '@/state/analyticsRange';
import { CLIPBOARD_CLEAR_ERROR_MESSAGE, useCredentialStore } from '@/state/credential';
import {
  givenApi,
  mockedOpenrouter,
  renderScreen,
  resetApi,
  routerMock,
  setIsFocused,
  waitFor,
} from '@/testing/screen';
import { pinDateMidWeek } from '@/testing/midWeekDate';

function sentBodies(): Record<string, unknown>[] {
  return (mockedOpenrouter.queryAnalytics as jest.Mock).mock.calls.map(
    (call) => call[0] as Record<string, unknown>
  );
}

// Waits for the request carrying `dimension`; the four queries land in separate ticks.
async function givenQueryFor(dimension: string): Promise<Record<string, unknown>> {
  return waitFor(
    () => {
      const match = sentBodies().find((b) =>
        (b.dimensions as string[] | undefined)?.includes(dimension)
      );
      if (!match) throw new Error(`no query yet for dimension "${dimension}"`);
      return match;
    },
    { timeout: 5_000 }
  );
}

// Fresh object per call so tests cannot mutate each other's fixture.
const emptyResponse = () => ({
  data: { data: [], metadata: { query_time_ms: 1, row_count: 0, truncated: false } },
});

interface AnalyticsBodyShape {
  dimensions?: string[];
  metrics?: string[];
  timeRange?: { start: string };
}

// Mock returns only requested columns, like the real engine.
function projectRow(
  row: Record<string, unknown>,
  body: AnalyticsBodyShape
): Record<string, unknown> {
  const dimensions = body.dimensions ?? [];
  const keep = new Set<string>([...(body.metrics ?? []), ...dimensions]);
  const projected: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    const isDimensionLabel = dimensions.some((dimension) => key === `${dimension}_label`);
    if (
      keep.has(key) ||
      isDimensionLabel ||
      key.startsWith('date__') ||
      key.startsWith('created_at__')
    ) {
      projected[key] = value;
    }
  }
  return projected;
}

// Answers each query by its dimension so tests can stage distinct row sets.
function givenRowsByDimension(
  rowsByDimension: Record<string, Record<string, unknown>[]>,
  trendRows: Record<string, unknown>[] = [],
  options: {
    truncatedModel?: boolean;
    truncatedSeries?: boolean;
    truncatedProvider?: boolean;
    truncatedKey?: boolean;
  } = {}
) {
  (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
    async (body: AnalyticsBodyShape) => {
      if (!body.dimensions) {
        return {
          data: {
            data: trendRows.map((row) =>
              projectRow({ date__day: body.timeRange!.start, ...row }, body)
            ),
            metadata: {
              query_time_ms: 1,
              row_count: trendRows.length,
              truncated: options.truncatedSeries ?? false,
            },
          },
        };
      }
      const dimension = body.dimensions[0] ?? '';
      const rows = rowsByDimension[dimension] ?? [];
      return {
        data: {
          data: rows.map((row) => projectRow(row, body)),
          metadata: {
            query_time_ms: 1,
            row_count: rows.length,
            truncated:
              dimension === 'model'
                ? (options.truncatedModel ?? false)
                : dimension === 'provider'
                  ? (options.truncatedProvider ?? false)
                  : dimension === 'api_key_id'
                    ? (options.truncatedKey ?? false)
                    : false,
          },
        },
      };
    }
  );
}

function refreshControlOf() {
  const root = screen.getByTestId('usage-screen');
  return (
    root.props as {
      refreshControl?: { props: { onRefresh?: () => void; refreshing?: boolean } };
    }
  ).refreshControl;
}

function textsOf(pattern: RegExp): string[] {
  return screen
    .getAllByText(pattern)
    .map((node) => node.props.children as string)
    .filter((child): child is string => typeof child === 'string');
}

// Every visible string and accessibility label in the rendered tree.
function collectVisibleStrings(node: unknown, out: string[]): void {
  if (typeof node === 'string') {
    out.push(node);
    return;
  }
  if (Array.isArray(node)) {
    node.forEach((child) => collectVisibleStrings(child, out));
    return;
  }
  if (node !== null && typeof node === 'object') {
    const record = node as { props?: { accessibilityLabel?: unknown }; children?: unknown };
    if (typeof record.props?.accessibilityLabel === 'string') {
      out.push(record.props.accessibilityLabel);
    }
    collectVisibleStrings(record.children, out);
  }
}

const flattenText = (value: unknown): string =>
  typeof value === 'string' ? value : Array.isArray(value) ? value.map(flattenText).join('') : '';

function metaWithMetrics(
  metrics: string[],
  options: { dimensions?: string[]; granularities?: string[] } = {}
) {
  return {
    metrics: metrics.map((name) => ({ name })),
    dimensions: (options.dimensions ?? ['model', 'provider', 'api_key_id']).map((name) => ({
      name,
    })),
    granularities: (options.granularities ?? ['day', 'hour', 'week']).map((name) => ({ name })),
    operators: [],
  };
}

beforeEach(() => {
  resetApi();

  useAnalyticsRangeStore.setState({ overviewRange: '7d', usageRange: '30d' });
  givenApi({
    queryAnalytics: emptyResponse(),
    fetchAnalyticsMeta: metaWithMetrics([
      'total_usage',
      'request_count',
      'tokens_total',
      'tokens_prompt',
      'tokens_completion',
      'reasoning_tokens',
      'avg_latency',
    ]),
  });
});

describe('a connected management key', () => {
  it('asks for the trend bucketed, so the chart has a time axis', async () => {
    await renderScreen(<UsageScreen />);

    const series = await waitFor(
      () => {
        const match = sentBodies().find((body) => !body.dimensions);
        if (!match) throw new Error('no trend query yet');
        return match;
      },
      { timeout: 5_000 }
    );
    expect(series.granularity).toBe('day');
  });

  it('asks for the model ranking without a granularity', async () => {
    await renderScreen(<UsageScreen />);
    const byModel = await givenQueryFor('model');
    expect(byModel.granularity).toBeUndefined();
  });

  it('asks for the per-key breakdown by the dimension the API knows', async () => {
    await renderScreen(<UsageScreen />);
    await givenQueryFor('api_key_id');
    expect(
      sentBodies().some((b) => (b.dimensions as string[] | undefined)?.includes('api_key'))
    ).toBe(false);
  });

  it('does not send a group_limit on a ranking query', async () => {
    await renderScreen(<UsageScreen />);
    const byModel = await givenQueryFor('model');

    expect(byModel.groupLimit).toBeUndefined();
    expect(byModel.limit).toBe(200);
  });

  it('asks for the provider and per-key rankings without a granularity, ordered by spend', async () => {
    await renderScreen(<UsageScreen />);
    const byProvider = await givenQueryFor('provider');
    const byKey = await givenQueryFor('api_key_id');
    for (const body of [byProvider, byKey]) {
      expect(body.granularity).toBeUndefined();
      expect(body.groupLimit).toBeUndefined();
      expect(body.limit).toBe(100);
      expect(body.orderBy).toEqual({ field: 'total_usage', direction: 'desc' });
    }
  });
});

describe('the empty verdict is a claim about the data, not about the request', () => {
  function givenTrendRows(rows: Record<string, unknown>[]) {
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
      async (body: AnalyticsBodyShape) => {
        if (!body.dimensions) {
          return {
            data: {
              data: rows.map((row) =>
                projectRow({ date__day: body.timeRange!.start, ...row }, body)
              ),
              metadata: { query_time_ms: 1, row_count: rows.length, truncated: false },
            },
          };
        }
        return emptyResponse();
      }
    );
  }

  it("uses §7.2's sentence for a window with requests that cost nothing", async () => {
    givenTrendRows([{ total_usage: 0, request_count: 5 }]);

    await renderScreen(<UsageScreen />);

    await waitFor(() => expect(screen.getByText('All requests free in this window')).toBeTruthy());
    expect(screen.queryByText('No spend recorded in this period.')).toBeNull();
    expect(screen.queryByText('No requests in this period.')).toBeNull();

    expect(screen.getByText('All usage free in this window')).toBeTruthy();
    expect(screen.getAllByText('5').length).toBeGreaterThan(0);

    const showRequests = screen.getByText('Show requests');
    await fireEvent.press(showRequests);
    await waitFor(() => expect(screen.queryByText('All requests free in this window')).toBeNull());
  });

  it('dashes the free-spend hero tokens when the token pair is half-reported', async () => {
    givenTrendRows([{ total_usage: 0, request_count: 5, tokens_prompt: 5_000 }]);

    await renderScreen(<UsageScreen />);

    await waitFor(() => expect(screen.getByText('All usage free in this window')).toBeTruthy());
    expect(screen.getByText('Tokens not reported')).toBeTruthy();
    expect(screen.queryByText('5K')).toBeNull();
  });

  it('does not call a BYOK-only window free', async () => {
    givenApi({
      fetchAnalyticsMeta: metaWithMetrics([
        'total_usage',
        'request_count',
        'tokens_total',
        'tokens_prompt',
        'tokens_completion',
        'reasoning_tokens',
        'byok_usage',
        'avg_latency',
      ]),
    });
    givenTrendRows([
      {
        total_usage: 0,
        byok_usage: 25,
        request_count: 5,
        tokens_prompt: 100,
        tokens_completion: 50,
      },
    ]);

    await renderScreen(<UsageScreen />);

    await waitFor(() => expect(screen.getAllByText('$0.00').length).toBeGreaterThan(0));
    expect(screen.queryByText('All usage free in this window')).toBeNull();
    expect(screen.queryByText('All requests free in this window')).toBeNull();
  });

  it('moves focus to the chart and announces when Show requests remedies the metric', async () => {
    const focusSpy = jest
      .spyOn(AccessibilityInfo, 'setAccessibilityFocus')
      .mockImplementation(() => {});
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      givenTrendRows([{ total_usage: 0, request_count: 5 }]);
      await renderScreen(<UsageScreen />);
      await waitFor(() =>
        expect(screen.getByText('All requests free in this window')).toBeTruthy()
      );

      announceSpy.mockClear();
      await fireEvent.press(screen.getByText('Show requests'));
      await waitFor(() =>
        expect(screen.queryByText('All requests free in this window')).toBeNull()
      );
      await waitFor(() => expect(focusSpy).toHaveBeenCalled());

      expect(announceSpy.mock.calls.map((call) => call[0])).toEqual(['Now showing requests']);
    } finally {
      focusSpy.mockRestore();
      announceSpy.mockRestore();
    }
  });

  it('reports a failed read as a failure, not as a measurement of nothing', async () => {
    const failure = new ApiError({
      kind: 'server',
      message: 'OpenRouter returned a server error.',
    });
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
      async (body: { dimensions?: string[] }) => {
        if (!body.dimensions) throw failure;
        return emptyResponse();
      }
    );

    await renderScreen(<UsageScreen />);

    await waitFor(() =>
      expect(screen.getByText('OpenRouter returned a server error.')).toBeTruthy()
    );
    expect(screen.queryByText(/data in this range/)).toBeNull();
    expect(screen.queryByText('No spend recorded in this period.')).toBeNull();
  });

  it('dashes a latency figure that has no weights to average', async () => {
    givenApi({
      fetchAnalyticsMeta: metaWithMetrics(['total_usage', 'avg_latency'], {
        dimensions: ['model'],
        granularities: ['day'],
      }),
    });
    givenTrendRows([{ avg_latency: 1200 }]);

    await renderScreen(<UsageScreen />);
    await fireEvent.press(await screen.findByText('Latency'));

    await waitFor(() => expect(screen.getByLabelText(/^Latency: —,/)).toBeTruthy());
    expect(
      screen.getByText(/No request counts reported/, { includeHiddenElements: true })
    ).toBeTruthy();

    expect(
      screen.getByLabelText(
        'Latency: —, No request counts reported, so a weighted average cannot be computed.'
      )
    ).toBeTruthy();
  });

  it('keeps the latency caveat in the accessibility tree when latency is unavailable', async () => {
    givenTrendRows([{ total_usage: 5, request_count: 10, avg_latency: 1200 }]);
    await renderScreen(<UsageScreen />);
    await waitFor(() => expect(screen.getByText('$5.00')).toBeTruthy());
    const explain = screen.getByText(
      'OpenRouter credits plus estimated BYOK provider cost where used, across every model and provider in this range, in USD.',
      { includeHiddenElements: true }
    );
    expect(explain.props.accessibilityElementsHidden).toBe(true);
    expect(
      screen.getByLabelText(
        'Spend: $5.00, OpenRouter credits plus estimated BYOK provider cost where used, across every model and provider in this range, in USD.'
      )
    ).toBeTruthy();

    const spendOverline = screen
      .getAllByText('Spend', { includeHiddenElements: true })
      .find((node) => node.props.accessibilityElementsHidden === true);
    expect(spendOverline).toBeTruthy();

    await fireEvent.press(screen.getByText('90D'));
    await fireEvent.press(await screen.findByText('Latency'));
    const caveat = await screen.findByText(/only reports latency for windows of 31 days or less/, {
      includeHiddenElements: true,
    });
    expect(caveat.props.accessibilityElementsHidden).toBe(true);

    expect(
      screen.getByLabelText(
        'Latency: —, OpenRouter only reports latency for windows of 31 days or less, so it is not fetched over 90 days.'
      )
    ).toBeTruthy();
  });

  it('names the no-row cause in the headline when a metric column was picked but no row carried it', async () => {
    givenTrendRows([{ total_usage: 5, request_count: 10 }]);
    await renderScreen(<UsageScreen />);
    await fireEvent.press(await screen.findByText('Latency'));

    await waitFor(() =>
      expect(
        screen.getByLabelText('Latency: —, This account reported no latency in this range.')
      ).toBeTruthy()
    );
    const caption = screen.getByText('This account reported no latency in this range.', {
      includeHiddenElements: true,
    });
    expect(caption.props.accessibilityElementsHidden).toBe(true);
  });

  it('names the column-absent cause in the headline when meta does not advertise the metric', async () => {
    givenApi({
      fetchAnalyticsMeta: metaWithMetrics([
        'total_usage',
        'request_count',
        'tokens_total',
        'tokens_prompt',
        'tokens_completion',
        'reasoning_tokens',
      ]),
    });
    givenTrendRows([{ total_usage: 5, request_count: 10 }]);
    await renderScreen(<UsageScreen />);
    await fireEvent.press(await screen.findByText('Latency'));

    await waitFor(() =>
      expect(
        screen.getByLabelText('Latency: —, This account does not report this metric.')
      ).toBeTruthy()
    );
    expect(
      screen.getByText('This account does not report this metric.', {
        includeHiddenElements: true,
      })
    ).toBeTruthy();
  });

  it('keeps credits-charged wording when meta forces the cost fallback column', async () => {
    givenApi({
      fetchAnalyticsMeta: metaWithMetrics([
        'cost',
        'request_count',
        'tokens_total',
        'tokens_prompt',
        'tokens_completion',
        'reasoning_tokens',
        'avg_latency',
      ]),
    });
    givenTrendRows([{ cost: 5, request_count: 10, tokens_prompt: 100, tokens_completion: 50 }]);
    await renderScreen(<UsageScreen />);

    await waitFor(() => expect(screen.getByText('$5.00')).toBeTruthy());
    expect(
      screen.getByLabelText(
        'Spend: $5.00, Credits charged across every model and provider in this range, in USD.'
      )
    ).toBeTruthy();
    expect(
      screen.getByText('Credits charged across every model and provider in this range, in USD.', {
        includeHiddenElements: true,
      })
    ).toBeTruthy();
    expect(screen.queryByText(/estimated BYOK/, { includeHiddenElements: true })).toBeNull();
  });

  it('labels each loading region distinctly instead of five identical Loading stops', async () => {
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
      () => new Promise<never>(() => undefined)
    );
    await renderScreen(<UsageScreen />);

    await waitFor(() => expect(screen.getByLabelText('Loading spend over time')).toBeTruthy());
    expect(screen.getByLabelText('Loading spend split')).toBeTruthy();
    expect(screen.getByLabelText('Loading top models')).toBeTruthy();
    expect(screen.getByLabelText('Loading providers')).toBeTruthy();
    expect(screen.getByLabelText('Loading top keys')).toBeTruthy();
    expect(screen.queryAllByLabelText('Loading')).toHaveLength(0);
  });
});

describe('the screen header', () => {
  it('opens with a header-role title and exactly one freshness line', async () => {
    await renderScreen(<UsageScreen />);

    const freshnessButtons = () =>
      screen
        .getAllByRole('button')
        .filter((node) => node.props.accessibilityHint === 'Show the exact time');
    await waitFor(() => expect(freshnessButtons()).toHaveLength(1));
    const title = screen.getByText('Usage');
    expect(title.props.accessibilityRole).toBe('header');

    expect(freshnessButtons()).toHaveLength(1);
    expect(screen.queryByText(/buckets/)).toBeNull();
    expect(screen.queryByText(/total across/)).toBeNull();
  });

  it('renders no per-request card before the series has answered', async () => {
    await renderScreen(<UsageScreen />);
    await waitFor(() => expect(screen.getByText('No spend data in this range')).toBeTruthy());
    expect(screen.queryByText('Per-request shape')).toBeNull();

    expect(
      screen.getByText('This account reported no spend in this range, or did not report it at all.')
    ).toBeTruthy();
    expect(screen.queryByText(/That is a measurement, not a zero/)).toBeNull();
  });
});

describe('zero-spend rankings', () => {
  it('orders by tokens/requests, names the metric, and shows no 0% share', async () => {
    const modelRows = [
      {
        model: 'vendor0/model-0',
        total_usage: 0,
        request_count: 9,
        tokens_prompt: 100,
        tokens_completion: 0,
      },
      {
        model: 'vendor9/model-9',
        total_usage: 0,
        request_count: 1,
        tokens_prompt: 90_000,
        tokens_completion: 0,
      },
      {
        model: 'vendor3/model-3',
        total_usage: 0,
        request_count: 2,
        tokens_prompt: 30_000,
        tokens_completion: 0,
      },
      ...Array.from({ length: 7 }, (_, i) => ({
        model: `filler${i}/model-f${i}`,
        total_usage: 0,
        request_count: 1,
        tokens_prompt: 10 + i,
        tokens_completion: 0,
      })),
    ];
    givenRowsByDimension(
      {
        model: modelRows,
        provider: [
          {
            provider: 'SmallProvider',
            total_usage: 0,
            request_count: 2,
            tokens_prompt: 10,
            tokens_completion: 0,
          },
          {
            provider: 'ScaleDown',
            total_usage: 0,
            request_count: 300,
            tokens_prompt: 5_000,
            tokens_completion: 0,
          },
        ],
        api_key_id: [
          {
            api_key_id: 'key-id-small',
            api_key_id_label: 'key-small',
            total_usage: 0,
            request_count: 4,
          },
          {
            api_key_id: 'key-id-big',
            api_key_id_label: 'key-big',
            total_usage: 0,
            request_count: 26_389,
          },
        ],
      },
      [{ total_usage: 0, request_count: 26_393, tokens_prompt: 5_110_000, tokens_completion: 0 }]
    );

    await renderScreen(<UsageScreen />);

    await waitFor(() => {
      expect(screen.getByText('Spend by model')).toBeTruthy();
      expect(screen.getAllByText('All $0 · ranked by tokens').length).toBeGreaterThanOrEqual(1);
    });
    expect(screen.getByText('Spend by provider')).toBeTruthy();
    expect(screen.getByText('Spend by API key')).toBeTruthy();
    expect(screen.getByText('All $0 · ranked by requests')).toBeTruthy();
    expect(screen.getByText('Cost share by model')).toBeTruthy();
    expect(screen.queryByText('Cost share by model — all $0')).toBeNull();

    const modelOrder = textsOf(/\/model-[\df]+\b/);
    expect(modelOrder[0]).toContain('model-9');
    expect(modelOrder[1]).toContain('model-3');

    const providerOrder = textsOf(/Provider|ScaleDown/);
    expect(providerOrder.indexOf('ScaleDown')).toBeLessThan(providerOrder.indexOf('SmallProvider'));

    const keyOrder = textsOf(/key-(big|small)/);
    expect(keyOrder[0]).toBe('key-big');

    expect(screen.queryByText(/0%/)).toBeNull();
    expect(screen.queryByText('total')).toBeNull();
    expect(screen.getAllByText(/All usage free in this window/).length).toBeGreaterThan(0);
    expect(screen.getByText('Other · 2 more')).toBeTruthy();

    const grouped = screen.getByLabelText(/Other · 2 more/);
    expect(grouped.props.accessibilityRole).not.toBe('button');

    expect(screen.getByText('Free in this window.')).toBeTruthy();
  });
});

describe('the donut', () => {
  it('labels its slices with a legend and the centre reads as the total', async () => {
    givenRowsByDimension(
      {
        model: [
          { model: 'openai/gpt-5', total_usage: 6, request_count: 60, tokens_prompt: 600 },
          { model: 'anthropic/claude', total_usage: 4, request_count: 40, tokens_prompt: 400 },
        ],
      },
      [
        {
          total_usage: 10,
          request_count: 100,
          tokens_prompt: 1_000,
          tokens_completion: 500,
          reasoning_tokens: 10,
        },
      ]
    );

    await renderScreen(<UsageScreen />);

    await waitFor(() =>
      expect(screen.getAllByText('openai/gpt-5').length).toBeGreaterThanOrEqual(2)
    );
    expect(screen.getByText('total')).toBeTruthy();
    expect(screen.getAllByText('60.0%').length).toBeGreaterThan(0);
  });

  it('labels a capped centre as a partial total, with the note at the donut', async () => {
    givenRowsByDimension(
      {
        model: [
          { model: 'openai/gpt-5', total_usage: 6, request_count: 60, tokens_prompt: 600 },
          { model: 'anthropic/claude', total_usage: 4, request_count: 40, tokens_prompt: 400 },
        ],
      },
      [
        {
          total_usage: 10,
          request_count: 100,
          tokens_prompt: 1_000,
          tokens_completion: 500,
          reasoning_tokens: 10,
        },
      ],
      { truncatedModel: true }
    );

    await renderScreen(<UsageScreen />);

    await waitFor(() =>
      expect(screen.getAllByText('openai/gpt-5').length).toBeGreaterThanOrEqual(2)
    );
    expect(screen.getByText('partial total')).toBeTruthy();
    expect(screen.queryByText('total')).toBeNull();
    expect(screen.getByText('Partial total')).toBeTruthy();
    expect(screen.getByText(/centre figure excludes smaller models/)).toBeTruthy();
  });

  it('scopes the empty donut to this window, not to the account history', async () => {
    await renderScreen(<UsageScreen />);

    await waitFor(() =>
      expect(
        screen.getByText(
          'No model spend was recorded in this range, so there is nothing to split by model.'
        )
      ).toBeTruthy()
    );
    expect(screen.queryByText(/Once this account bills a request/)).toBeNull();
  });
});

describe('total first-load failure', () => {
  it('shows one screen-level Try again instead of an ErrorState per section', async () => {
    const failure = new ApiError({
      kind: 'server',
      message: 'OpenRouter returned a server error.',
    });
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(async () => {
      throw failure;
    });

    await renderScreen(<UsageScreen />);

    await waitFor(() =>
      expect(screen.getAllByText('OpenRouter returned a server error.')).toHaveLength(1)
    );
    expect(screen.getAllByText('Try again')).toHaveLength(1);
  });
});

describe('switching ranges', () => {
  it('keeps the previous window labelled while the new one loads', async () => {
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    givenRowsByDimension({}, [
      { total_usage: 5, request_count: 10, tokens_prompt: 100, tokens_completion: 50 },
    ]);
    await renderScreen(<UsageScreen />);
    await waitFor(() => expect(screen.getByText('$5.00')).toBeTruthy());

    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
      () => new Promise<never>(() => undefined)
    );
    await fireEvent.press(screen.getByText('7D'));

    await waitFor(
      () => {
        expect(
          screen.getAllByText(/previous window/i, { includeHiddenElements: true }).length
        ).toBeGreaterThan(0);

        expect(screen.getByText('$5.00')).toBeTruthy();
      },
      { timeout: 5_000 }
    );

    const captionTexts = screen
      .getAllByText(/peak \$5\.00/)
      .map((node) => flattenText(node.props.children));
    const previousStartLabel = formatBucketLabel(buildTimeRange('30d').start, 'day');
    const newStartLabel = formatBucketLabel(buildTimeRange('7d').start, 'day');
    expect(captionTexts.some((text) => text.includes(previousStartLabel))).toBe(true);
    expect(captionTexts.every((text) => !text.includes(newStartLabel))).toBe(true);

    expect(announceSpy).toHaveBeenCalledWith('Showing previous window while the new range loads');

    expect(screen.getAllByLabelText(/, Previous window/)).toHaveLength(6);
    expect(screen.queryByText('Showing previous window')).toBeNull();
    expect(
      screen.getByText('Spend · previous window', { includeHiddenElements: true })
    ).toBeTruthy();
    expect(screen.getByLabelText(/Spend: \$5\.00, .*showing previous window/)).toBeTruthy();
  });
});

describe('the rolling window', () => {
  const trendEnds = (): string[] =>
    sentBodies()
      .filter((body) => !body.dimensions)
      .map((body) => (body.timeRange as { end: string }).end);

  it('rolls the 30d window at UTC midnight instead of polling the frozen one', async () => {
    jest.useFakeTimers();
    try {
      jest.setSystemTime(new Date('2026-01-08T23:59:30.000Z'));
      await renderScreen(<UsageScreen />);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(trendEnds()).toContain('2026-01-08T00:00:00Z');

      await act(async () => {
        jest.advanceTimersByTime(30_000);
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });

      expect(trendEnds()).toContain('2026-01-09T00:00:00Z');
      expect(trendEnds().at(-1)).toBe('2026-01-09T00:00:00Z');
    } finally {
      jest.useRealTimers();
    }
  });

  it('rolls the 24h window across the hour', async () => {
    jest.useFakeTimers();
    try {
      useAnalyticsRangeStore.setState({ usageRange: '24h' });
      jest.setSystemTime(new Date('2026-01-08T10:59:30.000Z'));
      await renderScreen(<UsageScreen />);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(trendEnds()).toContain('2026-01-08T10:00:00Z');

      await act(async () => {
        jest.advanceTimersByTime(30_000);
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });

      expect(trendEnds()).toContain('2026-01-08T11:00:00Z');
      expect(trendEnds().at(-1)).toBe('2026-01-08T11:00:00Z');
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('the empty chart', () => {
  it('offers View wider range, stepping the shared range up', async () => {
    givenRowsByDimension({}, [
      { total_usage: 0, request_count: 0, tokens_prompt: 0, tokens_completion: 0 },
    ]);
    await renderScreen(<UsageScreen />);

    await waitFor(() => expect(screen.getByText('View wider range')).toBeTruthy());
    await fireEvent.press(screen.getByText('View wider range'));
    await waitFor(() => expect(useAnalyticsRangeStore.getState().usageRange).toBe('90d'));
  });

  it('is text-only at the widest range', async () => {
    useAnalyticsRangeStore.setState({ usageRange: '90d' });
    givenRowsByDimension({}, [
      { total_usage: 0, request_count: 0, tokens_prompt: 0, tokens_completion: 0 },
    ]);
    await renderScreen(<UsageScreen />);

    await waitFor(() => expect(screen.getByText('No spend recorded in this period.')).toBeTruthy());
    expect(screen.queryByText('View wider range')).toBeNull();

    expect(screen.queryByText(/widen the range/)).toBeNull();
  });
});

describe('the warm-tick burst is staggered behind the primary series', () => {
  const dimensionIndex = (bodies: Record<string, unknown>[], dimension: string): number =>
    bodies.findIndex((b) => (b.dimensions as string[] | undefined)?.includes(dimension));

  it('fires the series first and holds every breakdown until it settles', async () => {
    let resolveSeries: (value: unknown) => void = () => undefined;
    const seriesPending = new Promise<unknown>((resolve) => {
      resolveSeries = resolve;
    });
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
      async (body: { dimensions?: string[] }) => {
        if (!body.dimensions) return seriesPending;
        return emptyResponse();
      }
    );

    await renderScreen(<UsageScreen />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const beforeSettle = sentBodies();

    expect(beforeSettle.some((b) => !b.dimensions)).toBe(true);

    expect(dimensionIndex(beforeSettle, 'model')).toBe(-1);
    expect(dimensionIndex(beforeSettle, 'provider')).toBe(-1);
    expect(dimensionIndex(beforeSettle, 'api_key_id')).toBe(-1);

    resolveSeries(emptyResponse());

    await waitFor(() => {
      const bodies = sentBodies();
      expect(dimensionIndex(bodies, 'model')).toBeGreaterThan(-1);
      expect(dimensionIndex(bodies, 'provider')).toBeGreaterThan(-1);
      expect(dimensionIndex(bodies, 'api_key_id')).toBeGreaterThan(-1);
    });

    const bodies = sentBodies();
    const seriesIndex = bodies.findIndex((b) => !b.dimensions);
    expect(seriesIndex).toBeLessThan(dimensionIndex(bodies, 'model'));
    expect(seriesIndex).toBeLessThan(dimensionIndex(bodies, 'provider'));
    expect(seriesIndex).toBeLessThan(dimensionIndex(bodies, 'api_key_id'));
  });

  it('releases the breakdowns when the series fails rather than stranding them behind it', async () => {
    const failure = new ApiError({
      kind: 'server',
      message: 'OpenRouter returned a server error.',
    });
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
      async (body: { dimensions?: string[] }) => {
        if (!body.dimensions) throw failure;
        return emptyResponse();
      }
    );

    await renderScreen(<UsageScreen />);

    await waitFor(() => {
      const bodies = sentBodies();
      expect(dimensionIndex(bodies, 'model')).toBeGreaterThan(-1);
      expect(dimensionIndex(bodies, 'provider')).toBeGreaterThan(-1);
      expect(dimensionIndex(bodies, 'api_key_id')).toBeGreaterThan(-1);
    });

    await waitFor(() =>
      expect(screen.getByText('OpenRouter returned a server error.')).toBeTruthy()
    );
  });

  it('releases the breakdowns after the bounded 3s fallback when the series never settles', async () => {
    jest.useFakeTimers();
    try {
      (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
        async (body: { dimensions?: string[] }) => {
          if (!body.dimensions) return new Promise<unknown>(() => undefined);
          return emptyResponse();
        }
      );

      await renderScreen(<UsageScreen />);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(sentBodies().some((b) => !b.dimensions)).toBe(true);
      expect(dimensionIndex(sentBodies(), 'model')).toBe(-1);

      await act(async () => {
        jest.advanceTimersByTime(2_900);
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(dimensionIndex(sentBodies(), 'model')).toBe(-1);

      await act(async () => {
        jest.advanceTimersByTime(200);
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(dimensionIndex(sentBodies(), 'model')).toBeGreaterThan(-1);
      expect(dimensionIndex(sentBodies(), 'provider')).toBeGreaterThan(-1);
      expect(dimensionIndex(sentBodies(), 'api_key_id')).toBeGreaterThan(-1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('re-arms the secondary latch on a stale tab return, then releases after the hero settles', async () => {
    jest.useFakeTimers();
    try {
      jest.setSystemTime(new Date('2026-01-08T10:00:00.000Z'));
      let releaseHero: () => void = () => undefined;

      let hangHero = false;
      (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
        async (body: AnalyticsBodyShape) => {
          if (body.dimensions) return emptyResponse();
          const rows = [
            projectRow(
              {
                date__day: body.timeRange!.start,
                total_usage: 5,
                request_count: 10,
                tokens_prompt: 100,
                tokens_completion: 50,
              },
              body
            ),
          ];
          const respond = (data: Record<string, unknown>[]) => ({
            data: {
              data,
              metadata: { query_time_ms: 1, row_count: data.length, truncated: false },
            },
          });
          if (!hangHero) return respond(rows);

          const settled = await new Promise<Record<string, unknown>[]>((resolve) => {
            releaseHero = () => resolve(rows);
          });
          return respond(settled);
        }
      );
      const breakdownCalls = () => sentBodies().filter((b) => b.dimensions).length;

      await renderScreen(<UsageScreen />);

      const flushUntil = async (done: () => boolean) => {
        for (let i = 0; i < 40 && !done(); i += 1) {
          await act(async () => {
            await jest.advanceTimersByTimeAsync(5);
          });
        }
      };
      await flushUntil(() => breakdownCalls() > 0);
      expect(breakdownCalls()).toBeGreaterThan(0);

      hangHero = true;
      jest.setSystemTime(new Date('2026-01-08T10:00:31.000Z'));
      const before = breakdownCalls();
      await act(async () => {
        setIsFocused(false);
      });
      await act(async () => {
        setIsFocused(true);
      });

      for (let i = 0; i < 10; i += 1) {
        await act(async () => {
          await jest.advanceTimersByTimeAsync(5);
        });
      }

      expect(breakdownCalls()).toBe(before);

      hangHero = false;
      releaseHero();
      await flushUntil(() => breakdownCalls() > before);
      expect(breakdownCalls()).toBeGreaterThan(before);

      const settled = breakdownCalls();
      await act(async () => {
        setIsFocused(false);
      });
      await act(async () => {
        setIsFocused(true);
      });
      for (let i = 0; i < 10; i += 1) {
        await act(async () => {
          await jest.advanceTimersByTimeAsync(5);
        });
      }
      expect(breakdownCalls()).toBe(settled);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('no key connected', () => {
  it('renders the shared NoKeyState with its single primary action', async () => {
    await renderScreen(<UsageScreen />, { tier: null });
    expect(screen.getByText('No account connected')).toBeTruthy();
    expect(
      screen.getByText('Connect a Management key to see spend, requests and tokens.')
    ).toBeTruthy();
    expect(screen.getByText('Connect a key')).toBeTruthy();
    expect(screen.getByText('Usage').props.accessibilityRole).toBe('header');
  });

  it('connects with management intent, because this tab is management-gated whole', async () => {
    await renderScreen(<UsageScreen />, { tier: null });
    await fireEvent.press(screen.getByText('Connect a key'));
    expect(routerMock.push).toHaveBeenCalledWith({
      pathname: '/connect',
      params: { intent: 'management' },
    });
  });

  it('re-arms the Connect single-entry latch after a blur→focus return', async () => {
    await renderScreen(<UsageScreen />, { tier: null });
    const action = await waitFor(() => screen.getByText('Connect a key'));
    (routerMock.push as jest.Mock).mockClear();

    await fireEvent.press(action);
    await fireEvent.press(action);
    expect(routerMock.push).toHaveBeenCalledTimes(1);

    await act(async () => {
      setIsFocused(false);
    });
    await act(async () => {
      setIsFocused(true);
    });

    const freshAction = await waitFor(() => screen.getByText('Connect a key'));
    await fireEvent.press(freshAction);
    expect(routerMock.push).toHaveBeenCalledTimes(2);
    expect(routerMock.push).toHaveBeenLastCalledWith({
      pathname: '/connect',
      params: { intent: 'management' },
    });
  });
});

describe('a regular key', () => {
  it('shows the gate and issues no analytics query at all', async () => {
    await renderScreen(<UsageScreen />, { tier: 'regular' });

    await waitFor(() => expect(screen.getByText('Create a Management key')).toBeTruthy());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockedOpenrouter.queryAnalytics).not.toHaveBeenCalled();
  });
});

describe('the credential-checking gate', () => {
  it('shows a retryable error, not an endless skeleton, when the first check fails', async () => {
    await renderScreen(<UsageScreen />, { tier: null });
    expect(screen.getByText('No account connected')).toBeTruthy();

    const failure = new ApiError({ kind: 'offline', message: 'You are offline.' });
    await act(async () => {
      useCredentialStore.setState({
        status: 'checking',
        profile: null,
        hydrated: true,
        error: failure,
      });
    });

    await waitFor(() => expect(screen.getByText('You are offline.')).toBeTruthy());
    expect(screen.queryByText('No account connected')).toBeNull();
    expect(screen.getByText('Try again')).toBeTruthy();
  });

  it('retries the probe once on Try again and drops a rapid second attempt', async () => {
    await renderScreen(<UsageScreen />, { tier: null });
    await act(async () => {
      useCredentialStore.setState({
        status: 'checking',
        profile: null,
        hydrated: true,

        isRevalidating: false,
        error: new ApiError({ kind: 'server', message: 'Could not reach OpenRouter.' }),
      });
    });
    await waitFor(() => expect(screen.getByText('Could not reach OpenRouter.')).toBeTruthy());

    const originalVerify = useCredentialStore.getState().verify;
    let resolveVerify: (value: 'failed') => void = () => {};
    const verifyPromise = new Promise<'failed'>((resolve) => {
      resolveVerify = resolve;
    });
    const verifyMock = jest.fn(() => verifyPromise);
    try {
      await act(async () => {
        useCredentialStore.setState({ verify: verifyMock as never });
      });
      await fireEvent.press(screen.getByText('Try again'));
      expect(verifyMock).toHaveBeenCalledTimes(1);

      refreshControlOf()?.props.onRefresh?.();
      await act(async () => {});
      expect(verifyMock).toHaveBeenCalledTimes(1);
    } finally {
      resolveVerify('failed');
      await act(async () => {});
      useCredentialStore.setState({ verify: originalVerify });
    }
  });

  it('does not re-probe inside a server Retry-After wait, by button or pull', async () => {
    await renderScreen(<UsageScreen />, { tier: null });
    const originalVerify = useCredentialStore.getState().verify;
    const verifyMock = jest.fn(async () => 'failed' as const);
    try {
      await act(async () => {
        useCredentialStore.setState({
          status: 'checking',
          profile: null,
          hydrated: true,
          isRevalidating: false,
          verify: verifyMock as never,
          error: new ApiError({
            kind: 'rate_limited',
            message: 'OpenRouter is rate limiting this key.',
            retryAfterUntil: Date.now() + 60_000,
          }),
        });
      });
      await waitFor(() => expect(screen.getByText(/Try again in/)).toBeTruthy());

      await fireEvent.press(screen.getByText(/Try again in/));
      refreshControlOf()?.props.onRefresh?.();
      await act(async () => {});
      expect(verifyMock).not.toHaveBeenCalled();
    } finally {
      useCredentialStore.setState({ verify: originalVerify, error: null });
    }
  });

  it('wires the clipboard-clear retry against the exported message constant', async () => {
    await renderScreen(<UsageScreen />, { tier: null });
    await waitFor(() => expect(screen.getByText('No account connected')).toBeTruthy());
    const original = useCredentialStore.getState().retryClipboardClear;
    const retryMock = jest.fn().mockResolvedValue(true);
    try {
      await act(async () => {
        useCredentialStore.setState({
          retryClipboardClear: retryMock,
          error: new ApiError({
            kind: 'unknown',
            message: CLIPBOARD_CLEAR_ERROR_MESSAGE,
            remedy: 'Copy something else to replace the stored key on the clipboard.',
            retryable: true,
          }),
        });
      });
      const retry = await waitFor(() => screen.getByText('Try clearing the clipboard again'));
      await fireEvent.press(retry);
      await waitFor(() => expect(retryMock).toHaveBeenCalledTimes(1));
    } finally {
      useCredentialStore.setState({ retryClipboardClear: original, error: null });
    }
  });

  it('does not claim no account is connected while a check is in flight with a stored profile', async () => {
    await renderScreen(<UsageScreen />, { tier: null });
    await act(async () => {
      useCredentialStore.setState({
        status: 'checking',
        profile: { label: 'sk-or-v1-test…test', tier: 'management', userId: 'user_1' },
        hydrated: true,
        error: null,
      });
    });

    await waitFor(() => expect(screen.getByText('Usage')).toBeTruthy());

    expect(screen.getByLabelText('Loading usage')).toBeTruthy();
    expect(screen.queryByLabelText('Loading keys')).toBeNull();
    expect(screen.queryByText('No account connected')).toBeNull();
    expect(screen.queryByText('That key was rejected')).toBeNull();
    expect(screen.queryByText('Connect a key')).toBeNull();
  });
});

describe('pull-to-refresh', () => {
  it('releases the latch while offline instead of spinning forever', async () => {
    givenRowsByDimension({}, [
      { total_usage: 5, request_count: 10, tokens_prompt: 100, tokens_completion: 50 },
    ]);
    await renderScreen(<UsageScreen />);
    await waitFor(() => expect(screen.getByText('$5.00')).toBeTruthy());

    onlineManager.setOnline(false);
    try {
      refreshControlOf()?.props.onRefresh?.();
      await waitFor(() => expect(refreshControlOf()?.props.refreshing).toBe(false));
    } finally {
      onlineManager.setOnline(true);
    }
    await act(async () => {});
  });

  it('refetches analytics meta on pull, so a transient meta failure can recover', async () => {
    await renderScreen(<UsageScreen />);
    await waitFor(() => expect(screen.getByText('Usage')).toBeTruthy());
    await act(async () => {});
    (mockedOpenrouter.fetchAnalyticsMeta as jest.Mock).mockClear();

    refreshControlOf()?.props.onRefresh?.();
    await waitFor(() => expect(mockedOpenrouter.fetchAnalyticsMeta).toHaveBeenCalled());
  });
});

describe('refund (negative) windows', () => {
  it('does not label an all-negative window all-$0/free, and reads negative cost per request as a net credit', async () => {
    givenRowsByDimension(
      {
        model: [
          { model: 'vendor/a', total_usage: -5, request_count: 10, tokens_prompt: 1_000 },
          { model: 'vendor/b', total_usage: -1, request_count: 1, tokens_prompt: 10 },
        ],
      },
      [{ total_usage: -6, request_count: 11, tokens_prompt: 1_010, tokens_completion: 10 }]
    );

    await renderScreen(<UsageScreen />);

    await waitFor(() =>
      expect(screen.getByText('No positive spend to split by model')).toBeTruthy()
    );
    expect(screen.getByText('Negative values are excluded from the ring.')).toBeTruthy();

    expect(screen.queryByText(/All \$0 · ranked by/)).toBeNull();
    expect(
      screen.queryByText('All usage free in this window — no spend to split by model.')
    ).toBeNull();
    expect(screen.queryByText(/all \$0/i)).toBeNull();

    expect(screen.getByText('Net credit in this window — refunds outweigh charges.')).toBeTruthy();
  });

  it('reads a net-zero window as no net spend, not a fraction of a cent', async () => {
    givenRowsByDimension({}, [
      { total_usage: 0.05, request_count: 5, tokens_prompt: 100, tokens_completion: 50 },
      { total_usage: -0.05, request_count: 5, tokens_prompt: 100, tokens_completion: 50 },
    ]);

    await renderScreen(<UsageScreen />);

    await waitFor(() => expect(screen.getByText('Per-request shape')).toBeTruthy());
    expect(screen.getByText('No net spend in this window.')).toBeTruthy();
    expect(screen.queryByText(/fraction of a cent/)).toBeNull();
    expect(screen.queryByText('Free in this window.')).toBeNull();
  });

  it('discloses donut exclusions visibly when negatives sit beside positive spend', async () => {
    givenRowsByDimension(
      {
        model: [
          { model: 'vendor/a', total_usage: 10, request_count: 10, tokens_prompt: 1_000 },
          { model: 'vendor/b', total_usage: -5, request_count: 1, tokens_prompt: 10 },
        ],
      },
      [{ total_usage: 5, request_count: 11, tokens_prompt: 1_010, tokens_completion: 10 }]
    );

    await renderScreen(<UsageScreen />);

    await waitFor(() =>
      expect(
        screen.getByText('Negative values are excluded from the ring and centre total.')
      ).toBeTruthy()
    );
    expect(screen.getByText('total')).toBeTruthy();
  });
});

describe('per-request insight readings name the cause the data supports', () => {
  it('says reasoning was not reported when completion tokens exist but the column is absent', async () => {
    givenRowsByDimension({}, [
      { total_usage: 1, request_count: 10, tokens_prompt: 100, tokens_completion: 50 },
    ]);

    await renderScreen(<UsageScreen />);

    await waitFor(() => expect(screen.getByText('Per-request shape')).toBeTruthy());
    expect(screen.getByText('Reasoning tokens were not reported for this range.')).toBeTruthy();
    expect(screen.queryByText(/No completion tokens, so there is no reasoning/)).toBeNull();
  });

  it('says completion tokens were not reported when the column is absent, not that there were none', async () => {
    givenRowsByDimension({}, [{ total_usage: 1, request_count: 10, tokens_prompt: 100 }]);

    await renderScreen(<UsageScreen />);

    await waitFor(() => expect(screen.getByText('Per-request shape')).toBeTruthy());
    expect(screen.getByText('Completion tokens were not reported for this range.')).toBeTruthy();
    expect(screen.queryByText(/No completion tokens, so there is no reasoning/)).toBeNull();
  });

  it('says no request count was reported when the request column is absent, not that there were no requests', async () => {
    givenRowsByDimension({}, [{ total_usage: 1, tokens_prompt: 100, tokens_completion: 50 }]);

    await renderScreen(<UsageScreen />);

    await waitFor(() => expect(screen.getByText('Per-request shape')).toBeTruthy());
    expect(
      screen.getByText(
        'No request count was reported for this range, so there is no average to divide.'
      )
    ).toBeTruthy();
    expect(screen.getByText('No request count was reported for this range.')).toBeTruthy();
  });
});

describe('the per-key breakdown never exposes a raw key hash', () => {
  it('masks a 64-hex analytics id in the label and its accessibility text', async () => {
    const hash = '0123456789abcdef'.repeat(4);
    givenRowsByDimension(
      {
        api_key_id: [{ api_key_id: hash, total_usage: 3, request_count: 7 }],
      },
      [{ total_usage: 3, request_count: 7, tokens_prompt: 100, tokens_completion: 10 }]
    );

    await renderScreen(<UsageScreen />);

    await waitFor(() => expect(screen.getByText(`Key ••••${hash.slice(-4)}`)).toBeTruthy());

    const visible: string[] = [];
    collectVisibleStrings(screen.toJSON(), visible);
    expect(visible.join('\n')).not.toContain(hash);
    expect(visible.join('\n')).toContain(`Key ••••${hash.slice(-4)}`);
    expect(screen.queryByText(hash)).toBeNull();
    expect(screen.getByText(/Shown by the label OpenRouter reports for analytics/)).toBeTruthy();
  });
});

describe('a failed model read renders one error, not two', () => {
  it('shows exactly one Try again for models when only the model query fails', async () => {
    const failure = new ApiError({
      kind: 'server',
      message: 'OpenRouter returned a server error.',
    });
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
      async (body: AnalyticsBodyShape) => {
        if (!body.dimensions) {
          return {
            data: {
              data: [
                projectRow(
                  {
                    date__day: body.timeRange!.start,
                    total_usage: 5,
                    request_count: 10,
                    tokens_prompt: 100,
                    tokens_completion: 50,
                  },
                  body
                ),
              ],
              metadata: { query_time_ms: 1, row_count: 1, truncated: false },
            },
          };
        }
        if (body.dimensions[0] === 'model') throw failure;
        return emptyResponse();
      }
    );

    await renderScreen(<UsageScreen />);

    await waitFor(() =>
      expect(screen.getAllByText('OpenRouter returned a server error.')).toHaveLength(1)
    );
    expect(screen.getAllByText('Try again')).toHaveLength(1);

    expect(screen.queryByText(/per-generation dimension/)).toBeNull();
  });
});

describe('the insight card survives a failed background refresh', () => {
  it('keeps retained per-request figures when a refetch fails', async () => {
    givenRowsByDimension({}, [
      {
        total_usage: 10,
        request_count: 100,
        tokens_prompt: 1_000,
        tokens_completion: 500,
        reasoning_tokens: 10,
      },
    ]);
    await renderScreen(<UsageScreen />);
    await waitFor(() => expect(screen.getByText('Per-request shape')).toBeTruthy());

    const failure = new ApiError({
      kind: 'server',
      message: 'OpenRouter returned a server error.',
    });
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(async () => {
      throw failure;
    });
    refreshControlOf()?.props.onRefresh?.();

    await waitFor(() =>
      expect(screen.getByText(/Couldn't refresh · showing data from/)).toBeTruthy()
    );
    expect(screen.getByText('Per-request shape')).toBeTruthy();
  });
});

describe('the mock projects onto requested metrics', () => {
  it('falls through to requests when tokens_prompt was never advertised or requested', async () => {
    givenApi({
      fetchAnalyticsMeta: metaWithMetrics(['total_usage', 'request_count', 'tokens_total'], {
        granularities: ['day'],
      }),
    });
    givenRowsByDimension(
      {
        model: [
          { model: 'vendor/heavy-tokens', total_usage: 0, request_count: 1, tokens_prompt: 90_000 },
          { model: 'vendor/many-requests', total_usage: 0, request_count: 99, tokens_prompt: 1 },
        ],
      },
      [{ total_usage: 0, request_count: 100, tokens_total: 10 }]
    );

    await renderScreen(<UsageScreen />);

    await waitFor(() => expect(screen.getByText('Spend by model')).toBeTruthy());
    await waitFor(() => expect(screen.getByText('All $0 · ranked by requests')).toBeTruthy());
    const modelOrder = textsOf(/vendor\/(heavy-tokens|many-requests)/);
    expect(modelOrder[0]).toContain('many-requests');
  });
});

describe('metric switching and explainers', () => {
  it('announces the new metric figure and drops the billed/bucket jargon', async () => {
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      givenRowsByDimension({}, [
        {
          total_usage: 5,
          request_count: 10,
          tokens_prompt: 100,
          tokens_completion: 50,

          avg_latency: 1200,
        },
      ]);
      await renderScreen(<UsageScreen />);
      await waitFor(() => expect(screen.getByText('$5.00')).toBeTruthy());
      announceSpy.mockClear();

      await fireEvent.press(screen.getByText('Requests'));
      await waitFor(() => expect(announceSpy).toHaveBeenCalledWith('Requests: 10'));

      expect(
        announceSpy.mock.calls.map((call) => call[0]).filter((m) => m === 'Requests: 10')
      ).toHaveLength(1);

      expect(
        screen.getByLabelText(/Every request OpenRouter routed for this account in this range\./)
      ).toBeTruthy();
      expect(screen.queryByText(/and billed for/)).toBeNull();

      await fireEvent.press(screen.getByText('Latency'));
      expect(
        screen.getByLabelText(
          /Average time to a result, weighted by requests in each day or hour\. An average, not a total\./
        )
      ).toBeTruthy();
      expect(screen.queryByText(/bucket held/)).toBeNull();
    } finally {
      announceSpy.mockRestore();
    }
  });
});

describe('partial-offline sections', () => {
  it('shows an offline retry for a paused section even when a sibling has data', async () => {
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
      async (body: AnalyticsBodyShape) => {
        if (!body.dimensions) {
          return {
            data: {
              data: [
                projectRow(
                  {
                    date__day: body.timeRange!.start,
                    total_usage: 5,
                    request_count: 10,
                    tokens_prompt: 100,
                    tokens_completion: 50,
                  },
                  body
                ),
              ],
              metadata: { query_time_ms: 1, row_count: 1, truncated: false },
            },
          };
        }
        if (body.dimensions[0] === 'provider') return new Promise<never>(() => undefined);
        return emptyResponse();
      }
    );

    await renderScreen(<UsageScreen />);
    await waitFor(() => expect(screen.getByText('$5.00')).toBeTruthy());
    await act(async () => {});

    onlineManager.setOnline(false);
    try {
      await waitFor(() => expect(screen.getByText('You are offline.')).toBeTruthy());

      expect(screen.queryByText('Try again')).toBeNull();
    } finally {
      onlineManager.setOnline(true);
    }
    await act(async () => {});
  });
});

describe('the truncation notice', () => {
  it('omits shorten/split advice at 24H, where no shorter range exists', async () => {
    useAnalyticsRangeStore.setState({ usageRange: '24h' });
    givenRowsByDimension(
      {
        model: [
          { model: 'openai/gpt-5', total_usage: 6, request_count: 60, tokens_prompt: 600 },
          { model: 'anthropic/claude', total_usage: 4, request_count: 40, tokens_prompt: 400 },
        ],
      },
      [{ total_usage: 10, request_count: 100, tokens_prompt: 1_000, tokens_completion: 500 }],
      { truncatedModel: true }
    );

    await renderScreen(<UsageScreen />);

    await waitFor(() => expect(screen.getByText('Results were capped')).toBeTruthy());

    expect(
      screen.getByText(/Totals derived from the model breakdown exclude whatever was cut off/)
    ).toBeTruthy();
    expect(screen.queryByText(/Every total on this screen excludes/)).toBeNull();
    expect(screen.getAllByText('$10.00').length).toBeGreaterThan(0);
    expect(screen.queryByText(/Shorten the range or split it/)).toBeNull();
    expect(screen.queryByText(/Every total above and below/)).toBeNull();
  });

  it('scopes the notice to the trend when only the series was capped', async () => {
    givenRowsByDimension(
      {},
      [{ total_usage: 10, request_count: 100, tokens_prompt: 1_000, tokens_completion: 500 }],
      { truncatedSeries: true }
    );

    await renderScreen(<UsageScreen />);

    await waitFor(() =>
      expect(
        screen.getByText(/partial result set for the trend\. Totals derived from the trend exclude/)
      ).toBeTruthy()
    );
  });

  it('scopes the notice to the provider breakdown when only providers were capped', async () => {
    givenRowsByDimension(
      {
        provider: [
          { provider: 'SmallProvider', total_usage: 4, request_count: 40, tokens_prompt: 400 },
        ],
      },
      [{ total_usage: 10, request_count: 100, tokens_prompt: 1_000, tokens_completion: 500 }],
      { truncatedProvider: true }
    );

    await renderScreen(<UsageScreen />);

    await waitFor(() => expect(screen.getByText(/the provider breakdown/)).toBeTruthy());
  });

  it('scopes the notice to the per-key breakdown when only keys were capped', async () => {
    givenRowsByDimension(
      {
        api_key_id: [
          {
            api_key_id: 'key-id-1',
            api_key_id_label: 'key-one',
            total_usage: 4,
            request_count: 40,
          },
        ],
      },
      [{ total_usage: 10, request_count: 100, tokens_prompt: 1_000, tokens_completion: 500 }],
      { truncatedKey: true }
    );

    await renderScreen(<UsageScreen />);

    await waitFor(() => expect(screen.getByText(/the per-key breakdown/)).toBeTruthy());
  });

  it('joins every capped section in order when all four reads were capped', async () => {
    givenRowsByDimension(
      {
        model: [{ model: 'openai/gpt-5', total_usage: 6, request_count: 60, tokens_prompt: 600 }],
        provider: [
          { provider: 'SmallProvider', total_usage: 4, request_count: 40, tokens_prompt: 400 },
        ],
        api_key_id: [
          {
            api_key_id: 'key-id-1',
            api_key_id_label: 'key-one',
            total_usage: 4,
            request_count: 40,
          },
        ],
      },
      [{ total_usage: 10, request_count: 100, tokens_prompt: 1_000, tokens_completion: 500 }],
      {
        truncatedSeries: true,
        truncatedModel: true,
        truncatedProvider: true,
        truncatedKey: true,
      }
    );

    await renderScreen(<UsageScreen />);

    await waitFor(() =>
      expect(
        screen.getByText(
          /OpenRouter returned a partial result set for the trend, the model breakdown, the provider breakdown, the per-key breakdown\./
        )
      ).toBeTruthy()
    );
  });
});

describe('trimmed-only activity (current partial bucket)', () => {
  beforeEach(pinDateMidWeek);
  afterEach(() => jest.useRealTimers());

  const trailingDayIso = (): string =>
    new Date(buildTimeRange('90d').end.getTime() - 86_400_000).toISOString();

  it('shows the partial week instead of "nothing recorded" when only it carried spend', async () => {
    useAnalyticsRangeStore.setState({ usageRange: '90d' });
    givenRowsByDimension({}, [
      {
        date__week: trailingDayIso(),
        date__day: trailingDayIso(),
        total_usage: 5,
        request_count: 10,
        tokens_prompt: 100,
        tokens_completion: 0,
      },
    ]);

    await renderScreen(<UsageScreen />);

    await waitFor(() => expect(screen.getByText('Current week to date shows spend')).toBeTruthy(), {
      timeout: 5_000,
    });
    expect(screen.getByText(/\$5\.00 in the current partial week/)).toBeTruthy();
    expect(screen.queryByText('No spend recorded in this period.')).toBeNull();
    expect(screen.queryByText(/recorded nothing/)).toBeNull();
  });

  it('frames a non-spend metric by its own formatted trimmed value', async () => {
    useAnalyticsRangeStore.setState({ usageRange: '90d' });
    givenRowsByDimension({}, [
      {
        date__week: trailingDayIso(),
        date__day: trailingDayIso(),
        total_usage: 0,
        request_count: 10,
        tokens_prompt: 100,
        tokens_completion: 50,
      },
    ]);

    await renderScreen(<UsageScreen />);
    await fireEvent.press(await screen.findByText('Requests'));

    await waitFor(
      () => expect(screen.getByText('Current week to date shows requests')).toBeTruthy(),
      { timeout: 5_000 }
    );
    expect(screen.getByText(/^10 in the current partial week/)).toBeTruthy();
    expect(screen.queryByText('No requests in this period.')).toBeNull();
  });

  it('keeps the chart when completed weeks AND the partial week both carried spend', async () => {
    useAnalyticsRangeStore.setState({ usageRange: '90d' });
    const startIso = buildTimeRange('90d').start.toISOString();
    givenRowsByDimension({}, [
      {
        date__week: startIso,
        date__day: startIso,
        total_usage: 7,
        request_count: 10,
        tokens_prompt: 100,
        tokens_completion: 0,
      },
      {
        date__week: trailingDayIso(),
        date__day: trailingDayIso(),
        total_usage: 5,
        request_count: 10,
        tokens_prompt: 100,
        tokens_completion: 0,
      },
    ]);

    await renderScreen(<UsageScreen />);

    await waitFor(() => expect(screen.getAllByText(/peak \$7\.00/).length).toBeGreaterThan(0), {
      timeout: 5_000,
    });
    expect(screen.getByText('$12.00')).toBeTruthy();
    expect(screen.queryByText('Current week to date shows spend')).toBeNull();
    expect(screen.queryByText(/completed weeks show no spend/)).toBeNull();
  });

  it('titles a credit-only partial week as a credit, not as spend', async () => {
    useAnalyticsRangeStore.setState({ usageRange: '90d' });
    givenRowsByDimension({}, [
      {
        date__week: trailingDayIso(),
        date__day: trailingDayIso(),
        total_usage: -5,
        request_count: 10,
        tokens_prompt: 100,
        tokens_completion: 0,
      },
    ]);

    await renderScreen(<UsageScreen />);

    await waitFor(
      () => expect(screen.getByText('Current week to date shows a credit')).toBeTruthy(),
      { timeout: 5_000 }
    );
    expect(screen.queryByText('Current week to date shows spend')).toBeNull();
  });
});

describe('the wider-range remedy manages focus and owns its announcement', () => {
  it('moves focus to the chart and announces once when View wider range is pressed', async () => {
    const focusSpy = jest
      .spyOn(AccessibilityInfo, 'setAccessibilityFocus')
      .mockImplementation(() => {});
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      givenRowsByDimension({}, [
        { total_usage: 0, request_count: 0, tokens_prompt: 0, tokens_completion: 0 },
      ]);
      await renderScreen(<UsageScreen />);
      await waitFor(() => expect(screen.getByText('View wider range')).toBeTruthy());

      announceSpy.mockClear();
      await fireEvent.press(screen.getByText('View wider range'));
      await waitFor(() => expect(useAnalyticsRangeStore.getState().usageRange).toBe('90d'));
      await waitFor(() => expect(focusSpy).toHaveBeenCalled());

      const messages = announceSpy.mock.calls.map((call) => call[0] as string);

      const bucket = new Date();
      bucket.setUTCHours(0, 0, 0, 0);
      const builtLabel = buildTimeRange('90d', bucket).label;
      const expected = `Showing ${builtLabel.charAt(0).toLowerCase()}${builtLabel.slice(1)}`;
      expect(messages.filter((m) => m === expected)).toHaveLength(1);

      expect(messages).not.toContain('Showing previous window while the new range loads');
    } finally {
      focusSpy.mockRestore();
      announceSpy.mockRestore();
    }
  });
});

describe('section headers state the window once', () => {
  it('carries no repeated range token when settled', async () => {
    givenRowsByDimension({ model: [{ model: 'vendor/a', total_usage: 5, request_count: 5 }] }, [
      { total_usage: 5, request_count: 5, tokens_prompt: 100, tokens_completion: 10 },
    ]);
    await renderScreen(<UsageScreen />);
    await waitFor(() => expect(screen.getByText('Spend by model')).toBeTruthy());

    expect(screen.getByLabelText('Spend by model')).toBeTruthy();
    expect(screen.queryByLabelText(/Spend by model,/)).toBeNull();
    expect(screen.queryByLabelText(/Cost share by model,/)).toBeNull();
    expect(screen.queryByLabelText(/Spend by provider,/)).toBeNull();
    expect(screen.queryByLabelText(/Spend by API key,/)).toBeNull();
  });
});

describe('the provider empty state blames the right cause', () => {
  it('does not cite the shorter-window restriction inside a short window', async () => {
    givenRowsByDimension({}, [
      { total_usage: 5, request_count: 5, tokens_prompt: 100, tokens_completion: 10 },
    ]);
    await renderScreen(<UsageScreen />);
    await waitFor(() => expect(screen.getByText('No provider split')).toBeTruthy());
    expect(screen.getByText('No provider recorded spend in this range.')).toBeTruthy();
    expect(screen.queryByText(/only breaks down by provider in shorter windows/)).toBeNull();
  });
});

describe('tokens total synthesis', () => {
  const metaWithoutTokensTotal = metaWithMetrics(
    [
      'total_usage',
      'request_count',
      'tokens_prompt',
      'tokens_completion',
      'reasoning_tokens',
      'avg_latency',
    ],
    { granularities: ['day'] }
  );

  it('totals prompt+completion when meta advertises no tokens total', async () => {
    givenApi({ fetchAnalyticsMeta: metaWithoutTokensTotal });
    givenRowsByDimension({}, [
      { total_usage: 1, request_count: 2, tokens_prompt: 100, tokens_completion: 50 },
    ]);
    await renderScreen(<UsageScreen />);
    await fireEvent.press(await screen.findByText('Tokens'));
    await waitFor(() => expect(screen.getByLabelText(/^Tokens: 150,/)).toBeTruthy());
    expect(screen.queryByText(/does not report this metric/)).toBeNull();
  });

  it('does not fabricate a total from a half-reported row', async () => {
    givenApi({ fetchAnalyticsMeta: metaWithoutTokensTotal });
    givenRowsByDimension({}, [{ total_usage: 1, request_count: 2, tokens_prompt: 100 }]);
    await renderScreen(<UsageScreen />);
    await fireEvent.press(await screen.findByText('Tokens'));
    await waitFor(() => expect(screen.getByLabelText(/^Tokens: —,/)).toBeTruthy());
  });
});

describe('per-key masking covers every raw-id shape', () => {
  it('masks a numeric raw id with a plain mask (no last-4 suffix)', async () => {
    givenRowsByDimension(
      { api_key_id: [{ api_key_id: '482910', total_usage: 3, request_count: 7 }] },
      [{ total_usage: 3, request_count: 7, tokens_prompt: 100, tokens_completion: 10 }]
    );
    await renderScreen(<UsageScreen />);
    await waitFor(() => expect(screen.getAllByText('Key ••••').length).toBeGreaterThan(0));
    expect(screen.queryByText('482910')).toBeNull();
    const visible: string[] = [];
    collectVisibleStrings(screen.toJSON(), visible);
    expect(visible.join('\n')).not.toContain('482910');
  });

  it('masks a hash interleaved with invisible characters', async () => {
    const hash = '0123456789abcdef'.repeat(4);
    const interleaved = hash
      .split('')
      .reduce((acc, ch, i) => acc + ch + (i % 8 === 7 ? '​' : ''), '');
    givenRowsByDimension(
      { api_key_id: [{ api_key_id: interleaved, total_usage: 3, request_count: 7 }] },
      [{ total_usage: 3, request_count: 7, tokens_prompt: 100, tokens_completion: 10 }]
    );
    await renderScreen(<UsageScreen />);
    await waitFor(() => expect(screen.getByText(`Key ••••${hash.slice(-4)}`)).toBeTruthy());
    const visible: string[] = [];
    collectVisibleStrings(screen.toJSON(), visible);
    expect(visible.join('\n')).not.toContain(hash);
    expect(screen.queryByText(hash)).toBeNull();
  });

  it('masks a hash interleaved with variation selectors', async () => {
    const hash = '0123456789abcdef'.repeat(4);
    const interleaved = hash
      .split('')
      .reduce((acc, ch, i) => acc + ch + (i % 8 === 7 ? '\uFE0F' : ''), '');
    givenRowsByDimension(
      { api_key_id: [{ api_key_id: interleaved, total_usage: 3, request_count: 7 }] },
      [{ total_usage: 3, request_count: 7, tokens_prompt: 100, tokens_completion: 10 }]
    );
    await renderScreen(<UsageScreen />);
    await waitFor(() => expect(screen.getByText(`Key ••••${hash.slice(-4)}`)).toBeTruthy());
    const visible: string[] = [];
    collectVisibleStrings(screen.toJSON(), visible);
    expect(visible.join('\n')).not.toContain(hash);
    expect(screen.queryByText(hash)).toBeNull();
  });

  it('masks a space-separated 64-hex label that differs from the key', async () => {
    const hash = '0123456789abcdef'.repeat(4);
    const separated = `${hash.slice(0, 32)} ${hash.slice(32)}`;
    givenRowsByDimension(
      {
        api_key_id: [
          { api_key_id: '482910', api_key_id_label: separated, total_usage: 3, request_count: 7 },
        ],
      },
      [{ total_usage: 3, request_count: 7, tokens_prompt: 100, tokens_completion: 10 }]
    );
    await renderScreen(<UsageScreen />);
    await waitFor(() => expect(screen.getByText(`Key ••••${hash.slice(-4)}`)).toBeTruthy());
    const visible: string[] = [];
    collectVisibleStrings(screen.toJSON(), visible);
    expect(visible.join('\n')).not.toContain(separated);
    expect(visible.join('\n')).not.toContain(hash);
    expect(screen.queryByText(separated)).toBeNull();
  });

  it('masks a hyphen-grouped 64-hex label that differs from the key', async () => {
    const hash = 'fedcba9876543210'.repeat(4);
    const grouped = hash.match(/.{8}/g)!.join('-');
    givenRowsByDimension(
      {
        api_key_id: [
          { api_key_id: '482910', api_key_id_label: grouped, total_usage: 3, request_count: 7 },
        ],
      },
      [{ total_usage: 3, request_count: 7, tokens_prompt: 100, tokens_completion: 10 }]
    );
    await renderScreen(<UsageScreen />);
    await waitFor(() => expect(screen.getByText(`Key ••••${hash.slice(-4)}`)).toBeTruthy());
    const visible: string[] = [];
    collectVisibleStrings(screen.toJSON(), visible);
    expect(visible.join('\n')).not.toContain(grouped);
    expect(visible.join('\n')).not.toContain(hash);
    expect(screen.queryByText(grouped)).toBeNull();
  });

  it('masks bullet- and comma-grouped 64-hex labels that differ from the key', async () => {
    const hash = '0123456789abcdef'.repeat(4);
    const bulletGrouped = hash.match(/.{8}/g)!.join('•');
    const commaGrouped = hash.match(/.{4}/g)!.join(',');
    givenRowsByDimension(
      {
        api_key_id: [
          {
            api_key_id: '482910',
            api_key_id_label: bulletGrouped,
            total_usage: 3,
            request_count: 7,
          },
          {
            api_key_id: '482911',
            api_key_id_label: commaGrouped,
            total_usage: 2,
            request_count: 5,
          },
        ],
      },
      [{ total_usage: 5, request_count: 12, tokens_prompt: 100, tokens_completion: 10 }]
    );
    await renderScreen(<UsageScreen />);
    await waitFor(() =>
      expect(screen.getAllByText('Key ••••cdef').length).toBeGreaterThanOrEqual(2)
    );
    const visible: string[] = [];
    collectVisibleStrings(screen.toJSON(), visible);
    expect(visible.join('\n')).not.toContain(bulletGrouped);
    expect(visible.join('\n')).not.toContain(commaGrouped);
    expect(visible.join('\n')).not.toContain(hash);
    expect(screen.queryByText(bulletGrouped)).toBeNull();
    expect(screen.queryByText(commaGrouped)).toBeNull();
  });

  it('masks a combining-mark-interleaved 64-hex label that differs from the key', async () => {
    const hash = '0123456789abcdef'.repeat(4);
    const interleaved = hash
      .split('')
      .map((ch) => ch + '\u0301')
      .join('');
    givenRowsByDimension(
      {
        api_key_id: [
          { api_key_id: '482910', api_key_id_label: interleaved, total_usage: 3, request_count: 7 },
        ],
      },
      [{ total_usage: 3, request_count: 7, tokens_prompt: 100, tokens_completion: 10 }]
    );
    await renderScreen(<UsageScreen />);
    await waitFor(() => expect(screen.getByText(`Key ••••${hash.slice(-4)}`)).toBeTruthy());
    const visible: string[] = [];
    collectVisibleStrings(screen.toJSON(), visible);
    expect(visible.join('\n')).not.toContain(interleaved);
    expect(visible.join('\n')).not.toContain(hash);
    expect(screen.queryByText(interleaved)).toBeNull();
  });
});

describe('model navigation from Usage', () => {
  async function givenModels() {
    givenRowsByDimension(
      {
        model: [
          { model: 'vendor/a', total_usage: 10, request_count: 5 },
          { model: 'unknown', total_usage: 2, request_count: 1 },
        ],
      },
      [{ total_usage: 12, request_count: 6, tokens_prompt: 100, tokens_completion: 10 }]
    );
    await renderScreen(<UsageScreen />);
    await waitFor(() => expect(screen.getAllByText('vendor/a').length).toBeGreaterThanOrEqual(2));
  }

  it('navigates once on a rapid double-tap of a ranked model', async () => {
    await givenModels();
    (routerMock.push as jest.Mock).mockClear();

    const row = screen.getAllByText('vendor/a').at(-1)!;
    await fireEvent.press(row);
    await fireEvent.press(row);
    expect(routerMock.push).toHaveBeenCalledTimes(1);
    expect(routerMock.push).toHaveBeenCalledWith({
      pathname: '/model/[id]',
      params: { id: 'vendor/a' },
    });
  });

  it('does not let a no-op unknown press arm the latch against a real press', async () => {
    await givenModels();
    (routerMock.push as jest.Mock).mockClear();

    await fireEvent.press(screen.getAllByText('unknown')[0]!);
    expect(routerMock.push).not.toHaveBeenCalled();
    await fireEvent.press(screen.getAllByText('vendor/a').at(-1)!);
    expect(routerMock.push).toHaveBeenCalledTimes(1);
    expect(routerMock.push).toHaveBeenCalledWith({
      pathname: '/model/[id]',
      params: { id: 'vendor/a' },
    });

    expect(screen.queryByText('UN')).toBeNull();
  });
});

describe('the donut scales with its container', () => {
  it('grows the ring toward the measured width instead of staying fixed at 168', async () => {
    givenRowsByDimension(
      {
        model: [
          { model: 'openai/gpt-5', total_usage: 6, request_count: 60, tokens_prompt: 600 },
          { model: 'anthropic/claude', total_usage: 4, request_count: 40, tokens_prompt: 400 },
        ],
      },
      [{ total_usage: 10, request_count: 100, tokens_prompt: 1_000, tokens_completion: 500 }]
    );
    await renderScreen(<UsageScreen />);
    await waitFor(() => expect(screen.getByText('total')).toBeTruthy());

    const ringSizes = (): number[] => {
      const sizes: number[] = [];
      const walk = (node: unknown): void => {
        if (Array.isArray(node)) {
          node.forEach(walk);
        } else if (node !== null && typeof node === 'object') {
          const record = node as {
            props?: { width?: unknown; height?: unknown };
            children?: unknown;
          };
          if (
            typeof record.props?.width === 'number' &&
            record.props.width === record.props.height
          ) {
            sizes.push(record.props.width);
          }
          walk(record.children);
        }
      };
      walk(screen.toJSON());
      return sizes;
    };
    expect(ringSizes()).toContain(168);

    fireEvent(screen.getByTestId('usage-donut-box'), 'layout', {
      nativeEvent: { layout: { width: 600, height: 400, x: 0, y: 0 } },
    });
    await waitFor(() => expect(ringSizes()).toContain(240));
  });

  it('sizes the pending skeleton from its own measured width, not a screen-root state', async () => {
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
      async (body: AnalyticsBodyShape) => {
        if (!body.dimensions) {
          return {
            data: {
              data: [
                projectRow(
                  {
                    date__day: body.timeRange!.start,
                    total_usage: 10,
                    request_count: 100,
                    tokens_prompt: 1_000,
                    tokens_completion: 500,
                  },
                  body
                ),
              ],
              metadata: { query_time_ms: 1, row_count: 1, truncated: false },
            },
          };
        }
        if (body.dimensions[0] === 'model') return new Promise<never>(() => undefined);
        return emptyResponse();
      }
    );
    await renderScreen(<UsageScreen />);
    await waitFor(() => expect(screen.getByLabelText('Loading spend split')).toBeTruthy());

    const squareSizes = (): number[] => {
      const sizes: number[] = [];
      const walk = (node: unknown): void => {
        if (Array.isArray(node)) {
          node.forEach(walk);
        } else if (node !== null && typeof node === 'object') {
          const record = node as {
            props?: { style?: unknown };
            children?: unknown;
          };
          const styles = Array.isArray(record.props?.style)
            ? record.props.style
            : [record.props?.style];
          for (const style of styles) {
            if (style !== null && typeof style === 'object') {
              const sized = style as { width?: unknown; height?: unknown };
              if (typeof sized.width === 'number' && sized.width === sized.height) {
                sizes.push(sized.width);
              }
            }
          }
          walk(record.children);
        }
      };
      walk(screen.toJSON());
      return sizes;
    };
    expect(squareSizes()).toContain(168);

    fireEvent(screen.getByTestId('usage-donut-skeleton-box'), 'layout', {
      nativeEvent: { layout: { width: 600, height: 400, x: 0, y: 0 } },
    });
    await waitFor(() => expect(squareSizes()).toContain(240));
  });
});

describe('loading announcements name the metric actually loading', () => {
  it('follows the selected metric on the chart skeleton', async () => {
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
      () => new Promise<never>(() => undefined)
    );
    await renderScreen(<UsageScreen />);
    await waitFor(() => expect(screen.getByLabelText('Loading spend over time')).toBeTruthy());
    await fireEvent.press(screen.getByText('Requests'));
    await waitFor(() => expect(screen.getByLabelText('Loading requests over time')).toBeTruthy());
  });
});

describe('background refetches are visible', () => {
  it('shows the refresh line while a focus refetch runs with data on screen', async () => {
    let nowValue = Date.now();
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => nowValue);
    try {
      givenRowsByDimension({}, [
        { total_usage: 5, request_count: 10, tokens_prompt: 100, tokens_completion: 50 },
      ]);
      await renderScreen(<UsageScreen />);
      await waitFor(() => expect(screen.getByText('$5.00')).toBeTruthy());
      expect(refreshControlOf()?.props.refreshing).toBe(false);

      (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
        () => new Promise<never>(() => undefined)
      );
      nowValue += 120_000;
      focusManager.setFocused(false);
      try {
        await act(async () => {});
        focusManager.setFocused(true);
        await waitFor(() => expect(refreshControlOf()?.props.refreshing).toBe(true), {
          timeout: 5_000,
        });
      } finally {
        focusManager.setFocused(true);
      }
      await act(async () => {});
    } finally {
      nowSpy.mockRestore();
    }
  });
});

describe('per-request readings stay within the pricing model', () => {
  it('does not promise batching savings for a sub-half-cent request', async () => {
    givenRowsByDimension({}, [
      { total_usage: 0.04, request_count: 100, tokens_prompt: 1_000, tokens_completion: 500 },
    ]);
    await renderScreen(<UsageScreen />);
    await waitFor(() => expect(screen.getByText('Per-request shape')).toBeTruthy());
    expect(screen.getByText(/Token volume, not call count/)).toBeTruthy();
    expect(screen.queryByText(/Batching/)).toBeNull();
  });
});

describe('unreported spend is not a measured zero', () => {
  it('shows no All-$0 caption, no free claim and no re-valued ranking when spend was never reported', async () => {
    givenRowsByDimension(
      {
        model: [
          { model: 'vendor/a', request_count: 10, tokens_prompt: 1_000 },
          { model: 'vendor/b', request_count: 5, tokens_prompt: 500 },
        ],
        provider: [{ provider: 'acme', request_count: 10, tokens_prompt: 1_000 }],
        api_key_id: [{ api_key_id: 'k1', api_key_id_label: 'key-one', request_count: 10 }],
      },
      [{ request_count: 15, tokens_prompt: 1_500, tokens_completion: 100 }]
    );

    await renderScreen(<UsageScreen />);

    await waitFor(() => expect(screen.getByText('Spend not reported')).toBeTruthy());
    expect(screen.getByText(/No spend figure to split by model/)).toBeTruthy();
    expect(screen.queryByText(/All \$0 · ranked by/)).toBeNull();
    expect(screen.queryByText('All usage free in this window')).toBeNull();

    expect(screen.queryByText('Spend not reported — ranked by tokens')).toBeNull();
    expect(screen.getAllByText('Spend not reported — ranked by requests')).toHaveLength(3);
    expect(screen.getAllByText('vendor/a').length).toBeGreaterThan(0);
  });
});

describe('per-request readings name the missing column first', () => {
  it('names unreported spend when requests and tokens were reported', async () => {
    givenRowsByDimension({}, [{ request_count: 10, tokens_prompt: 100, tokens_completion: 50 }]);

    await renderScreen(<UsageScreen />);

    await waitFor(() => expect(screen.getByText('Per-request shape')).toBeTruthy());
    expect(screen.getByText('Spend was not reported for this range.')).toBeTruthy();

    expect(screen.queryByText(/No requests in this range/)).toBeNull();
  });

  it('names unreported tokens when spend and requests were reported', async () => {
    givenRowsByDimension({}, [{ total_usage: 2, request_count: 10 }]);

    await renderScreen(<UsageScreen />);

    await waitFor(() => expect(screen.getByText('Per-request shape')).toBeTruthy());
    expect(screen.getByText('Tokens were not reported for this range.')).toBeTruthy();
    expect(screen.queryByText('No requests in this range.')).toBeNull();
  });
});

describe('peak captions name a date only for a unique displayed peak', () => {
  const captionTexts = (): string[] =>
    screen.getAllByText(/peak \$5\.00/).map((node) => flattenText(node.props.children));

  it('renders a bare peak with no date when buckets tie at the printed maximum', async () => {
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
      async (body: AnalyticsBodyShape) => {
        if (!body.dimensions) {
          const start = new Date(body.timeRange!.start);
          const rows = [
            { date__day: start.toISOString(), total_usage: 5, request_count: 10 },
            {
              date__day: new Date(start.getTime() + 2 * 86_400_000).toISOString(),
              total_usage: 5,
              request_count: 20,
            },
          ];
          return {
            data: {
              data: rows.map((row) => projectRow(row, body)),
              metadata: { query_time_ms: 1, row_count: rows.length, truncated: false },
            },
          };
        }
        return emptyResponse();
      }
    );

    await renderScreen(<UsageScreen />);

    await waitFor(() => expect(captionTexts().length).toBeGreaterThan(0));
    const start = buildTimeRange('30d').start;
    const tiedLabels = [
      formatBucketLabel(start, 'day'),
      formatBucketLabel(new Date(start.getTime() + 2 * 86_400_000), 'day'),
    ];

    expect(captionTexts().every((text) => tiedLabels.every((label) => !text.includes(label)))).toBe(
      true
    );
    expect(captionTexts().some((text) => text.trim().endsWith('peak $5.00'))).toBe(true);
  });

  it('names the UTC offset on an hourly peak, where the local hour repeats', async () => {
    useAnalyticsRangeStore.setState({ usageRange: '24h' });
    givenRowsByDimension({}, [
      { total_usage: 5, request_count: 10, tokens_prompt: 100, tokens_completion: 10 },
    ]);

    await renderScreen(<UsageScreen />);

    await waitFor(() => {
      expect(captionTexts().some((text) => /GMT/.test(text))).toBe(true);
    });
  });
});

describe('a failed range switch keeps the previous window', () => {
  it('renders the frozen rows under their own scope and suppresses the Now showing announcement', async () => {
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      givenRowsByDimension({}, [
        { total_usage: 5, request_count: 10, tokens_prompt: 100, tokens_completion: 50 },
      ]);
      await renderScreen(<UsageScreen />);
      await waitFor(() => expect(screen.getByText('$5.00')).toBeTruthy());
      announceSpy.mockClear();

      const failure = new ApiError({
        kind: 'server',
        message: 'OpenRouter returned a server error.',
      });
      (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
        async (body: AnalyticsBodyShape) => {
          if (!body.dimensions) throw failure;
          return emptyResponse();
        }
      );
      await fireEvent.press(screen.getByText('7D'));

      await waitFor(() =>
        expect(screen.getByLabelText('Cost share by model, Previous window')).toBeTruthy()
      );

      await waitFor(() => expect(screen.getByText('$5.00')).toBeTruthy());
      expect(screen.getByLabelText('Spend over time, Previous window')).toBeTruthy();
      expect(
        screen.getAllByText(/previous window/i, { includeHiddenElements: true }).length
      ).toBeGreaterThan(0);
      expect(screen.queryByText('OpenRouter returned a server error.')).toBeNull();

      const messages = announceSpy.mock.calls.map((call) => call[0] as string);
      expect(messages.filter((m) => m.startsWith('Now showing'))).toEqual([]);
    } finally {
      announceSpy.mockRestore();
    }
  });

  it('surfaces a breakdown own failed switch with a gated retry while the hero succeeds', async () => {
    givenRowsByDimension(
      { model: [{ model: 'openai/gpt-5', total_usage: 5, request_count: 10 }] },
      [{ total_usage: 5, request_count: 10, tokens_prompt: 100, tokens_completion: 50 }]
    );
    await renderScreen(<UsageScreen />);
    await waitFor(() => expect(screen.getAllByText('openai/gpt-5').length).toBeGreaterThan(0));

    let modelCalls = 0;
    const failure = new ApiError({
      kind: 'rate_limited',
      message: 'OpenRouter is rate limiting this key.',
      retryAfterUntil: Date.now() + 60_000,
    });
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
      async (body: AnalyticsBodyShape) => {
        if (!body.dimensions) {
          return {
            data: {
              data: [
                projectRow(
                  {
                    date__day: body.timeRange!.start,
                    total_usage: 5,
                    request_count: 10,
                    tokens_prompt: 100,
                    tokens_completion: 50,
                  },
                  body
                ),
              ],
              metadata: { query_time_ms: 1, row_count: 1, truncated: false },
            },
          };
        }
        if (body.dimensions[0] === 'model') {
          modelCalls += 1;
          throw failure;
        }
        return emptyResponse();
      }
    );
    await fireEvent.press(screen.getByText('7D'));

    await waitFor(() =>
      expect(
        screen.getByLabelText(/^Retry loading the model breakdown for the requested window/)
      ).toBeTruthy()
    );

    expect(screen.getAllByText('openai/gpt-5').length).toBeGreaterThan(0);
    expect(screen.getByLabelText('Cost share by model, Previous window')).toBeTruthy();
    expect(screen.queryAllByText(/Couldn't refresh/).length).toBeGreaterThan(0);

    const before = modelCalls;
    await fireEvent.press(
      screen.getByLabelText(/^Retry loading the model breakdown for the requested window/)
    );
    await act(async () => {});
    expect(modelCalls).toBe(before);
  });
});

describe('freshness while a switch is pending', () => {
  it('stamps the frozen previous window, not a breakdown that settled on the new window', async () => {
    let nowValue = Date.now();
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => nowValue);
    let switching = false;
    let newModelCalls = 0;
    try {
      (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
        async (body: AnalyticsBodyShape) => {
          if (!body.dimensions) {
            if (switching) return new Promise<never>(() => undefined);
            return {
              data: {
                data: [
                  projectRow(
                    {
                      date__day: body.timeRange!.start,
                      total_usage: 5,
                      request_count: 10,
                      tokens_prompt: 100,
                      tokens_completion: 50,
                    },
                    body
                  ),
                ],
                metadata: { query_time_ms: 1, row_count: 1, truncated: false },
              },
            };
          }
          if (switching && body.dimensions[0] === 'model') newModelCalls += 1;
          const rows =
            body.dimensions[0] === 'model'
              ? [{ model: 'openai/gpt-5', total_usage: 99, request_count: 10 }]
              : [];
          return {
            data: {
              data: rows.map((row) => projectRow(row, body)),
              metadata: { query_time_ms: 1, row_count: rows.length, truncated: false },
            },
          };
        }
      );

      await renderScreen(<UsageScreen />);
      await waitFor(() => expect(screen.getByText('$5.00')).toBeTruthy());
      await waitFor(() => expect(screen.getAllByText('openai/gpt-5').length).toBeGreaterThan(0));

      nowValue += 10 * 60_000;
      switching = true;
      await fireEvent.press(screen.getByText('7D'));
      await waitFor(() => expect(newModelCalls).toBeGreaterThan(0));
      await act(async () => {});
      await act(async () => {});
      await waitFor(() =>
        expect(
          screen.getAllByText(/previous window/i, { includeHiddenElements: true }).length
        ).toBeGreaterThan(0)
      );

      await act(async () => {
        setIsFocused(false);
      });
      await act(async () => {
        setIsFocused(true);
      });

      await waitFor(() => expect(screen.getByText(/Updated 10 min/)).toBeTruthy(), {
        timeout: 5_000,
      });
      expect(screen.queryByText(/Updated just now/)).toBeNull();

      expect(screen.getByText('$5.00')).toBeTruthy();
    } finally {
      nowSpy.mockRestore();
      setIsFocused(true);
    }
  });
});

describe('the truncation notice reads the displayed window', () => {
  it('keeps the notice after a failed switch when the frozen window was capped', async () => {
    let failAll = false;
    const failure = new ApiError({
      kind: 'server',
      message: 'OpenRouter returned a server error.',
    });
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
      async (body: AnalyticsBodyShape) => {
        if (failAll) throw failure;
        if (!body.dimensions) {
          return {
            data: {
              data: [
                projectRow(
                  {
                    date__day: body.timeRange!.start,
                    total_usage: 10,
                    request_count: 100,
                    tokens_prompt: 1_000,
                    tokens_completion: 500,
                  },
                  body
                ),
              ],
              metadata: { query_time_ms: 1, row_count: 1, truncated: true },
            },
          };
        }
        const dimension = body.dimensions[0] ?? '';
        const rows =
          dimension === 'model'
            ? [{ model: 'openai/gpt-5', total_usage: 6, request_count: 60 }]
            : dimension === 'provider'
              ? [{ provider: 'provider-zed', total_usage: 4, request_count: 40 }]
              : [
                  {
                    api_key_id: 'k1',
                    api_key_id_label: 'key-one',
                    total_usage: 4,
                    request_count: 40,
                  },
                ];
        return {
          data: {
            data: rows.map((row) => projectRow(row, body)),
            metadata: { query_time_ms: 1, row_count: rows.length, truncated: true },
          },
        };
      }
    );

    await renderScreen(<UsageScreen />);
    await waitFor(() =>
      expect(
        screen.getByText(
          /partial result set for the trend, the model breakdown, the provider breakdown, the per-key breakdown/
        )
      ).toBeTruthy()
    );
    await waitFor(() => expect(screen.getAllByText('provider-zed').length).toBeGreaterThan(0));

    failAll = true;
    await fireEvent.press(screen.getByText('7D'));
    await waitFor(() =>
      expect(
        screen.getAllByText(/previous window/i, { includeHiddenElements: true }).length
      ).toBeGreaterThan(0)
    );

    expect(
      screen.getByText(
        /partial result set for the trend, the model breakdown, the provider breakdown, the per-key breakdown/
      )
    ).toBeTruthy();
    expect(screen.getAllByText('provider-zed').length).toBeGreaterThan(0);
  });

  it('does not borrow a new-window breakdown cap for previous-window rows held on screen', async () => {
    let switching = false;
    let newModelCalls = 0;
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
      async (body: AnalyticsBodyShape) => {
        if (!body.dimensions) {
          if (switching) return new Promise<never>(() => undefined);
          return {
            data: {
              data: [
                projectRow(
                  {
                    date__day: body.timeRange!.start,
                    total_usage: 5,
                    request_count: 10,
                    tokens_prompt: 100,
                    tokens_completion: 50,
                  },
                  body
                ),
              ],
              metadata: { query_time_ms: 1, row_count: 1, truncated: false },
            },
          };
        }
        if (switching && body.dimensions[0] === 'model') newModelCalls += 1;
        const rows =
          body.dimensions[0] === 'model'
            ? [{ model: 'openai/gpt-5', total_usage: 9, request_count: 10 }]
            : [];
        return {
          data: {
            data: rows.map((row) => projectRow(row, body)),
            metadata: {
              query_time_ms: 1,
              row_count: rows.length,
              truncated: switching && body.dimensions[0] === 'model',
            },
          },
        };
      }
    );

    await renderScreen(<UsageScreen />);
    await waitFor(() => expect(screen.getByText('$5.00')).toBeTruthy());
    await waitFor(() => expect(screen.getAllByText('openai/gpt-5').length).toBeGreaterThan(0));
    expect(screen.queryByText('Results were capped')).toBeNull();

    switching = true;
    await fireEvent.press(screen.getByText('7D'));
    await waitFor(() => expect(newModelCalls).toBeGreaterThan(0));
    await act(async () => {});
    await act(async () => {});
    await act(async () => {});

    await waitFor(() =>
      expect(
        screen.getAllByText(/previous window/i, { includeHiddenElements: true }).length
      ).toBeGreaterThan(0)
    );
    expect(screen.queryByText('Results were capped')).toBeNull();
    expect(screen.getByText('$5.00')).toBeTruthy();
  });
});

describe('a failed switch retains the breakdowns on the previous window too', () => {
  it('keeps donut and provider rows under Previous window when every new read fails', async () => {
    let failAll = false;
    const failure = new ApiError({
      kind: 'server',
      message: 'OpenRouter returned a server error.',
    });
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
      async (body: AnalyticsBodyShape) => {
        if (failAll) throw failure;
        if (!body.dimensions) {
          return {
            data: {
              data: [
                projectRow(
                  {
                    date__day: body.timeRange!.start,
                    total_usage: 5,
                    request_count: 10,
                    tokens_prompt: 100,
                    tokens_completion: 0,
                  },
                  body
                ),
              ],
              metadata: { query_time_ms: 1, row_count: 1, truncated: false },
            },
          };
        }
        const dimension = body.dimensions[0] ?? '';
        const rows =
          dimension === 'model'
            ? [{ model: 'openai/gpt-5', total_usage: 5, request_count: 10 }]
            : dimension === 'provider'
              ? [{ provider: 'provider-zed', total_usage: 5, request_count: 10 }]
              : [];
        return {
          data: {
            data: rows.map((row) => projectRow(row, body)),
            metadata: { query_time_ms: 1, row_count: rows.length, truncated: false },
          },
        };
      }
    );

    await renderScreen(<UsageScreen />);
    await waitFor(() => expect(screen.getAllByText('openai/gpt-5').length).toBeGreaterThan(0));
    await waitFor(() => expect(screen.getAllByText('provider-zed').length).toBeGreaterThan(0));

    failAll = true;
    await fireEvent.press(screen.getByText('7D'));

    await waitFor(() =>
      expect(
        screen.getAllByText(/previous window/i, { includeHiddenElements: true }).length
      ).toBeGreaterThan(0)
    );
    await waitFor(() => expect(screen.getAllByText('$5.00').length).toBeGreaterThan(0));
    expect(screen.getAllByText('openai/gpt-5').length).toBeGreaterThan(0);
    expect(screen.getAllByText('provider-zed').length).toBeGreaterThan(0);
    expect(screen.queryByText('OpenRouter returned a server error.')).toBeNull();
    expect(screen.getByLabelText('Spend by provider, Previous window')).toBeTruthy();
  });

  it('keeps latency and the provider panel on the displayed window during a failed 90D switch', async () => {
    let trendFails = false;
    const failure = new ApiError({
      kind: 'server',
      message: 'OpenRouter returned a server error.',
    });
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
      async (body: AnalyticsBodyShape) => {
        if (!body.dimensions) {
          if (trendFails) throw failure;
          return {
            data: {
              data: [
                projectRow(
                  {
                    date__day: body.timeRange!.start,
                    total_usage: 1,
                    request_count: 10,
                    avg_latency: 250,
                    tokens_prompt: 100,
                    tokens_completion: 0,
                  },
                  body
                ),
              ],
              metadata: { query_time_ms: 1, row_count: 1, truncated: false },
            },
          };
        }
        const dimension = body.dimensions[0] ?? '';
        const rows =
          dimension === 'provider'
            ? [{ provider: 'provider-zed', total_usage: 5, request_count: 10 }]
            : [];
        return {
          data: {
            data: rows.map((row) => projectRow(row, body)),
            metadata: { query_time_ms: 1, row_count: rows.length, truncated: false },
          },
        };
      }
    );

    await renderScreen(<UsageScreen />);
    await fireEvent.press(await screen.findByText('Latency'));
    await waitFor(() => expect(screen.getAllByText('250 ms').length).toBeGreaterThan(0));
    await waitFor(() => expect(screen.getAllByText('provider-zed').length).toBeGreaterThan(0));

    trendFails = true;
    await fireEvent.press(screen.getByText('90D'));
    await waitFor(() =>
      expect(
        screen.getAllByText(/previous window/i, { includeHiddenElements: true }).length
      ).toBeGreaterThan(0)
    );
    expect(screen.queryByText('Not available over 90 days')).toBeNull();
    expect(screen.getAllByText('250 ms').length).toBeGreaterThan(0);
    expect(screen.getAllByText('provider-zed').length).toBeGreaterThan(0);
  });

  it('re-freezes under a new credential epoch after discarding the old pair', async () => {
    let trendValue = 5;
    let trendFails = false;
    const failure = new ApiError({
      kind: 'server',
      message: 'OpenRouter returned a server error.',
    });
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
      async (body: AnalyticsBodyShape) => {
        if (!body.dimensions) {
          if (trendFails) throw failure;
          return {
            data: {
              data: [
                projectRow(
                  {
                    date__day: body.timeRange!.start,
                    total_usage: trendValue,
                    request_count: 10,
                    tokens_prompt: 100,
                    tokens_completion: 0,
                  },
                  body
                ),
              ],
              metadata: { query_time_ms: 1, row_count: 1, truncated: false },
            },
          };
        }
        return emptyResponse();
      }
    );

    await renderScreen(<UsageScreen />);
    await waitFor(() => expect(screen.getByText('$5.00')).toBeTruthy());

    trendFails = true;
    await fireEvent.press(screen.getByText('7D'));
    await waitFor(() =>
      expect(
        screen.getAllByText(/previous window/i, { includeHiddenElements: true }).length
      ).toBeGreaterThan(0)
    );

    trendFails = false;
    trendValue = 9;
    await act(async () => {
      useCredentialStore.setState({ epoch: useCredentialStore.getState().epoch + 1 });
    });
    await waitFor(() => expect(screen.getByText('$9.00')).toBeTruthy());

    trendFails = true;
    await fireEvent.press(screen.getByText('30D'));
    await waitFor(() =>
      expect(
        screen.getAllByText(/previous window/i, { includeHiddenElements: true }).length
      ).toBeGreaterThan(0)
    );
    await waitFor(() => expect(screen.getByText('$9.00')).toBeTruthy());
    expect(screen.queryByText('$5.00')).toBeNull();
  });
});

describe('the disconnected Connect action is single-entry', () => {
  it('pushes /connect once on a double-tap', async () => {
    await renderScreen(<UsageScreen />, { tier: null });
    await fireEvent.press(screen.getByText('Connect a key'));
    await fireEvent.press(screen.getByText('Connect a key'));
    expect(routerMock.push).toHaveBeenCalledTimes(1);
    expect(routerMock.push).toHaveBeenCalledWith({
      pathname: '/connect',
      params: { intent: 'management' },
    });
  });
});

describe('pull-to-refresh honours a server Retry-After wait', () => {
  it('does not refire waiting queries and still releases the latch', async () => {
    const failure = new ApiError({
      kind: 'rate_limited',
      message: 'OpenRouter is rate limiting this key.',
      retryAfterUntil: Date.now() + 60_000,
    });
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(async () => {
      throw failure;
    });

    await renderScreen(<UsageScreen />);
    await waitFor(() =>
      expect(screen.getAllByText('OpenRouter is rate limiting this key.')).toHaveLength(1)
    );

    (mockedOpenrouter.queryAnalytics as jest.Mock).mockClear();
    refreshControlOf()?.props.onRefresh?.();
    await waitFor(() => expect(refreshControlOf()?.props.refreshing).toBe(false));
    await act(async () => {});

    expect(mockedOpenrouter.queryAnalytics).not.toHaveBeenCalled();
  });
});

describe('unsafe model ids never route from Usage (bars and donut)', () => {
  it('renders a lone-surrogate id inert in both surfaces and never arms the latch', async () => {
    givenRowsByDimension(
      {
        model: [
          { model: 'a/\ud800b', total_usage: 10, request_count: 5, tokens_prompt: 100 },
          { model: 'vendor/a', total_usage: 5, request_count: 3, tokens_prompt: 50 },
        ],
      },
      [{ total_usage: 15, request_count: 8, tokens_prompt: 150, tokens_completion: 10 }]
    );
    await renderScreen(<UsageScreen />);
    await waitFor(() => expect(screen.getAllByText('vendor/a').length).toBeGreaterThan(0));
    (routerMock.push as jest.Mock).mockClear();

    expect(screen.getAllByText(/a\/.*b/).length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByRole('button', { name: /a\/.*b/ })).toBeNull();

    await fireEvent.press(screen.getAllByText(/a\/.*b/).at(-1)!);
    expect(routerMock.push).not.toHaveBeenCalled();
    await fireEvent.press(screen.getAllByText('vendor/a').at(-1)!);
    expect(routerMock.push).toHaveBeenCalledTimes(1);
    expect(routerMock.push).toHaveBeenCalledWith({
      pathname: '/model/[id]',
      params: { id: 'vendor/a' },
    });
  });
});

describe('the series waits for meta instead of double-firing on launch', () => {
  it('sends one series body, with no empty or unadvertised metrics, when meta omits request_count/byok_usage', async () => {
    givenApi({
      fetchAnalyticsMeta: metaWithMetrics(['total_usage', 'tokens_total', 'avg_latency'], {
        granularities: ['day'],
      }),
    });
    givenRowsByDimension({ model: [{ model: 'vendor/a', total_usage: 5, request_count: 3 }] }, [
      { total_usage: 5, tokens_total: 100 },
    ]);
    await renderScreen(<UsageScreen />);
    await waitFor(() => expect(screen.getAllByText('$5.00').length).toBeGreaterThan(0));
    await waitFor(() => expect(sentBodies().some((b) => b.dimensions)).toBe(true));
    await act(async () => {});

    expect(sentBodies().filter((b) => !b.dimensions)).toHaveLength(1);

    for (const body of sentBodies()) {
      const metrics = (body.metrics as string[] | undefined) ?? [];
      expect(metrics).not.toContain('');
      expect(metrics).not.toContain('byok_usage');
      expect(metrics).not.toContain('reasoning_tokens');
    }
  });
});

describe('the headline never claims a measurement nobody received', () => {
  it('dashes with a load-failure cause when the series failed beside succeeded breakdowns', async () => {
    const failure = new ApiError({
      kind: 'server',
      message: 'OpenRouter returned a server error.',
    });
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
      async (body: AnalyticsBodyShape) => {
        if (!body.dimensions) throw failure;
        return emptyResponse();
      }
    );
    await renderScreen(<UsageScreen />);
    await waitFor(() =>
      expect(screen.getByText('OpenRouter returned a server error.')).toBeTruthy()
    );

    expect(screen.getByLabelText(/Spend: —, Could not load this metric yet\./)).toBeTruthy();
    expect(screen.queryByLabelText(/reported no spend/)).toBeNull();
  });

  it('settles on a neutral offline dash instead of pulsing Loading while the series is paused offline', async () => {
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
      async (body: AnalyticsBodyShape) => {
        if (!body.dimensions) return new Promise<never>(() => undefined);
        return emptyResponse();
      }
    );
    await renderScreen(<UsageScreen />);

    await waitFor(() => expect(screen.getByText('No provider split')).toBeTruthy(), {
      timeout: 10_000,
    });
    onlineManager.setOnline(false);
    try {
      await waitFor(() =>
        expect(screen.getAllByText('You are offline.').length).toBeGreaterThan(0)
      );
      expect(screen.getByLabelText(/Spend: —, You are offline/)).toBeTruthy();
      expect(screen.queryByLabelText('Loading spend')).toBeNull();
    } finally {
      onlineManager.setOnline(true);
    }
    await act(async () => {});
  }, 20_000);
});

describe('a breakdown settled on the new window renders under its scope when the hero pauses offline', () => {
  it('shows the new model rows instead of pulsing a skeleton forever', async () => {
    let hangSeries = false;
    const releaseModel: { current: (() => void) | null } = { current: null };
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
      async (body: AnalyticsBodyShape) => {
        if (!body.dimensions) {
          if (hangSeries) return new Promise<never>(() => undefined);
          return {
            data: {
              data: [
                projectRow(
                  {
                    date__day: body.timeRange!.start,
                    total_usage: 5,
                    request_count: 10,
                    tokens_prompt: 100,
                    tokens_completion: 50,
                  },
                  body
                ),
              ],
              metadata: { query_time_ms: 1, row_count: 1, truncated: false },
            },
          };
        }
        if (body.dimensions[0] === 'model') {
          return new Promise((resolve) => {
            releaseModel.current = () =>
              resolve({
                data: {
                  data: [
                    projectRow(
                      { model: 'vendor/new-model', total_usage: 7, request_count: 3 },
                      body
                    ),
                  ],
                  metadata: { query_time_ms: 1, row_count: 1, truncated: false },
                },
              });
          });
        }
        return emptyResponse();
      }
    );
    await renderScreen(<UsageScreen />);
    await waitFor(() => expect(screen.getByText('$5.00')).toBeTruthy());
    await act(async () => {});

    hangSeries = true;
    await fireEvent.press(screen.getByText('7D'));
    await act(async () => {});
    releaseModel.current?.();

    await act(async () => {});
    expect(screen.queryByText('vendor/new-model')).toBeNull();

    onlineManager.setOnline(false);
    try {
      await waitFor(() =>
        expect(screen.getAllByText('vendor/new-model').length).toBeGreaterThan(0)
      );
      expect(screen.getByLabelText('Spend by model, Previous 7 completed days')).toBeTruthy();

      expect(screen.getByLabelText('Spend over time, Previous window')).toBeTruthy();
    } finally {
      onlineManager.setOnline(true);
    }
    await act(async () => {});
  });
});

describe('switching 90D back to 30D drops the 90-day advice', () => {
  it('shows the requested window skeleton/rows, never Switch-to-30D copy, while 30D loads', async () => {
    useAnalyticsRangeStore.setState({ usageRange: '90d' });
    let hangSeries = false;
    const releaseSeries: { current: (() => void) | null } = { current: null };
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
      async (body: AnalyticsBodyShape) => {
        if (!body.dimensions) {
          if (hangSeries) {
            return new Promise((resolve) => {
              releaseSeries.current = () =>
                resolve({
                  data: {
                    data: [
                      projectRow(
                        {
                          date__day: body.timeRange!.start,
                          total_usage: 9,
                          request_count: 11,
                          avg_latency: 250,
                          tokens_prompt: 100,
                          tokens_completion: 50,
                        },
                        body
                      ),
                    ],
                    metadata: { query_time_ms: 1, row_count: 1, truncated: false },
                  },
                });
            });
          }
          return {
            data: {
              data: [
                projectRow(
                  {
                    date__day: body.timeRange!.start,
                    total_usage: 5,
                    request_count: 10,
                    tokens_prompt: 100,
                    tokens_completion: 50,
                  },
                  body
                ),
              ],
              metadata: { query_time_ms: 1, row_count: 1, truncated: false },
            },
          };
        }
        if (body.dimensions[0] === 'provider') {
          return {
            data: {
              data: [
                projectRow({ provider: 'provider-zed', total_usage: 4, request_count: 4 }, body),
              ],
              metadata: { query_time_ms: 1, row_count: 1, truncated: false },
            },
          };
        }
        return emptyResponse();
      }
    );
    await renderScreen(<UsageScreen />);
    await waitFor(() => expect(screen.getByText('One point per week')).toBeTruthy());
    expect(screen.getByText(/Switch to 30D or 7D to see which providers/)).toBeTruthy();

    await fireEvent.press(screen.getByText('Latency'));
    await waitFor(() =>
      expect(
        screen.getByText(/not fetched over 90 days/, { includeHiddenElements: true })
      ).toBeTruthy()
    );

    hangSeries = true;
    await fireEvent.press(screen.getByText('30D'));

    expect(screen.queryByText('One point per week')).toBeNull();
    expect(screen.queryByText(/Switch to 30D or 7D/)).toBeNull();
    expect(screen.queryByText(/provider dimension only for windows/)).toBeNull();
    expect(
      screen.queryByText(/not fetched over 90 days/, { includeHiddenElements: true })
    ).toBeNull();
    expect(screen.getByLabelText('Loading latency over time')).toBeTruthy();
    expect(screen.getByLabelText('Loading providers')).toBeTruthy();

    releaseSeries.current?.();
    await waitFor(() => expect(screen.getAllByText('provider-zed').length).toBeGreaterThan(0));
    expect(screen.queryByText('One point per week')).toBeNull();
  });
});

describe('requested-window scope shows the short token and speaks the full label', () => {
  it('keeps the donut header on one line at 360dp while AT hears the whole window', async () => {
    const failure = new ApiError({
      kind: 'server',
      message: 'OpenRouter returned a server error.',
    });
    let failSeries = false;
    const releaseModel: { current: (() => void) | null } = { current: null };
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
      async (body: AnalyticsBodyShape) => {
        if (!body.dimensions) {
          if (failSeries) throw failure;
          return {
            data: {
              data: [
                projectRow(
                  {
                    date__day: body.timeRange!.start,
                    total_usage: 5,
                    request_count: 10,
                    tokens_prompt: 100,
                    tokens_completion: 50,
                  },
                  body
                ),
              ],
              metadata: { query_time_ms: 1, row_count: 1, truncated: false },
            },
          };
        }
        if (body.dimensions[0] === 'model') {
          return new Promise((resolve) => {
            releaseModel.current = () =>
              resolve({
                data: {
                  data: [
                    projectRow(
                      { model: 'vendor/new-model', total_usage: 7, request_count: 3 },
                      body
                    ),
                  ],
                  metadata: { query_time_ms: 1, row_count: 1, truncated: false },
                },
              });
          });
        }
        return emptyResponse();
      }
    );
    await renderScreen(<UsageScreen />);
    await waitFor(() => expect(screen.getByText('$5.00')).toBeTruthy());
    await act(async () => {});

    failSeries = true;
    await fireEvent.press(screen.getByText('24H'));
    await act(async () => {});
    releaseModel.current?.();

    await waitFor(() =>
      expect(screen.getByLabelText('Cost share by model, Previous 24 completed hours')).toBeTruthy()
    );
    expect(screen.getAllByText('vendor/new-model').length).toBeGreaterThan(0);

    expect(
      screen.getAllByText('24H', { includeHiddenElements: true }).length
    ).toBeGreaterThanOrEqual(2);
    expect(
      screen.queryByText('Previous 24 completed hours', { includeHiddenElements: true })
    ).toBeNull();
  });
});

describe('the model bars header never strands over a blank body', () => {
  it('hides Spend-by-model entirely when the shared model read failed (the donut owns the error)', async () => {
    const failure = new ApiError({
      kind: 'server',
      message: 'OpenRouter returned a server error.',
    });
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
      async (body: AnalyticsBodyShape) => {
        if (!body.dimensions) {
          return {
            data: {
              data: [
                projectRow(
                  {
                    date__day: body.timeRange!.start,
                    total_usage: 5,
                    request_count: 10,
                    tokens_prompt: 100,
                    tokens_completion: 50,
                  },
                  body
                ),
              ],
              metadata: { query_time_ms: 1, row_count: 1, truncated: false },
            },
          };
        }
        if (body.dimensions[0] === 'model') throw failure;
        return emptyResponse();
      }
    );
    await renderScreen(<UsageScreen />);
    await waitFor(() =>
      expect(screen.getAllByText('OpenRouter returned a server error.')).toHaveLength(1)
    );
    expect(screen.getByLabelText('Cost share by model')).toBeTruthy();
    expect(screen.queryByLabelText('Spend by model')).toBeNull();
    expect(screen.queryByText('Spend by model')).toBeNull();
    expect(screen.getByLabelText('Spend by provider')).toBeTruthy();
  });
});

describe('unreported spend with every tie-break at zero claims no ordering', () => {
  it('drops the ranked-by claim from all three captions', async () => {
    givenRowsByDimension(
      {
        model: [{ model: 'vendor/a', request_count: 0 }],
        provider: [{ provider: 'acme', request_count: 0 }],
        api_key_id: [{ api_key_id: 'k1', api_key_id_label: 'key-one', request_count: 0 }],
      },
      [{ request_count: 0, tokens_prompt: 0, tokens_completion: 0 }]
    );
    await renderScreen(<UsageScreen />);
    await waitFor(() => expect(screen.getByText(/No spend figure to split by model/)).toBeTruthy());
    expect(screen.queryByText(/Spend not reported — ranked by/)).toBeNull();

    expect(screen.getAllByText('Spend not reported', { includeHiddenElements: true })).toHaveLength(
      4
    );
  });
});

describe('peak captions use the right preposition for weekly buckets', () => {
  it('says peak $12.30 in week of … in both the visible caption and its label', async () => {
    useAnalyticsRangeStore.setState({ usageRange: '90d' });
    givenRowsByDimension({}, [
      { total_usage: 12.3, request_count: 10, tokens_prompt: 100, tokens_completion: 10 },
    ]);
    await renderScreen(<UsageScreen />);
    await waitFor(() => expect(screen.getAllByText(/peak \$12\.30/).length).toBeGreaterThan(0));
    const visible = screen.getAllByText(/peak \$12\.30/).map((node) => String(node.props.children));
    expect(visible.some((text) => text.includes('peak $12.30 in week of'))).toBe(true);
    expect(visible.every((text) => !text.includes('peak $12.30 on week of'))).toBe(true);
    expect(screen.getByLabelText(/peak \$12\.30 in week of/)).toBeTruthy();
    expect(screen.queryByLabelText(/peak \$12\.30 on week of/)).toBeNull();
  });
});

describe('metric announcements fire on change, not on every tab return', () => {
  it('stays silent on a plain blur→focus return with the metric untouched', async () => {
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      givenRowsByDimension({}, [
        { total_usage: 5, request_count: 10, tokens_prompt: 100, tokens_completion: 50 },
      ]);
      await renderScreen(<UsageScreen />);
      await waitFor(() => expect(screen.getByText('$5.00')).toBeTruthy());
      announceSpy.mockClear();

      await act(async () => {
        setIsFocused(false);
      });
      await act(async () => {
        setIsFocused(true);
      });
      await act(async () => {});

      const messages = announceSpy.mock.calls.map((call) => call[0] as string);
      expect(messages.filter((m) => m.startsWith('Spend:') || m.startsWith('Requests:'))).toEqual(
        []
      );
    } finally {
      announceSpy.mockRestore();
      setIsFocused(true);
    }
  });
});

describe('the free-spend promoted stats fit a phone column', () => {
  it('gaps the Requests/Tokens row by lg (16), not xxxl (32)', async () => {
    givenRowsByDimension({}, [
      { total_usage: 0, request_count: 10, tokens_prompt: 100, tokens_completion: 50 },
    ]);
    await renderScreen(<UsageScreen />);
    await waitFor(() => expect(screen.getByText('All usage free in this window')).toBeTruthy());

    const styles: unknown[] = [];
    const walk = (node: ReturnType<typeof screen.getByTestId>): void => {
      const props = node.props as { style?: unknown };
      if (props.style) styles.push(props.style);
      node.children.forEach((child) => {
        if (typeof child !== 'string') walk(child);
      });
    };
    walk(screen.getByTestId('usage-screen'));
    const promoted = styles
      .map((style) => StyleSheet.flatten(style as never))
      .find(
        (flat) =>
          (flat as { flexWrap?: string }).flexWrap === 'wrap' &&
          (flat as { flexDirection?: string }).flexDirection === 'row' &&
          (flat as { marginTop?: number }).marginTop === 8
      ) as { gap?: number } | undefined;
    expect(promoted).toBeTruthy();

    expect(promoted?.gap).toBe(16);
  });
});
