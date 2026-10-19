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

import { fireEvent, screen } from '@testing-library/react-native';
import React from 'react';

import UsageScreen from '@/app/(tabs)/usage';
import { ApiError } from '@/lib/api/errors';
import { givenApi, mockedOpenrouter, renderScreen, resetApi, waitFor } from '@/testing/screen';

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

beforeEach(() => {
  resetApi();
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

    await waitFor(() => expect(screen.getByText('No spend recorded in this period.')).toBeTruthy());
    expect(screen.queryByText('No requests in this period.')).toBeNull();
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
    expect(screen.getByText(/no request counts reported/)).toBeTruthy();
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
    await waitFor(() => expect(screen.getByText('Requires a Management key')).toBeTruthy());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockedOpenrouter.queryAnalytics).not.toHaveBeenCalled();
  });
});
