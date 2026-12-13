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

import { act, fireEvent, screen } from '@testing-library/react-native';
import React from 'react';
import { AccessibilityInfo } from 'react-native';

import UsageScreen from '@/app/(tabs)/usage';
import { ApiError } from '@/lib/api/errors';
import { buildTimeRange, formatBucketLabel } from '@/lib/format/dates';
import { useAnalyticsRangeStore } from '@/state/analyticsRange';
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
    async (body: { dimensions?: string[]; timeRange?: { start: string } }) => {
      if (!body.dimensions) {
        return {
          data: {
            data: trendRows.map((row) => ({ date__day: body.timeRange!.start, ...row })),
            metadata: { query_time_ms: 1, row_count: trendRows.length, truncated: false },
          },
        };
      }
      const dimension = body.dimensions[0] ?? '';
      const rows = rowsByDimension[dimension] ?? [];
      return {
        data: {
          data: rows,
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
      metrics: [
        { name: 'total_usage' },
        { name: 'request_count' },
        { name: 'tokens_total' },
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
});

describe('the empty verdict is a claim about the data, not about the request', () => {
  /** Answers only the trend query, so one branch at a time is reachable. */
  function givenTrendRows(rows: Record<string, unknown>[]) {
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
      async (body: { dimensions?: string[]; timeRange?: { start: string } }) => {
        if (!body.dimensions) {
          return {
            data: {
              data: rows.map((row) => ({ date__day: body.timeRange!.start, ...row })),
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

    await waitFor(() =>
      expect(screen.getByText('Spend by model — all $0, ranked by tokens')).toBeTruthy()
    );
    expect(screen.getByText('Spend by provider — all $0, ranked by tokens')).toBeTruthy();
    expect(screen.getByText('Spend by API key — all $0, ranked by requests')).toBeTruthy();
    // The donut heading is retitled honestly for a free-traffic window.
    expect(screen.queryByText('Cost share by model')).toBeNull();
    expect(screen.getByText('Cost share by model — all $0')).toBeTruthy();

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
    expect(screen.queryByLabelText(/2 more/)).toBeNull();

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
    await waitFor(() => expect(screen.getByText('Create a management key')).toBeTruthy());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockedOpenrouter.queryAnalytics).not.toHaveBeenCalled();
  });
});
