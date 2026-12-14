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

  it('dashes the free-spend hero tokens when the token pair is half-reported', async () => {
    // Prompt-only rows: the prompt+completion sum is a partial figure, not
    // the window's token total. The promoted Tokens stat must dash and say
    // "not reported" rather than print the confident partial sum.
    givenTrendRows([{ total_usage: 0, request_count: 5, tokens_prompt: 5_000 }]);

    await renderScreen(<UsageScreen />);

    await waitFor(() => expect(screen.getByText('All usage free in this window')).toBeTruthy());
    expect(screen.getByText('Tokens not reported')).toBeTruthy();
    expect(screen.queryByText('5K')).toBeNull();
  });

  it('does not call a BYOK-only window free', async () => {
    // $0 of credit spend beside positive BYOK spend is not free traffic:
    // the series read requests `byok_usage` (advertised here in meta) so
    // `summarizeRows`' BYOK limb can engage, and neither free claim —
    // the demoted hero nor the chart's "All requests free" empty state —
    // may fire over it.
    givenApi({
      fetchAnalyticsMeta: {
        metrics: [
          { name: 'total_usage' },
          { name: 'request_count' },
          { name: 'tokens_total' },
          { name: 'tokens_prompt' },
          { name: 'tokens_completion' },
          { name: 'reasoning_tokens' },
          { name: 'byok_usage' },
          { name: 'avg_latency' },
        ],
        dimensions: [{ name: 'model' }, { name: 'provider' }, { name: 'api_key_id' }],
        granularities: [{ name: 'day' }, { name: 'hour' }, { name: 'week' }],
        operators: [],
      },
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

      announceSpy.mockClear();
      await fireEvent.press(screen.getByText('Show requests'));
      await waitFor(() =>
        expect(screen.queryByText('All requests free in this window')).toBeNull()
      );
      await waitFor(() => expect(focusSpy).toHaveBeenCalled());
      // Exactly one announcement, owned by the remedy: the generic metric
      // effect ("Requests: 5") must be suppressed in the same commit, not
      // spoken over/under it. A bare `toHaveBeenCalledWith` passed with the
      // double-announce in place, which is how it survived.
      expect(announceSpy.mock.calls.map((call) => call[0])).toEqual(['Now showing requests']);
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
    expect(
      screen.getByText(/No request counts reported/, { includeHiddenElements: true })
    ).toBeTruthy();
    // The label carries the *cause*, not the generic metric definition:
    // a dash beside "weighted by requests" would explain the metric while
    // never saying why there is no figure.
    expect(
      screen.getByLabelText(
        'Latency: —, No request counts reported, so a weighted average cannot be computed.'
      )
    ).toBeTruthy();
  });

  it('keeps the latency caveat in the accessibility tree when latency is unavailable', async () => {
    // The explainer caption duplicates the headline's label, so it is
    // hidden from AT — for *every* unavailable cause now: over 90 days
    // the caption's latency caveat is the same sentence the headline
    // label carries (the per-cause `headlineExplain`), so hiding it
    // leaves nothing unheard. The spend explainer here is the
    // `total_usage` wording: that column includes estimated BYOK cost,
    // so "credits charged" would understate the picked figure.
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
    // The hero overline ("Spend") is hidden from AT: the headline label
    // already begins "Spend: …", so the metric name was spoken twice.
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
    // …but the headline label carries the caveat itself.
    expect(
      screen.getByLabelText(
        'Latency: —, OpenRouter only reports latency for windows of 31 days or less, so it is not fetched over 90 days.'
      )
    ).toBeTruthy();
  });

  it('names the no-row cause in the headline when a metric column was picked but no row carried it', async () => {
    // The dash must say *why*: the generic definition ("Average time to a
    // result…") explains the metric while never stating that no row in
    // this range reported latency at all.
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
      fetchAnalyticsMeta: {
        metrics: [
          { name: 'total_usage' },
          { name: 'request_count' },
          { name: 'tokens_total' },
          { name: 'tokens_prompt' },
          { name: 'tokens_completion' },
          { name: 'reasoning_tokens' },
        ],
        dimensions: [{ name: 'model' }, { name: 'provider' }, { name: 'api_key_id' }],
        granularities: [{ name: 'day' }, { name: 'hour' }, { name: 'week' }],
        operators: [],
      },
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
    // `total_usage` includes estimated BYOK spend (never charged as
    // credits), so its explainer says so — but the `cost` fallback is
    // credits only, and must keep the credits-charged sentence.
    givenApi({
      fetchAnalyticsMeta: {
        metrics: [
          { name: 'cost' },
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

    // The freshness line's accessible name is the visible age text; the
    // absolute-time toggle rides in its hint in plain words (the
    // keys/FreshnessNote pattern: "Show the exact time").
    const freshnessButtons = () =>
      screen
        .getAllByRole('button')
        .filter((node) => node.props.accessibilityHint === 'Show the exact time');
    await waitFor(() => expect(freshnessButtons()).toHaveLength(1));
    const title = screen.getByText('Usage');
    expect(title.props.accessibilityRole).toBe('header');
    // One freshness timestamp on the whole screen — the hero used to print
    // a second one from a different query, beside bucket jargon.
    expect(freshnessButtons()).toHaveLength(1);
    expect(screen.queryByText(/buckets/)).toBeNull();
    expect(screen.queryByText(/total across/)).toBeNull();
  });

  it('renders no per-request card before the series has answered', async () => {
    await renderScreen(<UsageScreen />);
    await waitFor(() => expect(screen.getByText('No spend data in this range')).toBeTruthy());
    expect(screen.queryByText('Per-request shape')).toBeNull();
    // No row carried spend at all: the unavailable wording, never the
    // measured-zero sentence — nothing was measured here, so nothing may
    // be claimed about a zero.
    expect(
      screen.getByText('This account reported no spend in this range, or did not report it at all.')
    ).toBeTruthy();
    expect(screen.queryByText(/That is a measurement, not a zero/)).toBeNull();
  });
});

describe('zero-spend rankings', () => {
  it('orders by tokens/requests, names the metric, and shows no 0% share', async () => {
    // Insertion order is deliberately wrong: at an all-$0 grand total the
    // old sort left "4 req" sitting above 26,389 requests.
    // Both token halves are reported (completion a measured 0): the
    // tie-break only orders by tokens when the pair is completely
    // reported, so a prompt-only fixture would honestly fall through to
    // requests instead of exercising the tokens order.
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
          // Server-supplied labels: the raw ids themselves are masked now
          // (see the masking describe below), so order is read off the names
          // OpenRouter reported, exactly as a reader would.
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

    // No "$0.00 0%" wall: shares are suppressed at a zero grand total, the
    // donut is hidden behind the one honest line, and the folded tail is a
    // plain tertiary row, not a dead button.
    expect(screen.queryByText(/0%/)).toBeNull();
    expect(screen.queryByText('total')).toBeNull();
    expect(screen.getAllByText(/All usage free in this window/).length).toBeGreaterThan(0);
    expect(screen.getByText('Other · 2 more')).toBeTruthy();
    // Inert row is one grouped label, not a button (#30).
    const grouped = screen.getByLabelText(/Other · 2 more/);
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

  it('scopes the empty donut to this window, not to the account history', async () => {
    // No model rows in the selected window says nothing about whether the
    // account has ever billed a request — a quiet 24H on an established
    // account must not be told its first bill is still to come.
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

    // The next window never answers, so the screen is parked in the
    // placeholder state a range switch passes through.
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
      () => new Promise<never>(() => undefined)
    );
    await fireEvent.press(screen.getByText('7D'));

    await waitFor(
      () => {
        expect(
          screen.getAllByText(/previous window/i, { includeHiddenElements: true }).length
        ).toBeGreaterThan(0);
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
    // window") — the chart heading, the four breakdowns plus the
    // per-request card, whose scope swap replaced its
    // permanently-reserved note slot. The hero carries it in its overline
    // ("Spend · previous window") with no reserved empty footnote slot,
    // and the headline's own label appends ", showing previous window"
    // for AT (the overline is hidden from it). Settled sections carry no
    // scope token at all: the window is stated once, in the freshness line.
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
    // No impossible advice past the widest range either: the body must not
    // tell the reader to widen a window that cannot widen.
    expect(screen.queryByText(/widen the range/)).toBeNull();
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

  it('releases the breakdowns after the bounded 3s fallback when the series never settles', async () => {
    // A hung series read (never resolves, never rejects) must not hold the
    // breakdowns forever: the latch's 3s fallback releases them anyway,
    // while releasing *before* the bound would re-create the launch burst
    // the stagger exists to prevent.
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
      // The hero hangs only once armed (the stale tab-return segment
      // below): the meta-driven second series read during the initial
      // settle must still answer, or the latch never releases at all.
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
          // Every later hero read hangs until released: the tab-return
          // refetch must not drag the secondaries along in its commit.
          const settled = await new Promise<Record<string, unknown>[]>((resolve) => {
            releaseHero = () => resolve(rows);
          });
          return respond(settled);
        }
      );
      const breakdownCalls = () => sentBodies().filter((b) => b.dimensions).length;

      await renderScreen(<UsageScreen />);
      // Flush in small steps until the meta → series (re-keyed once meta
      // lands) → latch chain settles and the breakdowns fire. Stepped
      // advances (not just 0ms ticks) let each hop's render flush; the
      // total stays far below the latch's 3s fallback and the 30s poll.
      const flushUntil = async (done: () => boolean) => {
        for (let i = 0; i < 40 && !done(); i += 1) {
          await act(async () => {
            await jest.advanceTimersByTimeAsync(5);
          });
        }
      };
      await flushUntil(() => breakdownCalls() > 0);
      expect(breakdownCalls()).toBeGreaterThan(0);

      // Hero data goes stale (past the 30s live interval), then blur→focus.
      // The subscribing focus stub re-renders the screen on each flip,
      // so the flips alone observe the edge.
      hangHero = true;
      jest.setSystemTime(new Date('2026-01-08T10:00:31.000Z'));
      const before = breakdownCalls();
      await act(async () => {
        setIsFocused(false);
      });
      await act(async () => {
        setIsFocused(true);
      });
      // Let the return commit fully land (still far below the 3s fallback).
      for (let i = 0; i < 10; i += 1) {
        await act(async () => {
          await jest.advanceTimersByTimeAsync(5);
        });
      }

      // No breakdown fired in the return commit while the hero hangs.
      expect(breakdownCalls()).toBe(before);

      hangHero = false;
      releaseHero();
      await flushUntil(() => breakdownCalls() > before);
      expect(breakdownCalls()).toBeGreaterThan(before);

      // A quick flip with fresh hero data must not re-arm: nothing is
      // stale, so nothing bursts — and no breakdown re-reads either.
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

    // Leave and come back (the user backed out of /connect): the focus edge
    // must clear the latch, or Connect is dead for the whole session. The
    // `error` flips are the paired re-renders that let the focus edge land
    // (`setIsFocused` alone does not re-render the screen; `error` is a
    // slice the root subscribes to, unlike `isRevalidating`, which only
    // the checking-gate leaf reads now).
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

  it('retries the probe once on Try again and drops a rapid second attempt', async () => {
    await renderScreen(<UsageScreen />, { tier: null });
    await act(async () => {
      useCredentialStore.setState({
        status: 'checking',
        profile: null,
        hydrated: true,
        // Pin the flag the harness seed does not reset: a leaked `true`
        // from an earlier test would disable the retry button under test.
        isRevalidating: false,
        error: new ApiError({ kind: 'server', message: 'Could not reach OpenRouter.' }),
      });
    });
    await waitFor(() => expect(screen.getByText('Could not reach OpenRouter.')).toBeTruthy());

    // Replace the probe with a controllable spy (Overview's twin test):
    // the wiring under test is "retry calls verify() exactly once".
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

      // A rapid second attempt through pull-to-refresh bypasses the busy
      // button, so the handler's single-flight guard is the only thing
      // stopping a second probe superseding the one in flight.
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
    // The round-7 bug class: a pull inside the named wait re-fired
    // `GET /key` and earned a fresh full deadline — an extendable 429
    // lockout. Both entry points must honour the remaining wait.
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
    // The security disclosure (and its retry) gates on the store's
    // exported message, not a hand-copied literal: seeding the error
    // *from the constant* fails if the screen's comparison ever drifts
    // from the definition again.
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
    // The gate loads *usage*, not keys — the skeleton must say so.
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
      expect(screen.getByText('No positive spend to split by model')).toBeTruthy()
    );
    expect(screen.getByText('Negative values are excluded from the ring.')).toBeTruthy();
    // True-zero copy gates on every value being exactly 0.
    expect(screen.queryByText(/All \$0 · ranked by/)).toBeNull();
    expect(
      screen.queryByText('All usage free in this window — no spend to split by model.')
    ).toBeNull();
    expect(screen.queryByText(/all \$0/i)).toBeNull();
    // The per-request reading names the credit, not a "fraction of a cent".
    expect(screen.getByText('Net credit in this window — refunds outweigh charges.')).toBeTruthy();
  });

  it('reads a net-zero window as no net spend, not a fraction of a cent', async () => {
    // Charges and a refund exactly cancel: cost per request is $0.00 but
    // the traffic was not free (the per-row gate correctly withholds
    // `spendFree`), so the reading must not claim each gross request
    // "costs a fraction of a cent".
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
    // Prompt-only rows total `completionTokens === 0` identically to a
    // measured zero, so the reasoning reading must key on reported-ness:
    // the column was never reported here, and claiming "no completion
    // tokens" would assert a measurement nobody made.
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
        {
          total_usage: 5,
          request_count: 10,
          tokens_prompt: 100,
          tokens_completion: 50,
          // Latency reported (with request weights) so the Latency switch
          // below has a figure: its label then carries the definition,
          // not the unavailability cause this fixture used to trigger.
          avg_latency: 1200,
        },
      ]);
      await renderScreen(<UsageScreen />);
      await waitFor(() => expect(screen.getByText('$5.00')).toBeTruthy());
      announceSpy.mockClear();

      await fireEvent.press(screen.getByText('Requests'));
      await waitFor(() => expect(announceSpy).toHaveBeenCalledWith('Requests: 10'));
      // The Segmented (non-remedy) path still announces exactly once — the
      // remedy suppression token must not leak into ordinary switches.
      expect(
        announceSpy.mock.calls.map((call) => call[0]).filter((m) => m === 'Requests: 10')
      ).toHaveLength(1);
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
      // A paused section offers no retry: its refetch cannot run until
      // reconnect (when TanStack resumes it automatically), so a "Try
      // again" button here would be a live-looking dead button.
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
    // Scoped to the truncated section only: the trend query was NOT capped
    // (its $10 total is complete), so the notice must not claim every total
    // on screen excludes cut-off rows.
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
  // The reachable case on this screen is 90D: its window ends at today's
  // UTC midnight, mid-week, so the trailing weekly bucket is partial and
  // trimmed from the chart while its spend stays in the window total the
  // headline shows. (The day/hour ranges end aligned to their bucket, so
  // they never trim.) A row inside the current week — but before the
  // window end — lands exactly in that trimmed bucket.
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
    // Regression: the trimmed-only panel must not fire when completed weeks
    // have real activity — otherwise any account active in the current
    // partial week (6 of every 7 days) loses its 90D chart to a panel
    // claiming completed weeks show no spend, beside a headline with it.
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

    // The headline carries both weeks ($12) and the chart caption names the
    // completed-week peak; the trimmed-only panel never appears.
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
      // The remedy names the span the switch actually opens — the built
      // 90d label (90–97 days by weekday anchor), not the frozen
      // "Last 90 days" option label.
      const bucket = new Date();
      bucket.setUTCHours(0, 0, 0, 0);
      const builtLabel = buildTimeRange('90d', bucket).label;
      const expected = `Showing ${builtLabel.charAt(0).toLowerCase()}${builtLabel.slice(1)}`;
      expect(messages.filter((m) => m === expected)).toHaveLength(1);
      // The generic range-switch announcement must not speak over the remedy.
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
    // Settled headers are labelled by title alone; the range lives in the
    // one freshness line. (While placeholder data serves, the scope swaps
    // to "Previous window" — pinned in the switching-range describe.)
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
  const metaWithoutTokensTotal = {
    metrics: [
      { name: 'total_usage' },
      { name: 'request_count' },
      { name: 'tokens_prompt' },
      { name: 'tokens_completion' },
      { name: 'reasoning_tokens' },
      { name: 'avg_latency' },
    ],
    dimensions: [{ name: 'model' }, { name: 'provider' }, { name: 'api_key_id' }],
    granularities: [{ name: 'day' }],
    operators: [],
  };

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
  function collectStrings(node: unknown, out: string[]): void {
    if (typeof node === 'string') {
      out.push(node);
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((child) => collectStrings(child, out));
      return;
    }
    if (node !== null && typeof node === 'object') {
      const record = node as { props?: { accessibilityLabel?: unknown }; children?: unknown };
      if (typeof record.props?.accessibilityLabel === 'string') {
        out.push(record.props.accessibilityLabel);
      }
      collectStrings(record.children, out);
    }
  }

  it('masks a numeric raw id with a plain mask (no last-4 suffix)', async () => {
    givenRowsByDimension(
      { api_key_id: [{ api_key_id: '482910', total_usage: 3, request_count: 7 }] },
      [{ total_usage: 3, request_count: 7, tokens_prompt: 100, tokens_completion: 10 }]
    );
    await renderScreen(<UsageScreen />);
    await waitFor(() => expect(screen.getAllByText('Key ••••').length).toBeGreaterThan(0));
    expect(screen.queryByText('482910')).toBeNull();
    const visible: string[] = [];
    collectStrings(screen.toJSON(), visible);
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
    collectStrings(screen.toJSON(), visible);
    expect(visible.join('\n')).not.toContain(hash);
    expect(screen.queryByText(hash)).toBeNull();
  });

  it('masks a hash interleaved with variation selectors', async () => {
    // U+FE0F is outside the narrow invisible set this screen's mask test
    // originally stripped: defence-in-depth widening must still recognise
    // the interleaved hash as a raw id on every path it reaches here.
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
    collectStrings(screen.toJSON(), visible);
    expect(visible.join('\n')).not.toContain(hash);
    expect(screen.queryByText(hash)).toBeNull();
  });

  it('masks a space-separated 64-hex label that differs from the key', async () => {
    // The label is a separated hash while the id cell is a plain numeric id:
    // neither the label===key test nor a bare 64-hex test recognises it, so
    // both mask layers used to pass the full hash through untouched.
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
    collectStrings(screen.toJSON(), visible);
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
    collectStrings(screen.toJSON(), visible);
    expect(visible.join('\n')).not.toContain(grouped);
    expect(visible.join('\n')).not.toContain(hash);
    expect(screen.queryByText(grouped)).toBeNull();
  });

  it('masks bullet- and comma-grouped 64-hex labels that differ from the key', async () => {
    // Screen-level pin for the punctuation-grouped shapes the mask unit
    // tests already cover (timeseries.test.ts): a bullet/comma separator
    // breaks the maximal hex run just like a hyphen, so a server label
    // grouped either way must still render (and be spoken) only as the
    // masked 'Key ••••cdef', with the grouped hash nowhere in the tree.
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
    collectStrings(screen.toJSON(), visible);
    expect(visible.join('\n')).not.toContain(bulletGrouped);
    expect(visible.join('\n')).not.toContain(commaGrouped);
    expect(visible.join('\n')).not.toContain(hash);
    expect(screen.queryByText(bulletGrouped)).toBeNull();
    expect(screen.queryByText(commaGrouped)).toBeNull();
  });

  it('masks a combining-mark-interleaved 64-hex label that differs from the key', async () => {
    // U+0301 after every hex char: NFKC alone would compose e.g. `a`+U+0301
    // into `á` and drop the letter from the comparison copy entirely, so
    // this shape pins the decompose-first mask pipeline at screen level —
    // the masked label renders/is spoken and the interleaved hash (and its
    // bare form) appear nowhere.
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
    collectStrings(screen.toJSON(), visible);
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
    // The ranked row is the last "vendor/a" (the donut legend precedes it).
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
    // Donut legend first ("unknown" precedes the ranked rows in tree order):
    // pressing it navigates nowhere and must not swallow the ranked press
    // that lands inside the same 600ms.
    await fireEvent.press(screen.getAllByText('unknown')[0]!);
    expect(routerMock.push).not.toHaveBeenCalled();
    await fireEvent.press(screen.getAllByText('vendor/a').at(-1)!);
    expect(routerMock.push).toHaveBeenCalledTimes(1);
    expect(routerMock.push).toHaveBeenCalledWith({
      pathname: '/model/[id]',
      params: { id: 'vendor/a' },
    });
    // The slash-less row renders a spacer, not a fake "UN" vendor monogram.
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

    // The ring's Svg is laid out at the chart size: square width/height
    // props in the host tree.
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
    // The skeleton reads the same ring size as the chart, so its measured
    // width must live in the skeleton leaf too: a screen-root width state
    // (the old design) re-rendered the whole screen on every width tick.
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
    // The data must be *stale* for a focus refetch to fire (the analytics
    // staleTime is the live interval), so the clock is jumped past it —
    // real waiting would take the whole interval.
    let nowValue = Date.now();
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => nowValue);
    try {
      givenRowsByDimension({}, [
        { total_usage: 5, request_count: 10, tokens_prompt: 100, tokens_completion: 50 },
      ]);
      await renderScreen(<UsageScreen />);
      await waitFor(() => expect(screen.getByText('$5.00')).toBeTruthy());
      expect(refreshControlOf()?.props.refreshing).toBe(false);

      // A tab-return refetch (window focus) never settles: with data
      // retained and no pull gesture in flight, the derived busy flag must
      // still surface — the screen-level `refreshing` prop drives both the
      // RefreshLine and the RefreshControl.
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
    // No fixture row carries `total_usage`: `buildRanked` folds the absent
    // column to $0.00, which must not read as a measured all-zero window —
    // no "All $0" caption, no re-valuation onto tokens/requests, and the
    // donut says spend is missing rather than calling the window free.
    // (Each bars section instead captions "Spend not reported — ranked
    // by …" in place, asserted below.)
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
    // The bars still render (folded $0 figures, tie-break order), and each
    // section now captions that honestly in place (Overview's wording):
    // spend was not reported, so the order is the tie-break's — without a
    // local qualifier eight $0.00 rows would pose as a spend ranking. This
    // fixture is prompt-only, so reportable tokens fold to 0 (both-halves
    // rule) and the tie-break falls through to requests for models and
    // providers too — no caption may claim a token order nothing had.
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
    // Requests WERE reported: blaming their absence would state the wrong
    // cause for the missing average.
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
  const flattenText = (value: unknown): string =>
    typeof value === 'string' ? value : Array.isArray(value) ? value.map(flattenText).join('') : '';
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
    // Both buckets print $5.00: neither may be named the busiest day.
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

      // The new window's trend read fails; the breakdowns still answer, so
      // no screen-level total-failure state takes over.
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

      // The breakdowns have settled on the new window, but the hero never
      // landed there — so the breakdowns are held on the frozen previous
      // window too (their scope tokens stay), never silently mixed onto
      // one screen with the frozen chart.
      await waitFor(() =>
        expect(screen.getByLabelText('Cost share by model, Previous window')).toBeTruthy()
      );
      // …while the chart still shows the frozen previous window, scoped as
      // such, instead of collapsing to the section error.
      await waitFor(() => expect(screen.getByText('$5.00')).toBeTruthy());
      expect(screen.getByLabelText('Spend over time, Previous window')).toBeTruthy();
      expect(
        screen.getAllByText(/previous window/i, { includeHiddenElements: true }).length
      ).toBeGreaterThan(0);
      expect(screen.queryByText('OpenRouter returned a server error.')).toBeNull();
      // The switch never arrived: announcing "Now showing …" for the new
      // range would name a window that is not on screen.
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

    // The hero answers on the new window; the model read fails inside its
    // server-named Retry-After wait.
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

    // Regex, not the exact name: while the breakdown's Retry-After wait is
    // armed the button's accessible name gains the spelled wait suffix
    // ("— try again in 1 minute"), which is the gating this test pins.
    await waitFor(() =>
      expect(
        screen.getByLabelText(/^Retry loading the model breakdown for the requested window/)
      ).toBeTruthy()
    );
    // Retained frozen rows stay on screen under their Previous-window
    // scope, and the failure flips the freshness line (the frozen pair
    // counts as data-present for the stale-failure read).
    expect(screen.getAllByText('openai/gpt-5').length).toBeGreaterThan(0);
    expect(screen.getByLabelText('Cost share by model, Previous window')).toBeTruthy();
    expect(screen.queryAllByText(/Couldn't refresh/).length).toBeGreaterThan(0);

    // The retry is gated by the breakdown's own Retry-After wait: pressing
    // it inside the window must not re-fire and earn a fresh deadline.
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
    // The sibling-success leak: the 200-row model ranking settles on the
    // new window while the 2,000-row series is still pending (placeholder
    // rows on screen). The freshness line must keep stamping the frozen
    // window's read — taking the max over all query stamps re-dated the
    // previous window's figures "just now".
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

      // The frozen window was read *then*; the new-window breakdown will
      // settle at the jumped clock, ten minutes later.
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

      // Snap the freshness line's internal clock to the jumped now via a
      // blur→focus edge (the screen's own re-render pattern above; paired
      // with `error`, a slice the root subscribes to — `isRevalidating`
      // is read only by the checking-gate leaf now).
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
      // The figures on screen are still the frozen previous window's.
      expect(screen.getByText('$5.00')).toBeTruthy();
    } finally {
      nowSpy.mockRestore();
      setIsFocused(true);
    }
  });
});

describe('the truncation notice reads the displayed window', () => {
  it('keeps the notice after a failed switch when the frozen window was capped', async () => {
    // Every new-window read fails (`data === undefined`), so requested-
    // window flags would vanish the notice — while the totals on screen
    // are the frozen previous window's, which *were* capped.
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

    // The retained frozen window was capped in all four reads: the notice
    // survives the failed switch instead of reading the dead new queries.
    expect(
      screen.getByText(
        /partial result set for the trend, the model breakdown, the provider breakdown, the per-key breakdown/
      )
    ).toBeTruthy();
    expect(screen.getAllByText('provider-zed').length).toBeGreaterThan(0);
  });

  it('does not borrow a new-window breakdown cap for previous-window rows held on screen', async () => {
    // Converse: the series is pending (previous window held), the model
    // breakdown settles on the *new* window capped — its flag must not
    // contribute to a notice about the previous-window rows on screen.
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

    // Every section settles on the retained previous window: scoped as
    // such, with its rows still in place — no per-section error wipe, and
    // no screen-level total-failure state replacing the frozen screen.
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

    // Switch to 90D with the trend read failing: the frozen 30D window is
    // what is displayed, so latency stays available and the provider panel
    // keeps its rows instead of flipping to 90-day unavailability.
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

    // Frozen on the $5 window after a failed switch…
    trendFails = true;
    await fireEvent.press(screen.getByText('7D'));
    await waitFor(() =>
      expect(
        screen.getAllByText(/previous window/i, { includeHiddenElements: true }).length
      ).toBeGreaterThan(0)
    );

    // …then a new credential epoch: the old pair must be discarded, the new
    // window settles under the new epoch ($9)…
    trendFails = false;
    trendValue = 9;
    await act(async () => {
      useCredentialStore.setState({ epoch: useCredentialStore.getState().epoch + 1 });
    });
    await waitFor(() => expect(screen.getByText('$9.00')).toBeTruthy());

    // …and a further failed switch retains THAT window — proof the pair
    // re-froze under the new epoch rather than staying stuck discarded.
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
    // Every analytics read is inside its named wait: a pull must not spend
    // the rate limit re-firing them (each retry would earn a fresh full
    // deadline), and the spinner latch must still release.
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

    // The unsafe id is visible in the donut legend and the ranked bars,
    // but is a button in neither — Expo Router's encoding would throw
    // URIError synchronously on the surrogate if it ever routed.
    expect(screen.getAllByText(/a\/.*b/).length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByRole('button', { name: /a\/.*b/ })).toBeNull();

    // Pressing the inert ranked row navigates nowhere and must not arm
    // the 600ms latch against the real press that follows.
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
      fetchAnalyticsMeta: {
        metrics: [{ name: 'total_usage' }, { name: 'tokens_total' }, { name: 'avg_latency' }],
        dimensions: [{ name: 'model' }, { name: 'provider' }, { name: 'api_key_id' }],
        granularities: [{ name: 'day' }],
        operators: [],
      },
    });
    givenRowsByDimension({ model: [{ model: 'vendor/a', total_usage: 5, request_count: 3 }] }, [
      { total_usage: 5, tokens_total: 100 },
    ]);
    await renderScreen(<UsageScreen />);
    await waitFor(() => expect(screen.getAllByText('$5.00').length).toBeGreaterThan(0));
    await waitFor(() => expect(sentBodies().some((b) => b.dimensions)).toBe(true));
    await act(async () => {});

    // Exactly one trend POST: firing on the warm tick with fallback metric
    // names re-keyed a second POST the moment meta renegotiated the list.
    expect(sentBodies().filter((b) => !b.dimensions)).toHaveLength(1);
    // Wire contract, every body: no empty-string metric (meta advertises
    // no request candidate) and no unadvertised `byok_usage` /
    // `reasoning_tokens` on breakdowns either.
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
    // Breakdowns answered, so the main content renders — but the headline
    // must not assert "reported no spend" over a read that never landed.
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
    // The latch's 3s fallback releases the breakdowns (they answer with
    // empty rows) while the series hangs on its first load.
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
          // Never settles on the first window (so no frozen pair exists)
          // and, after the switch, settles only when released below.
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

    // Settled on the new window while the hero is placeholder-pending:
    // held in its skeleton (no frozen pair to show) until the hero lands.
    await act(async () => {});
    expect(screen.queryByText('vendor/new-model')).toBeNull();

    // Airplane mode mid-switch pauses the hero indefinitely: the settled
    // rows render under their requested-window scope instead.
    onlineManager.setOnline(false);
    try {
      await waitFor(() =>
        expect(screen.getAllByText('vendor/new-model').length).toBeGreaterThan(0)
      );
      expect(screen.getByLabelText('Spend by model, Previous 7 completed days')).toBeTruthy();
      // The hero chart itself stays on its labelled frozen window.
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

    // Switch back to 30D with its trend read pending on the frozen 90D rows.
    hangSeries = true;
    await fireEvent.press(screen.getByText('30D'));

    // No 90-day advice survives the switch: the weekly notice is gone,
    // latency loads instead of claiming 90-day unavailability, and the
    // provider panel shows its loading skeleton (its settled 30D rows are
    // held for the hero window).
    expect(screen.queryByText('One point per week')).toBeNull();
    expect(screen.queryByText(/Switch to 30D or 7D/)).toBeNull();
    expect(screen.queryByText(/provider dimension only for windows/)).toBeNull();
    expect(
      screen.queryByText(/not fetched over 90 days/, { includeHiddenElements: true })
    ).toBeNull();
    expect(screen.getByLabelText('Loading latency over time')).toBeTruthy();
    expect(screen.getByLabelText('Loading providers')).toBeTruthy();

    // When the 30D trend lands, the held provider rows render.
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

    // Failed 24H switch (hero retained on 30D) with the model breakdown
    // settling on the requested window and no frozen pair to hold.
    failSeries = true;
    await fireEvent.press(screen.getByText('24H'));
    await act(async () => {});
    releaseModel.current?.();

    await waitFor(() =>
      expect(screen.getByLabelText('Cost share by model, Previous 24 completed hours')).toBeTruthy()
    );
    expect(screen.getAllByText('vendor/new-model').length).toBeGreaterThan(0);
    // Visible scope is the short token (segmented option + header scope);
    // the full label exists only in the heading's accessible name.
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
    // Donut empty-state title plus the three bare bars captions.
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

      // The subscribing focus stub re-renders the screen on each flip,
      // forcing the render that observes the edge.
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
    // 47% + 47% + 16 fits a 328pt column; the old 32pt gutter needed 533pt
    // and stacked the pair full-width on every phone.
    expect(promoted?.gap).toBe(16);
  });
});
