/**
 * Overview tab — the home screen.
 *
 * Two things are defended here, and both of them are about *which* read is
 * allowed to speak for the screen:
 *
 *   - The spend chart's empty verdict belongs to the series query. It used to
 *     be derived from the stat query's summary, so while that unrelated read
 *     was in flight the chart section announced "No requests · last 7 days" on
 *     a window with a full day of spend, and if that read failed it kept
 *     announcing it. A dashboard that reports an empty window it never
 *     measured is the most expensive kind of wrong.
 *   - The stat row's error belongs to the stat query, and this row's numbers
 *     belong to the reader: a failure in the *series* read must not replace
 *     totals that resolved fine.
 *
 * The third group covers the §7.2 key card — the cap meter's windowed
 * numerator, the `limit_reset` countdown and the free-model counter — because
 * all three are numbers about a limit, and a limit that reads wrong is a
 * containment control that reads wrong.
 */

import { fireEvent, screen } from '@testing-library/react-native';
import React from 'react';

import OverviewScreen from '@/app/(tabs)/index';
import { ApiError } from '@/lib/api/errors';
import { givenApi, mockedOpenrouter, renderScreen, routerMock, waitFor } from '@/testing/screen';

type AnalyticsInput = {
  metrics: string[];
  dimensions?: string[];
  timeRange?: { start: string; end: string };
};

/** A `/analytics/query` response, in the shape `useAnalytics` returns. */
function response(rows: Record<string, unknown>[]) {
  return {
    data: {
      data: rows,
      metadata: { query_time_ms: 1, row_count: rows.length, truncated: false },
    },
  };
}

/**
 * Routes the four analytics reads the screen fires.
 *
 * They are told apart by their metric sets, which is how they are built: the
 * trend asks for `total_usage` alone, the stat row and its comparison window
 * ask for `request_count` among others, and the model ranking is the only one
 * with a dimension. A row is keyed to the window the *screen* asked about, so
 * the fixture cannot land outside the grid `buildTimeSeries` zero-fills.
 */
function routeAnalytics(handlers: {
  series?: (input: AnalyticsInput) => Record<string, unknown>[];
  stats?: (input: AnalyticsInput) => Record<string, unknown>[];
  models?: (input: AnalyticsInput) => Record<string, unknown>[];
}) {
  (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
    async (input: AnalyticsInput) => {
      if (input.dimensions?.includes('model'))
        return response((handlers.models ?? (() => []))(input));
      if (input.metrics.length === 1 && input.metrics[0] === 'total_usage') {
        return response((handlers.series ?? (() => []))(input));
      }
      if (input.metrics.includes('request_count')) {
        return response((handlers.stats ?? (() => []))(input));
      }
      return response([]);
    }
  );
}

const KEY_FIXTURE = {
  label: 'sk-or-v1-test…test',
  usage: 4.5,
  usage_daily: 1,
  usage_weekly: 2,
  usage_monthly: 3,
  limit: 10,
  limit_remaining: 7.5,
  limit_reset: 'daily',
  is_free_tier: true,
  is_management_key: true,
  free_model_daily_requests: { limit: 50, remaining: 12, used: 38 },
};

beforeEach(() => {
  // The credit figures are deliberately different from the key card's
  // percentages, so an assertion on "25%" can only be the cap meter.
  givenApi({ fetchKeyInfo: KEY_FIXTURE, fetchCredits: { total_credits: 20, total_usage: 19 } });
});

describe('the spend chart reports what its own read returned', () => {
  it('plots a funded window even when the stat read failed', async () => {
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
      async (input: AnalyticsInput) => {
        if (input.metrics.length === 1 && input.metrics[0] === 'total_usage') {
          return response([{ date__day: input.timeRange!.start, total_usage: 12.5 }]);
        }
        throw new ApiError({ kind: 'server', message: 'OpenRouter returned a server error.' });
      }
    );

    await renderScreen(<OverviewScreen />);

    // The chart is on screen with its own total...
    await waitFor(() => expect(screen.getByText(/\$12\.50 total/)).toBeTruthy());
    // ...and the empty verdict, which no query produced, is not.
    expect(screen.queryByText(/No spend recorded/)).toBeNull();
    // The stat row states its own failure rather than hiding it. Three sections
    // own this same read (stat row, comparison window, model ranking), so this
    // is a "somewhere on the screen" assertion by necessity.
    expect(screen.getAllByText('OpenRouter returned a server error.').length).toBeGreaterThan(0);
  });

  it('calls an all-zero window a measurement, not a chart', async () => {
    routeAnalytics({
      series: (input) => [{ date__day: input.timeRange!.start, total_usage: 0 }],
    });

    await renderScreen(<OverviewScreen />);

    await waitFor(() => expect(screen.getByText('No spend recorded · last 7 days')).toBeTruthy());
  });

  it('keeps the stat row when only the trend read fails', async () => {
    (mockedOpenrouter.queryAnalytics as jest.Mock).mockImplementation(
      async (input: AnalyticsInput) => {
        if (input.metrics.length === 1 && input.metrics[0] === 'total_usage') {
          throw new ApiError({ kind: 'server', message: 'Trend unavailable.' });
        }
        if (input.dimensions?.includes('model')) return response([]);
        return response([{ date__day: input.timeRange!.start, total_usage: 2, request_count: 7 }]);
      }
    );

    await renderScreen(<OverviewScreen />);

    // The trend section owns its failure...
    await waitFor(() => expect(screen.getByText('Trend unavailable.')).toBeTruthy());
    // ...and the stat row, whose read succeeded, is still there.
    expect(screen.getByText('Requests')).toBeTruthy();
  });
});

describe('the key card states the cap, its reset and the free-model allowance', () => {
  it('measures the cap against the reset window, not the key lifetime', async () => {
    routeAnalytics({});

    await renderScreen(<OverviewScreen />);

    // $10 cap, $7.50 remaining => 25% of the window used. Lifetime usage is
    // $4.50, which the old numerator would have rendered as 45% — a key that
    // reset this morning reported as though it had spent half its allowance.
    // (The fixture's credits are at 95%, so "25%" can only be this meter.)
    await waitFor(() => expect(screen.getByText('25%')).toBeTruthy());
    expect(screen.getByText('Used against a $10.00 cap')).toBeTruthy();
    expect(screen.getByText('$7.50 left')).toBeTruthy();
  });

  it('counts down to the next reset', async () => {
    routeAnalytics({});

    await renderScreen(<OverviewScreen />);

    await waitFor(() => expect(screen.getByText(/^Resets in /)).toBeTruthy());
  });

  it('reports the free-model allowance the API returned', async () => {
    routeAnalytics({});

    await renderScreen(<OverviewScreen />);

    await waitFor(() => expect(screen.getByText('Free-model requests today')).toBeTruthy());
    expect(screen.getByText('12 of 50 left')).toBeTruthy();
    // The allowance is a different quantity from the spend cap, and the line
    // says so rather than letting two bars imply one budget.
    expect(
      screen.getByText('Free models draw on this daily allowance instead of your credits.')
    ).toBeTruthy();
  });

  it('says a cap with no reset period does not refill', async () => {
    givenApi({ fetchKeyInfo: { ...KEY_FIXTURE, limit_reset: null } });
    routeAnalytics({});

    await renderScreen(<OverviewScreen />);

    await waitFor(() => expect(screen.getByText('Does not reset automatically')).toBeTruthy());
  });

  it('shows an unresolvable cadence verbatim rather than guessing a boundary', async () => {
    givenApi({ fetchKeyInfo: { ...KEY_FIXTURE, limit_reset: 'quarterly' } });
    routeAnalytics({});

    await renderScreen(<OverviewScreen />);

    await waitFor(() => expect(screen.getByText('Resets: quarterly')).toBeTruthy());
  });
});

/**
 * The connect prompt's one action.
 *
 * It was `<Link href="/connect" asChild><Button …/></Link>`, which is the
 * documented way to make a button navigate and did not navigate in the web
 * build: on web `Link` hands the press to its child as `onClick` (a MouseEvent
 * handler) and its `onPress` refuses to navigate without one, while `Button`
 * forwards `onPress` only — so the single action a fresh install offers did
 * nothing at all. The suite cannot see the web event path; it can see whether
 * pressing the button routes anywhere, which is the requirement either way.
 */
describe('the connect prompt offers a way to connect', () => {
  it('opens the connect screen from the disconnected state', async () => {
    // `tier: null` is the disconnected case, which is the state a fresh
    // install is in — the only screen it can reach.
    await renderScreen(<OverviewScreen />, { tier: null });

    const action = await waitFor(() => screen.getByText('Connect an API key'));
    await fireEvent.press(action);

    expect(routerMock.push).toHaveBeenCalledWith('/connect');
  });
});
