/**
 * Usage tab — the analytics screen.
 *
 * The behaviour defended here is **which analytics query the screen asks for**.
 * A ranking query and a time-series query over the same metrics and dimensions
 * return different row shapes, and getting that wrong is invisible: the server
 * answers 200 either way, and the screen renders a plausible, wrong chart.
 *
 * Concretely, `useAnalytics` takes a `granular` flag. A ranking ("top models",
 * "by provider", "by API key") must send **no** `granularity`, because with one
 * the engine returns a row per (bucket × dimension value) and `group_limit`
 * then truncates models *within each day* rather than across the period — so
 * the list was really "each day's top models", and the donut's centre total was
 * the sum of a per-bucket cut. The trend chart, by contrast, must keep its
 * granularity, or it has no time axis at all.
 */

import { onlineManager } from '@tanstack/react-query';
import { act, fireEvent, screen } from '@testing-library/react-native';
import React from 'react';
import { AccessibilityInfo } from 'react-native';

import UsageScreen from '@/app/(tabs)/usage';
import { ApiError } from '@/lib/api/errors';
import { buildTimeRange, formatBucketLabel } from '@/lib/format/dates';
import { useAnalyticsRangeStore } from '@/state/analyticsRange';
import { useCredentialStore } from '@/state/credential';
import {
  givenApi,
  mockedOpenrouter,
  renderScreen,
  resetApi,
  routerMock,
  waitFor,
} from '@/testing/screen';

/** Every `/analytics/query` body the screen has sent, in order. */
function sentBodies(): Record<string, unknown>[] {
  return (mockedOpenrouter.queryAnalytics as jest.Mock).mock.calls.map(
    (call) => call[0] as Record<string, unknown>
  );
}

/**
 * Waits until the screen has issued a query carrying `dimension`, then returns
 * that request's body.
 *
 * Waiting on a bare `toHaveBeenCalled` is not enough: the screen fires four
 * analytics queries in one render pass and they resolve in separate ticks, so
 * the first to land satisfies that assertion while the one under test is still
 * in flight. The test then read `undefined` and failed *intermittently*,
 * depending on tick order — the worst failure mode a suite can have.
 */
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

/**
 * A **fresh** response object per call.
 *
 * Handing the same object to all four queries let react-query's structural
 * sharing hand the *same* `data` array reference back to the screen, and the
 * screen's `adaptRows` is a pure copy — but the screen test then mutated it
 * and the next test in the file read the mutation. A shared fixture is a
 * shared bug; the factory makes each test's data its own.
 */
const emptyResponse = () => ({
  data: { data: [], metadata: { query_time_ms: 1, row_count: 0, truncated: false } },
});

interface AnalyticsBodyShape {
  dimensions?: string[];
  metrics?: string[];
  timeRange?: { start: string };
}

/**
 * Projects a fixture row onto the wire shape the screen actually asked for:
 * only the requested metrics, the requested dimension (and its `<dim>_label`
 * companion), and the bucket column survive. The real engine never returns a
 * column nobody requested — a metric the account's meta does not advertise is
 * filtered out of the request by the screen, so it reads back as absent
 * (zeros), exactly as on device. Returning rows verbatim instead made the
 * mock more generous than the wire: a regression that dropped
 * `tokens_prompt` from the ranking request still "passed" the zero-spend
 * ordering test because the mock handed the column back anyway.
 */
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

/**
 * Answers each analytics query by the dimension it was asked for, so a test
 * can stage a trend, a model ranking, a provider ranking and a per-key
 * ranking with different row sets behind one mock.
 */
function givenRowsByDimension(
  rowsByDimension: Record<string, Record<string, unknown>[]>,
  trendRows: Record<string, unknown>[] = [],
  options: { truncatedModel?: boolean } = {}
) {
  (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
    async (body: AnalyticsBodyShape) => {
      if (!body.dimensions) {
        return {
          data: {
            data: trendRows.map((row) =>
              projectRow({ date__day: body.timeRange!.start, ...row }, body)
            ),
            metadata: { query_time_ms: 1, row_count: trendRows.length, truncated: false },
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
            truncated: dimension === 'model' ? (options.truncatedModel ?? false) : false,
          },
        },
      };
    }
  );
}

/** The `RefreshControl` the screen's ScrollView is actually wired with. */
function refreshControlOf() {
  const root = screen.getByTestId('usage-screen');
  return (
    root.props as {
      refreshControl?: { props: { onRefresh?: () => void; refreshing?: boolean } };
    }
  ).refreshControl;
}

/** The visible text of every rendered node matching `pattern`, in tree order. */
function textsOf(pattern: RegExp): string[] {
  return screen
    .getAllByText(pattern)
    .map((node) => node.props.children as string)
    .filter((child): child is string => typeof child === 'string');
}

beforeEach(() => {
  resetApi();
  // The range lives in a module-level store now, so a test that widens it
  // would otherwise leak its window into the next test's render.
  useAnalyticsRangeStore.setState({ overviewRange: '7d', usageRange: '30d' });
  givenApi({
    queryAnalytics: emptyResponse(),
    fetchAnalyticsMeta: {
      // `tokens_prompt` / `tokens_completion` / `reasoning_tokens` are listed
      // because the screen is *expected* to rely on them (zero-spend ranking
      // tie-breaks, the per-request card): with the projecting mock, a column
      // absent from meta is never requested and reads back as zero, so the
      // fixture has to advertise what the relied-upon tests actually need.
      metrics: [
        { name: 'total_usage' },
        { name: 'request_count' },
        { name: 'tokens_total' },
        { name: 'tokens_prompt' },
        { name: 'tokens_completion' },
        { name: 'reasoning_tokens' },
        { name: 'avg_latency' },
      ],
      dimensions: [{ name: 'model' }, { name: 'provider' }, { name: 'api_key_id' }],
      granularities: [{ name: 'day' }, { name: 'hour' }, { name: 'week' }],
      operators: [],
    },
  });
});

describe('a connected management key', () => {
  it('asks for the trend bucketed, so the chart has a time axis', async () => {
    await renderScreen(<UsageScreen />);
    // The one request with no `dimensions` is the trend.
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
    // The load-bearing assertion. With `granularity: 'day'` this returns one
    // row per (day × model) and the top-N cut is applied per day, so a model
    // that spent all week on one route could be absent from a period it
    // dominated — and the totals would be wrong with nothing saying why.
    await renderScreen(<UsageScreen />);
    const byModel = await givenQueryFor('model');
    expect(byModel.granularity).toBeUndefined();
  });

  it('asks for the per-key breakdown by the dimension the API knows', async () => {
    // `api_key` is not a dimension OpenRouter has; `api_key_id` is. The wrong
    // name renders as a real chart with a single "unknown" bar.
    await renderScreen(<UsageScreen />);
    await givenQueryFor('api_key_id');
    expect(
      sentBodies().some((b) => (b.dimensions as string[] | undefined)?.includes('api_key'))
    ).toBe(false);
  });

  it('does not send a group_limit on a ranking query', async () => {
    // `group_limit` on a non-granular request caps the *period*. Combined with
    // a granularity it silently caps each day instead, which is the bug above.
    await renderScreen(<UsageScreen />);
    const byModel = await givenQueryFor('model');
    // `groupLimit` is the key the hook builds; asserting the *snake_case* name
    // here was vacuous — it is not a property of the input object at all, so
    // the assertion could not fail whatever the hook sent.
    expect(byModel.groupLimit).toBeUndefined();
    expect(byModel.limit).toBe(200);
  });

  it('asks for the provider and per-key rankings without a granularity, ordered by spend', async () => {
    // The model assertions above pin only one of the three rankings. The
    // provider and per-key breakdowns are period rankings too, so they carry
    // the same contract — no `granularity` (one row per dimension value
    // across the window, not per bucket), no `groupLimit`, `limit: 100`, and
    // `orderBy` on the spend column the screen resolved from meta
    // (`total_usage` here, the first candidate `columns.spend` picks).
    // Without the `orderBy` the engine's default ordering is the only thing
    // standing between the bars and an arbitrary order.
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
  /** Answers only the trend query, so one branch at a time is reachable. */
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
    // A window full of free-model traffic: requests happened, nothing was
    // billed. §7.2 asks for the two sentences *differently* on purpose ("No
    // requests in this period." vs "No spend recorded in this period."), and
    // saying the first here would be false.
    givenTrendRows([{ total_usage: 0, request_count: 5 }]);

    await renderScreen(<UsageScreen />);

    await waitFor(() => expect(screen.getByText('All requests free in this window')).toBeTruthy());
    expect(screen.queryByText('No spend recorded in this period.')).toBeNull();
    expect(screen.queryByText('No requests in this period.')).toBeNull();
    // The money hero is demoted on the Spend metric: one honest caption, and
    // the requests that actually happened promoted beside it.
    expect(screen.getByText('All usage free in this window')).toBeTruthy();
    expect(screen.getAllByText('5').length).toBeGreaterThan(0);
    // The free-traffic chart empty offers the metric that has data.
    const showRequests = screen.getByText('Show requests');
    await fireEvent.press(showRequests);
    await waitFor(() => expect(screen.queryByText('All requests free in this window')).toBeNull());
  });

  it('moves focus to the chart and announces when Show requests remedies the metric', async () => {
    // The remedy button unmounts itself on press, which drops screen-reader
    // focus to the top of the screen. The pending-focus flag must move focus
    // to the chart section (iOS) and announce the new metric on every
    // platform once the requests commit lands.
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

      await fireEvent.press(screen.getByText('Show requests'));
      await waitFor(() =>
        expect(screen.queryByText('All requests free in this window')).toBeNull()
      );
      await waitFor(() => expect(focusSpy).toHaveBeenCalled());
      expect(announceSpy).toHaveBeenCalledWith('Now showing requests');
    } finally {
      focusSpy.mockRestore();
      announceSpy.mockRestore();
    }
  });

  it('reports a failed read as a failure, not as a measurement of nothing', async () => {
    // The order of the old branches made this unreachable: `hasValue` is false
    // while a query is in flight or failed, so the "this account reported
    // nothing" panel sat ahead of both the skeleton and the error and
    // pre-empted them. A first load announced a measurement nobody had made
    // yet, and a failed request announced it permanently.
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
    // The account reports latency but no request count, so there is no
    // denominator for a weighted mean. The headline used to fall back to `0`
    // and print "0 ms" — a measurement of nothing — while the caption
    // underneath explained that the average could not be computed.
    givenApi({
      fetchAnalyticsMeta: {
        metrics: [{ name: 'total_usage' }, { name: 'avg_latency' }],
        dimensions: [{ name: 'model' }],
        granularities: [{ name: 'day' }],
        operators: [],
      },
    });
    givenTrendRows([{ avg_latency: 1200 }]);

    await renderScreen(<UsageScreen />);
    await fireEvent.press(await screen.findByText('Latency'));

    await waitFor(() => expect(screen.getByLabelText(/^Latency: —,/)).toBeTruthy());
    expect(screen.getByText(/No request counts reported/)).toBeTruthy();
  });

  it('keeps the latency caveat in the accessibility tree when latency is unavailable', async () => {
    // The spend explainer duplicates the headline's label, so it is hidden
    // from AT. Over 90 days the caption is replaced by the latency caveat —
    // a different sentence the headline label does not carry — so hiding it
    // would leave screen-reader users never hearing why latency is missing.
    givenTrendRows([{ total_usage: 5, request_count: 10, avg_latency: 1200 }]);
    await renderScreen(<UsageScreen />);
    await waitFor(() => expect(screen.getByText('$5.00')).toBeTruthy());
    const explain = screen.getByText(
      'Credits charged across every model and provider in this range, in USD.',
      { includeHiddenElements: true }
    );
    expect(explain.props.accessibilityElementsHidden).toBe(true);

    await fireEvent.press(screen.getByText('90D'));
    await fireEvent.press(await screen.findByText('Latency'));
    const caveat = await screen.findByText(/only reports latency for windows of 31 days or less/);
    expect(caveat.props.accessibilityElementsHidden).not.toBe(true);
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

    await waitFor(() => expect(screen.getByLabelText(/Show absolute time/)).toBeTruthy());
    const title = screen.getByText('Usage');
    expect(title.props.accessibilityRole).toBe('header');
    // One freshness timestamp on the whole screen — the hero used to print
    // a second one from a different query, beside bucket jargon.
    expect(screen.getAllByLabelText(/Show absolute time/)).toHaveLength(1);
    expect(screen.queryByText(/buckets/)).toBeNull();
    expect(screen.queryByText(/total across/)).toBeNull();
  });

  it('renders no per-request card before the series has answered', async () => {
    await renderScreen(<UsageScreen />);
    await waitFor(() => expect(screen.getByText('No spend data in this range')).toBeTruthy());
    expect(screen.queryByText('Per-request shape')).toBeNull();
  });
});

describe('zero-spend rankings', () => {
  it('orders by tokens/requests, names the metric, and shows no 0% share', async () => {
    // Insertion order is deliberately wrong: at an all-$0 grand total the
    // old sort left "4 req" sitting above 26,389 requests.
    const modelRows = [
      { model: 'vendor0/model-0', total_usage: 0, request_count: 9, tokens_prompt: 100 },
      { model: 'vendor9/model-9', total_usage: 0, request_count: 1, tokens_prompt: 90_000 },
      { model: 'vendor3/model-3', total_usage: 0, request_count: 2, tokens_prompt: 30_000 },
      ...Array.from({ length: 7 }, (_, i) => ({
        model: `filler${i}/model-f${i}`,
        total_usage: 0,
        request_count: 1,
        tokens_prompt: 10 + i,
      })),
    ];
    givenRowsByDimension(
      {
        model: modelRows,
        provider: [
          { provider: 'SmallProvider', total_usage: 0, request_count: 2, tokens_prompt: 10 },
          { provider: 'ScaleDown', total_usage: 0, request_count: 300, tokens_prompt: 5_000 },
        ],
        api_key_id: [
          { api_key_id: 'key-small', total_usage: 0, request_count: 4 },
          { api_key_id: 'key-big', total_usage: 0, request_count: 26_389 },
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

    // No "$0.00 0%" wall: shares are suppressed at a zero grand total, the
    // donut is hidden behind the one honest line, and the folded tail is a
    // plain tertiary row, not a dead button.
    expect(screen.queryByText(/0%/)).toBeNull();
    expect(screen.queryByText('total')).toBeNull();
    expect(screen.getAllByText(/All usage free in this window/).length).toBeGreaterThan(0);
    expect(screen.getByText('2 more')).toBeTruthy();
    // Inert row is one grouped label, not a button (#30).
    const grouped = screen.getByLabelText(/2 more/);
    expect(grouped.props.accessibilityRole).not.toBe('button');

    // Below the breakdowns, the per-request card reads the zero honestly.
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

    // The entity appears at least twice: legend row and ranked-bar label.
    await waitFor(() =>
      expect(screen.getAllByText('openai/gpt-5').length).toBeGreaterThanOrEqual(2)
    );
    expect(screen.getByText('total')).toBeTruthy();
    expect(screen.getAllByText('60.0%').length).toBeGreaterThan(0);
  });

  it('labels a capped centre as a partial total, with the note at the donut', async () => {
    // The centre figure is the sum of a `limit: 200` query. When OpenRouter
    // reports the result truncated, calling that sum "total" at the donut —
    // far below the top-of-screen notice that may have scrolled away —
    // presents a partial sum as the period total.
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

    // The next window never answers, so the screen is parked in the
    // placeholder state a range switch passes through.
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
      () => new Promise<never>(() => undefined)
    );
    await fireEvent.press(screen.getByText('7D'));

    await waitFor(
      () => {
        expect(screen.getAllByText('Showing previous window').length).toBeGreaterThan(0);
        // The old window's figure is still the one on screen — labelled as
        // such, not dressed in the new range's name at full opacity.
        expect(screen.getByText('$5.00')).toBeTruthy();
      },
      { timeout: 5_000 }
    );

    // The chart stays on the *previous* window's axis: its peak caption
    // names the previous window's first bucket, not the new window's start
    // (into which a rebased series would clamp the old rows). The caption
    // text matches at more than one level of the ui `Text` tree, so every
    // match's flattened text is checked rather than one node.
    const flattenText = (value: unknown): string =>
      typeof value === 'string'
        ? value
        : Array.isArray(value)
          ? value.map(flattenText).join('')
          : '';
    const captionTexts = screen
      .getAllByText(/peak \$5\.00/)
      .map((node) => flattenText(node.props.children));
    const previousStartLabel = formatBucketLabel(buildTimeRange('30d').start, 'day');
    const newStartLabel = formatBucketLabel(buildTimeRange('7d').start, 'day');
    expect(captionTexts.some((text) => text.includes(previousStartLabel))).toBe(true);
    expect(captionTexts.every((text) => !text.includes(newStartLabel))).toBe(true);

    // The switch is announced outright: a container `busy` state is never
    // exposed by assistive technology, so the screen speaks the transition.
    expect(announceSpy).toHaveBeenCalledWith('Showing previous window while the new range loads');

    // Headed sections carry the state in their scope token ("Previous
    // window"); the note sentence itself now lives only in the two
    // unheaded slots (hero + per-request card), always mounted so the
    // toggle never shifts layout.
    expect(screen.getAllByLabelText(/, Previous window/)).toHaveLength(4);
    expect(screen.getAllByText('Showing previous window')).toHaveLength(2);
  });
});

describe('the rolling window', () => {
  const trendEnds = (): string[] =>
    sentBodies()
      .filter((body) => !body.dimensions)
      .map((body) => (body.timeRange as { end: string }).end);

  it('rolls the 30d window at UTC midnight instead of polling the frozen one', async () => {
    // The explicit `timeRange` this screen passes the hook used to be
    // memoised on `[range]` alone, so mounted-all-session (NativeTabs) the
    // window froze at mount: after midnight the closed days never aged out
    // and every later request repeated the stale window. The bucket roll
    // must re-issue the queries over the rolled window.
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
  });
});

describe('the warm-tick burst is staggered behind the primary series', () => {
  const dimensionIndex = (bodies: Record<string, unknown>[], dimension: string): number =>
    bodies.findIndex((b) => (b.dimensions as string[] | undefined)?.includes(dimension));

  it('fires the series first and holds every breakdown until it settles', async () => {
    // The primary (above-the-fold) read stays in flight while the test
    // flushes ticks: if the breakdowns were still on the same warm tick,
    // their bodies would already be in the call log by now.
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
    // Above the fold is not delayed: the series request went out on the
    // warm tick…
    expect(beforeSettle.some((b) => !b.dimensions)).toBe(true);
    // …but none of the three breakdowns did.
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

    // Order, from the call log itself: the series body precedes every
    // breakdown body, so the stagger is a fact about the wire, not about
    // which skeleton happened to paint first.
    const bodies = sentBodies();
    const seriesIndex = bodies.findIndex((b) => !b.dimensions);
    expect(seriesIndex).toBeLessThan(dimensionIndex(bodies, 'model'));
    expect(seriesIndex).toBeLessThan(dimensionIndex(bodies, 'provider'));
    expect(seriesIndex).toBeLessThan(dimensionIndex(bodies, 'api_key_id'));
  });

  it('releases the breakdowns when the series fails rather than stranding them behind it', async () => {
    // "Settles" includes failure: the breakdowns answer independently and
    // render their own states, so a dead chart read must not suppress them.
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
    // The series failure still surfaces in its own section.
    await waitFor(() =>
      expect(screen.getByText('OpenRouter returned a server error.')).toBeTruthy()
    );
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
});

describe('a regular key', () => {
  it('shows the gate and issues no analytics query at all', async () => {
    await renderScreen(<UsageScreen />, { tier: 'regular' });
    // The gate renders synchronously, so the assertion is on the *screen*, not
    // on the absence of a call. Asserting "not called" immediately after a
    // render is a race: a query that was about to fire would still have fired
    // by the time the assertion ran on a slow machine and not on a fast one.
    // Once the gate is on screen and a tick has passed, the call count is a
    // fact rather than a race.
    await waitFor(() => expect(screen.getByText('Create a Management key')).toBeTruthy());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockedOpenrouter.queryAnalytics).not.toHaveBeenCalled();
  });
});

describe('the credential-checking gate', () => {
  it('shows a retryable error, not an endless skeleton, when the first check fails', async () => {
    // A first probe transport failure leaves `checking` + no profile + an
    // error. Gating on `credentialPending` alone stranded this state on a
    // bare skeleton with no way to retry; the gate must read the error.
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

  it('does not claim no account is connected while a check is in flight with a stored profile', async () => {
    // Checking *with* a profile (vault failure / reconnect): `connected` is
    // false, so the old pending gate fell through to the NoKeyState and told
    // a connected user they had no account. The honest states are the
    // skeleton (no error) or the error — never the disconnected copy.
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

    // Offline, TanStack pauses the observer refetches and their promises
    // never settle until reconnect. The refresh latch must release anyway
    // (`settleOrPaused`), or the spinner and every retry hang for the whole
    // airplane-mode session.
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
    // Meta drives which columns are requested; a pull that never refetched
    // it pinned the fallback columns for the whole visit.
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
      expect(
        screen.getByText(
          'No positive spend to split by model — negative values are excluded from the ring.'
        )
      ).toBeTruthy()
    );
    // True-zero copy gates on every value being exactly 0.
    expect(screen.queryByText(/All \$0 · ranked by/)).toBeNull();
    expect(
      screen.queryByText('All usage free in this window — no spend to split by model.')
    ).toBeNull();
    expect(screen.queryByText(/all \$0/i)).toBeNull();
    // The per-request reading names the credit, not a "fraction of a cent".
    expect(screen.getByText('Net credit in this window — refunds outweigh charges.')).toBeTruthy();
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
    // The full hash appears in no visible text and no accessibility label —
    // the strings a hierarchy dump or a screen reader would speak. (React
    // element keys and the query cache also hold the id internally; neither
    // is rendered or announced, so the walk follows only host `children`
    // and `accessibilityLabel`s.)
    const visible: string[] = [];
    const collect = (node: unknown): void => {
      if (typeof node === 'string') {
        visible.push(node);
        return;
      }
      if (Array.isArray(node)) {
        node.forEach(collect);
        return;
      }
      if (node !== null && typeof node === 'object') {
        const record = node as { props?: { accessibilityLabel?: unknown }; children?: unknown };
        if (typeof record.props?.accessibilityLabel === 'string') {
          visible.push(record.props.accessibilityLabel);
        }
        collect(record.children);
      }
    };
    collect(screen.toJSON());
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
    // The provider empty state uses consequence language, not API jargon.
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

    // Background refetch fails: TanStack retains the cached rows and sets
    // `error` — the state FreshnessNote already explains. The card must not
    // unmount with them.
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
    // Meta does not advertise the token columns, so the screen cannot ask
    // for them and the ranking read returns no token figures at all. With a
    // wire-faithful mock the order is decided by requests; a generous mock
    // would have kept ordering by the unrequested tokens_prompt values.
    givenApi({
      fetchAnalyticsMeta: {
        metrics: [{ name: 'total_usage' }, { name: 'request_count' }, { name: 'tokens_total' }],
        dimensions: [{ name: 'model' }, { name: 'provider' }, { name: 'api_key_id' }],
        granularities: [{ name: 'day' }],
        operators: [],
      },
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
        { total_usage: 5, request_count: 10, tokens_prompt: 100, tokens_completion: 50 },
      ]);
      await renderScreen(<UsageScreen />);
      await waitFor(() => expect(screen.getByText('$5.00')).toBeTruthy());
      announceSpy.mockClear();

      await fireEvent.press(screen.getByText('Requests'));
      await waitFor(() => expect(announceSpy).toHaveBeenCalledWith('Requests: 10'));
      // The explainer caption is hidden from the a11y traversal (the headline
      // carries it in its label), so it is asserted through that label.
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
    // One query has answered, another is still pending when connectivity
    // drops. The pending section must say "offline" with a retry instead of
    // pulsing a skeleton until reconnect — the screen-level offline state
    // only covers the nothing-loaded case.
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
      screen.getByText(/Every total on this screen excludes whatever was cut off/)
    ).toBeTruthy();
    expect(screen.queryByText(/Shorten the range or split it/)).toBeNull();
    expect(screen.queryByText(/Every total above and below/)).toBeNull();
  });
});
